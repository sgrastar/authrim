/**
 * AccountLifecycleService: the one way an end user's account lifecycle changes, on both
 * runtimes. Core decides; the authentication state follows.
 *
 * Each attempt:
 * 1. read one Core snapshot S (the account row with its raw metadata_json);
 * 2. settle S into the authentication state (adopt Core's lifecycle, version and operation;
 *    when S denies, its revocation is applied now);
 * 3. CAS the transition against S's raw row, in one batch with its subject and any
 *    co-committed statements (audit marker);
 * 4. the authentication state follows the new lifecycle (revoking sessions when it denies).
 *
 * A CAS that matched no row restarts from 1 (never from 3), so a transition only ever commits
 * over a snapshot whose denial has already reached the authentication state: a resume can never
 * overtake a suspension whose follower crashed. After MAX_ATTEMPTS: `account_status_contended`.
 *
 * A crash after 3 leaves Core decided and the authentication state behind; the session gate reads
 * Core (gate-reader.ts) and refuses meanwhile, and the next transition or settle catches it up.
 */
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import type {
  AccountAuthenticationLifecycle,
  AccountAuthenticationSnapshot,
} from '../../durable-objects/SessionRevocationStore';
import {
  buildLifecycleCasStatements,
  isLifecycleCasMiss,
  lifecycleCommitGate,
  lifecycleHoldGate,
  readCoreLifecycleSnapshot,
  type CoreLifecycleCommitGate,
  type LifecycleCasPredicate,
} from './core-store';
import { isAuthStateSettledWithCore } from './adopt';
import {
  ACCOUNT_LIFECYCLE_INTENT_FENCED,
  beginAccountLifecycleAudit,
  type AccountLifecycleAudit,
} from './audit';
import {
  AccountLifecycleError,
  coreLifecycleToAdopt,
  decideLifecycleTransition,
  nextTransitionVersion,
  recordedRequestTimeFor,
  type CoreLifecycleSnapshot,
  type LifecycleTransitionRequest,
} from './decide';

export const ACCOUNT_LIFECYCLE_MAX_ATTEMPTS = 5;

export interface AccountLifecycleCommittedEvent {
  tenantId: string;
  userId: string;
  /** The lifecycle the account holds after the transition. */
  lifecycleState: string;
  /** The version Core records for it (epoch ms); null on a legacy row that never recorded one. */
  versionMs: number | null;
  operationId: string;
  outcome: 'taken' | 'already_applied';
}

/** The authentication state of one account, as the service drives it. */
export interface AccountAuthStateFollower {
  /** No authentication state behind it (a caller without one): nothing to settle or check. */
  readonly none?: true;
  /**
   * Told after a transition committed in Core (outcome `taken` or `already_applied`, so a retry
   * of the same operation runs it again), with the lifecycle the account now holds. It rides on
   * the follower because every writer builds one from its `env`. An error propagates to the
   * caller of the transition, which retries it. Used to queue end-user credential revocation.
   */
  onLifecycleCommitted?(event: AccountLifecycleCommittedEvent): Promise<void>;
  adopt(input: {
    tenantId: string;
    userId: string;
    lifecycle: AccountAuthenticationLifecycle;
    versionMs: number;
    operationId: string | null;
  }): Promise<{ state: AccountAuthenticationSnapshot; endedSessionIds: string[] }>;
}

export interface AccountLifecycleServiceDeps {
  core: DatabaseAdapter;
  authState: AccountAuthStateFollower;
  now?: () => number;
}

export interface AccountLifecycleTransitionInput extends Omit<
  LifecycleTransitionRequest,
  'deletionPlan'
> {
  tenantId: string;
  userId: string;
  expectedAccountId?: string;
  /**
   * Statements committed in the CAS batch besides the audit marker; each must read `gate`. Built
   * per attempt, from the snapshot that attempt's CAS compares against.
   */
  coCommit?: (
    gate: CoreLifecycleCommitGate,
    snapshot: CoreLifecycleSnapshot
  ) => PreparedStatement[];
  /**
   * An extra condition on the CAS statement itself (an account deletion's acceptance predicate),
   * built per attempt from its snapshot. A miss is a CAS miss: the attempt restarts from a fresh
   * read and runs `precondition` again.
   */
  casPredicate?: (snapshot: CoreLifecycleSnapshot) => LifecycleCasPredicate;
  /**
   * Judged on every attempt's own snapshot, before anything is written: a non-null answer stops
   * the transition with outcome `refused` (and that reason), nothing written in Core. Given with
   * `casPredicate` or `deletionPlan`, the snapshot carries the deletion columns.
   */
  precondition?: (snapshot: CoreLifecycleSnapshot) => Promise<string | null> | string | null;
  /** The deletion plan (decide.ts `deletionPlan`), or how to build it from the attempt's snapshot. */
  deletionPlan?:
    | Record<string, unknown>
    | ((snapshot: CoreLifecycleSnapshot) => Record<string, unknown>);
  /**
   * The audit every lifecycle change co-commits (audit.ts): required, on both runtimes. Its
   * intent commits before any Core write (or the transition is refused), its marker in the CAS
   * batch, its outcome after.
   */
  audit: AccountLifecycleAudit;
  /**
   * When Core already holds the requested lifecycle (and status), settle the authentication
   * state and answer `already_applied` instead of writing a new transition (an administrator
   * repeating a suspension; a retry after the follower failed).
   */
  convergeOnTarget?: boolean;
  /**
   * Told the sessions each authentication-state step ended, as soon as it returns: a later step
   * that throws never loses them (the caller still tells the relying parties).
   */
  onSessionsEnded?: (sessionIds: string[]) => void;
}

export interface AccountLifecycleTransitionResult {
  outcome: 'taken' | 'already_applied' | 'superseded' | 'refused';
  /** Why `precondition` refused (outcome `refused` only). */
  refusal?: string;
  /** The version the account now records for this operation (null when superseded). */
  versionMs: number | null;
  /** Sessions the follower (or settle) ended during this call. */
  endedSessionIds: string[];
  snapshot: CoreLifecycleSnapshot;
}

/** Brings the authentication state up to Core's snapshot S (step 2). */
async function settleSnapshot(
  deps: AccountLifecycleServiceDeps,
  snapshot: CoreLifecycleSnapshot
): Promise<{ state: AccountAuthenticationSnapshot; endedSessionIds: string[] } | 'restart'> {
  const core = coreLifecycleToAdopt(snapshot);
  const first = await deps.authState.adopt({
    tenantId: snapshot.tenantId,
    userId: snapshot.userId,
    ...core,
  });
  if (deps.authState.none || isAuthStateSettledWithCore(first.state, core)) return first;
  // The state does not match S (any lifecycle: Core decides), so it looked newer. Either S is old
  // (a later transition already moved Core and the state on: start again from a fresh read), or a
  // legacy writer stamped the state ahead of Core. Only when Core still holds S exactly is S
  // forced: adopted again at a version past the state's, so it is not skipped as stale. Core is
  // read once more after forcing: a transition committed meanwhile restarts the attempt, and its
  // own settle (which forces in turn) brings the state to it. Still unsettled: refuse.
  if (!(await coreStillHolds(deps, snapshot))) return 'restart';
  const forced = {
    ...core,
    versionMs: Math.max(core.versionMs, (first.state.lifecycleVersionMs ?? 0) + 1),
  };
  const second = await deps.authState.adopt({
    tenantId: snapshot.tenantId,
    userId: snapshot.userId,
    ...forced,
  });
  if (!(await coreStillHolds(deps, snapshot))) return 'restart';
  if (!isAuthStateSettledWithCore(second.state, core))
    throw new Error(ACCOUNT_AUTH_STATE_UNSETTLED);
  return {
    state: second.state,
    endedSessionIds: [...first.endedSessionIds, ...second.endedSessionIds],
  };
}

export const ACCOUNT_AUTH_STATE_UNSETTLED = 'account_auth_state_unsettled';

/** Whether Core still holds snapshot S exactly (lifecycle, metadata text, subject, publication). */
async function coreStillHolds(
  deps: AccountLifecycleServiceDeps,
  snapshot: CoreLifecycleSnapshot
): Promise<boolean> {
  const now = await readCoreLifecycleSnapshot(deps.core, {
    tenantId: snapshot.tenantId,
    userId: snapshot.userId,
    expectedAccountId: snapshot.accountId,
  });
  return (
    now !== null &&
    now.lifecycleState === snapshot.lifecycleState &&
    now.metadataJson === snapshot.metadataJson &&
    now.subjectLifecycleState === snapshot.subjectLifecycleState &&
    now.directoryPublicationState === snapshot.directoryPublicationState
  );
}

export async function transitionAccountLifecycleOnCore(
  deps: AccountLifecycleServiceDeps,
  input: AccountLifecycleTransitionInput
): Promise<AccountLifecycleTransitionResult> {
  const report = input.onSessionsEnded;
  const committedHook = deps.authState.onLifecycleCommitted?.bind(deps.authState);
  if (report) {
    const inner = deps.authState;
    const authState: AccountAuthStateFollower = {
      ...(inner.none ? { none: true as const } : {}),
      async adopt(request) {
        const result = await inner.adopt(request);
        if (result.endedSessionIds.length > 0) report(result.endedSessionIds);
        return result;
      },
    };
    deps = { ...deps, authState };
  }
  // A convergence or a replay writes nothing in Core but its own marker, gated on the snapshot it
  // verified: the marker competes with a reconciler's fence on the same ID. Fenced first (or Core
  // changed): that intent is settled as not applied, and the request is verified again under a
  // new intent from a fresh read.
  for (let attempt = 0; attempt < ACCOUNT_LIFECYCLE_MAX_ATTEMPTS; attempt += 1) {
    const run = await beginAccountLifecycleAudit({
      audit: input.audit,
      core: deps.core,
      tenantId: input.tenantId,
      userId: input.userId,
      operationId: input.operationId,
      ...(deps.now ? { now: deps.now } : {}),
    });
    let result: AccountLifecycleTransitionResult & { converged?: boolean };
    try {
      result = await runTransition(
        deps,
        input,
        (gate, snapshot) => [run.coCommit(gate), ...(input.coCommit?.(gate, snapshot) ?? [])],
        () => run.isFenced()
      );
    } catch (error) {
      await run.abandon();
      // Fenced by another request's reconcile: nothing committed (the batch is atomic). That
      // intent is settled as not applied; verify again from a fresh read under a new one.
      if (error instanceof Error && error.message === ACCOUNT_LIFECYCLE_INTENT_FENCED) continue;
      throw error;
    }
    let taken = result.outcome === 'taken';
    if (result.outcome === 'already_applied') {
      try {
        await deps.core.batch([
          { ...run.coCommit(lifecycleHoldGate(result.snapshot)), expectedRowsAffected: 1 },
        ]);
        taken = true;
      } catch {
        await run.abandon();
        continue;
      }
    }
    await run.finish({
      taken,
      converged: result.converged === true,
      replayed: result.outcome === 'already_applied' && result.converged !== true,
      metadata: { lifecycle_outcome: result.outcome },
    });
    const { converged: _converged, ...answer } = result;
    if (committedHook && (answer.outcome === 'taken' || answer.outcome === 'already_applied')) {
      await committedHook({
        tenantId: input.tenantId,
        userId: input.userId,
        lifecycleState: answer.snapshot.lifecycleState,
        versionMs: answer.versionMs,
        operationId: input.operationId,
        outcome: answer.outcome,
      });
    }
    return answer;
  }
  throw new AccountLifecycleError('account_status_contended');
}

function holdsTarget(snapshot: CoreLifecycleSnapshot, input: AccountLifecycleTransitionInput) {
  return (
    snapshot.lifecycleState === input.lifecycleState &&
    (input.status === undefined || snapshot.metadata.status === input.status) &&
    // Converge only when the request would change nothing (a new deadline is a change).
    Object.entries(input.metadataPatch ?? {}).every(
      ([key, value]) => JSON.stringify(snapshot.metadata[key]) === JSON.stringify(value)
    ) &&
    // The subject moves with the account unless the operation is account-only.
    (input.accountOnly === true ||
      snapshot.primarySubjectId === null ||
      snapshot.subjectLifecycleState === input.lifecycleState) &&
    needsNoOrderingUpdate(snapshot, input)
  );
}

/**
 * Converging without a write is allowed only when the request's time is already ordered: its own
 * operation, or a request time no later than the recorded one. A newer request over a state that
 * already holds still commits (audited), so its time is recorded and a request received earlier
 * that stalled is superseded by it instead of being compared with the older time.
 */
function needsNoOrderingUpdate(
  snapshot: CoreLifecycleSnapshot,
  input: AccountLifecycleTransitionInput
): boolean {
  if (snapshot.operationId === input.operationId) return true;
  const recorded = recordedRequestTimeFor(snapshot.metadata, input);
  return recorded !== null && input.requestedVersionMs <= recorded;
}

async function runTransition(
  deps: AccountLifecycleServiceDeps,
  input: AccountLifecycleTransitionInput,
  coCommit: (gate: CoreLifecycleCommitGate, snapshot: CoreLifecycleSnapshot) => PreparedStatement[],
  isFenced: () => Promise<boolean> = async () => false
): Promise<AccountLifecycleTransitionResult & { converged?: boolean }> {
  const now = deps.now ?? Date.now;
  const ended: string[] = [];
  const deletion =
    input.precondition !== undefined ||
    input.casPredicate !== undefined ||
    input.deletionPlan !== undefined;
  for (let attempt = 0; attempt < ACCOUNT_LIFECYCLE_MAX_ATTEMPTS; attempt += 1) {
    const snapshot = await readCoreLifecycleSnapshot(deps.core, input, { deletion });
    if (!snapshot) throw new AccountLifecycleError('account_not_found');
    const refusal = input.precondition ? await input.precondition(snapshot) : null;
    if (refusal !== null)
      return {
        outcome: 'refused',
        refusal,
        versionMs: null,
        endedSessionIds: ended,
        snapshot,
      };
    const settled = await settleSnapshot(deps, snapshot);
    if (settled === 'restart') continue;
    ended.push(...settled.endedSessionIds);
    if (
      input.convergeOnTarget &&
      holdsTarget(snapshot, input) &&
      isAuthStateSettledWithCore(settled.state, coreLifecycleToAdopt(snapshot))
    )
      // Settled above from this very snapshot: Core and the authentication state agree.
      return {
        outcome: 'already_applied',
        versionMs: snapshot.versionMs,
        endedSessionIds: ended,
        snapshot,
        converged: true,
      };
    const versionMs = nextTransitionVersion(
      now(),
      snapshot.versionMs,
      settled.state.lifecycleVersionMs,
      settled.state
    );
    const { deletionPlan, ...request } = input;
    const decision = decideLifecycleTransition(
      snapshot,
      {
        ...request,
        ...(deletionPlan !== undefined
          ? {
              deletionPlan:
                typeof deletionPlan === 'function' ? deletionPlan(snapshot) : deletionPlan,
            }
          : {}),
      },
      versionMs
    );
    if (decision.kind === 'superseded') {
      return { outcome: 'superseded', versionMs: null, endedSessionIds: ended, snapshot };
    }
    if (decision.kind === 'already_applied') {
      // Settled above from this very snapshot: the follower step is done too.
      return {
        outcome: 'already_applied',
        versionMs: decision.versionMs,
        endedSessionIds: ended,
        snapshot,
      };
    }
    const gate = lifecycleCommitGate(snapshot, decision);
    try {
      await deps.core.batch(
        buildLifecycleCasStatements(snapshot, decision, coCommit(gate, snapshot), {
          accountOnly: input.accountOnly === true,
          ...(input.casPredicate ? { casPredicate: input.casPredicate(snapshot) } : {}),
        }),
        { retry: false }
      );
    } catch (error) {
      if (isLifecycleCasMiss(error)) continue;
      if (await isFenced()) throw new Error(ACCOUNT_LIFECYCLE_INTENT_FENCED);
      // A lost response: the commit stands only if the row is exactly what this attempt wrote
      // (its metadata names this operation and version). Anything else fails as it came.
      const after = await readCoreLifecycleSnapshot(deps.core, input).catch(() => null);
      if (
        !after ||
        after.lifecycleState !== decision.lifecycleState ||
        after.metadataJson !== decision.metadataJson
      )
        throw error;
    }
    const committed: CoreLifecycleSnapshot = {
      ...snapshot,
      lifecycleState: decision.lifecycleState,
      metadataJson: decision.metadataJson,
      subjectLifecycleState:
        snapshot.primarySubjectId && !input.accountOnly
          ? decision.lifecycleState
          : snapshot.subjectLifecycleState,
      metadata: JSON.parse(decision.metadataJson) as Record<string, unknown>,
      versionMs: decision.versionMs,
      operationId: input.operationId,
    };
    // The follower step, verified like every other: forced over a state stamped ahead, and when
    // Core moved on after this commit, brought to Core as it is now. Never success unsettled.
    const followed = await settleSnapshot(deps, committed);
    if (followed === 'restart') {
      const current = await settleAccountLifecycle(deps, {
        tenantId: snapshot.tenantId,
        userId: snapshot.userId,
        expectedAccountId: snapshot.accountId,
      });
      if (!current) throw new AccountLifecycleError('account_not_found');
      ended.push(...current.endedSessionIds);
    } else ended.push(...followed.endedSessionIds);
    return {
      outcome: 'taken',
      versionMs: decision.versionMs,
      endedSessionIds: ended,
      snapshot: committed,
    };
  }
  throw new AccountLifecycleError('account_status_contended');
}

/**
 * Brings the authentication state up to Core without changing Core (an activation after
 * publication, a gate that found Core denying first, an uninitialized state). Null when the
 * account is not in this Core database.
 */
export async function settleAccountLifecycle(
  deps: AccountLifecycleServiceDeps,
  input: { tenantId: string; userId: string; expectedAccountId?: string }
): Promise<{
  state: AccountAuthenticationSnapshot;
  endedSessionIds: string[];
  snapshot: CoreLifecycleSnapshot;
} | null> {
  for (let attempt = 0; attempt < ACCOUNT_LIFECYCLE_MAX_ATTEMPTS; attempt += 1) {
    const snapshot = await readCoreLifecycleSnapshot(deps.core, input);
    if (!snapshot) return null;
    const settled = await settleSnapshot(deps, snapshot);
    if (settled !== 'restart') return { ...settled, snapshot };
  }
  throw new Error(ACCOUNT_AUTH_STATE_UNSETTLED);
}
