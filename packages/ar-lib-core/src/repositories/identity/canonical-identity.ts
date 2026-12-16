import { transitionCanonicalAccountDeletion } from '../../db/account-governance-mutations';
import type { AccountRegistrationState } from '../../services/guest-lifecycle';
import type { DatabaseAdapter, PreparedStatement, TransactionContext } from '../../db/adapter';
import {
  accountDirectoryOutboxId,
  validateAccountDirectoryPublication,
  type AccountDirectoryPublication,
} from '../../services/lookup-directory/publication';
import {
  isValidAccountRegistrationPendingMark,
  type AccountRegistrationPendingFlow,
  type AccountRegistrationPendingMark,
} from '../../services/account-registration-pending-mark';
import { createLogger } from '../../utils/logger';
import {
  parseAccountMetadata,
  recordedLifecycleVersion,
} from '../../services/account-lifecycle/decide';
import { generateId, getCurrentTimestamp } from '../base';
import {
  IAL_FRAMEWORK,
  IAL_FRAMEWORK_PENDING,
  assuranceEvidenceId,
  initialAssuranceEvidenceId,
  SUBJECT_UPDATED_AT_FORWARD_SQL,
  type InitialAssuranceEvidence,
} from '../../services/identity-assurance';

const log = createLogger().module('CANONICAL-IDENTITY');

export type IdentitySubjectType = 'person' | 'service_account' | 'agent' | string;
export type IdentityAccountType = 'user' | 'admin' | 'service_account' | string;
export type IdentityLifecycleState =
  | 'active'
  | 'inactive'
  | 'suspended'
  | 'deleting'
  | 'deleted'
  | 'archived'
  | 'pending'
  | 'pending_verification'
  | 'provisioning'
  | 'incomplete'
  | 'dormant'
  | 'deprovisioned'
  | string;
export type SubjectAccountLinkType = 'primary' | 'secondary' | 'delegated' | string;
export type ProfileType = 'person' | 'organization' | 'agent' | string;
export type AttributeValueType = 'string' | 'number' | 'boolean' | 'json' | 'reference' | string;
export type AttributeClassification =
  | 'public'
  | 'internal'
  | 'confidential'
  | 'sensitive'
  | 'regulated'
  | string;
export type ContactType = 'email' | 'phone' | 'address' | 'web' | string;
export type ContactVerificationState = 'unverified' | 'verified' | 'expired' | 'revoked' | string;
export type IdentityBindingKind =
  | 'external_subject'
  | 'local_identifier'
  | 'delegated_actor'
  | string;
export type IdentityResolutionOutcome =
  | 'created'
  | 'linked'
  | 'matched'
  | 'rejected'
  | 'review_required'
  | string;
export type IdentityResolutionCandidateState =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | string;

export type JsonObject = Record<string, unknown>;

interface IdentityExecutor {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<{ rowsAffected: number; success: boolean }>;
}

export interface IdentitySubjectRow {
  id: string;
  tenant_id: string;
  subject_type: IdentitySubjectType;
  lifecycle_state: IdentityLifecycleState;
  display_label: string | null;
  primary_account_id: string | null;
  risk_tier: string | null;
  assurance_level: string | null;
  metadata_json: string | null;
  locale?: string | null;
  zoneinfo?: string | null;
  profile_json?: string;
  provenance_json?: string;
  version?: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface IdentityAccountRow {
  id: string;
  tenant_id: string;
  account_type: IdentityAccountType;
  registration_state: AccountRegistrationState;
  lifecycle_state: IdentityLifecycleState;
  user_id: string | null;
  primary_subject_id: string | null;
  display_label: string | null;
  metadata_json: string | null;
  directory_publication_state: 'pending' | 'active_pending_directory' | 'active' | 'disabled';
  account_route_generation: number;
  password_hash?: string | null;
  external_id?: string | null;
  email_verified?: number;
  phone_number_verified?: number;
  legal_hold_active?: number;
  pii_field_keys_json?: string;
  custom_fields_json?: string;
  registration_pending_flow?: AccountRegistrationPendingFlow | null;
  registration_pending_created_at?: number | null;
  registration_pending_expires_at?: number | null;
  agent_config_json?: string | null;
  support_context_json?: string | null;
  suspended_at?: number | null;
  suspended_until?: number | null;
  locked_at?: number | null;
  locked_until?: number | null;
  version?: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface SubjectAccountLinkRow {
  id: string;
  tenant_id: string;
  subject_id: string;
  account_id: string;
  link_type: SubjectAccountLinkType;
  lifecycle_state: IdentityLifecycleState;
  source_ref: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface ProfileRow {
  id: string;
  tenant_id: string;
  subject_id: string;
  profile_type: ProfileType;
  lifecycle_state: IdentityLifecycleState;
  locale: string | null;
  zoneinfo: string | null;
  display_name_ref: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface ProfileAttributeValueRow {
  id: string;
  tenant_id: string;
  profile_id: string;
  catalog_entry_id: string;
  value_type: AttributeValueType;
  value_json: string | null;
  value_storage_ref: string | null;
  value_hash: string | null;
  classification: AttributeClassification;
  purpose: string | null;
  is_primary: number;
  display_order: number;
  lifecycle_state: IdentityLifecycleState;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface StructuredAttributeValueRow {
  id: string;
  tenant_id: string;
  owner_type: string;
  owner_id: string;
  catalog_entry_id: string;
  canonical_json: string;
  projected_index_json: string | null;
  classification: AttributeClassification;
  lifecycle_state: IdentityLifecycleState;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface ContactPointRow {
  id: string;
  tenant_id: string;
  subject_id: string | null;
  account_id: string | null;
  contact_type: ContactType;
  purpose: string;
  normalized_hash: string;
  value_storage_ref: string;
  display_label: string | null;
  is_primary: number;
  verification_state: ContactVerificationState;
  lifecycle_state: IdentityLifecycleState;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface ContactVerificationRow {
  id: string;
  tenant_id: string;
  contact_point_id: string;
  verification_type: string;
  verification_state: ContactVerificationState;
  evidence_ref: string | null;
  verified_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface IdentityBindingRow {
  id: string;
  tenant_id: string;
  subject_id: string;
  account_id: string | null;
  protocol: string;
  source_id: string;
  provider_subject_key_hash: string;
  binding_kind: IdentityBindingKind;
  lifecycle_state: IdentityLifecycleState;
  assurance_level: string | null;
  trust_context_snapshot_id: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  last_seen_at: number | null;
}

export interface IdentityResolutionEventRow {
  id: string;
  tenant_id: string;
  subject_id: string | null;
  account_id: string | null;
  binding_id: string | null;
  source_id: string;
  resolution_method: string;
  outcome: IdentityResolutionOutcome;
  reason_codes_json: string | null;
  trace_ref: string | null;
  metadata_json: string | null;
  created_at: number;
}

export interface IdentityResolutionCandidateRow {
  id: string;
  tenant_id: string;
  source_id: string;
  candidate_subject_id: string | null;
  candidate_account_id: string | null;
  candidate_binding_id: string | null;
  candidate_score: number;
  risk_tier: string | null;
  decision_state: IdentityResolutionCandidateState;
  reason_codes_json: string | null;
  review_task_id: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
}

export interface AssuranceEvidenceRow {
  id: string;
  tenant_id: string;
  subject_id: string | null;
  binding_id: string | null;
  /** How the identity was proofed or who asserted it (admin_attestation, scim, import, tenant_policy, …). */
  evidence_type: string;
  /** Who recorded it: `admin:<id>`, `scim:<token ref>`, `import:<job>`, `tenant_policy`. */
  issuer_ref: string | null;
  /** The framework the level is under (`nist_800_63` for an IAL). */
  assurance_framework: string | null;
  assurance_level: string | null;
  /** A hash of the proofing record kept elsewhere, never the record itself. */
  evidence_hash: string | null;
  evidence_storage_ref: string | null;
  /** When the identity was proofed (epoch ms). */
  verified_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
  /** Who revoked it (`admin:<id>`, `scim:<token ref>`, …). */
  revoked_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface ValueProvenanceRow {
  id: string;
  tenant_id: string;
  owner_table: string;
  owner_id: string;
  source_id: string;
  source_record_id: string | null;
  source_field_ref: string | null;
  source_authority_contract_id: string | null;
  observed_at: number;
  confidence_score: number | null;
  provenance_json: string | null;
  created_at: number;
}

export interface SubjectLifecycleTimelineEventRow {
  id: string;
  tenant_id: string;
  subject_id: string | null;
  account_id: string | null;
  event_type: string;
  source_type: string | null;
  source_id: string | null;
  summary_json: string | null;
  event_at: number;
  created_at: number;
}

export interface ContactPointSearchIndexRow {
  id: string;
  tenant_id: string;
  contact_point_id: string;
  index_kind: string;
  index_value: string;
  index_version: number;
  classification: AttributeClassification;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface IdentityBindingLookupIndexRow {
  id: string;
  tenant_id: string;
  identity_binding_id: string;
  lookup_kind: string;
  lookup_value: string;
  lookup_version: number;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface CreateIdentitySubjectInput {
  id?: string;
  tenant_id?: string;
  subject_type?: IdentitySubjectType;
  lifecycle_state?: IdentityLifecycleState;
  display_label?: string | null;
  primary_account_id?: string | null;
  risk_tier?: string | null;
  assurance_level?: string | null;
  metadata?: JsonObject | null;
  locale?: string | null;
  zoneinfo?: string | null;
  profile_json?: JsonObject | string | null;
  provenance_json?: JsonObject | string | null;
}

export interface CreateIdentityAccountInput {
  id?: string;
  tenant_id?: string;
  account_type?: IdentityAccountType;
  registration_state?: AccountRegistrationState;
  lifecycle_state?: IdentityLifecycleState;
  user_id?: string | null;
  primary_subject_id?: string | null;
  display_label?: string | null;
  metadata?: JsonObject | null;
  directory_publication_state?: IdentityAccountRow['directory_publication_state'];
  account_route_generation?: number;
  password_hash?: string | null;
  external_id?: string | null;
  email_verified?: number | boolean;
  phone_number_verified?: number | boolean;
  pii_field_keys?: readonly string[];
  custom_fields_json?: JsonObject | string | null;
  registration_pending_flow?: AccountRegistrationPendingFlow | null;
  registration_pending_created_at?: number | null;
  registration_pending_expires_at?: number | null;
  suspended_at?: number | null;
  suspended_until?: number | null;
  locked_at?: number | null;
  locked_until?: number | null;
}

export interface CreateSubjectAccountLinkInput {
  id?: string;
  tenant_id?: string;
  subject_id: string;
  account_id: string;
  link_type?: SubjectAccountLinkType;
  lifecycle_state?: IdentityLifecycleState;
  source_ref?: string | null;
}

export interface CreateProfileInput {
  id?: string;
  tenant_id?: string;
  subject_id: string;
  profile_type?: ProfileType;
  lifecycle_state?: IdentityLifecycleState;
  locale?: string | null;
  zoneinfo?: string | null;
  display_name_ref?: string | null;
  metadata?: JsonObject | null;
}

export interface CreateProfileAttributeValueInput {
  id?: string;
  tenant_id?: string;
  profile_id: string;
  catalog_entry_id: string;
  value_type: AttributeValueType;
  value?: unknown;
  value_storage_ref?: string | null;
  value_hash?: string | null;
  classification?: AttributeClassification;
  purpose?: string | null;
  is_primary?: boolean;
  display_order?: number;
  lifecycle_state?: IdentityLifecycleState;
}

export interface CreateStructuredAttributeValueInput {
  id?: string;
  tenant_id?: string;
  owner_type: string;
  owner_id: string;
  catalog_entry_id: string;
  canonical: unknown;
  projected_index?: JsonObject | null;
  classification?: AttributeClassification;
  lifecycle_state?: IdentityLifecycleState;
}

export interface CreateContactPointInput {
  id?: string;
  tenant_id?: string;
  subject_id?: string | null;
  account_id?: string | null;
  contact_type: ContactType;
  purpose?: string;
  normalized_hash: string;
  value_storage_ref: string;
  display_label?: string | null;
  is_primary?: boolean;
  verification_state?: ContactVerificationState;
  lifecycle_state?: IdentityLifecycleState;
}

export interface CreateContactVerificationInput {
  id?: string;
  tenant_id?: string;
  contact_point_id: string;
  verification_type: string;
  verification_state: ContactVerificationState;
  evidence_ref?: string | null;
  verified_at?: number | null;
  expires_at?: number | null;
  revoked_at?: number | null;
}

export interface CreateIdentityBindingInput {
  id?: string;
  tenant_id?: string;
  subject_id: string;
  account_id?: string | null;
  protocol: string;
  source_id: string;
  provider_subject_key_hash: string;
  binding_kind?: IdentityBindingKind;
  lifecycle_state?: IdentityLifecycleState;
  assurance_level?: string | null;
  trust_context_snapshot_id?: string | null;
  metadata?: JsonObject | null;
  last_seen_at?: number | null;
}

export interface RecordIdentityResolutionEventInput {
  id?: string;
  tenant_id?: string;
  subject_id?: string | null;
  account_id?: string | null;
  binding_id?: string | null;
  source_id: string;
  resolution_method: string;
  outcome: IdentityResolutionOutcome;
  reason_codes?: string[] | null;
  trace_ref?: string | null;
  metadata?: JsonObject | null;
}

export interface CreateIdentityResolutionCandidateInput {
  id?: string;
  tenant_id?: string;
  source_id: string;
  candidate_subject_id?: string | null;
  candidate_account_id?: string | null;
  candidate_binding_id?: string | null;
  candidate_score: number;
  risk_tier?: string | null;
  decision_state?: IdentityResolutionCandidateState;
  reason_codes?: string[] | null;
  review_task_id?: string | null;
  expires_at?: number | null;
}

/**
 * A source of evidence: an evidence type and who asserted it (an issuer). With `anyIssuer`, the
 * source is the whole type (every CSV import, whichever job), and `issuerRef` is who a
 * replacement is recorded as.
 */
export interface AssuranceEvidenceSource {
  evidenceType: string;
  issuerRef: string;
  anyIssuer?: boolean;
}

export interface CreateAssuranceEvidenceInput {
  /** A deterministic id makes the write idempotent: an id already recorded is left as it is. */
  id?: string;
  tenant_id?: string;
  subject_id: string;
  binding_id?: string | null;
  evidence_type: string;
  issuer_ref?: string | null;
  assurance_framework?: string | null;
  assurance_level?: string | null;
  evidence_hash?: string | null;
  evidence_storage_ref?: string | null;
  verified_at?: number | null;
  expires_at?: number | null;
}

export interface CreateValueProvenanceInput {
  id?: string;
  tenant_id?: string;
  owner_table: string;
  owner_id: string;
  source_id: string;
  source_record_id?: string | null;
  source_field_ref?: string | null;
  source_authority_contract_id?: string | null;
  observed_at?: number;
  confidence_score?: number | null;
  provenance?: JsonObject | null;
}

export interface CreateSubjectLifecycleTimelineEventInput {
  id?: string;
  tenant_id?: string;
  subject_id?: string | null;
  account_id?: string | null;
  event_type: string;
  source_type?: string | null;
  source_id?: string | null;
  summary?: JsonObject | null;
  event_at?: number;
}

export interface CreateContactPointSearchIndexInput {
  id?: string;
  tenant_id?: string;
  contact_point_id: string;
  index_kind: string;
  index_value: string;
  index_version?: number;
  classification?: AttributeClassification;
  status?: string;
}

export interface CreateIdentityBindingLookupIndexInput {
  id?: string;
  tenant_id?: string;
  identity_binding_id: string;
  lookup_kind: string;
  lookup_value: string;
  lookup_version?: number;
  status?: string;
}

export interface CreateCanonicalIdentityGraphInput {
  subject?: Omit<CreateIdentitySubjectInput, 'primary_account_id'>;
  account?: Omit<CreateIdentityAccountInput, 'primary_subject_id'>;
  link?: Omit<CreateSubjectAccountLinkInput, 'subject_id' | 'account_id'>;
  profile?: Omit<CreateProfileInput, 'subject_id'>;
  /**
   * An account a sign-up makes before it is proven: marked in its own batch (never after it), so
   * an unfinished sign-up's account is always one the clean-up finds.
   */
  registrationPending?: { userId: string; mark: AccountRegistrationPendingMark };
}

export interface CanonicalIdentityGraph {
  subject: IdentitySubjectRow;
  account: IdentityAccountRow;
  link: SubjectAccountLinkRow;
  profile: ProfileRow | null;
}

function requireTenantId(tenantId: string | undefined, context: string): string {
  const normalized = tenantId?.trim();
  if (!normalized) {
    throw new Error(`${context} requires tenantId`);
  }
  return normalized;
}

function resolveTenantId(repositoryTenantId: string, inputTenantId: string | undefined): string {
  if (inputTenantId === undefined) {
    return repositoryTenantId;
  }
  const normalized = requireTenantId(inputTenantId, 'CanonicalIdentityRepository input');
  if (normalized !== repositoryTenantId) {
    throw new Error('CanonicalIdentityRepository input tenantId does not match repository tenant');
  }
  return normalized;
}

export interface StoredProfileAttributeRef {
  $ref: string;
}

export function isStoredProfileAttributeRef(value: unknown): value is StoredProfileAttributeRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).$ref === 'string'
  );
}

function encodeJsonObjectOrDefault(value: JsonObject | string | null | undefined): string {
  if (typeof value === 'string') {
    return value || '{}';
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return JSON.stringify(value);
  }
  return '{}';
}

function parseJsonObjectRecord(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed json
  }
  return {};
}

function toBooleanInt(value: number | boolean | undefined): number {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value === 1 ? 1 : 0;
}

function encodeJson(value: unknown | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return JSON.stringify(value);
}

function encodeStringArray(value: string[] | null | undefined): string | null {
  if (!value || value.length === 0) {
    return null;
  }
  return JSON.stringify(value);
}

function assertProfileAttributeStorageBoundary(input: CreateProfileAttributeValueInput): void {
  const classification = input.classification ?? 'internal';
  const hasInlineValue = input.value !== undefined && input.value !== null;
  if ((classification === 'sensitive' || classification === 'regulated') && hasInlineValue) {
    throw new Error(
      'Sensitive or regulated profile attributes must use value_storage_ref instead of value_json'
    );
  }
}

function activeClause(includeInactive: boolean | undefined, tableAlias?: string): string {
  if (includeInactive) {
    return '';
  }
  const prefix = tableAlias ? `${tableAlias}.` : '';
  return ` AND ${prefix}lifecycle_state = 'active'`;
}

/**
 * Canonical identity repository for the unified identity schema.
 *
 * Runtime protocol code should use CanonicalRuntimeUserStore so graph rows remain in the
 * core database and sensitive values remain in the PII database.
 */
/**
 * The account (or subject) is being deleted, or deleted: a normal update may not move it back to
 * another state, nor write its PII again (the deletion erased it). Raised instead of updating.
 */
/**
 * The account webhook event of `buildCoreAccountWebhookOutboxInsert`, inserted only when the
 * account row matches `where` (placed before the guarded UPDATE in the same batch, with the same
 * predicate, so the event commits exactly when the UPDATE matches).
 */
export function gateAccountWebhookOutboxInsert(
  statement: PreparedStatement,
  where: string,
  whereParams: readonly unknown[]
): PreparedStatement {
  return {
    sql: `INSERT INTO core_event_outbox (
            id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
            status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
          ) SELECT CAST(? AS TEXT), CAST(? AS TEXT), 'account_webhook', 'account.webhook',
                   CAST(? AS TEXT), 'user', CAST(? AS TEXT), 'pending', 0, 0, CAST(? AS TEXT),
                   CAST(? AS BIGINT), CAST(? AS BIGINT)
              FROM identity_accounts WHERE ${where}
          ON CONFLICT (id) DO NOTHING`,
    params: [...(statement.params ?? []), ...whereParams],
  };
}

export interface AccountRuntimeFieldsUpdate {
  /** Omitted: the lifecycle is not written (AccountLifecycleService owns it). */
  lifecycleState?: IdentityLifecycleState;
  displayLabel?: string | null;
  metadata?: JsonObject | null;
  passwordHash?: string | null;
  externalId?: string | null;
  emailVerified?: boolean | number;
  phoneNumberVerified?: boolean | number;
  piiFieldKeys?: readonly string[];
  /**
   * When the caller received the request (request order). Omitted: the time this write was
   * entered, fixed across its retries. Never the version it runs at (a Core version ahead of the
   * clock would otherwise outrank every later request).
   */
  requestedAtMs?: number;
}

export { CanonicalAccountRemovedError } from './account-removed-error';

/** Whether a lifecycle state is one only a deletion moves to (and never away from). */
export function isRemovedLifecycleState(state: string | null | undefined): boolean {
  return state === 'deleting' || state === 'deleted';
}

/**
 * The guard a normal (non-deletion) lifecycle update carries: it never moves an account or
 * subject out of deletion (a deletion's own moves go through transitionCanonicalAccountDeletion).
 */
import { nextAccountWebhookTimestampMs } from '../../db/monotonic-clock';
export { nextAccountWebhookTimestampMs };

const NOT_REMOVED_SQL = "AND lifecycle_state NOT IN ('deleting', 'deleted')";

/**
 * The key of `identity_accounts.metadata_json` that holds an admin profile update's lease
 * (`{ operation_id, until_ms }`, existing-user-update.ts). Every writer that replaces the metadata
 * carries it through.
 */
export const PROFILE_UPDATE_LEASE_KEY = 'profile_update_lease';

export function buildCoreAccountWebhookOutboxInsert(input: {
  id?: string;
  tenantId: string;
  userId: string;
  eventType: string;
  registrationState: AccountRegistrationState;
  previousRegistrationState?: AccountRegistrationState | null;
  changedField?: string | null;
  occurredAt?: number;
}): PreparedStatement {
  const occurredAt = input.occurredAt ?? nextAccountWebhookTimestampMs();
  const rawHex = generateId().replace(/-/g, '');
  // Prefixing account.created with 13 zero nibbles (< UUIDv4 nibble '4' at index 12) ensures
  // creation events always sort before same-millisecond updates from other writers.
  const id =
    input.id ??
    (input.eventType === 'account.created'
      ? `evt_0000000000000${rawHex.slice(13)}`
      : `evt_${rawHex}`);
  return {
    sql: `INSERT INTO core_event_outbox (
            id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
            status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
          ) VALUES (?, ?, 'account_webhook', 'account.webhook', ?, 'user', ?, 'pending', 0, 0, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
    params: [
      id,
      input.tenantId,
      input.eventType,
      input.userId,
      JSON.stringify({
        user_id: input.userId,
        event_type: input.eventType,
        registration_state: input.registrationState,
        previous_registration_state: input.previousRegistrationState ?? null,
        changed_field: input.changedField ?? null,
        occurred_at: occurredAt,
      }),
      occurredAt,
      occurredAt,
    ],
  };
}

export class CanonicalIdentityRepository {
  private readonly tenantId: string;

  constructor(
    private readonly adapter: DatabaseAdapter,
    tenantId: string
  ) {
    this.tenantId = requireTenantId(tenantId, 'CanonicalIdentityRepository');
  }

  /** The Core database this repository writes (for a caller's own compare-and-set batches). */
  get coreAdapter(): DatabaseAdapter {
    return this.adapter;
  }

  /** The tenant this repository is bound to. */
  get boundTenantId(): string {
    return this.tenantId;
  }

  async createIdentityGraph(
    input: CreateCanonicalIdentityGraphInput,
    directoryPublication?: AccountDirectoryPublication
  ): Promise<CanonicalIdentityGraph> {
    const publication = directoryPublication
      ? await validateAccountDirectoryPublication(directoryPublication)
      : null;
    if (
      publication &&
      (input.account?.id !== publication.accountId ||
        resolveTenantId(this.tenantId, input.account?.tenant_id) !== publication.tenantId)
    ) {
      throw new Error('directory_publication_account_mismatch');
    }
    if (input.registrationPending) {
      const pending = input.registrationPending;
      if (
        !pending.userId ||
        input.account?.id !== `account:${pending.userId}` ||
        !isValidAccountRegistrationPendingMark(pending.mark)
      ) {
        throw new Error('account_registration_pending_invalid');
      }
    }
    const now = getCurrentTimestamp();
    const subjectInput = input.subject ?? {};
    const accountInput = input.account ?? {};
    const linkInput = input.link ?? {};
    const profileInput = input.profile;
    const subjectId = subjectInput.id ?? generateId();
    const accountId = accountInput.id ?? generateId();
    const pendingMark = input.registrationPending?.mark;
    const subject: IdentitySubjectRow = {
      id: subjectId,
      tenant_id: resolveTenantId(this.tenantId, subjectInput.tenant_id),
      subject_type: subjectInput.subject_type ?? 'person',
      lifecycle_state: subjectInput.lifecycle_state ?? 'active',
      display_label: subjectInput.display_label ?? null,
      primary_account_id: accountId,
      risk_tier: subjectInput.risk_tier ?? null,
      assurance_level: subjectInput.assurance_level ?? null,
      metadata_json: encodeJson(subjectInput.metadata),
      locale: profileInput?.locale ?? subjectInput.locale ?? null,
      zoneinfo: profileInput?.zoneinfo ?? subjectInput.zoneinfo ?? null,
      profile_json: encodeJsonObjectOrDefault(subjectInput.profile_json),
      provenance_json: encodeJsonObjectOrDefault(subjectInput.provenance_json),
      version: 1,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    const account: IdentityAccountRow = {
      id: accountId,
      tenant_id: resolveTenantId(this.tenantId, accountInput.tenant_id),
      account_type: accountInput.account_type ?? 'user',
      registration_state: accountInput.registration_state ?? 'registered',
      lifecycle_state: accountInput.lifecycle_state ?? 'active',
      user_id: accountInput.user_id ?? null,
      primary_subject_id: subjectId,
      display_label: accountInput.display_label ?? null,
      metadata_json: encodeJson(accountInput.metadata),
      directory_publication_state: accountInput.directory_publication_state ?? 'pending',
      account_route_generation: accountInput.account_route_generation ?? 1,
      password_hash: accountInput.password_hash ?? null,
      external_id: accountInput.external_id ?? null,
      email_verified: toBooleanInt(accountInput.email_verified),
      phone_number_verified: toBooleanInt(accountInput.phone_number_verified),
      legal_hold_active: 0,
      pii_field_keys_json: JSON.stringify([...new Set(accountInput.pii_field_keys ?? [])].sort()),
      custom_fields_json: encodeJsonObjectOrDefault(accountInput.custom_fields_json),
      registration_pending_flow:
        pendingMark?.flow ?? accountInput.registration_pending_flow ?? null,
      registration_pending_created_at:
        pendingMark?.createdAt ?? accountInput.registration_pending_created_at ?? null,
      registration_pending_expires_at:
        pendingMark?.expiresAt ?? accountInput.registration_pending_expires_at ?? null,
      suspended_at: accountInput.suspended_at ?? null,
      suspended_until: accountInput.suspended_until ?? null,
      locked_at: accountInput.locked_at ?? null,
      locked_until: accountInput.locked_until ?? null,
      version: 1,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    if (publication) {
      if (account.directory_publication_state !== 'pending') {
        throw new Error('directory_account_prepare_failed');
      }
      account.account_route_generation = publication.routeProjection.accountRouteGeneration;
    }
    const link: SubjectAccountLinkRow = {
      id: linkInput.id ?? generateId(),
      tenant_id: resolveTenantId(this.tenantId, linkInput.tenant_id),
      subject_id: subjectId,
      account_id: accountId,
      link_type: linkInput.link_type ?? 'primary',
      lifecycle_state: linkInput.lifecycle_state ?? 'active',
      source_ref: linkInput.source_ref ?? null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    const profile: ProfileRow | null = profileInput
      ? {
          id: profileInput.id ?? `profile:${subjectId}`,
          tenant_id: resolveTenantId(this.tenantId, profileInput.tenant_id),
          subject_id: subjectId,
          profile_type: profileInput.profile_type ?? 'person',
          lifecycle_state: profileInput.lifecycle_state ?? subject.lifecycle_state,
          locale: subject.locale ?? null,
          zoneinfo: subject.zoneinfo ?? null,
          display_name_ref: profileInput.display_name_ref ?? null,
          metadata_json: encodeJson(profileInput.metadata),
          created_at: now,
          updated_at: now,
          deleted_at: null,
        }
      : null;
    const statements: PreparedStatement[] = [
      {
        sql: `INSERT INTO identity_subjects (
          id, tenant_id, subject_type, lifecycle_state, display_label, primary_account_id,
          risk_tier, assurance_level, metadata_json, locale, zoneinfo, profile_json,
          provenance_json, version, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          subject.id,
          subject.tenant_id,
          subject.subject_type,
          subject.lifecycle_state,
          subject.display_label,
          subject.risk_tier,
          subject.assurance_level,
          subject.metadata_json,
          subject.locale ?? null,
          subject.zoneinfo ?? null,
          subject.profile_json ?? '{}',
          subject.provenance_json ?? '{}',
          subject.version ?? 1,
          subject.created_at,
          subject.updated_at,
          subject.deleted_at,
        ],
      },
      {
        sql: `INSERT INTO identity_accounts (
          id, tenant_id, account_type, registration_state, lifecycle_state, user_id, primary_subject_id,
          display_label, metadata_json, directory_publication_state, account_route_generation,
          password_hash, external_id, email_verified, phone_number_verified, pii_field_keys_json,
          custom_fields_json, registration_pending_flow, registration_pending_created_at,
          registration_pending_expires_at, suspended_at, suspended_until, locked_at, locked_until,
          version, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          account.id,
          account.tenant_id,
          account.account_type,
          account.registration_state,
          account.lifecycle_state,
          account.user_id,
          account.primary_subject_id,
          account.display_label,
          account.metadata_json,
          account.directory_publication_state,
          account.account_route_generation,
          account.password_hash ?? null,
          account.external_id ?? null,
          account.email_verified ?? 0,
          account.phone_number_verified ?? 0,
          account.pii_field_keys_json ?? '[]',
          account.custom_fields_json ?? '{}',
          account.registration_pending_flow ?? null,
          account.registration_pending_created_at ?? null,
          account.registration_pending_expires_at ?? null,
          account.suspended_at ?? null,
          account.suspended_until ?? null,
          account.locked_at ?? null,
          account.locked_until ?? null,
          account.version ?? 1,
          account.created_at,
          account.updated_at,
          account.deleted_at,
        ],
      },
      {
        sql: `INSERT INTO subject_account_links (
          id, tenant_id, subject_id, account_id, link_type, lifecycle_state, source_ref,
          created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          link.id,
          link.tenant_id,
          link.subject_id,
          link.account_id,
          link.link_type,
          link.lifecycle_state,
          link.source_ref,
          link.created_at,
          link.updated_at,
          link.deleted_at,
        ],
      },
      {
        sql: `UPDATE identity_subjects
                 SET primary_account_id = ?, ${SUBJECT_UPDATED_AT_FORWARD_SQL}
               WHERE id = ? AND tenant_id = ?`,
        params: [accountId, now, now, subjectId, this.tenantId],
      },
    ];
    if (publication) {
      const outboxNow = Math.floor(now / 1000);
      statements.push({
        sql: `INSERT INTO core_event_outbox (
          id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
          operation_id, route_generation, route_schema_version, hmac_key_generation,
          payload_json, status, attempt_count, created_at, updated_at
        ) VALUES (?, ?, 'account_routing', 'account.routing', 'account_created', 'account', ?, ?, ?, ?, ?, ?, 'prepared', 0, ?, ?)`,
        params: [
          accountDirectoryOutboxId(publication.operationId),
          publication.tenantId,
          publication.accountId,
          publication.operationId,
          publication.routeProjection.accountRouteGeneration,
          publication.routeProjection.schemaVersion,
          Math.max(...publication.indexes.map((index) => index.hmacKeyGeneration)),
          JSON.stringify(publication),
          outboxNow,
          outboxNow,
        ],
      });
    }
    if (
      account.account_type === 'user' &&
      account.user_id &&
      account.directory_publication_state === 'active'
    ) {
      statements.push(
        buildCoreAccountWebhookOutboxInsert({
          tenantId: account.tenant_id,
          userId: account.user_id,
          eventType: 'account.created',
          registrationState: account.registration_state,
        })
      );
    }
    const results = await this.adapter.batch(statements);
    // D1's batch metadata may report zero affected rows for a successful INSERT/UPDATE even
    // though the atomic batch was committed. The batch success flag is the authoritative signal;
    // requiring rowsAffected === 1 here can leave a fully-written graph stuck in `pending`.
    if (results.length !== statements.length || results.some((result) => !result.success)) {
      log.error('Canonical identity graph batch failed', {
        statementCount: statements.length,
        resultCount: results.length,
        results: results.map((result, index) => ({
          index,
          success: result.success,
          rowsAffected: result.rowsAffected,
        })),
      });
      throw new Error('canonical_identity_graph_batch_failed');
    }
    return { subject, account, link, profile };
  }

  async createSubject(input: CreateIdentitySubjectInput): Promise<IdentitySubjectRow> {
    return this.insertSubject(this.adapter, input);
  }

  async findSubjectById(
    subjectId: string,
    options?: { includeInactive?: boolean }
  ): Promise<IdentitySubjectRow | null> {
    return this.adapter.queryOne<IdentitySubjectRow>(
      `SELECT *
         FROM identity_subjects
        WHERE id = ? AND tenant_id = ?${activeClause(options?.includeInactive)}`,
      [subjectId, this.tenantId]
    );
  }

  async findSubjectByPrimaryAccountId(
    accountId: string,
    options?: { includeInactive?: boolean }
  ): Promise<IdentitySubjectRow | null> {
    return this.adapter.queryOne<IdentitySubjectRow>(
      `SELECT *
         FROM identity_subjects
        WHERE primary_account_id = ? AND tenant_id = ?${activeClause(options?.includeInactive)}`,
      [accountId, this.tenantId]
    );
  }

  async transitionSubjectLifecycle(
    subjectId: string,
    lifecycleState: IdentityLifecycleState
  ): Promise<boolean> {
    const now = getCurrentTimestamp();
    const deletedAt = lifecycleState === 'deleted' || lifecycleState === 'deleting' ? now : null;
    const result = await this.adapter.execute(
      `UPDATE identity_subjects
          SET lifecycle_state = ?, ${SUBJECT_UPDATED_AT_FORWARD_SQL}, deleted_at = ?
        WHERE id = ? AND tenant_id = ? ${isRemovedLifecycleState(lifecycleState) ? '' : NOT_REMOVED_SQL}`,
      [lifecycleState, now, now, deletedAt, subjectId, this.tenantId]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Marks the subject deleted with its account, unless another account that is not being
   * deleted shares it (as a guest deletion keeps a subject another account still uses): that
   * account's own updates keep it alive. False when it was kept.
   */
  async deleteSubjectWithAccount(subjectId: string, accountId: string): Promise<boolean> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      `UPDATE identity_subjects
          SET lifecycle_state = 'deleted', ${SUBJECT_UPDATED_AT_FORWARD_SQL}, deleted_at = ?
        WHERE id = ? AND tenant_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM identity_accounts other
             WHERE other.tenant_id = identity_subjects.tenant_id
               AND other.primary_subject_id = identity_subjects.id
               AND other.id <> ?
               AND other.lifecycle_state NOT IN ('deleting', 'deleted')
          )`,
      [now, now, now, subjectId, this.tenantId, accountId]
    );
    return result.rowsAffected > 0;
  }

  async updateSubjectRuntimeFields(
    subjectId: string,
    input: {
      /** Omitted: the subject's lifecycle is left as it is (only the label is written). */
      lifecycleState?: IdentityLifecycleState;
      displayLabel?: string | null;
    }
  ): Promise<boolean> {
    const now = getCurrentTimestamp();
    if (input.lifecycleState === undefined) {
      const kept = await this.adapter.execute(
        `UPDATE identity_subjects
            SET display_label = ?, ${SUBJECT_UPDATED_AT_FORWARD_SQL}
          WHERE id = ? AND tenant_id = ? ${NOT_REMOVED_SQL}`,
        [input.displayLabel ?? null, now, now, subjectId, this.tenantId]
      );
      return kept.rowsAffected > 0;
    }
    const deletedAt =
      input.lifecycleState === 'deleted' || input.lifecycleState === 'deleting' ? now : null;
    const result = await this.adapter.execute(
      `UPDATE identity_subjects
          SET lifecycle_state = ?, display_label = ?, ${SUBJECT_UPDATED_AT_FORWARD_SQL}, deleted_at = ?
        WHERE id = ? AND tenant_id = ? ${isRemovedLifecycleState(input.lifecycleState) ? '' : NOT_REMOVED_SQL}`,
      [
        input.lifecycleState,
        input.displayLabel ?? null,
        now,
        now,
        deletedAt,
        subjectId,
        this.tenantId,
      ]
    );
    return result.rowsAffected > 0;
  }

  async createAccount(input: CreateIdentityAccountInput): Promise<IdentityAccountRow> {
    return this.insertAccount(this.adapter, input);
  }

  async findAccountById(
    accountId: string,
    options?: { includeInactive?: boolean }
  ): Promise<IdentityAccountRow | null> {
    return this.adapter.queryOne<IdentityAccountRow>(
      `SELECT *
         FROM identity_accounts
        WHERE id = ? AND tenant_id = ?${activeClause(options?.includeInactive)}`,
      [accountId, this.tenantId]
    );
  }

  async findAccountByLegacyUserId(
    legacyUserId: string,
    options?: { includeInactive?: boolean; consistencyClass?: 'primary_required' }
  ): Promise<IdentityAccountRow | null> {
    return this.adapter.queryOne<IdentityAccountRow>(
      `SELECT *
         FROM identity_accounts
        WHERE user_id = ? AND tenant_id = ?${activeClause(options?.includeInactive)}`,
      [legacyUserId, this.tenantId],
      options?.consistencyClass ? { consistencyClass: options.consistencyClass } : undefined
    );
  }

  async transitionAccountLifecycle(
    accountId: string,
    lifecycleState: IdentityLifecycleState
  ): Promise<boolean> {
    const now = getCurrentTimestamp();
    if (lifecycleState === 'deleted' || lifecycleState === 'deleting') {
      return transitionCanonicalAccountDeletion(this.adapter, {
        tenantId: this.tenantId,
        accountId,
        state: lifecycleState,
        now,
      });
    }
    const existing = await this.findAccountById(accountId, { includeInactive: true });
    if (!existing || isRemovedLifecycleState(existing.lifecycle_state)) {
      return false;
    }
    const updateStmt: PreparedStatement = {
      sql: `UPDATE identity_accounts
               SET lifecycle_state = ?, updated_at = ?, deleted_at = NULL
             WHERE id = ? AND tenant_id = ? ${NOT_REMOVED_SQL}`,
      params: [lifecycleState, now, accountId, this.tenantId],
    };
    const shouldEmitWebhook =
      existing.lifecycle_state !== lifecycleState &&
      existing.account_type === 'user' &&
      Boolean(existing.user_id) &&
      existing.directory_publication_state === 'active';
    if (shouldEmitWebhook && existing.user_id) {
      const results = await this.adapter.batch([
        updateStmt,
        buildCoreAccountWebhookOutboxInsert({
          tenantId: this.tenantId,
          userId: existing.user_id,
          eventType: 'account.updated',
          registrationState: existing.registration_state,
          changedField: 'account',
        }),
      ]);
      return (results[0]?.rowsAffected ?? 0) > 0;
    }
    const result = await this.adapter.execute(updateStmt.sql, updateStmt.params);
    return result.rowsAffected > 0;
  }

  /**
   * Writes an account's runtime fields under a compare-and-swap on the row read. Without
   * `lifecycleState` the lifecycle is not written at all (AccountLifecycleService owns it). A
   * swap lost to a concurrent write is retried over a fresh read; still lost after that, it
   * throws `canonical_account_write_conflict` (never a silent success).
   */
  async updateAccountRuntimeFields(
    accountId: string,
    input: AccountRuntimeFieldsUpdate
  ): Promise<boolean> {
    const requestedAtMs = input.requestedAtMs ?? Date.now();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await this.updateAccountRuntimeFieldsOnce(accountId, input, requestedAtMs);
      if (outcome !== 'missed') return outcome === 'ok';
    }
    throw new Error('canonical_account_write_conflict');
  }

  private async updateAccountRuntimeFieldsOnce(
    accountId: string,
    input: AccountRuntimeFieldsUpdate,
    requestedAtMs: number
  ): Promise<'ok' | 'absent' | 'missed'> {
    const existing = await this.findAccountById(accountId, { includeInactive: true });
    if (!existing) return 'absent';
    const writesLifecycle = input.lifecycleState !== undefined;
    const lifecycleState = input.lifecycleState ?? existing.lifecycle_state;
    // An account being deleted (or deleted) belongs to the deletion runner: a runtime write never
    // changes it again, whatever it asks for.
    if (isRemovedLifecycleState(existing.lifecycle_state)) {
      return 'absent';
    }
    // A deletion is the deletion runner's (account-deletion-runner.ts, spec S6 PR 2a §2): a
    // runtime write never moves an account to deleting or deleted.
    if (isRemovedLifecycleState(lifecycleState)) {
      throw new Error('canonical_account_removal_not_a_runtime_write');
    }
    const now = getCurrentTimestamp();
    const deletedAt = null;
    const holdGuard = NOT_REMOVED_SQL;
    const nextDisplayLabel = input.displayLabel ?? null;
    const assignments = writesLifecycle
      ? ['lifecycle_state = ?', 'display_label = ?']
      : ['display_label = ?'];
    const params: unknown[] = writesLifecycle
      ? [lifecycleState, nextDisplayLabel]
      : [nextDisplayLabel];
    const existingMetadataJson = existing.metadata_json ?? null;
    let nextMetadataJson = existingMetadataJson;
    // The lifecycle keys belong to AccountLifecycleService (Core decides): a runtime profile write
    // keeps them, and a lifecycle change it makes is stamped with a new version and operation,
    // compared against the row read (so it never overwrites a transition committed meanwhile).
    // The profile update lease (existing-user-update.ts) is kept the same way: only its owner
    // writes or removes it.
    const lifecycleChanges = existing.lifecycle_state !== lifecycleState;
    if (Object.prototype.hasOwnProperty.call(input, 'metadata') || lifecycleChanges) {
      const current = parseAccountMetadata(existingMetadataJson);
      const base: Record<string, unknown> = Object.prototype.hasOwnProperty.call(input, 'metadata')
        ? { ...(input.metadata ?? {}) }
        : { ...current };
      for (const key of [
        'status',
        'lifecycle_version_ms',
        'lifecycle_operation_id',
        'lifecycle_requested_at_ms',
        PROFILE_UPDATE_LEASE_KEY,
      ]) {
        if (key in current) base[key] = current[key];
        else delete base[key];
      }
      if (lifecycleChanges) {
        base.lifecycle_version_ms = Math.max(
          Date.now(),
          (recordedLifecycleVersion(current) ?? 0) + 1
        );
        base.lifecycle_operation_id = `runtime-sync:${crypto.randomUUID()}`;
        // The request time, not the version: a version pushed ahead of the clock must not
        // outrank a later request.
        base.lifecycle_requested_at_ms = requestedAtMs;
      }
      nextMetadataJson =
        Object.keys(base).length === 0 && input.metadata == null && !lifecycleChanges
          ? null
          : JSON.stringify(base);
      assignments.push('metadata_json = ?');
      params.push(nextMetadataJson);
    }
    if (Object.prototype.hasOwnProperty.call(input, 'passwordHash')) {
      assignments.push('password_hash = ?');
      params.push(input.passwordHash ?? null);
    }
    if (Object.prototype.hasOwnProperty.call(input, 'externalId')) {
      assignments.push('external_id = ?');
      params.push(input.externalId ?? null);
    }
    if (Object.prototype.hasOwnProperty.call(input, 'emailVerified')) {
      assignments.push('email_verified = ?');
      params.push(toBooleanInt(input.emailVerified));
    }
    if (Object.prototype.hasOwnProperty.call(input, 'phoneNumberVerified')) {
      assignments.push('phone_number_verified = ?');
      params.push(toBooleanInt(input.phoneNumberVerified));
    }
    if (input.piiFieldKeys !== undefined) {
      assignments.push('pii_field_keys_json = ?');
      params.push(JSON.stringify([...new Set(input.piiFieldKeys)].sort()));
    }
    assignments.push('updated_at = ?', 'deleted_at = ?');
    params.push(now, deletedAt);
    const whereParams: unknown[] = [accountId, this.tenantId];
    // Not over a lifecycle transition committed since the read (see above).
    const casGuard =
      existingMetadataJson === null
        ? 'AND lifecycle_state = ? AND metadata_json IS NULL'
        : 'AND lifecycle_state = ? AND metadata_json = ?';
    whereParams.push(existing.lifecycle_state);
    if (existingMetadataJson !== null) whereParams.push(existingMetadataJson);
    const where = `id = ? AND tenant_id = ? ${holdGuard} ${casGuard}`;

    const updateStmt: PreparedStatement = {
      sql: `UPDATE identity_accounts
               SET ${assignments.join(', ')}
             WHERE ${where}`,
      params: [...params, ...whereParams],
    };

    const webhookStmts: PreparedStatement[] = [];
    if (existing.account_type === 'user' && existing.user_id) {
      if (
        existing.directory_publication_state === 'active' &&
        (existing.lifecycle_state !== lifecycleState ||
          (existing.display_label ?? null) !== nextDisplayLabel ||
          (existing.metadata_json ?? null) !== nextMetadataJson)
      ) {
        webhookStmts.push(
          buildCoreAccountWebhookOutboxInsert({
            tenantId: this.tenantId,
            userId: existing.user_id,
            eventType: 'account.updated',
            registrationState: existing.registration_state,
            changedField: 'account',
          })
        );
      }
    }

    if (webhookStmts.length > 0) {
      // The events first, each gated on the same row predicate as the UPDATE after them (D1 runs
      // the batch alone: they match together). The UPDATE must match one row, or the batch rolls
      // back (PostgreSQL checks inside the transaction, where a concurrent commit between the two
      // statements could otherwise leave the events without their change); then retried.
      try {
        const results = await this.adapter.batch([
          ...webhookStmts.map((statement) =>
            gateAccountWebhookOutboxInsert(statement, where, whereParams)
          ),
          { ...updateStmt, expectedRowsAffected: 1 },
        ]);
        return (results.at(-1)?.rowsAffected ?? 0) > 0 ? 'ok' : 'missed';
      } catch (error) {
        if (error instanceof Error && error.message === 'database_batch_rows_affected_mismatch')
          return 'missed';
        throw error;
      }
    }
    const result = await this.adapter.execute(updateStmt.sql, updateStmt.params);
    // A miss lost the swap to a concurrent write: retried over a fresh read.
    return result.rowsAffected > 0 ? 'ok' : 'missed';
  }

  async writeSubjectProfileDocument(
    subjectId: string,
    input: {
      locale?: string | null;
      zoneinfo?: string | null;
      setEntries?: Record<string, unknown>;
      removeKeys?: readonly string[];
      accountId?: string;
      piiFieldKeys?: readonly string[];
    }
  ): Promise<boolean> {
    const subject = await this.findSubjectById(subjectId, { includeInactive: true });
    if (!subject) return false;
    const now = getCurrentTimestamp();
    const currentProfile = parseJsonObjectRecord(subject.profile_json);
    const beforeJson = JSON.stringify(currentProfile);
    for (const key of input.removeKeys ?? []) {
      delete currentProfile[key];
    }
    for (const [key, value] of Object.entries(input.setEntries ?? {})) {
      if (value === undefined) continue;
      if (value === null) {
        delete currentProfile[key];
      } else {
        currentProfile[key] = value;
      }
    }
    const nextProfileJson = JSON.stringify(currentProfile);
    const nextLocale = input.locale !== undefined ? input.locale : (subject.locale ?? null);
    const nextZoneinfo = input.zoneinfo !== undefined ? input.zoneinfo : (subject.zoneinfo ?? null);
    const changed =
      nextProfileJson !== beforeJson ||
      nextLocale !== (subject.locale ?? null) ||
      nextZoneinfo !== (subject.zoneinfo ?? null);

    const statements: PreparedStatement[] = [
      {
        sql: `UPDATE identity_subjects
                 SET locale = ?,
                     zoneinfo = ?,
                     profile_json = ?,
                     ${SUBJECT_UPDATED_AT_FORWARD_SQL}
               WHERE id = ? AND tenant_id = ?`,
        params: [nextLocale, nextZoneinfo, nextProfileJson, now, now, subjectId, this.tenantId],
      },
    ];
    if (input.accountId && input.piiFieldKeys !== undefined) {
      statements.push({
        sql: `UPDATE identity_accounts
                 SET pii_field_keys_json = ?, updated_at = ?
               WHERE id = ? AND tenant_id = ?`,
        params: [
          JSON.stringify([...new Set(input.piiFieldKeys)].sort()),
          now,
          input.accountId,
          this.tenantId,
        ],
      });
    }
    if (changed) {
      const outbox = await this.buildProfileWebhookOutboxStatements(subjectId, now);
      statements.push(...outbox);
    }
    if (statements.length === 1) {
      const res = await this.adapter.execute(statements[0].sql, statements[0].params);
      return res.rowsAffected > 0;
    }
    const results = await this.adapter.batch(statements);
    return (results[0]?.rowsAffected ?? 0) > 0 || Boolean(results[0]?.success);
  }

  private async buildProfileWebhookOutboxStatements(
    subjectId: string,
    _now: number
  ): Promise<PreparedStatement[]> {
    const accounts = await this.adapter.query<IdentityAccountRow>(
      `SELECT *
         FROM identity_accounts
        WHERE tenant_id = ? AND primary_subject_id = ?`,
      [this.tenantId, subjectId]
    );
    const statements: PreparedStatement[] = [];
    for (const account of accounts) {
      if (
        account.account_type === 'user' &&
        account.user_id &&
        account.directory_publication_state === 'active' &&
        !isRemovedLifecycleState(account.lifecycle_state)
      ) {
        statements.push(
          buildCoreAccountWebhookOutboxInsert({
            tenantId: this.tenantId,
            userId: account.user_id,
            eventType: 'account.updated',
            registrationState: account.registration_state,
            changedField: 'profile',
          })
        );
      }
    }
    return statements;
  }

  private async buildContactWebhookOutboxStatements(
    accountId: string | null,
    subjectId: string | null,
    _now: number
  ): Promise<PreparedStatement[]> {
    const seen = new Set<string>();
    const accounts: IdentityAccountRow[] = [];
    if (accountId) {
      const byAccount = await this.adapter.queryOne<IdentityAccountRow>(
        'SELECT * FROM identity_accounts WHERE tenant_id = ? AND id = ?',
        [this.tenantId, accountId]
      );
      if (byAccount && !seen.has(byAccount.id)) {
        seen.add(byAccount.id);
        accounts.push(byAccount);
      }
    }
    if (subjectId) {
      const bySubject = await this.adapter.query<IdentityAccountRow>(
        'SELECT * FROM identity_accounts WHERE tenant_id = ? AND primary_subject_id = ?',
        [this.tenantId, subjectId]
      );
      for (const candidate of bySubject) {
        if (!seen.has(candidate.id)) {
          seen.add(candidate.id);
          accounts.push(candidate);
        }
      }
    }
    const statements: PreparedStatement[] = [];
    for (const account of accounts) {
      if (
        account.account_type === 'user' &&
        account.user_id &&
        account.directory_publication_state === 'active' &&
        !isRemovedLifecycleState(account.lifecycle_state)
      ) {
        statements.push(
          buildCoreAccountWebhookOutboxInsert({
            tenantId: this.tenantId,
            userId: account.user_id,
            eventType: 'account.updated',
            registrationState: account.registration_state,
            changedField: 'contact',
          })
        );
      }
    }
    return statements;
  }

  private resolveSubjectIdFromProfileRef(profileId: string): string {
    if (profileId.startsWith('profile:subject:')) {
      return profileId.slice('profile:'.length);
    }
    if (profileId.startsWith('profile:')) {
      return `subject:${profileId.slice('profile:'.length)}`;
    }
    return profileId;
  }

  async createSubjectAccountLink(
    input: CreateSubjectAccountLinkInput
  ): Promise<SubjectAccountLinkRow> {
    return this.insertSubjectAccountLink(this.adapter, input);
  }

  async findSubjectAccountLinks(
    subjectId: string,
    options?: { includeInactive?: boolean }
  ): Promise<SubjectAccountLinkRow[]> {
    return this.adapter.query<SubjectAccountLinkRow>(
      `SELECT *
         FROM subject_account_links
        WHERE subject_id = ? AND tenant_id = ?${activeClause(options?.includeInactive)}
        ORDER BY created_at ASC`,
      [subjectId, this.tenantId]
    );
  }

  async createProfile(input: CreateProfileInput): Promise<ProfileRow> {
    const id = input.id ?? `profile:${input.subject_id}`;
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    await this.writeSubjectProfileDocument(input.subject_id, {
      locale: input.locale ?? null,
      zoneinfo: input.zoneinfo ?? null,
    });
    return {
      id,
      tenant_id: tenantId,
      subject_id: input.subject_id,
      profile_type: input.profile_type ?? 'person',
      lifecycle_state: input.lifecycle_state ?? 'active',
      locale: input.locale ?? null,
      zoneinfo: input.zoneinfo ?? null,
      display_name_ref: input.display_name_ref ?? null,
      metadata_json: encodeJson(input.metadata),
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
  }

  async findProfilesForSubject(
    subjectId: string,
    options?: { includeInactive?: boolean }
  ): Promise<ProfileRow[]> {
    const subject = await this.findSubjectById(subjectId, options);
    if (!subject) return [];
    return [
      {
        id: `profile:${subject.id}`,
        tenant_id: subject.tenant_id,
        subject_id: subject.id,
        profile_type: subject.subject_type === 'agent' ? 'agent' : 'person',
        lifecycle_state: subject.lifecycle_state,
        locale: subject.locale ?? null,
        zoneinfo: subject.zoneinfo ?? null,
        display_name_ref: null,
        metadata_json: null,
        created_at: subject.created_at,
        updated_at: subject.updated_at,
        deleted_at: subject.deleted_at,
      },
    ];
  }

  async updateProfileRuntimeFields(
    profileId: string,
    input: {
      lifecycleState: IdentityLifecycleState;
      locale?: string | null;
      zoneinfo?: string | null;
    }
  ): Promise<boolean> {
    const subjectId = await this.lookupSubjectIdForProfile(profileId);
    if (!subjectId) return false;
    return this.writeSubjectProfileDocument(subjectId, {
      locale: input.locale ?? null,
      zoneinfo: input.zoneinfo ?? null,
    });
  }

  private async lookupSubjectIdForProfile(profileId: string): Promise<string | null> {
    const candidate = this.resolveSubjectIdFromProfileRef(profileId);
    const direct = await this.findSubjectById(candidate, { includeInactive: true });
    if (direct) return direct.id;
    const raw = await this.findSubjectById(profileId, { includeInactive: true });
    return raw?.id ?? null;
  }

  async createProfileAttributeValue(
    input: CreateProfileAttributeValueInput
  ): Promise<ProfileAttributeValueRow> {
    return this.upsertProfileAttributeValue(input);
  }

  async upsertProfileAttributeValue(
    input: CreateProfileAttributeValueInput
  ): Promise<ProfileAttributeValueRow> {
    assertProfileAttributeStorageBoundary(input);

    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: ProfileAttributeValueRow = {
      id,
      tenant_id: tenantId,
      profile_id: input.profile_id,
      catalog_entry_id: input.catalog_entry_id,
      value_type: input.value_type,
      value_json: encodeJson(input.value),
      value_storage_ref: input.value_storage_ref ?? null,
      value_hash: input.value_hash ?? null,
      classification: input.classification ?? 'internal',
      purpose: input.purpose ?? null,
      is_primary: input.is_primary ? 1 : 0,
      display_order: input.display_order ?? 0,
      lifecycle_state: input.lifecycle_state ?? 'active',
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };

    const subjectId = await this.lookupSubjectIdForProfile(input.profile_id);
    if (subjectId) {
      const entryValue =
        row.lifecycle_state === 'deleted' || row.lifecycle_state === 'deleting'
          ? null
          : row.value_storage_ref
            ? ({ $ref: row.value_storage_ref } satisfies StoredProfileAttributeRef)
            : input.value;
      await this.writeSubjectProfileDocument(subjectId, {
        setEntries: { [input.catalog_entry_id]: entryValue },
      });
    }
    return row;
  }

  async transitionProfileAttributeValueLifecycle(
    attributeValueId: string,
    lifecycleState: IdentityLifecycleState
  ): Promise<boolean> {
    const match = /^profile-attribute:([^:]+):(.+)$/u.exec(attributeValueId);
    if (!match) return false;
    const [, userId, rawField] = match;
    const subjectId = `subject:${userId}`;
    if (lifecycleState !== 'deleted' && lifecycleState !== 'deleting') return true;
    const keysToRemove = [
      rawField,
      `field.canonical.${rawField}`,
      rawField === 'custom_attributes' ? 'field.canonical.custom_attributes' : rawField,
      rawField === 'address' ? 'field.canonical.address' : rawField,
    ];
    return this.writeSubjectProfileDocument(subjectId, { removeKeys: keysToRemove });
  }

  async createStructuredAttributeValue(
    input: CreateStructuredAttributeValueInput
  ): Promise<StructuredAttributeValueRow> {
    return this.upsertStructuredAttributeValue(input);
  }

  async upsertStructuredAttributeValue(
    input: CreateStructuredAttributeValueInput
  ): Promise<StructuredAttributeValueRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: StructuredAttributeValueRow = {
      id,
      tenant_id: tenantId,
      owner_type: input.owner_type,
      owner_id: input.owner_id,
      catalog_entry_id: input.catalog_entry_id,
      canonical_json: JSON.stringify(input.canonical),
      projected_index_json: encodeJson(input.projected_index),
      classification: input.classification ?? 'internal',
      lifecycle_state: input.lifecycle_state ?? 'active',
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };

    if (input.owner_type === 'subject') {
      await this.writeSubjectProfileDocument(input.owner_id, {
        setEntries: {
          [input.catalog_entry_id]:
            row.lifecycle_state === 'deleted' || row.lifecycle_state === 'deleting'
              ? null
              : input.canonical,
        },
      });
    }
    return row;
  }

  async transitionStructuredAttributeValueLifecycle(
    _structuredValueId: string,
    _lifecycleState: IdentityLifecycleState
  ): Promise<boolean> {
    return true;
  }

  async createContactPoint(input: CreateContactPointInput): Promise<ContactPointRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: ContactPointRow = {
      id,
      tenant_id: tenantId,
      subject_id: input.subject_id ?? null,
      account_id: input.account_id ?? null,
      contact_type: input.contact_type,
      purpose: input.purpose ?? 'primary',
      normalized_hash: input.normalized_hash,
      value_storage_ref: input.value_storage_ref,
      display_label: input.display_label ?? null,
      is_primary: input.is_primary ? 1 : 0,
      verification_state: input.verification_state ?? 'unverified',
      lifecycle_state: input.lifecycle_state ?? 'active',
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };

    const insertStmt: PreparedStatement = {
      sql: `INSERT INTO contact_points (
        id, tenant_id, subject_id, account_id, contact_type, purpose, normalized_hash,
        value_storage_ref, display_label, is_primary, verification_state, lifecycle_state,
        created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        row.id,
        row.tenant_id,
        row.subject_id,
        row.account_id,
        row.contact_type,
        row.purpose,
        row.normalized_hash,
        row.value_storage_ref,
        row.display_label,
        row.is_primary,
        row.verification_state,
        row.lifecycle_state,
        row.created_at,
        row.updated_at,
        row.deleted_at,
      ],
    };
    const webhooks = await this.buildContactWebhookOutboxStatements(
      row.account_id,
      row.subject_id,
      now
    );
    if (webhooks.length > 0) {
      await this.adapter.batch([insertStmt, ...webhooks]);
    } else {
      await this.adapter.execute(insertStmt.sql, insertStmt.params);
    }
    return row;
  }

  /** Marks an existing contact point unverified; a missing row is left alone. */
  async demoteContactPointVerification(id: string): Promise<void> {
    await this.adapter.execute(
      `UPDATE contact_points SET verification_state = 'unverified', updated_at = ?
        WHERE tenant_id = ? AND id = ? AND verification_state = 'verified'`,
      [getCurrentTimestamp(), this.tenantId, id]
    );
  }

  async upsertContactPoint(input: CreateContactPointInput): Promise<ContactPointRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: ContactPointRow = {
      id,
      tenant_id: tenantId,
      subject_id: input.subject_id ?? null,
      account_id: input.account_id ?? null,
      contact_type: input.contact_type,
      purpose: input.purpose ?? 'primary',
      normalized_hash: input.normalized_hash,
      value_storage_ref: input.value_storage_ref,
      display_label: input.display_label ?? null,
      is_primary: input.is_primary ? 1 : 0,
      verification_state: input.verification_state ?? 'unverified',
      lifecycle_state: input.lifecycle_state ?? 'active',
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };

    const upsertStmt: PreparedStatement = {
      sql: `INSERT INTO contact_points (
        id, tenant_id, subject_id, account_id, contact_type, purpose, normalized_hash,
        value_storage_ref, display_label, is_primary, verification_state, lifecycle_state,
        created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        subject_id = excluded.subject_id,
        account_id = excluded.account_id,
        contact_type = excluded.contact_type,
        purpose = excluded.purpose,
        normalized_hash = excluded.normalized_hash,
        value_storage_ref = excluded.value_storage_ref,
        display_label = excluded.display_label,
        is_primary = excluded.is_primary,
        verification_state = excluded.verification_state,
        lifecycle_state = excluded.lifecycle_state,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at`,
      params: [
        row.id,
        row.tenant_id,
        row.subject_id,
        row.account_id,
        row.contact_type,
        row.purpose,
        row.normalized_hash,
        row.value_storage_ref,
        row.display_label,
        row.is_primary,
        row.verification_state,
        row.lifecycle_state,
        row.created_at,
        row.updated_at,
        row.deleted_at,
      ],
    };
    const webhooks = await this.buildContactWebhookOutboxStatements(
      row.account_id,
      row.subject_id,
      now
    );
    if (webhooks.length > 0) {
      await this.adapter.batch([upsertStmt, ...webhooks]);
    } else {
      await this.adapter.execute(upsertStmt.sql, upsertStmt.params);
    }
    return row;
  }

  async findContactPointByNormalizedHash(
    normalizedHash: string,
    options?: { includeInactive?: boolean }
  ): Promise<ContactPointRow | null> {
    return this.adapter.queryOne<ContactPointRow>(
      `SELECT *
         FROM contact_points
        WHERE normalized_hash = ? AND tenant_id = ?${activeClause(options?.includeInactive)}
        LIMIT 1`,
      [normalizedHash, this.tenantId]
    );
  }

  async createContactVerification(
    input: CreateContactVerificationInput
  ): Promise<ContactVerificationRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: ContactVerificationRow = {
      id,
      tenant_id: tenantId,
      contact_point_id: input.contact_point_id,
      verification_type: input.verification_type,
      verification_state: input.verification_state,
      evidence_ref: input.evidence_ref ?? null,
      verified_at: input.verified_at ?? null,
      expires_at: input.expires_at ?? null,
      revoked_at: input.revoked_at ?? null,
      created_at: now,
      updated_at: now,
    };

    const current = await this.adapter.queryOne<{
      account_id: string | null;
      subject_id: string | null;
      verifications_json?: string | null;
    }>(
      'SELECT account_id, subject_id, verifications_json FROM contact_points WHERE id = ? AND tenant_id = ?',
      [row.contact_point_id, row.tenant_id]
    );
    let verifications: unknown[] = [];
    if (current?.verifications_json) {
      try {
        const parsed: unknown = JSON.parse(current.verifications_json);
        if (Array.isArray(parsed)) verifications = parsed;
      } catch {
        verifications = [];
      }
    }
    verifications.push(row);

    const updateStmt: PreparedStatement = {
      sql: `UPDATE contact_points
               SET verification_state = ?,
                   verification_type = ?,
                   verification_evidence_ref = ?,
                   verified_at = ?,
                   verification_expires_at = ?,
                   verification_revoked_at = ?,
                   verifications_json = ?,
                   updated_at = ?
             WHERE id = ? AND tenant_id = ?`,
      params: [
        row.verification_state,
        row.verification_type,
        row.evidence_ref,
        row.verified_at,
        row.expires_at,
        row.revoked_at,
        JSON.stringify(verifications),
        row.updated_at,
        row.contact_point_id,
        row.tenant_id,
      ],
    };
    const webhooks = current
      ? await this.buildContactWebhookOutboxStatements(
          current.account_id ?? null,
          current.subject_id ?? null,
          now
        )
      : [];
    if (webhooks.length > 0) {
      await this.adapter.batch([updateStmt, ...webhooks]);
    } else {
      await this.adapter.execute(updateStmt.sql, updateStmt.params);
    }
    return row;
  }

  async createIdentityBinding(input: CreateIdentityBindingInput): Promise<IdentityBindingRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: IdentityBindingRow = {
      id,
      tenant_id: tenantId,
      subject_id: input.subject_id ?? null,
      account_id: input.account_id ?? null,
      protocol: input.protocol,
      source_id: input.source_id,
      provider_subject_key_hash: input.provider_subject_key_hash,
      binding_kind: input.binding_kind ?? 'external_subject',
      lifecycle_state: input.lifecycle_state ?? 'active',
      assurance_level: input.assurance_level ?? null,
      trust_context_snapshot_id: input.trust_context_snapshot_id ?? null,
      metadata_json: encodeJson(input.metadata),
      created_at: now,
      updated_at: now,
      deleted_at: null,
      last_seen_at: input.last_seen_at ?? null,
    };

    await this.adapter.execute(
      `INSERT INTO identity_bindings (
        id, tenant_id, subject_id, account_id, protocol, source_id, provider_subject_key_hash,
        binding_kind, lifecycle_state, assurance_level, trust_context_snapshot_id, metadata_json,
        created_at, updated_at, deleted_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.tenant_id,
        row.subject_id,
        row.account_id,
        row.protocol,
        row.source_id,
        row.provider_subject_key_hash,
        row.binding_kind,
        row.lifecycle_state,
        row.assurance_level,
        row.trust_context_snapshot_id,
        row.metadata_json,
        row.created_at,
        row.updated_at,
        row.deleted_at,
        row.last_seen_at,
      ]
    );
    return row;
  }

  async findBindingByProviderSubjectHash(
    protocol: string,
    sourceId: string,
    providerSubjectKeyHash: string,
    options?: { includeInactive?: boolean }
  ): Promise<IdentityBindingRow | null> {
    return this.adapter.queryOne<IdentityBindingRow>(
      `SELECT *
         FROM identity_bindings
        WHERE protocol = ?
          AND source_id = ?
          AND provider_subject_key_hash = ?
          AND tenant_id = ?${activeClause(options?.includeInactive)}
        LIMIT 1`,
      [protocol, sourceId, providerSubjectKeyHash, this.tenantId]
    );
  }

  async recordResolutionEvent(
    input: RecordIdentityResolutionEventInput
  ): Promise<IdentityResolutionEventRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: IdentityResolutionEventRow = {
      id,
      tenant_id: tenantId,
      subject_id: input.subject_id ?? null,
      account_id: input.account_id ?? null,
      binding_id: input.binding_id ?? null,
      source_id: input.source_id,
      resolution_method: input.resolution_method,
      outcome: input.outcome,
      reason_codes_json: encodeStringArray(input.reason_codes),
      trace_ref: input.trace_ref ?? null,
      metadata_json: encodeJson(input.metadata),
      created_at: now,
    };

    await this.adapter.execute(
      `INSERT INTO core_audit_events (
        id, tenant_id, event_category, event_type, result, subject_id, account_id,
        resource_type, resource_id, payload_json, event_at, created_at
      ) VALUES (?, ?, 'identity_resolution', ?, ?, ?, ?, 'identity_binding', ?, ?, ?, ?)`,
      [
        row.id,
        row.tenant_id,
        row.resolution_method,
        row.outcome,
        row.subject_id,
        row.account_id,
        row.binding_id,
        JSON.stringify({
          source_id: row.source_id,
          resolution_method: row.resolution_method,
          outcome: row.outcome,
          binding_id: row.binding_id,
          reason_codes: input.reason_codes ?? null,
          trace_ref: row.trace_ref,
          metadata: input.metadata ?? null,
        }),
        row.created_at,
        row.created_at,
      ]
    );
    return row;
  }

  async createResolutionCandidate(
    input: CreateIdentityResolutionCandidateInput
  ): Promise<IdentityResolutionCandidateRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: IdentityResolutionCandidateRow = {
      id,
      tenant_id: tenantId,
      source_id: input.source_id,
      candidate_subject_id: input.candidate_subject_id ?? null,
      candidate_account_id: input.candidate_account_id ?? null,
      candidate_binding_id: input.candidate_binding_id ?? null,
      candidate_score: input.candidate_score,
      risk_tier: input.risk_tier ?? null,
      decision_state: input.decision_state ?? 'pending',
      reason_codes_json: encodeStringArray(input.reason_codes),
      review_task_id: input.review_task_id ?? null,
      created_at: now,
      updated_at: now,
      expires_at: input.expires_at ?? null,
    };

    await this.adapter.execute(
      `INSERT INTO identity_onboarding_operations (
        operation_id, operation_kind, tenant_id, source_id, subject_id, account_id,
        binding_id, candidate_score, risk_tier, status, reason_codes_json,
        review_task_id, facts_json, created_at, updated_at
      ) VALUES (?, 'resolution_candidate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.tenant_id,
        row.source_id,
        row.candidate_subject_id,
        row.candidate_account_id,
        row.candidate_binding_id,
        row.candidate_score,
        row.risk_tier,
        row.decision_state,
        row.reason_codes_json,
        row.review_task_id,
        JSON.stringify({ expires_at: row.expires_at }),
        row.created_at,
        row.updated_at,
      ]
    );
    return row;
  }

  async transitionResolutionCandidate(
    candidateId: string,
    decisionState: IdentityResolutionCandidateState
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE identity_onboarding_operations
          SET status = ?, updated_at = ?
        WHERE operation_id = ? AND tenant_id = ? AND operation_kind = 'resolution_candidate'`,
      [decisionState, getCurrentTimestamp(), candidateId, this.tenantId]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Records evidence. An id already recorded is left as it is and the stored evidence returned; an
   * id recorded for another subject is an error.
   */
  async createAssuranceEvidence(
    input: CreateAssuranceEvidenceInput
  ): Promise<AssuranceEvidenceRow> {
    const row = this.assuranceEvidenceRow(input, getCurrentTimestamp());
    await this.adapter.batch([
      { sql: ASSURANCE_EVIDENCE_INSERT, params: assuranceEvidenceParams(row) },
      this.subjectVersionBump(row.subject_id, row.created_at),
    ]);
    const stored = await this.findAssuranceEvidence(row.id);
    if (!stored || stored.subject_id !== row.subject_id) {
      throw new Error('assurance_evidence_id_conflict');
    }
    return stored;
  }

  /**
   * Records the evidence an account is created with (the tenant's default, or what the source
   * that provisions it asserts), in force at once: the account's creation is what is audited. It
   * is named by the tenant, subject and source, so a retried creation records it once, and
   * evidence revoked since is never brought back by one.
   */
  async recordInitialAssurance(
    subjectId: string,
    evidence: InitialAssuranceEvidence
  ): Promise<AssuranceEvidenceRow> {
    return this.createAssuranceEvidence({
      id: evidence.contentId
        ? await assuranceEvidenceId(evidence.contentId.kind, [
            this.tenantId,
            subjectId,
            ...evidence.contentId.parts,
          ])
        : await initialAssuranceEvidenceId(this.tenantId, subjectId, evidence),
      subject_id: subjectId,
      evidence_type: evidence.evidenceType,
      issuer_ref: evidence.issuerRef,
      assurance_framework: IAL_FRAMEWORK,
      assurance_level: evidence.level,
      verified_at: evidence.verifiedAt,
      expires_at: evidence.expiresAt ?? null,
    });
  }

  /**
   * The evidence one source (an evidence type and issuer, or every issuer of the type when
   * `anyIssuer`) has in force for an account, newest first, found by the account's user id. Read from the primary store: it decides what a write
   * that follows must replace.
   */
  async listActiveAssuranceEvidenceFromSource(
    legacyUserId: string,
    source: AssuranceEvidenceSource
  ): Promise<AssuranceEvidenceRow[]> {
    const rows = await this.adapter.query<AssuranceEvidenceRow>(
      `SELECT ${ASSURANCE_EVIDENCE_SELECT_COLUMNS('e.')}
         FROM identity_accounts a
         JOIN subject_verifications e
           ON e.tenant_id = a.tenant_id
          AND e.subject_id = a.primary_subject_id
          AND e.record_kind = 'assurance_evidence'
        WHERE a.tenant_id = ? AND a.user_id = ?
          AND e.evidence_type = ?${source.anyIssuer ? '' : ' AND e.issuer_ref = ?'}
          AND e.revoked_at IS NULL
        ORDER BY e.created_at DESC, e.id DESC`,
      [
        this.tenantId,
        legacyUserId,
        source.evidenceType,
        ...(source.anyIssuer ? [] : [source.issuerRef]),
      ],
      { consistencyClass: 'primary_required' }
    );
    return rows.map(normalizeAssuranceEvidenceRow);
  }

  /** A subject's evidence, newest first; revoked evidence only when asked for. */
  async listAssuranceEvidenceForSubject(
    subjectId: string,
    options?: { includeRevoked?: boolean }
  ): Promise<AssuranceEvidenceRow[]> {
    const rows = await this.adapter.query<AssuranceEvidenceRow>(
      `SELECT ${ASSURANCE_EVIDENCE_SELECT_COLUMNS()}
         FROM subject_verifications
        WHERE tenant_id = ? AND record_kind = 'assurance_evidence'
          AND subject_id = ?${options?.includeRevoked ? '' : ' AND revoked_at IS NULL'}
        ORDER BY created_at DESC, id DESC`,
      [this.tenantId, subjectId]
    );
    return rows.map(normalizeAssuranceEvidenceRow);
  }

  async findAssuranceEvidence(evidenceId: string): Promise<AssuranceEvidenceRow | null> {
    const row = await this.adapter.queryOne<AssuranceEvidenceRow>(
      `SELECT ${ASSURANCE_EVIDENCE_SELECT_COLUMNS()}
         FROM subject_verifications
        WHERE tenant_id = ? AND record_kind = 'assurance_evidence' AND id = ?`,
      [this.tenantId, evidenceId]
    );
    return row ? normalizeAssuranceEvidenceRow(row) : null;
  }

  /**
   * Revokes one piece of evidence, recording who revoked it. Whether it was revoked here (false
   * when it already was, or is not found).
   */
  async revokeAssuranceEvidence(
    evidenceId: string,
    revokedBy: string,
    at: number = getCurrentTimestamp()
  ): Promise<boolean> {
    const [result] = await this.adapter.batch([
      {
        sql: `UPDATE subject_verifications SET revoked_at = ?, revoked_by = ?, updated_at = ?
               WHERE tenant_id = ? AND record_kind = 'assurance_evidence' AND id = ? AND revoked_at IS NULL`,
        params: [at, revokedBy, at, this.tenantId, evidenceId],
      },
      this.subjectVersionBumpOfEvidence(evidenceId, at),
    ]);
    return (result?.rowsAffected ?? 0) > 0;
  }

  /**
   * Puts evidence recorded as pending (`IAL_FRAMEWORK_PENDING`) in force under the NIST framework.
   * Whether it was put in force here.
   */
  async activateAssuranceEvidence(evidenceId: string): Promise<boolean> {
    const now = getCurrentTimestamp();
    const [result] = await this.adapter.batch([
      {
        sql: `UPDATE subject_verifications SET assurance_framework = ?, updated_at = ?
               WHERE tenant_id = ? AND record_kind = 'assurance_evidence' AND id = ? AND assurance_framework = ?`,
        params: [IAL_FRAMEWORK, now, this.tenantId, evidenceId, IAL_FRAMEWORK_PENDING],
      },
      this.subjectVersionBumpOfEvidence(evidenceId, now),
    ]);
    return (result?.rowsAffected ?? 0) > 0;
  }

  /**
   * Replaces what one source asserts for a subject: its evidence still in force is revoked and
   * `input` (if any) recorded, in one batch. A source is an evidence type and issuer, such as
   * the SCIM client that provisions the person.
   *
   * Replacements of one subject are serialised (the subject row is locked first), so two at once
   * never both leave their evidence in force. A replacement whose evidence id is already recorded
   * changes nothing: a retried or late one never revokes what it, or a later one, recorded.
   */
  async replaceAssuranceEvidenceFromSource(
    subjectId: string,
    source: AssuranceEvidenceSource,
    input: Omit<CreateAssuranceEvidenceInput, 'subject_id' | 'evidence_type' | 'issuer_ref'> | null
  ): Promise<AssuranceEvidenceRow | null> {
    const now = getCurrentTimestamp();
    const row = input
      ? this.assuranceEvidenceRow(
          {
            ...input,
            subject_id: subjectId,
            evidence_type: source.evidenceType,
            issuer_ref: source.issuerRef,
          },
          now
        )
      : null;
    const statements: PreparedStatement[] = [
      // Takes the subject's row lock (PostgreSQL) and moves the person's version.
      this.subjectVersionBump(subjectId, now),
      {
        // With evidence to record, nothing is revoked once its id is recorded (by anyone: the id
        // is the table's key), so a retried or late replacement changes nothing.
        sql: `UPDATE subject_verifications SET revoked_at = ?, revoked_by = ?, updated_at = ?
               WHERE tenant_id = ? AND record_kind = 'assurance_evidence'
                 AND subject_id = ? AND evidence_type = ?${
                   source.anyIssuer ? '' : ' AND issuer_ref = ?'
                 }
                 AND revoked_at IS NULL${
                   row ? ' AND NOT EXISTS (SELECT 1 FROM subject_verifications WHERE id = ?)' : ''
                 }`,
        params: [
          now,
          source.issuerRef,
          now,
          this.tenantId,
          subjectId,
          source.evidenceType,
          ...(source.anyIssuer ? [] : [source.issuerRef]),
          ...(row ? [row.id] : []),
        ],
      },
    ];
    // A plain insert: an id taken meanwhile (by anyone) fails the whole batch, revocations and
    // all, rather than leaving only the revocations.
    if (row) {
      statements.push({
        sql: ASSURANCE_EVIDENCE_INSERT_STRICT,
        params: assuranceEvidenceParams(row),
      });
    }
    let failure: unknown = null;
    try {
      const results = await this.adapter.batch(statements);
      if (results.length !== statements.length || results.some((result) => !result.success)) {
        failure = new Error('assurance_evidence_replace_failed');
      }
    } catch (error) {
      failure = error;
    }
    if (!row) {
      if (failure) throw failure;
      return null;
    }
    // Recorded, here or by an earlier run of the same replacement: the stored evidence. Recorded
    // for someone else: a conflict.
    const stored = await this.findAssuranceEvidence(row.id);
    if (stored && stored.subject_id === subjectId) return stored;
    if (stored || !failure) throw new Error('assurance_evidence_id_conflict');
    // Not stored for this tenant: the id is another's (the key is the id alone), or the batch failed.
    const taken = await this.adapter.queryOne<{ id: string }>(
      'SELECT id FROM subject_verifications WHERE id = ?',
      [row.id]
    );
    if (taken) throw new Error('assurance_evidence_id_conflict');
    throw failure;
  }

  /**
   * Moves the person's version (the subject's `updated_at`, which the SCIM resource version is
   * made of) with a change of evidence, strictly forward even within one clock tick. It is part
   * of the same batch as the change, so the version never lags behind it.
   */
  private subjectVersionBump(subjectId: string | null, at: number): PreparedStatement {
    return {
      sql: `UPDATE identity_subjects
               SET ${SUBJECT_UPDATED_AT_FORWARD_SQL}
             WHERE tenant_id = ? AND id = ?`,
      params: [at, at, this.tenantId, subjectId],
    };
  }

  private subjectVersionBumpOfEvidence(evidenceId: string, at: number): PreparedStatement {
    return {
      sql: `UPDATE identity_subjects
               SET ${SUBJECT_UPDATED_AT_FORWARD_SQL}
             WHERE tenant_id = ? AND id = (
               SELECT subject_id FROM subject_verifications
                WHERE tenant_id = ? AND record_kind = 'assurance_evidence' AND id = ?
             )`,
      params: [at, at, this.tenantId, this.tenantId, evidenceId],
    };
  }

  private assuranceEvidenceRow(
    input: CreateAssuranceEvidenceInput,
    now: number
  ): AssuranceEvidenceRow {
    return {
      id: input.id ?? generateId(),
      tenant_id: resolveTenantId(this.tenantId, input.tenant_id),
      subject_id: input.subject_id,
      binding_id: input.binding_id ?? null,
      evidence_type: input.evidence_type,
      issuer_ref: input.issuer_ref ?? null,
      assurance_framework: input.assurance_framework ?? null,
      assurance_level: input.assurance_level ?? null,
      evidence_hash: input.evidence_hash ?? null,
      evidence_storage_ref: input.evidence_storage_ref ?? null,
      verified_at: input.verified_at ?? null,
      expires_at: input.expires_at ?? null,
      revoked_at: null,
      revoked_by: null,
      created_at: now,
      updated_at: now,
    };
  }

  async recordValueProvenance(input: CreateValueProvenanceInput): Promise<ValueProvenanceRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: ValueProvenanceRow = {
      id,
      tenant_id: tenantId,
      owner_table: input.owner_table,
      owner_id: input.owner_id,
      source_id: input.source_id,
      source_record_id: input.source_record_id ?? null,
      source_field_ref: input.source_field_ref ?? null,
      source_authority_contract_id: input.source_authority_contract_id ?? null,
      observed_at: input.observed_at ?? now,
      confidence_score: input.confidence_score ?? null,
      provenance_json: encodeJson(input.provenance),
      created_at: now,
    };

    const subjectId =
      input.owner_table === 'identity_subjects'
        ? input.owner_id
        : input.owner_table === 'profiles'
          ? await this.lookupSubjectIdForProfile(input.owner_id)
          : input.owner_table === 'identity_accounts'
            ? ((await this.findAccountById(input.owner_id, { includeInactive: true }))
                ?.primary_subject_id ?? null)
            : null;
    if (subjectId) {
      const subject = await this.findSubjectById(subjectId, { includeInactive: true });
      if (subject) {
        const current = parseJsonObjectRecord(subject.provenance_json);
        current[id] = {
          owner_table: row.owner_table,
          owner_id: row.owner_id,
          source_id: row.source_id,
          source_record_id: row.source_record_id,
          source_field_ref: row.source_field_ref,
          source_authority_contract_id: row.source_authority_contract_id,
          observed_at: row.observed_at,
          confidence_score: row.confidence_score,
          provenance: input.provenance ?? null,
          created_at: row.created_at,
        };
        await this.adapter.execute(
          `UPDATE identity_subjects
              SET provenance_json = ?, ${SUBJECT_UPDATED_AT_FORWARD_SQL}
            WHERE id = ? AND tenant_id = ?`,
          [JSON.stringify(current), now, now, subjectId, tenantId]
        );
      }
    }
    return row;
  }

  async recordSubjectLifecycleTimelineEvent(
    input: CreateSubjectLifecycleTimelineEventInput
  ): Promise<SubjectLifecycleTimelineEventRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: SubjectLifecycleTimelineEventRow = {
      id,
      tenant_id: tenantId,
      subject_id: input.subject_id ?? null,
      account_id: input.account_id ?? null,
      event_type: input.event_type,
      source_type: input.source_type ?? null,
      source_id: input.source_id ?? null,
      summary_json: encodeJson(input.summary),
      event_at: input.event_at ?? now,
      created_at: now,
    };

    await this.adapter.execute(
      `INSERT INTO core_audit_events (
        id, tenant_id, event_category, event_type, subject_id, account_id,
        resource_type, resource_id, payload_json, event_at, created_at
      ) VALUES (?, ?, 'subject_lifecycle', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.tenant_id,
        row.event_type,
        row.subject_id,
        row.account_id,
        row.source_type,
        row.source_id,
        row.summary_json ?? '{}',
        row.event_at,
        row.created_at,
      ]
    );
    return row;
  }

  async createContactPointSearchIndex(
    input: CreateContactPointSearchIndexInput
  ): Promise<ContactPointSearchIndexRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: ContactPointSearchIndexRow = {
      id,
      tenant_id: tenantId,
      contact_point_id: input.contact_point_id,
      index_kind: input.index_kind,
      index_value: input.index_value,
      index_version: input.index_version ?? 1,
      classification: input.classification ?? 'internal',
      status: input.status ?? 'active',
      created_at: now,
      updated_at: now,
    };

    const current = await this.adapter.queryOne<{
      search_hash?: string | null;
      domain_hash?: string | null;
      search_indexes_json?: string | null;
    }>(
      'SELECT search_hash, domain_hash, search_indexes_json FROM contact_points WHERE id = ? AND tenant_id = ?',
      [row.contact_point_id, row.tenant_id]
    );
    let indexes: unknown[] = [];
    if (current?.search_indexes_json) {
      try {
        const parsed: unknown = JSON.parse(current.search_indexes_json);
        if (Array.isArray(parsed)) indexes = parsed;
      } catch {
        indexes = [];
      }
    }
    indexes.push(row);
    const isDomain = row.index_kind.includes('domain');
    const nextSearchHash = isDomain ? (current?.search_hash ?? null) : row.index_value;
    const nextDomainHash = isDomain ? row.index_value : (current?.domain_hash ?? null);

    await this.adapter.execute(
      `UPDATE contact_points
          SET search_hash = ?,
              domain_hash = ?,
              search_indexes_json = ?,
              updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
      [
        nextSearchHash,
        nextDomainHash,
        JSON.stringify(indexes),
        row.updated_at,
        row.contact_point_id,
        row.tenant_id,
      ]
    );
    return row;
  }

  async createIdentityBindingLookupIndex(
    input: CreateIdentityBindingLookupIndexInput
  ): Promise<IdentityBindingLookupIndexRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: IdentityBindingLookupIndexRow = {
      id,
      tenant_id: tenantId,
      identity_binding_id: input.identity_binding_id,
      lookup_kind: input.lookup_kind,
      lookup_value: input.lookup_value,
      lookup_version: input.lookup_version ?? 1,
      status: input.status ?? 'active',
      created_at: now,
      updated_at: now,
    };

    const current = await this.adapter.queryOne<{
      lookup_indexes_json?: string | null;
    }>('SELECT lookup_indexes_json FROM identity_bindings WHERE id = ? AND tenant_id = ?', [
      row.identity_binding_id,
      row.tenant_id,
    ]);
    let indexes: unknown[] = [];
    if (current?.lookup_indexes_json) {
      try {
        const parsed: unknown = JSON.parse(current.lookup_indexes_json);
        if (Array.isArray(parsed)) indexes = parsed;
      } catch {
        indexes = [];
      }
    }
    indexes.push(row);

    await this.adapter.execute(
      `UPDATE identity_bindings
          SET lookup_kind = ?,
              lookup_hash = ?,
              lookup_hash_version = ?,
              lookup_indexes_json = ?,
              updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
      [
        row.lookup_kind,
        row.lookup_value,
        row.lookup_version,
        JSON.stringify(indexes),
        row.updated_at,
        row.identity_binding_id,
        row.tenant_id,
      ]
    );
    return row;
  }

  private async insertSubject(
    executor: IdentityExecutor | TransactionContext,
    input: CreateIdentitySubjectInput
  ): Promise<IdentitySubjectRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: IdentitySubjectRow = {
      id,
      tenant_id: tenantId,
      subject_type: input.subject_type ?? 'person',
      lifecycle_state: input.lifecycle_state ?? 'active',
      display_label: input.display_label ?? null,
      primary_account_id: input.primary_account_id ?? null,
      risk_tier: input.risk_tier ?? null,
      assurance_level: input.assurance_level ?? null,
      metadata_json: encodeJson(input.metadata),
      locale: input.locale ?? null,
      zoneinfo: input.zoneinfo ?? null,
      profile_json: encodeJsonObjectOrDefault(input.profile_json),
      provenance_json: encodeJsonObjectOrDefault(input.provenance_json),
      version: 1,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };

    await executor.execute(
      `INSERT INTO identity_subjects (
        id, tenant_id, subject_type, lifecycle_state, display_label, primary_account_id,
        risk_tier, assurance_level, metadata_json, locale, zoneinfo, profile_json,
        provenance_json, version, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.tenant_id,
        row.subject_type,
        row.lifecycle_state,
        row.display_label,
        row.primary_account_id,
        row.risk_tier,
        row.assurance_level,
        row.metadata_json,
        row.locale ?? null,
        row.zoneinfo ?? null,
        row.profile_json ?? '{}',
        row.provenance_json ?? '{}',
        row.version ?? 1,
        row.created_at,
        row.updated_at,
        row.deleted_at,
      ]
    );
    return row;
  }

  private async insertAccount(
    executor: IdentityExecutor | TransactionContext,
    input: CreateIdentityAccountInput
  ): Promise<IdentityAccountRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: IdentityAccountRow = {
      id,
      tenant_id: tenantId,
      account_type: input.account_type ?? 'user',
      registration_state: input.registration_state ?? 'registered',
      lifecycle_state: input.lifecycle_state ?? 'active',
      user_id: input.user_id ?? null,
      primary_subject_id: input.primary_subject_id ?? null,
      display_label: input.display_label ?? null,
      metadata_json: encodeJson(input.metadata),
      directory_publication_state: input.directory_publication_state ?? 'pending',
      account_route_generation: input.account_route_generation ?? 1,
      password_hash: input.password_hash ?? null,
      external_id: input.external_id ?? null,
      email_verified: toBooleanInt(input.email_verified),
      phone_number_verified: toBooleanInt(input.phone_number_verified),
      legal_hold_active: 0,
      pii_field_keys_json: JSON.stringify([...new Set(input.pii_field_keys ?? [])].sort()),
      custom_fields_json: encodeJsonObjectOrDefault(input.custom_fields_json),
      registration_pending_flow: input.registration_pending_flow ?? null,
      registration_pending_created_at: input.registration_pending_created_at ?? null,
      registration_pending_expires_at: input.registration_pending_expires_at ?? null,
      suspended_at: input.suspended_at ?? null,
      suspended_until: input.suspended_until ?? null,
      locked_at: input.locked_at ?? null,
      locked_until: input.locked_until ?? null,
      version: 1,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };

    const insertAccountStmt: PreparedStatement = {
      sql: `INSERT INTO identity_accounts (
        id, tenant_id, account_type, registration_state, lifecycle_state, user_id, primary_subject_id,
        display_label, metadata_json, directory_publication_state, account_route_generation,
        password_hash, external_id, email_verified, phone_number_verified, pii_field_keys_json,
        custom_fields_json, registration_pending_flow, registration_pending_created_at,
        registration_pending_expires_at, suspended_at, suspended_until, locked_at, locked_until,
        version, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        row.id,
        row.tenant_id,
        row.account_type,
        row.registration_state,
        row.lifecycle_state,
        row.user_id,
        row.primary_subject_id,
        row.display_label,
        row.metadata_json,
        row.directory_publication_state,
        row.account_route_generation,
        row.password_hash ?? null,
        row.external_id ?? null,
        row.email_verified ?? 0,
        row.phone_number_verified ?? 0,
        row.pii_field_keys_json ?? '[]',
        row.custom_fields_json ?? '{}',
        row.registration_pending_flow ?? null,
        row.registration_pending_created_at ?? null,
        row.registration_pending_expires_at ?? null,
        row.suspended_at ?? null,
        row.suspended_until ?? null,
        row.locked_at ?? null,
        row.locked_until ?? null,
        row.version ?? 1,
        row.created_at,
        row.updated_at,
        row.deleted_at,
      ],
    };
    const webhookStmt =
      row.account_type === 'user' && row.user_id && row.directory_publication_state === 'active'
        ? buildCoreAccountWebhookOutboxInsert({
            tenantId: row.tenant_id,
            userId: row.user_id,
            eventType: 'account.created',
            registrationState: row.registration_state,
          })
        : null;
    if (webhookStmt && executor === this.adapter) {
      await this.adapter.batch([insertAccountStmt, webhookStmt]);
    } else {
      await executor.execute(insertAccountStmt.sql, insertAccountStmt.params);
      if (webhookStmt) {
        await executor.execute(webhookStmt.sql, webhookStmt.params);
      }
    }
    return row;
  }

  private async insertSubjectAccountLink(
    executor: IdentityExecutor | TransactionContext,
    input: CreateSubjectAccountLinkInput
  ): Promise<SubjectAccountLinkRow> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const tenantId = resolveTenantId(this.tenantId, input.tenant_id);
    const row: SubjectAccountLinkRow = {
      id,
      tenant_id: tenantId,
      subject_id: input.subject_id,
      account_id: input.account_id,
      link_type: input.link_type ?? 'primary',
      lifecycle_state: input.lifecycle_state ?? 'active',
      source_ref: input.source_ref ?? null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };

    await executor.execute(
      `INSERT INTO subject_account_links (
        id, tenant_id, subject_id, account_id, link_type, lifecycle_state, source_ref,
        created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.tenant_id,
        row.subject_id,
        row.account_id,
        row.link_type,
        row.lifecycle_state,
        row.source_ref,
        row.created_at,
        row.updated_at,
        row.deleted_at,
      ]
    );
    return row;
  }
}

const ASSURANCE_EVIDENCE_COLUMNS = [
  'id',
  'tenant_id',
  'subject_id',
  'binding_id',
  'evidence_type',
  'issuer_ref',
  'assurance_framework',
  'assurance_level',
  'evidence_hash',
  'evidence_storage_ref',
  'verified_at',
  'expires_at',
  'revoked_at',
  'revoked_by',
  'created_at',
  'updated_at',
] as const;

function ASSURANCE_EVIDENCE_SELECT_COLUMNS(prefix = ''): string {
  return ASSURANCE_EVIDENCE_COLUMNS.map((col) => `${prefix}${col}`).join(', ');
}

const ASSURANCE_EVIDENCE_INSERT_STRICT = `INSERT INTO subject_verifications (
    id, record_kind, tenant_id, subject_id, binding_id, evidence_type, issuer_ref,
    assurance_framework, assurance_level, evidence_hash, evidence_storage_ref,
    verified_at, expires_at, revoked_at, revoked_by, created_at, updated_at
  ) VALUES (?, 'assurance_evidence', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const ASSURANCE_EVIDENCE_INSERT = `${ASSURANCE_EVIDENCE_INSERT_STRICT}
  ON CONFLICT(id) DO NOTHING`;

function assuranceEvidenceParams(row: AssuranceEvidenceRow): unknown[] {
  return [
    row.id,
    row.tenant_id,
    row.subject_id,
    row.binding_id,
    row.evidence_type,
    row.issuer_ref,
    row.assurance_framework,
    row.assurance_level,
    row.evidence_hash,
    row.evidence_storage_ref,
    row.verified_at === null || row.verified_at === undefined ? null : String(row.verified_at),
    row.expires_at === null || row.expires_at === undefined ? null : String(row.expires_at),
    row.revoked_at,
    row.revoked_by,
    row.created_at,
    row.updated_at,
  ];
}

/** Times as numbers, whichever store the row came from (PostgreSQL returns BIGINT as text). */
export function normalizeAssuranceEvidenceRow<T extends Partial<AssuranceEvidenceRow>>(row: T): T {
  const time = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  return {
    ...row,
    ...('verified_at' in row ? { verified_at: time(row.verified_at) } : {}),
    ...('expires_at' in row ? { expires_at: time(row.expires_at) } : {}),
    ...('revoked_at' in row ? { revoked_at: time(row.revoked_at) } : {}),
    ...('created_at' in row ? { created_at: Number(row.created_at) } : {}),
    ...('updated_at' in row ? { updated_at: Number(row.updated_at) } : {}),
  };
}
