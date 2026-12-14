/**
 * Tenant and client writes of the Admin API with an audit record that cannot silently diverge from
 * the change, where the deployment asks for it (`ADMIN_DIRECTORY_AUDIT_CO_COMMIT=enabled`, the AWS
 * runtime's `m3_directory` profile).
 *
 * The change is in the Core database and its audit record in the Admin database: two databases, so
 * no transaction covers both. The protocol is "intent first, marker with the change, outcome after":
 *
 * 1. Admin database: an audit record `<action>.requested` commits, carrying a fresh intent ID. When
 *    it cannot be committed the Core change is not attempted (fail closed).
 * 2. Core database: the change commits in one batch with a marker row (`idempotency_records`,
 *    scope `custom`) naming the intent, or neither commits.
 * 3. Admin database: the outcome record (`<action>`, success or failure) commits, under an ID
 *    derived from the intent's, so there is never more than one outcome per intent.
 * 4. Reconciliation (at the start of every such write): an intent older than the Core transaction
 *    bound and without an outcome is settled from the Core database. The settler first inserts a
 *    `rejected` fence row under the marker's own ID (ON CONFLICT DO NOTHING), then reads that ID:
 *    the change's marker (it committed) means success; the fence means it did not happen, and never
 *    will, since a late change would now fail on the marker's primary key. Two settlers read the
 *    same row and race for the one outcome ID; the loser's batch rolls back.
 *
 * No table is added, no trigger, no SERIALIZABLE and no SELECT ... FOR UPDATE here. With the switch
 * unset (Cloudflare) none of this runs: the handlers write their audit after the change, as before.
 */
import type { Context } from 'hono';
import {
  AdminAuditLogRepository,
  AuditLogDeliveryError,
  createLogger,
  requireDedicatedAdminDatabaseAdapter,
  type AdminAuditLogCreateInput,
  type DatabaseAdapter,
  type Env,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import { LOG_ICEBERG_WRITER_TRANSACTION_TIMEOUT_MS } from '@authrim/ar-lib-core/services/log-iceberg-lease';
import { buildAdminAuditRow } from './admin-shared';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyContext = Context<any, any, any>;

/** The audited actions, each with the code its intent and outcome IDs carry. */
export const ADMIN_DIRECTORY_ACTIONS = {
  'tenant.updated': { code: 'tenant-updated', resourceType: 'tenant' },
  'client.updated': { code: 'client-updated', resourceType: 'client' },
  'client.secret_regenerated': { code: 'client-secret-regenerated', resourceType: 'client' },
} as const;
export type AdminDirectoryAction = keyof typeof ADMIN_DIRECTORY_ACTIONS;

/** Admin audit IDs: `<prefix><code>-<uuid>`. The intents are found by this prefix alone. */
export const ADMIN_DIRECTORY_INTENT_PREFIX = 'admin-directory-intent-';
export const ADMIN_DIRECTORY_OUTCOME_PREFIX = 'admin-directory-outcome-';
/** The first string after every intent ID (`-` is followed by `.` in code point order). */
const INTENT_PREFIX_END = 'admin-directory-intent.';
/** Core marker IDs; HTTP idempotency IDs cannot have this shape. */
export const ADMIN_DIRECTORY_MARKER_PREFIX = '__authrim_internal_admin_directory_write_v1__:';
export const ADMIN_DIRECTORY_MARKER_METHOD = 'INTERNAL_ADMIN_DIRECTORY_WRITE';
const MARKER_PATH = 'internal/admin-directory-write';
/** A marker no outcome has acknowledged yet never expires; after the outcome, a day. */
const UNSETTLED_EXPIRES_AT = Number.MAX_SAFE_INTEGER;
const SETTLED_TTL_SECONDS = 86_400;
/**
 * A fence outlives any request that could still try to commit its change: far longer than an
 * invocation may run. It is never acknowledged; it expires on its own.
 */
const FENCE_TTL_SECONDS = 86_400;
/**
 * An intent is settled by reconciliation only once any Core transaction its request started has
 * ended: every Admin connection, the Core one included, bounds a transaction by this timeout
 * (ar-runtime-aws admin-database.ts). The margin keeps a request that is still between its intent
 * and its Core batch from being fenced; the fence keeps the result correct either way.
 */
export const ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS =
  LOG_ICEBERG_WRITER_TRANSACTION_TIMEOUT_MS + 60_000;
const RECONCILE_LIMIT = 20;
const RECONCILE_ACTOR = 'system:admin-directory-reconcile';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CODES = Object.values(ADMIN_DIRECTORY_ACTIONS).map((entry) => entry.code);
const INTENT_ID = new RegExp(
  `^${ADMIN_DIRECTORY_INTENT_PREFIX}(${CODES.join('|')})-(${UUID})$`,
  'u'
);

export const ADMIN_DIRECTORY_CO_COMMIT_INVALID = 'admin_directory_audit_co_commit_invalid';
export const ADMIN_DIRECTORY_MARKER_INVALID = 'admin_directory_marker_invalid';

/**
 * Whether this deployment records tenant and client writes this way. Unset: off. Any value other
 * than `enabled` is refused, so a typo never quietly falls back to the audit written after.
 */
export function adminDirectoryAuditCoCommitEnabled(
  env: Pick<Env, 'ADMIN_DIRECTORY_AUDIT_CO_COMMIT'>
): boolean {
  const value = env.ADMIN_DIRECTORY_AUDIT_CO_COMMIT;
  if (value === undefined) return false;
  if (value === 'enabled') return true;
  throw new Error(ADMIN_DIRECTORY_CO_COMMIT_INVALID);
}

function actionOfCode(code: string): AdminDirectoryAction {
  const found = (Object.keys(ADMIN_DIRECTORY_ACTIONS) as AdminDirectoryAction[]).find(
    (action) => ADMIN_DIRECTORY_ACTIONS[action].code === code
  );
  if (!found) throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  return found;
}

export function adminDirectoryIntentRecordId(action: AdminDirectoryAction, uuid: string): string {
  return `${ADMIN_DIRECTORY_INTENT_PREFIX}${ADMIN_DIRECTORY_ACTIONS[action].code}-${uuid}`;
}

export function adminDirectoryOutcomeRecordId(intentRecordId: string): string {
  if (!INTENT_ID.test(intentRecordId)) throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  return `${ADMIN_DIRECTORY_OUTCOME_PREFIX}${intentRecordId.slice(ADMIN_DIRECTORY_INTENT_PREFIX.length)}`;
}

export function adminDirectoryMarkerId(uuid: string): string {
  if (!new RegExp(`^${UUID}$`, 'u').test(uuid)) throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  return `${ADMIN_DIRECTORY_MARKER_PREFIX}${uuid}`;
}

function parseIntentRecordId(id: string): { action: AdminDirectoryAction; uuid: string } | null {
  const match = INTENT_ID.exec(id);
  return match ? { action: actionOfCode(match[1]), uuid: match[2] } : null;
}

/** What the marker says, digested so a row that was changed afterwards is not believed. */
interface MarkerBody {
  version: 1;
  intentId: string;
  tenantId: string;
  action: AdminDirectoryAction;
  resourceType: string;
  resourceId: string | null;
}

async function digest(body: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const MARKER_COLUMNS = `(id, tenant_id, scope, actor_id, method, path, resource_id, idempotency_key,
  body_hash, status, response_status, response_body, created_at, updated_at, expires_at)`;

/** A marker for the change's own Core batch, selected from the row the change writes. */
export interface AdminDirectoryMarkerSource {
  /** The table the change writes (a code constant, never input). */
  table: 'tenants' | 'oauth_clients';
  /** Selects the changed row exactly when the change applies (in the same batch). */
  where: string;
  params: readonly unknown[];
}

export type AdminDirectoryMarker = (source: AdminDirectoryMarkerSource) => {
  id: string;
  statement: PreparedStatement;
};

function markerFactory(input: {
  uuid: string;
  body: string;
  bodyHash: string;
  tenantId: string;
  actorId: string;
  resourceId: string | null;
  nowSeconds: number;
}): AdminDirectoryMarker {
  const id = adminDirectoryMarkerId(input.uuid);
  return (source) => {
    if (source.table !== 'tenants' && source.table !== 'oauth_clients')
      throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
    return {
      id,
      statement: {
        sql: `INSERT INTO idempotency_records ${MARKER_COLUMNS}
          SELECT CAST(? AS TEXT), CAST(? AS TEXT), 'custom', CAST(? AS TEXT), CAST(? AS TEXT),
            CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), 'completed', 200,
            CAST(? AS TEXT), CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT)
          FROM ${source.table} WHERE ${source.where}`,
        params: [
          id,
          input.tenantId,
          input.actorId,
          ADMIN_DIRECTORY_MARKER_METHOD,
          MARKER_PATH,
          input.resourceId,
          `admin-directory-write:${input.uuid}`,
          input.bodyHash,
          input.body,
          input.nowSeconds,
          input.nowSeconds,
          UNSETTLED_EXPIRES_AT,
          ...source.params,
        ],
      },
    };
  };
}

interface MarkerRow {
  id: string;
  tenant_id: string;
  method: string;
  status: string;
  idempotency_key: string;
  body_hash: string;
  response_body: string | null;
}

/**
 * Settles one intent in the Core database: the fence first (a no-op when the marker or an earlier
 * fence holds the ID), then the row under that ID decides. Answers whether the change committed.
 */
export async function settleAdminDirectoryIntent(
  core: DatabaseAdapter,
  input: { tenantId: string; uuid: string; now?: number }
): Promise<{ applied: false } | { applied: true; marker: MarkerBody }> {
  const id = adminDirectoryMarkerId(input.uuid);
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  const body = '{}';
  await core.execute(
    `INSERT INTO idempotency_records ${MARKER_COLUMNS}
      VALUES (?, ?, 'custom', ?, ?, ?, NULL, ?, ?, 'rejected', 409, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`,
    [
      id,
      input.tenantId,
      RECONCILE_ACTOR,
      ADMIN_DIRECTORY_MARKER_METHOD,
      MARKER_PATH,
      `admin-directory-write:${input.uuid}`,
      await digest(body),
      body,
      nowSeconds,
      nowSeconds,
      nowSeconds + FENCE_TTL_SECONDS,
    ]
  );
  const row = await core.queryOne<MarkerRow>(
    `SELECT id, tenant_id, method, status, idempotency_key, body_hash, response_body
       FROM idempotency_records WHERE id = ? AND scope = 'custom'`,
    [id],
    { consistencyClass: 'primary_required' }
  );
  if (
    !row ||
    row.tenant_id !== input.tenantId ||
    row.method !== ADMIN_DIRECTORY_MARKER_METHOD ||
    row.idempotency_key !== `admin-directory-write:${input.uuid}`
  )
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  if (row.status === 'rejected') return { applied: false };
  if (row.status !== 'completed' || typeof row.response_body !== 'string')
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  if (row.body_hash !== (await digest(row.response_body)))
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  const marker = JSON.parse(row.response_body) as MarkerBody;
  if (
    marker.version !== 1 ||
    marker.tenantId !== input.tenantId ||
    !Object.hasOwn(ADMIN_DIRECTORY_ACTIONS, marker.action) ||
    parseIntentRecordId(marker.intentId)?.uuid !== input.uuid
  )
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  return { applied: true, marker };
}

/** Once its outcome is committed, the marker may expire like any other completed record. */
async function acknowledgeMarker(core: DatabaseAdapter, uuid: string, now: number): Promise<void> {
  const nowSeconds = Math.floor(now / 1000);
  await core.execute(
    `UPDATE idempotency_records SET expires_at = ?, updated_at = ?
      WHERE id = ? AND scope = 'custom' AND method = ? AND status = 'completed' AND expires_at = ?`,
    [
      nowSeconds + SETTLED_TTL_SECONDS,
      nowSeconds,
      adminDirectoryMarkerId(uuid),
      ADMIN_DIRECTORY_MARKER_METHOD,
      UNSETTLED_EXPIRES_AT,
    ]
  );
}

/**
 * One admin audit record in one Admin batch (the receipt and the encrypted record, each required
 * to write exactly one row), read back once committed. A second record under the same ID fails its
 * batch: the receipt then no longer matches the record's guard.
 */
async function commitRecord(
  env: Env,
  admin: DatabaseAdapter,
  row: AdminAuditLogCreateInput
): Promise<void> {
  const prepared = await new AdminAuditLogRepository(admin, env).prepareAuditLog(row);
  await admin.batch([...prepared.statements]);
  await prepared.confirm();
}

async function recordExists(admin: DatabaseAdapter, id: string): Promise<boolean> {
  const row = await admin.queryOne<{ id: string }>(
    "SELECT id FROM admin_audit_log WHERE id = ? AND event_kind = 'receipt'",
    [id],
    { consistencyClass: 'primary_required' }
  );
  return row?.id === id;
}

/**
 * Settles the intents left without an outcome (their request ended before writing it), oldest
 * first and a few at a time. Each outcome is recorded as the reconciler's, not as an
 * administrator's. Another reconciler settling the same intent at the same time loses the outcome
 * ID to it: that one is skipped. Any other failure is thrown.
 */
export async function reconcileAdminDirectoryIntents(input: {
  env: Env;
  admin: DatabaseAdapter;
  core: DatabaseAdapter;
  now?: number;
  limit?: number;
}): Promise<{ settled: number }> {
  const now = input.now ?? Date.now();
  const limit = input.limit ?? RECONCILE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error('admin_directory_reconcile_limit_invalid');
  const pending = await input.admin.query<{ id: string; tenant_id: string }>(
    `SELECT i.id AS id, i.tenant_id AS tenant_id FROM admin_audit_log i
      WHERE i.event_kind = 'receipt' AND i.id >= ? AND i.id < ? AND i.created_at < ?
        AND NOT EXISTS (
          SELECT 1 FROM admin_audit_log o
           WHERE o.id = '${ADMIN_DIRECTORY_OUTCOME_PREFIX}' || SUBSTR(i.id, ${ADMIN_DIRECTORY_INTENT_PREFIX.length + 1})
        )
      ORDER BY i.id LIMIT ?`,
    [
      ADMIN_DIRECTORY_INTENT_PREFIX,
      INTENT_PREFIX_END,
      now - ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS,
      limit,
    ],
    { consistencyClass: 'primary_required' }
  );
  let settled = 0;
  for (const intent of pending) {
    const parsed = parseIntentRecordId(intent.id);
    // Not one of ours after all (the range is a prefix only): never touched.
    if (!parsed) continue;
    const result = await settleAdminDirectoryIntent(input.core, {
      tenantId: intent.tenant_id,
      uuid: parsed.uuid,
      now,
    });
    const outcomeId = adminDirectoryOutcomeRecordId(intent.id);
    const actor = {
      admin_actor_type: 'system',
      admin_actor_id: RECONCILE_ACTOR,
      admin_auth_method: 'deferred',
    };
    try {
      await commitRecord(input.env, input.admin, {
        id: outcomeId,
        tenant_id: intent.tenant_id,
        admin_user_id: 'system',
        action: parsed.action,
        resource_type: result.applied
          ? result.marker.resourceType
          : ADMIN_DIRECTORY_ACTIONS[parsed.action].resourceType,
        ...(result.applied && result.marker.resourceId !== null
          ? { resource_id: result.marker.resourceId }
          : {}),
        result: result.applied ? 'success' : 'failure',
        severity: result.applied ? 'info' : 'warn',
        ip_address: 'internal',
        user_agent: 'internal',
        metadata: {
          intent_id: intent.id,
          reconciled: true,
          ...(result.applied ? {} : { reason: 'not_applied' }),
          ...actor,
        },
        inline_metadata: actor,
        created_at: now,
      });
    } catch (error) {
      if (await recordExists(input.admin, outcomeId)) continue;
      throw error;
    }
    settled += 1;
    if (result.applied) {
      try {
        await acknowledgeMarker(input.core, parsed.uuid, now);
      } catch {
        // The marker then never expires; the outcome is recorded either way.
      }
    }
  }
  return { settled };
}

export interface AdminDirectoryWriteInput<T> {
  action: AdminDirectoryAction;
  resourceId: string;
  /** The tenant the record is kept under; the request's routed tenant when omitted. */
  tenantId?: string;
  /** The Core connection the change writes through (the marker and the settling use it too). */
  core: DatabaseAdapter;
  /** What the intent record says was asked for, besides its ID. */
  intentMetadata?: Record<string, unknown>;
  /**
   * The change: one Core batch that includes `marker(...)`'s statement, selected from the row it
   * writes. `applied: false` is a change that committed without touching that row (a version
   * conflict, a row gone): its marker was not written, so its outcome is a failure.
   */
  change: (marker: AdminDirectoryMarker) => Promise<{
    value: T;
    applied: boolean;
    /** The outcome record's metadata (besides the intent ID). */
    metadata?: Record<string, unknown>;
  }>;
}

/**
 * Runs one audited directory write (see the file comment). Throws `AuditLogDeliveryError` when the
 * intent cannot be recorded (nothing was changed). When the change throws, the intent is settled at
 * once (fenced), its outcome recorded, and the error rethrown. An outcome that cannot be recorded
 * after a change that committed does not undo the change: its intent stays for reconciliation, and
 * the change's value is answered.
 */
export async function runAdminDirectoryAuditedWrite<T>(
  c: AnyContext,
  input: AdminDirectoryWriteInput<T>
): Promise<T> {
  const env = c.env as Env;
  const routed = input.tenantId ?? (c.get('tenantId') as unknown);
  const tenantId = typeof routed === 'string' ? routed.trim() : '';
  if (!tenantId)
    throw new AuditLogDeliveryError('admin_audit_tenant_required', input.action, 'unknown');
  if (!c.get('adminAuth'))
    throw new AuditLogDeliveryError('admin_audit_actor_required', input.action, tenantId);
  const admin = requireDedicatedAdminDatabaseAdapter(env, 'admin-directory-audit');
  const log = createLogger().module('ADMIN_DIRECTORY_AUDIT');

  // Earlier requests' unsettled intents first; a failure here refuses this write too.
  await reconcileAdminDirectoryIntents({ env, admin, core: input.core });

  const { resourceType } = ADMIN_DIRECTORY_ACTIONS[input.action];
  const uuid = crypto.randomUUID();
  const intentId = adminDirectoryIntentRecordId(input.action, uuid);
  const intentRow = await buildAdminAuditRow(
    c,
    {
      action: `${input.action}.requested`,
      resourceType,
      resourceId: input.resourceId,
      result: 'success',
      metadata: { ...(input.intentMetadata ?? {}), intent_id: intentId },
      id: intentId,
    },
    { tenantId }
  );
  try {
    await commitRecord(env, admin, intentRow);
  } catch (error) {
    log.error('Directory write refused: its intent was not recorded', {
      action: input.action,
    });
    throw new AuditLogDeliveryError(
      error instanceof AuditLogDeliveryError ? error.message : 'admin_audit_write_failed',
      input.action,
      tenantId
    );
  }

  const body = JSON.stringify({
    version: 1,
    intentId,
    tenantId,
    action: input.action,
    resourceType,
    resourceId: input.resourceId,
  } satisfies MarkerBody);
  const marker = markerFactory({
    uuid,
    body,
    bodyHash: await digest(body),
    tenantId,
    actorId: intentRow.admin_user_id ?? 'system',
    resourceId: input.resourceId,
    nowSeconds: Math.floor(Date.now() / 1000),
  });

  const outcome = async (applied: boolean, metadata: Record<string, unknown>) =>
    commitRecord(
      env,
      admin,
      await buildAdminAuditRow(
        c,
        {
          action: input.action,
          resourceType,
          resourceId: input.resourceId,
          result: applied ? 'success' : 'failure',
          metadata: {
            ...metadata,
            ...(applied ? {} : { reason: 'not_applied' }),
            intent_id: intentId,
          },
          id: adminDirectoryOutcomeRecordId(intentId),
        },
        { tenantId }
      )
    );

  let result: Awaited<ReturnType<AdminDirectoryWriteInput<T>['change']>>;
  try {
    result = await input.change(marker);
  } catch (error) {
    // The Core batch may or may not have committed (its answer may be what was lost): settle it
    // now, fencing a commit still in flight, and record what the Core database says.
    try {
      const settled = await settleAdminDirectoryIntent(input.core, { tenantId, uuid });
      await outcome(settled.applied, settled.applied ? { settled_after_error: true } : {});
      if (settled.applied) await acknowledgeMarker(input.core, uuid, Date.now());
    } catch {
      log.error('Directory write outcome left for reconciliation', { action: input.action });
    }
    throw error;
  }
  try {
    // "Not applied" is the change's own reading (a row count, or a row read back after the commit),
    // which a lost answer or a later deletion can make wrong. The Core database decides: the
    // marker means it committed; otherwise the fence now keeps it from ever committing.
    const applied =
      result.applied || (await settleAdminDirectoryIntent(input.core, { tenantId, uuid })).applied;
    await outcome(applied, {
      ...(result.metadata ?? {}),
      ...(applied && !result.applied ? { settled_after_error: true } : {}),
    });
    if (applied) await acknowledgeMarker(input.core, uuid, Date.now());
  } catch {
    // The change is what it is; its intent is settled by a later reconciliation.
    log.error('Directory write outcome left for reconciliation', { action: input.action });
  }
  return result.value;
}
