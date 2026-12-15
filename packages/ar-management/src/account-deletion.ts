/**
 * A routed account's full deletion as a caller asks for it (spec S6 PR 2a §7): the administrator's
 * delete and anonymize, SCIM's delete (single and Bulk) and the clean-up of unfinished sign-ups.
 * Each runs the shared runner (account-deletion-runner.ts) with its request: the plan is decided
 * at acceptance and stored, and every later step (and a retry, recovery or restore) runs from it.
 *
 * The caller maps the result (§7): `completed`, `accepted` (the deletion is durable and finishes
 * in the background: 202), and the refusals. A failure after the runner started converges to
 * `accepted` when the account holds the deletion (read from the primary): recovery finishes it.
 */
import type { KVNamespace } from '@cloudflare/workers-types';
import {
  accountDeletionId,
  ensureDatabaseAdapter,
  invalidateSubjectRBACCache,
  readCoreLifecycleSnapshot,
  requireDedicatedAdminDatabaseAdapter,
  resolveTenantMetadataContext,
  type AccountDeletionKind,
  type AccountLifecycleAuditActor,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { accountDeletionPortsFromEnv } from './account-deletion-recovery';
import {
  AccountDeletionInProgressError,
  isAccountDeletionTaken,
  runAccountDeletion,
  type AccountDeletionPorts,
  type AccountDeletionRunResult,
} from './account-deletion-runner';
import { prepareAccountTombstone } from './account-tombstone-write';
import type { AdminSessionEndTrigger } from './session-end-logout';

export interface DeleteAccountInput {
  tenantId: string;
  userId: string;
  /** The account's own Core and PII databases (its route). */
  core: DatabaseAdapter;
  pii: DatabaseAdapter;
  kind: AccountDeletionKind;
  /** The plan's source (`admin_user_delete`, `admin_user_anonymize`, `scim_delete`, ...). */
  source: string;
  /**
   * The address the tombstone keeps a keyed fingerprint of (null: none, as for an unfinished
   * sign-up's, which may sign up again).
   */
  email: string | null | undefined;
  tombstone: { deletedBy: string; reason: string; metadata: Record<string, unknown> };
  /** Who asked (the lifecycle audit intents' actor). */
  actor: AccountLifecycleAuditActor;
  /** When the request was received, captured first in the handler (request order). */
  requestedAtMs: number;
  /** A new request (an administrator's, SCIM's): a recorded later request supersedes it. */
  newRequest?: boolean;
  /** Who the logout of the sessions the deletion ends names (`system:<source>` when absent). */
  logoutTrigger?: Omit<AdminSessionEndTrigger, 'operationId'>;
  /** Tests only: the runner's ports instead of the env's. */
  ports?: AccountDeletionPorts;
}

/**
 * The subject's own authorization rows on its account database: its direct role assignments and
 * every group membership row (manual, SCIM, rule, dynamic, invitation), in one batch. Group
 * definitions and group role grants (tenant metadata) are shared and stay. Idempotent.
 */
export async function deleteAccountAuthorizationRows(
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string },
  cache?: KVNamespace
): Promise<void> {
  await core.batch([
    {
      sql: 'DELETE FROM role_assignments WHERE tenant_id = ? AND subject_id = ?',
      params: [input.tenantId, input.userId],
    },
    {
      sql: 'DELETE FROM group_memberships WHERE tenant_id = ? AND subject_id = ?',
      params: [input.tenantId, input.userId],
    },
    {
      sql: 'DELETE FROM dynamic_group_evaluations WHERE tenant_id = ? AND user_id = ?',
      params: [input.tenantId, input.userId],
    },
  ]);
  if (cache) await invalidateSubjectRBACCache(cache, input.tenantId, input.userId);
}

/** The runner's result, with the tombstone retention the request asked for (for the response). */
export type DeleteAccountResult = AccountDeletionRunResult & { retentionDays: number };

export async function deleteAccount(
  env: Env,
  input: DeleteAccountInput
): Promise<DeleteAccountResult> {
  const { tenantId, userId } = input;
  const ports =
    input.ports ??
    accountDeletionPortsFromEnv(env, {
      tenantId,
      userId,
      stores: {
        core: input.core,
        pii: input.pii,
        admin: requireDedicatedAdminDatabaseAdapter(env, 'account-deletion'),
        metadata: ensureDatabaseAdapter(
          (await resolveTenantMetadataContext(env, tenantId)).coreDb,
          'account-deletion-metadata'
        ),
      },
      source: input.source,
      ...(input.logoutTrigger ? { logoutTrigger: input.logoutTrigger } : {}),
    });
  // Decided before anything changes: the address's keyed fingerprint and the tenant's retention.
  const prepared = await prepareAccountTombstone(env, { tenantId, email: input.email });
  const retentionDays = prepared.retentionDays;
  try {
    const result = await runAccountDeletion(ports, {
      tenantId,
      userId,
      request: {
        kind: input.kind,
        source: input.source,
        deletedBy: input.tombstone.deletedBy,
        reason: input.tombstone.reason,
        tombstone: {
          emailIndex: prepared.emailBlindIndex,
          retentionDays: prepared.retentionDays,
          metadata: input.tombstone.metadata,
        },
        actor: input.actor,
        requestedVersionMs: input.requestedAtMs,
        ...(input.newRequest ? { newRequest: true } : {}),
      },
    });
    return { ...result, retentionDays };
  } catch (error) {
    const deletionId = await accountDeletionId(tenantId, `account:${userId}`);
    if (error instanceof AccountDeletionInProgressError) {
      return { outcome: 'deletion_in_progress', deletionId, retentionDays };
    }
    // Accepted before it failed: durable, and recovery finishes it.
    const snapshot = await readCoreLifecycleSnapshot(
      input.core,
      { tenantId, userId, expectedAccountId: `account:${userId}` },
      { deletion: true }
    ).catch(() => null);
    // The runner's own adoption rule (a restored legacy deletion adopted through its accept row too).
    const taken =
      snapshot !== null &&
      (await isAccountDeletionTaken(input.core, snapshot, {
        tenantId,
        userId,
        accountId: `account:${userId}`,
        deletionId,
      }).catch(() => false));
    if (taken) {
      return { outcome: 'accepted', deletionId, retentionDays };
    }
    throw error;
  }
}
