/**
 * The Admin API's answer to an account deletion's result (spec S6 PR 2a §7): `completed` → 200,
 * `accepted` → 202 with the deletion id (it finishes in the background), every refusal → 409 with
 * its own code. SCIM maps the same result in scim.ts.
 */
import type { Context } from 'hono';
import { getLogger, type Env } from '@authrim/ar-lib-core';
import type { AccountDeletionOutcome, AccountDeletionRunResult } from './account-deletion-runner';

type Refusal = Exclude<AccountDeletionOutcome, 'completed' | 'accepted'>;

const REFUSALS: Record<Refusal, { error: string; description: string }> = {
  superseded: {
    error: 'lifecycle_conflict',
    description: 'A later lifecycle request for this user was already recorded',
  },
  held: {
    error: 'legal_hold_active',
    description: 'User is under legal hold and cannot be deleted',
  },
  creation_in_flight: {
    error: 'account_creation_in_progress',
    description: 'The user is still being created; try again later',
  },
  deletion_in_progress: {
    error: 'account_deletion_in_progress',
    description: 'Another kind of deletion of this user is in progress',
  },
  not_deletable: {
    error: 'account_not_deletable',
    description: 'The user cannot be deleted in its current state',
  },
};

/** Whether the deletion was taken (completed now, or accepted and finishing in the background). */
export function accountDeletionTaken(result: AccountDeletionRunResult): boolean {
  return result.outcome === 'completed' || result.outcome === 'accepted';
}

/** The 409 of a refused deletion (null when it was taken). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function accountDeletionRefusalResponse(c: Context<any>, result: AccountDeletionRunResult) {
  if (accountDeletionTaken(result)) return null;
  const refusal = REFUSALS[result.outcome as Refusal];
  return c.json({ error: refusal.error, error_description: refusal.description }, 409);
}

/** The body of an accepted deletion's 202. */
export function accountDeletionAcceptedBody(
  result: AccountDeletionRunResult,
  extra: Record<string, unknown> = {}
) {
  return { status: 'accepted', deletion_id: result.deletionId, ...extra };
}

/**
 * A handler's own work after the deletion was taken (completed or accepted): its response-shaping
 * reads and its admin operation audit. Best effort: the deletion is durable and finishes on its
 * own, and the authoritative security record of it is the lifecycle audit (`user.deleted` /
 * `user.anonymized`) that the lifecycle service co-committed with the acceptance in Core. So a
 * failure here (a store down, an audit write lost) is logged and the answer stays 200/202, never
 * 500; null stands for the result. Work BEFORE acceptance is not wrapped: it still fails closed.
 */
export async function afterAccountDeletionTaken<T>(
  c: Context<{ Bindings: Env }>,
  step: string,
  work: () => Promise<T>
): Promise<T | null> {
  try {
    return await work();
  } catch (error) {
    getLogger(c)
      .module('ACCOUNT-DELETION')
      .warn('Post-acceptance step failed; the deletion stands', {
        action: 'account_deletion_after_acceptance',
        step,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    return null;
  }
}
