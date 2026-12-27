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
 * 4b. consent-projection (where the Admin API creates tenants and writes consent statements): the
 *    generations of changed statements into the tenants' account stores
 *    (projectConsentStatementsUntil), in a slice of its own after the state sweep;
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
 * A stage a tick had no time for waits, in the order the stages began to wait, and the one that has
 * waited longest runs before all others in the next tick (AWS_ADMIN_TASK_FIRST_PLACE_MS).
 *
 * Time: each stage gets an absolute deadline measured from the tick's start (AWS_ADMIN_TASK_BOUNDS_MS)
 * that keeps one planned unit of every later stage in reserve; after each stage has had its first
 * chance, the time left goes to routing (before settlement's first chance), then recovery, then
 * prune. Settlement's first chance runs until its own deadline
 * or until no intent is left (its units are short; a backlog of intents is drained before the
 * leftover recovery). A stage's deadline check runs before each unit (one deletion, one outbox row,
 * one lifecycle event, one prune row, one intent); a unit is never stopped part way.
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
  createLogger,
  DeviceSecretRepository,
  ensureDatabaseAdapter,
  EXPIRED_IDEMPOTENCY_KEYS_CONDITION,
  expireFlowInteractions,
  IDEMPOTENCY_RESERVATION_RETENTION_SECONDS,
  isNativeSSOEnabled,
  isTenantBackupMutationDeferred,
  isValidTenantIdentifier,
  pruneExpiredAccountWebhookSnapshots,
  accountWebhookSnapshotPruneCursorKey,
  requireDedicatedAdminDatabaseAdapter,
  runTenantBackupCoveredEffect,
  sweepAccountLifecycleIntents,
  withTenantBackupBackgroundMutation,
  withTenantBackupMutationCoverage,
  type AccountLifecycleAuditStore,
  type DatabaseAdapter,
  type Env,
  type TenantBackupMutationCoverage,
} from '@authrim/ar-lib-core';
import { resolveLogIcebergConfig } from '@authrim/ar-lib-core/services/log-iceberg-config';
import { runLogIcebergExport } from '@authrim/ar-lib-core/services/log-iceberg-export';
import { processScheduledAdminNoticeDelivery } from './admin-notice-delivery';
import { processScheduledAdminNoticeRetention } from './admin-notice-retention';
import { processScheduledSamlCertificateNotices } from './admin-notice-saml-certificates';
import { processNextTenantProvisioning } from './admin-tenants';
import {
  ACCOUNT_DELETION_RECOVERY_CURSOR_KEY,
  processAccountDeletionRecovery,
} from './account-deletion-recovery';
import { accountStoreResolverFromEnv } from './account-store-resolver';
import {
  AWS_ADMIN_TASK_CONSENT_PROJECTION_CURSOR_KEY,
  projectConsentStatementsUntil,
} from './aws-admin-task-consent-projection';
import { createRoutingOutboxProcessor } from './directory-scheduled';
import { sweepExpiredMappingSetSaveRecords } from './identity-mapping-set-facade';
import { runLogIcebergScheduledMaintenance } from './log-iceberg-maintenance';
import {
  DEFERRED_ACCOUNT_DIRECTORY,
  recoverPreparedPasskeyRoutes,
} from './passkey-route-publication';
import { runTrackedMaintenanceTask } from './r2-storage-maintenance';
import { accountStoreHolding } from './rbac-account-stores';
import {
  processRegistrationPendingCleanup,
  type RegistrationCleanupTarget,
} from './registration-pending-cleanup';
import { runRetentionMaintenance, type RetentionMaintenanceTarget } from './retention-maintenance';
import { sweepExpiredBulkApplyRecords } from './routes/settings-v2/bulk-apply-idempotency';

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

/** The most one PostgreSQL statement of a tick takes (the statement timeout of its connections). */
export const AWS_ADMIN_TASK_STATEMENT_CAP_MS = 6_875;

/** The time of `count` statements at the cap, in whole seconds. */
const statementsMs = (count: number): number =>
  Math.ceil((count * AWS_ADMIN_TASK_STATEMENT_CAP_MS) / 1_000) * 1_000;

/** The sum of a list of statements. */
const total = (statements: Readonly<Record<string, number>>): number =>
  Object.values(statements).reduce((sum, count) => sum + count, 0);

/**
 * A lost connection opened again before the next statement (createAwsAdminDatabaseAdapter):
 * connecting, which has a limit of 5 s of its own and counts as one, and the three SETs of the
 * session (transaction, idle session and statement timeout). The statement timeout holds only once
 * the last of them ran; they read and write no table and are counted at the cap all the same.
 */
const RECONNECT_STATEMENTS = 4;

/**
 * One job of the consent projection at its longest, as the PostgreSQL adapter runs it: the first
 * write to a store that has no guard yet, where the answers of both writes that can go on without
 * one are lost. A connection lost at any other statement ends the job there. The metadata and the
 * account store are one database on AWS, over one connection.
 */
const CONSENT_JOB: Readonly<Record<string, number>> = Object.freeze({
  /** projectStatementConsentJobPage: the job taken, its targets set. */
  taken: 1,
  targets: 1,
  /** ensureStatementConsentTenantGuard: is the store being restored, its guard read, */
  restoreCheck: 1,
  guardRead: 1,
  /** none there: may one be made, it is made, */
  guardAllowed: 1,
  guardMade: 1,
  /** (its answer lost: the connection opened again) */
  reconnectAfterGuard: RECONNECT_STATEMENTS,
  /** and read back. */
  guardReadBack: 1,
  /** projectStatementConsentGeneration: the statement's guard read, */
  statementGuardRead: 1,
  /** the batch of its two writes, */
  begin: 1,
  update: 1,
  insert: 1,
  commit: 1,
  /** (the answer of COMMIT lost: ROLLBACK tried, the connection opened again) */
  rollback: 1,
  reconnectAfterCommit: RECONNECT_STATEMENTS,
  /** and the guard read back. */
  statementGuardReadBack: 1,
  /** projectStatementConsentJobPage: the store acknowledged, the job cleared. */
  acknowledged: 1,
  cleared: 1,
});
/** The statements of CONSENT_JOB: 24. */
export const AWS_ADMIN_TASK_CONSENT_JOB_STATEMENTS = total(CONSENT_JOB);

/**
 * From the start of the projection's call to its first job, at its longest: the cursor for the
 * round and for its first page, the tenants after it, none there: the cursor put back and read
 * again, the first tenants; the tenant's jobs.
 */
const STATEMENTS_BEFORE_CONSENT_JOB = 7;

/**
 * After the last job of a tick. The state database's pool closes a connection that was idle for
 * 10 s, so one is opened first (at most 5 s, counted as one; it runs no SET).
 */
const AFTER_CONSENT_JOB: Readonly<Record<string, number>> = Object.freeze({
  stateConnection: 1,
  cursor: 1,
  unitRecordCleared: 1,
  waitingStagesSaved: 1,
});

/** No consent job starts later: 840 − (24 + 4) statements = 840 − 193. */
const CONSENT_ITEMS_MS =
  840_000 - statementsMs(AWS_ADMIN_TASK_CONSENT_JOB_STATEMENTS + total(AFTER_CONSENT_JOB));

/**
 * After the start of leftover prune's last row, the row itself: its update, a state connection
 * (as in AFTER_CONSENT_JOB), the row cursor, the tenant cursor, the unit record cleared and the
 * waiting stages saved.
 */
const LEFTOVER_PRUNE_ROWS_MS = 840_000 - statementsMs(6);

/**
 * The first place of a tick: what the stage that has waited longest gets before every other stage.
 *
 * No order of fixed bounds serves every stage when statements are slow and work waits everywhere,
 * so the claim does not rest on the bounds. The state store holds the stages that wait, the
 * longest first (AWS_ADMIN_TASK_WAITING_KEY). A stage waits when a tick ended without a turn for
 * it: it did not start, or its time ran out before one unit. Each tick
 *
 * 1. takes the first of them and saves the others, then every remaining stage, then the taken one,
 *    before any stage runs: a tick that is cut leaves this, so the same stage is not first again
 *    and none is forgotten;
 * 2. runs the taken stage. Its time counts from the start of its call, so neither the statements
 *    before it nor any other stage can use it up;
 * 3. runs all stages in their usual order and bounds;
 * 4. saves the stages that still wait, in the same order.
 *
 * How long a stage can wait: a stage that begins to wait goes behind those already waiting, and
 * nothing ever goes in front of it. There are eight stages, so at most seven are ahead of it, each
 * tick takes one, and it is first at the latest in the eighth tick after: no stage is without a turn
 * for more than eight ticks in a row, whatever the backlogs, the statement times or the units that
 * are cut. That holds for each of prune, recovery, credential publication, routing, settlement, the
 * consent projection, the state sweep and platform maintenance.
 *
 * In practice fewer share it. With every statement at the cap and a backlog in every stage,
 * settlement has its turn at its usual place in every tick (while a publication is no longer than
 * planned) and routing in most (not after a deletion that ends just before 467). With statements
 * that are not slow, prune, recovery, routing and settlement have theirs in every tick, and the
 * other four share the first place.
 *
 * What it costs, at the cap: before the call at most 6 statements, 42 s (the unit record and the
 * waiting stages read, the waiting stages saved, a position of up to two reads, the unit record).
 * The call then starts no unit after its time below, and one unit and up to 4 statements follow (a
 * state connection, its cursor, a closing check, the clearing of the unit record). That ends before recovery's
 * planned end (467) for every stage, so routing and settlement keep the time of any other tick;
 * prune and recovery may lose theirs in that tick, and then wait. A tick writes the waiting stages twice.
 *
 * `slice`: no unit starts later. `firstJob`: until one unit was started, no unit starts later than
 * this instead (at least `slice`). Each holds the statements between the start of the call and its
 * first unit:
 * - prune 4: the tenant cursor, the tenants, the tenant's row cursor, its rows (28 s);
 * - recovery 2: the cursor, the page (14 s); with no deletion there, one more and the clean-up's 2;
 * - credential publication 1: the page (7 s);
 * - routing 4: the check for waiting rows and one lifecycle event (28 s);
 * - settlement 1: the cursor (7 s);
 * - consent projection 7: see STATEMENTS_BEFORE_CONSENT_JOB (49 s);
 * - state sweep: a unit is one page of every kind, so its last page: the page of codes (13 statements
 *   and the 10 s of its settlement) and five kinds before the last (18 statements and 10 s: 134 s);
 * - platform maintenance 1: where its rotation stands (7 s, with 7 s kept free at the end).
 */
export const AWS_ADMIN_TASK_FIRST_PLACE_MS: Readonly<
  Record<AwsAdminTaskStage, Readonly<{ slice: number; firstJob?: number }>>
> = Object.freeze({
  prune: { slice: 60_000 },
  recovery: { slice: 50_000 },
  'credential-publication': { slice: 25_000 },
  routing: { slice: 60_000 },
  settlement: { slice: 25_000 },
  'consent-projection': { slice: 25_000, firstJob: statementsMs(STATEMENTS_BEFORE_CONSENT_JOB) },
  'state-sweep': { slice: 25_000, firstJob: statementsMs(18) + 10_000 },
  'platform-maintenance': { slice: 25_000 },
});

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
 * it ends before 840. Where a stage is left without a turn all the same, it waits for the first
 * place of a later tick (AWS_ADMIN_TASK_FIRST_PLACE_MS); these bounds alone promise none.
 *
 * W_pub is the plan, not the count: a publication of a new account with one identifier is 44
 * statements (BEGIN and COMMIT included), and each further identifier adds 13. With every statement
 * at the cap a publication started just before 495 can therefore end after 736; settlement then has
 * no turn in that tick, and waits for the first place.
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
  /**
   * Consent projection has no reserved time: it runs in what the state sweep leaves, for at most
   * its slice, and waits for the first place of a later tick when that left it no time for a job.
   *
   * No job of the slice starts after 840 less one job (CONSENT_JOB, 24 statements) and what follows
   * it (AFTER_CONSENT_JOB, 4): 28 × 6.875 = 192.5, rounded up to 193 s. The slice starts only before
   * that less the statements before its first job (7, 49 s). With the tick starting 45 s late behind
   * tenant provisioning, the last job and its bookkeeping end by 885, before the function's 900 s.
   */
  consentProjectionSlice: 60_000,
  consentProjectionStart: CONSENT_ITEMS_MS - statementsMs(STATEMENTS_BEFORE_CONSENT_JOB),
  consentProjectionItems: CONSENT_ITEMS_MS,
  /** Leftover recovery: no item starts after 840 − W_recovery. */
  leftoverRecoveryItems: 489_000,
  /**
   * Leftover prune: no row starts after 840 − 42 s (6 statements, see LEFTOVER_PRUNE_ROWS_MS), no
   * page after that less 28 s (the tenant cursor, the tenants, the row cursor, the rows).
   */
  leftoverPrunePage: LEFTOVER_PRUNE_ROWS_MS - statementsMs(4),
  leftoverPruneRows: LEFTOVER_PRUNE_ROWS_MS,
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
  /**
   * Platform maintenance: audit log drain, S3 Iceberg export + hot DB delete, cold TTL retention,
   * snapshot GC, subject erasure, admin notice delivery/retention, and expired Admin/Core/PII/Control
   * row sweeps. Runs after state-sweep in leftover time before the 840 s tick end, and waits for the
   * first place of a later tick whenever earlier backlogs prevent it from starting before
   * `platformMaintenanceStart`.
   */
  platformMaintenanceStart: 790_000,
  platformMaintenanceItems: 825_000,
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
/** Multi-tenant platform maintenance active-tenant resume cursor. */
export const AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY =
  'platform-maintenance:tenant-cursor';
/** Sub-stage rotation cursor within platform-maintenance so 60 s priority windows reach every sub-stage. */
export const AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY =
  'platform-maintenance:substage-rotation';
/** The stages that wait for a turn, the longest first, comma-separated (empty: none waits). */
export const AWS_ADMIN_TASK_WAITING_KEY = 'admin_task_waiting';
const PRUNE_TENANT_PAGE_LIMIT = 25;
const PROVISIONING_FIRST_CHANCE_BUDGET_MS = 30_000;
const ADMIN_SWEEP_BATCH_LIMIT = 200;
const AWS_LOG_ICEBERG_EXTRA_EXPORT_MAX_BATCHES = 63;
const AWS_LOG_ICEBERG_EXTRA_EXPORT_BUDGET_MS = 25_000;
const CORE_SWEEP_BATCH_LIMIT = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AwsAdminTaskStage =
  | 'prune'
  | 'recovery'
  | 'credential-publication'
  | 'routing'
  | 'settlement'
  | 'consent-projection'
  | 'state-sweep'
  | 'platform-maintenance';

/** Optional runtime-supplied hooks for the AWS platform-maintenance stage. */
export interface AwsAdminTaskPlatformMaintenanceHooks {
  /** Dedicated `<family>_maintenance` environment for scheduled sweeps, isolated from writer roles. */
  env?: Env;
  /** Drains staged PostgreSQL runtime audit rows (`authrim_aws_audit_events`) into `log_iceberg_records`. */
  drainAuditEvents?: (input: {
    env: Env;
    deadlineMs: number;
    clock: () => number;
  }) => Promise<{ drained: number; more: boolean }>;
  /** Registers missing `log_iceberg_retention` scope rows in `admin_jobs` for deferred serving log writes. */
  registerRetentionScopes?: (input: {
    env: Env;
    deadlineMs: number;
    clock: () => number;
  }) => Promise<{ registered: number; more: boolean }>;
  /** Prunes completed or expired backup mutation permits from `control_backup_boundaries`. */
  pruneControlPermits?: (nowMs: number) => Promise<number>;
  /** Removes external sign-in states past their use, one bounded page. */
  pruneExternalSignInStates?: (nowMs: number) => Promise<number>;
}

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
  /** Absent where the Admin API does not write consent statements: the stage is then not run. */
  'consent-projection'?(input: {
    deadlineMs: number;
    clock: () => number;
    /** The deadline until a job was tried (`deadlineMs` when not given). */
    firstJobDeadlineMs?: number;
  }): Promise<AwsAdminTaskStageRun>;
  /** Absent where the tick has no state sweep: the stage is then not run. */
  'state-sweep'?(input: {
    deadlineMs: number;
    clock: () => number;
    /** The deadline of the first page of every kind (`deadlineMs` when not given). */
    firstJobDeadlineMs?: number;
  }): Promise<AwsAdminTaskStageRun>;
  /** Absent unless platform maintenance hooks are configured: runs shared scheduled maintenance. */
  'platform-maintenance'?(input: {
    deadlineMs: number;
    clock: () => number;
  }): Promise<AwsAdminTaskStageRun>;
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
  /** Optional runtime hooks enabling shared platform maintenance and S3 Iceberg log offload. */
  platformMaintenance?: AwsAdminTaskPlatformMaintenanceHooks;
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
  'consent-projection': AwsAdminTaskStageResult;
  'state-sweep': AwsAdminTaskStageResult;
  'platform-maintenance': AwsAdminTaskStageResult;
  /** Units found again where the previous tick had left them unfinished. */
  unfinished_repeats: number;
  /**
   * The stages this tick does not have, so their zero counts are not read as a stage that ran and
   * found nothing to do.
   */
  absent_stages: AwsAdminTaskStage[];
  /** The stage that took the first place of this tick; null when none was waiting. */
  first_stage: AwsAdminTaskStage | null;
  /** The stages still waiting for a turn, the longest first: the next tick takes the first. */
  waiting_stages: AwsAdminTaskStage[];
  /**
   * Whether that list was saved. When it was not, the store still holds the list saved at the
   * start of the tick (or an older one), and the next tick follows that one instead.
   */
  waiting_stages_saved: boolean;
}

/** The stages in the order of a tick. */
const TICK_ORDER = [
  'prune',
  'recovery',
  'credential-publication',
  'routing',
  'settlement',
  'state-sweep',
  'consent-projection',
  'platform-maintenance',
] as const satisfies readonly AwsAdminTaskStage[];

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
  /** The deadline of the first page of every kind (`deadlineMs` when not given). */
  firstRoundDeadlineMs?: number;
  clock: () => number;
}): Promise<AwsAdminTaskStageRun> {
  let deadlineMs = input.firstRoundDeadlineMs ?? input.deadlineMs;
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
      if (input.clock() >= deadlineMs) return finish(true);
      try {
        const swept = await input.sweep.expiredCodes({
          limit: AWS_ADMIN_TASK_STATE_SWEEP_CODE_LIMIT,
          budgetMs: Math.max(
            0,
            Math.min(STATE_SWEEP_SETTLEMENT_BUDGET_MS, deadlineMs - input.clock())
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
      if (input.clock() >= deadlineMs) return finish(true);
      try {
        const removed = await input.sweep[kind](AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT);
        units += removed;
        rows.set(kind, removed >= AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT);
      } catch {
        pageFailed(failure);
        rows.set(kind, false);
      }
    }
    deadlineMs = input.deadlineMs;
  }
  return finish(false);
}

/**
 * Runs one bounded pass of the shared scheduled platform maintenance jobs on AWS:
 *
 * 1. Drains staged PostgreSQL runtime audit rows (`authrim_aws_audit_events`) into `log_iceberg_records`;
 * 2. Registers deferred retention scopes and runs `runLogIcebergScheduledMaintenance` under
 *    `runTrackedMaintenanceTask('audit_retention')` (S3 Iceberg export + hot PostgreSQL deletion
 *    past `dbRetentionDays`, cold TTL retention, snapshot GC, subject erasure, or hot-only expiry);
 * 3. Runs Admin database maintenance: replay idempotency sweeps, admin notice delivery (SES/Slack)
 *    and retention, and bounded cleanup of expired `admin_sessions`, `admin_idempotency_records`,
 *    `admin_setup_tokens`, and terminal `admin_invitations`;
 * 4. Runs tenant-scoped Core & PII maintenance over one page of active tenants: expired flow
 *    interactions, password reset tokens, idempotency keys, Native SSO device secrets, SAML
 *    certificate expiry notices, deleted-user PII tombstones, and compliance report expiry;
 * 5. Prunes completed or expired backup mutation permits from `control_backup_boundaries`.
 *
 * Every substep is isolated: a failure in one records its error code and lets the remaining
 * substeps proceed.
 */
export async function runAwsScheduledPlatformMaintenance(input: {
  env: Env;
  tenantId: string;
  state: AwsAdminTaskStateStore;
  log: AwsAdminTaskLogger;
  deadlineMs: number;
  clock: () => number;
  hooks?: AwsAdminTaskPlatformMaintenanceHooks;
}): Promise<AwsAdminTaskStageRun> {
  const { env, tenantId, state, log, deadlineMs, clock, hooks } = input;
  let units = 0;
  let failed = 0;
  let more = false;
  let firstError: string | undefined;
  const coveredEnv = withTenantBackupBackgroundMutation(env);
  const recordFailure = (fallbackCode: string, error?: unknown) => {
    if (isTenantBackupMutationDeferred(error)) {
      more = true;
      return;
    }
    failed += 1;
    const code =
      error instanceof Error && SAFE_ERROR.test(error.message) ? error.message : fallbackCode;
    firstError ??= code;
  };
  const runCovered = async <T>(
    scope: TenantBackupMutationCoverage,
    fallbackCode: string,
    fn: (scopedEnv: Env) => Promise<T>
  ): Promise<{ ok: true; value: T } | { ok: false; deferred: boolean }> => {
    try {
      const value = await runTenantBackupCoveredEffect(coveredEnv, scope, () =>
        fn(withTenantBackupMutationCoverage(coveredEnv, scope))
      );
      return { ok: true, value };
    } catch (error) {
      if (isTenantBackupMutationDeferred(error)) {
        more = true;
        return { ok: false, deferred: true };
      }
      recordFailure(fallbackCode, error);
      return { ok: false, deferred: false };
    }
  };
  const finish = (): AwsAdminTaskStageRun => ({
    units,
    failed,
    more,
    ...(firstError !== undefined ? { error: firstError } : {}),
  });

  const entryClockMs = clock();
  if (entryClockMs >= deadlineMs) {
    more = true;
    return finish();
  }
  // Reserve one PostgreSQL statement-timeout margin (7 s > 6.875 s cap) on production slices (>= 20 s)
  // so no statement initiated near the end of a priority slice can overrun `deadlineMs`.
  const statementHeadroomMs = deadlineMs - entryClockMs >= 20_000 ? 7_000 : 0;
  const effectiveDeadlineMs = deadlineMs - statementHeadroomMs;

  // 1. Drain staged runtime audit rows into the shared log store (`core.event_log`).
  const runAuditDrainSubstage = async (): Promise<void> => {
    const drainHook = hooks?.drainAuditEvents;
    if (!drainHook || clock() >= effectiveDeadlineMs) return;
    const drained = await runCovered(
      { environment: true },
      'audit_staging_drain_failed',
      (scoped) =>
        drainHook({
          env: scoped,
          deadlineMs: Math.min(effectiveDeadlineMs, clock() + 30_000),
          clock,
        })
    );
    if (drained.ok) {
      units += drained.value.drained;
      more ||= drained.value.more;
    }
  };

  // 2. Log Iceberg S3 export, hot DB retention deletion, cold TTL retention, snapshot GC & erasure.
  const runLogIcebergSubstage = async (): Promise<void> => {
    const registerScopesHook = hooks?.registerRetentionScopes;
    if (registerScopesHook && clock() < effectiveDeadlineMs) {
      const registered = await runCovered(
        { environment: true },
        'log_iceberg_scope_registration_failed',
        (scoped) =>
          registerScopesHook({
            env: scoped,
            deadlineMs: Math.min(effectiveDeadlineMs, clock() + 5_000),
            clock,
          })
      );
      if (registered.ok) {
        units += registered.value.registered;
        more ||= registered.value.more;
      }
    }
    if (
      coveredEnv.DB_ADMIN &&
      coveredEnv.AUTHRIM_CONFIG &&
      coveredEnv.LOG_ARCHIVE_WRITER &&
      clock() < effectiveDeadlineMs
    ) {
      try {
        const auditRetentionOutcome = await runTrackedMaintenanceTask(
          coveredEnv,
          'audit_retention',
          async () => {
            const reserveMs = effectiveDeadlineMs - clock() > 10_000 ? 5_000 : 0;
            const logMaintenanceBudgetCapMs = effectiveDeadlineMs - reserveMs;
            const logMaintenanceDeadlineMs = Math.min(logMaintenanceBudgetCapMs, clock() + 35_000);
            const maintenance = await runLogIcebergScheduledMaintenance(
              { cron: '* * * * *', scheduledTime: Math.floor(clock() / 60_000) * 60_000 },
              coveredEnv,
              { deadlineMs: logMaintenanceDeadlineMs, clock }
            );
            if (maintenance.ran) units += 1;
            if (clock() >= logMaintenanceDeadlineMs) {
              more = true;
            }
            let extraExportBatches = 0;
            let extraExportMoved = 0;
            const icebergConfig = resolveLogIcebergConfig(coveredEnv);
            if (
              maintenance.ran &&
              maintenance.mode === 'scheduled' &&
              !icebergConfig.hotOnly &&
              !icebergConfig.localStagingOnly
            ) {
              // EventBridge Scheduler ticks every 15 minutes (`rate(15 minutes)`), whereas Cloudflare
              // cron runs every minute. Drain additional ready 100-row batches within a bounded time
              // budget (up to 64 total batches = 6,400 rows per tick) while leaving headroom for the
              // remaining Admin/Core/PII/Control sweeps.
              const burstDeadlineMs = Math.min(
                logMaintenanceBudgetCapMs,
                clock() + AWS_LOG_ICEBERG_EXTRA_EXPORT_BUDGET_MS
              );
              while (
                extraExportBatches < AWS_LOG_ICEBERG_EXTRA_EXPORT_MAX_BATCHES &&
                clock() < burstDeadlineMs
              ) {
                try {
                  const batch = await runLogIcebergExport(coveredEnv, {
                    deadlineMs: burstDeadlineMs,
                    clock,
                  });
                  if (!batch.leased || batch.moved <= 0) break;
                  extraExportBatches += 1;
                  extraExportMoved += batch.moved;
                  units += 1;
                } catch (exportError) {
                  if (isTenantBackupMutationDeferred(exportError)) {
                    more = true;
                    break;
                  }
                  throw exportError;
                }
              }
              if (
                extraExportBatches >= AWS_LOG_ICEBERG_EXTRA_EXPORT_MAX_BATCHES ||
                (extraExportMoved > 0 && clock() >= burstDeadlineMs)
              ) {
                more = true;
              }
            }
            return {
              ...maintenance,
              ...(extraExportBatches > 0 ? { extraExportBatches, extraExportMoved } : {}),
            };
          },
          log
        );
        if (auditRetentionOutcome.status === 'failed') {
          recordFailure(auditRetentionOutcome.errorCode ?? 'log_iceberg_maintenance_failed');
        }
      } catch (error) {
        recordFailure('log_iceberg_maintenance_failed', error);
      }
    }
  };

  // 3. Admin database maintenance sweeps and notice delivery/retention.
  const runAdminSweepsSubstage = async (): Promise<void> => {
    if (!coveredEnv.DB_ADMIN || clock() >= effectiveDeadlineMs) return;
    await runCovered({ environment: true }, 'admin_table_sweep_failed', async (scoped) => {
      if (clock() < effectiveDeadlineMs) {
        try {
          units += await sweepExpiredBulkApplyRecords(scoped, { now: clock() });
        } catch (error) {
          recordFailure('bulk_apply_replay_sweep_failed', error);
        }
      }
      if (clock() < effectiveDeadlineMs) {
        try {
          units += await sweepExpiredMappingSetSaveRecords(scoped, { now: clock() });
        } catch (error) {
          recordFailure('mapping_set_replay_sweep_failed', error);
        }
      }
      if (clock() < effectiveDeadlineMs) {
        try {
          await processScheduledAdminNoticeDelivery(scoped, log, clock(), {
            deadlineMs: Math.min(effectiveDeadlineMs, clock() + 15_000),
            clock,
          });
        } catch (error) {
          recordFailure('admin_notice_delivery_failed', error);
        }
      }
      if (clock() < effectiveDeadlineMs) {
        try {
          const purged = await processScheduledAdminNoticeRetention(scoped, log, clock(), {
            deadlineMs: effectiveDeadlineMs,
            clock,
          });
          units += purged?.deleted ?? 0;
        } catch (error) {
          recordFailure('admin_notice_retention_failed', error);
        }
      }
      if (clock() >= effectiveDeadlineMs) {
        more = true;
        return;
      }
      const adminDb = requireDedicatedAdminDatabaseAdapter(scoped, 'aws-admin-maintenance');
      const sessions = await adminDb.execute(
        `DELETE FROM admin_sessions
          WHERE id IN (
            SELECT id FROM admin_sessions WHERE expires_at <= ? LIMIT ?
          )`,
        [clock(), ADMIN_SWEEP_BATCH_LIMIT]
      );
      units += sessions.rowsAffected ?? 0;
      if ((sessions.rowsAffected ?? 0) >= ADMIN_SWEEP_BATCH_LIMIT) more = true;

      if (clock() >= effectiveDeadlineMs) {
        more = true;
        return;
      }
      const replays = await adminDb.execute(
        `DELETE FROM admin_idempotency_records
          WHERE id IN (
            SELECT id FROM admin_idempotency_records WHERE expires_at <= ? LIMIT ?
          )`,
        [clock(), ADMIN_SWEEP_BATCH_LIMIT]
      );
      units += replays.rowsAffected ?? 0;
      if ((replays.rowsAffected ?? 0) >= ADMIN_SWEEP_BATCH_LIMIT) more = true;

      if (clock() >= effectiveDeadlineMs) {
        more = true;
        return;
      }
      const setupTokens = await adminDb.execute(
        `DELETE FROM admin_setup_tokens
          WHERE id IN (
            SELECT id FROM admin_setup_tokens
             WHERE status <> 'used' AND expires_at < ?
             LIMIT ?
          )`,
        [clock() - 7 * DAY_MS, ADMIN_SWEEP_BATCH_LIMIT]
      );
      units += setupTokens.rowsAffected ?? 0;

      if (clock() >= effectiveDeadlineMs) {
        more = true;
        return;
      }
      // Keep expired `pending` invitations untouched for 30 days so `POST /api/admin/admin-invitations/:id/resend`
      // (`WHERE status = 'pending'`) can revive them identically to Cloudflare; purge abandoned
      // unaccepted (`pending` / `expired` / `revoked`) rows only after 30 days past `expires_at`.
      const purgedInvites = await adminDb.execute(
        `DELETE FROM admin_invitations
          WHERE id IN (
            SELECT id FROM admin_invitations
             WHERE status IN ('pending', 'expired', 'revoked') AND expires_at < ?
             LIMIT ?
          )`,
        [clock() - 30 * DAY_MS, ADMIN_SWEEP_BATCH_LIMIT]
      );
      units += purgedInvites.rowsAffected ?? 0;
    });
  };

  // 4. Tenant-scoped Core & PII maintenance over one bounded page of active tenants.
  const runTenantCorePiiSubstage = async (): Promise<void> => {
    if (!coveredEnv.DB || clock() >= effectiveDeadlineMs) return;
    try {
      const multiTenant = Boolean(coveredEnv.BASE_DOMAIN?.trim());
      const coreRoot = ensureDatabaseAdapter(coveredEnv.DB, 'aws-platform-maintenance-core');
      const resumeFrom = multiTenant
        ? ((await state.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY)) ?? '')
        : '';
      let tenantIds: string[];
      if (!multiTenant) {
        tenantIds = [tenantId];
      } else {
        const exclusive = resumeFrom.startsWith('>');
        const bound = exclusive ? resumeFrom.slice(1) : resumeFrom;
        const rows = await coreRoot.query<{ id: string }>(
          `SELECT id FROM tenants
            WHERE lifecycle_state = 'active' AND ${exclusive ? 'id > ?' : 'id >= ?'}
            ORDER BY id ASC
            LIMIT ${PRUNE_TENANT_PAGE_LIMIT}`,
          [bound]
        );
        tenantIds = rows.map((row) => row.id).filter((id) => isValidTenantIdentifier(id));
      }

      if (multiTenant && tenantIds.length === 0 && resumeFrom !== '') {
        await state.put(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY, '');
        more = true;
      } else if (tenantIds.length > 0) {
        const resolver = accountStoreResolverFromEnv(coveredEnv);
        const coreLogger = createLogger().module('AWS-PLATFORM-MAINTENANCE');
        let visitedTenants = 0;
        const nativeSso =
          clock() < effectiveDeadlineMs
            ? await isNativeSSOEnabled(coveredEnv).catch(() => false)
            : false;
        for (const activeTenantId of tenantIds) {
          if (clock() >= effectiveDeadlineMs) break;
          let adapters: Array<{ adapter: DatabaseAdapter; bindingRef: string }> = [
            { adapter: coreRoot, bindingRef: 'DB' },
          ];
          if (coveredEnv.ACCOUNT_STORES) {
            const resolved = await resolver
              .activeSources(activeTenantId, 'tenant_core/users')
              .catch(() => []);
            if (resolved.length > 0) {
              adapters = resolved.map((source) => ({
                adapter: ensureDatabaseAdapter(
                  source.store,
                  `aws-platform-maintenance:${source.bindingRef}`
                ),
                bindingRef: source.bindingRef,
              }));
            }
          }
          if (clock() >= effectiveDeadlineMs) break;
          const target: RetentionMaintenanceTarget = { tenantId: activeTenantId, adapters };
          const tenantRun = await runCovered(
            { tenantId: activeTenantId },
            'tenant_core_sweep_failed',
            async (scoped) => {
              for (const { adapter } of adapters) {
                if (clock() >= effectiveDeadlineMs) {
                  return { completedTenant: false };
                }
                try {
                  units += await expireFlowInteractions(
                    adapter,
                    activeTenantId,
                    Math.floor(clock() / 1000)
                  );
                } catch (error) {
                  recordFailure('flow_interaction_cleanup_failed', error);
                }
                if (clock() >= effectiveDeadlineMs) {
                  return { completedTenant: false };
                }
                try {
                  const resetTokens = await adapter.execute(
                    `DELETE FROM password_reset_tokens
                      WHERE id IN (
                        SELECT id FROM password_reset_tokens
                         WHERE tenant_id = ? AND (expires_at < ? OR used = 1)
                         LIMIT ?
                      )`,
                    [activeTenantId, Math.floor(clock() / 1000), CORE_SWEEP_BATCH_LIMIT]
                  );
                  units += resetTokens.rowsAffected ?? 0;
                  if ((resetTokens.rowsAffected ?? 0) >= CORE_SWEEP_BATCH_LIMIT) more = true;
                } catch (error) {
                  recordFailure('password_reset_token_cleanup_failed', error);
                }
                if (clock() >= effectiveDeadlineMs) {
                  return { completedTenant: false };
                }
                try {
                  const nowSec = Math.floor(clock() / 1000);
                  const idempotency = await adapter.execute(
                    `DELETE FROM idempotency_records
                      WHERE id IN (
                        SELECT id FROM idempotency_records
                         WHERE tenant_id = ? AND ${EXPIRED_IDEMPOTENCY_KEYS_CONDITION}
                         LIMIT ?
                      )`,
                    [
                      activeTenantId,
                      nowSec,
                      nowSec - IDEMPOTENCY_RESERVATION_RETENTION_SECONDS,
                      CORE_SWEEP_BATCH_LIMIT,
                    ]
                  );
                  units += idempotency.rowsAffected ?? 0;
                  if ((idempotency.rowsAffected ?? 0) >= CORE_SWEEP_BATCH_LIMIT) more = true;
                } catch (error) {
                  recordFailure('core_idempotency_cleanup_failed', error);
                }
                if (nativeSso) {
                  if (clock() >= effectiveDeadlineMs) {
                    return { completedTenant: false };
                  }
                  try {
                    units += await new DeviceSecretRepository(
                      adapter,
                      activeTenantId
                    ).cleanupExpired();
                  } catch (error) {
                    recordFailure('device_secret_cleanup_failed', error);
                  }
                }
              }

              // Do not advance visitedTenants past activeTenantId until retention & SAML
              // certificate checks for activeTenantId have also run under this tenant permit.
              if (clock() >= effectiveDeadlineMs) {
                return { completedTenant: false };
              }
              if (scoped.DB_ADMIN && scoped.AUTHRIM_CONFIG) {
                try {
                  const retentionOutcome = await runRetentionMaintenance(
                    scoped,
                    [target],
                    coreLogger,
                    { deadlineMs: effectiveDeadlineMs, clock }
                  );
                  if (retentionOutcome.failed > 0) {
                    recordFailure(
                      retentionOutcome.firstErrorCode ?? 'retention_maintenance_failed'
                    );
                  }
                } catch (error) {
                  recordFailure('retention_maintenance_failed', error);
                }
              }
              if (clock() >= effectiveDeadlineMs) {
                return { completedTenant: false };
              }
              if (scoped.DB_ADMIN) {
                try {
                  await processScheduledSamlCertificateNotices(
                    scoped,
                    [target],
                    coreLogger,
                    clock(),
                    { deadlineMs: effectiveDeadlineMs, clock }
                  );
                } catch (error) {
                  recordFailure('saml_certificate_notice_failed', error);
                }
              }
              return { completedTenant: clock() < effectiveDeadlineMs };
            }
          );

          if (tenantRun.ok && !tenantRun.value.completedTenant) {
            break;
          }
          visitedTenants += 1;
        }

        if (multiTenant) {
          if (visitedTenants < tenantIds.length) {
            const nextTenant = tenantIds[visitedTenants];
            if (nextTenant) {
              await state.put(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY, nextTenant);
            }
            more = true;
          } else if (tenantIds.length >= PRUNE_TENANT_PAGE_LIMIT) {
            const last = tenantIds[tenantIds.length - 1];
            await state.put(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY, `>${last}`);
            more = true;
          } else if (resumeFrom !== '') {
            await state.put(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY, '');
          }
        } else if (visitedTenants < tenantIds.length) {
          more = true;
        }
      }
    } catch (error) {
      recordFailure('tenant_maintenance_failed', error);
    }
  };

  // 5. Control backup mutation permit cleanup.
  const runControlPermitsSubstage = async (): Promise<void> => {
    if (!hooks?.pruneControlPermits || clock() >= effectiveDeadlineMs) return;
    try {
      units += await hooks.pruneControlPermits(clock());
    } catch (error) {
      recordFailure('control_permit_cleanup_failed', error);
    }
  };

  // 6. External sign-in state cleanup.
  const runExternalSignInStatesSubstage = async (): Promise<void> => {
    if (!hooks?.pruneExternalSignInStates || clock() >= effectiveDeadlineMs) return;
    try {
      units += await hooks.pruneExternalSignInStates(clock());
    } catch (error) {
      recordFailure('external_sign_in_state_cleanup_failed', error);
    }
  };

  const substages: ReadonlyArray<() => Promise<void>> = [
    runAuditDrainSubstage,
    runLogIcebergSubstage,
    runAdminSweepsSubstage,
    runTenantCorePiiSubstage,
    runControlPermitsSubstage,
    runExternalSignInStatesSubstage,
  ];
  const rawSubstage =
    (await state.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY).catch(() => null)) ?? '';
  const parsedSubstage = Number.parseInt(rawSubstage, 10);
  const startSubstage =
    Number.isInteger(parsedSubstage) && parsedSubstage >= 0 ? parsedSubstage % substages.length : 0;
  let completedBeforeDeadline = 0;
  let cutByDeadline = false;

  try {
    for (let offset = 0; offset < substages.length; offset += 1) {
      if (clock() >= effectiveDeadlineMs) {
        more = true;
        cutByDeadline = true;
        break;
      }
      const runSubstage = substages[(startSubstage + offset) % substages.length];
      if (runSubstage) {
        await runSubstage();
      }
      if (clock() >= effectiveDeadlineMs) {
        more = true;
        cutByDeadline = true;
        break;
      }
      completedBeforeDeadline += 1;
    }
  } finally {
    const nextSubstageValue = cutByDeadline
      ? String((startSubstage + Math.max(1, completedBeforeDeadline)) % substages.length)
      : '';
    if (nextSubstageValue !== rawSubstage) {
      await state
        .put(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY, nextSubstageValue)
        .catch(() => {
          log.warn('admin_task_platform_substage_cursor_not_saved', {});
        });
    }
  }

  return finish();
}

/** The production stages over the admin Env (spec 7.3). */
export function createAwsAdminTaskStages(input: {
  env: Env;
  tenantId: string;
  state: AwsAdminTaskStateStore;
  log: AwsAdminTaskLogger;
  stateSweep?: AwsAdminTaskStateSweep;
  platformMaintenance?: AwsAdminTaskPlatformMaintenanceHooks;
}): AwsAdminTaskUserStages {
  const { env, tenantId, state, log, stateSweep, platformMaintenance } = input;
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
    // Only the profile that serves tenants writes consent statements and holds the rights for it.
    ...(multiTenant
      ? {
          async 'consent-projection'({
            deadlineMs,
            clock,
            firstJobDeadlineMs,
          }: {
            deadlineMs: number;
            clock: () => number;
            firstJobDeadlineMs?: number;
          }) {
            return projectConsentStatementsUntil({
              env: taskEnv,
              state,
              log,
              deadlineMs,
              firstJobDeadlineMs,
              clock,
            });
          },
        }
      : {}),
    ...(stateSweep
      ? {
          async 'state-sweep'({
            deadlineMs,
            clock,
            firstJobDeadlineMs,
          }: {
            deadlineMs: number;
            clock: () => number;
            firstJobDeadlineMs?: number;
          }) {
            return sweepExpiredStateUntil({
              sweep: stateSweep,
              deadlineMs,
              firstRoundDeadlineMs: firstJobDeadlineMs,
              clock,
            });
          },
        }
      : {}),
    ...(platformMaintenance
      ? {
          async 'platform-maintenance'({
            deadlineMs,
            clock,
          }: {
            deadlineMs: number;
            clock: () => number;
          }) {
            return runAwsScheduledPlatformMaintenance({
              env: platformMaintenance.env ?? taskEnv,
              tenantId,
              state,
              log,
              deadlineMs,
              clock,
              hooks: platformMaintenance,
            });
          },
        }
      : {}),
    async position(stage) {
      if (stage === 'platform-maintenance') {
        const substage = (await state.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY)) ?? '';
        const tenant =
          (await state.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY)) ?? '';
        return substage ? `${substage}\u0000${tenant}` : tenant;
      }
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
      if (stage === 'consent-projection')
        return (await state.get(AWS_ADMIN_TASK_CONSENT_PROJECTION_CURSOR_KEY)) ?? '';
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
        ...(input.platformMaintenance ? { platformMaintenance: input.platformMaintenance } : {}),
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

/** The stages of a tick that has the state sweep and no user writes: the sweep (and optional platform maintenance). */
export function createAwsAdminTaskStateSweepStages(
  stateSweep: AwsAdminTaskStateSweep,
  platform?: {
    env: Env;
    tenantId: string;
    state: AwsAdminTaskStateStore;
    log: AwsAdminTaskLogger;
    hooks: AwsAdminTaskPlatformMaintenanceHooks;
  }
): AwsAdminTaskStages {
  return {
    'state-sweep': ({ deadlineMs, clock, firstJobDeadlineMs }) =>
      sweepExpiredStateUntil({
        sweep: stateSweep,
        deadlineMs,
        firstRoundDeadlineMs: firstJobDeadlineMs,
        clock,
      }),
    ...(platform
      ? {
          'platform-maintenance': ({
            deadlineMs,
            clock,
          }: {
            deadlineMs: number;
            clock: () => number;
          }) =>
            runAwsScheduledPlatformMaintenance({
              env: platform.hooks.env ?? platform.env,
              tenantId: platform.tenantId,
              state: platform.state,
              log: platform.log,
              deadlineMs,
              clock,
              hooks: platform.hooks,
            }),
        }
      : {}),
    // The expired state has no cursor of its own: the stage is the unit's position.
    position: async (stage) => {
      if (stage !== 'platform-maintenance' || !platform) return '';
      const substage =
        (await platform.state.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY)) ?? '';
      const tenant =
        (await platform.state.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY)) ?? '';
      return substage ? `${substage}\u0000${tenant}` : tenant;
    },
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
    env?: Env;
  }
): Promise<AwsAdminTaskTickResult> {
  return runTick(
    input,
    createAwsAdminTaskStateSweepStages(
      input.stateSweep,
      input.env && input.platformMaintenance
        ? {
            env: input.env,
            tenantId: input.tenantId,
            state: input.state,
            log: input.log,
            hooks: input.platformMaintenance,
          }
        : undefined
    )
  );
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
    'consent-projection': { units: 0, failed: 0, skipped_for_time: false },
    'state-sweep': { units: 0, failed: 0, skipped_for_time: false },
    'platform-maintenance': { units: 0, failed: 0, skipped_for_time: false },
    unfinished_repeats: 0,
    absent_stages: TICK_ORDER.filter((stage) => typeof stages[stage] !== 'function'),
    first_stage: null,
    waiting_stages: [],
    waiting_stages_saved: false,
  };
  // The unit the previous tick left unfinished, if it was killed inside one. Matched at most
  // once per tick: a stage called again in the same tick is this tick's own progress.
  const [unfinished, waitingValue] = await Promise.all(
    [AWS_ADMIN_TASK_UNIT_KEY, AWS_ADMIN_TASK_WAITING_KEY].map((key) =>
      input.state.get(key).catch(() => null)
    )
  );
  let left = unfinished ?? null;
  /** The stages that had their turn in this tick: one unit at least, or nothing to do, or failed. */
  const hadTurn = new Set<AwsAdminTaskStage>();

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
    startBeforeMs = deadlineMs,
    firstPlace?: Readonly<{ slice: number; firstJob?: number }>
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
      // In the first place the time counts from here, not from the tick's start.
      const callAt = clock();
      const untilMs = firstPlace ? callAt + firstPlace.slice : deadlineMs;
      const run = await call({
        deadlineMs: untilMs,
        clock,
        ...(firstPlace?.firstJob ? { firstJobDeadlineMs: callAt + firstPlace.firstJob } : {}),
      });
      stageResult.units += run.units;
      stageResult.failed += run.failed;
      if (run.error !== undefined) {
        // A part of the stage failed and the rest ran: reported as the stage's error all the same.
        stageResult.error ??= run.error;
        input.log.error('admin_task_stage_failed', { stage, code: run.error });
      }
      // Work left when the time is up: the stage was cut short for time.
      stageResult.skipped_for_time = run.more && clock() >= untilMs;
      if (!stageResult.skipped_for_time || run.units + run.failed > 0) hadTurn.add(stage);
      return run;
    } catch (error) {
      hadTurn.add(stage);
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
  const served = TICK_ORDER.filter((stage) => typeof stages[stage] === 'function');
  // The stage that has waited longest goes first; see AWS_ADMIN_TASK_FIRST_PLACE_MS. What is saved
  // before it runs holds for a tick that is cut: every stage waits, the one taken here last.
  const waiting = (waitingValue ?? '')
    .split(',')
    .flatMap((name) => served.filter((stage) => stage === name));
  const first = waiting[0];
  result.first_stage = first ?? null;
  const turns = [
    ...new Set([...waiting, ...served].filter((stage) => stage !== first)),
    ...(first ? [first] : []),
  ];
  /** Whether the list was saved: an unsaved one leaves what the store held before. */
  const saveWaiting = (value: readonly AwsAdminTaskStage[]) =>
    input.state.put(AWS_ADMIN_TASK_WAITING_KEY, value.join(',')).then(
      () => true,
      () => {
        input.log.warn('admin_task_waiting_stages_not_saved', {});
        return false;
      }
    );
  await saveWaiting(turns);
  const firstRun = first
    ? await run(first, Infinity, Infinity, AWS_ADMIN_TASK_FIRST_PLACE_MS[first])
    : null;
  /** Whether a stage runs at its usual place: not when its first place left nothing, or failed. */
  const usual = (stage: AwsAdminTaskStage) => stage !== first || (firstRun?.more ?? false);

  // First chance of each stage, in order.
  const pruned = usual('prune') ? await run('prune', at(bounds.pruneRows)) : null;
  const recovered = usual('recovery') ? await run('recovery', at(bounds.recoveryItems)) : null;
  // Only in the time recovery left before routing's start (no reserved time of its own).
  if (usual('credential-publication'))
    await run(
      'credential-publication',
      at(bounds.credentialPublicationRows),
      at(bounds.credentialPublicationStart)
    );
  let routed = usual('routing')
    ? await run('routing', at(bounds.routingRows), at(bounds.routingStart))
    : null;
  // Leftover time: routing (while its last call found work), within settlement's reservation.
  while (routed?.more && clock() < at(bounds.routingStart))
    routed = await run('routing', at(bounds.routingRows), at(bounds.routingStart));
  // Settlement's first chance: until no intent is left or its deadline.
  if (usual('settlement'))
    await run('settlement', at(bounds.settlementItems), at(bounds.settlementStart));
  // Leftover time: recovery, then prune, each also where it had no time at its usual place.
  if (
    (recovered?.more ?? result.recovery.skipped_for_time) &&
    clock() < at(bounds.leftoverRecoveryItems)
  )
    await run('recovery', at(bounds.leftoverRecoveryItems));
  // The expired sign-in state, where the tick has the sweep.
  if (usual('state-sweep'))
    await run('state-sweep', at(bounds.stateSweepPages), at(bounds.stateSweepStart));
  // Changed consent statements, where the tick has them.
  if (usual('consent-projection'))
    await run(
      'consent-projection',
      Math.min(at(bounds.consentProjectionItems), clock() + bounds.consentProjectionSlice),
      at(bounds.consentProjectionStart)
    );
  // Shared platform maintenance (audit drain, S3 Iceberg offload/retention, notice delivery, expired row sweeps).
  if (usual('platform-maintenance'))
    await run(
      'platform-maintenance',
      at(bounds.platformMaintenanceItems),
      at(bounds.platformMaintenanceStart)
    );
  let prunedMore = pruned?.more ?? result.prune.skipped_for_time;
  while (prunedMore && clock() < at(bounds.leftoverPrunePage)) {
    const page = await run('prune', at(bounds.leftoverPruneRows), at(bounds.leftoverPrunePage));
    prunedMore = (page?.more ?? false) && (page?.units ?? 0) > 0;
  }
  result.waiting_stages = turns.filter((stage) => !hadTurn.has(stage));
  result.waiting_stages_saved = await saveWaiting(result.waiting_stages);
  input.log.info('admin_task_tick_completed', { ...result });
  return result;
}
