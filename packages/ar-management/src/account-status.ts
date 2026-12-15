/**
 * An end user's account status as the Admin API reads and sets it: the canonical account's
 * lifecycle state with its `metadata_json.status`, and the subject's lifecycle state.
 */
import {
  createEnvAccountAuthStateFollower,
  settleAccountLifecycle,
  transitionAccountLifecycleOnCore,
  type AccountAuthenticationLifecycle,
  type AccountLifecycleAudit,
  type CoreLifecycleCommitGate,
  type DatabaseAdapter,
  type Env,
  type PreparedStatement,
} from '@authrim/ar-lib-core';

function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export interface CanonicalAccountStatus {
  id: string;
  lifecycle_state: string;
  status: string;
  /** The lifecycle transition the account last took (version and operation), when recorded. */
  lifecycle_version_ms: number | null;
  lifecycle_operation_id: string | null;
}

export async function getCanonicalAccountStatus(
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string,
  expectedAccountId?: string
): Promise<CanonicalAccountStatus | null> {
  const account = await adapter.queryOne<{
    id: string;
    lifecycle_state: string;
    metadata_json: string | null;
  }>(
    `SELECT id, lifecycle_state, metadata_json FROM identity_accounts WHERE user_id = ? AND tenant_id = ?${expectedAccountId === undefined ? '' : ' AND id = ?'}`,
    [userId, tenantId, ...(expectedAccountId === undefined ? [] : [expectedAccountId])]
  );
  if (!account) return null;
  const metadata = parseJsonObject(account.metadata_json);
  return {
    id: account.id,
    lifecycle_state: account.lifecycle_state,
    status:
      typeof metadata.status === 'string'
        ? metadata.status
        : account.lifecycle_state === 'active'
          ? 'active'
          : account.lifecycle_state,
    lifecycle_version_ms:
      typeof metadata.lifecycle_version_ms === 'number' ? metadata.lifecycle_version_ms : null,
    lifecycle_operation_id:
      typeof metadata.lifecycle_operation_id === 'string' ? metadata.lifecycle_operation_id : null,
  };
}

/**
 * A transition refused by the rules every lifecycle writer shares: a deleted or deleting account,
 * the same operation with other content, or an authentication state already being deleted.
 */
export function isLifecycleTransitionRefused(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes('account_authentication_lifecycle_stale') ||
      error.message.includes('account_authentication_lifecycle_conflict') ||
      error.message.includes('account_authentication_lifecycle_terminal') ||
      error.message === 'account_lifecycle_conflict' ||
      error.message === 'account_lifecycle_terminal' ||
      error.message === 'lifecycle_divergence_terminal')
  );
}

/**
 * The account's authentication state settled from its Core account (Core decides), without
 * changing Core: an uninitialized state starts from Core, and one behind Core catches up.
 */
export async function initializeFromAccount(
  env: Env,
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<void> {
  await settleAccountLifecycle(
    { core: adapter, authState: createEnvAccountAuthStateFollower(env) },
    { tenantId, userId }
  );
}

/**
 * One lifecycle transition of an end user's account: a thin wrapper of AccountLifecycleService
 * (ar-lib-core `account-lifecycle`). Core decides, the authentication state follows: the Core
 * snapshot is settled into the authentication state first, then the account and its subject
 * change by a compare-and-set on that snapshot (with `coCommit`'s statements, such as the audit
 * marker, in the same batch), then the authentication state follows (revoking sessions when the
 * new lifecycle denies sign-in).
 *
 * `superseded`: Core already records a transition at or after `versionMs` by another operation.
 * Retrying the same operation returns `taken` (its earlier commit stands) and settles the
 * authentication state again.
 *
 * `onSessionsEnded`: called with the sessions the authentication state ended during this call.
 */
export async function transitionAccountLifecycle(
  env: Env,
  adapter: DatabaseAdapter,
  input: {
    tenantId: string;
    userId: string;
    /** A resolved internal account pin; other callers retain their existing legacy-ID lookup. */
    expectedAccountId?: string;
    /** The authentication state, and the account's status and lifecycle state. */
    lifecycle: AccountAuthenticationLifecycle;
    status: string;
    metadataPatch?: Record<string, unknown>;
    versionMs: number;
    operationId: string;
    /** Kept for callers; a denying lifecycle always revokes sessions (Core decides). */
    revokeSessions: boolean;
    onSessionsEnded?: (sessionIds: string[]) => void;
    coCommit?: (gate: CoreLifecycleCommitGate) => PreparedStatement[];
    /** The audit the change co-commits (account-lifecycle-audit.ts). */
    audit: AccountLifecycleAudit;
    /** Core already in the requested state: settle the authentication state, answer `taken`. */
    convergeOnTarget?: boolean;
    /**
     * A new request (an administrator's), `versionMs` taken when it was received. Like a job, it
     * is superseded by a transition recorded as requested at or after it; on a legacy row (no
     * recorded request time) it never is. Core's version is chosen apart from it.
     */
    newRequest?: boolean;
  }
): Promise<'taken' | 'superseded'> {
  const result = await transitionAccountLifecycleOnCore(
    { core: adapter, authState: createEnvAccountAuthStateFollower(env) },
    {
      tenantId: input.tenantId,
      userId: input.userId,
      ...(input.expectedAccountId !== undefined
        ? { expectedAccountId: input.expectedAccountId }
        : {}),
      lifecycleState: input.status === 'active' ? 'active' : input.status,
      status: input.status,
      ...(input.metadataPatch ? { metadataPatch: input.metadataPatch } : {}),
      operationId: input.operationId,
      // Request order: `versionMs` is when the work was asked for (an administrator's request
      // when received, fixed across retries), never the version Core runs it at.
      requestedVersionMs: input.versionMs,
      ...(input.newRequest ? { newRequest: true } : {}),
      ...(input.coCommit ? { coCommit: input.coCommit } : {}),
      audit: input.audit,
      ...(input.convergeOnTarget ? { convergeOnTarget: true } : {}),
      // Told as each step ends sessions, so a later failure never loses them.
      ...(input.onSessionsEnded ? { onSessionsEnded: input.onSessionsEnded } : {}),
    }
  );
  return result.outcome === 'superseded' ? 'superseded' : 'taken';
}
