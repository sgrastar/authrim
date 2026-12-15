/**
 * Recovery of account deletions that stopped part way (spec S6 PR 2a §6). A deletion's removal
 * rows stay `prepared` until `verify` has passed and `mark_ready` ran, so `prepared` is the durable
 * "not yet verified" marker: this job finds accounts with old `prepared` rows on every account
 * source shard and runs the deletion again from its stored plan. An Admin or metadata database
 * outage therefore keeps an account here, however long it lasts.
 */
import {
  accountLifecycleAuditStore,
  createEnvAccountAuthStateFollower,
  ensureDatabaseAdapter,
  requireDedicatedAdminDatabaseAdapter,
  resolveAccountTombstonePolicy,
  resolveTenantMetadataContext,
  systemLifecycleAuditActor,
  validateAccountDirectoryRemovalPublication,
  type AccountDirectoryRemovalPublication,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { attemptImmediateAccountDirectoryRemovals } from './account-directory-removal-producer';
import { eraseAccountIdentifierValues } from './account-identifier-erasure';
import { runAccountDeletion, type AccountDeletionPorts } from './account-deletion-runner';
import { accountStoreResolverFromEnv } from './account-store-resolver';
import { loadLookupHmacRuntimeKeys } from './lookup-hmac-runtime';
import {
  auditSessionEndLogoutStarted,
  endedSessionsOf,
  enqueueSessionEndLogout,
  transitionEndingSessions,
  type AdminSessionEndTrigger,
} from './session-end-logout';

export const ACCOUNT_DELETION_RECOVERY_ACTOR = 'account-deletion-recovery';
export const ACCOUNT_DELETION_RECOVERY_CURSOR_KEY = 'account_deletion_recovery_cursor';
/** Rows younger than this belong to a deletion that may still be running. */
export const ACCOUNT_DELETION_RECOVERY_MIN_AGE_SECONDS = 300;
const PAGE = 5;
const DEFAULT_BUDGET_MS = 20_000;

/**
 * The spec's cursor is {bindingRef, tenantId, subjectId}; `shardId` is kept as well because the
 * shard listing pages by shard id (`listAccountDirectorySourceShards({afterShardId})`).
 */
interface RecoveryCursor {
  shardId: string | null;
  bindingRef: string | null;
  tenantId: string;
  subjectId: string;
}

const START: RecoveryCursor = { shardId: null, bindingRef: null, tenantId: '', subjectId: '' };

interface ScheduledJobLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>, error?: Error) => void;
}

export interface AccountDeletionRecoveryItem {
  bindingRef: string;
  core: DatabaseAdapter;
  tenantId: string;
  accountId: string;
}

export interface AccountDeletionRecoveryDeps {
  kv: { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> };
  listShards(input: {
    afterShardId: string | null;
    limit: number;
  }): Promise<Array<{ shardId: string; bindingRef: string }>>;
  core(bindingRef: string): DatabaseAdapter;
  runItem(item: AccountDeletionRecoveryItem): Promise<void>;
  nowMs(): number;
  /** The run stops before an item once this time is reached. */
  deadlineMs: number;
  log?: ScheduledJobLogger;
}

function parseCursor(value: string | null): RecoveryCursor {
  if (!value) return { ...START };
  try {
    const parsed = JSON.parse(value) as Partial<RecoveryCursor>;
    if (
      (parsed.shardId === null || typeof parsed.shardId === 'string') &&
      (parsed.bindingRef === null || typeof parsed.bindingRef === 'string') &&
      typeof parsed.tenantId === 'string' &&
      typeof parsed.subjectId === 'string'
    ) {
      return parsed as RecoveryCursor;
    }
  } catch {
    // A lost or unreadable cursor restarts from the beginning: that only delays.
  }
  return { ...START };
}

/**
 * One recovery run: from the saved cursor, the next page of accounts with old `prepared` removal
 * rows on the current shard, each run again; the cursor moves past each item, whatever its
 * outcome, and is saved after each. A short page moves to the next shard; after the last, the
 * cursor wraps and the run ends. The budget is checked before each item.
 */
export async function runAccountDeletionRecovery(
  deps: AccountDeletionRecoveryDeps
): Promise<{ attempted: number; failed: number }> {
  let cursor = parseCursor(await deps.kv.get(ACCOUNT_DELETION_RECOVERY_CURSOR_KEY));
  const save = () => deps.kv.put(ACCOUNT_DELETION_RECOVERY_CURSOR_KEY, JSON.stringify(cursor));
  let attempted = 0;
  let failed = 0;
  const visited = new Set<string>();
  for (;;) {
    if (cursor.shardId === null || cursor.bindingRef === null) {
      const [first] = await deps.listShards({ afterShardId: null, limit: 1 });
      if (!first) return { attempted, failed };
      cursor = {
        shardId: first.shardId,
        bindingRef: first.bindingRef,
        tenantId: '',
        subjectId: '',
      };
    }
    const shardId = cursor.shardId;
    const bindingRef = cursor.bindingRef;
    if (shardId === null || bindingRef === null) return { attempted, failed };
    if (visited.has(shardId)) return { attempted, failed };
    const core = deps.core(bindingRef);
    const items = await core.query<{ tenant_id: string; subject_id: string }>(
      `SELECT DISTINCT tenant_id, subject_id FROM core_event_outbox
        WHERE outbox_kind = 'account_routing' AND event_type = 'account_deleted'
          AND status = 'prepared'
          AND id LIKE 'account-routing-removal:account-delete:%' AND created_at < ?
          AND (tenant_id > ? OR (tenant_id = ? AND subject_id > ?))
        ORDER BY tenant_id, subject_id
        LIMIT ${PAGE}`,
      [
        Math.floor(deps.nowMs() / 1000) - ACCOUNT_DELETION_RECOVERY_MIN_AGE_SECONDS,
        cursor.tenantId,
        cursor.tenantId,
        cursor.subjectId,
      ],
      { consistencyClass: 'primary_required' }
    );
    for (const item of items) {
      if (deps.nowMs() >= deps.deadlineMs) return { attempted, failed };
      attempted += 1;
      try {
        await deps.runItem({
          bindingRef,
          core,
          tenantId: item.tenant_id,
          accountId: item.subject_id,
        });
      } catch (error) {
        failed += 1;
        deps.log?.warn('Account deletion recovery item deferred', {
          tenantId: item.tenant_id,
          error: error instanceof Error ? error.message : 'unknown',
        });
      }
      cursor = { ...cursor, tenantId: item.tenant_id, subjectId: item.subject_id };
      await save();
    }
    if (items.length === PAGE) continue;
    visited.add(shardId);
    const [next] = await deps.listShards({ afterShardId: shardId, limit: 1 });
    cursor = next
      ? { shardId: next.shardId, bindingRef: next.bindingRef, tenantId: '', subjectId: '' }
      : { ...START };
    await save();
    if (!next) return { attempted, failed };
  }
}

function databaseBinding(env: Env, bindingRef: string): DatabaseAdapter {
  const binding = accountStoreResolverFromEnv(env).byBindingRef(bindingRef);
  if (!binding || typeof binding !== 'object') {
    throw new Error('account_deletion_recovery_binding_unavailable');
  }
  return ensureDatabaseAdapter(binding, `account-deletion-recovery:${bindingRef}`);
}

/** The PII binding of the deletion's route (its rows' `routeProjection`). */
async function piiBindingRef(core: DatabaseAdapter, item: AccountDeletionRecoveryItem) {
  const row = await core.queryOne<{ payload_json: string }>(
    `SELECT payload_json FROM core_event_outbox
      WHERE tenant_id = ? AND outbox_kind = 'account_routing' AND subject_id = ?
        AND event_type = 'account_deleted' AND id LIKE 'account-routing-removal:account-delete:%'
      ORDER BY id LIMIT 1`,
    [item.tenantId, item.accountId],
    { consistencyClass: 'primary_required' }
  );
  if (!row) throw new Error('account_deletion_recovery_route_missing');
  const publication = await validateAccountDirectoryRemovalPublication(
    JSON.parse(row.payload_json) as AccountDirectoryRemovalPublication
  );
  const target = publication.routeProjection.targets.find(
    (candidate) => candidate.dataRole === 'tenant_pii'
  );
  if (!target) throw new Error('account_deletion_recovery_pii_route_missing');
  return target.bindingRef;
}

/** The runner's ports on Workers, for one account. */
export function accountDeletionPortsFromEnv(
  env: Env,
  input: {
    tenantId: string;
    userId: string;
    stores: AccountDeletionPorts['stores'];
    source: string;
    /**
     * Who the relying-party logout of the ended sessions names (an administrator, a SCIM client;
     * the anonymized user by its hash): `system:<source>` and `user.deleted` when absent.
     */
    logoutTrigger?: Omit<AdminSessionEndTrigger, 'operationId'>;
  }
): AccountDeletionPorts {
  const { tenantId, userId } = input;
  const actor = systemLifecycleAuditActor(input.source);
  const logoutTrigger = (operationId: string): AdminSessionEndTrigger => ({
    action: 'user.deleted',
    actorId: `system:${input.source}`,
    ...input.logoutTrigger,
    operationId,
  });
  return {
    stores: input.stores,
    authState: createEnvAccountAuthStateFollower(env),
    auditStore: accountLifecycleAuditStore(env),
    readKeys: async () => (await loadLookupHmacRuntimeKeys(env)).readKeys,
    async endSessions(transition) {
      const ended: Parameters<typeof transitionEndingSessions>[1] = [];
      await transitionEndingSessions(env, ended, { tenantId, userId, ...transition });
      if (ended.length === 0) return;
      const trigger = logoutTrigger(transition.operationId);
      try {
        const jobIds = await enqueueSessionEndLogout(env, { tenantId, sessions: ended, trigger });
        await auditSessionEndLogoutStarted(env, { tenantId, sessions: ended, trigger, jobIds });
      } catch {
        // The sessions are ended; their downstream logout is best effort, as on the other paths.
      }
    },
    async sessionsEnded({ sessionIds, operationId }) {
      const ended = endedSessionsOf(userId, sessionIds);
      const trigger = logoutTrigger(operationId);
      const jobIds = await enqueueSessionEndLogout(env, { tenantId, sessions: ended, trigger });
      await auditSessionEndLogoutStarted(env, { tenantId, sessions: ended, trigger, jobIds });
    },
    eraseIdentifierValues: () => eraseAccountIdentifierValues(env, { tenantId, userId, ban: true }),
    async attemptImmediate(publications) {
      await attemptImmediateAccountDirectoryRemovals(env.ACCOUNT_DIRECTORY, publications);
    },
    tenantRetentionDays: async () =>
      (await resolveAccountTombstonePolicy(env, tenantId)).retentionDays,
    ...(env.REBAC_CACHE ? { rebacCache: env.REBAC_CACHE } : {}),
    systemActor: actor,
  };
}

/** The `*\/5` interactive admin cron's recovery run, on every account source shard. */
export async function processAccountDeletionRecovery(
  env: Env,
  log: ScheduledJobLogger,
  options: {
    budgetMs?: number;
    now?: () => number;
    /** Where the run's cursor is kept; `AUTHRIM_CONFIG` when absent (Cloudflare). */
    cursorStore?: AccountDeletionRecoveryDeps['kv'];
  } = {}
): Promise<{ attempted: number; failed: number }> {
  const now = options.now ?? Date.now;
  const kv = env.AUTHRIM_CONFIG;
  const cursorStore =
    options.cursorStore ??
    (kv
      ? {
          get: (key: string) => kv.get(key),
          put: (key: string, value: string) => kv.put(key, value),
        }
      : null);
  if (!cursorStore || !env.CONTROL?.listAccountDirectorySourceShards) {
    return { attempted: 0, failed: 0 };
  }
  const control = env.CONTROL;
  return runAccountDeletionRecovery({
    kv: cursorStore,
    listShards: async (input) =>
      (await control.listAccountDirectorySourceShards(input)).map((shard) => ({
        shardId: shard.shardId,
        bindingRef: shard.bindingRef,
      })),
    core: (bindingRef) => databaseBinding(env, bindingRef),
    nowMs: now,
    deadlineMs: now() + (options.budgetMs ?? DEFAULT_BUDGET_MS),
    log,
    async runItem(item) {
      const account = await item.core.queryOne<{ user_id: string | null }>(
        `SELECT user_id FROM identity_accounts WHERE tenant_id = ? AND id = ?`,
        [item.tenantId, item.accountId],
        { consistencyClass: 'primary_required' }
      );
      if (!account?.user_id) throw new Error('account_deletion_recovery_account_missing');
      const metadata = await resolveTenantMetadataContext(env, item.tenantId);
      const stores = {
        core: item.core,
        pii: databaseBinding(env, await piiBindingRef(item.core, item)),
        admin: requireDedicatedAdminDatabaseAdapter(env, 'account-deletion-recovery'),
        metadata: ensureDatabaseAdapter(metadata.coreDb, 'account-deletion-recovery-metadata'),
      };
      await runAccountDeletion(
        accountDeletionPortsFromEnv(env, {
          tenantId: item.tenantId,
          userId: account.user_id,
          stores,
          source: ACCOUNT_DELETION_RECOVERY_ACTOR,
        }),
        { tenantId: item.tenantId, userId: account.user_id }
      );
    },
  });
}
