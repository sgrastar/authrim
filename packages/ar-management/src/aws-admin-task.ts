/**
 * The AWS Admin API's scheduled task (spec S6 PR 2b 7.3, S6 PR 3 §4): one tick, every 15 minutes,
 * finishes what a request of the `m5_users` profile left behind, in this order:
 *
 * 1. prune: the expiry of webhook e-mail snapshots on the PII store (one page);
 * 2. recovery: account deletions that stopped part way (`processAccountDeletionRecovery`);
 * 2b. credential-publication: passkey route rows a registration left `prepared`
 *    (`recoverPreparedPasskeyRoutes`), each reserved and marked `pending` for the routing stage
 *    right after it; it has no reserved time of its own (see AWS_ADMIN_TASK_BOUNDS_MS);
 * 3. routing: the directory routing outbox (publication and removal rows) and the account
 *    lifecycle events, with the shard cursor always at the start (one source shard: nothing to
 *    page, and the processor's own cursor would make every second run an empty pass);
 * 4. settlement: account lifecycle audit intents left without an outcome (a create, update,
 *    suspend, lock, activate or delete whose request ended before its outcome record), each
 *    settled against its account's Core as the Cloudflare five-minute admin job settles them
 *    (sweepAccountLifecycleIntents), one intent per unit, from a cursor in the cursor store;
 * 5. state-sweep (where the runtime hands the tick its state database's sweep): the sign-in
 *    state that has expired, in small pages: authorization codes (the revocations a replayed
 *    code still owes are settled first; a code row is removed only once it owes nothing), the
 *    revoked-token records that outlived their tokens, the session client records of ended
 *    sessions, the refresh token families past their end, the transient sign-in state (sessions,
 *    challenges, keys), the rate limit counters and the one-time token records that have expired.
 *    Each kind is swept on its own: one that fails does not stop the others. It runs in leftover time only, after leftover recovery and before leftover prune
 *    (see AWS_ADMIN_TASK_BOUNDS_MS); without the sweep it is skipped. An environment whose Admin
 *    API does not write users still signs end users in, so its tick runs this stage alone
 *    (runAwsAdminTaskStateSweepTick).
 *
 * Time: each stage gets an absolute deadline measured from the tick's start (AWS_ADMIN_TASK_BOUNDS_MS)
 * that keeps one planned unit of every later stage in reserve; after each stage has had its first
 * chance, the time left goes to routing (before settlement's first chance), then recovery, then
 * prune. Settlement's first chance runs until its own deadline or until no intent is left (its
 * units are short; a backlog of intents is drained before the leftover recovery). A stage's
 * deadline check runs before each unit (one deletion, one outbox row, one lifecycle event, one
 * prune row, one intent); a unit is never stopped part way.
 *
 * What the bounds are and are not: they are a plan, not a proof. The planned unit times (W_*) are
 * the spec's statement counts at the 6.875 s statement cap; a real deletion or publication runs
 * more statements than those counts, so a unit whose every statement sits at the cap can end after
 * the tick's 840 s and even be cut by the function's 900 s timeout. That case means the database
 * is close to unusable, and it is handled, not prevented: every unit is idempotent and
 * lease-fenced, a cut unit is run again from its start by a later tick, and the unit record below
 * reports it. What the bounds do keep in ordinary operation is the order of service: a backlog in
 * one stage does not take the first chance of the stages after it.
 *
 * Each stage records that it started (stage and an opaque id of its starting position) in the
 * cursor store and clears the record when the stage returns. A tick killed inside a stage leaves
 * the record; the next tick logs `admin_task_unit_unfinished` at error level when it reaches that
 * stage, with `repeated: true` and a count in `unfinished_repeats` when the stage starts from the
 * very same position (nothing completed before the cut: a unit longer than one invocation never
 * completes, because re-entry re-runs it from its start). A stage that completed some units
 * before the cut has moved its cursor: that cut is logged with `repeated: false`, and becomes
 * `repeated: true` one tick later if the same unit is cut again.
 *
 * No ACCOUNT_DIRECTORY binding is used: a deletion's removal rows are left `pending` by recovery
 * and removed by the routing stage of the same tick, and the passkey route rows the
 * credential-publication stage readies are published by it the same way. The result holds counts and flags only.
 */
import {
  accountLifecycleAuditStore,
  ensureDatabaseAdapter,
  isValidTenantIdentifier,
  pruneExpiredAccountWebhookSnapshots,
  accountWebhookSnapshotPruneCursorKey,
  sweepAccountLifecycleIntents,
  type AccountLifecycleAuditStore,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { processNextTenantProvisioning } from './admin-tenants';
import {
  ACCOUNT_DELETION_RECOVERY_CURSOR_KEY,
  processAccountDeletionRecovery,
} from './account-deletion-recovery';
import { accountStoreResolverFromEnv } from './account-store-resolver';
import { createRoutingOutboxProcessor } from './directory-scheduled';
import {
  DEFERRED_ACCOUNT_DIRECTORY,
  recoverPreparedPasskeyRoutes,
} from './passkey-route-publication';
import { accountStoreHolding } from './rbac-account-stores';
import {
  processRegistrationPendingCleanup,
  type RegistrationCleanupTarget,
} from './registration-pending-cleanup';

/** The one event the task function accepts (the schedule's input). */
export const AWS_ADMIN_TASK_EVENT = Object.freeze({
  authrimTask: 'admin-recovery',
  version: 1,
} as const);

/** Whether `event` is exactly AWS_ADMIN_TASK_EVENT (no other key, no other value). */
export function isAwsAdminTaskEvent(event: unknown): boolean {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return false;
  const keys = Object.keys(event);
  return (
    keys.length === 2 &&
    (event as Record<string, unknown>).authrimTask === AWS_ADMIN_TASK_EVENT.authrimTask &&
    (event as Record<string, unknown>).version === AWS_ADMIN_TASK_EVENT.version
  );
}

/**
 * Milliseconds after the tick's start (spec 7.3). Planned unit times at the 6.875 s statement cap:
 * W_prune_row 7 s, W_recovery 351 s, W_life 21 s, W_pub 241 s, W_routing_first 269 s, W_settle
 * 90 s and W_settle_first 104 s (a plan, not a worst case: see the module comment).
 *
 * W_settle, one intent, 13 statements: the pending-intent page read (Admin), the account's Core
 * found among the tenant's stores (one read per store; one store on AWS), the fence insert and the
 * marker read (Core), the outcome record (≈ 6: the log store's preparation reads, the batch of the
 * receipt and the record, the read-back), the existence check after a failed record, the marker
 * acknowledgement (Core) and the cursor write: 13 × 6.875 = 89.4, rounded up to 90 s.
 * W_settle_first adds the stage's bookkeeping before its first unit (the position read and the
 * unit record, 2 statements, 14 s): 104 s.
 *
 * With every statement at the cap and a backlog in every stage: prune ends by 74; recovery's first
 * item starts by 88 (< 116), its last before 116, so it ends before 467; routing starts before
 * 467, its runnable check and one lifecycle event end before 495, so a publication row starts
 * before 495 and ends before 736; settlement starts before 736, its first intent before 750, and
 * it ends before 840. Each stage completes at least one unit per tick.
 */
export const AWS_ADMIN_TASK_BOUNDS_MS = Object.freeze({
  /** The tick's end (the function's timeout is 900 s). */
  tick: 840_000,
  /** Prune: its 60 s slice; no row starts after it. */
  pruneRows: 60_000,
  /** Recovery: no item starts after 840 − W_recovery − W_routing_first − W_settle_first. */
  recoveryItems: 116_000,
  /**
   * Credential publication runs only in the time before routing's start that recovery left: it
   * starts only before 467 − 90 (its position read and unit record 14 s, its page read 7 s, one
   * row 62 s, the clearing of the unit record 7 s), so it never delays routing's first chance.
   * W_cred, one row, 9 statements: the passkey read, the stored row's read, the finished-row read,
   * the reservation (≈ 4), the read-back and the mark ready: 9 × 6.875 = 61.9, rounded up to 62 s.
   */
  credentialPublicationStart: 377_000,
  /** Credential publication: no row starts after 467 − W_cred − 7 s (the unit record's clearing). */
  credentialPublicationRows: 398_000,
  /** Routing: the stage starts only before 840 − W_routing_first − W_settle_first. */
  routingStart: 467_000,
  /** Routing: no row starts after 840 − W_pub − W_settle_first. */
  routingRows: 495_000,
  /** Settlement: the stage starts only before 840 − W_settle_first. */
  settlementStart: 736_000,
  /** Settlement: no intent starts after 840 − W_settle. */
  settlementItems: 750_000,
  /** Leftover recovery: no item starts after 840 − W_recovery. */
  leftoverRecoveryItems: 489_000,
  /**
   * Leftover prune: no row starts after 840 − 21 s (the row, the cursor write, the clearing of
   * the unit record), no page after 840 − 35 s (the cursor read and the page read before them).
   */
  leftoverPrunePage: 805_000,
  leftoverPruneRows: 819_000,
  /**
   * State sweep: no page starts after 840 − W_sweep_page − 7 s (the clearing of the unit record),
   * and the stage starts only before that less its bookkeeping (14 s). W_sweep_page at the cap:
   * the codes (the due read, the settlement's own budget of 10 s, the expired read, a read and a
   * removal per code for 5 codes, the admission removal: 13 statements, 90 s, plus 10 s) and one
   * statement each for the revoked tokens, the session clients, the refresh families, the
   * transient state, the rate limit counters and the one-time token records (42 s): 142 s.
   */
  stateSweepStart: 677_000,
  stateSweepPages: 691_000,
} as const);

/** The routing stage's rows per call (the Cloudflare routing job's row limit). */
const ROUTING_ROW_LIMIT = 100;
/** The credential-publication stage's rows per call (the Cloudflare recovery's limit). */
const CREDENTIAL_PUBLICATION_ROW_LIMIT = 50;
/** The state sweep's codes per page (each costs a read and a removal). */
export const AWS_ADMIN_TASK_STATE_SWEEP_CODE_LIMIT = 5;
/** The state sweep's rows per page of every kind but the codes (one statement each). */
export const AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT = 500;
/** The most the state sweep's code settlement may take in one page. */
const STATE_SWEEP_SETTLEMENT_BUDGET_MS = 10_000;
/** The key of the unit a stage started (cleared when the stage returns). */
export const AWS_ADMIN_TASK_UNIT_KEY = 'admin_task_unit';

/** The settlement stage's cursor (an intent ID; empty: from the start). */
export const AWS_ADMIN_TASK_SETTLEMENT_CURSOR_KEY = 'account-lifecycle:intent-sweep-cursor';
/** Multi-tenant prune stage's active-tenant resume cursor (empty: from the first active tenant). */
export const AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY =
  'account-webhook-snapshot:prune-tenant-cursor';
/** Multi-tenant abandoned registration clean-up tenant resume cursor. */
export const AWS_ADMIN_TASK_REGISTRATION_CLEANUP_TENANT_CURSOR_KEY =
  'registration-cleanup:tenant-cursor';
const PRUNE_TENANT_PAGE_LIMIT = 25;
const PROVISIONING_FIRST_CHANCE_BUDGET_MS = 30_000;

export type AwsAdminTaskStage =
  | 'prune'
  | 'recovery'
  | 'credential-publication'
  | 'routing'
  | 'settlement'
  | 'state-sweep';

/**
 * The expired sign-in state of the runtime's state database, one bounded page per call (AWS: the
 * PostgreSQL stores of authorization codes, revoked tokens, session clients, refresh families,
 * transient state, rate limit counters and one-time token records). Every removal is conditional
 * on the row still being expired, so a page is safe beside requests and beside itself.
 */
export interface AwsAdminTaskStateSweep {
  /** Settles the due revocations of up to `limit` codes, then removes expired codes owing none. */
  expiredCodes(input: { limit: number; budgetMs: number }): Promise<{
    attempted: number;
    pending: number;
    /** Codes that failed and were passed over (left for a later page or tick). */
    failed: number;
    deletedCodes: number;
    deletedAdmissions: number;
  }>;
  /** Removes up to `limit` revoked-token records whose tokens have expired; how many. */
  revokedTokens(limit: number): Promise<number>;
  /** Removes up to `limit` session client records past their expiry; how many. */
  sessionClients(limit: number): Promise<number>;
  /** Removes up to `limit` refresh token families past their end; how many. */
  refreshFamilies(limit: number): Promise<number>;
  /** Removes up to `limit` expired transient records (sessions, challenges, keys); how many. */
  transientState(limit: number): Promise<number>;
  /** Removes up to `limit` rate limit counters whose window has passed; how many. */
  rateLimitCounters(limit: number): Promise<number>;
  /** Removes up to `limit` expired one-time token records (replay protection); how many. */
  replayRecords(limit: number): Promise<number>;
}

/** The sweep's kinds that remove one page of rows in one statement, with their failure codes. */
const STATE_SWEEP_ROW_KINDS = [
  ['revokedTokens', 'revoked_token_sweep_failed'],
  ['sessionClients', 'session_client_sweep_failed'],
  ['refreshFamilies', 'refresh_family_sweep_failed'],
  ['transientState', 'transient_state_sweep_failed'],
  ['rateLimitCounters', 'rate_limit_sweep_failed'],
  ['replayRecords', 'replay_record_sweep_failed'],
] as const satisfies readonly (readonly [
  Exclude<keyof AwsAdminTaskStateSweep, 'expiredCodes'>,
  string,
])[];

/** Where the cursors and the unit record live (AWS: the state database's transient store). */
export interface AwsAdminTaskStateStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface AwsAdminTaskLogger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>, error?: Error): void;
}

/** What one call of a stage did. */
export interface AwsAdminTaskStageRun {
  /** Units completed or attempted (rows, items, events). */
  units: number;
  /** Units that failed (left for a later tick). */
  failed: number;
  /** Work may remain that this call did not reach (a full page, or stopped by its deadline). */
  more: boolean;
  /**
   * A part of the stage failed while the rest ran on (its error code, as a thrown stage reports
   * it); the stage's other units still count.
   */
  error?: string;
}

/**
 * The stages; production uses the shared functions, tests may replace them. A stage that is absent
 * is not run (no unit record either): a tick without user writes has the state sweep alone.
 */
export interface AwsAdminTaskStages {
  prune?(input: { deadlineMs: number; clock: () => number }): Promise<AwsAdminTaskStageRun>;
  recovery?(input: { deadlineMs: number; clock: () => number }): Promise<AwsAdminTaskStageRun>;
  'credential-publication'?(input: {
    deadlineMs: number;
    clock: () => number;
  }): Promise<AwsAdminTaskStageRun>;
  routing?(input: { deadlineMs: number; clock: () => number }): Promise<AwsAdminTaskStageRun>;
  settlement?(input: { deadlineMs: number; clock: () => number }): Promise<AwsAdminTaskStageRun>;
  /** Absent where the tick has no state sweep: the stage is then not run. */
  'state-sweep'?(input: { deadlineMs: number; clock: () => number }): Promise<AwsAdminTaskStageRun>;
  /** The opaque position a stage starts from (its cursor), for the unit record. */
  position(stage: AwsAdminTaskStage): Promise<string>;
}

/** The stages of a profile that writes users: each user stage is there. */
export type AwsAdminTaskUserStages = AwsAdminTaskStages &
  Required<
    Pick<
      AwsAdminTaskStages,
      'prune' | 'recovery' | 'credential-publication' | 'routing' | 'settlement'
    >
  >;

export interface AwsAdminTaskTickInput {
  /** The admin Env of a profile that writes users (`m5_users`). */
  env: Env;
  tenantId: string;
  state: AwsAdminTaskStateStore;
  log: AwsAdminTaskLogger;
  /** When the tick started (epoch milliseconds); the clock's first reading otherwise. */
  startedAtMs?: number;
  /** Test seam; `Date.now` otherwise. */
  nowMs?: () => number;
  /** The state database's sweep (the runtime's stores); without it the state-sweep stage is skipped. */
  stateSweep?: AwsAdminTaskStateSweep;
  /** Test seam; the shared functions otherwise. */
  stages?: AwsAdminTaskStages;
}

export interface AwsAdminTaskStageResult {
  units: number;
  failed: number;
  /** The stage did not start, or stopped with work left, because its time had run out. */
  skipped_for_time: boolean;
  /** The stage threw; its error code (no message text, no identifiers). */
  error?: string;
}

export interface AwsAdminTaskTickResult {
  prune: AwsAdminTaskStageResult;
  recovery: AwsAdminTaskStageResult;
  'credential-publication': AwsAdminTaskStageResult;
  routing: AwsAdminTaskStageResult;
  settlement: AwsAdminTaskStageResult;
  'state-sweep': AwsAdminTaskStageResult;
  /** Units found again where the previous tick had left them unfinished. */
  unfinished_repeats: number;
}

const SAFE_ERROR = /^[a-z][a-z0-9_]{0,100}$/u;

function errorCode(error: unknown): string {
  return error instanceof Error && SAFE_ERROR.test(error.message)
    ? error.message
    : 'admin_task_stage_failed';
}

async function opaqueId(stage: AwsAdminTaskStage, position: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${stage}\u0000${position}`)
  );
  return Array.from(new Uint8Array(digest).slice(0, 12), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

/**
 * The settlement stage's loop: one intent per unit (sweepAccountLifecycleIntents with a page of
 * one, past the cursor), the deadline checked before each, the cursor saved after each. An intent
 * passed over (no Core holds it) or failing moves the cursor on, so it never holds up the rest.
 * When no intent is left past the cursor the cursor is cleared: the next tick starts its pass from
 * the beginning (intents passed over are tried again then, as on Cloudflare).
 */
export async function settleAccountLifecycleIntentsUntil(input: {
  store: AccountLifecycleAuditStore;
  resolveCore: (tenantId: string, userId: string) => Promise<DatabaseAdapter | null>;
  state: AwsAdminTaskStateStore;
  deadlineMs: number;
  clock: () => number;
}): Promise<AwsAdminTaskStageRun> {
  let after = (await input.state.get(AWS_ADMIN_TASK_SETTLEMENT_CURSOR_KEY)) || null;
  let units = 0;
  let failed = 0;
  for (;;) {
    if (input.clock() >= input.deadlineMs) return { units, failed, more: true };
    const swept = await sweepAccountLifecycleIntents({
      store: input.store,
      resolveCore: input.resolveCore,
      after,
      now: input.clock(),
      limit: 1,
    });
    if (swept.next === null) {
      if (after !== null) await input.state.put(AWS_ADMIN_TASK_SETTLEMENT_CURSOR_KEY, '');
      return { units, failed, more: false };
    }
    units += 1;
    failed += swept.failed;
    after = swept.next;
    await input.state.put(AWS_ADMIN_TASK_SETTLEMENT_CURSOR_KEY, after);
  }
}

/**
 * The state sweep's loop: one page of each kind per unit, the deadline checked before each page,
 * until a page of every kind comes back short (nothing expired is left that a page would reach).
 * `failed` counts the codes whose revocations are still pending and the codes a page passed over
 * (both retried by a later page or tick), and each page that threw.
 *
 * The kinds are independent: a page that throws ends its own kind for this call (no retry loop)
 * and the other kinds run on; the first such failure is the run's `error`.
 */
export async function sweepExpiredStateUntil(input: {
  sweep: AwsAdminTaskStateSweep;
  deadlineMs: number;
  clock: () => number;
}): Promise<AwsAdminTaskStageRun> {
  let units = 0;
  let failed = 0;
  let error: string | undefined;
  let codes = true;
  const rows = new Map<(typeof STATE_SWEEP_ROW_KINDS)[number][0], boolean>(
    STATE_SWEEP_ROW_KINDS.map(([kind]) => [kind, true])
  );
  const finish = (more: boolean): AwsAdminTaskStageRun => ({
    units,
    failed,
    more,
    ...(error !== undefined ? { error } : {}),
  });
  const pageFailed = (code: string) => {
    failed += 1;
    error ??= code;
  };
  while (codes || [...rows.values()].some(Boolean)) {
    if (codes) {
      if (input.clock() >= input.deadlineMs) return finish(true);
      try {
        const swept = await input.sweep.expiredCodes({
          limit: AWS_ADMIN_TASK_STATE_SWEEP_CODE_LIMIT,
          budgetMs: Math.max(
            0,
            Math.min(STATE_SWEEP_SETTLEMENT_BUDGET_MS, input.deadlineMs - input.clock())
          ),
        });
        units += swept.attempted + swept.deletedCodes + swept.deletedAdmissions;
        failed += swept.pending + swept.failed;
        // Still due codes come round again later (their next attempt time moved on, a code that
        // failed included), so only removals and settlements that filled a page say more may be
        // waiting.
        codes =
          swept.deletedCodes >= AWS_ADMIN_TASK_STATE_SWEEP_CODE_LIMIT ||
          swept.deletedAdmissions >= AWS_ADMIN_TASK_STATE_SWEEP_CODE_LIMIT ||
          (swept.attempted >= AWS_ADMIN_TASK_STATE_SWEEP_CODE_LIMIT &&
            swept.pending + swept.failed < swept.attempted);
      } catch {
        pageFailed('authorization_code_sweep_failed');
        codes = false;
      }
    }
    for (const [kind, failure] of STATE_SWEEP_ROW_KINDS) {
      if (!rows.get(kind)) continue;
      if (input.clock() >= input.deadlineMs) return finish(true);
      try {
        const removed = await input.sweep[kind](AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT);
        units += removed;
        rows.set(kind, removed >= AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT);
      } catch {
        pageFailed(failure);
        rows.set(kind, false);
      }
    }
  }
  return finish(false);
}

/** The production stages over the admin Env (spec 7.3). */
export function createAwsAdminTaskStages(input: {
  env: Env;
  tenantId: string;
  state: AwsAdminTaskStateStore;
  log: AwsAdminTaskLogger;
  stateSweep?: AwsAdminTaskStateSweep;
}): AwsAdminTaskUserStages {
  const { env, tenantId, state, log, stateSweep } = input;
  // No in-process directory: removals are left to the routing stage (it runs after recovery).
  const taskEnv = { ...env, ACCOUNT_DIRECTORY: undefined } as Env;
  const multiTenant = Boolean(taskEnv.BASE_DOMAIN?.trim());
  const stores = accountStoreResolverFromEnv(taskEnv);
  const piiSources = (targetTenantId = tenantId) =>
    stores.activeSources(targetTenantId, 'tenant_pii');
  const activeTenantPage = async (cursor: string): Promise<string[]> => {
    if (!multiTenant || !taskEnv.DB) return [tenantId];
    const exclusive = cursor.startsWith('>');
    const bound = exclusive ? cursor.slice(1) : cursor;
    const rows = await ensureDatabaseAdapter(taskEnv.DB, 'admin-task-tenants').query<{
      id: string;
    }>(
      `SELECT id FROM tenants
        WHERE lifecycle_state = 'active' AND ${exclusive ? 'id > ?' : 'id >= ?'}
        ORDER BY id ASC
        LIMIT ${PRUNE_TENANT_PAGE_LIMIT}`,
      [bound]
    );
    return rows.map((row) => row.id).filter((id) => isValidTenantIdentifier(id));
  };
  const routing = createRoutingOutboxProcessor(taskEnv);
  return {
    async prune({ deadlineMs, clock }) {
      let units = 0;
      let failed = 0;
      let more = false;
      if (!multiTenant || !taskEnv.DB) {
        for (const source of await piiSources()) {
          const result = await pruneExpiredAccountWebhookSnapshots(
            ensureDatabaseAdapter(source.store, `admin-task-prune:${source.bindingRef}`),
            tenantId,
            clock(),
            { kv: state, bindingRef: source.bindingRef },
            { deadlineMs, clock }
          ).catch((error: unknown) => {
            failed += 1;
            log.warn('Account webhook snapshot prune deferred', { code: errorCode(error) });
            return null;
          });
          if (!result) continue;
          units += result.visited;
          more ||= !result.passComplete;
        }
        return { units, failed, more };
      }

      const resumeFrom = (await state.get(AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY)) ?? '';
      const page = await activeTenantPage(resumeFrom);
      if (page.length === 0) {
        if (resumeFrom !== '') {
          await state.put(AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY, '');
          return { units: 0, failed: 0, more: true };
        }
        return { units: 0, failed: 0, more: false };
      }
      let hasDeferredWork = false;
      for (const activeTenantId of page) {
        if (clock() >= deadlineMs) {
          await state.put(AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY, activeTenantId);
          return { units, failed, more: true };
        }
        let stoppedForDeadline = false;
        for (const source of await piiSources(activeTenantId)) {
          if (clock() >= deadlineMs) {
            stoppedForDeadline = true;
            break;
          }
          const result = await pruneExpiredAccountWebhookSnapshots(
            ensureDatabaseAdapter(source.store, `admin-task-prune:${source.bindingRef}`),
            activeTenantId,
            clock(),
            { kv: state, bindingRef: source.bindingRef },
            { deadlineMs, clock }
          ).catch((error: unknown) => {
            failed += 1;
            log.warn('Account webhook snapshot prune deferred', { code: errorCode(error) });
            return null;
          });
          if (!result) {
            // Do not pin the outer tenant cursor on a failing tenant: keep its row cursor intact
            // for the next pass and continue round-robin to subsequent tenants.
            hasDeferredWork = true;
            continue;
          }
          units += result.visited;
          if (!result.passComplete) {
            if (clock() >= deadlineMs) {
              stoppedForDeadline = true;
              break;
            }
            hasDeferredWork = true;
          }
        }
        if (stoppedForDeadline) {
          await state.put(AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY, activeTenantId);
          return { units, failed, more: true };
        }
      }
      if (page.length >= PRUNE_TENANT_PAGE_LIMIT) {
        const last = page[page.length - 1];
        await state.put(AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY, `>${last}`);
        return { units, failed, more: true };
      }
      if (resumeFrom !== '') {
        await state.put(AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY, '');
      }
      return { units, failed, more: hasDeferredWork };
    },
    async recovery({ deadlineMs, clock }) {
      const result = await processAccountDeletionRecovery(taskEnv, log, {
        budgetMs: Math.max(0, deadlineMs - clock()),
        now: clock,
        cursorStore: state,
      });
      let cleanupUnits = 0;
      let cleanupFailed = 0;
      let cleanupHasMoreTenants = false;
      if (clock() < deadlineMs) {
        try {
          const resumeFrom =
            multiTenant && taskEnv.DB
              ? ((await state.get(AWS_ADMIN_TASK_REGISTRATION_CLEANUP_TENANT_CURSOR_KEY)) ?? '')
              : '';
          const tenantIds =
            multiTenant && taskEnv.DB ? await activeTenantPage(resumeFrom) : [tenantId];
          if (multiTenant && taskEnv.DB && tenantIds.length === 0) {
            if (resumeFrom !== '') {
              await state.put(AWS_ADMIN_TASK_REGISTRATION_CLEANUP_TENANT_CURSOR_KEY, '');
              cleanupHasMoreTenants = true;
            }
          } else {
            const targets: RegistrationCleanupTarget[] = [];
            for (const targetTenantId of tenantIds) {
              if (clock() >= deadlineMs) break;
              const sources = await stores.activeSources(targetTenantId, 'tenant_core/users');
              targets.push({
                tenantId: targetTenantId,
                adapters: sources.map((source) => ({
                  adapter: ensureDatabaseAdapter(
                    source.store,
                    `admin-task-registration-cleanup:${source.bindingRef}`
                  ),
                  bindingRef: source.bindingRef,
                })),
              });
            }
            if (targets.length > 0 && clock() < deadlineMs) {
              const counts = await processRegistrationPendingCleanup(taskEnv, targets, log, clock, {
                budgetMs: Math.max(0, deadlineMs - clock()),
                cursorStore: state,
              });
              const { skippedTenants: _skippedTenants, failed, ...outcomes } = counts;
              cleanupUnits =
                Object.values(outcomes).reduce((sum, count) => sum + count, 0) + failed;
              cleanupFailed = failed;
            }
            if (multiTenant && taskEnv.DB) {
              if (targets.length < tenantIds.length) {
                const stoppedAt = tenantIds[targets.length];
                if (stoppedAt) {
                  await state.put(AWS_ADMIN_TASK_REGISTRATION_CLEANUP_TENANT_CURSOR_KEY, stoppedAt);
                }
                cleanupHasMoreTenants = true;
              } else if (tenantIds.length >= PRUNE_TENANT_PAGE_LIMIT) {
                const last = tenantIds[tenantIds.length - 1];
                await state.put(AWS_ADMIN_TASK_REGISTRATION_CLEANUP_TENANT_CURSOR_KEY, `>${last}`);
                cleanupHasMoreTenants = true;
              } else if (resumeFrom !== '') {
                await state.put(AWS_ADMIN_TASK_REGISTRATION_CLEANUP_TENANT_CURSOR_KEY, '');
              }
            }
          }
        } catch (error) {
          cleanupFailed += 1;
          log.warn('Abandoned registration clean-up deferred', { code: errorCode(error) });
        }
      }
      return {
        units: result.attempted + cleanupUnits,
        failed: result.failed + cleanupFailed,
        more: clock() >= deadlineMs || cleanupHasMoreTenants,
      };
    },
    async 'credential-publication'({ deadlineMs, clock }) {
      // Each of the tenant's Core stores; a ready row is published by the routing stage next.
      let units = 0;
      let failed = 0;
      let more = false;
      for (const source of await stores.activeSources(tenantId, 'tenant_core/users')) {
        if (clock() >= deadlineMs) {
          more = true;
          break;
        }
        const result = await recoverPreparedPasskeyRoutes(
          taskEnv,
          {
            tenantCoreUsers: ensureDatabaseAdapter(
              source.store,
              `admin-task-credential-publication:${source.bindingRef}`
            ),
            lookupForBucket: (bucket) => stores.lookupForBucket(bucket),
            directory: DEFERRED_ACCOUNT_DIRECTORY,
            now: () => Math.floor(clock() / 1000),
          },
          {
            limit: CREDENTIAL_PUBLICATION_ROW_LIMIT,
            shouldStop: () => clock() >= deadlineMs,
          }
        );
        units += result.published + result.pending + result.deleted + result.failed;
        failed += result.failed;
        more ||= result.more;
      }
      return { units, failed, more };
    },
    async routing({ deadlineMs, clock }) {
      const result = await routing({
        adapter: ensureDatabaseAdapter(await stores.lookupForBucket(0), 'admin-task-routing'),
        jobClass: 'routing_outbox',
        cursor: { after_shard_id: null },
        rowLimit: ROUTING_ROW_LIMIT,
        // One event between deadline checks: every statement here may take up to 6.875 s.
        lifecycleBatchSize: 1,
        deadlineMs,
        ownerId: `admin-task-${crypto.randomUUID()}`,
        fencingToken: 0,
        nowMs: clock,
      });
      return { units: result.processedRows, failed: 0, more: result.processedRows > 0 };
    },
    async settlement({ deadlineMs, clock }) {
      // Each intent's Core among the tenant's own account stores (the account store port), the
      // removed accounts included: not through Lookup routing, which a completed deletion has
      // retired. An account two stores hold is refused (accountStoreHolding throws), counted as
      // failed and passed over; one no store holds is passed over and stays for an operator.
      return settleAccountLifecycleIntentsUntil({
        store: accountLifecycleAuditStore(taskEnv),
        resolveCore: (intentTenantId, userId) =>
          multiTenant
            ? isValidTenantIdentifier(intentTenantId)
              ? accountStoreHolding(taskEnv, intentTenantId, userId, { includeDeleted: true })
              : Promise.resolve(null)
            : intentTenantId === tenantId
              ? accountStoreHolding(taskEnv, tenantId, userId, { includeDeleted: true })
              : Promise.resolve(null),
        state,
        deadlineMs,
        clock,
      });
    },
    ...(stateSweep
      ? {
          async 'state-sweep'({ deadlineMs, clock }: { deadlineMs: number; clock: () => number }) {
            return sweepExpiredStateUntil({ sweep: stateSweep, deadlineMs, clock });
          },
        }
      : {}),
    async position(stage) {
      if (stage === 'recovery') {
        const deletionCursor = (await state.get(ACCOUNT_DELETION_RECOVERY_CURSOR_KEY)) ?? '';
        const cleanupTenantCursor =
          (await state.get(AWS_ADMIN_TASK_REGISTRATION_CLEANUP_TENANT_CURSOR_KEY)) ?? '';
        return cleanupTenantCursor
          ? `${deletionCursor}\u0000${cleanupTenantCursor}`
          : deletionCursor;
      }
      if (stage === 'settlement')
        return (await state.get(AWS_ADMIN_TASK_SETTLEMENT_CURSOR_KEY)) ?? '';
      if (stage === 'prune') {
        if (!multiTenant || !taskEnv.DB) {
          const positions: string[] = [];
          for (const source of await piiSources()) {
            positions.push(
              (await state.get(
                accountWebhookSnapshotPruneCursorKey(tenantId, source.bindingRef)
              )) ?? ''
            );
          }
          return positions.join('\u0000');
        }
        const resumeTenant = (await state.get(AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY)) ?? '';
        if (!resumeTenant || !isValidTenantIdentifier(resumeTenant)) return resumeTenant;
        const positions: string[] = [resumeTenant];
        for (const source of await piiSources(resumeTenant)) {
          positions.push(
            (await state.get(
              accountWebhookSnapshotPruneCursorKey(resumeTenant, source.bindingRef)
            )) ?? ''
          );
        }
        return positions.join('\u0000');
      }
      // The routing outbox, the prepared passkey routes and the expired state have no cursor of
      // their own here: the stage is the unit's position.
      return '';
    },
  };
}

/** One tick of the task (see the module comment). Never throws for a stage's failure. */
export async function runAwsAdminTaskTick(
  input: AwsAdminTaskTickInput
): Promise<AwsAdminTaskTickResult> {
  const clock = input.nowMs ?? Date.now;
  const start = input.startedAtMs ?? clock();
  const canRunProvisioning = Boolean(
    !input.stages &&
    input.env.TENANT_RUNTIME_PROVISIONER &&
    typeof input.env.CONTROL?.reserveTenantDefaultRoute === 'function'
  );
  // Reserve a guaranteed first-chance slot (bounded by deadlineMs between idempotent sub-steps)
  // before user-stage backlogs so a waiting_retry tenant provisioning operation always advances,
  // and offset runTick's start up to 45 s (840 + 45 = 885 s < 900 s Lambda timeout) so prune and
  // recovery keep their full initial windows even if a statement hit the 6.875 s cap.
  const firstChanceDeadlineMs = start + PROVISIONING_FIRST_CHANCE_BUDGET_MS;
  if (canRunProvisioning && clock() < firstChanceDeadlineMs) {
    await processNextTenantProvisioning(input.env, {
      deadlineMs: firstChanceDeadlineMs,
      nowMs: clock,
    }).catch((error: unknown) => {
      input.log.warn('admin_task_tenant_provisioning_deferred', { code: errorCode(error) });
      return false;
    });
  }
  const tickStart = canRunProvisioning ? Math.min(clock(), start + 45_000) : start;
  const tickResult = await runTick(
    { ...input, startedAtMs: tickStart, nowMs: clock },
    input.stages ??
      createAwsAdminTaskStages({
        env: input.env,
        tenantId: input.tenantId,
        state: input.state,
        log: input.log,
        ...(input.stateSweep ? { stateSweep: input.stateSweep } : {}),
      })
  );
  if (canRunProvisioning) {
    const provisioningDeadlineMs = tickStart + AWS_ADMIN_TASK_BOUNDS_MS.tick - 15_000;
    for (let count = 0; count < 7 && clock() < provisioningDeadlineMs; count += 1) {
      const processed = await processNextTenantProvisioning(input.env, {
        deadlineMs: provisioningDeadlineMs,
        nowMs: clock,
      }).catch((error: unknown) => {
        input.log.warn('admin_task_tenant_provisioning_deferred', { code: errorCode(error) });
        return false;
      });
      if (!processed) break;
    }
  }
  return tickResult;
}

/** The stages of a tick that has the state sweep and no user writes: the sweep alone. */
export function createAwsAdminTaskStateSweepStages(
  stateSweep: AwsAdminTaskStateSweep
): AwsAdminTaskStages {
  return {
    'state-sweep': ({ deadlineMs, clock }) =>
      sweepExpiredStateUntil({ sweep: stateSweep, deadlineMs, clock }),
    // The expired state has no cursor of its own: the stage is the unit's position.
    position: async () => '',
  };
}

/**
 * One tick of an environment whose Admin API does not write users: the expired sign-in state is
 * still swept (codes, the revocations a replayed code owes, revoked tokens, session clients,
 * refresh families, transient state, rate limit counters, one-time token records), with
 * the same unit record and bounds as a full tick; the user stages are not run. Never throws for
 * the stage's failure.
 */
export async function runAwsAdminTaskStateSweepTick(
  input: Omit<AwsAdminTaskTickInput, 'env' | 'stages' | 'stateSweep'> & {
    stateSweep: AwsAdminTaskStateSweep;
  }
): Promise<AwsAdminTaskTickResult> {
  return runTick(input, createAwsAdminTaskStateSweepStages(input.stateSweep));
}

async function runTick(
  input: Pick<AwsAdminTaskTickInput, 'state' | 'log' | 'startedAtMs' | 'nowMs'>,
  stages: AwsAdminTaskStages
): Promise<AwsAdminTaskTickResult> {
  const clock = input.nowMs ?? Date.now;
  const start = input.startedAtMs ?? clock();
  const at = (offsetMs: number) => start + offsetMs;
  const result: AwsAdminTaskTickResult = {
    prune: { units: 0, failed: 0, skipped_for_time: false },
    recovery: { units: 0, failed: 0, skipped_for_time: false },
    'credential-publication': { units: 0, failed: 0, skipped_for_time: false },
    routing: { units: 0, failed: 0, skipped_for_time: false },
    settlement: { units: 0, failed: 0, skipped_for_time: false },
    'state-sweep': { units: 0, failed: 0, skipped_for_time: false },
    unfinished_repeats: 0,
  };
  // The unit the previous tick left unfinished, if it was killed inside one. Matched at most
  // once per tick: a stage called again in the same tick is this tick's own progress.
  let left = await input.state.get(AWS_ADMIN_TASK_UNIT_KEY).catch(() => null);

  /**
   * Runs one call of a stage; null when it did not start or failed. The bookkeeping (position
   * read, unit record) is part of the stage's attempt: its failure is that stage's error and the
   * later stages still run. The start bound is checked again after the bookkeeping, so slow
   * bookkeeping cannot push a stage's start past its bound; only the clearing of the unit record
   * (one bounded statement) follows the stage's own deadline.
   */
  async function run(
    stage: AwsAdminTaskStage,
    deadlineMs: number,
    startBeforeMs = deadlineMs
  ): Promise<AwsAdminTaskStageRun | null> {
    const stageResult = result[stage];
    const call = stages[stage]?.bind(stages);
    if (!call) return null;
    if (clock() >= startBeforeMs) {
      stageResult.skipped_for_time = true;
      return null;
    }
    let recorded = false;
    try {
      const unit = `${stage}:${await opaqueId(stage, await stages.position(stage))}`;
      if (left !== null && left.startsWith(`${stage}:`)) {
        // The previous tick was cut inside this stage. `repeated`: it starts from the same
        // position again, so the unit it was cut in has now been started twice from there.
        const repeated = left === unit;
        if (repeated) result.unfinished_repeats += 1;
        input.log.error('admin_task_unit_unfinished', { stage, repeated });
        left = null;
      }
      await input.state.put(AWS_ADMIN_TASK_UNIT_KEY, unit);
      recorded = true;
      if (clock() >= startBeforeMs) {
        stageResult.skipped_for_time = true;
        return null;
      }
      const run = await call({ deadlineMs, clock });
      stageResult.units += run.units;
      stageResult.failed += run.failed;
      if (run.error !== undefined) {
        // A part of the stage failed and the rest ran: reported as the stage's error all the same.
        stageResult.error ??= run.error;
        input.log.error('admin_task_stage_failed', { stage, code: run.error });
      }
      // Work left when the time is up: the stage was cut short for time.
      stageResult.skipped_for_time = run.more && clock() >= deadlineMs;
      return run;
    } catch (error) {
      stageResult.error = errorCode(error);
      input.log.error('admin_task_stage_failed', { stage, code: stageResult.error });
      return null;
    } finally {
      // A record that cannot be cleared only makes the next tick report a repeat.
      if (recorded)
        await input.state.put(AWS_ADMIN_TASK_UNIT_KEY, '').catch(() => {
          input.log.warn('admin_task_unit_record_not_cleared', { stage });
        });
    }
  }

  const bounds = AWS_ADMIN_TASK_BOUNDS_MS;
  // First chance of each stage, in order.
  const pruned = await run('prune', at(bounds.pruneRows));
  const recovered = await run('recovery', at(bounds.recoveryItems));
  // Only in the time recovery left before routing's start (no reserved time of its own).
  await run(
    'credential-publication',
    at(bounds.credentialPublicationRows),
    at(bounds.credentialPublicationStart)
  );
  let routed = await run('routing', at(bounds.routingRows), at(bounds.routingStart));
  // Leftover time: routing (while its last call found work), within settlement's reservation.
  while (routed?.more && clock() < at(bounds.routingStart))
    routed = await run('routing', at(bounds.routingRows), at(bounds.routingStart));
  // Settlement's first chance: until no intent is left or its deadline.
  await run('settlement', at(bounds.settlementItems), at(bounds.settlementStart));
  // Leftover time: recovery, then prune.
  if (recovered?.more && clock() < at(bounds.leftoverRecoveryItems))
    await run('recovery', at(bounds.leftoverRecoveryItems));
  // The expired sign-in state, where the tick has the sweep.
  await run('state-sweep', at(bounds.stateSweepPages), at(bounds.stateSweepStart));
  let prunedMore = pruned?.more ?? false;
  while (prunedMore && clock() < at(bounds.leftoverPrunePage)) {
    const page = await run('prune', at(bounds.leftoverPruneRows), at(bounds.leftoverPrunePage));
    prunedMore = (page?.more ?? false) && (page?.units ?? 0) > 0;
  }
  input.log.info('admin_task_tick_completed', { ...result });
  return result;
}
