/**
 * User-side events of the end-user credential revocation worker (Phase 1C, C12).
 *
 * Two event types go to the tenant metadata database's `core_event_outbox`
 * (`outbox_kind = 'credential_revocation'`, the worker's queue):
 * - `user.force_revoke`: the account left the active lifecycle (suspended, locked, inactive,
 *   deleting, deleted). The decision is already taken, so the worker revokes the user's
 *   credentials issued at or before that lifecycle version.
 * - `user.reevaluate`: a role or an included attribute changed. The worker re-evaluates the
 *   user's credentials with the same review as the daily re-check (never a blind revoke).
 *
 * The source write lives in the account database and the outbox in the tenant metadata database,
 * so the enqueue cannot share the source's transaction: it runs after the source committed
 * (at-least-once, the caller retries; the dedupe key makes a replay a no-op), with the daily
 * re-check as the backstop. Events carry identifiers only, never claim values.
 *
 * Cost: nothing at all while end-user HAIP issuance is unavailable. A lifecycle change otherwise
 * costs one setting read; only a tenant that configured end-user issuance pays the indexed
 * credential read and, when the user holds one, one insert.
 *
 * Failures: `emitEndUserCredentialLifecycleEvent` throws for a tenant known to have configured
 * end-user issuance (the lifecycle caller retries: a suspension must reach the credentials), and
 * never for another tenant or when the setting cannot be read (logged; the daily re-check). `emitEndUserCredentialReevaluateEvent` never throws
 * (an ordinary profile or role write must not fail because of an optional latency event; the
 * daily re-check covers it).
 */
import { ensureDatabaseAdapter } from '../db/adapter-source';
import type { DatabaseAdapter } from '../db/adapter';
import { resolveTenantMetadataContext } from '../services/runtime-data-context';
import { createLogger } from '../utils/logger';
import type { Env } from '../types/env';
import {
  CredentialIssuanceSettingsInvalidError,
  isEndUserHaipIssuanceAvailable,
} from './credential-issuance-settings';
import { loadCredentialIssuanceSettingRow } from './credential-issuance-settings-store';

export const USER_FORCE_REVOKE_EVENT = 'user.force_revoke';
export const USER_REEVALUATE_EVENT = 'user.reevaluate';
export const END_USER_REEVALUATE_BUCKET_SECONDS = 300;

export type EndUserCredentialUserEventType =
  | typeof USER_FORCE_REVOKE_EVENT
  | typeof USER_REEVALUATE_EVENT;

export interface EndUserCredentialEventDependencies {
  /** The tenant metadata core database. */
  resolveMetadataAdapter(env: Env, tenantId: string): Promise<DatabaseAdapter>;
  /** Whether end-user issuance exists at all; false means no event is ever written. */
  isAvailable(): boolean;
  /**
   * Whether the tenant ever saved an end-user issuance setting (enabled or since disabled). A
   * tenant that never did cannot hold an end-user credential, so its lifecycle changes queue
   * nothing. Defaults to reading the setting row's revision.
   */
  isIssuanceConfigured?(adapter: DatabaseAdapter, tenantId: string): Promise<boolean>;
  /** Epoch seconds. */
  now(): number;
  newId(): string;
}

export const defaultEndUserCredentialEventDependencies: EndUserCredentialEventDependencies = {
  async resolveMetadataAdapter(env, tenantId) {
    const context = await resolveTenantMetadataContext(env, tenantId);
    return ensureDatabaseAdapter(context.coreDb, 'end-user-credential-events');
  },
  isAvailable: isEndUserHaipIssuanceAvailable,
  now: () => Math.floor(Date.now() / 1000),
  newId: () => `uce_${crypto.randomUUID().replace(/-/gu, '')}`,
};

async function defaultIsIssuanceConfigured(
  adapter: DatabaseAdapter,
  tenantId: string
): Promise<boolean> {
  try {
    const row = await loadCredentialIssuanceSettingRow(adapter, tenantId, 'end_user_haip');
    return row.revision !== 0;
  } catch (error) {
    // A saved row that cannot be parsed is still a saved row: the tenant configured issuance, so
    // it takes the strict path (a permanently malformed setting must not switch revocation off).
    if (error instanceof CredentialIssuanceSettingsInvalidError) return true;
    throw error;
  }
}

export type EndUserCredentialEventResult =
  | {
      enqueued: false;
      reason:
        | 'unavailable'
        | 'not_configured'
        | 'setting_unreadable'
        | 'no_credential'
        | 'already_queued';
    }
  | { enqueued: true; rearmed: boolean };

export interface EndUserCredentialForceRevokeInput {
  tenantId: string;
  userId: string;
  /** The non-active lifecycle the account moved to. */
  lifecycle: string;
  /** The lifecycle version (epoch ms) the transition recorded. */
  versionMs: number;
  operationId?: string | null;
}

export interface EndUserCredentialReevaluateInput {
  tenantId: string;
  userId: string;
  cause: 'role' | 'attribute';
}

function hasLiveCredential(
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<boolean> {
  return adapter
    .queryOne<{ one: number }>(
      `SELECT 1 AS one FROM issued_credentials
        WHERE tenant_id = ? AND user_id = ? AND issuance_mode = 'end_user_haip'
          AND status IN ('active', 'suspended', 'pending') LIMIT 1`,
      [tenantId, userId]
    )
    .then((row) => row !== null);
}

async function insertEvent(
  adapter: DatabaseAdapter,
  deps: EndUserCredentialEventDependencies,
  row: {
    tenantId: string;
    userId: string;
    eventType: EndUserCredentialUserEventType;
    dedupeKey: string;
    operationId: string | null;
    payload: Record<string, unknown>;
  }
): Promise<'inserted' | 'conflict'> {
  const now = deps.now();
  const result = await adapter.execute(
    `INSERT INTO core_event_outbox (
        id, tenant_id, outbox_kind, topic, event_type, event_version, subject_type, subject_id,
        operation_id, dedupe_key, sequence_number, status, attempt_count, next_attempt_at,
        payload_json, created_at, updated_at
      ) VALUES (?, ?, 'credential_revocation', 'credential.revocation', ?, 1, 'account', ?,
                ?, ?, 1, 'pending', 0, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`,
    [
      deps.newId(),
      row.tenantId,
      row.eventType,
      row.userId,
      row.operationId,
      row.dedupeKey,
      now,
      JSON.stringify(row.payload),
      now,
      now,
    ]
  );
  return result.rowsAffected === 1 ? 'inserted' : 'conflict';
}

/**
 * Queues `user.force_revoke` for an account that is no longer active. For a tenant that
 * configured end-user issuance, throws when the credentials cannot be looked up or the event
 * cannot be written: the lifecycle caller retries (a replay of the same transition runs this
 * again; the dedupe key makes that safe). Never throws for a tenant that did not, nor when that
 * cannot be determined.
 */
export async function enqueueEndUserCredentialForceRevoke(
  env: Env,
  input: EndUserCredentialForceRevokeInput,
  deps: EndUserCredentialEventDependencies = defaultEndUserCredentialEventDependencies
): Promise<EndUserCredentialEventResult> {
  if (!deps.isAvailable()) return { enqueued: false, reason: 'unavailable' };
  if (input.lifecycle === 'active') return { enqueued: false, reason: 'no_credential' };
  // A tenant that never configured end-user issuance must not have its suspensions and locks
  // fail because of this feature: when it cannot be told whether the tenant uses it (the metadata
  // database or the setting is unreadable), nothing is queued and the caller proceeds; the daily
  // re-check revokes for a tenant that does use it. Only a tenant known to have configured it
  // gets the strict path below, where a failure propagates.
  let adapter: DatabaseAdapter;
  let configured: boolean;
  try {
    adapter = await deps.resolveMetadataAdapter(env, input.tenantId);
    configured = await (deps.isIssuanceConfigured ?? defaultIsIssuanceConfigured)(
      adapter,
      input.tenantId
    );
  } catch (error) {
    createLogger({ tenantId: input.tenantId }).warn(
      'End-user issuance setting could not be read after an account lifecycle change; no revocation was queued and the daily re-check covers it',
      {
        tenantId: input.tenantId,
        userId: input.userId,
        lifecycle: input.lifecycle,
        error: error instanceof Error ? error.message : 'unknown',
      }
    );
    return { enqueued: false, reason: 'setting_unreadable' };
  }
  if (!configured) return { enqueued: false, reason: 'not_configured' };
  if (!(await hasLiveCredential(adapter, input.tenantId, input.userId))) {
    return { enqueued: false, reason: 'no_credential' };
  }
  const outcome = await insertEvent(adapter, deps, {
    tenantId: input.tenantId,
    userId: input.userId,
    eventType: USER_FORCE_REVOKE_EVENT,
    dedupeKey: `user:${input.userId}:life:${input.versionMs}:${input.lifecycle}`,
    operationId: input.operationId ?? null,
    payload: {
      tenant_id: input.tenantId,
      user_id: input.userId,
      cause: 'lifecycle',
      lifecycle: input.lifecycle,
      version_ms: input.versionMs,
      ...(input.operationId ? { operation_id: input.operationId } : {}),
    },
  });
  return outcome === 'inserted'
    ? { enqueued: true, rearmed: false }
    : { enqueued: false, reason: 'already_queued' };
}

/**
 * Queues `user.reevaluate` for a role or attribute change; a burst inside one 5-minute bucket is
 * one event. An event of the bucket that already succeeded is queued again (the change may have
 * landed after the worker looked); one still waiting or being processed is left as it is.
 * Throws like the force revoke; use `emitEndUserCredentialReevaluateEvent` from write paths.
 */
export async function enqueueEndUserCredentialReevaluate(
  env: Env,
  input: EndUserCredentialReevaluateInput,
  deps: EndUserCredentialEventDependencies = defaultEndUserCredentialEventDependencies
): Promise<EndUserCredentialEventResult> {
  if (!deps.isAvailable()) return { enqueued: false, reason: 'unavailable' };
  const adapter = await deps.resolveMetadataAdapter(env, input.tenantId);
  if (!(await hasLiveCredential(adapter, input.tenantId, input.userId))) {
    return { enqueued: false, reason: 'no_credential' };
  }
  const now = deps.now();
  const bucket = Math.floor(now / END_USER_REEVALUATE_BUCKET_SECONDS);
  const dedupeKey = `user:${input.userId}:reeval:${bucket}`;
  const outcome = await insertEvent(adapter, deps, {
    tenantId: input.tenantId,
    userId: input.userId,
    eventType: USER_REEVALUATE_EVENT,
    dedupeKey,
    operationId: null,
    payload: { tenant_id: input.tenantId, user_id: input.userId, cause: input.cause },
  });
  if (outcome === 'inserted') return { enqueued: true, rearmed: false };
  // The bucket's event exists. A change that lands after the worker looked at the user must still
  // be evaluated: an event that has not started (fresh pending) will see it; one that succeeded
  // is queued again; one that is leased or has progress (a cursor, a retry) may already have
  // passed this user's credentials, so one follow-up event (a distinct key, at most one per
  // bucket) is queued after it.
  const first = await rearmOrClassify(adapter, input.tenantId, dedupeKey, now);
  if (first === 'rearmed') return { enqueued: true, rearmed: true };
  if (first === 'fresh') return { enqueued: false, reason: 'already_queued' };
  const followUpKey = `${dedupeKey}:next`;
  const followUp = await insertEvent(adapter, deps, {
    tenantId: input.tenantId,
    userId: input.userId,
    eventType: USER_REEVALUATE_EVENT,
    dedupeKey: followUpKey,
    operationId: null,
    payload: { tenant_id: input.tenantId, user_id: input.userId, cause: input.cause },
  });
  if (followUp === 'inserted') return { enqueued: true, rearmed: false };
  const second = await rearmOrClassify(adapter, input.tenantId, followUpKey, now);
  return second === 'rearmed'
    ? { enqueued: true, rearmed: true }
    : { enqueued: false, reason: 'already_queued' };
}

/**
 * 'rearmed': the event had succeeded and is pending again. 'fresh': it has not started (pending,
 * no progress), so it will see whatever changed. 'started': leased, retrying, with a cursor, or
 * dead-lettered: it may have passed the user already.
 */
async function rearmOrClassify(
  adapter: DatabaseAdapter,
  tenantId: string,
  dedupeKey: string,
  now: number
): Promise<'rearmed' | 'fresh' | 'started'> {
  const rearmed = await adapter.execute(
    `UPDATE core_event_outbox
        SET status = 'pending', attempt_count = 0, next_attempt_at = ?, completed_at = NULL,
            lease_owner = NULL, lease_expires_at = NULL, last_error_code = NULL,
            metadata_json = NULL, updated_at = ?
      WHERE tenant_id = ? AND outbox_kind = 'credential_revocation' AND dedupe_key = ?
        AND status = 'succeeded'`,
    [now, now, tenantId, dedupeKey]
  );
  if (rearmed.rowsAffected === 1) return 'rearmed';
  const row = await adapter.queryOne<{
    status: string;
    attempt_count: number;
    metadata_json: string | null;
  }>(
    `SELECT status, attempt_count, metadata_json FROM core_event_outbox
      WHERE tenant_id = ? AND outbox_kind = 'credential_revocation' AND dedupe_key = ? LIMIT 1`,
    [tenantId, dedupeKey]
  );
  if (row && row.status === 'pending' && row.attempt_count === 0 && row.metadata_json === null) {
    return 'fresh';
  }
  return 'started';
}

/** The lifecycle hook body: throws on failure so the caller retries the transition. */
export async function emitEndUserCredentialLifecycleEvent(
  env: Env,
  input: EndUserCredentialForceRevokeInput,
  deps?: EndUserCredentialEventDependencies
): Promise<EndUserCredentialEventResult> {
  return enqueueEndUserCredentialForceRevoke(env, input, deps);
}

/** The role and attribute hook body: a failure is logged and never reaches the write path. */
export async function emitEndUserCredentialReevaluateEvent(
  env: Env,
  input: EndUserCredentialReevaluateInput,
  deps?: EndUserCredentialEventDependencies
): Promise<void> {
  try {
    await enqueueEndUserCredentialReevaluate(env, input, deps);
  } catch (error) {
    createLogger({ tenantId: input.tenantId }).warn(
      'End-user credential re-evaluation event was not queued; the daily re-check covers it',
      {
        tenantId: input.tenantId,
        cause: input.cause,
        error: error instanceof Error ? error.message : 'unknown',
      }
    );
  }
}

/**
 * The claim-source hook of the canonical user writer for a runtime that has `env` (admin API,
 * SCIM, CSV import, account page). Writers that are not given it rely on the daily re-check.
 */
export function createEndUserClaimSourceHook(
  env: Env
): (input: { tenantId: string; userId: string }) => Promise<void> {
  return ({ tenantId, userId }) =>
    emitEndUserCredentialReevaluateEvent(env, { tenantId, userId, cause: 'attribute' });
}
