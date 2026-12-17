/**
 * The shared account deletion runner (spec S6 PR 2a §3–§5): acceptance on Core (the move to
 * `deleting` with the plan, the accept row and, for an unpublished account, its creation blocked,
 * in one batch), then the step table (`ACCOUNT_DELETION_STEPS`) for the state the account is in.
 * A retried or recovered deletion adopts what an earlier attempt wrote and runs from the stored
 * plan. Not yet called by the request handlers (they keep the legacy saga until C8).
 */
import {
  ACCOUNT_CREATION_IN_FLIGHT_SQL,
  AccountLifecycleError,
  CanonicalIdentityRepository,
  DAY_MS,
  IDENTITY_ACCOUNT_NOT_HELD_SQL,
  LIFECYCLE_REQUESTED_AT_KEY,
  STATE_STEPS,
  accountDeletedWebhookAfterFinalizeStatement,
  accountDeletedWebhookId,
  accountDeletionAuditAction,
  accountDeletionFinalizeAuditAction,
  accountDeletionFinalizeOperationId,
  accountDeletionId,
  accountDeletionPublication,
  captureAccountDeletionSnapshot,
  executeAccountDeletionSteps,
  forgetCachedAnonymizedUserId,
  hasUnsettledAccountLifecycleIntents,
  holdsAccountDeletion,
  markAccountDirectoryRemovalReady,
  readAccountDeletionRetentionBase,
  readCoreLifecycleSnapshot,
  readEarliestLegacyRemovalSeconds,
  recordedLifecycleRequestedAt,
  recordedRequestTimeFor,
  settleAccountLifecycle,
  storedAccountDeletionPlan,
  toCanonicalSubjectId,
  tombstoneAccountPiiRecordStatement,
  tombstoneDynamicGroupEvaluation,
  transitionAccountLifecycleOnCore,
  type AccountAuthStateFollower,
  type AccountDeletionContext,
  type AccountDeletionKind,
  type AccountDeletionPlan,
  type AccountDeletionState,
  type AccountDeletionStepImplementations,
  type AccountDeletionStores,
  type AccountDirectoryRemovalPublication,
  type AccountLifecycleAuditActor,
  type AccountLifecycleAuditStore,
  type CoreLifecycleCommitGate,
  type CoreLifecycleSnapshot,
  type LookupBlindIndexKey,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import {
  accountPiiErasureStatements,
  accountPiiFreezeStatements,
  eraseAccountCoreCustomFields,
  runAccountPiiDeletionBatch,
} from './account-directory-removal-producer';
import { deleteAccountAuthorizationRows } from './account-deletion';
import {
  acceptPublication,
  acceptRowExists,
  acceptRowInsertStatement,
  collectAccountRemovalSet,
  currentAccountIndexes,
  hasLegacyRemovalRows,
  persistAccountRemovalSet,
  readAcceptRow,
  readAccountCreationRoute,
  readDeletionRows,
  readLegacyRoute,
  rebuildAcceptRow,
  verifyAccountRemovalSetPersisted,
  type AccountDeletionRowsInput,
  type AccountRemovalSet,
} from './account-deletion-removal-set';
import { writeAccountTombstone } from './account-tombstone-write';

/** What a caller asks for; absent when only an existing deletion is adopted (recovery). */
export interface AccountDeletionRequest {
  kind: AccountDeletionKind;
  source: string;
  deletedBy: string;
  reason: string;
  tombstone: AccountDeletionPlan['tombstone'];
  actor: AccountLifecycleAuditActor;
  /** When the request was received (request order). */
  requestedVersionMs: number;
  /** A new request (an administrator's): on a recorded later request it is superseded. */
  newRequest?: boolean;
  /**
   * What the acceptance's lifecycle audit records besides the runner's own fields (a reason code,
   * a pseudonym): the caller's details of its request, so that record is the request's one
   * record. No secrets, no free text.
   */
  auditMetadata?: Record<string, unknown>;
}

/** The runtime pieces the runner needs (Workers env in production, fakes in tests). */
export interface AccountDeletionPorts {
  stores: AccountDeletionStores;
  authState: AccountAuthStateFollower;
  auditStore: AccountLifecycleAuditStore;
  /** The Lookup HMAC read keys (1 or 2). */
  readKeys(): Promise<LookupBlindIndexKey[]>;
  /** Ends the account's sessions under the lifecycle it moved to (and starts their logout). */
  endSessions(input: {
    lifecycle: 'deleting' | 'deleted';
    sourceVersionMs: number;
    operationId: string;
  }): Promise<void>;
  /**
   * Starts the relying-party logout of sessions the authentication state ended while it followed
   * a lifecycle transition of this deletion (acceptance, settle, finalize). Called as soon as the
   * follower returns, before the run goes on, so a later crash does not lose them: the follower
   * reports a session only once (on the epoch move that ended it).
   */
  sessionsEnded(input: { sessionIds: string[]; operationId: string }): Promise<void>;
  /** The Admin DB erasure of the account's mapped identifiers, under the write ban (K6). */
  eraseIdentifierValues(): Promise<void>;
  /** The immediate directory attempt of the rows just made ready (the outbox owns retry). */
  attemptImmediate(publications: readonly AccountDirectoryRemovalPublication[]): Promise<void>;
  /** The tenant's tombstone retention (a legacy deletion's derived plan). */
  tenantRetentionDays(): Promise<number>;
  rebacCache?: KVNamespace;
  /** The actor of an adopting run without a request (recovery, restore). */
  systemActor: AccountLifecycleAuditActor;
  now?: () => number;
}

export type AccountDeletionOutcome =
  | 'completed'
  | 'accepted'
  | 'superseded'
  | 'held'
  | 'creation_in_flight'
  | 'deletion_in_progress'
  | 'not_deletable';

export interface AccountDeletionRunResult {
  outcome: AccountDeletionOutcome;
  deletionId: string;
  /** The state the steps ran in (absent when nothing ran). */
  state?: AccountDeletionState;
  executed?: string[];
}

/** The deletion in progress is another kind (delete vs anonymize): 409, nothing written. */
export class AccountDeletionInProgressError extends Error {
  constructor() {
    super('account_deletion_in_progress');
    this.name = 'AccountDeletionInProgressError';
  }
}

type Refusal = Exclude<AccountDeletionOutcome, 'completed' | 'accepted'> | 'adopt';

/**
 * Whether this deletion was taken, so a run adopts it (and a failure after the runner started is
 * `accepted`, account-deletion.ts): the account holds it, legacy removal rows of it exist, or —
 * a restored legacy deletion: `deleted` (or `deleting`) under another operation id, its legacy
 * routing rows lost in the restore — the accept row the restore's reassert rebuilt, validated as
 * this deletion's. The one rule for both, so they cannot drift.
 */
export async function isAccountDeletionTaken(
  core: DatabaseAdapter,
  snapshot: CoreLifecycleSnapshot,
  rows: AccountDeletionRowsInput
): Promise<boolean> {
  if (holdsAccountDeletion(snapshot, rows.deletionId) || (await hasLegacyRemovalRows(core, rows)))
    return true;
  return (
    (snapshot.lifecycleState === 'deleting' || snapshot.lifecycleState === 'deleted') &&
    (await readAcceptRow(core, rows)) !== null
  );
}

/** Precondition order (spec §3): adopt, superseded, held, guest deleting, not deletable, in flight. */
async function acceptancePrecondition(
  core: DatabaseAdapter,
  snapshot: CoreLifecycleSnapshot,
  rows: AccountDeletionRowsInput,
  request: AccountDeletionRequest | undefined,
  nowSeconds: number
): Promise<Refusal | null> {
  if (await isAccountDeletionTaken(core, snapshot, rows)) return 'adopt';
  if (!request) return 'not_deletable';
  if (request.newRequest) {
    const recorded = recordedRequestTimeFor(snapshot.metadata, { newRequest: true });
    if (recorded !== null && recorded > request.requestedVersionMs) return 'superseded';
  }
  const deletion = snapshot.deletion;
  if (!deletion) throw new Error('account_deletion_snapshot_invalid');
  if (deletion.held) return 'held';
  if (deletion.guestDeleting) return 'deletion_in_progress';
  const publication = accountDeletionPublication(snapshot);
  if (!['active', 'deprovisioned'].includes(snapshot.lifecycleState) || publication === null)
    return 'not_deletable';
  if (publication === 'unpublished') {
    const inFlight = await core.queryOne<{ found: number }>(
      `SELECT 1 AS found FROM identity_accounts
        WHERE tenant_id = ? AND id = ? AND ${ACCOUNT_CREATION_IN_FLIGHT_SQL}`,
      [rows.tenantId, rows.accountId, nowSeconds],
      { consistencyClass: 'primary_required' }
    );
    if (inFlight) return 'creation_in_flight';
  }
  return null;
}

type DatabaseAdapter = AccountDeletionStores['core'];

function routeGenerationOf(snapshot: CoreLifecycleSnapshot): number {
  if (!snapshot.deletion) throw new Error('account_deletion_snapshot_invalid');
  return snapshot.deletion.accountRouteGeneration;
}

function casPredicate(snapshot: CoreLifecycleSnapshot, nowSeconds: number) {
  const unpublished = accountDeletionPublication(snapshot) === 'unpublished';
  return {
    sql: `lifecycle_state IN ('active', 'deprovisioned')
      AND account_route_generation = ?
      AND ${IDENTITY_ACCOUNT_NOT_HELD_SQL}
      AND NOT EXISTS (SELECT 1 FROM guest_accounts g
        WHERE g.tenant_id = identity_accounts.tenant_id AND g.user_id = identity_accounts.user_id
          AND g.phase = 'deleting')
      AND ${
        unpublished
          ? `directory_publication_state IN ('pending', 'active_pending_directory')
      AND NOT ${ACCOUNT_CREATION_IN_FLIGHT_SQL}`
          : `directory_publication_state = 'active'`
      }`,
    params: [routeGenerationOf(snapshot), ...(unpublished ? [nowSeconds] : [])],
  };
}

/** Acceptance statements 3–6 (statement 1 is the CAS, 2 the audit marker). */
function acceptanceStatements(
  gate: CoreLifecycleCommitGate,
  snapshot: CoreLifecycleSnapshot,
  accept: AccountDirectoryRemovalPublication,
  nowMs: number
): PreparedStatement[] {
  const nowSeconds = Math.floor(nowMs / 1000);
  const statements: PreparedStatement[] = [
    {
      sql: `UPDATE identity_accounts
               SET directory_publication_state = 'disabled', deleted_at = COALESCE(deleted_at, ?)
             WHERE ${gate.where}`,
      params: [nowMs, ...gate.params],
      expectedRowsAffected: 1,
    },
    acceptRowInsertStatement(accept, gate, nowSeconds),
  ];
  if (accountDeletionPublication(snapshot) === 'unpublished') {
    statements.push(
      {
        sql: `UPDATE core_event_outbox
                 SET status = 'blocked', last_error_code = 'registration_abandoned',
                     lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
                     updated_at = ?
               WHERE tenant_id = ? AND outbox_kind = 'account_routing'
                 AND subject_id = ? AND event_type = 'account_created'
                 AND (status IN ('prepared', 'pending', 'retry')
                   OR (status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))
                 AND EXISTS (SELECT 1 FROM identity_accounts WHERE ${gate.where})`,
        params: [nowSeconds, snapshot.tenantId, snapshot.accountId, nowSeconds, ...gate.params],
      },
      {
        sql: `UPDATE identity_accounts SET updated_at = updated_at
               WHERE ${gate.where} AND NOT ${ACCOUNT_CREATION_IN_FLIGHT_SQL}`,
        params: [...gate.params, nowSeconds],
        expectedRowsAffected: 1,
      }
    );
  }
  return statements;
}

/** The plan's audit actor: the record's trusted actor fields (or its admin user). */
function actorOf(actor: AccountLifecycleAuditActor): { actorType: string; actorId: string } {
  const inline = actor.inline_metadata ?? {};
  const type = inline.admin_actor_type;
  const id = inline.admin_actor_id;
  return {
    actorType: typeof type === 'string' ? type : 'admin',
    actorId: typeof id === 'string' ? id : (actor.admin_user_id ?? 'unknown'),
  };
}

function planFor(
  request: AccountDeletionRequest,
  snapshot: CoreLifecycleSnapshot
): AccountDeletionPlan {
  return {
    v: 1,
    kind: request.kind,
    source: request.source,
    prestate: snapshot.lifecycleState,
    deletedBy: request.deletedBy,
    reason: request.reason,
    tombstone: request.tombstone,
    audit: {
      action: accountDeletionAuditAction(request.kind),
      ...actorOf(request.actor),
    },
    unpublished: accountDeletionPublication(snapshot) === 'unpublished',
  };
}

/** A legacy deletion's derived plan (spec §5): from its tombstone, else the system default. */
async function derivedPlan(
  ports: AccountDeletionPorts,
  rows: AccountDeletionRowsInput
): Promise<AccountDeletionPlan> {
  const tombstone = await ports.stores.pii.queryOne<{
    email_blind_index: string | null;
    deleted_by: string | null;
    deletion_reason: string | null;
    deletion_metadata_json: string | null;
  }>(
    `SELECT email_blind_index, deleted_by, deletion_reason, deletion_metadata_json
       FROM pii_erasure_tombstones
      WHERE tenant_id = ? AND erasure_kind = 'tombstone' AND record_id = ?`,
    [rows.tenantId, rows.userId],
    { consistencyClass: 'primary_required' }
  );
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = tombstone?.deletion_metadata_json
      ? (JSON.parse(tombstone.deletion_metadata_json) as unknown)
      : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      metadata = parsed as Record<string, unknown>;
  } catch {
    metadata = {};
  }
  const kind: AccountDeletionKind =
    metadata.source === 'admin_user_anonymize' ? 'anonymize' : 'delete';
  return {
    v: 1,
    kind,
    source: 'legacy_deletion_resume',
    prestate: null,
    deletedBy: tombstone?.deleted_by ?? 'system',
    reason: tombstone?.deletion_reason ?? 'legacy_deletion_resume',
    tombstone: {
      emailIndex: tombstone?.email_blind_index ?? null,
      retentionDays: await ports.tenantRetentionDays(),
      metadata,
    },
    audit: {
      action: accountDeletionAuditAction(kind),
      ...actorOf(ports.systemActor),
    },
    unpublished: false,
  };
}

function detectState(
  snapshot: CoreLifecycleSnapshot,
  deletionId: string,
  mode: 'normal' | 'reassert'
): AccountDeletionState {
  if (mode === 'reassert') return 'reassert';
  const finalizeOp = accountDeletionFinalizeOperationId(deletionId);
  if (snapshot.lifecycleState === 'deleting')
    return snapshot.operationId === deletionId ? 'A' : 'C';
  if (snapshot.lifecycleState === 'deleted') return snapshot.operationId === finalizeOp ? 'B' : 'D';
  throw new Error('account_deletion_state_invalid');
}

async function readSnapshot(
  core: DatabaseAdapter,
  rows: AccountDeletionRowsInput
): Promise<CoreLifecycleSnapshot | null> {
  return readCoreLifecycleSnapshot(
    core,
    { tenantId: rows.tenantId, userId: rows.userId, expectedAccountId: rows.accountId },
    { deletion: true }
  );
}

/**
 * Runs an account's deletion: accepts it (or adopts the one in progress), then the step subset
 * of its state. `request` absent: adopt only (recovery). `mode: 'reassert'` (restore, C7b) runs
 * `STATE_STEPS.reassert` on the given stores.
 */
export async function runAccountDeletion(
  ports: AccountDeletionPorts,
  input: {
    tenantId: string;
    userId: string;
    request?: AccountDeletionRequest;
    mode?: 'normal' | 'reassert';
    /** The route of a reassert target whose routing rows are gone (restore). */
    routeProjection?: AccountDirectoryRemovalPublication['routeProjection'];
  }
): Promise<AccountDeletionRunResult> {
  const accountId = `account:${input.userId}`;
  const deletionId = await accountDeletionId(input.tenantId, accountId);
  const notifier = endedSessionsNotifier(ports, deletionId);
  try {
    return await runWithPorts(notifier.ports, input, accountId, deletionId);
  } finally {
    await notifier.flush();
  }
}

/**
 * The follower of every lifecycle transition the run makes, reporting the sessions each step
 * ended to `sessionsEnded` before the run continues. A report that fails is retried once when the
 * run ends (also when it throws); the logout of ended sessions is best effort beyond that, as on
 * the other session-ending paths.
 */
function endedSessionsNotifier(ports: AccountDeletionPorts, operationId: string) {
  const pending: string[] = [];
  const report = async (sessionIds: string[]) => {
    try {
      await ports.sessionsEnded({ sessionIds, operationId });
    } catch {
      pending.push(...sessionIds);
    }
  };
  const inner = ports.authState;
  const authState: AccountAuthStateFollower = {
    ...(inner.none ? { none: true as const } : {}),
    ...(inner.onLifecycleCommitted
      ? { onLifecycleCommitted: (event) => inner.onLifecycleCommitted!(event) }
      : {}),
    async adopt(request) {
      const result = await inner.adopt(request);
      if (result.endedSessionIds.length > 0) await report([...result.endedSessionIds]);
      return result;
    },
  };
  return {
    ports: { ...ports, authState },
    async flush() {
      if (pending.length === 0) return;
      const sessionIds = pending.splice(0);
      try {
        await ports.sessionsEnded({ sessionIds, operationId });
      } catch {
        // Best effort, as the logout started by the other session-ending paths.
      }
    },
  };
}

async function runWithPorts(
  ports: AccountDeletionPorts,
  input: Parameters<typeof runAccountDeletion>[1],
  accountId: string,
  deletionId: string
): Promise<AccountDeletionRunResult> {
  const now = ports.now ?? Date.now;
  const mode = input.mode ?? 'normal';
  const rows: AccountDeletionRowsInput = {
    tenantId: input.tenantId,
    userId: input.userId,
    accountId,
    deletionId,
  };
  const { core } = ports.stores;
  const lifecycleDeps = { core, authState: ports.authState, now };

  const snapshot = await readSnapshot(core, rows);
  if (!snapshot) return { outcome: 'not_deletable', deletionId };

  if (mode === 'normal') {
    const refusal = await acceptancePrecondition(
      core,
      snapshot,
      rows,
      input.request,
      Math.floor(now() / 1000)
    );
    if (refusal === null && input.request) {
      const accepted = await accept(ports, rows, input.request, lifecycleDeps, snapshot);
      if (accepted !== 'adopt') return { outcome: accepted, deletionId };
    } else if (refusal !== 'adopt') {
      return { outcome: refusal ?? 'not_deletable', deletionId };
    }
  }

  const current = await readSnapshot(core, rows);
  if (!current) throw new Error('account_deletion_state_corrupt');
  const state = detectState(current, deletionId, mode);
  const stored = storedAccountDeletionPlan(current);
  // A new deletion always stores its plan at acceptance, so state A without one is corruption.
  // A legacy deletion the runner adopted and finalized (state C, or a restore's reassert, then B
  // on a later run) holds `X#deleted` without one and keeps the derived plan, as in C and D. A
  // logically restored legacy deletion has no legacy routing rows left to tell it apart (routing
  // is rebuilt, not restored), so B without a plan takes the derived plan too.
  if (!stored && state === 'A') throw new Error('account_deletion_plan_missing');
  const plan = stored ?? (await derivedPlan(ports, rows));
  if (input.request && input.request.kind !== plan.kind) throw new AccountDeletionInProgressError();

  const ctx = await buildContext(ports, rows, current, plan, state, mode, input.routeProjection);
  await executeAccountDeletionSteps(ctx, STATE_STEPS[state]);
  return {
    outcome: (await isAccountDeletionComplete(core, rows)) ? 'completed' : 'accepted',
    deletionId,
    state,
    executed: [...ctx.executed],
  };
}

/** Acceptance (spec §3): one Core batch through the lifecycle service; adopt on a lost race. */
async function accept(
  ports: AccountDeletionPorts,
  rows: AccountDeletionRowsInput,
  request: AccountDeletionRequest,
  lifecycleDeps: { core: DatabaseAdapter; authState: AccountAuthStateFollower; now: () => number },
  /** The snapshot the precondition was read on (what the audit records of the account). */
  snapshot: CoreLifecycleSnapshot
): Promise<Exclude<AccountDeletionOutcome, 'completed' | 'accepted'> | 'adopt'> {
  const { core } = ports.stores;
  const now = lifecycleDeps.now;
  const accountIndexes = await currentAccountIndexes(rows.accountId, await ports.readKeys());
  let refused: Refusal | null = null;
  // The accept row of the attempt's own snapshot (its route generation), read in the precondition,
  // which runs on the same snapshot right before the attempt's statements are built.
  let pending: AccountDirectoryRemovalPublication | null = null;
  try {
    const result = await transitionAccountLifecycleOnCore(lifecycleDeps, {
      tenantId: rows.tenantId,
      userId: rows.userId,
      expectedAccountId: rows.accountId,
      lifecycleState: 'deleting',
      status: 'deleting',
      operationId: rows.deletionId,
      requestedVersionMs: request.requestedVersionMs,
      ...(request.newRequest ? { newRequest: true } : {}),
      accountOnly: true,
      deletionPlan: (snapshot) => planFor(request, snapshot) as unknown as Record<string, unknown>,
      precondition: async (snapshot) => {
        pending = null;
        refused = await acceptancePrecondition(
          core,
          snapshot,
          rows,
          request,
          Math.floor(now() / 1000)
        );
        if (refused !== null) return refused;
        const route = await readAccountCreationRoute(core, {
          tenantId: rows.tenantId,
          accountId: rows.accountId,
          routeGeneration: routeGenerationOf(snapshot),
        });
        pending = await acceptPublication(rows, route, accountIndexes);
        return null;
      },
      casPredicate: (snapshot) => casPredicate(snapshot, Math.floor(now() / 1000)),
      coCommit: (gate, snapshot) => {
        if (!pending) throw new Error('account_deletion_route_unread');
        return acceptanceStatements(gate, snapshot, pending, now());
      },
      audit: {
        store: ports.auditStore,
        action: accountDeletionAuditAction(request.kind),
        actor: request.actor,
        metadata: {
          ...request.auditMetadata,
          deletion_kind: request.kind,
          source: request.source,
          deletion_id: rows.deletionId,
          registration_state: snapshot.registrationState ?? null,
        },
      },
    });
    if (result.outcome === 'refused') return (refused as Refusal | null) ?? 'not_deletable';
    if (result.outcome === 'superseded') return 'superseded';
    // Taken, or the same request already applied: the accept row must be there with it.
    if (!(await acceptRowExists(core, rows))) throw new Error('account_deletion_state_corrupt');
    return 'adopt';
  } catch (error) {
    if (error instanceof AccountLifecycleError) throw error;
    if (error instanceof Error && error.message === 'account_deletion_state_corrupt') throw error;
    // A lost response: read the primary snapshot and the accept row.
    const after = await readSnapshot(core, rows).catch(() => null);
    const holds = after !== null && holdsAccountDeletion(after, rows.deletionId);
    const marker = await acceptRowExists(core, rows).catch(() => false);
    if (holds && marker) return 'adopt';
    if (!holds && !marker) throw error;
    throw new Error('account_deletion_state_corrupt', { cause: error });
  }
}

/** Completion (spec §5): finalized under `X#deleted` (or a legacy deleted account) and every `X:%` row succeeded. */
export async function isAccountDeletionComplete(
  core: DatabaseAdapter,
  rows: AccountDeletionRowsInput
): Promise<boolean> {
  const snapshot = await readSnapshot(core, rows);
  if (!snapshot || snapshot.lifecycleState !== 'deleted') return false;
  if (
    snapshot.operationId !== accountDeletionFinalizeOperationId(rows.deletionId) &&
    !(await acceptRowExists(core, rows))
  )
    return false;
  const removals = await readDeletionRows(core, rows);
  return removals.length > 0 && removals.every((row) => row.status === 'succeeded');
}

interface RunState {
  accept: AccountDirectoryRemovalPublication | null;
  set: AccountRemovalSet | null;
}

async function buildContext(
  ports: AccountDeletionPorts,
  rows: AccountDeletionRowsInput,
  snapshot: CoreLifecycleSnapshot,
  plan: AccountDeletionPlan,
  state: AccountDeletionState,
  mode: 'normal' | 'reassert',
  reassertRoute?: AccountDirectoryRemovalPublication['routeProjection']
): Promise<AccountDeletionContext> {
  const now = ports.now ?? Date.now;
  const run: RunState = { accept: null, set: null };
  let retentionBase: Promise<number> | null = null;
  const lifecycleDeps = { core: ports.stores.core, authState: ports.authState, now };
  const ctx: AccountDeletionContext = {
    stores: ports.stores,
    tenantId: rows.tenantId,
    userId: rows.userId,
    accountId: rows.accountId,
    deletionId: rows.deletionId,
    plan,
    state,
    mode,
    accountType: snapshot.deletion?.accountType ?? 'user',
    primarySubjectId: snapshot.primarySubjectId,
    nowMs: now,
    retentionBaseMs: () =>
      (retentionBase ??= readAccountDeletionRetentionBase({
        stores: ports.stores,
        tenantId: rows.tenantId,
        userId: rows.userId,
        accountId: rows.accountId,
        deletionId: rows.deletionId,
        emailIndex: plan.tombstone.emailIndex,
        nowMs: now(),
      })),
    executed: new Set(),
    impl: {} as AccountDeletionStepImplementations,
  };
  const nowSeconds = () => Math.floor(now() / 1000);
  const current = async () => {
    const value = await readSnapshot(ports.stores.core, rows);
    if (!value) throw new Error('account_deletion_state_corrupt');
    return value;
  };
  const acceptRow = async () => {
    run.accept ??= await readAcceptRow(ports.stores.core, rows);
    if (!run.accept) throw new Error('account_deletion_accept_row_missing');
    return run.accept;
  };
  // The finalize's audit. Its own (hidden) action only when the acceptance is known to be
  // recorded: a runner acceptance (state A) whose account has no intent left without an outcome,
  // so the acceptance's outcome (or a reconciler's) is in the log. Otherwise, or when the store
  // cannot tell, the acceptance's action, by the system: the finalize is then the deletion's
  // visible record (fail visible). Decided when the finalize runs, so recovery decides it too.
  const audit = async () => {
    const recorded =
      state === 'A' &&
      !(await hasUnsettledAccountLifecycleIntents({
        store: ports.auditStore,
        tenantId: rows.tenantId,
        userId: rows.userId,
      }).catch(() => true));
    return {
      store: ports.auditStore,
      action: recorded
        ? accountDeletionFinalizeAuditAction(plan.kind)
        : accountDeletionAuditAction(plan.kind),
      actor: ports.systemActor,
      metadata: { deletion_kind: plan.kind, source: plan.source, deletion_id: rows.deletionId },
    };
  };

  ctx.impl = {
    async ensure_accept() {
      const stored = await readAcceptRow(ports.stores.core, rows);
      if (stored) {
        run.accept = stored;
        return;
      }
      // Normal acceptance wrote it in the acceptance batch: its absence is corruption.
      if (state === 'A') throw new Error('account_deletion_accept_row_missing');
      const route =
        (await readLegacyRoute(ports.stores.core, rows)) ??
        reassertRoute ??
        (await readAccountCreationRoute(ports.stores.core, {
          tenantId: rows.tenantId,
          accountId: rows.accountId,
          routeGeneration: routeGenerationOf(snapshot),
        }));
      run.accept = await rebuildAcceptRow(ports.stores.core, {
        ...rows,
        routeProjection: route,
        accountIndexes: await currentAccountIndexes(rows.accountId, await ports.readKeys()),
        requireLegacyRows: mode !== 'reassert',
        nowSeconds: nowSeconds(),
      });
    },
    async settle() {
      await settleAccountLifecycle(lifecycleDeps, {
        tenantId: rows.tenantId,
        userId: rows.userId,
        expectedAccountId: rows.accountId,
      });
    },
    async freeze() {
      await runAccountPiiDeletionBatch(
        ports.stores.pii,
        accountPiiFreezeStatements(
          {
            tenantId: rows.tenantId,
            userId: rows.userId,
            subjectId: toCanonicalSubjectId(rows.userId, snapshot.primarySubjectId),
          },
          nowSeconds()
        ),
        nowSeconds()
      );
    },
    async recollect() {
      const accept = await acceptRow();
      run.set = await collectAccountRemovalSet({
        core: ports.stores.core,
        pii: ports.stores.pii,
        rows,
        keys: await ports.readKeys(),
      });
      await persistAccountRemovalSet(ports.stores.core, {
        rows,
        routeProjection: accept.routeProjection,
        set: run.set,
        nowSeconds: nowSeconds(),
      });
    },
    async persisted() {
      if (!run.set) throw new Error('account_deletion_set_not_collected');
      await verifyAccountRemovalSetPersisted(ports.stores.core, { rows, set: run.set });
    },
    async retention_tombstone() {
      const base = await ctx.retentionBaseMs();
      if (base + plan.tombstone.retentionDays * DAY_MS <= now()) return;
      await writeAccountTombstone(ports.stores.pii, {
        tenantId: rows.tenantId,
        userId: rows.userId,
        prepared: {
          emailBlindIndex: plan.tombstone.emailIndex,
          retentionDays: plan.tombstone.retentionDays,
        },
        deletedBy: plan.deletedBy,
        reason: plan.reason,
        metadata: plan.tombstone.metadata,
        retentionBaseMs: base,
      });
    },
    async deletion_snapshot() {
      const value = await current();
      await captureAccountDeletionSnapshot(ports.stores.pii, {
        id: rows.accountId,
        tenant_id: rows.tenantId,
        user_id: rows.userId,
        primary_subject_id: value.primarySubjectId,
        account_type: value.deletion?.accountType ?? 'user',
        registration_state: value.registrationState === 'guest' ? 'guest' : 'registered',
        directory_publication_state: value.directoryPublicationState ?? 'disabled',
        lifecycle_state: value.lifecycleState,
      });
    },
    async erase_pii() {
      await runAccountPiiDeletionBatch(
        ports.stores.pii,
        accountPiiErasureStatements({ tenantId: rows.tenantId, userId: rows.userId }, nowSeconds()),
        nowSeconds()
      );
      forgetCachedAnonymizedUserId(rows.tenantId, rows.userId);
      await eraseAccountCoreCustomFields(ports.stores.core, rows);
    },
    async identifier_values() {
      await ports.eraseIdentifierValues();
    },
    async end_sessions() {
      const value = await current();
      await ports.endSessions({
        lifecycle: 'deleting',
        sourceVersionMs: value.versionMs ?? now(),
        operationId: rows.deletionId,
      });
    },
    async kind_extras() {
      if (plan.kind !== 'anonymize') return;
      // `session_clients` (admin.ts) has no table in the current schema: sessions and passkeys.
      await ports.stores.core.batch([
        {
          sql: 'DELETE FROM sessions WHERE tenant_id = ? AND user_id = ?',
          params: [rows.tenantId, rows.userId],
        },
        {
          sql: 'DELETE FROM passkeys WHERE tenant_id = ? AND user_id = ?',
          params: [rows.tenantId, rows.userId],
        },
      ]);
    },
    async finalize() {
      const value = await current();
      const finalizeOp = accountDeletionFinalizeOperationId(rows.deletionId);
      if (value.lifecycleState === 'deleted') {
        if (value.operationId === finalizeOp) return;
        // A legacy `deleted` (another op): skip the CAS (spec §5 step 12). Only a restore's
        // reassert runs finalize on one; the normal states route it to D, which has no finalize.
        if (mode === 'reassert') return;
        throw new Error('account_deletion_finalize_state_invalid');
      }
      const recordedRaw = value.metadata[LIFECYCLE_REQUESTED_AT_KEY];
      const recorded =
        typeof recordedRaw === 'number' && Number.isSafeInteger(recordedRaw) ? recordedRaw : null;
      let requestedVersionMs = recordedLifecycleRequestedAt(value.metadata) ?? now();
      if (state === 'C' || (mode === 'reassert' && value.operationId !== rows.deletionId)) {
        const legacySeconds = await readEarliestLegacyRemovalSeconds(ports.stores.core, rows);
        requestedVersionMs = Math.max(recorded ?? 0, (legacySeconds ?? 0) * 1000);
        if (requestedVersionMs <= 0)
          requestedVersionMs = recordedLifecycleRequestedAt(value.metadata) ?? now();
      }
      const webhookId = await accountDeletedWebhookId(rows.tenantId, rows.deletionId);
      const result = await transitionAccountLifecycleOnCore(lifecycleDeps, {
        tenantId: rows.tenantId,
        userId: rows.userId,
        expectedAccountId: rows.accountId,
        lifecycleState: 'deleted',
        status: 'deleted',
        operationId: finalizeOp,
        requestedVersionMs,
        accountOnly: true,
        coCommit: (gate) =>
          (value.deletion?.accountType ?? 'user') === 'user'
            ? [
                accountDeletedWebhookAfterFinalizeStatement({
                  id: webhookId,
                  tenantId: rows.tenantId,
                  userId: rows.userId,
                  gate,
                  occurredAtMs: now(),
                  reassert: mode === 'reassert',
                }),
              ]
            : [],
        audit: await audit(),
      });
      if (result.outcome !== 'taken' && result.outcome !== 'already_applied')
        throw new Error('account_deletion_finalize_not_applied');
    },
    async anchor_tombstone() {
      const statement = tombstoneAccountPiiRecordStatement({
        tenantId: rows.tenantId,
        userId: rows.userId,
        accountId: rows.accountId,
        subjectId: snapshot.primarySubjectId,
        now: nowSeconds(),
      });
      await ports.stores.pii.execute(statement.sql, statement.params);
    },
    async subject_delete() {
      // The existing helper (it keeps a subject another live account shares), after a check that
      // the account is `deleted`, in place of a statement gated on that state.
      if (!snapshot.primarySubjectId) return;
      const value = await current();
      if (value.lifecycleState !== 'deleted') throw new Error('account_deletion_not_finalized');
      await new CanonicalIdentityRepository(
        ports.stores.core,
        rows.tenantId
      ).deleteSubjectWithAccount(snapshot.primarySubjectId, rows.accountId);
    },
    async authz_rows() {
      await deleteAccountAuthorizationRows(ports.stores.core, rows, ports.rebacCache);
    },
    async metadata_tombstone() {
      await tombstoneDynamicGroupEvaluation(ports.stores.metadata, {
        tenantId: rows.tenantId,
        userId: rows.userId,
        now: now(),
      });
    },
    async end_sessions_deleted() {
      const value = await current();
      await ports.endSessions({
        lifecycle: 'deleted',
        sourceVersionMs: value.versionMs ?? now(),
        operationId: accountDeletionFinalizeOperationId(rows.deletionId),
      });
    },
    async mark_ready() {
      const removals = await readDeletionRows(ports.stores.core, rows);
      const ready: AccountDirectoryRemovalPublication[] = [];
      for (const removal of removals) {
        if (removal.status === 'prepared') {
          await markAccountDirectoryRemovalReady(
            ports.stores.core,
            removal.publication.operationId,
            nowSeconds()
          );
        }
        if (removal.status !== 'succeeded') ready.push(removal.publication);
      }
      await ports.attemptImmediate(ready);
    },
  };
  return ctx;
}
