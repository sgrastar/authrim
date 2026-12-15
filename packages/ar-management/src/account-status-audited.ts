/**
 * Admin API lifecycle transitions of an end user's account, audited on both runtimes whatever
 * ADMIN_DIRECTORY_AUDIT_CO_COMMIT says (ar-lib-core `account-lifecycle/audit.ts`): the intent is
 * recorded in the Admin database first (refused when it cannot be: fail closed), the Core
 * compare-and-set commits in one batch with the intent's marker, and the outcome is recorded
 * after. An intent left without an outcome is settled against the account's own Core.
 *
 * A repeated request converges: when Core already holds the requested state, the authentication
 * state is settled from Core and the call succeeds (a retry repairs a follower that failed after
 * the Core commit).
 */
import type { Context } from 'hono';
import {
  ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE,
  AccountLifecycleError,
  isAccountLifecycleUnavailable,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { transitionAccountLifecycle } from './account-status';
import { accountLifecycleAuditFromContext } from './account-lifecycle-audit';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyContext = Context<any, any, any>;

export type AuditedLifecycleAction = 'user.suspended' | 'user.locked' | 'user.activated';

export async function transitionAccountLifecycleAudited(
  c: AnyContext,
  action: AuditedLifecycleAction,
  adapter: DatabaseAdapter,
  input: Omit<Parameters<typeof transitionAccountLifecycle>[2], 'coCommit' | 'audit'> & {
    intentMetadata?: Record<string, unknown>;
  }
): Promise<'taken' | 'superseded'> {
  const { intentMetadata, ...transition } = input;
  const audit = await accountLifecycleAuditFromContext(c, action, intentMetadata);
  return transitionAccountLifecycle(c.env as Env, adapter, {
    ...transition,
    audit,
    convergeOnTarget: true,
    newRequest: true,
  });
}

/** The Admin API answer for a lifecycle transition the shared rules refused; null otherwise. */
export function lifecycleErrorResponse(c: AnyContext, error: unknown): Response | null {
  const code =
    error instanceof AccountLifecycleError
      ? error.code
      : error instanceof Error && error.message === 'lifecycle_divergence_terminal'
        ? 'account_lifecycle_terminal'
        : null;
  if (code === 'account_not_found')
    return c.json({ error: 'not_found', error_description: 'User not found' }, 404);
  if (code === 'account_status_contended' || code === 'account_lifecycle_conflict')
    return c.json(
      {
        error: 'lifecycle_conflict',
        error_description: 'The account status changed meanwhile; read it and try again',
      },
      409
    );
  if (code === 'account_lifecycle_terminal')
    return c.json(
      {
        error: 'account_lifecycle_terminal',
        error_description: 'The account is being deleted or has been deleted',
      },
      409
    );
  if (isAuditUnavailable(error))
    return c.json(
      {
        error: 'account_lifecycle_audit_unavailable',
        error_description: 'The change cannot be audited now, so it was not made; try again',
      },
      503
    );
  if (code !== null)
    return c.json(
      {
        error: code,
        error_description: 'The account status cannot take this change',
      },
      409
    );
  if (isAccountLifecycleUnavailable(error))
    return c.json(
      {
        error: 'account_lifecycle_unavailable',
        error_description: 'The account status cannot be read now; try again',
      },
      503
    );
  return null;
}

function isAuditUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message === ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE;
}
