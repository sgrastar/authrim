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
  ACCOUNT_LIFECYCLE_OUTCOME_PREFIX,
  accountDeletionAuditAction,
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
  /** The caller's details for the acceptance's lifecycle audit (AccountDeletionRequest). */
  auditMetadata?: Record<string, unknown>;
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

/**
 * The runner's result, with the tombstone retention the request asked for (for the response), and
 * whether this request's acceptance was recorded as applied by its lifecycle audit: that outcome
 * (co-committed, naming the request's actor) is then the request's admin record, and the caller
 * writes no second one. False when this request only adopted a deletion already accepted, or its
 * outcome record did not land (reconciliation settles it later, as the system).
 */
export type DeleteAccountResult = AccountDeletionRunResult & {
  retentionDays: number;
  acceptanceAudited: boolean;
};

/**
 * The ports with an audit store that notes when this request's acceptance outcome is stored as
 * this request's own record: an outcome record (never an intent, never a reconciler's: that one
 * keeps the intent's action but carries no operation and names the system) under the acceptance's
 * action and operation (the deletion id; a finalize recorded visibly carries `<id>#deleted`), a
 * success, naming the request's actor, and
 * reported by the store as written with this content. A record the store kept from an earlier
 * commit under the same ID (`existing`: on D1, a receipt recovered for whatever was stored there,
 * say a reconciler's outcome), or a store that does not say, is not this request's record.
 */
function noteAcceptanceAudit(
  ports: AccountDeletionPorts,
  input: {
    kind: DeleteAccountInput['kind'];
    actor: DeleteAccountInput['actor'];
    deletionId: string;
  }
): { ports: AccountDeletionPorts; audited: () => boolean } {
  const store = ports.auditStore;
  const action = accountDeletionAuditAction(input.kind);
  const actorId = (actor: DeleteAccountInput['actor']) => actor.inline_metadata?.admin_actor_id;
  let audited = false;
  return {
    ports: {
      ...ports,
      auditStore: {
        exists: (id) => store.exists(id),
        pendingIntents: (query) => store.pendingIntents(query),
        async commit(row) {
          const result = await store.commit(row);
          if (
            result?.stored === 'written' &&
            row.action === action &&
            row.result === 'success' &&
            typeof row.id === 'string' &&
            row.id.startsWith(ACCOUNT_LIFECYCLE_OUTCOME_PREFIX) &&
            row.metadata?.lifecycle_operation_id === input.deletionId &&
            row.admin_user_id === input.actor.admin_user_id &&
            actorId(row) === actorId(input.actor)
          )
            audited = true;
          return result;
        },
      },
    },
    audited: () => audited,
  };
}

export async function deleteAccount(
  env: Env,
  input: DeleteAccountInput
): Promise<DeleteAccountResult> {
  const { tenantId, userId } = input;
  const basePorts =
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
  const noted = noteAcceptanceAudit(basePorts, {
    kind: input.kind,
    actor: input.actor,
    deletionId: await accountDeletionId(tenantId, `account:${userId}`),
  });
  const ports = noted.ports;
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
        ...(input.auditMetadata ? { auditMetadata: input.auditMetadata } : {}),
      },
    });
    return { ...result, retentionDays, acceptanceAudited: noted.audited() };
  } catch (error) {
    const deletionId = await accountDeletionId(tenantId, `account:${userId}`);
    if (error instanceof AccountDeletionInProgressError) {
      return {
        outcome: 'deletion_in_progress',
        deletionId,
        retentionDays,
        acceptanceAudited: noted.audited(),
      };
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
      return { outcome: 'accepted', deletionId, retentionDays, acceptanceAudited: noted.audited() };
    }
    throw error;
  }
}
