/**
 * How an account's authentication state follows its Core account's lifecycle (Core decides).
 *
 * The one migration rule, applied the same way by the Cloudflare Durable Object and the AWS state
 * stores, whatever the state was written by before (an initialization with no operation, an
 * activation that stamped a version ahead of Core, an older writer that changed the state first):
 *
 * - Settled: the lifecycle equals Core's and, when Core denies, the revocation epoch is at or past
 *   Core's version (every session issued before Core's decision is revoked). Nothing changes.
 * - Deletion is terminal: a state being deleted or deleted never follows Core back
 *   (`lifecycle_divergence_terminal`, fail closed). One deleted already stays when Core says
 *   deleting.
 * - Stale: a Core snapshot older than one this state already followed (a follower call delayed
 *   past a later transition's) is ignored. Every Core transition takes a version past the state
 *   it settled first, so a newer Core decision always arrives with a higher version.
 * - Otherwise: lifecycle = Core's, version = max(v_auth + 1, v_core), operation = Core's; a
 *   denying lifecycle moves the epoch to max(epoch + 2, last sign-in + 1, version)
 *   (nextRevocationEpoch: past every bound handed out before, with no clock term).
 *
 * Legacy migration: a state initialized without an operation (the old hydration, version from
 * the account's update time) always adopts Core, whatever its version. A legacy state written by
 * an older transition writer with a version ahead of Core is treated like any followed state:
 * it is left as it is (fail closed: the gate still refuses on Core's denial) until Core's next
 * transition, which takes a version past it.
 */
import type {
  AccountAuthenticationLifecycle,
  AccountAuthenticationSnapshot,
} from '../../durable-objects/SessionRevocationStore';
import { nextRevocationEpoch } from './decide';

export const LIFECYCLE_DIVERGENCE_TERMINAL = 'lifecycle_divergence_terminal';

/**
 * A lifecycle operation id an authentication state records (every runtime's state store): the
 * credential id characters plus `#`, which an account deletion's finalize operation carries
 * (`<deletion id>#deleted`, accountDeletionFinalizeOperationId). Only for the lifecycle
 * operation: credential ids, receipt owners and Support Ops operation ids keep the narrower rule.
 */
export const ACCOUNT_LIFECYCLE_OPERATION_ID = /^[a-zA-Z0-9_.:#-]{1,256}$/u;
/** The operation a state records after following a Core snapshot that recorded none. */
export const CORE_FOLLOW_OPERATION = 'core-follow';

export interface CoreLifecycleToAdopt {
  lifecycle: AccountAuthenticationLifecycle;
  /** Core's recorded lifecycle version (at least 1; 1 when Core recorded none). */
  versionMs: number;
  operationId: string | null;
}

export function isDenyingLifecycle(lifecycle: AccountAuthenticationLifecycle | null): boolean {
  return lifecycle !== 'active';
}

export function isAuthStateSettledWithCore(
  state: AccountAuthenticationSnapshot,
  core: CoreLifecycleToAdopt
): boolean {
  if (state.lifecycle !== core.lifecycle) return false;
  if (core.lifecycle === 'active') return true;
  return state.revokedAfterMs !== null && state.revokedAfterMs >= core.versionMs;
}

/** The state after adopting Core's lifecycle; null when already settled (nothing to write). */
export function adoptCoreLifecycle(
  state: AccountAuthenticationSnapshot,
  core: CoreLifecycleToAdopt
): AccountAuthenticationSnapshot | null {
  if (!Number.isSafeInteger(core.versionMs) || core.versionMs < 1) {
    throw new Error('account_auth_state_timestamp_invalid');
  }
  // Deletion only goes forward: a state already deleted stays so when Core is still deleting.
  if (state.lifecycle === 'deleted' && core.lifecycle === 'deleting') return null;
  if (
    (state.lifecycle === 'deleting' || state.lifecycle === 'deleted') &&
    core.lifecycle !== 'deleting' &&
    core.lifecycle !== 'deleted'
  ) {
    throw new Error(LIFECYCLE_DIVERGENCE_TERMINAL);
  }
  if (isAuthStateSettledWithCore(state, core)) return null;
  if (isStaleCoreSnapshot(state, core)) return null;
  return adoptUnchecked(state, core);
}

function adoptUnchecked(
  state: AccountAuthenticationSnapshot,
  core: CoreLifecycleToAdopt
): AccountAuthenticationSnapshot {
  const versionMs = Math.max((state.lifecycleVersionMs ?? 0) + 1, core.versionMs);
  return {
    ...state,
    lifecycle: core.lifecycle,
    lifecycleVersionMs: versionMs,
    // A state that followed Core is never taken for an initialization (op NULL), even when Core
    // recorded no operation: its version then orders later snapshots against it.
    lifecycleOperationId: core.operationId ?? CORE_FOLLOW_OPERATION,
    revokedAfterMs: isDenyingLifecycle(core.lifecycle)
      ? nextRevocationEpoch(state, versionMs)
      : state.revokedAfterMs,
  };
}

/** A Core snapshot older than the version this state already followed (see the rules above). */
export function isStaleCoreSnapshot(
  state: AccountAuthenticationSnapshot,
  core: CoreLifecycleToAdopt
): boolean {
  if (state.lifecycleOperationId === null || state.lifecycleVersionMs === null) return false;
  return core.versionMs < state.lifecycleVersionMs;
}
