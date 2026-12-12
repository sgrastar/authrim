import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import type { InformationReleaseAsk, ReleaseApprovalBasis } from './information-release-consent';
import {
  automaticReleaseApproval,
  readInformationReleaseConsentSetting,
} from './information-release-consent';
import {
  parseStoredTrustPolicyObject,
  resolveSignInConfirmationPolicy,
} from '../utils/consent-statements';

/** The information release decision written with the scope consent (claim names only). */
export interface OAuthClientReleaseDecision {
  presented: readonly string[];
  approved: readonly string[];
  declined: readonly string[];
  mode: InformationReleaseAsk;
  basis: ReleaseApprovalBasis;
}

/** The history entry written in the same atomic operation as the consent (`core_audit_events`). */
export interface OAuthClientConsentHistoryEntry {
  action: 'granted' | 'updated' | 'scopes_updated';
  scopesBefore?: string[] | null;
  scopesAfter: string[];
  ipAddressHash?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown>;
}

export interface UpsertOAuthClientConsentInput {
  consentId: string;
  userId: string;
  clientId: string;
  tenantId: string;
  scope: string;
  selectedScopesJson?: string | null;
  grantedAt: number;
  expiresAt?: number | null;
  privacyPolicyVersion?: string | null;
  tosVersion?: string | null;
  now: number;
  /**
   * The user's consent withdrawal generation for the client the consent is given under, read
   * beforehand. The consent is written only while it is still current (one atomic statement), so
   * an approval racing a withdrawal records nothing.
   */
  consentGeneration: number;
  /**
   * The information release decision, written in the same statement. Left out, the release
   * columns keep what they were (an update) or stay empty (a new consent).
   */
  release?: OAuthClientReleaseDecision;
  /**
   * The history of this decision, written in the same atomic operation: only when the consent
   * itself was written (a withdrawal racing it leaves neither).
   */
  history?: OAuthClientConsentHistoryEntry;
}

/** Thrown when a withdrawal moved the generation on before the consent could be recorded. */
export const OAUTH_CLIENT_CONSENT_GENERATION_CHANGED = 'oauth_client_consent_generation_changed';

export function isOAuthClientConsentGenerationChanged(error: unknown): boolean {
  return error instanceof Error && error.message === OAUTH_CLIENT_CONSENT_GENERATION_CHANGED;
}

export interface UpsertOAuthClientConsentResult {
  id: string;
  consentVersion: number;
  createdAt: number | string;
  updatedAt: number;
  inserted: boolean;
}

function isUniqueConstraintError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    const message = current instanceof Error ? current.message : String(current);
    if (/unique constraint|duplicate key|duplicate entry|already exists/iu.test(message)) {
      return true;
    }
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }

  return false;
}

interface ExistingConsentRow {
  id: string;
  status: string;
  created_at: number | string;
  consent_version: number | string | null;
}

async function findOAuthClientConsent(
  adapter: DatabaseAdapter,
  input: UpsertOAuthClientConsentInput
): Promise<ExistingConsentRow | null> {
  return adapter.queryOne<ExistingConsentRow>(
    `SELECT id, status, created_at, consent_version
       FROM protocol_release_consents
      WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND target_id = ?`,
    [input.tenantId, input.userId, input.clientId]
  );
}

const RELEASE_UPDATE_COLUMNS = `,
            presented_json = ?,
            approved_json = ?,
            declined_json = ?,
            release_mode = ?,
            release_basis = ?,
            decided_at = ?`;

const NO_RELEASE_PARAMS = [null, null, null, null, null, null];

function sortedJson(names: readonly string[]): string {
  return JSON.stringify([...new Set(names)].sort());
}

function releaseParams(release: OAuthClientReleaseDecision, now: number): unknown[] {
  return [
    sortedJson(release.presented),
    sortedJson(release.approved),
    sortedJson(release.declined),
    release.mode,
    release.basis,
    now,
  ];
}

/**
 * Run the consent's statement, with its history entry when there is one. The entry is written in
 * the same batch (all or nothing), and only if the consent row now carries this write (its
 * consent_version, updated_at, and active generation), so a write the generation condition refused
 * leaves no history.
 */
async function executeWithHistory(
  adapter: DatabaseAdapter,
  sql: string,
  params: unknown[],
  input: UpsertOAuthClientConsentInput,
  consentVersion: number
): Promise<{ rowsAffected: number }> {
  if (!input.history) return adapter.execute(sql, params);
  const history = input.history;
  const metadata = {
    ...(history.metadata ?? {}),
    ...(input.release
      ? {
          release: {
            presented: [...input.release.presented].sort(),
            approved: [...input.release.approved].sort(),
            declined: [...input.release.declined].sort(),
            mode: input.release.mode,
            basis: input.release.basis,
          },
        }
      : {}),
  };
  const statements: PreparedStatement[] = [
    { sql, params },
    {
      sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type,
              actor_type, actor_id, subject_id, subject_type,
              client_id, resource_type, resource_id,
              ip_address_hash, user_agent, payload_json, created_at
            )
            SELECT ?, ?, 'consent', ?,
                   'user', ?, ?, 'user',
                   ?, 'oauth_client', ?,
                   ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM protocol_release_consents
                WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND target_id = ?
                  AND status = 'active'
                  AND consent_version = ? AND updated_at = ?
                  AND consent_generation = ? AND revocation_generation = ?
             )`,
      params: [
        crypto.randomUUID(),
        input.tenantId,
        history.action,
        input.userId,
        input.userId,
        input.clientId,
        input.clientId,
        history.ipAddressHash ?? null,
        history.userAgent ?? null,
        JSON.stringify({
          scopes_before: history.scopesBefore ?? null,
          scopes_after: history.scopesAfter,
          metadata,
        }),
        input.now,
        input.tenantId,
        input.userId,
        input.clientId,
        consentVersion,
        input.now,
        input.consentGeneration,
        input.consentGeneration,
      ],
    },
  ];
  const [result] = await adapter.batch(statements);
  return { rowsAffected: result?.rowsAffected ?? 0 };
}

async function updateOAuthClientConsent(
  adapter: DatabaseAdapter,
  input: UpsertOAuthClientConsentInput,
  existing: ExistingConsentRow
): Promise<UpsertOAuthClientConsentResult> {
  if (existing.status === 'revoked') {
    const result = await executeWithHistory(
      adapter,
      `UPDATE protocol_release_consents
          SET id = ?,
              status = 'active',
              scope = ?,
              selected_scopes = ?,
              granted_at = ?,
              expires_at = ?,
              privacy_policy_version = ?,
              tos_version = ?,
              consent_version = 1,
              consent_generation = ?,
              created_at = ?,
              updated_at = ?${RELEASE_UPDATE_COLUMNS}
        WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND target_id = ?
          AND status = 'revoked'
          AND revocation_generation = ?`,
      [
        input.consentId,
        input.scope,
        input.selectedScopesJson ?? null,
        input.grantedAt,
        input.expiresAt ?? null,
        input.privacyPolicyVersion ?? null,
        input.tosVersion ?? null,
        input.consentGeneration,
        input.now,
        input.now,
        ...(input.release ? releaseParams(input.release, input.now) : NO_RELEASE_PARAMS),
        input.tenantId,
        input.userId,
        input.clientId,
        input.consentGeneration,
      ],
      input,
      1
    );
    if (result.rowsAffected === 0) throw new Error(OAUTH_CLIENT_CONSENT_GENERATION_CHANGED);
    return {
      id: input.consentId,
      consentVersion: 1,
      createdAt: input.now,
      updatedAt: input.now,
      inserted: true,
    };
  }

  const nextConsentVersion = Number(existing.consent_version ?? 0) + 1;
  const result = await executeWithHistory(
    adapter,
    `UPDATE protocol_release_consents
        SET scope = ?,
            selected_scopes = ?,
            granted_at = ?,
            expires_at = ?,
            privacy_policy_version = ?,
            tos_version = ?,
            consent_version = ?,
            consent_generation = ?,
            updated_at = ?${input.release ? RELEASE_UPDATE_COLUMNS : ''}
      WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND target_id = ?
        AND status = 'active'
        AND revocation_generation = ?`,
    [
      input.scope,
      input.selectedScopesJson ?? null,
      input.grantedAt,
      input.expiresAt ?? null,
      input.privacyPolicyVersion ?? null,
      input.tosVersion ?? null,
      nextConsentVersion,
      input.consentGeneration,
      input.now,
      ...(input.release ? releaseParams(input.release, input.now) : []),
      input.tenantId,
      input.userId,
      input.clientId,
      input.consentGeneration,
    ],
    input,
    nextConsentVersion
  );
  // No row: withdrawn meanwhile (the withdrawal moves revocation_generation on).
  if (result.rowsAffected === 0) throw new Error(OAUTH_CLIENT_CONSENT_GENERATION_CHANGED);

  return {
    id: existing.id,
    consentVersion: nextConsentVersion,
    createdAt: existing.created_at,
    updatedAt: input.now,
    inserted: false,
  };
}

/**
 * Portable upsert for OAuth2 consents in `protocol_release_consents`.
 *
 * Preserves the single `(tenant_id, 'oauth2', user_id, client_id)` row across grants, updates, and
 * withdrawals so `revocation_generation` and `revoked_at` watermarks live atomically on the row.
 */
export async function upsertOAuthClientConsent(
  adapter: DatabaseAdapter,
  input: UpsertOAuthClientConsentInput
): Promise<UpsertOAuthClientConsentResult> {
  let existing = await findOAuthClientConsent(adapter, input);

  if (!existing) {
    try {
      const result = await executeWithHistory(
        adapter,
        `INSERT INTO protocol_release_consents (
           id, tenant_id, protocol, user_id, target_id, status,
           scope, selected_scopes, granted_at, expires_at,
           privacy_policy_version, tos_version, consent_version,
           created_at, updated_at, consent_generation, revocation_generation,
           presented_json, approved_json, declined_json,
           release_mode, release_basis, decided_at
         )
         SELECT ?, ?, 'oauth2', ?, ?, 'active',
                ?, ?, ?, ?,
                ?, ?, 1,
                ?, ?, ?, 0,
                ?, ?, ?,
                ?, ?, ?
          WHERE ? = 0`,
        [
          input.consentId,
          input.tenantId,
          input.userId,
          input.clientId,
          input.scope,
          input.selectedScopesJson ?? null,
          input.grantedAt,
          input.expiresAt ?? null,
          input.privacyPolicyVersion ?? null,
          input.tosVersion ?? null,
          input.now,
          input.now,
          input.consentGeneration,
          ...(input.release ? releaseParams(input.release, input.now) : NO_RELEASE_PARAMS),
          input.consentGeneration,
        ],
        input,
        1
      );
      if (result.rowsAffected === 0) throw new Error(OAUTH_CLIENT_CONSENT_GENERATION_CHANGED);

      return {
        id: input.consentId,
        consentVersion: 1,
        createdAt: input.now,
        updatedAt: input.now,
        inserted: true,
      };
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;

      // Another request won the insert race (or inserted a revocation row). Re-read and continue
      // through the portable update path, which enforces revocation_generation = consentGeneration.
      existing = await findOAuthClientConsent(adapter, input);
      if (!existing) throw error;
    }
  }

  return updateOAuthClientConsent(adapter, input, existing);
}

export interface OAuthClientConsentListRow {
  id: string;
  client_id: string;
  scope: string;
  selected_scopes: string | null;
  granted_at: number;
  expires_at: number | null;
  privacy_policy_version: string | null;
  tos_version: string | null;
  consent_version: number | null;
  release_approved_json: string | null;
  release_declined_json: string | null;
  release_basis: string | null;
  release_decided_at: number | null;
  /**
   * How a new authorization of this client is approved today without asking (trusted, or a
   * setting that does not ask), whatever the record says; null when the person's decision counts.
   */
  release_current_basis: Exclude<ReleaseApprovalBasis, 'user'> | null;
  client_name: string | null;
  logo_uri: string | null;
}

// D1 accepts at most 100 bound parameters per statement; one is the tenant ID.
const CLIENT_LOOKUP_CHUNK_SIZE = 90;

const isOn = (value: unknown): boolean => value === true || Number(value) === 1;

/**
 * List a user's OAuth client consents, newest first, with each client's display name and logo.
 *
 * Consents are stored with the user in its account database, while client records are tenant
 * metadata, so the two are read from their own databases and joined here.
 */
export async function listOAuthClientConsentsWithClients(input: {
  accountCore: DatabaseAdapter;
  tenantMetadata: DatabaseAdapter;
  tenantId: string;
  userId: string;
}): Promise<OAuthClientConsentListRow[]> {
  const consents = await input.accountCore.query<
    Omit<OAuthClientConsentListRow, 'client_name' | 'logo_uri' | 'release_current_basis'>
  >(
    `SELECT id, target_id AS client_id, scope, selected_scopes, granted_at, expires_at,
            privacy_policy_version, tos_version, consent_version,
            approved_json AS release_approved_json,
            declined_json AS release_declined_json,
            release_basis,
            decided_at AS release_decided_at
       FROM protocol_release_consents
      WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ?
        AND status = 'active'
        AND consent_generation = revocation_generation
      ORDER BY granted_at DESC`,
    [input.tenantId, input.userId]
  );
  const clientIds = [...new Set(consents.map((row) => row.client_id))];
  const clients = new Map<
    string,
    { client_name: string | null; logo_uri: string | null; information_release_consent: unknown }
  >();
  const trusted = new Set<string>();
  for (let offset = 0; offset < clientIds.length; offset += CLIENT_LOOKUP_CHUNK_SIZE) {
    const chunk = clientIds.slice(offset, offset + CLIENT_LOOKUP_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await input.tenantMetadata.query<{
      client_id: string;
      client_name: string | null;
      logo_uri: string | null;
      information_release_consent: unknown;
      trust_policy_json?: string | null;
    }>(
      `SELECT client_id, client_name, logo_uri, information_release_consent, trust_policy_json
         FROM oauth_clients
        WHERE tenant_id = ? AND client_id IN (${placeholders})`,
      [input.tenantId, ...chunk]
    );
    for (const row of rows) {
      clients.set(row.client_id, row);
      const policy = parseStoredTrustPolicyObject(row.trust_policy_json);
      if (
        policy &&
        isOn(policy.is_active ?? 1) &&
        (isOn(policy.trusted) || isOn(policy.skip_authorization_consent))
      ) {
        trusted.add(row.client_id);
      }
    }
  }
  // A sign-in confirmation asked every time puts every client through the consent screen.
  const confirmEveryTime =
    clientIds.length > 0 &&
    (await resolveSignInConfirmationPolicy(input.tenantMetadata, input.tenantId))?.mode ===
      'every_time';
  return consents.map((row) => {
    const client = clients.get(row.client_id);
    const automatic = client
      ? automaticReleaseApproval(
          readInformationReleaseConsentSetting(client.information_release_consent),
          trusted.has(row.client_id) && !confirmEveryTime
        )
      : null;
    return {
      ...row,
      granted_at: Number(row.granted_at),
      expires_at: row.expires_at == null ? null : Number(row.expires_at),
      consent_version: row.consent_version == null ? null : Number(row.consent_version),
      release_decided_at: row.release_decided_at == null ? null : Number(row.release_decided_at),
      release_current_basis: automatic?.basis ?? null,
      client_name: client?.client_name ?? null,
      logo_uri: client?.logo_uri ?? null,
    };
  });
}
