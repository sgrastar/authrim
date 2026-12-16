import type { DatabaseAdapter, PreparedStatement } from '../../db';

export interface StoredCustomFieldEntry {
  value: string;
  type: string;
}

export interface StoredUserCustomFieldRow {
  field_name: string;
  field_value: string;
  field_type: string;
}

export interface UpsertUserCustomFieldValueParams {
  adapter: DatabaseAdapter;
  userId: string;
  tenantId: string;
  fieldName: string;
  fieldValue: string;
  fieldType: string;
}

export interface MutateUserCustomFieldsParams {
  adapter: DatabaseAdapter;
  userId: string;
  tenantId: string;
  set?: Record<string, StoredCustomFieldEntry>;
  remove?: readonly string[];
  clearAll?: boolean;
  /**
   * A writer running under the admin profile update's lease (existing-user-update.ts): whether
   * the account's `metadata_json` text, as read, still carries that lease. The write is then
   * gated on that exact text (and its `account.updated` row on the write having applied), so it
   * never lands for an operation whose lease was taken over; CustomFieldWriteFencedError when the
   * lease is not this operation's.
   */
  leaseFence?: (metadataJson: string | null) => boolean;
}

/** The writer's lease (MutateUserCustomFieldsParams.leaseFence) is no longer its own. */
export class CustomFieldWriteFencedError extends Error {
  constructor() {
    super('custom_field_write_fenced');
    this.name = 'CustomFieldWriteFencedError';
  }
}

/** Raised instead of writing a custom attribute of an account being deleted, or deleted. */
export class CustomFieldAccountRemovedError extends Error {
  constructor() {
    super('custom_field_account_removed');
    this.name = 'CustomFieldAccountRemovedError';
  }
}

interface AccountCustomFieldsStateRow {
  id: string;
  account_type: string;
  lifecycle_state: string;
  registration_state: string;
  directory_publication_state: string;
  custom_fields_json: string | null;
  version: number | string | null;
  metadata_json?: string | null;
}

const MAX_CAS_ATTEMPTS = 5;

export function parseStoredCustomFieldsJson(raw: unknown): Record<string, StoredCustomFieldEntry> {
  if (!raw) return {};
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }
  const result: Record<string, StoredCustomFieldEntry> = {};
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof entry === 'string') {
      result[key] = { value: entry, type: 'string' };
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      if (typeof record.value === 'string') {
        result[key] = {
          value: record.value,
          type: typeof record.type === 'string' && record.type ? record.type : 'string',
        };
      }
    }
  }
  return result;
}

export function serializeStoredCustomFieldsJson(
  entries: Record<string, StoredCustomFieldEntry>
): string {
  const keys = Object.keys(entries).sort();
  if (keys.length === 0) return '{}';
  const sorted: Record<string, StoredCustomFieldEntry> = {};
  for (const key of keys) {
    sorted[key] = entries[key];
  }
  return JSON.stringify(sorted);
}

export function toStoredUserCustomFieldRows(raw: unknown): StoredUserCustomFieldRow[] {
  const entries = parseStoredCustomFieldsJson(raw);
  return Object.entries(entries).map(([field_name, entry]) => ({
    field_name,
    field_value: entry.value,
    field_type: entry.type,
  }));
}

export async function readUserCustomFields(
  adapter: Pick<DatabaseAdapter, 'queryOne'>,
  tenantId: string,
  userId: string,
  options?: { consistencyClass?: 'primary_required' }
): Promise<Record<string, StoredCustomFieldEntry>> {
  const row = await adapter.queryOne<{ custom_fields_json: string | null }>(
    'SELECT custom_fields_json FROM identity_accounts WHERE tenant_id = ? AND user_id = ? LIMIT 1',
    [tenantId, userId],
    options?.consistencyClass ? { consistencyClass: options.consistencyClass } : undefined
  );
  return parseStoredCustomFieldsJson(row?.custom_fields_json);
}

/**
 * CAS-guarded mutation of `identity_accounts.custom_fields_json`.
 *
 * Refuses writes for accounts in `deleting` or `deleted` (`CustomFieldAccountRemovedError`),
 * serialises concurrent writers with `version = ?` optimistic CAS (DSQL-portable, no `FOR SHARE`),
 * and emits an `account_webhook_outbox` `custom_profile` notification when a published user
 * account's stored custom fields change.
 */
export async function mutateUserCustomFields(
  params: MutateUserCustomFieldsParams
): Promise<boolean> {
  const { adapter, tenantId, userId } = params;
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const account = await adapter.queryOne<AccountCustomFieldsStateRow>(
      `SELECT id, account_type, lifecycle_state, registration_state,
              directory_publication_state, custom_fields_json, version, metadata_json
         FROM identity_accounts
        WHERE tenant_id = ? AND user_id = ?
        LIMIT 1`,
      [tenantId, userId],
      { consistencyClass: 'primary_required' }
    );
    if (!account) {
      if (params.clearAll || (params.remove?.length && !Object.keys(params.set ?? {}).length)) {
        return false;
      }
      throw new Error('custom_field_account_not_found');
    }
    if (account.lifecycle_state === 'deleting' || account.lifecycle_state === 'deleted') {
      if (params.clearAll) {
        // Erasure / directory removal cleanup may clear custom_fields_json after marking deleted.
        const currentRaw = serializeStoredCustomFieldsJson(
          parseStoredCustomFieldsJson(account.custom_fields_json)
        );
        if (currentRaw === '{}') return false;
        const result = await adapter.execute(
          `UPDATE identity_accounts
              SET custom_fields_json = '{}', version = ?
            WHERE tenant_id = ? AND id = ?`,
          [Number(account.version ?? 1) + 1, tenantId, account.id]
        );
        return result.rowsAffected > 0;
      }
      throw new CustomFieldAccountRemovedError();
    }
    const leaseText = account.metadata_json ?? null;
    if (params.leaseFence && (leaseText === null || !params.leaseFence(leaseText)))
      throw new CustomFieldWriteFencedError();
    // Under a lease: the exact text read (a lease taken over, or released, changes it).
    const leaseGate = params.leaseFence ? ' AND metadata_json = ?' : '';
    const leaseParams = params.leaseFence ? [leaseText] : [];

    const previousEntries = parseStoredCustomFieldsJson(account.custom_fields_json);
    const previousSerialized = serializeStoredCustomFieldsJson(previousEntries);
    const nextEntries: Record<string, StoredCustomFieldEntry> = params.clearAll
      ? {}
      : { ...previousEntries };
    if (!params.clearAll) {
      for (const key of params.remove ?? []) {
        delete nextEntries[key];
      }
      for (const [key, entry] of Object.entries(params.set ?? {})) {
        nextEntries[key] = { value: entry.value, type: entry.type || 'string' };
      }
    }
    const nextSerialized = serializeStoredCustomFieldsJson(nextEntries);
    const changed = nextSerialized !== previousSerialized;
    const currentVersion = Number(account.version ?? 1);
    const now = Date.now();

    const hasExplicitVersion = account.version !== null && account.version !== undefined;
    const updateStatement: PreparedStatement = hasExplicitVersion
      ? {
          sql: `UPDATE identity_accounts
                   SET custom_fields_json = ?,
                       version = ?
                 WHERE tenant_id = ?
                   AND id = ?
                   AND version = ?
                   AND lifecycle_state NOT IN ('deleting', 'deleted')${leaseGate}`,
          params: [
            nextSerialized,
            currentVersion + 1,
            tenantId,
            account.id,
            currentVersion,
            ...leaseParams,
          ],
          expectedRowsAffected: 1,
        }
      : {
          sql: `UPDATE identity_accounts
                   SET custom_fields_json = ?,
                       version = ?
                 WHERE tenant_id = ?
                   AND id = ?
                   AND lifecycle_state NOT IN ('deleting', 'deleted')${leaseGate}`,
          params: [nextSerialized, currentVersion + 1, tenantId, account.id, ...leaseParams],
          expectedRowsAffected: 1,
        };

    const shouldEmitWebhook =
      changed &&
      account.account_type === 'user' &&
      account.directory_publication_state === 'active';

    const webhookParams = [
      `evt_${crypto.randomUUID().replace(/-/g, '')}`,
      tenantId,
      userId,
      JSON.stringify({
        user_id: userId,
        event_type: 'account.updated',
        registration_state: account.registration_state,
        previous_registration_state: null,
        changed_field: 'custom_profile',
        occurred_at: now,
      }),
      now,
      now,
    ];
    const webhookStatement: PreparedStatement | null = !shouldEmitWebhook
      ? null
      : params.leaseFence
        ? {
            // Under a lease: only with the write above (the row as it leaves it), so a write the
            // lease gate refused leaves no event either (D1 checks row counts after commit).
            sql: `INSERT INTO core_event_outbox (
                  id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
                  status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
                )
                SELECT CAST(? AS TEXT), CAST(? AS TEXT), 'account_webhook', 'account.webhook',
                  'account.updated', 'user', CAST(? AS TEXT), 'pending', 0, 0, CAST(? AS TEXT),
                  CAST(? AS BIGINT), CAST(? AS BIGINT)
                  FROM identity_accounts
                 WHERE tenant_id = ? AND id = ? AND version = ? AND custom_fields_json = ?
                   AND metadata_json = ?
                ON CONFLICT (id) DO NOTHING`,
            params: [
              ...webhookParams,
              tenantId,
              account.id,
              currentVersion + 1,
              nextSerialized,
              leaseText,
            ],
          }
        : {
            sql: `INSERT INTO core_event_outbox (
                  id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
                  status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
                ) VALUES (?, ?, 'account_webhook', 'account.webhook', 'account.updated', 'user', ?, 'pending', 0, 0, ?, ?, ?)
                ON CONFLICT (id) DO NOTHING`,
            params: webhookParams,
          };

    try {
      // Under a lease: never replayed by the adapter (a replay after a lost acknowledgement
      // would miss and hide that the write applied); a lost one propagates as unknown.
      if ((webhookStatement || params.leaseFence) && typeof adapter.batch === 'function') {
        const results = await adapter.batch(
          webhookStatement ? [updateStatement, webhookStatement] : [updateStatement],
          { retry: false }
        );
        if ((results[0]?.rowsAffected ?? 0) === 1) {
          return changed;
        }
      } else {
        const result = await adapter.execute(updateStatement.sql, updateStatement.params);
        if (result.rowsAffected === 1) {
          if (webhookStatement) {
            await adapter.execute(webhookStatement.sql, webhookStatement.params);
          }
          return changed;
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('CAS mismatch')) {
        continue;
      }
      // Under a lease: the gated write's row count (checked by the adapter) is a miss; the next
      // attempt reads again and stops if the lease is no longer this writer's.
      if (
        params.leaseFence &&
        error instanceof Error &&
        error.message === 'database_batch_rows_affected_mismatch'
      )
        continue;
      throw error;
    }
  }
  throw new Error('custom_field_cas_conflict');
}

export async function upsertUserCustomFieldValue(
  params: UpsertUserCustomFieldValueParams
): Promise<void> {
  await mutateUserCustomFields({
    adapter: params.adapter,
    tenantId: params.tenantId,
    userId: params.userId,
    set: {
      [params.fieldName]: {
        value: params.fieldValue,
        type: params.fieldType,
      },
    },
  });
}

export async function deleteUserCustomFieldValue(params: {
  adapter: DatabaseAdapter;
  tenantId: string;
  userId: string;
  fieldName: string;
}): Promise<boolean> {
  return mutateUserCustomFields({
    adapter: params.adapter,
    tenantId: params.tenantId,
    userId: params.userId,
    remove: [params.fieldName],
  });
}

export async function clearUserCustomFields(
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<boolean> {
  return mutateUserCustomFields({
    adapter,
    tenantId,
    userId,
    clearAll: true,
  });
}
