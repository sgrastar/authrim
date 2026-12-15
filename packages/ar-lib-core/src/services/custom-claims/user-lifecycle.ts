import type { DatabaseSource } from '../../db';
import { ensureDatabaseAdapter } from '../../db';
import {
  CanonicalAccountRemovedError,
  isRemovedLifecycleState,
} from '../../repositories/identity/canonical-identity';
import type { Env } from '../../types/env';
import { createEnvAccountAuthStateFollower } from '../session-revocation-store';
import { readCoreLifecycleSnapshot } from '../account-lifecycle/core-store';
import { AccountLifecycleError } from '../account-lifecycle/decide';
import type { AccountLifecycleAudit } from '../account-lifecycle/audit';
import {
  settleAccountLifecycle,
  transitionAccountLifecycleOnCore,
  type AccountAuthStateFollower,
} from '../account-lifecycle/service';
import {
  getMissingRequiredCustomClaims,
  type GetMissingRequiredCustomClaimsParams,
  type MissingRequiredCustomClaim,
} from './write-validator';

/**
 * Account lifecycle stages are intentionally separate from operational account status.
 * status controls operational access (active/suspended/locked), while lifecycle_state
 * describes where the account is in its provisioning/completion journey.
 *
 * Planned values:
 * - invited
 * - pending_verification
 * - provisioning
 * - incomplete
 * - active
 * - dormant
 * - archived
 * - deprovisioned
 */
export type UserLifecycleState =
  | 'invited'
  | 'pending_verification'
  | 'provisioning'
  | 'incomplete'
  | 'active'
  | 'dormant'
  | 'archived'
  | 'deprovisioned';

export interface SyncUserLifecycleStateResult {
  lifecycleState: UserLifecycleState;
  missingRequiredFields: MissingRequiredCustomClaim[];
}

export interface SetUserLifecycleStateParams {
  db: DatabaseSource;
  tenantId: string;
  userId: string;
  lifecycleState: UserLifecycleState;
  accountAuthenticationEnv?: Pick<Env, 'SESSION_REVOCATION_STORE'>;
  accountAuthenticationOperationId?: string;
  /**
   * When the request that led here was received (defaults to this call's entry). A restriction
   * requested later than this always wins over this stage change.
   */
  requestedAtMs?: number;
  /** The audit the change co-commits (required: every lifecycle write is audited). */
  lifecycleAudit: AccountLifecycleAudit;
}

export interface SyncUserLifecycleStateParams extends GetMissingRequiredCustomClaimsParams {
  stateDb?: DatabaseSource;
  accountAuthenticationEnv?: Pick<Env, 'SESSION_REVOCATION_STORE'>;
  accountAuthenticationOperationId?: string;
  /**
   * When the request that led here was received (defaults to this call's entry). A restriction
   * requested later than this always wins over this stage change.
   */
  requestedAtMs?: number;
  lifecycleAudit: AccountLifecycleAudit;
}

/** No authentication state to follow (a caller without one): Core decides alone. */
const NO_AUTH_STATE_FOLLOWER: AccountAuthStateFollower = {
  none: true,
  async adopt() {
    return {
      state: {
        revokedAfterMs: null,
        lastLoginAtMs: null,
        lifecycle: null,
        lifecycleVersionMs: null,
        lifecycleOperationId: null,
      },
      endedSessionIds: [],
    };
  },
};

/**
 * Moves the account to a provisioning lifecycle stage through AccountLifecycleService (Core
 * decides; the authentication state follows: active only for `active`). The same stage again
 * settles the authentication state only. An account being deleted is never moved.
 */
const RESTRICTED_LIFECYCLE_STATES: ReadonlySet<string> = new Set([
  'suspended',
  'locked',
  'deprovisioned',
  'archived',
]);

export async function setUserLifecycleState(
  params: SetUserLifecycleStateParams
): Promise<UserLifecycleState> {
  const requestedAtMs = params.requestedAtMs ?? Date.now();
  const { db, tenantId, userId, lifecycleState } = params;
  const adapter = ensureDatabaseAdapter(db, 'custom-claims-lifecycle');
  const deps = {
    core: adapter,
    authState: params.accountAuthenticationEnv
      ? createEnvAccountAuthStateFollower(params.accountAuthenticationEnv)
      : NO_AUTH_STATE_FOLLOWER,
  };
  const snapshot = await readCoreLifecycleSnapshot(adapter, { tenantId, userId });
  if (!snapshot) return lifecycleState;
  // An account being deleted (or deleted) is not moved back to another state.
  if (isRemovedLifecycleState(snapshot.lifecycleState)) {
    throw new CanonicalAccountRemovedError();
  }
  // Required custom claims change a provisioning stage only: never lift (or replace) a
  // restriction set by an administrator or a directory, and never touch the subject's state.
  if (
    snapshot.lifecycleState === lifecycleState ||
    RESTRICTED_LIFECYCLE_STATES.has(snapshot.lifecycleState)
  ) {
    if (params.accountAuthenticationEnv) await settleAccountLifecycle(deps, { tenantId, userId });
    return snapshot.lifecycleState === lifecycleState
      ? lifecycleState
      : (snapshot.lifecycleState as UserLifecycleState);
  }
  try {
    const result = await transitionAccountLifecycleOnCore(deps, {
      tenantId,
      userId,
      lifecycleState,
      operationId: params.accountAuthenticationOperationId ?? crypto.randomUUID(),
      requestedVersionMs: requestedAtMs,
      newRequest: true,
      accountOnly: true,
      // Checked again on every attempt: a restriction committed after the read above wins.
      keepLifecycles: [...RESTRICTED_LIFECYCLE_STATES],
      audit: params.lifecycleAudit,
    });
    if (result.outcome === 'superseded')
      return result.snapshot.lifecycleState as UserLifecycleState;
  } catch (error) {
    if (
      error instanceof AccountLifecycleError &&
      (error.code === 'account_lifecycle_terminal' || error.code === 'account_not_found')
    ) {
      throw new CanonicalAccountRemovedError();
    }
    throw error;
  }
  return lifecycleState;
}

export async function syncUserLifecycleState(
  params: SyncUserLifecycleStateParams
): Promise<SyncUserLifecycleStateResult> {
  const requestedAtMs = params.requestedAtMs ?? Date.now();
  const { db, stateDb = params.schemaDb ?? db, tenantId, userId } = params;
  const missingRequiredFields = await getMissingRequiredCustomClaims(params);
  const lifecycleState: UserLifecycleState =
    missingRequiredFields.length > 0 ? 'incomplete' : 'active';

  await setUserLifecycleState({
    db: stateDb,
    tenantId,
    userId,
    lifecycleState,
    accountAuthenticationEnv: params.accountAuthenticationEnv,
    accountAuthenticationOperationId: params.accountAuthenticationOperationId,
    requestedAtMs,
    lifecycleAudit: params.lifecycleAudit,
  });

  return {
    lifecycleState,
    missingRequiredFields,
  };
}
