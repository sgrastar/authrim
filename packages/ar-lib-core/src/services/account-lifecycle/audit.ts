/**
 * The audit of every end-user account lifecycle change (`user.*`), co-committed on both runtimes
 * whatever ADMIN_DIRECTORY_AUDIT_CO_COMMIT says (that switch governs tenant and client writes):
 *
 * 1. Admin database: the intent record `<action>.requested` commits with its receipt. When it
 *    cannot, the Core change is not attempted (fail closed).
 * 2. Core database (the account's own): the change commits in its compare-and-set batch with a
 *    marker row (`idempotency_records`, scope `custom`) selected from the account row exactly when
 *    the transition applied, or neither commits.
 * 3. Admin database: the outcome record (`<action>`, success or failure) commits under an ID
 *    derived from the intent's: never more than one outcome per intent.
 * 4. Reconciliation: an intent without an outcome is settled from the account's Core. The settler
 *    inserts a `rejected` fence under the marker's ID (ON CONFLICT DO NOTHING) and reads that ID:
 *    the marker means the change committed; the fence means it did not and never will (a late
 *    batch now fails on the marker's primary key). The outcome keeps the intent's action
 *    (reconciledOutcomeAction), `user.lifecycle_changed` only when nothing names it. For a
 *    two-phase action (`user.updated`: Core, then PII) the marker proves the Core phase only, so
 *    its settled outcome is a failure with the PII phase unknown (settledOutcomeFromCore); such
 *    an action records its own outcome with `finishWithResult`.
 *
 * Intent IDs name the account (`account-lifecycle-intent:<userId>:<uuid>`), so the intents of one
 * account are found by prefix and settled against that account's Core: before every audited
 * transition of the account, and by the scheduled sweep (which routes each intent's account).
 *
 * The records are written by AdminAuditLogRepository.commitAuditLogWithReceipt: one batch on
 * PostgreSQL; the log store then the receipt on D1 (D1 checks row counts only after commit).
 * No table is added, no trigger, no SERIALIZABLE and no SELECT ... FOR UPDATE.
 */
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { ensureDatabaseAdapter } from '../../db';
import { AdminAuditLogRepository } from '../../repositories/admin/admin-audit-log';
import type { AdminAuditLogCreateInput } from '../../types/admin-user';
import type { CoreLifecycleCommitGate } from './core-store';
import { LOG_ICEBERG_WRITER_TRANSACTION_TIMEOUT_MS } from '../log-iceberg-lease';
import {
  ACCOUNT_LIFECYCLE_INTENT_PREFIX,
  type AccountDeletionFinalizeAuditAction,
} from './audit-visibility';

export { ACCOUNT_LIFECYCLE_INTENT_PREFIX };

export const ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE = 'account_lifecycle_audit_unavailable';
export const ACCOUNT_LIFECYCLE_MARKER_INVALID = 'account_lifecycle_marker_invalid';

/** The audited lifecycle actions. */
export type AccountLifecycleAuditAction =
  | 'user.suspended'
  | 'user.locked'
  | 'user.activated'
  | 'user.lifecycle_changed'
  /**
   * An account deletion's acceptance (the runner's attempts). Its finalize was recorded under this
   * action too before `user.deleted.finalized`; such records settle as any other.
   */
  | 'user.deleted'
  /** An account anonymization's acceptance (the same runner, kind `anonymize`). */
  | 'user.anonymized'
  /** A deletion's finalize (`user.deleted.finalized`, `user.anonymized.finalized`). */
  | AccountDeletionFinalizeAuditAction
  /**
   * An administrator's update of an existing user's profile (CanonicalRuntimeUserWriter
   * `updateExistingUser`): two phases under one operation, Core first (the marker), then PII.
   */
  | 'user.updated'
  /**
   * An administrator's issue or revocation of an end user's passkey enrolment link: one Core
   * batch writes the link row and the marker together (selected from the link row as that batch
   * leaves it), so the marker proves the whole change.
   */
  | 'user.passkey_enrolment.issued'
  | 'user.passkey_enrolment.revoked';

export const ACCOUNT_LIFECYCLE_OUTCOME_PREFIX = 'account-lifecycle-outcome:';
const MARKER_PREFIX = '__authrim_internal_account_lifecycle_write_v1__:';
export const ACCOUNT_LIFECYCLE_MARKER_METHOD = 'INTERNAL_ACCOUNT_LIFECYCLE_WRITE';
const MARKER_PATH = 'internal/account-lifecycle-write';
const UNSETTLED_EXPIRES_AT = Number.MAX_SAFE_INTEGER;
const SETTLED_TTL_SECONDS = 86_400;
const FENCE_TTL_SECONDS = 86_400;
const RECONCILE_ACTOR = 'system:account-lifecycle-reconcile';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SAFE_USER_ID = /^[a-zA-Z0-9_-][a-zA-Z0-9._:-]{0,255}$/u;
/**
 * An intent is settled by the sweep only once any Core transaction its request started has
 * ended; the fence keeps the result correct either way.
 */
export const ACCOUNT_LIFECYCLE_INTENT_SETTLE_AFTER_MS = 5 * 60_000;
/**
 * How old an intent must be before a transition's own begin settles it: past any Core transaction
 * its request can still run (every connection bounds one by this timeout; the margin covers a
 * request between its intent and its batch), as the admin-directory protocol bounds in-flight
 * writes. A younger intent is left alone: its marker is gated on its own CAS, so it resolves
 * itself (marker with the commit, or nothing and the sweep fences it later). Nothing orders a new
 * transition after an older one's audit: Core's CAS orders the changes.
 */
export const ACCOUNT_LIFECYCLE_INTENT_IN_FLIGHT_MS =
  LOG_ICEBERG_WRITER_TRANSACTION_TIMEOUT_MS + 60_000;

/** A transition's batch lost to a reconciler's fence on its own marker (not a CAS miss). */
export const ACCOUNT_LIFECYCLE_INTENT_FENCED = 'account_lifecycle_intent_fenced';

/**
 * Where the records go: the Admin database (production: AdminAuditLogRepository). Tests supply
 * their own.
 */
/**
 * How a committed record came to be stored under its ID: `written` (this row's content) or
 * `existing` (a record already there under that ID was kept, its content not known to be this
 * row's). A store that answers nothing makes no claim either way.
 */
export interface AccountLifecycleAuditCommitResult {
  stored: 'written' | 'existing';
}

export interface AccountLifecycleAuditStore {
  /** Commits one record with its receipt, or throws. */
  commit(row: AdminAuditLogCreateInput): Promise<void | AccountLifecycleAuditCommitResult>;
  /** Whether a record (its receipt) exists under this ID. */
  exists(id: string): Promise<boolean>;
  /**
   * The intents (ID range `[from, to)`, and past `after` when given) created before `before`,
   * without an outcome, in ID order. `action` is the intent's own (`<action>.requested`) where the
   * store can read it; a store or row without it leaves it out.
   */
  pendingIntents(input: {
    from: string;
    after?: string;
    to: string;
    before: number;
    limit: number;
  }): Promise<AccountLifecyclePendingIntent[]>;
}

/** An intent without an outcome, as a store lists it. */
export interface AccountLifecyclePendingIntent {
  id: string;
  tenant_id: string;
  /** The intent's action (`<action>.requested`); absent when the store cannot read it. */
  action?: string | null;
}

/**
 * Who changes the lifecycle, as every record names it (an administrator, a SCIM client, a job,
 * a sign-in flow, a support operation): the record's actor fields, without ID, action, result or
 * metadata.
 */
export type AccountLifecycleAuditActor = Omit<
  AdminAuditLogCreateInput,
  'id' | 'action' | 'result' | 'metadata' | 'created_at' | 'tenant_id' | 'resource_id'
>;

export interface AccountLifecycleAudit {
  store: AccountLifecycleAuditStore;
  action: AccountLifecycleAuditAction;
  actor: AccountLifecycleAuditActor;
  /** What the intent and outcome say was asked for (no secrets, no free text). */
  metadata?: Record<string, unknown>;
}

type AuditEnv = ConstructorParameters<typeof AdminAuditLogRepository>[1] & {
  DB_ADMIN?: unknown;
};

/** An actor that is not a person: a sign-in flow, a job, a directory sync (`system:<source>`). */
export function systemLifecycleAuditActor(source: string): AccountLifecycleAuditActor {
  const actor = {
    admin_actor_type: 'system',
    admin_actor_id: `system:${source}`,
    admin_auth_method: 'deferred',
  };
  return {
    admin_user_id: 'system',
    ip_address: 'internal',
    user_agent: 'internal',
    inline_metadata: actor,
  };
}

/** The audit of one lifecycle change, from a worker's bindings. Throws without DB_ADMIN. */
export function accountLifecycleAuditFromEnv(
  env: AuditEnv,
  action: AccountLifecycleAuditAction,
  actor: AccountLifecycleAuditActor,
  metadata?: Record<string, unknown>
): AccountLifecycleAudit {
  return {
    store: accountLifecycleAuditStore(env),
    action,
    actor,
    ...(metadata ? { metadata } : {}),
  };
}

/**
 * The production store: the Admin database (DB_ADMIN). Without it every use throws, so a lifecycle
 * change is refused (fail closed); a call that changes nothing never touches the store.
 */
export function accountLifecycleAuditStore(env: AuditEnv): AccountLifecycleAuditStore {
  let resolved: { admin: DatabaseAdapter; repository: AdminAuditLogRepository } | null = null;
  const open = () => {
    if (!env.DB_ADMIN) throw new Error(ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE);
    if (!resolved) {
      const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'account-lifecycle-audit');
      resolved = { admin, repository: new AdminAuditLogRepository(admin, env) };
    }
    return resolved;
  };
  return {
    async commit(row) {
      const { stored } = await open().repository.commitAuditLogWithReceiptReporting(row);
      return { stored };
    },
    async exists(id) {
      const row = await open().admin.queryOne<{ id: string }>(
        "SELECT id FROM admin_audit_log WHERE id = ? AND event_kind = 'receipt'",
        [id],
        { consistencyClass: 'primary_required' }
      );
      return row?.id === id;
    },
    // Only the receipts are in this table (action `audit.receipt`); the record itself, with the
    // intent's action, is in the log store: its action is read from there (readIntentAction).
    async pendingIntents(input) {
      const { admin } = open();
      const rows = await admin.query<{
        id: string;
        tenant_id: string;
        receipt_hmac: string | null;
        created_at: number | string;
      }>(
        `SELECT i.id AS id, i.tenant_id AS tenant_id, i.receipt_hmac AS receipt_hmac,
                i.created_at AS created_at
           FROM admin_audit_log i
          WHERE i.event_kind = 'receipt' AND i.id >= ? AND i.id < ? AND i.created_at < ?
            AND i.id > ?
            AND NOT EXISTS (
              SELECT 1 FROM admin_audit_log o
               WHERE o.id = '${ACCOUNT_LIFECYCLE_OUTCOME_PREFIX}' || SUBSTR(i.id, ${ACCOUNT_LIFECYCLE_INTENT_PREFIX.length + 1})
            )
          ORDER BY i.id LIMIT ?`,
        [input.from, input.to, input.before, input.after ?? '', input.limit],
        { consistencyClass: 'primary_required' }
      );
      const intents: AccountLifecyclePendingIntent[] = [];
      for (const row of rows)
        intents.push({
          id: row.id,
          tenant_id: row.tenant_id,
          action: await readIntentAction(admin, row),
        });
      return intents;
    },
  };
}

/**
 * The action an intent record names (`<action>.requested`), read from its log store record in the
 * Admin database: the one the receipt names (same ID, tenant, time and payload HMAC), from the
 * record's plaintext header (the overview the HMAC'd record carries). Null when it cannot be read
 * here (a log store in another service, a record already moved out, an unreadable header): the
 * settled outcome then takes the Core marker's action, else the fallback.
 */
async function readIntentAction(
  admin: DatabaseAdapter,
  receipt: {
    id: string;
    tenant_id: string;
    receipt_hmac: string | null;
    created_at: number | string;
  }
): Promise<string | null> {
  if (!receipt.receipt_hmac) return null;
  try {
    const rows = await admin.query<{ header_json: string | null; payload_hmac: string | null }>(
      `SELECT header_json, payload_hmac FROM log_iceberg_records
        WHERE record_kind = 'record' AND tenant_id = ? AND source_dataset = 'admin.admin_audit_log'
          AND event_at = ? AND event_id = ?
        LIMIT 2`,
      [receipt.tenant_id, Number(receipt.created_at), receipt.id],
      { consistencyClass: 'primary_required' }
    );
    const matching = rows.filter((row) => row.payload_hmac === receipt.receipt_hmac);
    if (matching.length !== 1 || typeof matching[0].header_json !== 'string') return null;
    const header = JSON.parse(matching[0].header_json) as Record<string, unknown> | null;
    if (
      !header ||
      header.event_id !== receipt.id ||
      header.payload_hmac !== receipt.receipt_hmac ||
      typeof header.action !== 'string'
    )
      return null;
    return header.action;
  } catch {
    return null;
  }
}

function requireUserId(userId: string): void {
  if (!SAFE_USER_ID.test(userId)) throw new Error(ACCOUNT_LIFECYCLE_MARKER_INVALID);
}

export function accountLifecycleIntentId(userId: string, uuid: string): string {
  requireUserId(userId);
  if (!UUID.test(uuid)) throw new Error(ACCOUNT_LIFECYCLE_MARKER_INVALID);
  return `${ACCOUNT_LIFECYCLE_INTENT_PREFIX}${userId}:${uuid}`;
}

export function accountLifecycleOutcomeId(intentId: string): string {
  const parsed = parseAccountLifecycleIntentId(intentId);
  if (!parsed) throw new Error(ACCOUNT_LIFECYCLE_MARKER_INVALID);
  return `${ACCOUNT_LIFECYCLE_OUTCOME_PREFIX}${parsed.userId}:${parsed.uuid}`;
}

/** `<prefix><userId>:<uuid>`; the UUID is the last 36 characters, the user ID exactly the rest. */
export function parseAccountLifecycleIntentId(id: string): { userId: string; uuid: string } | null {
  if (!id.startsWith(ACCOUNT_LIFECYCLE_INTENT_PREFIX)) return null;
  const rest = id.slice(ACCOUNT_LIFECYCLE_INTENT_PREFIX.length);
  const uuid = rest.slice(-36);
  const userId = rest.slice(0, -37);
  if (rest.at(-37) !== ':' || !UUID.test(uuid) || !SAFE_USER_ID.test(userId)) return null;
  return { userId, uuid };
}

function markerId(uuid: string): string {
  if (!UUID.test(uuid)) throw new Error(ACCOUNT_LIFECYCLE_MARKER_INVALID);
  return `${MARKER_PREFIX}${uuid}`;
}

const MARKER_COLUMNS = `(id, tenant_id, scope, actor_id, method, path, resource_id, idempotency_key,
  body_hash, status, response_status, response_body, user_id, created_at, updated_at, expires_at)`;

interface MarkerBody {
  version: 1;
  intentId: string;
  tenantId: string;
  userId: string;
  action: AccountLifecycleAuditAction;
  operationId: string;
}

async function digest(body: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The marker statement for the CAS batch, selected from the account row through the gate. */
function markerStatement(input: {
  uuid: string;
  tenantId: string;
  userId: string;
  actorId: string;
  body: string;
  bodyHash: string;
  nowSeconds: number;
  gate: CoreLifecycleCommitGate;
}): PreparedStatement {
  return {
    sql: `INSERT INTO idempotency_records ${MARKER_COLUMNS}
      SELECT CAST(? AS TEXT), CAST(? AS TEXT), 'custom', CAST(? AS TEXT), CAST(? AS TEXT),
        CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), 'completed', 200,
        CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT)
      FROM ${input.gate.table} WHERE ${input.gate.where}`,
    params: [
      markerId(input.uuid),
      input.tenantId,
      input.actorId,
      ACCOUNT_LIFECYCLE_MARKER_METHOD,
      MARKER_PATH,
      input.userId,
      `account-lifecycle-write:${input.uuid}`,
      input.bodyHash,
      input.body,
      input.userId,
      input.nowSeconds,
      input.nowSeconds,
      UNSETTLED_EXPIRES_AT,
      ...input.gate.params,
    ],
  };
}

/**
 * Settles one intent in the account's Core: the fence first (a no-op when the marker or an
 * earlier fence holds the ID), then the row under that ID decides whether the change committed.
 */
export async function settleAccountLifecycleIntent(
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string; uuid: string; now?: number }
): Promise<{
  applied: boolean;
  /** The action the applied change's marker names (an audited action), when it is one. */
  action?: AccountLifecycleAuditAction;
}> {
  const id = markerId(input.uuid);
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  const body = '{}';
  await core.execute(
    `INSERT INTO idempotency_records ${MARKER_COLUMNS}
      VALUES (?, ?, 'custom', ?, ?, ?, ?, ?, ?, 'rejected', 409, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`,
    [
      id,
      input.tenantId,
      RECONCILE_ACTOR,
      ACCOUNT_LIFECYCLE_MARKER_METHOD,
      MARKER_PATH,
      input.userId,
      `account-lifecycle-write:${input.uuid}`,
      await digest(body),
      body,
      input.userId,
      nowSeconds,
      nowSeconds,
      nowSeconds + FENCE_TTL_SECONDS,
    ]
  );
  const row = await core.queryOne<{
    tenant_id: string;
    method: string;
    status: string;
    idempotency_key: string;
    body_hash: string;
    response_body: string | null;
  }>(
    `SELECT tenant_id, method, status, idempotency_key, body_hash, response_body
       FROM idempotency_records WHERE id = ? AND scope = 'custom'`,
    [id],
    { consistencyClass: 'primary_required' }
  );
  if (
    !row ||
    row.tenant_id !== input.tenantId ||
    row.method !== ACCOUNT_LIFECYCLE_MARKER_METHOD ||
    row.idempotency_key !== `account-lifecycle-write:${input.uuid}`
  )
    throw new Error(ACCOUNT_LIFECYCLE_MARKER_INVALID);
  if (row.status === 'rejected') return { applied: false };
  if (row.status !== 'completed' || typeof row.response_body !== 'string')
    throw new Error(ACCOUNT_LIFECYCLE_MARKER_INVALID);
  if (row.body_hash !== (await digest(row.response_body)))
    throw new Error(ACCOUNT_LIFECYCLE_MARKER_INVALID);
  const marker = JSON.parse(row.response_body) as MarkerBody;
  if (
    marker.version !== 1 ||
    marker.tenantId !== input.tenantId ||
    marker.userId !== input.userId ||
    parseAccountLifecycleIntentId(marker.intentId)?.uuid !== input.uuid
  )
    throw new Error(ACCOUNT_LIFECYCLE_MARKER_INVALID);
  // An action this code does not know (a later release's) is not refused: it is left out.
  return isAccountLifecycleAuditAction(marker.action)
    ? { applied: true, action: marker.action }
    : { applied: true };
}

/** Every audited action, once (the compiler checks the list against the type). */
const AUDIT_ACTIONS: Readonly<Record<AccountLifecycleAuditAction, true>> = {
  'user.suspended': true,
  'user.locked': true,
  'user.activated': true,
  'user.lifecycle_changed': true,
  'user.deleted': true,
  'user.anonymized': true,
  'user.deleted.finalized': true,
  'user.anonymized.finalized': true,
  'user.updated': true,
  'user.passkey_enrolment.issued': true,
  'user.passkey_enrolment.revoked': true,
};

/**
 * What an action's Core marker proves: the whole change (`whole_change`), or only its first,
 * Core phase of a two-phase operation (`core_phase`: the PII phase that follows is not proven by
 * it). The compiler checks every action is classified.
 */
const MARKER_PROVES: Readonly<Record<AccountLifecycleAuditAction, 'whole_change' | 'core_phase'>> =
  {
    'user.suspended': 'whole_change',
    'user.locked': 'whole_change',
    'user.activated': 'whole_change',
    'user.lifecycle_changed': 'whole_change',
    'user.deleted': 'whole_change',
    'user.anonymized': 'whole_change',
    'user.deleted.finalized': 'whole_change',
    'user.anonymized.finalized': 'whole_change',
    'user.updated': 'core_phase',
    // Unlike `user.updated` there is no PII phase: the link row is the whole change, and its
    // marker commits in the same batch, so a settled marker is a success.
    'user.passkey_enrolment.issued': 'whole_change',
    'user.passkey_enrolment.revoked': 'whole_change',
  };

/**
 * The outcome a settlement from Core records for an action: the marker of a whole change proves a
 * success; the marker of a Core phase proves only that phase, so the outcome is a failure whose
 * PII phase is unknown (`outcome_unrecorded`). Without the marker nothing was applied.
 */
export function settledOutcomeFromCore(
  action: AccountLifecycleAuditAction,
  applied: boolean
): { result: 'success' | 'failure'; metadata: Record<string, unknown> } {
  const corePhase = MARKER_PROVES[action] === 'core_phase';
  if (!applied)
    return {
      result: 'failure',
      metadata: {
        reason: 'not_applied',
        ...(corePhase
          ? {
              phases: {
                core: 'not_applied',
                pii: 'not_attempted',
                references: 'not_attempted',
                copies: 'not_attempted',
              },
            }
          : {}),
      },
    };
  return corePhase
    ? {
        result: 'failure',
        metadata: {
          error_code: 'outcome_unrecorded',
          phases: { core: 'applied', pii: 'unknown', references: 'unconfirmed', copies: 'unknown' },
        },
      }
    : { result: 'success', metadata: {} };
}

function isAccountLifecycleAuditAction(value: unknown): value is AccountLifecycleAuditAction {
  return typeof value === 'string' && Object.hasOwn(AUDIT_ACTIONS, value);
}

/** The outcome action when neither the intent nor its marker names one this code knows. */
const RECONCILED_FALLBACK_ACTION: AccountLifecycleAuditAction = 'user.lifecycle_changed';

/**
 * The action a reconciled outcome is recorded under: the intent's own (`<action>` of
 * `<action>.requested`, as the store lists it), else the one the applied change's Core marker
 * names (the same action, co-committed with the change), else `user.lifecycle_changed`. Two
 * sources that disagree name neither.
 */
export function reconciledOutcomeAction(input: {
  intentAction?: string | null;
  markerAction?: AccountLifecycleAuditAction;
}): AccountLifecycleAuditAction {
  const suffix = '.requested';
  const fromIntent =
    typeof input.intentAction === 'string' && input.intentAction.endsWith(suffix)
      ? input.intentAction.slice(0, -suffix.length)
      : null;
  const intent = isAccountLifecycleAuditAction(fromIntent) ? fromIntent : null;
  const marker = input.markerAction ?? null;
  if (intent && marker) return intent === marker ? intent : RECONCILED_FALLBACK_ACTION;
  return intent ?? marker ?? RECONCILED_FALLBACK_ACTION;
}

async function acknowledgeMarker(core: DatabaseAdapter, uuid: string, now: number): Promise<void> {
  const nowSeconds = Math.floor(now / 1000);
  await core.execute(
    `UPDATE idempotency_records SET expires_at = ?, updated_at = ?
      WHERE id = ? AND scope = 'custom' AND method = ? AND status = 'completed' AND expires_at = ?`,
    [
      nowSeconds + SETTLED_TTL_SECONDS,
      nowSeconds,
      markerId(uuid),
      ACCOUNT_LIFECYCLE_MARKER_METHOD,
      UNSETTLED_EXPIRES_AT,
    ]
  );
}

/** The ID range of one account's intents (exact user ID checked on parse). */
function accountIntentRange(userId: string): { from: string; to: string } {
  requireUserId(userId);
  const from = `${ACCOUNT_LIFECYCLE_INTENT_PREFIX}${userId}:`;
  // ':' is followed by ';' in code point order.
  return { from, to: `${from.slice(0, -1)};` };
}

async function settleIntentRecord(input: {
  store: AccountLifecycleAuditStore;
  core: DatabaseAdapter;
  intent: AccountLifecyclePendingIntent;
  now: number;
}): Promise<boolean> {
  const parsed = parseAccountLifecycleIntentId(input.intent.id);
  if (!parsed) return false;
  const result = await settleAccountLifecycleIntent(input.core, {
    tenantId: input.intent.tenant_id,
    userId: parsed.userId,
    uuid: parsed.uuid,
    now: input.now,
  });
  const outcomeId = accountLifecycleOutcomeId(input.intent.id);
  const actor = {
    admin_actor_type: 'system',
    admin_actor_id: RECONCILE_ACTOR,
    admin_auth_method: 'deferred',
  };
  // The intent's action, so its outcome is the one record the change has under it (a
  // deletion's finalize stays out of the default view as its own outcome would).
  const action = reconciledOutcomeAction({
    intentAction: input.intent.action,
    markerAction: result.action,
  });
  const outcome = settledOutcomeFromCore(action, result.applied);
  try {
    await input.store.commit({
      id: outcomeId,
      tenant_id: input.intent.tenant_id,
      admin_user_id: 'system',
      action,
      resource_type: 'user',
      resource_id: parsed.userId,
      result: outcome.result,
      severity: outcome.result === 'success' ? 'info' : 'warn',
      ip_address: 'internal',
      user_agent: 'internal',
      metadata: {
        intent_id: input.intent.id,
        reconciled: true,
        ...outcome.metadata,
        ...actor,
      },
      inline_metadata: actor,
      created_at: input.now,
    });
  } catch (error) {
    if (await input.store.exists(outcomeId)) return false;
    throw error;
  }
  if (result.applied) await acknowledgeMarker(input.core, parsed.uuid, input.now).catch(() => {});
  return true;
}

/**
 * Whether the account may have an intent without an outcome (any age), as the store reads it now:
 * every intent of the account settled means each of its changes has its outcome record. A full
 * page is answered as true without telling the accounts apart (a reader that must be sure of
 * "settled" treats doubt as unsettled). Throws when the store cannot answer.
 */
export async function hasUnsettledAccountLifecycleIntents(input: {
  store: AccountLifecycleAuditStore;
  tenantId: string;
  userId: string;
}): Promise<boolean> {
  const limit = 20;
  const pending = await input.store.pendingIntents({
    ...accountIntentRange(input.userId),
    before: Number.MAX_SAFE_INTEGER,
    limit,
  });
  if (pending.length >= limit) return true;
  return pending.some(
    (intent) =>
      intent.tenant_id === input.tenantId &&
      parseAccountLifecycleIntentId(intent.id)?.userId === input.userId
  );
}

/**
 * Settles the intents of one account left without an outcome, against that account's Core (any
 * age: settling fences a change still in flight, which then cannot commit). A failure throws,
 * so the transition that asked is refused before its own intent.
 */
export async function reconcileAccountLifecycleIntents(input: {
  store: AccountLifecycleAuditStore;
  core: DatabaseAdapter;
  tenantId: string;
  userId: string;
  now?: number;
  /** Settle only intents older than this (the sweep); a transition settles all. */
  olderThanMs?: number;
}): Promise<{ settled: number }> {
  const now = input.now ?? Date.now();
  const range = accountIntentRange(input.userId);
  const pending = await input.store.pendingIntents({
    ...range,
    before: input.olderThanMs === undefined ? now + 1 : now - input.olderThanMs,
    limit: 20,
  });
  let settled = 0;
  for (const intent of pending) {
    // Another account whose ID extends this one (`a` and `a:b`) is not this account's.
    if (parseAccountLifecycleIntentId(intent.id)?.userId !== input.userId) continue;
    if (intent.tenant_id !== input.tenantId) continue;
    if (await settleIntentRecord({ store: input.store, core: input.core, intent, now }))
      settled += 1;
  }
  return { settled };
}

/**
 * The scheduled sweep: one page of intents older than the settle bound without an outcome, past
 * the position `after` the caller saved from the last run, each settled against its own account's
 * Core (`resolveCore`; null: the account is gone from routing and its intent stays for an
 * operator). One intent that cannot be settled (unrouted, or failing) is passed over, never
 * holding up the rest. `next` is the position to save: null when the page reached the end (the
 * next run starts over from the beginning).
 */
export async function sweepAccountLifecycleIntents(input: {
  store: AccountLifecycleAuditStore;
  resolveCore: (tenantId: string, userId: string) => Promise<DatabaseAdapter | null>;
  after?: string | null;
  now?: number;
  limit?: number;
}): Promise<{ settled: number; failed: number; next: string | null }> {
  const now = input.now ?? Date.now();
  const limit = input.limit ?? 20;
  const pending = await input.store.pendingIntents({
    from: ACCOUNT_LIFECYCLE_INTENT_PREFIX,
    ...(input.after ? { after: input.after } : {}),
    to: `${ACCOUNT_LIFECYCLE_INTENT_PREFIX.slice(0, -1)};`,
    before: now - ACCOUNT_LIFECYCLE_INTENT_SETTLE_AFTER_MS,
    limit,
  });
  let settled = 0;
  let failed = 0;
  for (const intent of pending) {
    const parsed = parseAccountLifecycleIntentId(intent.id);
    if (!parsed) continue;
    try {
      const core = await input.resolveCore(intent.tenant_id, parsed.userId);
      if (!core) continue;
      if (await settleIntentRecord({ store: input.store, core, intent, now })) settled += 1;
    } catch {
      failed += 1;
    }
  }
  const next = pending.length < limit ? null : (pending.at(-1)?.id ?? null);
  return { settled, failed, next };
}

/** One audited transition's records, as the service drives them. */
export interface AccountLifecycleAuditRun {
  intentId: string;
  coCommit(gate: CoreLifecycleCommitGate): PreparedStatement;
  /** The change's outcome: committed (the marker), or not (fenced now). */
  finish(input: {
    taken: boolean;
    /** Core already held the requested state; its own marker landed: a success. */
    converged?: boolean;
    /**
     * A retry of an operation Core already applied (its follower verified), whose own marker
     * landed: recorded as a successful replay of that operation.
     */
    replayed?: boolean;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
  /** Whether a reconciler fenced this intent (its marker ID holds a rejection). */
  isFenced(): Promise<boolean>;
  /**
   * Whether the change's Core batch committed, made final: fences the marker's ID (a batch still
   * in flight can then never commit) and reads it. Throws when Core cannot be read.
   */
  resolveCore(): Promise<boolean>;
  /**
   * Records the outcome the caller proved (a two-phase operation: the marker proves its Core
   * phase only, so a failure can be recorded although it exists). Never throws: false when the
   * outcome could not be recorded (the intent is then settled by reconciliation).
   */
  finishWithResult(input: {
    result: 'success' | 'failure';
    metadata?: Record<string, unknown>;
  }): Promise<boolean>;
  /** The change threw: settle it from Core (fence), record the outcome, never throw. */
  abandon(): Promise<void>;
}

/**
 * Starts one audited transition: settles the account's earlier intents, then commits this
 * intent (or throws: nothing is changed).
 */
export async function beginAccountLifecycleAudit(input: {
  audit: AccountLifecycleAudit;
  core: DatabaseAdapter;
  tenantId: string;
  userId: string;
  operationId: string;
  now?: () => number;
}): Promise<AccountLifecycleAuditRun> {
  const now = input.now ?? Date.now;
  const { audit, core, tenantId, userId } = input;
  await reconcileAccountLifecycleIntents({
    store: audit.store,
    core,
    tenantId,
    userId,
    now: now(),
    olderThanMs: ACCOUNT_LIFECYCLE_INTENT_IN_FLIGHT_MS,
  });
  const uuid = crypto.randomUUID();
  const intentId = accountLifecycleIntentId(userId, uuid);
  const base = {
    ...audit.actor,
    tenant_id: tenantId,
    resource_type: 'user',
    resource_id: userId,
  };
  try {
    await audit.store.commit({
      ...base,
      id: intentId,
      action: `${audit.action}.requested`,
      result: 'success',
      metadata: {
        ...(audit.metadata ?? {}),
        intent_id: intentId,
        lifecycle_operation_id: input.operationId,
      },
    });
  } catch {
    throw new Error(ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE);
  }
  const body = JSON.stringify({
    version: 1,
    intentId,
    tenantId,
    userId,
    action: audit.action,
    operationId: input.operationId,
  } satisfies MarkerBody);
  const bodyHash = await digest(body);
  const actorId = audit.actor.admin_user_id ?? 'system';
  const outcome = async (applied: boolean, metadata: Record<string, unknown>) => {
    await audit.store.commit({
      ...base,
      id: accountLifecycleOutcomeId(intentId),
      action: audit.action,
      result: applied ? 'success' : 'failure',
      metadata: {
        ...(audit.metadata ?? {}),
        ...metadata,
        ...(applied ? {} : { reason: 'not_applied' }),
        intent_id: intentId,
        lifecycle_operation_id: input.operationId,
      },
    });
    if (applied) await acknowledgeMarker(core, uuid, now()).catch(() => {});
  };
  return {
    intentId,
    coCommit: (gate) =>
      markerStatement({
        uuid,
        tenantId,
        userId,
        actorId,
        body,
        bodyHash,
        nowSeconds: Math.floor(now() / 1000),
        gate,
      }),
    async isFenced() {
      const row = await core
        .queryOne<{
          status: string;
        }>(
          `SELECT status FROM idempotency_records WHERE id = ? AND scope = 'custom' AND method = ?`,
          [markerId(uuid), ACCOUNT_LIFECYCLE_MARKER_METHOD],
          { consistencyClass: 'primary_required' }
        )
        .catch(() => null);
      return row?.status === 'rejected';
    },
    async finish({ taken, converged, replayed, metadata }) {
      // "Not taken" is this call's reading; Core decides (the fence keeps a lost commit out).
      let applied = taken;
      try {
        if (!applied)
          applied = (await settleAccountLifecycleIntent(core, { tenantId, userId, uuid })).applied;
        // A convergence or a replay committed its own marker (gated on the verified snapshot), so
        // it is a success only when that marker landed, as a reconciler reading it would decide.
        const extra = !applied
          ? {}
          : converged
            ? { already_in_requested_state: true }
            : replayed
              ? { replay_of_operation: input.operationId }
              : {};
        await outcome(applied, { ...(metadata ?? {}), ...extra });
      } catch {
        // The change is what it is; its intent is settled by the next reconciliation.
      }
    },
    async resolveCore() {
      return (await settleAccountLifecycleIntent(core, { tenantId, userId, uuid })).applied;
    },
    async finishWithResult({ result, metadata }) {
      try {
        await audit.store.commit({
          ...base,
          id: accountLifecycleOutcomeId(intentId),
          action: audit.action,
          result,
          ...(result === 'success' ? {} : { severity: 'warn' }),
          metadata: {
            ...(audit.metadata ?? {}),
            ...(metadata ?? {}),
            intent_id: intentId,
            lifecycle_operation_id: input.operationId,
          },
        });
      } catch {
        return false;
      }
      // A marker left by the Core phase is settled by this outcome (a no-op without one).
      await acknowledgeMarker(core, uuid, now()).catch(() => {});
      return true;
    },
    async abandon() {
      try {
        const settled = await settleAccountLifecycleIntent(core, { tenantId, userId, uuid });
        if (MARKER_PROVES[audit.action] === 'core_phase') {
          // The marker proves the Core phase only: recorded as reconciliation would.
          const settledOutcome = settledOutcomeFromCore(audit.action, settled.applied);
          await audit.store.commit({
            ...base,
            id: accountLifecycleOutcomeId(intentId),
            action: audit.action,
            result: settledOutcome.result,
            severity: 'warn',
            metadata: {
              ...(audit.metadata ?? {}),
              ...settledOutcome.metadata,
              settled_after_error: true,
              intent_id: intentId,
              lifecycle_operation_id: input.operationId,
            },
          });
          if (settled.applied) await acknowledgeMarker(core, uuid, now()).catch(() => {});
          return;
        }
        await outcome(settled.applied, settled.applied ? { settled_after_error: true } : {});
      } catch {
        // Left for reconciliation.
      }
    },
  };
}
