import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import {
  mutateAccountPiiRecord,
  parseAccountWebhookSnapshots,
  readAccountPiiRecord,
  serializeAccountWebhookSnapshots,
  toCanonicalAccountId,
  toCanonicalSubjectId,
  type AccountWebhookSnapshotEntry,
} from '../repositories/pii/account-pii-record';

export const ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS = 7 * 86400_000;

/**
 * The fixed key of the replaceable slot for `account.updated` (custom profile) attempts: one per
 * account, overwritten by each write. It is never a delivery snapshot id (those are event ids or
 * `account-deletion:…`) and holds no e-mail.
 */
export const ACCOUNT_UPDATED_SNAPSHOT_SLOT = 'slot:account.updated';

export interface AccountWebhookSnapshotOwner {
  id: string;
  tenant_id: string;
  user_id: string | null;
  primary_subject_id?: string | null;
  account_type: string;
  registration_state: 'guest' | 'registered';
  directory_publication_state: string;
  lifecycle_state: string;
}

/**
 * The anchor row's snapshot text that one attempt's CAS writes. An outbox row gated on it commits
 * only when that CAS committed: the text holds the attempt's own random event id, so a lost CAS
 * (which D1 does not roll back on a count mismatch) leaves no event behind.
 */
export interface AccountWebhookAttemptSnapshot {
  /** `account_pii_records.account_id` of the row the CAS writes. */
  accountId: string;
  /** The exact `webhook_snapshot_json` the CAS writes. */
  webhookSnapshotJson: string;
}

export function buildPiiAccountWebhookOutboxInsert(input: {
  id: string;
  tenantId: string;
  userId: string;
  eventType: string;
  registrationState: 'guest' | 'registered';
  previousRegistrationState?: 'guest' | 'registered' | null;
  changedField?: string | null;
  occurredAt: number;
  /** Gate the row on this attempt's snapshot text (the extras of a PII CAS batch). */
  attemptSnapshot?: AccountWebhookAttemptSnapshot;
}): PreparedStatement {
  const payloadJson = JSON.stringify({
    user_id: input.userId,
    event_type: input.eventType,
    registration_state: input.registrationState,
    previous_registration_state: input.previousRegistrationState ?? null,
    changed_field: input.changedField ?? null,
    occurred_at: input.occurredAt,
  });
  if (input.attemptSnapshot) {
    return {
      sql: `INSERT INTO pii_event_outbox (
              id, tenant_id, topic, partition_key, payload_json,
              status, attempt_count, next_attempt_at, created_at, updated_at
            )
            SELECT ?, ?, 'account.webhook', ?, ?, 'pending', 0, 0, CAST(? AS BIGINT), CAST(? AS BIGINT)
            FROM (SELECT 1) AS attempt
            WHERE EXISTS (
              SELECT 1 FROM account_pii_records
               WHERE tenant_id = ? AND account_id = ? AND webhook_snapshot_json = ?
            )
            ON CONFLICT (id) DO NOTHING`,
      params: [
        input.id,
        input.tenantId,
        input.userId,
        payloadJson,
        input.occurredAt,
        input.occurredAt,
        input.tenantId,
        input.attemptSnapshot.accountId,
        input.attemptSnapshot.webhookSnapshotJson,
      ],
    };
  }
  return {
    sql: `INSERT INTO pii_event_outbox (
            id, tenant_id, topic, partition_key, payload_json,
            status, attempt_count, next_attempt_at, created_at, updated_at
          ) VALUES (?, ?, 'account.webhook', ?, ?, 'pending', 0, 0, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
    params: [
      input.id,
      input.tenantId,
      input.userId,
      payloadJson,
      input.occurredAt,
      input.occurredAt,
    ],
  };
}

/**
 * Capture the before/after email snapshot on `account_pii_records.webhook_snapshot_json` and emit
 * a `pii_event_outbox` (`topic = 'account.webhook'`) event in the same atomic CAS batch that updates
 * `account_pii_records.email`.
 */
export async function persistAccountEmailMutation(
  pii: DatabaseAdapter,
  account: AccountWebhookSnapshotOwner | null,
  after: unknown,
  options?: { onlyIfAbsent?: boolean; now?: number }
): Promise<void> {
  if (after !== null && typeof after !== 'string') {
    throw new Error('invalid_account_email_snapshot');
  }
  const userId = account?.user_id ?? null;
  if (!userId) return;

  const shouldNotify =
    account !== null &&
    account.account_type === 'user' &&
    account.directory_publication_state === 'active' &&
    !['deleted', 'deleting'].includes(account.lifecycle_state);

  const onlyIfAbsent = options?.onlyIfAbsent === true;
  const afterEmail = after;
  const afterJson = JSON.stringify(afterEmail);

  await mutateAccountPiiRecord(pii, {
    tenantId: account!.tenant_id,
    userId,
    accountId: account!.id,
    subjectId: account!.primary_subject_id,
    setFields: { email: afterEmail },
    now: options?.now,
    extraBatchStatements: ({ previous, nextWebhookSnapshots, now, rowAccountId }) => {
      const previousEmail =
        previous && previous.lifecycle_state === 'active' ? previous.email : null;
      const hasExistingNonEmpty =
        previousEmail !== null && previousEmail !== undefined && previousEmail !== '';
      if (onlyIfAbsent && hasExistingNonEmpty && previousEmail !== afterEmail) {
        return { skipFieldWrite: true };
      }
      if (!shouldNotify) {
        return {};
      }
      const previousJson = JSON.stringify(
        onlyIfAbsent && !hasExistingNonEmpty ? null : (previousEmail ?? null)
      );
      if (previousJson === afterJson || (onlyIfAbsent && hasExistingNonEmpty)) {
        return {};
      }
      const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
      const updatedSnapshots = {
        ...nextWebhookSnapshots,
        [eventId]: {
          account_id: account.id,
          event_type: 'account.email.changed',
          registration_state: account.registration_state,
          email_before_json: previousJson,
          email_after_json: afterJson,
          created_at: now,
          expires_at: now + ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS,
        } satisfies AccountWebhookSnapshotEntry,
      };
      return {
        webhookSnapshots: updatedSnapshots,
        statements: [
          buildPiiAccountWebhookOutboxInsert({
            id: eventId,
            tenantId: account.tenant_id,
            userId,
            eventType: 'account.email.changed',
            registrationState: account.registration_state,
            changedField: 'email',
            occurredAt: now,
            attemptSnapshot: {
              accountId: rowAccountId,
              webhookSnapshotJson: serializeAccountWebhookSnapshots(updatedSnapshots) ?? '',
            },
          }),
        ],
      };
    },
  });
}

/** Must run before Core deletion or PII cleanup. Retrying never replaces the captured value. */
export async function captureAccountDeletionSnapshot(
  pii: DatabaseAdapter,
  account: AccountWebhookSnapshotOwner,
  nowMs?: number
): Promise<void> {
  if (account.account_type !== 'user' || !account.user_id) return;
  const userId = account.user_id;
  const accountId = toCanonicalAccountId(userId);
  const subjectId = toCanonicalSubjectId(userId, account.primary_subject_id);
  const snapshotId = `account-deletion:${account.tenant_id}:${userId}`;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const now = nowMs ?? Date.now();
    const current = await readAccountPiiRecord(pii, account.tenant_id, userId, {
      includeInactive: true,
      queryOptions: { consistencyClass: 'primary_required' },
    });
    const snapshots = parseAccountWebhookSnapshots(current?.webhook_snapshot_json);
    if (snapshots[snapshotId]) return;

    // The capture runs after the PII freeze, which turns the anchor to 'erasing' and keeps its
    // values until the erasure: read the email from an active or erasing anchor.
    const currentEmail =
      current && ['active', 'erasing'].includes(current.lifecycle_state) ? current.email : null;
    snapshots[snapshotId] = {
      account_id: account.id || accountId,
      event_type: 'account.deleted',
      registration_state: account.registration_state,
      email_before_json: JSON.stringify(currentEmail ?? null),
      email_after_json: 'null',
      created_at: now,
      expires_at: now + ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS,
    };
    const serialized = serializeAccountWebhookSnapshots(snapshots);

    if (!current) {
      const inserted = await pii.execute(
        `INSERT INTO account_pii_records (
           tenant_id, account_id, user_id, subject_id, lifecycle_state,
           claims_json, custom_attributes_json, webhook_snapshot_json,
           version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'active', '{}', '{}', ?, 1, ?, ?)
         ON CONFLICT (tenant_id, account_id) DO NOTHING`,
        [account.tenant_id, accountId, userId, subjectId, serialized, now, now]
      );
      if (inserted.rowsAffected === 1) return;
      continue;
    }

    const currentVersion = Number(current.version ?? 1);
    const updated = await pii.execute(
      `UPDATE account_pii_records
          SET webhook_snapshot_json = ?,
              version = ?,
              updated_at = ?
        WHERE tenant_id = ? AND account_id = ? AND version = ?`,
      [serialized, currentVersion + 1, now, account.tenant_id, current.account_id, currentVersion]
    );
    if (updated.rowsAffected === 1) return;
  }
  throw new Error('account_deletion_snapshot_cas_conflict');
}

export async function readAccountWebhookSnapshot(
  pii: Pick<DatabaseAdapter, 'queryOne'>,
  tenantId: string,
  userId: string,
  snapshotId: string
): Promise<AccountWebhookSnapshotEntry | null> {
  const row = await pii.queryOne<{ webhook_snapshot_json: string | null }>(
    `SELECT webhook_snapshot_json
       FROM account_pii_records
      WHERE tenant_id = ? AND user_id = ?
      LIMIT 1`,
    [tenantId, userId],
    { consistencyClass: 'primary_required' }
  );
  if (!row?.webhook_snapshot_json) return null;
  const map = parseAccountWebhookSnapshots(row.webhook_snapshot_json);
  return map[snapshotId] ?? null;
}

export async function redactAccountWebhookEmailSnapshots(
  pii: DatabaseAdapter,
  tenantId: string,
  userId: string,
  nowMs = Date.now()
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = await readAccountPiiRecord(pii, tenantId, userId, {
      includeInactive: true,
      queryOptions: { consistencyClass: 'primary_required' },
    });
    if (!current?.webhook_snapshot_json) return;
    const snapshots = parseAccountWebhookSnapshots(current.webhook_snapshot_json);
    let changed = false;
    for (const entry of Object.values(snapshots)) {
      if (entry.email_after_json !== null && entry.email_after_json !== 'null') {
        entry.email_before_json = 'null';
        entry.email_after_json = 'null';
        changed = true;
      }
    }
    if (!changed) return;
    const currentVersion = Number(current.version ?? 1);
    const updated = await pii.execute(
      `UPDATE account_pii_records
          SET webhook_snapshot_json = ?,
              version = ?,
              updated_at = ?
        WHERE tenant_id = ? AND account_id = ? AND version = ?`,
      [
        serializeAccountWebhookSnapshots(snapshots),
        currentVersion + 1,
        nowMs,
        tenantId,
        current.account_id,
        currentVersion,
      ]
    );
    if (updated.rowsAffected === 1) return;
  }
  throw new Error('account_webhook_snapshot_redact_cas_conflict');
}

/** How many anchors one prune run reads. */
export const ACCOUNT_WEBHOOK_SNAPSHOT_PRUNE_PAGE = 100;

/** Where the prune of one PII store resumes (the last `account_id` of the previous page). */
export interface AccountWebhookSnapshotPruneCursor {
  kv: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
  };
  bindingRef: string;
}

export function accountWebhookSnapshotPruneCursorKey(tenantId: string, bindingRef: string): string {
  return `account_webhook_snapshot_prune:${tenantId}:${bindingRef}`;
}

/** What one prune run did (pruneExpiredAccountWebhookSnapshots). */
export interface AccountWebhookSnapshotPruneResult {
  /** Rows of the page whose turn came (changed or not). */
  visited: number;
  /** Rows whose expired values were nulled. */
  pruned: number;
  /** The run stopped at `deadlineMs` before a row; the cursor names the last row visited. */
  stoppedForTime: boolean;
  /** A short page: the pass reached its end and the cursor wrapped to the start. */
  passComplete: boolean;
}

/** Optional bounds of one prune run. */
export interface AccountWebhookSnapshotPruneOptions {
  /** Epoch milliseconds: no row's UPDATE starts at or after it. None: the whole page. */
  deadlineMs?: number;
  /** The clock `deadlineMs` is checked against; `Date.now` otherwise. */
  clock?: () => number;
}

/**
 * Nulls the e-mail values of expired snapshot entries, one page of anchors per run. Only anchors
 * with a field still holding a value are selected (`serializeAccountWebhookSnapshots` writes no
 * whitespace, so a value reads `"email_before_json":"` and a pruned field `"email_before_json":null`),
 * in `account_id` order past the cursor; the cursor moves past every selected row, changed or not,
 * and wraps to the start after a short page. Every matching anchor is therefore visited once per
 * pass. Without a cursor each run starts from the beginning. With `deadlineMs`, the time is checked
 * before each row; a run stopped by it saves the cursor at the last row visited, so the next run
 * resumes from the row it did not reach.
 */
export async function pruneExpiredAccountWebhookSnapshots(
  pii: DatabaseAdapter,
  tenantId: string,
  nowMs: number,
  cursor?: AccountWebhookSnapshotPruneCursor,
  options: AccountWebhookSnapshotPruneOptions = {}
): Promise<AccountWebhookSnapshotPruneResult> {
  const cursorKey = cursor ? accountWebhookSnapshotPruneCursorKey(tenantId, cursor.bindingRef) : '';
  // A lost or unreadable cursor restarts the pass: that only delays.
  const after = cursor ? ((await cursor.kv.get(cursorKey).catch(() => null)) ?? '') : '';
  const rows = await pii.query<{
    account_id: string;
    webhook_snapshot_json: string | null;
    version: number;
  }>(
    `SELECT account_id, webhook_snapshot_json, version
       FROM account_pii_records
      WHERE tenant_id = ? AND webhook_snapshot_json IS NOT NULL
        AND (webhook_snapshot_json LIKE '%"email_before_json":"%'
          OR webhook_snapshot_json LIKE '%"email_after_json":"%')
        AND account_id > ?
      ORDER BY account_id
      LIMIT ${ACCOUNT_WEBHOOK_SNAPSHOT_PRUNE_PAGE}`,
    [tenantId, after]
  );
  const clock = options.clock ?? Date.now;
  let visited = 0;
  let pruned = 0;
  let stoppedForTime = false;
  for (const row of rows) {
    if (options.deadlineMs !== undefined && clock() >= options.deadlineMs) {
      stoppedForTime = true;
      break;
    }
    visited += 1;
    if (!row.webhook_snapshot_json) continue;
    const snapshots = parseAccountWebhookSnapshots(row.webhook_snapshot_json);
    let changed = false;
    for (const entry of Object.values(snapshots)) {
      if (
        entry.expires_at <= nowMs &&
        (entry.email_before_json !== null || entry.email_after_json !== null)
      ) {
        entry.email_before_json = null;
        entry.email_after_json = null;
        changed = true;
      }
    }
    if (!changed) continue;
    const currentVersion = Number(row.version ?? 1);
    await pii.execute(
      `UPDATE account_pii_records
          SET webhook_snapshot_json = ?,
              version = ?,
              updated_at = ?
        WHERE tenant_id = ? AND account_id = ? AND version = ?`,
      [
        serializeAccountWebhookSnapshots(snapshots),
        currentVersion + 1,
        nowMs,
        tenantId,
        row.account_id,
        currentVersion,
      ]
    );
    pruned += 1;
  }
  const passComplete = !stoppedForTime && rows.length < ACCOUNT_WEBHOOK_SNAPSHOT_PRUNE_PAGE;
  if (cursor) {
    await cursor.kv.put(
      cursorKey,
      stoppedForTime
        ? visited > 0
          ? rows[visited - 1].account_id
          : after
        : passComplete
          ? ''
          : rows[rows.length - 1].account_id
    );
  }
  return { visited, pruned, stoppedForTime, passComplete };
}
