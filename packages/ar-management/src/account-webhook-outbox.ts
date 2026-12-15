import { materializeAccountWebhookPayload } from './account-webhook-payload';
import {
  createEventDispatcherFromEnv,
  ensureDatabaseAdapter,
  pruneExpiredAccountWebhookSnapshots,
  resolveTenantDatabaseSourceFromRegistry,
  resolveTenantAssignedDatabaseSourcesFromRegistry,
  getSessionRevocationStore,
  logSystemEvent,
  getTenantCapabilityState,
  type SystemEventInput,
  type DatabaseAdapter,
  type Env,
  type EventPublishOptions,
  type EventPublishPayload,
} from '@authrim/ar-lib-core';
import type { GuestMaintenanceTarget } from './guest-lifecycle-scheduled';

export type AccountWebhookOutboxKind = 'core' | 'pii';

export interface AccountWebhookMaintenanceStore {
  adapter: DatabaseAdapter;
  bindingRef: string;
  outboxKind?: AccountWebhookOutboxKind;
}

export interface AccountWebhookMaintenanceTarget {
  tenantId: string;
  adapters: AccountWebhookMaintenanceStore[];
}

export interface AccountWebhookRow {
  id: string;
  tenant_id: string;
  user_id: string;
  event_type: string;
  registration_state: 'guest' | 'registered';
  previous_registration_state: 'guest' | 'registered' | null;
  changed_field: string | null;
  occurred_at: number;
  attempts: number;
}

/**
 * Rows removed per shard per run while webhooks are off. Dropping needs no HTTP, so this is larger
 * than the delivery batch (20). The delete binds the tenant, the lease time and one id per row, and
 * D1 allows 100 bound parameters per statement, so 90 leaves room.
 */
export const DROP_BATCH_PER_SHARD = 90;

interface DroppedRow {
  id: string;
  event_type: string;
  occurred_at: number | string;
}

interface CoreEventOutboxRawRow {
  id: string;
  tenant_id: string;
  event_type: string;
  subject_id: string | null;
  payload_json: string;
  attempt_count: number;
  created_at: number;
}

interface PiiEventOutboxRawRow {
  id: string;
  tenant_id: string;
  partition_key: string;
  payload_json: string;
  attempt_count: number;
  created_at: number;
}

function parseWebhookPayload(
  payloadJson: string,
  fallbackUserId: string,
  fallbackCreatedAt: number,
  fallbackEventType = 'account.updated'
): Omit<AccountWebhookRow, 'id' | 'tenant_id' | 'attempts'> {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(payloadJson) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    // Fallback below
  }
  const registrationState =
    parsed.registration_state === 'guest' || parsed.registration_state === 'registered'
      ? parsed.registration_state
      : 'registered';
  const previousRegistrationState =
    parsed.previous_registration_state === 'guest' ||
    parsed.previous_registration_state === 'registered'
      ? parsed.previous_registration_state
      : null;
  return {
    user_id: typeof parsed.user_id === 'string' && parsed.user_id ? parsed.user_id : fallbackUserId,
    event_type:
      typeof parsed.event_type === 'string' && parsed.event_type
        ? parsed.event_type
        : fallbackEventType,
    registration_state: registrationState,
    previous_registration_state: previousRegistrationState,
    changed_field: typeof parsed.changed_field === 'string' ? parsed.changed_field : null,
    occurred_at: Number(parsed.occurred_at ?? fallbackCreatedAt),
  };
}

function toAccountWebhookRowFromCore(raw: CoreEventOutboxRawRow): AccountWebhookRow {
  return {
    id: raw.id,
    tenant_id: raw.tenant_id,
    attempts: Number(raw.attempt_count ?? 0),
    ...parseWebhookPayload(
      raw.payload_json,
      raw.subject_id ?? '',
      raw.created_at,
      raw.event_type || 'account.updated'
    ),
  };
}

function toAccountWebhookRowFromPii(raw: PiiEventOutboxRawRow): AccountWebhookRow {
  return {
    id: raw.id,
    tenant_id: raw.tenant_id,
    attempts: Number(raw.attempt_count ?? 0),
    ...parseWebhookPayload(raw.payload_json, raw.partition_key, raw.created_at),
  };
}

/**
 * What is recorded when the outbox drops events because webhooks are off: counts and times only.
 * A system event (the platform's own doing, no user behind it): it goes to the system log, not to
 * the end-user event log.
 */
export interface DroppedOutboxSystemEvent extends SystemEventInput {
  action: 'webhook.outbox.dropped';
  severity: 'warning';
  details: {
    capability: 'webhooks';
    reason: 'capability_disabled';
    dropped: number;
    event_types: Record<string, number>;
    oldest_occurred_at: number;
    newest_occurred_at: number;
    recorded_at: number;
  };
}

function droppedSystemEvent(
  tenantId: string,
  rows: DroppedRow[],
  nowMs: number
): DroppedOutboxSystemEvent {
  const eventTypes: Record<string, number> = {};
  const times = rows.map((row) => Number(row.occurred_at));
  for (const row of rows) eventTypes[row.event_type] = (eventTypes[row.event_type] ?? 0) + 1;
  return {
    tenantId,
    source: 'authrim/account_webhook_outbox',
    action: 'webhook.outbox.dropped',
    targetType: 'account_webhook_outbox',
    targetId: tenantId,
    severity: 'warning',
    details: {
      capability: 'webhooks',
      reason: 'capability_disabled',
      dropped: rows.length,
      event_types: eventTypes,
      oldest_occurred_at: Math.min(...times),
      newest_occurred_at: Math.max(...times),
      recorded_at: nowMs,
    },
  };
}

type Publish = (payload: EventPublishPayload, options: EventPublishOptions) => Promise<boolean>;

/** Bounded, lease-fenced, at-least-once delivery. No PII or current user lookup in the payload. */
export async function processAccountWebhookOutbox(
  env: Env,
  targets: AccountWebhookMaintenanceTarget[],
  log: { warn(message: string, context?: Record<string, unknown>): void },
  options: {
    now?: () => number;
    snapshotAdapters?: (tenantId: string) => Promise<DatabaseAdapter[]>;
    publisher?: (tenantId: string) => Promise<Publish>;
    deletionReady?: (tenantId: string, userId: string) => Promise<boolean>;
    /** Records events dropped while webhooks are off (default: the system log). */
    auditDropped?: (entry: DroppedOutboxSystemEvent) => Promise<void>;
  } = {}
): Promise<{ delivered: number; deferred: number; dropped?: number }> {
  const now = options.now ?? Date.now;
  const publisher =
    options.publisher ??
    (async (tenantId: string) => {
      // Subscriptions belong to the tenant default Core, not the account's data shard.
      const source = await resolveTenantDatabaseSourceFromRegistry(env, {
        tenantId,
        role: 'tenant_core',
        shardGroup: 'default',
        shardIndex: 0,
      });
      const dispatcher = await createEventDispatcherFromEnv(env, {
        adapter: ensureDatabaseAdapter(source.source, 'account-webhook-subscriptions'),
        enableAuditLog: false,
      });
      return async (payload: EventPublishPayload, publishOptions: EventPublishOptions) =>
        (await dispatcher.publish(payload, publishOptions)).success;
    });
  const deletionReady =
    options.deletionReady ??
    (async (tenantId: string, userId: string) => {
      const state = await getSessionRevocationStore(env, tenantId, userId).getAccountStateRpc(
        tenantId,
        userId,
        `account:${userId}`
      );
      return state.lifecycle === 'deleted';
    });
  // The platform can turn webhooks off for tenants. While it is off, events that become due are
  // discarded as they are processed: the rows are removed (after the audit record), at most
  // DROP_BATCH_PER_SHARD per shard per run. Nothing is marked for later: a row still pending at the
  // moment the capability is turned back on (beyond that batch, or kept because the record could
  // not be written) is delivered then, like any pending row. An unreadable switch is not "off": the
  // rows are delivered as before.
  const capability = await getTenantCapabilityState(env, 'webhooks');
  if (capability === 'unknown') {
    log.warn('Tenant capability switch could not be read; treating the capability as enabled', {
      capability: 'webhooks',
    });
  }
  const webhooksOff = capability === 'off';
  let dropped = 0;
  let delivered = 0;
  let deferred = 0;
  if (webhooksOff) {
    const audit = options.auditDropped ?? ((entry) => logSystemEvent(env, entry));
    for (const target of targets) {
      // 1. Find what is due, on every shard of the tenant.
      const due: Array<{
        adapter: DatabaseAdapter;
        outboxKind: AccountWebhookOutboxKind;
        rows: DroppedRow[];
      }> = [];
      for (const { adapter, bindingRef, outboxKind = 'core' } of target.adapters) {
        try {
          const rows =
            outboxKind === 'pii'
              ? (
                  await adapter.query<PiiEventOutboxRawRow>(
                    `SELECT id, tenant_id, partition_key, payload_json, attempt_count, created_at
                       FROM pii_event_outbox
                      WHERE tenant_id = ? AND topic = 'account.webhook' AND delivered_at IS NULL
                        AND status IN ('pending', 'processing', 'retry')
                        AND next_attempt_at <= ? AND (lock_expires_at IS NULL OR lock_expires_at <= ?)
                      ORDER BY created_at, id LIMIT ${DROP_BATCH_PER_SHARD}`,
                    [target.tenantId, now(), now()],
                    { consistencyClass: 'primary_required' }
                  )
                ).map((raw) => {
                  const decoded = parseWebhookPayload(
                    raw.payload_json,
                    raw.partition_key,
                    raw.created_at
                  );
                  return {
                    id: raw.id,
                    event_type: decoded.event_type,
                    occurred_at: decoded.occurred_at,
                  };
                })
              : (
                  await adapter.query<CoreEventOutboxRawRow>(
                    `SELECT id, tenant_id, event_type, subject_id, payload_json, attempt_count, created_at
                       FROM core_event_outbox
                      WHERE tenant_id = ? AND outbox_kind = 'account_webhook'
                        AND completed_at IS NULL
                        AND status IN ('pending', 'processing', 'retry')
                        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
                        AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
                      ORDER BY created_at, id LIMIT ${DROP_BATCH_PER_SHARD}`,
                    [target.tenantId, now(), now()],
                    { consistencyClass: 'primary_required' }
                  )
                ).map((raw) => {
                  const decoded = toAccountWebhookRowFromCore(raw);
                  return {
                    id: raw.id,
                    event_type: decoded.event_type,
                    occurred_at: decoded.occurred_at,
                  };
                });
          if (rows.length > 0) due.push({ adapter, outboxKind, rows });
        } catch {
          log.warn('Account webhook reconciliation deferred', {
            tenantId: target.tenantId,
            bindingRef,
          });
        }
      }
      const rows = due.flatMap((entry) => entry.rows);
      if (rows.length > 0) {
        // 2. The record comes first. If it cannot be written, nothing is removed: the rows stay
        //    and the next run tries again, so no event is ever lost without a record. (If a delete
        //    then fails after the record was written, the next run records those rows again: a
        //    duplicate record, never a missing one. The stores are separate databases, so one
        //    transaction across the audit log and the outbox is not available.)
        try {
          await audit(droppedSystemEvent(target.tenantId, rows, now()));
        } catch {
          log.warn('Account webhook outbox rows kept: the drop could not be recorded', {
            tenantId: target.tenantId,
            pending: rows.length,
          });
          continue;
        }
        // 3. Remove them.
        for (const { adapter, outboxKind, rows: shardRows } of due) {
          try {
            const removed =
              outboxKind === 'pii'
                ? await adapter.execute(
                    `DELETE FROM pii_event_outbox
                      WHERE tenant_id = ? AND topic = 'account.webhook' AND delivered_at IS NULL
                        AND (lock_expires_at IS NULL OR lock_expires_at <= ?)
                        AND id IN (${shardRows.map(() => '?').join(', ')})`,
                    [target.tenantId, now(), ...shardRows.map((row) => row.id)]
                  )
                : await adapter.execute(
                    `DELETE FROM core_event_outbox
                      WHERE tenant_id = ? AND outbox_kind = 'account_webhook'
                        AND completed_at IS NULL
                        AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
                        AND id IN (${shardRows.map(() => '?').join(', ')})`,
                    [target.tenantId, now(), ...shardRows.map((row) => row.id)]
                  );
            dropped += removed.rowsAffected ?? 0;
          } catch {
            log.warn('Account webhook reconciliation deferred', { tenantId: target.tenantId });
          }
        }
      }
      for (const { adapter, outboxKind = 'core' } of target.adapters) {
        try {
          if (outboxKind === 'pii') {
            await adapter.execute(
              `DELETE FROM pii_event_outbox
                WHERE tenant_id = ?
                  AND topic IN ('account.webhook', 'account.webhook.delivery_pin')
                  AND delivered_at < ?`,
              [target.tenantId, now() - 30 * 86400_000]
            );
          } else {
            await adapter.execute(
              `DELETE FROM core_event_outbox
                WHERE tenant_id = ? AND outbox_kind = 'account_webhook'
                  AND completed_at IS NOT NULL AND completed_at < ?`,
              [target.tenantId, now() - 30 * 86400_000]
            );
          }
        } catch {
          log.warn('Account webhook cleanup deferred', { tenantId: target.tenantId });
        }
      }
    }
    if (dropped > 0) {
      log.warn('Account webhook outbox rows dropped: webhooks are turned off for tenants', {
        dropped,
      });
    }
    return { delivered: 0, deferred: 0, dropped };
  }
  for (const target of targets) {
    let publish: Publish | undefined;
    for (const { adapter, bindingRef, outboxKind = 'core' } of target.adapters) {
      try {
        const rows =
          outboxKind === 'pii'
            ? (
                await adapter.query<PiiEventOutboxRawRow>(
                  `SELECT id, tenant_id, partition_key, payload_json, attempt_count, created_at
                     FROM pii_event_outbox
                    WHERE tenant_id = ? AND topic = 'account.webhook' AND delivered_at IS NULL
                      AND status IN ('pending', 'processing', 'retry')
                      AND next_attempt_at <= ? AND (lock_expires_at IS NULL OR lock_expires_at <= ?)
                    ORDER BY created_at, id LIMIT 20`,
                  [target.tenantId, now(), now()],
                  { consistencyClass: 'primary_required' }
                )
              ).map(toAccountWebhookRowFromPii)
            : (
                await adapter.query<CoreEventOutboxRawRow>(
                  `SELECT id, tenant_id, event_type, subject_id, payload_json, attempt_count, created_at
                     FROM core_event_outbox
                    WHERE tenant_id = ? AND outbox_kind = 'account_webhook'
                      AND completed_at IS NULL
                      AND status IN ('pending', 'processing', 'retry')
                      AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
                      AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
                    ORDER BY created_at, id LIMIT 20`,
                  [target.tenantId, now(), now()],
                  { consistencyClass: 'primary_required' }
                )
              ).map(toAccountWebhookRowFromCore);
        for (const row of rows) {
          const lease = crypto.randomUUID();
          const claimed =
            outboxKind === 'pii'
              ? await adapter.execute(
                  `UPDATE pii_event_outbox
                      SET status = 'processing',
                          lock_owner = ?,
                          lock_expires_at = ?,
                          attempt_count = attempt_count + 1,
                          updated_at = ?
                    WHERE tenant_id = ? AND topic = 'account.webhook' AND id = ?
                      AND delivered_at IS NULL
                      AND status IN ('pending', 'processing', 'retry')
                      AND (lock_expires_at IS NULL OR lock_expires_at <= ?)
                      AND next_attempt_at <= ?`,
                  [lease, now() + 15 * 60_000, now(), target.tenantId, row.id, now(), now()]
                )
              : await adapter.execute(
                  `UPDATE core_event_outbox
                      SET status = 'processing',
                          claim_token = ?,
                          lease_owner = ?,
                          lease_expires_at = ?,
                          attempt_count = attempt_count + 1,
                          updated_at = ?
                    WHERE tenant_id = ? AND outbox_kind = 'account_webhook' AND id = ?
                      AND completed_at IS NULL
                      AND status IN ('pending', 'processing', 'retry')
                      AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
                      AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
                  [lease, lease, now() + 15 * 60_000, now(), target.tenantId, row.id, now(), now()]
                );
          if (claimed.rowsAffected !== 1) continue;
          try {
            if (row.tenant_id !== target.tenantId)
              throw new Error('account_webhook_tenant_mismatch');
            if (row.event_type.endsWith('.deleted')) {
              const guest =
                outboxKind === 'core'
                  ? await adapter.queryOne<{ phase: string }>(
                      'SELECT phase FROM guest_accounts WHERE tenant_id = ? AND user_id = ?',
                      [target.tenantId, row.user_id],
                      { consistencyClass: 'primary_required' }
                    )
                  : null;
              if (
                guest?.phase === 'deleting' ||
                !(await deletionReady(target.tenantId, row.user_id))
              ) {
                throw new Error('account_webhook_deletion_not_committed');
              }
            }
            publish ??= await publisher(target.tenantId);
            const success = await publish(
              {
                type: row.event_type,
                tenantId: target.tenantId,
                data: {
                  userId: row.user_id,
                  registration_state: row.registration_state,
                  previous_registration_state: row.previous_registration_state,
                  changed_fields: row.changed_field ? [row.changed_field] : [],
                },
                metadata: { source: 'account-webhook-outbox' },
              },
              {
                accountWebhookData: async (webhook) =>
                  materializeAccountWebhookPayload({
                    tenantId: target.tenantId,
                    eventId: row.id,
                    occurredAt: Number(row.occurred_at),
                    eventType: row.event_type,
                    userId: row.user_id,
                    webhook,
                    now: now(),
                    data: {
                      userId: row.user_id,
                      registration_state: row.registration_state,
                      previous_registration_state: row.previous_registration_state,
                      changed_fields: row.changed_field ? [row.changed_field] : [],
                    },
                    adapters: async () => {
                      if (!options.snapshotAdapters)
                        throw new Error('account_webhook_pii_unavailable');
                      return options.snapshotAdapters(target.tenantId);
                    },
                  }),
                durableEvent: { id: row.id, occurredAt: Number(row.occurred_at) },
                skipInternalHandlers: true,
                skipAuditLog: true,
              }
            );
            if (!success) throw new Error('account_webhook_delivery_failed');
            if (outboxKind === 'pii') {
              await adapter.execute(
                `UPDATE pii_event_outbox
                    SET status = 'delivered',
                        delivered_at = ?,
                        lock_owner = NULL,
                        lock_expires_at = NULL,
                        last_error = NULL,
                        updated_at = ?
                  WHERE tenant_id = ? AND topic = 'account.webhook' AND id = ? AND lock_owner = ?`,
                [now(), now(), target.tenantId, row.id, lease]
              );
            } else {
              await adapter.execute(
                `UPDATE core_event_outbox
                    SET status = 'delivered',
                        completed_at = ?,
                        claim_token = NULL,
                        lease_owner = NULL,
                        lease_expires_at = NULL,
                        last_error_code = NULL,
                        updated_at = ?
                  WHERE tenant_id = ? AND outbox_kind = 'account_webhook' AND id = ? AND claim_token = ?`,
                [now(), now(), target.tenantId, row.id, lease]
              );
            }
            delivered += 1;
          } catch {
            await releaseForRetry(adapter, outboxKind, target.tenantId, row, lease, now());
            deferred += 1;
          }
        }
        if (outboxKind === 'pii') {
          await adapter.execute(
            `DELETE FROM pii_event_outbox
              WHERE tenant_id = ?
                AND topic IN ('account.webhook', 'account.webhook.delivery_pin')
                AND delivered_at < ?`,
            [target.tenantId, now() - 30 * 86400_000]
          );
        } else {
          await adapter.execute(
            `DELETE FROM core_event_outbox
              WHERE tenant_id = ? AND outbox_kind = 'account_webhook'
                AND completed_at IS NOT NULL AND completed_at < ?`,
            [target.tenantId, now() - 30 * 86400_000]
          );
        }
      } catch {
        log.warn('Account webhook reconciliation deferred', {
          tenantId: target.tenantId,
          bindingRef,
        });
      }
    }
  }
  return { delivered, deferred };
}

async function releaseForRetry(
  adapter: DatabaseAdapter,
  outboxKind: AccountWebhookOutboxKind,
  tenantId: string,
  row: AccountWebhookRow,
  lease: string,
  now: number
) {
  const nextAttemptAt = now + Math.min(3600_000, 30_000 * 2 ** Math.min(row.attempts, 7));
  if (outboxKind === 'pii') {
    await adapter.execute(
      `UPDATE pii_event_outbox
          SET status = 'retry',
              next_attempt_at = ?,
              lock_owner = NULL,
              lock_expires_at = NULL,
              updated_at = ?
        WHERE tenant_id = ? AND topic = 'account.webhook' AND id = ? AND lock_owner = ?`,
      [nextAttemptAt, now, tenantId, row.id, lease]
    );
    return;
  }
  await adapter.execute(
    `UPDATE core_event_outbox
        SET status = 'retry',
            next_attempt_at = ?,
            claim_token = NULL,
            lease_owner = NULL,
            lease_expires_at = NULL,
            updated_at = ?
      WHERE tenant_id = ? AND outbox_kind = 'account_webhook' AND id = ? AND claim_token = ?`,
    [nextAttemptAt, now, tenantId, row.id, lease]
  );
}

/** Scan PII outboxes too: their events commit atomically with PII-only custom-profile writes. */
export async function processScheduledAccountWebhookOutbox(
  env: Env,
  targets: GuestMaintenanceTarget[],
  log: { warn(message: string, context?: Record<string, unknown>): void },
  options: Parameters<typeof processAccountWebhookOutbox>[3] & {
    resolvePii?: (tenantId: string) => Promise<GuestMaintenanceTarget['adapters']>;
  } = {}
) {
  const resolvePii =
    options.resolvePii ??
    (async (tenantId: string) => {
      const sources = await resolveTenantAssignedDatabaseSourcesFromRegistry(env, {
        tenantId,
        role: 'tenant_pii',
        maxStores: 32,
        concurrency: 4,
      });
      return sources.map((source) => ({
        bindingRef: source.bindingRef,
        adapter: ensureDatabaseAdapter(source.source, `account-webhook-pii:${source.bindingRef}`),
      }));
    });
  const result = { delivered: 0, deferred: 0 };
  for (const target of targets) {
    const adapters: AccountWebhookMaintenanceStore[] = target.adapters.map((store) => ({
      ...store,
      outboxKind: 'core',
    }));
    let piiAdapters: DatabaseAdapter[] | undefined;
    try {
      const knownPii = new Set<string>();
      const piiStores = await resolvePii(target.tenantId);
      piiAdapters = piiStores.map((store) => store.adapter);
      for (const store of piiStores) {
        if (!knownPii.has(store.bindingRef)) {
          adapters.push({ ...store, outboxKind: 'pii' });
          knownPii.add(store.bindingRef);
        }
        try {
          await pruneExpiredAccountWebhookSnapshots(
            store.adapter,
            target.tenantId,
            (options.now ?? Date.now)(),
            env.AUTHRIM_CONFIG
              ? { kv: env.AUTHRIM_CONFIG, bindingRef: store.bindingRef }
              : undefined
          );
        } catch {
          // Payload materialization independently enforces expiry. A cleanup failure must not
          // suppress this shard's outbox or prevent discovery of the remaining PII outboxes.
          log.warn('Account webhook snapshot cleanup deferred', {
            tenantId: target.tenantId,
            bindingRef: store.bindingRef,
          });
        }
      }
    } catch {
      log.warn('Account webhook PII shard resolution deferred', { tenantId: target.tenantId });
    }
    const page = await processAccountWebhookOutbox(env, [{ ...target, adapters }], log, {
      ...options,
      snapshotAdapters:
        options.snapshotAdapters ??
        (async () => {
          if (!piiAdapters) throw new Error('account_webhook_pii_unavailable');
          return piiAdapters;
        }),
    });
    result.delivered += page.delivered;
    result.deferred += page.deferred;
  }
  return result;
}
