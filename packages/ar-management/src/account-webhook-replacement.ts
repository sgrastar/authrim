import {
  ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS,
  ensureDatabaseAdapter,
  parseAccountWebhookSnapshots,
  readAccountPiiRecord,
  resolveTenantAssignedDatabaseSourcesFromRegistry,
  serializeAccountWebhookSnapshots,
  toCanonicalAccountId,
  toCanonicalSubjectId,
  type DatabaseAdapter,
  type Env,
  type PreparedStatement,
} from '@authrim/ar-lib-core';

function normalizeUserId(userId: string): string {
  return userId.startsWith('account:') ? userId.slice('account:'.length) : userId;
}

/** Scheduled operations must locate the account's Core shard, not assume the tenant default. */
export async function resolveReplacementWebhookCore(
  env: Env,
  tenantId: string,
  userId: string
): Promise<DatabaseAdapter> {
  const normalizedUser = normalizeUserId(userId);
  const stores = await resolveTenantAssignedDatabaseSourcesFromRegistry(env, {
    tenantId,
    role: 'tenant_core',
    maxStores: 32,
    concurrency: 4,
  });
  let found: DatabaseAdapter | undefined;
  for (const store of stores) {
    const adapter = ensureDatabaseAdapter(store.source, 'account-email-webhook-core');
    const account = await adapter.queryOne<{ id: string }>(
      'SELECT id FROM identity_accounts WHERE tenant_id = ? AND user_id = ?',
      [tenantId, normalizedUser],
      { consistencyClass: 'primary_required' }
    );
    if (!account) continue;
    if (found) throw new Error('account_email_webhook_ambiguous_account');
    found = adapter;
  }
  if (!found) throw new Error('account_email_webhook_account_unavailable');
  return found;
}

/** Statements run in the same PII batch that commits identifier replacement completion. */
export async function replacementWebhookStatements(input: {
  core: DatabaseAdapter;
  pii: DatabaseAdapter;
  operationId: string;
  tenantId: string;
  userId: string;
  before: string;
  after: string;
  now: number;
}): Promise<PreparedStatement[]> {
  const normalizedUser = normalizeUserId(input.userId);
  const canonicalAccountId = toCanonicalAccountId(normalizedUser);
  const account = await input.core.queryOne<{
    id: string;
    registration_state: string;
    primary_subject_id: string | null;
  }>(
    `SELECT id, registration_state, primary_subject_id FROM identity_accounts
     WHERE tenant_id = ? AND user_id = ? AND account_type = 'user'
       AND lifecycle_state NOT IN ('deleted', 'deleting') AND directory_publication_state = 'active'`,
    [input.tenantId, normalizedUser],
    { consistencyClass: 'primary_required' }
  );
  if (!account) return [];

  const registrationState: 'guest' | 'registered' =
    account.registration_state === 'guest' ? 'guest' : 'registered';
  const id = `evt_email_change:${input.operationId}`;
  const current = await readAccountPiiRecord(input.pii, input.tenantId, normalizedUser, {
    includeInactive: true,
    queryOptions: { consistencyClass: 'primary_required' },
  });
  if (current && current.lifecycle_state !== 'active') return [];

  const snapshots = parseAccountWebhookSnapshots(current?.webhook_snapshot_json);
  const statements: PreparedStatement[] = [];
  // The snapshot text this attempt's CAS writes (or, on a retry whose entry is already stored,
  // the text it read). The outbox row is gated on it, so it commits only with that CAS.
  let attemptSnapshotJson = current?.webhook_snapshot_json ?? null;

  if (!snapshots[id]) {
    snapshots[id] = {
      account_id: account.id,
      event_type: 'account.email.changed',
      registration_state: registrationState,
      email_before_json: JSON.stringify(input.before),
      email_after_json: JSON.stringify(input.after),
      created_at: input.now,
      expires_at: input.now + ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS,
    };
    const serialized = serializeAccountWebhookSnapshots(snapshots);
    attemptSnapshotJson = serialized;
    if (current) {
      const currentVersion = Number(current.version ?? 1);
      statements.push({
        sql: `UPDATE account_pii_records
                 SET webhook_snapshot_json = ?,
                     version = ?,
                     updated_at = ?
               WHERE tenant_id = ?
                 AND account_id = ?
                 AND version = ?
                 AND lifecycle_state = 'active'
                 AND EXISTS (
                   SELECT 1 FROM pii_identity_operations
                    WHERE operation_id = ?
                      AND operation_kind = 'identifier_replacement'
                      AND tenant_id = ?
                      AND account_id IN (?, ?)
                      AND state = 'completed'
                 )`,
        params: [
          serialized,
          currentVersion + 1,
          input.now,
          input.tenantId,
          current.account_id,
          currentVersion,
          input.operationId,
          input.tenantId,
          normalizedUser,
          canonicalAccountId,
        ],
      });
    } else {
      const subjectId = toCanonicalSubjectId(normalizedUser, account.primary_subject_id);
      statements.push({
        sql: `INSERT INTO account_pii_records (
                tenant_id, account_id, user_id, subject_id, lifecycle_state,
                claims_json, custom_attributes_json, webhook_snapshot_json,
                version, created_at, updated_at
              )
              SELECT ?, ?, ?, ?, 'active', '{}', '{}', ?, 1, ?, ?
              FROM (SELECT 1) AS anchor
              WHERE EXISTS (
                SELECT 1 FROM pii_identity_operations
                 WHERE operation_id = ?
                   AND operation_kind = 'identifier_replacement'
                   AND tenant_id = ?
                   AND account_id IN (?, ?)
                   AND state = 'completed'
              )
                AND NOT EXISTS (
                  SELECT 1 FROM pii_erasure_tombstones
                   WHERE tenant_id = ?
                     AND erasure_kind IN ('account_marker', 'guest_marker')
                     AND (user_id = ? OR account_id = ?)
                )
              ON CONFLICT (tenant_id, user_id) DO NOTHING`,
        params: [
          input.tenantId,
          canonicalAccountId,
          normalizedUser,
          subjectId,
          serialized,
          input.now,
          input.now,
          input.operationId,
          input.tenantId,
          normalizedUser,
          canonicalAccountId,
          input.tenantId,
          normalizedUser,
          canonicalAccountId,
        ],
      });
    }
  }

  statements.push({
    sql: `INSERT INTO pii_event_outbox (
            id, tenant_id, topic, partition_key, payload_json,
            status, attempt_count, next_attempt_at, created_at, updated_at
          )
          SELECT ?, ?, 'account.webhook', ?, ?, 'pending', 0, 0, CAST(? AS BIGINT), CAST(? AS BIGINT)
          FROM (SELECT 1) AS anchor
          WHERE EXISTS (
            SELECT 1 FROM pii_identity_operations
             WHERE operation_id = ?
               AND operation_kind = 'identifier_replacement'
               AND tenant_id = ?
               AND account_id IN (?, ?)
               AND state = 'completed'
          )
            AND EXISTS (
              SELECT 1 FROM account_pii_records
               WHERE tenant_id = ?
                 AND account_id = ?
                 AND lifecycle_state = 'active'
                 AND webhook_snapshot_json = ?
            )
          ON CONFLICT (id) DO NOTHING`,
    params: [
      id,
      input.tenantId,
      normalizedUser,
      JSON.stringify({
        user_id: normalizedUser,
        event_type: 'account.email.changed',
        registration_state: registrationState,
        previous_registration_state: null,
        changed_field: 'email',
        occurred_at: input.now,
      }),
      input.now,
      input.now,
      input.operationId,
      input.tenantId,
      normalizedUser,
      canonicalAccountId,
      input.tenantId,
      current?.account_id ?? canonicalAccountId,
      attemptSnapshotJson,
    ],
  });

  return statements;
}
