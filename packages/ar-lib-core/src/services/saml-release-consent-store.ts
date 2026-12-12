/**
 * A person's information release decision on a SAML service provider, kept in their account
 * database (`protocol_release_consents`, `protocol = 'saml'`, `target_id = spEntityId`), with the
 * withdrawal generation (`revocation_generation`) it is valid under and its audit history
 * (`core_audit_events`, `event_category = 'consent'`).
 *
 * SAML has no token to carry an approval after the response: an approval answers the request it
 * was given for (the assertion is built from it), and the record only decides whether the next
 * request asks again, and is what the person sees and withdraws. Every new decision moves the
 * record's revision on: a request resumed after the person decided uses the decision only while it
 * is still the current one (a later decision in another tab, or a withdrawal, wins).
 *
 * Item names are the release item keys (`samlReleaseItemKey`), never values.
 */
import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import { parseStoredTrustPolicyObject } from '../utils/consent-statements';
import type {
  InformationReleaseAsk,
  ReleaseApprovalBasis,
  ReleaseConsentRecord,
} from './information-release-consent';

export interface SamlSpReleaseConsentKey {
  tenantId: string;
  userId: string;
  spEntityId: string;
}

/** The current decision, as the next request reads it. */
export interface SamlSpReleaseConsentRecord extends ReleaseConsentRecord {
  /** The person refused the SP (no assertion): nothing of it is reused. */
  refused: boolean;
  /** Moves on with every decision; a resumed request uses only the one it was decided at. */
  revision: number;
}

/** A decision to record. */
export interface SamlSpReleaseDecision {
  presented: readonly string[];
  approved: readonly string[];
  declined: readonly string[];
  mode: InformationReleaseAsk;
  basis: ReleaseApprovalBasis;
  refused: boolean;
  /**
   * What each presented item was called on the consent screen (item key → label), kept so the
   * account page names what was decided rather than showing attribute OIDs. Absent: not kept.
   */
  labels?: Readonly<Record<string, string>>;
}

/** The most labels a record keeps, and the longest; the rest are dropped (the key still shows). */
const MAX_LABELS = 100;
const MAX_LABEL_LENGTH = 200;

/** The labels to store: those of the presented items, as a sorted JSON object; null when none. */
function labelsJson(decision: SamlSpReleaseDecision): string | null {
  if (!decision.labels) return null;
  const presented = new Set(decision.presented);
  const entries = Object.entries(decision.labels)
    .filter(
      ([key, label]) =>
        presented.has(key) &&
        typeof label === 'string' &&
        label.trim().length > 0 &&
        label.length <= MAX_LABEL_LENGTH
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_LABELS);
  return entries.length > 0 ? JSON.stringify(Object.fromEntries(entries)) : null;
}

/** The stored labels (key → label); null when there are none or they cannot be read. */
function readLabels(value: string | null | undefined): Record<string, string> | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed as Record<string, unknown>)
      .filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' &&
          entry[1].trim().length > 0 &&
          entry[1].length <= MAX_LABEL_LENGTH
      )
      .slice(0, MAX_LABELS);
    return entries.length > 0 ? Object.fromEntries(entries) : null;
  } catch {
    return null;
  }
}

/** Thrown when a withdrawal (or another decision) moved on before this one could be recorded. */
export const SAML_SP_RELEASE_CONSENT_CHANGED = 'saml_sp_release_consent_changed';

export function isSamlSpReleaseConsentChanged(error: unknown): boolean {
  return error instanceof Error && error.message === SAML_SP_RELEASE_CONSENT_CHANGED;
}

function keyParams(key: SamlSpReleaseConsentKey): string[] {
  return [key.tenantId, key.userId, key.spEntityId];
}

function sortedJson(names: readonly string[]): string {
  return JSON.stringify([...new Set(names)].sort());
}

function readNames(value: unknown): string[] | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((name) => typeof name === 'string')
      ? [...new Set(parsed)].sort()
      : null;
  } catch {
    return null;
  }
}

const ASK_VALUES: readonly InformationReleaseAsk[] = ['once', 'every_time', 'when_items_change'];
const BASIS_VALUES: readonly ReleaseApprovalBasis[] = ['user', 'trust', 'not_asked'];
const isOn = (value: unknown): boolean => value === true || Number(value) === 1;

/** The withdrawal generation (0 until the first withdrawal), read from the primary. */
export async function findSamlSpReleaseConsentGeneration(
  account: DatabaseAdapter,
  key: SamlSpReleaseConsentKey
): Promise<number> {
  const row = await account.queryOne<{ revocation_generation: number | string }>(
    `SELECT revocation_generation
       FROM protocol_release_consents
      WHERE tenant_id = ? AND protocol = 'saml' AND user_id = ? AND target_id = ?`,
    keyParams(key),
    { consistencyClass: 'primary_required' }
  );
  return row ? Number(row.revocation_generation) : 0;
}

interface RecordRow {
  presented_json: string | null;
  approved_json: string | null;
  declined_json: string | null;
  mode: string | null;
  basis: string | null;
  refused: number | string | boolean;
  decision_revision: number | string;
  consent_generation: number | string;
  revocation_generation: number | string;
  decided_at: number | string | null;
}

function readRecord(row: RecordRow): SamlSpReleaseConsentRecord | null {
  const presented = readNames(row.presented_json);
  const approved = readNames(row.approved_json);
  const declined = readNames(row.declined_json);
  const revision = Number(row.decision_revision);
  const decidedAt = row.decided_at == null ? NaN : Number(row.decided_at);
  // A record that cannot be read answers nothing (the person is asked), never "approved".
  if (
    !presented ||
    !approved ||
    !declined ||
    !ASK_VALUES.includes(row.mode as InformationReleaseAsk) ||
    !BASIS_VALUES.includes(row.basis as ReleaseApprovalBasis) ||
    !Number.isSafeInteger(revision) ||
    !Number.isSafeInteger(decidedAt)
  ) {
    return null;
  }
  return {
    presented,
    approved,
    declined,
    mode: row.mode as InformationReleaseAsk,
    basis: row.basis as ReleaseApprovalBasis,
    decidedAt,
    refused: row.refused === true || Number(row.refused) === 1,
    revision,
  };
}

/**
 * The current decision, from the primary: none when it was made under another withdrawal
 * generation than `consentGeneration` (the current one).
 */
export async function findSamlSpReleaseConsent(
  account: DatabaseAdapter,
  input: SamlSpReleaseConsentKey & { consentGeneration: number }
): Promise<SamlSpReleaseConsentRecord | null> {
  const row = await account.queryOne<RecordRow>(
    `SELECT presented_json, approved_json, declined_json,
            release_mode AS mode, release_basis AS basis, refused,
            decision_revision, consent_generation, revocation_generation, decided_at
       FROM protocol_release_consents
      WHERE tenant_id = ? AND protocol = 'saml' AND user_id = ? AND target_id = ?
        AND status IN ('active', 'refused')`,
    keyParams(input),
    { consistencyClass: 'primary_required' }
  );
  if (
    !row ||
    Number(row.consent_generation) !== input.consentGeneration ||
    Number(row.revocation_generation) !== input.consentGeneration
  ) {
    return null;
  }
  return readRecord(row);
}

/**
 * Record a decision, only under the current withdrawal generation: the record and its history
 * entry are written together (all or nothing), and the history only when the record now carries
 * this write. Returns the decision's revision. Throws SAML_SP_RELEASE_CONSENT_CHANGED when the
 * generation moved on (a withdrawal), or another decision replaced this one at once.
 */
export async function recordSamlSpReleaseDecision(
  account: DatabaseAdapter,
  input: SamlSpReleaseConsentKey & {
    consentGeneration: number;
    decision: SamlSpReleaseDecision;
    /** Names this write, so its own row is told apart from a concurrent one. */
    operationId: string;
    now: number;
    history?: { userAgent?: string | null; ipAddressHash?: string | null };
    /**
     * The revision of the record this decision carries answers from: written only while that is
     * still the current one (a decision made meanwhile, in another tab, wins).
     */
    expectedRevision?: number;
  }
): Promise<{ revision: number }> {
  const { decision } = input;
  const revisionGuard = input.expectedRevision !== undefined;
  const nextStatus = decision.refused ? 'refused' : 'active';
  const values = [
    sortedJson(decision.presented),
    sortedJson(decision.approved),
    sortedJson(decision.declined),
    decision.mode,
    decision.basis,
    decision.refused ? 1 : 0,
    labelsJson(decision),
  ];

  // A decision carrying earlier answers replaces the record they came from, and only that one: an
  // update of the row at that revision under the same generation (no row, or another revision or
  // generation by now, changes nothing and the check below throws). It never transitions a
  // 'revoked' row, so a withdrawal that marked the row revoked meanwhile cannot be undone by it.
  const guardedStatements: PreparedStatement[] = [
    {
      sql: `UPDATE protocol_release_consents
               SET status = ?,
                   presented_json = ?, approved_json = ?, declined_json = ?,
                   release_mode = ?, release_basis = ?, refused = ?, labels_json = ?,
                   decision_revision = decision_revision + 1,
                   operation_id = ?, decided_at = ?, updated_at = ?
             WHERE tenant_id = ? AND protocol = 'saml' AND user_id = ? AND target_id = ?
               AND status IN ('active', 'refused')
               AND decision_revision = ?
               AND consent_generation = ?
               AND revocation_generation = ?`,
      params: [
        nextStatus,
        ...values,
        input.operationId,
        input.now,
        input.now,
        ...keyParams(input),
        input.expectedRevision ?? 0,
        input.consentGeneration,
        input.consentGeneration,
      ],
    },
  ];

  const unguardedStatements: PreparedStatement[] = [
    {
      sql: `UPDATE protocol_release_consents
               SET status = ?,
                   presented_json = ?, approved_json = ?, declined_json = ?,
                   release_mode = ?, release_basis = ?, refused = ?, labels_json = ?,
                   decision_revision = CASE
                     WHEN status = 'revoked' THEN 1
                     ELSE decision_revision + 1
                   END,
                   consent_generation = ?,
                   operation_id = ?,
                   decided_at = ?,
                   created_at = CASE WHEN status = 'revoked' THEN ? ELSE created_at END,
                   updated_at = ?
             WHERE tenant_id = ? AND protocol = 'saml' AND user_id = ? AND target_id = ?
               AND revocation_generation = ?`,
      params: [
        nextStatus,
        ...values,
        input.consentGeneration,
        input.operationId,
        input.now,
        input.now,
        input.now,
        ...keyParams(input),
        input.consentGeneration,
      ],
    },
    {
      sql: `INSERT INTO protocol_release_consents (
              id, tenant_id, protocol, user_id, target_id, status,
              presented_json, approved_json, declined_json,
              release_mode, release_basis, refused, labels_json,
              decision_revision, consent_generation, revocation_generation,
              operation_id, decided_at, created_at, updated_at
            )
            SELECT ?, ?, 'saml', ?, ?, ?,
                   ?, ?, ?,
                   ?, ?, ?, ?,
                   1, 0, 0,
                   ?, ?, ?, ?
             WHERE ? = 0
               AND NOT EXISTS (
                 SELECT 1 FROM protocol_release_consents
                  WHERE tenant_id = ? AND protocol = 'saml' AND user_id = ? AND target_id = ?
               )
            ON CONFLICT (tenant_id, protocol, user_id, target_id) DO UPDATE SET
              status = excluded.status,
              presented_json = excluded.presented_json,
              approved_json = excluded.approved_json,
              declined_json = excluded.declined_json,
              release_mode = excluded.release_mode,
              release_basis = excluded.release_basis,
              refused = excluded.refused,
              labels_json = excluded.labels_json,
              decision_revision = CASE
                WHEN protocol_release_consents.status = 'revoked' THEN 1
                ELSE protocol_release_consents.decision_revision + 1
              END,
              consent_generation = 0,
              operation_id = excluded.operation_id,
              decided_at = excluded.decided_at,
              updated_at = excluded.updated_at
             WHERE protocol_release_consents.revocation_generation = 0`,
      params: [
        crypto.randomUUID(),
        input.tenantId,
        input.userId,
        input.spEntityId,
        nextStatus,
        ...values,
        input.operationId,
        input.now,
        input.now,
        input.now,
        input.consentGeneration,
        ...keyParams(input),
      ],
    },
  ];

  const metadata = {
    protocol: 'saml',
    release: {
      presented: [...new Set(decision.presented)].sort(),
      approved: [...new Set(decision.approved)].sort(),
      declined: [...new Set(decision.declined)].sort(),
      mode: decision.mode,
      basis: decision.basis,
      refused: decision.refused,
    },
  };

  const statements: PreparedStatement[] = [
    ...(revisionGuard ? guardedStatements : unguardedStatements),
    {
      sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type,
              actor_type, actor_id, subject_id, subject_type,
              client_id, saml_sp_id, resource_type, resource_id,
              ip_address_hash, user_agent, payload_json, created_at
            )
            SELECT ?, ?, 'consent', ?,
                   'user', ?, ?, 'user',
                   ?, ?, 'saml_sp', ?,
                   ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM protocol_release_consents
                WHERE tenant_id = ? AND protocol = 'saml' AND user_id = ? AND target_id = ?
                  AND operation_id = ? AND status IN ('active', 'refused')
             )`,
      params: [
        crypto.randomUUID(),
        input.tenantId,
        decision.refused ? 'denied' : 'granted',
        input.userId,
        input.userId,
        input.spEntityId,
        input.spEntityId,
        input.spEntityId,
        input.history?.ipAddressHash ?? null,
        input.history?.userAgent ?? null,
        JSON.stringify({
          scopes_before: null,
          scopes_after: null,
          metadata,
        }),
        input.now,
        ...keyParams(input),
        input.operationId,
      ],
    },
  ];
  await account.batch(statements);
  const row = await account.queryOne<{
    decision_revision: number | string;
    operation_id: string | null;
    consent_generation: number | string;
    revocation_generation: number | string;
    status: string;
  }>(
    `SELECT decision_revision, operation_id, consent_generation, revocation_generation, status
       FROM protocol_release_consents
      WHERE tenant_id = ? AND protocol = 'saml' AND user_id = ? AND target_id = ?`,
    keyParams(input),
    { consistencyClass: 'primary_required' }
  );
  if (
    !row ||
    (row.status !== 'active' && row.status !== 'refused') ||
    row.operation_id !== input.operationId ||
    Number(row.consent_generation) !== input.consentGeneration ||
    Number(row.revocation_generation) !== input.consentGeneration
  ) {
    throw new Error(SAML_SP_RELEASE_CONSENT_CHANGED);
  }
  return { revision: Number(row.decision_revision) };
}

/**
 * Withdraw the person's decision on the SP: `revocation_generation` moves on (a request in flight
 * issues nothing under the old one), the row is marked `'revoked'`, and the withdrawal is kept in
 * `core_audit_events`, in one batch. Returns whether there was a decision to withdraw.
 */
export async function withdrawSamlSpReleaseConsent(
  account: DatabaseAdapter,
  input: SamlSpReleaseConsentKey & { now: number; userAgent?: string | null }
): Promise<{ withdrawn: boolean }> {
  const existing = await account.queryOne<{ target_id: string }>(
    `SELECT target_id FROM protocol_release_consents
      WHERE tenant_id = ? AND protocol = 'saml' AND user_id = ? AND target_id = ?
        AND status IN ('active', 'refused')
        AND consent_generation = revocation_generation`,
    keyParams(input),
    { consistencyClass: 'primary_required' }
  );
  await account.batch([
    {
      sql: `INSERT INTO protocol_release_consents (
              id, tenant_id, protocol, user_id, target_id, status,
              revocation_generation, revoked_at, created_at, updated_at
            )
            VALUES (?, ?, 'saml', ?, ?, 'revoked', 1, ?, ?, ?)
            ON CONFLICT (tenant_id, protocol, user_id, target_id) DO UPDATE SET
              status = 'revoked',
              presented_json = NULL,
              approved_json = NULL,
              declined_json = NULL,
              labels_json = NULL,
              release_mode = NULL,
              release_basis = NULL,
              operation_id = NULL,
              decided_at = NULL,
              revocation_generation = protocol_release_consents.revocation_generation + 1,
              revoked_at = CASE
                WHEN protocol_release_consents.revoked_at IS NULL
                  OR protocol_release_consents.revoked_at < excluded.revoked_at
                  THEN excluded.revoked_at
                ELSE protocol_release_consents.revoked_at
              END,
              updated_at = CASE
                WHEN protocol_release_consents.updated_at < excluded.updated_at
                  THEN excluded.updated_at
                ELSE protocol_release_consents.updated_at
              END`,
      params: [
        crypto.randomUUID(),
        input.tenantId,
        input.userId,
        input.spEntityId,
        input.now,
        input.now,
        input.now,
      ],
    },
    {
      sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type,
              actor_type, actor_id, subject_id, subject_type,
              client_id, saml_sp_id, resource_type, resource_id,
              ip_address_hash, user_agent, payload_json, created_at
            ) VALUES (?, ?, 'consent', 'revoked', 'user', ?, ?, 'user', ?, ?, 'saml_sp', ?, NULL, ?, ?, ?)`,
      params: [
        crypto.randomUUID(),
        input.tenantId,
        input.userId,
        input.userId,
        input.spEntityId,
        input.spEntityId,
        input.spEntityId,
        input.userAgent ?? null,
        JSON.stringify({
          scopes_before: null,
          scopes_after: null,
          metadata: { protocol: 'saml' },
        }),
        input.now,
      ],
    },
  ]);
  return { withdrawn: Boolean(existing) };
}

/** A person's decisions on SAML SPs, newest first (for the account page). */
export interface SamlSpReleaseConsentListRow {
  sp_entity_id: string;
  approved_json: string;
  declined_json: string;
  labels_json: string | null;
  basis: string;
  refused: number | string | boolean;
  decided_at: number | string;
  created_at: number | string;
}

export async function listSamlSpReleaseConsents(
  account: DatabaseAdapter,
  input: { tenantId: string; userId: string }
): Promise<SamlSpReleaseConsentListRow[]> {
  return account.query<SamlSpReleaseConsentListRow>(
    // Only active/refused decisions under the current withdrawal generation.
    `SELECT c.target_id AS sp_entity_id,
            c.approved_json,
            c.declined_json,
            c.labels_json,
            c.release_basis AS basis,
            c.refused,
            c.decided_at,
            c.created_at
       FROM protocol_release_consents c
      WHERE c.tenant_id = ? AND c.protocol = 'saml' AND c.user_id = ?
        AND c.status IN ('active', 'refused')
        AND c.consent_generation = c.revocation_generation
      ORDER BY c.decided_at DESC`,
    [input.tenantId, input.userId]
  );
}

/** A decision on a SAML SP as the account page shows it, with the SP's name. */
export interface SamlSpReleaseConsentWithProvider {
  spEntityId: string;
  spName: string | null;
  decidedAt: number;
  /**
   * How a new sign-in to the SP is approved today without asking (its trust), whatever the record
   * says; null when the person's decision counts.
   */
  currentBasis: 'trust' | null;
  release: {
    basis: ReleaseApprovalBasis;
    approved: string[];
    declined: string[];
    refused: boolean;
    /** What the items were called on the consent screen (item key → label), when kept. */
    labels?: Record<string, string>;
  } | null;
}

/**
 * A person's decisions on SAML SPs with each SP's name. Decisions are kept with the person in
 * their account database, the SPs are tenant metadata: read from each and joined here. A record
 * that cannot be read is shown without its items (never as "nothing approved").
 */
export async function listSamlSpReleaseConsentsWithProviders(input: {
  accountCore: DatabaseAdapter;
  tenantMetadata: DatabaseAdapter;
  tenantId: string;
  userId: string;
}): Promise<SamlSpReleaseConsentWithProvider[]> {
  const rows = await listSamlSpReleaseConsents(input.accountCore, input);
  if (rows.length === 0) return [];
  const providers = await input.tenantMetadata.query<{
    id?: string;
    name: string | null;
    entity_id?: string | null;
    config_json: string;
    trust_policy_json?: string | null;
  }>(
    `SELECT id, name, entity_id, config_json, trust_policy_json
       FROM external_identity_providers
      WHERE tenant_id = ? AND provider_type = 'saml_sp'`,
    [input.tenantId]
  );
  const names = new Map<string, string>();
  const trusted = new Set<string>();
  for (const provider of providers) {
    let entityId: string | undefined =
      typeof provider.entity_id === 'string' && provider.entity_id ? provider.entity_id : undefined;
    try {
      const parsedEntityId = (JSON.parse(provider.config_json) as { entityId?: unknown }).entityId;
      if (typeof parsedEntityId === 'string' && parsedEntityId) entityId = parsedEntityId;
    } catch {
      // A provider whose configuration cannot be read has no name from config_json.
    }
    if (entityId && provider.name) names.set(entityId, provider.name);
    const policy = parseStoredTrustPolicyObject(provider.trust_policy_json);
    if (
      policy &&
      isOn(policy.is_active ?? 1) &&
      (isOn(policy.trusted) || isOn(policy.skip_authorization_consent))
    ) {
      if (entityId) trusted.add(entityId);
      if (typeof provider.id === 'string' && provider.id) trusted.add(provider.id);
    }
  }
  return rows.map((row) => {
    const approved = readNames(row.approved_json);
    const declined = readNames(row.declined_json);
    const labels = readLabels(row.labels_json);
    const basis = BASIS_VALUES.includes(row.basis as ReleaseApprovalBasis)
      ? (row.basis as ReleaseApprovalBasis)
      : null;
    return {
      spEntityId: row.sp_entity_id,
      spName: names.get(row.sp_entity_id) ?? null,
      decidedAt: Number(row.decided_at),
      currentBasis: trusted.has(row.sp_entity_id) ? 'trust' : null,
      release:
        approved && declined && basis
          ? {
              basis,
              approved,
              declined,
              refused: row.refused === true || Number(row.refused) === 1,
              ...(labels ? { labels } : {}),
            }
          : null,
    };
  });
}
