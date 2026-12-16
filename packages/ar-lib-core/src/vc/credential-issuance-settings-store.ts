import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import { stableStringify } from '../utils/stable-json';
import { CredentialIssuanceSettingsInvalidError } from './credential-issuance-settings';
import { KEY_STORAGE_LEVELS, type KeyStorageLevel } from './key-attestation';

export type CredentialIssuanceSettingKind = 'end_user_haip' | 'pre_authorized';

export const END_USER_ISSUANCE_MAX_ROLES = 100;
export const END_USER_ISSUANCE_DEFAULT_KEY_STORAGE: KeyStorageLevel = 'iso_18045_high';
const MAX_ROLE_ID_LENGTH = 256;

/**
 * The end-user identity credential setting. `allowedRoleIds` empty means no role restriction:
 * every otherwise eligible user is in scope.
 */
export interface EndUserIssuanceDocument {
  enabled: boolean;
  allowedRoleIds: string[];
  minimumKeyStorage: KeyStorageLevel;
}

export interface PreAuthorizedIssuanceDocument {
  enabled: boolean;
}

export const DEFAULT_END_USER_ISSUANCE_DOCUMENT: Readonly<EndUserIssuanceDocument> = Object.freeze({
  enabled: false,
  allowedRoleIds: [],
  minimumKeyStorage: END_USER_ISSUANCE_DEFAULT_KEY_STORAGE,
});

export class CredentialIssuanceSettingsRevisionConflictError extends Error {
  constructor() {
    super('credential_issuance_settings_revision_conflict');
    this.name = 'CredentialIssuanceSettingsRevisionConflictError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validRoleId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ROLE_ID_LENGTH &&
    ![...value].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
  );
}

/** Strict parse of the stored or submitted end-user document; anything else throws. */
export function parseEndUserIssuanceDocument(value: unknown): EndUserIssuanceDocument {
  if (!isPlainObject(value)) throw new CredentialIssuanceSettingsInvalidError();
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    !keys.every((key) => ['enabled', 'allowedRoleIds', 'minimumKeyStorage'].includes(key))
  ) {
    throw new CredentialIssuanceSettingsInvalidError();
  }
  const { enabled, allowedRoleIds, minimumKeyStorage } = value;
  if (typeof enabled !== 'boolean') throw new CredentialIssuanceSettingsInvalidError();
  if (
    !Array.isArray(allowedRoleIds) ||
    allowedRoleIds.length > END_USER_ISSUANCE_MAX_ROLES ||
    !allowedRoleIds.every(validRoleId) ||
    new Set(allowedRoleIds).size !== allowedRoleIds.length
  ) {
    throw new CredentialIssuanceSettingsInvalidError();
  }
  if (
    typeof minimumKeyStorage !== 'string' ||
    !(KEY_STORAGE_LEVELS as readonly string[]).includes(minimumKeyStorage)
  ) {
    throw new CredentialIssuanceSettingsInvalidError();
  }
  return {
    enabled,
    allowedRoleIds: [...allowedRoleIds] as string[],
    minimumKeyStorage: minimumKeyStorage as KeyStorageLevel,
  };
}

export function parsePreAuthorizedIssuanceDocument(value: unknown): PreAuthorizedIssuanceDocument {
  if (!isPlainObject(value)) throw new CredentialIssuanceSettingsInvalidError();
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'enabled' || typeof value.enabled !== 'boolean') {
    throw new CredentialIssuanceSettingsInvalidError();
  }
  return { enabled: value.enabled };
}

export interface CredentialIssuanceSettingRow {
  /** 0 when the setting was never saved. */
  revision: number;
  /** The stored document, unparsed beyond JSON; null when unset. */
  document: unknown;
  updatedAt: number | null;
  updatedBy: string | null;
}

/** The raw row for a kind; no row is revision 0. Unparseable JSON or revision throws. */
export async function loadCredentialIssuanceSettingRow(
  adapter: DatabaseAdapter,
  tenantId: string,
  kind: CredentialIssuanceSettingKind
): Promise<CredentialIssuanceSettingRow> {
  const row = await adapter.queryOne<{
    revision: number | string;
    document_json: string;
    updated_at: number | string;
    updated_by: string | null;
  }>(
    `SELECT revision, document_json, updated_at, updated_by FROM credential_issuance_settings
      WHERE tenant_id = ? AND setting_kind = ?`,
    [tenantId, kind]
  );
  if (!row) return { revision: 0, document: null, updatedAt: null, updatedBy: null };
  const revision = Number(row.revision);
  const updatedAt = Number(row.updated_at);
  if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(updatedAt)) {
    throw new CredentialIssuanceSettingsInvalidError();
  }
  let document: unknown;
  try {
    document = JSON.parse(row.document_json);
  } catch {
    throw new CredentialIssuanceSettingsInvalidError();
  }
  return { revision, document, updatedAt, updatedBy: row.updated_by ?? null };
}

export type EndUserIssuanceSetting =
  | { state: 'unset' }
  | {
      state: 'disabled' | 'enabled';
      revision: number;
      document: EndUserIssuanceDocument;
      updatedAt: number;
      updatedBy: string | null;
    };

/**
 * The end-user setting. A row that cannot be read throws: callers treat that as "unreadable" and
 * refuse new issuance, and never revoke on it.
 */
export async function loadEndUserIssuanceSetting(
  adapter: DatabaseAdapter,
  tenantId: string
): Promise<EndUserIssuanceSetting> {
  const row = await loadCredentialIssuanceSettingRow(adapter, tenantId, 'end_user_haip');
  if (row.revision === 0) return { state: 'unset' };
  const document = parseEndUserIssuanceDocument(row.document);
  return {
    state: document.enabled ? 'enabled' : 'disabled',
    revision: row.revision,
    document,
    updatedAt: row.updatedAt as number,
    updatedBy: row.updatedBy,
  };
}

export interface PreAuthorizedIssuanceSetting {
  revision: number;
  enabled: boolean;
  updatedAt: number | null;
  updatedBy: string | null;
}

/** The pre-authorized switch with its revision (revision 0, disabled, when never saved). */
export async function loadPreAuthorizedIssuanceSetting(
  adapter: DatabaseAdapter,
  tenantId: string
): Promise<PreAuthorizedIssuanceSetting> {
  const row = await loadCredentialIssuanceSettingRow(adapter, tenantId, 'pre_authorized');
  if (row.revision === 0) return { revision: 0, enabled: false, updatedAt: null, updatedBy: null };
  return {
    revision: row.revision,
    enabled: parsePreAuthorizedIssuanceDocument(row.document).enabled,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
  };
}

/** SHA-256 (base64url) of the canonical document: what an administrator's step-up is bound to. */
export async function credentialIssuanceDocumentDigest(document: object): Promise<string> {
  const bytes = new TextEncoder().encode(stableStringify(document));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

export interface SaveCredentialIssuanceSettingInput {
  tenantId: string;
  kind: CredentialIssuanceSettingKind;
  document: EndUserIssuanceDocument | PreAuthorizedIssuanceDocument;
  /** The revision the change was made against; 0 when the setting was never saved. */
  expectedRevision: number;
  actorId: string;
  /** Unique per save; the audit row's id (the outbox row's is derived from it). */
  operationId: string;
  /** Epoch seconds. */
  now: number;
}

const int = (placeholder = '?') => `CAST(${placeholder} AS INTEGER)`;
// Audit times are epoch milliseconds, past the 32-bit INTEGER of PostgreSQL.
const bigint = (placeholder = '?') => `CAST(${placeholder} AS BIGINT)`;
const text = (placeholder = '?') => `CAST(${placeholder} AS TEXT)`;

function assertSaveInput(input: SaveCredentialIssuanceSettingInput): void {
  const idOk = (value: string) =>
    typeof value === 'string' && value.length > 0 && value.length <= 256;
  if (
    !idOk(input.tenantId) ||
    !idOk(input.actorId) ||
    !idOk(input.operationId) ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    !Number.isSafeInteger(input.now) ||
    input.now < 1 ||
    (input.kind !== 'end_user_haip' && input.kind !== 'pre_authorized')
  ) {
    throw new Error('credential_issuance_settings_input_invalid');
  }
}

/**
 * Saves a setting as one atomic unit: the compare-and-swap on `revision`, the audit row and (for
 * the end-user kind) the revocation outbox event. Returns the new revision.
 *
 * Statement order matters. The audit row is written first and only while the row still holds the
 * expected revision, evaluated inside the same atomic batch/transaction as the swap, so it lands
 * exactly when the swap does. The outbox row is guarded on that audit row and on the new
 * revision. Every statement affects exactly one row or the whole unit did not apply:
 * - D1: one `adapter.batch` (atomic). The row-count check happens after the commit, which is
 *   safe because the guards make the outcome all-or-nothing.
 * - PostgreSQL: one `adapter.transaction`; a statement that affects no row rolls it back.
 */
export async function saveCredentialIssuanceSetting(
  adapter: DatabaseAdapter,
  input: SaveCredentialIssuanceSettingInput
): Promise<number> {
  assertSaveInput(input);
  const document =
    input.kind === 'end_user_haip'
      ? parseEndUserIssuanceDocument(input.document)
      : parsePreAuthorizedIssuanceDocument(input.document);
  const { tenantId, kind, expectedRevision, actorId, operationId, now } = input;
  const auditAtMs = now * 1000;
  const newRevision = expectedRevision + 1;
  const documentJson = stableStringify(document);
  const eventType = `credential_issuance.${kind === 'end_user_haip' ? 'end_user' : 'pre_authorized'}.updated`;
  const auditPayload = JSON.stringify({
    setting_kind: kind,
    previous_revision: expectedRevision,
    revision: newRevision,
    document,
  });

  const atExpected =
    expectedRevision === 0
      ? `NOT EXISTS (SELECT 1 FROM credential_issuance_settings s
                      WHERE s.tenant_id = ? AND s.setting_kind = ?)`
      : `EXISTS (SELECT 1 FROM credential_issuance_settings s
                  WHERE s.tenant_id = ? AND s.setting_kind = ? AND s.revision = ?)`;
  const atExpectedParams =
    expectedRevision === 0 ? [tenantId, kind] : [tenantId, kind, expectedRevision];

  const audit: PreparedStatement = {
    sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type, result, severity, actor_type, actor_id,
              resource_type, resource_id, payload_json, event_at, created_at
            )
            SELECT ${text()}, ${text()}, 'credential_issuance', ${text()}, 'success', 'info',
                   'admin', ${text()}, 'credential_issuance_setting', ${text()}, ${text()},
                   ${bigint()}, ${bigint()}
             WHERE ${atExpected}
            ON CONFLICT DO NOTHING`,
    params: [
      operationId,
      tenantId,
      eventType,
      actorId,
      kind,
      auditPayload,
      auditAtMs,
      auditAtMs,
      ...atExpectedParams,
    ],
    expectedRowsAffected: 1,
  };

  const cas: PreparedStatement =
    expectedRevision === 0
      ? {
          sql: `INSERT INTO credential_issuance_settings (
                    tenant_id, setting_kind, revision, document_json, updated_by, created_at,
                    updated_at
                  ) VALUES (?, ?, 1, ?, ?, ?, ?)
                  ON CONFLICT (tenant_id, setting_kind) DO NOTHING`,
          params: [tenantId, kind, documentJson, actorId, now, now],
          expectedRowsAffected: 1,
        }
      : {
          sql: `UPDATE credential_issuance_settings
                   SET revision = revision + 1, document_json = ?, updated_by = ?, updated_at = ?
                 WHERE tenant_id = ? AND setting_kind = ? AND revision = ?`,
          params: [documentJson, actorId, now, tenantId, kind, expectedRevision],
          expectedRowsAffected: 1,
        };

  const statements: PreparedStatement[] = [audit, cas];

  if (kind === 'end_user_haip') {
    const revoke = !(document as EndUserIssuanceDocument).enabled;
    statements.push({
      sql: `INSERT INTO core_event_outbox (
                id, tenant_id, outbox_kind, topic, event_type, event_version, subject_type,
                subject_id, operation_id, dedupe_key, sequence_number, status, attempt_count,
                next_attempt_at, payload_json, created_at, updated_at
              )
              SELECT ${text()}, ${text()}, 'credential_revocation', 'credential.revocation',
                     ${text()}, 1, 'credential_issuance_setting', ${text()}, ${text()},
                     ${text()}, ${int()}, 'pending', 0, ${int()}, ${text()}, ${int()}, ${int()}
               WHERE EXISTS (SELECT 1 FROM core_audit_events e
                              WHERE e.id = ? AND e.tenant_id = ? AND e.event_type = ?)
                 AND EXISTS (SELECT 1 FROM credential_issuance_settings s
                              WHERE s.tenant_id = ? AND s.setting_kind = ? AND s.revision = ?)
              ON CONFLICT DO NOTHING`,
      params: [
        `${operationId}:outbox`,
        tenantId,
        revoke ? 'policy.revoke' : 'policy.reevaluate',
        kind,
        operationId,
        `${kind}:rev:${newRevision}`,
        newRevision,
        now,
        JSON.stringify({ tenant_id: tenantId, setting_kind: kind, revision: newRevision }),
        now,
        now,
        operationId,
        tenantId,
        eventType,
        tenantId,
        kind,
        newRevision,
      ],
      expectedRowsAffected: 1,
    });
  }

  const results = await runAtomically(adapter, statements);
  const applied = results.map((result) => result.rowsAffected);
  if (applied.every((n) => n === 0)) throw new CredentialIssuanceSettingsRevisionConflictError();
  if (!applied.every((n) => n === 1)) throw new Error('credential_issuance_settings_write_failed');
  return newRevision;
}

const ROWS_MISMATCH = 'database_batch_rows_affected_mismatch';

async function runAtomically(
  adapter: DatabaseAdapter,
  statements: PreparedStatement[]
): Promise<{ rowsAffected: number }[]> {
  const type = adapter.getType();
  if (type !== 'd1' && type !== 'postgres') {
    throw new Error('credential_issuance_settings_capability_required');
  }
  try {
    if (type === 'd1') return await adapter.batch(statements, { retry: false });
    return await adapter.transaction(async (tx) => {
      const out: { rowsAffected: number }[] = [];
      for (const statement of statements) {
        const result = await tx.execute(statement.sql, statement.params);
        if (!result.success) throw new Error('credential_issuance_settings_write_failed');
        if (result.rowsAffected !== 1) {
          // The audit row and the swap are guarded on the expected revision: affecting nothing
          // means it moved. Throwing rolls the transaction back, so nothing is written.
          if (out.length <= 1) throw new CredentialIssuanceSettingsRevisionConflictError();
          throw new Error('credential_issuance_settings_write_failed');
        }
        out.push({ rowsAffected: result.rowsAffected });
      }
      return out;
    });
  } catch (error) {
    // A rolled-back or never-committed unit whose guard failed: the revision had moved.
    if (error instanceof Error && error.message === ROWS_MISMATCH) {
      throw new CredentialIssuanceSettingsRevisionConflictError();
    }
    throw error;
  }
}
