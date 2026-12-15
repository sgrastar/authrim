/**
 * The restore stage `reassert_deletions` (account deletion spec §4 "Restore"). A restore keeps a
 * deleted or deleting account's deletion record (state, op id, plan) but not its routing
 * bookkeeping, and its PII, Admin, authz and metadata snapshots may be older than Core. Before the
 * restored tenant can take traffic, every restored `deleting` and `deleted` account is run again
 * through `runAccountDeletion({ mode: 'reassert' })` on the restore's explicit stores: the runner
 * owns the step table; this module only pages the accounts and builds the route.
 *
 * Restore code never imports the deletion steps: it calls the runner (a structural test pins it).
 */
import {
  ensureDatabaseAdapter,
  validateAccountRouteProjection,
  type AccountDeletionStores,
  type AccountDirectoryRemovalPublication,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { accountDeletionPortsFromEnv } from './account-deletion-recovery';
import { runAccountDeletion, type AccountDeletionPorts } from './account-deletion-runner';
import { eraseAccountIdentifierValues } from './account-identifier-erasure';

/** The actor of the restore's attempts (`system:restore-reassert`). */
export const ACCOUNT_DELETION_REASSERT_SOURCE = 'restore-reassert';
/** Accounts per page: each runs every deletion step, so pages stay small. */
export const ACCOUNT_DELETION_REASSERT_PAGE = 10;

type RouteProjection = AccountDirectoryRemovalPublication['routeProjection'];

export interface AccountDeletionReassertTarget {
  stores: AccountDeletionStores;
  /** The restored account's route, but for its own generation (read from Core per account). */
  residencyPolicyId: string;
  targets: RouteProjection['targets'];
}

export interface AccountDeletionReassertCursor {
  afterCreatedAt: number;
  afterId: string;
}

export interface AccountDeletionReassertPageResult {
  cursor: AccountDeletionReassertCursor;
  done: boolean;
  reasserted: number;
}

interface RestoredDeletionRow {
  id: string;
  user_id: string | null;
  created_at: number | string;
  account_route_generation: number | string;
}

/**
 * One page: the restored accounts in `deleting`/`deleted` after `cursor`, from restored
 * `identity_accounts` only (no outbox precondition: routing rows are not restored), each run in
 * reassert mode. `done` once a page comes back short. A failing account fails the page; the cursor
 * is only moved by the caller's checkpoint, so the page is run again.
 */
export async function reassertAccountDeletionsPage(input: {
  tenantId: string;
  target: AccountDeletionReassertTarget;
  cursor: AccountDeletionReassertCursor;
  portsFor: (userId: string) => AccountDeletionPorts;
  limit?: number;
  /** Stops before the next account once true (the caller checkpoints the cursor reached). */
  outOfTime?: () => boolean;
}): Promise<AccountDeletionReassertPageResult> {
  const limit = input.limit ?? ACCOUNT_DELETION_REASSERT_PAGE;
  const rows = await input.target.stores.core.query<RestoredDeletionRow>(
    `SELECT id, user_id, created_at, account_route_generation FROM identity_accounts
      WHERE tenant_id = ? AND lifecycle_state IN ('deleting', 'deleted')
        AND (created_at > ? OR (created_at = ? AND id > ?))
      ORDER BY created_at, id LIMIT ?`,
    [
      input.tenantId,
      input.cursor.afterCreatedAt,
      input.cursor.afterCreatedAt,
      input.cursor.afterId,
      limit,
    ],
    { consistencyClass: 'primary_required' }
  );
  let cursor = input.cursor;
  let reasserted = 0;
  for (const row of rows) {
    if (input.outOfTime?.()) return { cursor, done: false, reasserted };
    const userId = row.user_id;
    if (!userId || row.id !== `account:${userId}`) {
      throw new Error('account_deletion_reassert_account_invalid');
    }
    await runAccountDeletion(input.portsFor(userId), {
      tenantId: input.tenantId,
      userId,
      mode: 'reassert',
      routeProjection: reassertRouteProjection(input.target, row.account_route_generation),
    });
    reasserted += 1;
    cursor = { afterCreatedAt: Number(row.created_at), afterId: row.id };
  }
  return { cursor, done: rows.length < limit, reasserted };
}

/** The route of a restored account whose routing rows are gone: the restore's target set. */
export function reassertRouteProjection(
  target: Pick<AccountDeletionReassertTarget, 'residencyPolicyId' | 'targets'>,
  accountRouteGeneration: number | string
): RouteProjection {
  return validateAccountRouteProjection({
    schemaVersion: 1,
    accountRouteGeneration: Number(accountRouteGeneration),
    residencyPolicyId: target.residencyPolicyId,
    targets: target.targets.map((entry) => ({ ...entry })),
  });
}

/**
 * The runner's ports for a restore: the env's for the authentication state, keys and audit, the
 * restore's explicit Admin store for the identifier erasure, and the restore's actor.
 */
export function accountDeletionReassertPortsFromEnv(
  env: Env,
  input: { tenantId: string; userId: string; stores: AccountDeletionStores }
): AccountDeletionPorts {
  return {
    ...accountDeletionPortsFromEnv(env, {
      tenantId: input.tenantId,
      userId: input.userId,
      stores: input.stores,
      source: ACCOUNT_DELETION_REASSERT_SOURCE,
    }),
    eraseIdentifierValues: () =>
      eraseAccountIdentifierValues(env, {
        tenantId: input.tenantId,
        userId: input.userId,
        ban: true,
        admin: input.stores.admin,
      }),
  };
}

/** A D1 binding of the env by its binding name (a recovery's or restore's target). */
export function reassertBinding(env: Env, bindingRef: string, purpose: string): DatabaseAdapter {
  const binding = (env as unknown as Record<string, unknown>)[bindingRef];
  if (!binding || typeof binding !== 'object') {
    throw new Error('account_deletion_reassert_binding_unavailable');
  }
  return ensureDatabaseAdapter(binding as D1Database, `${purpose}:${bindingRef}`);
}
