import type { DatabaseAdapter, PreparedStatement, QueryOptions } from '../../db/adapter';
import { getCurrentTimestamp } from '../base';
import { CanonicalAccountRemovedError } from '../identity/canonical-identity';
import type { CanonicalSensitiveUserField } from '../identity/canonical-runtime-user-projection';

export interface AccountWebhookSnapshotEntry {
  account_id: string;
  event_type: string;
  registration_state: 'guest' | 'registered';
  email_before_json: string | null;
  email_after_json: string | null;
  created_at: number;
  expires_at: number;
  /**
   * The event of a replaceable slot (one key per account for an event class, overwritten by each
   * write): its random id makes the snapshot text unique to the attempt that wrote it.
   */
  event_id?: string;
}

export type AccountWebhookSnapshotMap = Record<string, AccountWebhookSnapshotEntry>;

export interface AccountPiiRecordRow {
  tenant_id: string;
  account_id: string;
  user_id: string;
  subject_id: string;
  lifecycle_state: 'active' | 'erasing' | 'deleted';
  email: string | null;
  phone_number: string | null;
  preferred_username: string | null;
  display_name: string | null;
  claims_json: string;
  custom_attributes_json: string;
  webhook_snapshot_json: string | null;
  version: number;
  created_at: number;
  updated_at: number;
}

const MAX_PII_CAS_ATTEMPTS = 6;
/** The adapters' error for a batch statement whose row count was not the expected one. */
const ROWS_AFFECTED_MISMATCH = 'database_batch_rows_affected_mismatch';

export function toCanonicalAccountId(userId: string): string {
  return userId.startsWith('account:') ? userId : `account:${userId}`;
}

export function toCanonicalSubjectId(userId: string, subjectId?: string | null): string {
  if (subjectId && subjectId.trim()) return subjectId;
  const normalizedUser = userId.startsWith('account:') ? userId.slice('account:'.length) : userId;
  return `subject:${normalizedUser}`;
}

export function parsePiiJsonObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed JSON object
  }
  return {};
}

export function parseAccountWebhookSnapshots(raw: unknown): AccountWebhookSnapshotMap {
  const parsed = parsePiiJsonObject(raw);
  const result: AccountWebhookSnapshotMap = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (
      typeof entry.account_id === 'string' &&
      typeof entry.event_type === 'string' &&
      (entry.registration_state === 'guest' || entry.registration_state === 'registered')
    ) {
      result[key] = {
        account_id: entry.account_id,
        event_type: entry.event_type,
        registration_state: entry.registration_state,
        email_before_json:
          typeof entry.email_before_json === 'string' ? entry.email_before_json : null,
        email_after_json:
          typeof entry.email_after_json === 'string' ? entry.email_after_json : null,
        created_at: Number(entry.created_at ?? 0),
        expires_at: Number(entry.expires_at ?? 0),
        ...(typeof entry.event_id === 'string' ? { event_id: entry.event_id } : {}),
      };
    }
  }
  return result;
}

export function serializeAccountWebhookSnapshots(
  snapshots: AccountWebhookSnapshotMap,
  nowMs?: number
): string | null {
  const entries = Object.entries(snapshots).filter(
    ([, entry]) => nowMs === undefined || entry.expires_at > nowMs
  );
  if (entries.length === 0) return null;
  entries.sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify(Object.fromEntries(entries));
}

/**
 * §1.3 Category 6: Atomic PII serialization anchor upsert/increment statement.
 *
 * Ensures an `active` `account_pii_records` row exists (satisfying child FKs) and atomically
 * bumps `version` while `lifecycle_state = 'active'`. If the account is in `'erasing'` or
 * `'deleted'`, 0 rows are affected and `expectedRowsAffected: 1` aborts the atomic batch.
 */
export function ensureActiveAccountPiiAnchorStatement(input: {
  tenantId: string;
  userId: string;
  accountId?: string;
  subjectId?: string | null;
  now?: number;
}): PreparedStatement {
  const now = input.now ?? getCurrentTimestamp();
  const userId = input.userId.startsWith('account:')
    ? input.userId.slice('account:'.length)
    : input.userId;
  const accountId = input.accountId ?? toCanonicalAccountId(userId);
  const subjectId = toCanonicalSubjectId(userId, input.subjectId);
  return {
    sql: `INSERT INTO account_pii_records (
            tenant_id, account_id, user_id, subject_id, lifecycle_state,
            claims_json, custom_attributes_json, version, created_at, updated_at
          )
          VALUES (
            ?, ?, ?, ?, 'active', '{}', '{}',
            CASE WHEN EXISTS (
              SELECT 1 FROM pii_erasure_tombstones
               WHERE tenant_id = ?
                 AND erasure_kind IN ('account_marker', 'guest_marker')
                 AND (user_id = ? OR account_id = ?)
            ) THEN 0 ELSE 1 END,
            ?, ?
          )
          ON CONFLICT (tenant_id, user_id) DO UPDATE SET
            version = CASE
              WHEN account_pii_records.lifecycle_state = 'active'
               AND NOT EXISTS (
                 SELECT 1 FROM pii_erasure_tombstones
                  WHERE tenant_id = excluded.tenant_id
                    AND erasure_kind IN ('account_marker', 'guest_marker')
                    AND (user_id = excluded.user_id OR account_id = excluded.account_id)
               )
              THEN account_pii_records.version + 1
              ELSE 0
            END,
            updated_at = excluded.updated_at`,
    params: [
      input.tenantId,
      accountId,
      userId,
      subjectId,
      input.tenantId,
      userId,
      accountId,
      now,
      now,
    ],
    expectedRowsAffected: 1,
  };
}

/**
 * Execute one or more PII child-table mutations under the §1.3 Category 6 `account_pii_records`
 * serialization anchor CAS fence. Refuses writes once the account enters `'erasing'` or `'deleted'`.
 */
export async function executeWithActiveAccountPiiAnchor(
  pii: DatabaseAdapter,
  anchor: {
    tenantId: string;
    userId: string;
    accountId?: string;
    subjectId?: string | null;
    now?: number;
  },
  statements: readonly PreparedStatement[]
): Promise<void> {
  const anchorStmt = ensureActiveAccountPiiAnchorStatement(anchor);
  try {
    const results = await pii.batch([anchorStmt, ...statements], { retry: false });
    if ((results[0]?.rowsAffected ?? 0) !== 1) {
      throw new Error('account_pii_erasure_mutation_blocked');
    }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes('CAS mismatch') ||
        error.message.includes('database_batch_rows_affected_mismatch') ||
        error.message.includes('CHECK constraint failed') ||
        /violates check constraint/iu.test(error.message))
    ) {
      throw new Error('account_pii_erasure_mutation_blocked');
    }
    throw error;
  }
}

export async function readAccountPiiRecord(
  pii: Pick<DatabaseAdapter, 'queryOne'>,
  tenantId: string,
  userId: string,
  options?: { includeInactive?: boolean; queryOptions?: QueryOptions }
): Promise<AccountPiiRecordRow | null> {
  const normalizedUser = userId.startsWith('account:') ? userId.slice('account:'.length) : userId;
  const stateClause = options?.includeInactive ? '' : " AND lifecycle_state = 'active'";
  return pii.queryOne<AccountPiiRecordRow>(
    `SELECT * FROM account_pii_records
      WHERE tenant_id = ? AND user_id = ?${stateClause}
      LIMIT 1`,
    [tenantId, normalizedUser],
    options?.queryOptions
  );
}

export function extractSensitiveFieldFromPiiRecord(
  record: AccountPiiRecordRow | null | undefined,
  field: CanonicalSensitiveUserField
): unknown {
  if (!record || record.lifecycle_state !== 'active') return null;
  switch (field) {
    case 'email':
      return record.email;
    case 'phone_number':
      return record.phone_number;
    case 'preferred_username':
      return record.preferred_username;
    case 'name':
      return record.display_name;
    case 'custom_attributes_json': {
      const attrs = parsePiiJsonObject(record.custom_attributes_json);
      return Object.keys(attrs).length > 0 ? attrs : null;
    }
    default: {
      const claims = parsePiiJsonObject(record.claims_json);
      return Object.prototype.hasOwnProperty.call(claims, field) ? claims[field] : null;
    }
  }
}

export interface MutateAccountPiiRecordInput {
  tenantId: string;
  userId: string;
  accountId?: string;
  subjectId?: string | null;
  setFields?: Partial<Record<CanonicalSensitiveUserField, unknown>>;
  removeFields?: readonly CanonicalSensitiveUserField[];
  setCustomAttributes?: Record<string, unknown>;
  removeCustomAttributeKeys?: readonly string[];
  replaceCustomAttributes?: Record<string, unknown> | null;
  extraBatchStatements?: (context: {
    previous: AccountPiiRecordRow | null;
    nextEmail: string | null;
    nextWebhookSnapshots: AccountWebhookSnapshotMap;
    now: number;
    /** `account_id` of the row this attempt's CAS writes (gate extras on its snapshot text). */
    rowAccountId: string;
  }) => {
    webhookSnapshots?: AccountWebhookSnapshotMap;
    statements?: PreparedStatement[];
    skipFieldWrite?: boolean;
  };
  now?: number;
  /**
   * ONE compare-and-set at this version (0: no record yet), no re-read and no retry: a record at
   * another version, or a miss, throws AccountPiiRecordVersionMissError with nothing written. For
   * a writer that runs under another operation's fence (the admin profile update's lease), whose
   * write must never land after that version moved on.
   */
  expectedVersion?: number;
}

/** The record was not at `expectedVersion` (or changed before the write): nothing was written. */
export class AccountPiiRecordVersionMissError extends Error {
  constructor() {
    super('account_pii_record_version_miss');
    this.name = 'AccountPiiRecordVersionMissError';
  }
}

function toNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

/**
 * CAS-guarded single-row upsert/mutation on `account_pii_records`.
 * Throws `CanonicalAccountRemovedError` if the account's PII anchor is in `'erasing'` or `'deleted'`.
 */
export async function mutateAccountPiiRecord(
  pii: DatabaseAdapter,
  input: MutateAccountPiiRecordInput
): Promise<AccountPiiRecordRow> {
  const userId = input.userId.startsWith('account:')
    ? input.userId.slice('account:'.length)
    : input.userId;
  const accountId = input.accountId ?? toCanonicalAccountId(userId);

  const fenced = input.expectedVersion !== undefined;
  for (let attempt = 0; attempt < (fenced ? 1 : MAX_PII_CAS_ATTEMPTS); attempt += 1) {
    const now = input.now ?? getCurrentTimestamp();
    const current = await readAccountPiiRecord(pii, input.tenantId, userId, {
      includeInactive: true,
      queryOptions: { consistencyClass: 'primary_required' },
    });

    if (current && current.lifecycle_state !== 'active') {
      throw new CanonicalAccountRemovedError();
    }
    if (fenced && Number(current?.version ?? 0) !== input.expectedVersion) {
      throw new AccountPiiRecordVersionMissError();
    }

    const subjectId = toCanonicalSubjectId(userId, input.subjectId ?? current?.subject_id);
    let email = current?.email ?? null;
    let phoneNumber = current?.phone_number ?? null;
    let preferredUsername = current?.preferred_username ?? null;
    let displayName = current?.display_name ?? null;
    const claims = parsePiiJsonObject(current?.claims_json);
    let customAttrs = parsePiiJsonObject(current?.custom_attributes_json);
    let webhookSnapshots = parseAccountWebhookSnapshots(current?.webhook_snapshot_json);

    for (const field of input.removeFields ?? []) {
      if (field === 'email') email = null;
      else if (field === 'phone_number') phoneNumber = null;
      else if (field === 'preferred_username') preferredUsername = null;
      else if (field === 'name') displayName = null;
      else if (field === 'custom_attributes_json') customAttrs = {};
      else delete claims[field];
    }

    for (const [rawKey, value] of Object.entries(input.setFields ?? {})) {
      if (value === undefined) continue;
      const field = rawKey as CanonicalSensitiveUserField;
      if (field === 'email') {
        email = value === null ? null : toNullableString(value);
      } else if (field === 'phone_number') {
        phoneNumber = value === null ? null : toNullableString(value);
      } else if (field === 'preferred_username') {
        preferredUsername = value === null ? null : toNullableString(value);
      } else if (field === 'name') {
        displayName = value === null ? null : toNullableString(value);
      } else if (field === 'custom_attributes_json') {
        customAttrs =
          value && typeof value === 'object' && !Array.isArray(value)
            ? { ...(value as Record<string, unknown>) }
            : parsePiiJsonObject(value);
      } else if (value === null) {
        delete claims[field];
      } else {
        claims[field] = value;
      }
    }

    if (input.replaceCustomAttributes !== undefined) {
      customAttrs = input.replaceCustomAttributes ? { ...input.replaceCustomAttributes } : {};
    }
    for (const key of input.removeCustomAttributeKeys ?? []) {
      delete customAttrs[key];
    }
    for (const [key, value] of Object.entries(input.setCustomAttributes ?? {})) {
      if (value === null || value === undefined) delete customAttrs[key];
      else customAttrs[key] = value;
    }

    let extraStatements: PreparedStatement[] = [];
    if (input.extraBatchStatements) {
      const extra = input.extraBatchStatements({
        previous: current,
        nextEmail: email,
        nextWebhookSnapshots: webhookSnapshots,
        now,
        rowAccountId: current?.account_id ?? accountId,
      });
      if (extra.skipFieldWrite && current) {
        return current;
      }
      if (extra.webhookSnapshots) {
        webhookSnapshots = extra.webhookSnapshots;
      }
      if (extra.statements) {
        extraStatements = extra.statements;
      }
    }

    const claimsJson = JSON.stringify(claims);
    const customAttributesJson = JSON.stringify(customAttrs);
    const webhookSnapshotJson = serializeAccountWebhookSnapshots(webhookSnapshots);

    if (!current) {
      const marker = await pii.queryOne<{ record_id: string }>(
        `SELECT record_id FROM pii_erasure_tombstones
          WHERE tenant_id = ?
            AND erasure_kind IN ('account_marker', 'guest_marker')
            AND (user_id = ? OR account_id = ?)
          LIMIT 1`,
        [input.tenantId, userId, accountId],
        { consistencyClass: 'primary_required' }
      );
      if (marker) {
        throw new CanonicalAccountRemovedError();
      }
      const insertStmt: PreparedStatement = {
        sql: `INSERT INTO account_pii_records (
                tenant_id, account_id, user_id, subject_id, lifecycle_state,
                email, phone_number, preferred_username, display_name,
                claims_json, custom_attributes_json, webhook_snapshot_json,
                version, created_at, updated_at
              )
              SELECT ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?
              FROM (SELECT 1) AS anchor
              WHERE NOT EXISTS (
                SELECT 1 FROM pii_erasure_tombstones
                 WHERE tenant_id = ?
                   AND erasure_kind IN ('account_marker', 'guest_marker')
                   AND (user_id = ? OR account_id = ?)
              )
              ON CONFLICT (tenant_id, user_id) DO NOTHING`,
        params: [
          input.tenantId,
          accountId,
          userId,
          subjectId,
          email,
          phoneNumber,
          preferredUsername,
          displayName,
          claimsJson,
          customAttributesJson,
          webhookSnapshotJson,
          now,
          now,
          input.tenantId,
          userId,
          accountId,
        ],
        expectedRowsAffected: 1,
      };
      try {
        // Fenced: never replayed by the adapter (a replay after a lost acknowledgement would
        // miss and report a write that applied as not made); a lost one propagates as unknown.
        if (extraStatements.length > 0 || fenced) {
          const results = await pii.batch([insertStmt, ...extraStatements], { retry: false });
          if ((results[0]?.rowsAffected ?? 0) === 1) {
            return {
              tenant_id: input.tenantId,
              account_id: accountId,
              user_id: userId,
              subject_id: subjectId,
              lifecycle_state: 'active',
              email,
              phone_number: phoneNumber,
              preferred_username: preferredUsername,
              display_name: displayName,
              claims_json: claimsJson,
              custom_attributes_json: customAttributesJson,
              webhook_snapshot_json: webhookSnapshotJson,
              version: 1,
              created_at: now,
              updated_at: now,
            };
          }
        } else {
          const res = await pii.execute(insertStmt.sql, insertStmt.params);
          if (res.rowsAffected === 1) {
            return {
              tenant_id: input.tenantId,
              account_id: accountId,
              user_id: userId,
              subject_id: subjectId,
              lifecycle_state: 'active',
              email,
              phone_number: phoneNumber,
              preferred_username: preferredUsername,
              display_name: displayName,
              claims_json: claimsJson,
              custom_attributes_json: customAttributesJson,
              webhook_snapshot_json: webhookSnapshotJson,
              version: 1,
              created_at: now,
              updated_at: now,
            };
          }
        }
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message.includes('CAS mismatch') ||
            error.message.includes('UNIQUE constraint') ||
            /duplicate key/iu.test(error.message))
        ) {
          continue;
        }
        if (fenced && error instanceof Error && error.message === ROWS_AFFECTED_MISMATCH)
          throw new AccountPiiRecordVersionMissError();
        throw error;
      }
      continue;
    }

    const currentVersion = Number(current.version ?? 1);
    const nextVersion = currentVersion + 1;
    const updateStmt: PreparedStatement = {
      sql: `UPDATE account_pii_records
               SET subject_id = ?,
                   email = ?,
                   phone_number = ?,
                   preferred_username = ?,
                   display_name = ?,
                   claims_json = ?,
                   custom_attributes_json = ?,
                   webhook_snapshot_json = ?,
                   version = ?,
                   updated_at = ?
             WHERE tenant_id = ?
               AND account_id = ?
               AND version = ?
               AND lifecycle_state = 'active'
               AND NOT EXISTS (
                 SELECT 1 FROM pii_erasure_tombstones
                  WHERE tenant_id = ?
                    AND erasure_kind IN ('account_marker', 'guest_marker')
                    AND (user_id = ? OR account_id = ?)
               )`,
      params: [
        subjectId,
        email,
        phoneNumber,
        preferredUsername,
        displayName,
        claimsJson,
        customAttributesJson,
        webhookSnapshotJson,
        nextVersion,
        now,
        input.tenantId,
        current.account_id,
        currentVersion,
        input.tenantId,
        userId,
        current.account_id,
      ],
      expectedRowsAffected: 1,
    };

    try {
      // Fenced: one attempt, never replayed by the adapter (see the insert above).
      if (extraStatements.length > 0 || fenced) {
        const results = await pii.batch([updateStmt, ...extraStatements], { retry: false });
        if ((results[0]?.rowsAffected ?? 0) === 1) {
          return {
            ...current,
            subject_id: subjectId,
            email,
            phone_number: phoneNumber,
            preferred_username: preferredUsername,
            display_name: displayName,
            claims_json: claimsJson,
            custom_attributes_json: customAttributesJson,
            webhook_snapshot_json: webhookSnapshotJson,
            version: nextVersion,
            updated_at: now,
          };
        }
      } else {
        const res = await pii.execute(updateStmt.sql, updateStmt.params);
        if (res.rowsAffected === 1) {
          return {
            ...current,
            subject_id: subjectId,
            email,
            phone_number: phoneNumber,
            preferred_username: preferredUsername,
            display_name: displayName,
            claims_json: claimsJson,
            custom_attributes_json: customAttributesJson,
            webhook_snapshot_json: webhookSnapshotJson,
            version: nextVersion,
            updated_at: now,
          };
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('CAS mismatch')) {
        continue;
      }
      // Fenced: the compare-and-set's own row count (checked by the adapter) is a miss.
      if (fenced && error instanceof Error && error.message === ROWS_AFFECTED_MISMATCH)
        throw new AccountPiiRecordVersionMissError();
      throw error;
    }
  }

  if (fenced) throw new AccountPiiRecordVersionMissError();
  throw new Error('account_pii_record_cas_conflict');
}

const ERASURE_TOMBSTONE_ABSENT_SQL = `NOT EXISTS (
                 SELECT 1 FROM pii_erasure_tombstones
                  WHERE tenant_id = ?
                    AND erasure_kind IN ('account_marker', 'guest_marker')
                    AND (user_id = ? OR account_id = ?)
               )`;

/**
 * One statement, never replayed by the adapter (a compare-and-set whose acknowledgement was lost
 * must not be re-run blindly: a re-run would miss and hide that the first one applied).
 */
async function executeOnce(
  pii: DatabaseAdapter,
  statement: PreparedStatement
): Promise<{ rowsAffected: number }> {
  const [result] = await pii.batch([statement], { retry: false });
  return { rowsAffected: result?.rowsAffected ?? 0 };
}

function normalizedPiiUserId(userId: string): string {
  return userId.startsWith('account:') ? userId.slice('account:'.length) : userId;
}

/** An active record with these values, inserted only where none exists and none was erased. */
function insertRecordIfAbsentStatement(input: {
  tenantId: string;
  userId: string;
  accountId: string;
  subjectId: string;
  values: {
    email: string | null;
    phoneNumber: string | null;
    preferredUsername: string | null;
    displayName: string | null;
    claimsJson: string;
    customAttributesJson: string;
  };
  now: number;
}): PreparedStatement {
  return {
    sql: `INSERT INTO account_pii_records (
            tenant_id, account_id, user_id, subject_id, lifecycle_state,
            email, phone_number, preferred_username, display_name,
            claims_json, custom_attributes_json, version, created_at, updated_at
          )
          SELECT ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, 1, ?, ?
          FROM (SELECT 1) AS anchor
          WHERE ${ERASURE_TOMBSTONE_ABSENT_SQL}
          ON CONFLICT (tenant_id, user_id) DO NOTHING`,
    params: [
      input.tenantId,
      input.accountId,
      input.userId,
      input.subjectId,
      input.values.email,
      input.values.phoneNumber,
      input.values.preferredUsername,
      input.values.displayName,
      input.values.claimsJson,
      input.values.customAttributesJson,
      input.now,
      input.now,
      input.tenantId,
      input.userId,
      input.accountId,
    ],
  };
}

/** The outcome of one compare-and-set on an account's PII record. */
export type AccountPiiRecordCasResult = 'applied' | 'missed';

/**
 * ONE compare-and-set of an account's PII record at the version it was read at (`expected`, or
 * null when there was no record): the given fields set (a null removes one) on the values read,
 * the version advanced by one. No re-read and no retry (unlike mutateAccountPiiRecord): `missed`
 * means the record changed since it was read, or the account is being erased, and nothing was
 * written. Throws when the database does not answer (the result is then unknown).
 */
export async function mutateAccountPiiRecordAt(
  pii: DatabaseAdapter,
  input: {
    tenantId: string;
    userId: string;
    accountId?: string;
    subjectId?: string | null;
    expected: AccountPiiRecordRow | null;
    setFields: Partial<Record<CanonicalSensitiveUserField, string | null>>;
    now?: number;
  }
): Promise<AccountPiiRecordCasResult> {
  const userId = normalizedPiiUserId(input.userId);
  const accountId = input.expected?.account_id ?? input.accountId ?? toCanonicalAccountId(userId);
  const now = input.now ?? getCurrentTimestamp();
  const current = input.expected;
  if (current && current.lifecycle_state !== 'active') return 'missed';
  let email = current?.email ?? null;
  let phoneNumber = current?.phone_number ?? null;
  let preferredUsername = current?.preferred_username ?? null;
  let displayName = current?.display_name ?? null;
  const claims = parsePiiJsonObject(current?.claims_json);
  for (const [rawKey, value] of Object.entries(input.setFields)) {
    if (value === undefined) continue;
    const field = rawKey as CanonicalSensitiveUserField;
    if (field === 'custom_attributes_json' || field === 'address_json') {
      throw new Error('account_pii_field_not_settable_here');
    }
    if (field === 'email') email = value;
    else if (field === 'phone_number') phoneNumber = value;
    else if (field === 'preferred_username') preferredUsername = value;
    else if (field === 'name') displayName = value;
    else if (value === null) delete claims[field];
    else claims[field] = value;
  }
  if (!current) {
    const insert = insertRecordIfAbsentStatement({
      tenantId: input.tenantId,
      userId,
      accountId,
      subjectId: toCanonicalSubjectId(userId, input.subjectId),
      values: {
        email,
        phoneNumber,
        preferredUsername,
        displayName,
        claimsJson: JSON.stringify(claims),
        customAttributesJson: '{}',
      },
      now,
    });
    const inserted = await executeOnce(pii, insert);
    return inserted.rowsAffected === 1 ? 'applied' : 'missed';
  }
  const version = Number(current.version);
  const updated = await executeOnce(pii, {
    sql: `UPDATE account_pii_records
        SET email = ?, phone_number = ?, preferred_username = ?, display_name = ?,
            claims_json = ?, version = ?, updated_at = ?
      WHERE tenant_id = ? AND account_id = ? AND version = ? AND lifecycle_state = 'active'
        AND ${ERASURE_TOMBSTONE_ABSENT_SQL}`,
    params: [
      email,
      phoneNumber,
      preferredUsername,
      displayName,
      JSON.stringify(claims),
      version + 1,
      now,
      input.tenantId,
      current.account_id,
      version,
      input.tenantId,
      userId,
      current.account_id,
    ],
  });
  return updated.rowsAffected === 1 ? 'applied' : 'missed';
}

/**
 * Advances the version of an account's PII record without changing a value (a no-op CAS at the
 * version read, retried on a miss), so that any compare-and-set prepared at an earlier version can
 * no longer apply. Where there is no record yet, an empty one is created (an insert-if-absent
 * prepared earlier then conflicts). `gone`: the record is being erased or was (nothing to fence).
 */
export async function bumpAccountPiiRecordVersion(
  pii: DatabaseAdapter,
  input: {
    tenantId: string;
    userId: string;
    accountId?: string;
    subjectId?: string | null;
    now?: number;
    maxAttempts?: number;
  }
): Promise<'bumped' | 'gone'> {
  const userId = normalizedPiiUserId(input.userId);
  const accountId = input.accountId ?? toCanonicalAccountId(userId);
  const attempts = input.maxAttempts ?? 16;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const now = input.now ?? getCurrentTimestamp();
    const current = await readAccountPiiRecord(pii, input.tenantId, userId, {
      includeInactive: true,
      queryOptions: { consistencyClass: 'primary_required' },
    });
    if (current && current.lifecycle_state !== 'active') return 'gone';
    if (!current) {
      const insert = insertRecordIfAbsentStatement({
        tenantId: input.tenantId,
        userId,
        accountId,
        subjectId: toCanonicalSubjectId(userId, input.subjectId),
        values: {
          email: null,
          phoneNumber: null,
          preferredUsername: null,
          displayName: null,
          claimsJson: '{}',
          customAttributesJson: '{}',
        },
        now,
      });
      if ((await executeOnce(pii, insert)).rowsAffected === 1) return 'bumped';
      const marker = await pii.queryOne<{ record_id: string }>(
        `SELECT record_id FROM pii_erasure_tombstones
          WHERE tenant_id = ? AND erasure_kind IN ('account_marker', 'guest_marker')
            AND (user_id = ? OR account_id = ?)
          LIMIT 1`,
        [input.tenantId, userId, accountId],
        { consistencyClass: 'primary_required' }
      );
      if (marker) return 'gone';
      continue;
    }
    const version = Number(current.version);
    const bumped = await executeOnce(pii, {
      sql: `UPDATE account_pii_records SET version = ?, updated_at = ?
        WHERE tenant_id = ? AND account_id = ? AND version = ? AND lifecycle_state = 'active'`,
      params: [version + 1, now, input.tenantId, current.account_id, version],
    });
    if (bumped.rowsAffected === 1) return 'bumped';
  }
  throw new Error('account_pii_version_bump_contended');
}

/**
 * Scrub PII values while keeping `lifecycle_state = 'active'` for PII-only deletion (`DELETE /users/:id/pii`).
 */
export function scrubAccountPiiRecordForPiiOnlyErasureStatement(input: {
  tenantId: string;
  userId: string;
  now: number;
}): PreparedStatement {
  const userId = input.userId.startsWith('account:')
    ? input.userId.slice('account:'.length)
    : input.userId;
  return {
    sql: `UPDATE account_pii_records
             SET email = NULL,
                 phone_number = NULL,
                 preferred_username = NULL,
                 display_name = NULL,
                 claims_json = '{}',
                 custom_attributes_json = '{}',
                 version = version + 1,
                 updated_at = ?
           WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active'`,
    params: [input.now, input.tenantId, userId],
  };
}

/**
 * Irreversibly transition `account_pii_records` to `lifecycle_state = 'deleted'` and scrub all PII
 * columns (preserving any unexpired `webhook_snapshot_json` for post-deletion webhook delivery).
 */
export function tombstoneAccountPiiRecordStatement(input: {
  tenantId: string;
  userId: string;
  accountId?: string;
  subjectId?: string | null;
  now: number;
}): PreparedStatement {
  const userId = input.userId.startsWith('account:')
    ? input.userId.slice('account:'.length)
    : input.userId;
  const accountId = input.accountId ?? toCanonicalAccountId(userId);
  const subjectId = toCanonicalSubjectId(userId, input.subjectId);
  return {
    sql: `INSERT INTO account_pii_records (
            tenant_id, account_id, user_id, subject_id, lifecycle_state,
            email, phone_number, preferred_username, display_name,
            claims_json, custom_attributes_json, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'deleted', NULL, NULL, NULL, NULL, '{}', '{}', 1, ?, ?)
          ON CONFLICT (tenant_id, account_id) DO UPDATE SET
            lifecycle_state = 'deleted',
            email = NULL,
            phone_number = NULL,
            preferred_username = NULL,
            display_name = NULL,
            claims_json = '{}',
            custom_attributes_json = '{}',
            version = account_pii_records.version + 1,
            updated_at = excluded.updated_at`,
    params: [input.tenantId, accountId, userId, subjectId, input.now, input.now],
  };
}
