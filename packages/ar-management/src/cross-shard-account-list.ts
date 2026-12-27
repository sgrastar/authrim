import type { D1Database } from '@cloudflare/workers-types';
import { CompactSign, compactVerify, decodeProtectedHeader } from 'jose';
import {
  buildReadShardMetadataQuery,
  createLookupBlindIndexes,
  isDatabaseAdapter,
  isValidPersistedUserId,
  loadVerifiedLookupBucketAssignmentProvider,
  LookupRouteResolver,
  parseShardMetadataCoordinationRow,
  validateAccountDirectoryPublication,
  validateAccountDirectoryRemovalPublication,
  validateCrossShardAccountCursor,
  type AccountDirectoryPublication,
  type AccountDirectoryRemovalPublication,
  type AccountRouteSource,
  type CrossShardAccountCursor,
  type DatabaseSource,
  type Env,
  type LookupIdentifierKind,
  type ResolvedTenantDatabaseSource,
} from '@authrim/ar-lib-core';
import {
  accountDeletionAcceptOperationId,
  accountDeletionAcceptRowId,
  accountDeletionId,
} from '@authrim/ar-lib-core/services/account-lifecycle/deletion-plan';
import { loadLookupHmacRuntimeKeys } from './lookup-hmac-runtime';
import { accountStoreResolverFromEnv, noRetryDatabaseAdapter } from './account-store-resolver';
import { AdminContactReadBatch } from './admin-contact-read-batch';

const MAX_SHARDS = 32;
const MAX_LIMIT = 100;
const FANOUT_CONCURRENCY = 4;
const CURSOR_TTL_SECONDS = 15 * 60;
const CURSOR_TYPE = 'authrim-cross-shard-account-list+jws';
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;

export interface CrossShardAccountListInput {
  tenantId: string;
  limit?: number;
  cursor?: string;
  accountType?: string;
  accountTypes?: string[];
  includeInactive?: boolean;
  /** Also list suspended and locked accounts, so an administrator can find them to restore them. */
  includeRestricted?: boolean;
}

/** Fixed lifecycle states of an account list; the SQL is built from this allowlist only. */
function listLifecycleStates(
  input: Pick<CrossShardAccountListInput, 'includeInactive' | 'includeRestricted'>
): readonly string[] {
  if (input.includeRestricted === true) return ['active', 'deprovisioned', 'suspended', 'locked'];
  return input.includeInactive === true ? ['active', 'deprovisioned'] : ['active'];
}

function lifecycleStateClause(states: readonly string[]): string {
  return states.length === 1
    ? `account.lifecycle_state = '${states[0]}'`
    : `account.lifecycle_state IN (${states.map((state) => `'${state}'`).join(', ')})`;
}

export interface CrossShardAccountListItem {
  id: string;
  legacyUserId: string;
  tenantId: string;
  accountType: string;
  lifecycleState: string;
  displayLabel: string | null;
  createdAt: number;
  coreBindingRef: string;
  piiBindingRef: string;
}

export interface CrossShardAccountListPage {
  items: CrossShardAccountListItem[];
  nextCursor: string | null;
}

export interface CrossShardDashboardStats {
  activeUsers: number;
  totalUsers: number;
  newUsersToday: number;
  loginsToday: number;
}

export interface CrossShardRecentLogin {
  account: CrossShardAccountListItem;
  activityId: string;
  timestamp: number;
}

interface AccountRow {
  id: string;
  user_id: string;
  tenant_id: string;
  account_type: string;
  lifecycle_state: string;
  display_label: string | null;
  created_at: number;
  account_route_generation: number;
  payload_json: string;
  metadata_json?: string | null;
}

interface Candidate extends CrossShardAccountListItem {
  shardId: string;
}

interface RecentLoginRow extends AccountRow {
  login_at: number;
}

interface RecentLoginCandidate extends CrossShardRecentLogin {
  shardId: string;
}

interface LocalCursor {
  createdAt: number;
  id: string;
}

function d1Source(source: ResolvedTenantDatabaseSource['source']): D1Database {
  if (!source || typeof source !== 'object') {
    throw new Error('cross_shard_account_binding_unavailable');
  }
  const candidate = source as Partial<D1Database>;
  if (typeof candidate.withSession !== 'function' || typeof candidate.prepare !== 'function') {
    throw new Error('cross_shard_account_binding_unavailable');
  }
  return source as D1Database;
}

function cursorKey(secret: string | undefined): Uint8Array {
  if (!secret || new TextEncoder().encode(secret).byteLength < 32) {
    throw new Error('cross_shard_cursor_signing_key_unavailable');
  }
  return new TextEncoder().encode(secret);
}

function localCursor(value: string | null): LocalCursor | null {
  if (value === null) return null;
  if (value.length > 512) throw new Error('invalid_shard_cursor');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error('invalid_shard_cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_shard_cursor');
  }
  const row = parsed as Record<string, unknown>;
  if (
    !Number.isSafeInteger(row.createdAt) ||
    (row.createdAt as number) < 0 ||
    typeof row.id !== 'string' ||
    !SAFE_ID.test(row.id)
  ) {
    throw new Error('invalid_shard_cursor');
  }
  return { createdAt: row.createdAt as number, id: row.id };
}

function encodeLocalCursor(item: CrossShardAccountListItem): string {
  return JSON.stringify({ createdAt: item.createdAt, id: item.id });
}

async function digestHex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function queryHash(input: {
  tenantId: string;
  accountType: string | null;
  accountTypes?: string[];
  lifecycleStates: readonly string[];
}): Promise<string> {
  return digestHex(
    JSON.stringify({
      tenantId: input.tenantId,
      accountType: input.accountType,
      ...(input.accountTypes ? { accountTypes: input.accountTypes } : {}),
      publicationState: 'active',
      lifecycleState: input.lifecycleStates,
      sort: 'created_at_desc,id_desc',
    })
  );
}

async function shardSetGeneration(shards: ActiveAccountShard[]): Promise<number> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      JSON.stringify(
        shards.map((shard) => [
          shard.shardId,
          shard.bindingRef,
          shard.residencyPartition,
          shard.routeGeneration,
        ])
      )
    )
  );
  const bytes = new Uint8Array(digest);
  let generation = 0;
  for (let index = 0; index < 6; index += 1) generation = generation * 256 + bytes[index];
  return generation || 1;
}

async function encodeCursor(cursor: CrossShardAccountCursor, secret: string): Promise<string> {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(cursor)))
    .setProtectedHeader({ alg: 'HS256', typ: CURSOR_TYPE })
    .sign(cursorKey(secret));
}

async function decodeCursor(token: string, secret: string): Promise<CrossShardAccountCursor> {
  if (token.length > 16_384) throw new Error('invalid_cross_shard_cursor');
  let header;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    throw new Error('invalid_cross_shard_cursor');
  }
  if (
    header.alg !== 'HS256' ||
    header.typ !== CURSOR_TYPE ||
    Object.keys(header).some((key) => key !== 'alg' && key !== 'typ')
  ) {
    throw new Error('invalid_cross_shard_cursor');
  }
  let payload: Uint8Array;
  try {
    payload = (await compactVerify(token, cursorKey(secret))).payload;
  } catch {
    throw new Error('invalid_cross_shard_cursor');
  }
  try {
    return JSON.parse(new TextDecoder().decode(payload)) as CrossShardAccountCursor;
  } catch {
    throw new Error('invalid_cross_shard_cursor');
  }
}

async function mapConcurrent<T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (next < values.length) {
      const index = next;
      next += 1;
      results[index] = await mapper(values[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

interface ActiveAccountShard {
  dataRole: 'tenant_core/users' | 'tenant_pii';
  residencyPartition: string;
  shardId: string;
  bindingRef: string;
  routeGeneration: number;
  /** D1 (validated as a D1 binding) or a runtime port's adapter. */
  source: DatabaseSource;
}

function validateRouteSources(
  value: AccountRouteSource[],
  dataRole: ActiveAccountShard['dataRole']
): Map<string, ActiveAccountShard> {
  if (value.length > MAX_SHARDS) throw new Error('cross_shard_account_fanout_limit_exceeded');
  const result = new Map<string, ActiveAccountShard>();
  for (const resolved of value) {
    const shard: ActiveAccountShard = {
      dataRole,
      residencyPartition: resolved.residencyPartition,
      shardId: resolved.shardId,
      bindingRef: resolved.bindingRef,
      routeGeneration: resolved.routeGeneration,
      source: isDatabaseAdapter(resolved.store) ? resolved.store : d1Source(resolved.store),
    };
    if (
      resolved.dataRole !== dataRole ||
      !SAFE_ID.test(shard.shardId) ||
      !/^[A-Z][A-Z0-9_]{0,127}$/u.test(shard.bindingRef) ||
      !Number.isSafeInteger(shard.routeGeneration) ||
      shard.routeGeneration < 1 ||
      result.has(shard.shardId)
    ) {
      throw new Error('cross_shard_account_source_invalid');
    }
    result.set(shard.shardId, shard);
  }
  return result;
}

async function activeRouteSources(
  env: Env,
  tenantId: string
): Promise<{
  core: Map<string, ActiveAccountShard>;
  pii: Map<string, ActiveAccountShard>;
}> {
  // Workers: the registry, MAX_SHARDS stores at FANOUT_CONCURRENCY (account-store-resolver.ts).
  const stores = accountStoreResolverFromEnv(env);
  const [core, pii] = await Promise.all([
    stores.activeSources(tenantId, 'tenant_core/users'),
    stores.activeSources(tenantId, 'tenant_pii'),
  ]);
  return {
    core: validateRouteSources(core, 'tenant_core/users'),
    pii: validateRouteSources(pii, 'tenant_pii'),
  };
}

async function validatedAccountRoute(input: {
  row: AccountRow;
  tenantId: string;
  coreShard: ActiveAccountShard;
  piiShards: ReadonlyMap<string, ActiveAccountShard>;
  /**
   * The payload is a deletion's accept row (the `account_delete` fallback for a restored
   * deletion), not the account's creation row: a removal publication with this operation id.
   */
  acceptOperationId?: string;
}): Promise<{ coreBindingRef: string; piiBindingRef: string }> {
  let raw: unknown;
  try {
    raw = JSON.parse(input.row.payload_json) as unknown;
  } catch {
    throw new Error('cross_shard_account_route_invalid');
  }
  let publication: AccountDirectoryPublication | AccountDirectoryRemovalPublication;
  try {
    if (input.acceptOperationId === undefined) {
      publication = await validateAccountDirectoryPublication(raw as AccountDirectoryPublication);
    } else {
      const removal = await validateAccountDirectoryRemovalPublication(
        raw as AccountDirectoryRemovalPublication
      );
      if (removal.scope !== 'account' || removal.operationId !== input.acceptOperationId) {
        throw new Error('cross_shard_account_route_invalid');
      }
      publication = removal;
    }
  } catch {
    throw new Error('cross_shard_account_route_invalid');
  }
  if (
    publication.tenantId !== input.tenantId ||
    publication.accountId !== input.row.id ||
    publication.routeProjection.accountRouteGeneration !== input.row.account_route_generation
  ) {
    throw new Error('cross_shard_account_route_invalid');
  }
  const coreTargets = publication.routeProjection.targets.filter(
    (target) => target.dataRole === 'tenant_core/users'
  );
  const piiTargets = publication.routeProjection.targets.filter(
    (target) => target.dataRole === 'tenant_pii'
  );
  if (coreTargets.length !== 1 || piiTargets.length !== 1) {
    throw new Error('cross_shard_account_route_invalid');
  }
  const core = coreTargets[0];
  const pii = piiTargets[0];
  const activePii = input.piiShards.get(pii.shardId);
  if (
    core.shardId !== input.coreShard.shardId ||
    core.bindingRef !== input.coreShard.bindingRef ||
    core.residencyPartition !== input.coreShard.residencyPartition ||
    core.requiredBindingRouteGeneration > input.coreShard.routeGeneration ||
    !activePii ||
    pii.bindingRef !== activePii.bindingRef ||
    pii.residencyPartition !== activePii.residencyPartition ||
    pii.requiredBindingRouteGeneration > activePii.routeGeneration ||
    core.residencyPartition !== pii.residencyPartition
  ) {
    throw new Error('cross_shard_account_route_invalid');
  }
  return { coreBindingRef: core.bindingRef, piiBindingRef: pii.bindingRef };
}

export class CrossShardAccountListService {
  constructor(
    private readonly env: Env,
    private readonly now: () => number
  ) {}

  async list(input: CrossShardAccountListInput): Promise<CrossShardAccountListPage> {
    if (!SAFE_ID.test(input.tenantId)) throw new Error('invalid_cross_shard_account_tenant');
    const limit = input.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new Error('invalid_cross_shard_account_limit');
    }
    const accountType = input.accountType?.trim() || null;
    if (accountType !== null && !SAFE_ID.test(accountType)) {
      throw new Error('invalid_cross_shard_account_type');
    }
    const accountTypes =
      input.accountTypes === undefined ? undefined : [...new Set(input.accountTypes)].sort();
    if (
      accountTypes &&
      (accountType !== null ||
        accountTypes.length === 0 ||
        accountTypes.length > 10 ||
        accountTypes.some((type) => !SAFE_ID.test(type)))
    ) {
      throw new Error('invalid_cross_shard_account_type');
    }
    const sources = await activeRouteSources(this.env, input.tenantId);
    const piiShards = sources.pii;
    const sortedShards = [...sources.core.values()].sort((left, right) =>
      left.shardId.localeCompare(right.shardId)
    );
    if (
      sortedShards.some(
        (shard, index) =>
          !SAFE_ID.test(shard.shardId) ||
          !/^[A-Z][A-Z0-9_]{0,127}$/u.test(shard.bindingRef) ||
          !Number.isSafeInteger(shard.routeGeneration) ||
          shard.routeGeneration < 1 ||
          (index > 0 && sortedShards[index - 1].shardId === shard.shardId)
      )
    ) {
      throw new Error('cross_shard_account_source_invalid');
    }
    const now = this.now();
    const generation = await shardSetGeneration(sortedShards);
    const lifecycleStates = listLifecycleStates(input);
    const expectedQueryHash = await queryHash({
      tenantId: input.tenantId,
      accountType,
      accountTypes,
      lifecycleStates,
    });
    const secret = this.env.LOGGING_CURSOR_HMAC_SECRET;
    const decoded = input.cursor ? await decodeCursor(input.cursor, secret ?? '') : null;
    const cursor = decoded
      ? validateCrossShardAccountCursor(decoded, {
          tenantId: input.tenantId,
          shardSetGeneration: generation,
          queryHash: expectedQueryHash,
          now,
        })
      : null;
    const positions = new Map(
      (
        cursor?.shardCursors ??
        sortedShards.map((shard) => ({ shardId: shard.shardId, cursor: null }))
      ).map((position) => [position.shardId, position.cursor])
    );
    if (
      positions.size !== sortedShards.length ||
      sortedShards.some((shard) => !positions.has(shard.shardId))
    ) {
      throw new Error('cursor_stale');
    }
    const pages = await mapConcurrent(sortedShards, FANOUT_CONCURRENCY, async (shard) => {
      const position = localCursor(positions.get(shard.shardId) ?? null);
      const session = d1Source(shard.source).withSession('first-unconstrained');
      const clauses = [
        `account.tenant_id = ?`,
        lifecycleStateClause(lifecycleStates),
        `account.directory_publication_state = 'active'`,
        ...(accountType ? [`account.account_type = ?`] : []),
        ...(accountTypes
          ? [`account.account_type IN (${accountTypes.map(() => '?').join(', ')})`]
          : []),
        ...(position
          ? [`(account.created_at < ? OR (account.created_at = ? AND account.id < ?))`]
          : []),
      ];
      const params: unknown[] = [
        input.tenantId,
        ...(accountType ? [accountType] : []),
        ...(accountTypes ?? []),
        ...(position ? [position.createdAt, position.createdAt, position.id] : []),
        limit + 1,
      ];
      const response = await session
        .prepare(
          `SELECT account.id, account.user_id, account.tenant_id, account.account_type,
                  account.lifecycle_state, account.display_label, account.created_at,
                  account.account_route_generation, outbox.payload_json
              FROM identity_accounts account
              JOIN core_event_outbox outbox
                ON outbox.tenant_id = account.tenant_id
               AND outbox.outbox_kind = 'account_routing'
               AND outbox.subject_id = account.id
               AND outbox.event_type = 'account_created'
               AND outbox.route_generation = account.account_route_generation
               AND outbox.status = 'succeeded'
             WHERE ${clauses.join(' AND ')}
             ORDER BY account.created_at DESC, account.id DESC LIMIT ?`
        )
        .bind(...params)
        .all<AccountRow>();
      if (response.results.length > limit + 1) {
        throw new Error('cross_shard_account_page_invalid');
      }
      return Promise.all(
        response.results.map<Promise<Candidate>>(async (row) => {
          if (
            row.tenant_id !== input.tenantId ||
            !SAFE_ID.test(row.id) ||
            !isValidPersistedUserId(row.user_id) ||
            !Number.isSafeInteger(row.created_at) ||
            row.created_at < 0
          ) {
            throw new Error('cross_shard_account_row_invalid');
          }
          const route = await validatedAccountRoute({
            row,
            tenantId: input.tenantId,
            coreShard: shard,
            piiShards,
          });
          return {
            id: row.id,
            legacyUserId: row.user_id,
            tenantId: row.tenant_id,
            accountType: row.account_type,
            lifecycleState: row.lifecycle_state,
            displayLabel: row.display_label,
            createdAt: row.created_at,
            coreBindingRef: route.coreBindingRef,
            piiBindingRef: route.piiBindingRef,
            shardId: shard.shardId,
          };
        })
      );
    });
    const candidates = pages
      .flat()
      .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id));
    const selected = candidates.slice(0, limit);
    const nextPositions = new Map(positions);
    for (const item of selected) nextPositions.set(item.shardId, encodeLocalCursor(item));
    const hasMore = candidates.length > selected.length;
    const nextCursor = hasMore
      ? await encodeCursor(
          {
            schemaVersion: 1,
            tenantId: input.tenantId,
            shardSetGeneration: generation,
            queryHash: expectedQueryHash,
            issuedAt: now,
            expiresAt: now + CURSOR_TTL_SECONDS,
            shardCursors: sortedShards.map((shard) => ({
              shardId: shard.shardId,
              cursor: nextPositions.get(shard.shardId) ?? null,
            })),
          },
          secret ?? ''
        )
      : null;
    return {
      items: selected.map(({ shardId: _shardId, ...item }) => item),
      nextCursor,
    };
  }

  async count(
    input: Omit<CrossShardAccountListInput, 'limit' | 'cursor' | 'accountTypes'>
  ): Promise<number> {
    if (!SAFE_ID.test(input.tenantId)) throw new Error('invalid_cross_shard_account_tenant');
    const accountType = input.accountType?.trim() || null;
    if (accountType !== null && !SAFE_ID.test(accountType)) {
      throw new Error('invalid_cross_shard_account_type');
    }
    const sources = await activeRouteSources(this.env, input.tenantId);
    const includeInactive = input.includeInactive === true;
    const counts = await mapConcurrent(
      [...sources.core.values()],
      FANOUT_CONCURRENCY,
      async (shard) => {
        const clauses = [
          `account.tenant_id = ?`,
          includeInactive
            ? `account.lifecycle_state IN ('active', 'deprovisioned')`
            : `account.lifecycle_state = 'active'`,
          `account.directory_publication_state = 'active'`,
          ...(accountType ? [`account.account_type = ?`] : []),
        ];
        const row = await d1Source(shard.source)
          .withSession('first-unconstrained')
          .prepare(
            `SELECT COUNT(*) AS total
               FROM identity_accounts account
               JOIN core_event_outbox outbox
                 ON outbox.tenant_id = account.tenant_id
                AND outbox.outbox_kind = 'account_routing'
                AND outbox.subject_id = account.id
                AND outbox.event_type = 'account_created'
                AND outbox.route_generation = account.account_route_generation
                AND outbox.status = 'succeeded'
              WHERE ${clauses.join(' AND ')}`
          )
          .bind(input.tenantId, ...(accountType ? [accountType] : []))
          .first<{ total: number }>();
        if (!row || !Number.isSafeInteger(row.total) || row.total < 0) {
          throw new Error('cross_shard_account_count_invalid');
        }
        return row.total;
      }
    );
    return counts.reduce((total, count) => total + count, 0);
  }

  async dashboardStats(input: {
    tenantId: string;
    activeSince: number;
    todayStart: number;
  }): Promise<CrossShardDashboardStats> {
    if (!SAFE_ID.test(input.tenantId)) throw new Error('invalid_cross_shard_account_tenant');
    if (
      !Number.isSafeInteger(input.activeSince) ||
      input.activeSince < 0 ||
      !Number.isSafeInteger(input.todayStart) ||
      input.todayStart < input.activeSince
    ) {
      throw new Error('invalid_cross_shard_dashboard_range');
    }

    const sources = await activeRouteSources(this.env, input.tenantId);
    const shardStats = await mapConcurrent(
      [...sources.core.values()],
      FANOUT_CONCURRENCY,
      async (shard) => {
        const session = d1Source(shard.source).withSession('first-unconstrained');
        const accountRow = await session
          .prepare(
            `SELECT COUNT(*) AS total_users,
                    CAST(COALESCE(SUM(CASE WHEN account.created_at >= ? THEN 1 ELSE 0 END), 0) AS BIGINT)
                      AS new_users_today,
                    CAST(COALESCE(SUM(CASE WHEN account.last_login_at IS NOT NULL AND account.last_login_at >= ? THEN 1 ELSE 0 END), 0) AS BIGINT)
                      AS active_users,
                    CAST(COALESCE(SUM(CASE WHEN account.last_login_at IS NOT NULL AND account.last_login_at >= ? THEN 1 ELSE 0 END), 0) AS BIGINT)
                      AS logins_today
               FROM identity_accounts account
               JOIN core_event_outbox outbox
                 ON outbox.tenant_id = account.tenant_id
                AND outbox.outbox_kind = 'account_routing'
                AND outbox.subject_id = account.id
                AND outbox.event_type = 'account_created'
                AND outbox.route_generation = account.account_route_generation
                AND outbox.status = 'succeeded'
              WHERE account.tenant_id = ?
                AND account.account_type = 'user'
                AND account.lifecycle_state = 'active'
                AND account.directory_publication_state = 'active'`
          )
          .bind(input.todayStart, input.activeSince, input.todayStart, input.tenantId)
          .first<{
            total_users: number;
            new_users_today: number;
            active_users: number;
            logins_today: number;
          }>();
        const values = {
          activeUsers: Number(accountRow?.active_users ?? 0),
          totalUsers: Number(accountRow?.total_users ?? 0),
          newUsersToday: Number(accountRow?.new_users_today ?? 0),
          loginsToday: Number(accountRow?.logins_today ?? 0),
        };
        if (Object.values(values).some((value) => !Number.isSafeInteger(value) || value < 0)) {
          throw new Error('cross_shard_dashboard_stats_invalid');
        }
        return values;
      }
    );

    return shardStats.reduce<CrossShardDashboardStats>(
      (total, shard) => ({
        activeUsers: total.activeUsers + shard.activeUsers,
        totalUsers: total.totalUsers + shard.totalUsers,
        newUsersToday: total.newUsersToday + shard.newUsersToday,
        loginsToday: total.loginsToday + shard.loginsToday,
      }),
      { activeUsers: 0, totalUsers: 0, newUsersToday: 0, loginsToday: 0 }
    );
  }

  async recentLogins(input: {
    tenantId: string;
    limit?: number;
  }): Promise<CrossShardRecentLogin[]> {
    if (!SAFE_ID.test(input.tenantId)) throw new Error('invalid_cross_shard_account_tenant');
    const limit = input.limit ?? 10;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new Error('invalid_cross_shard_account_limit');
    }

    const sources = await activeRouteSources(this.env, input.tenantId);
    const pages = await mapConcurrent(
      [...sources.core.values()],
      FANOUT_CONCURRENCY,
      async (shard) => {
        const response = await d1Source(shard.source)
          .withSession('first-unconstrained')
          .prepare(
            `SELECT account.id, account.user_id, account.tenant_id, account.account_type,
                    account.lifecycle_state, account.display_label, account.created_at,
                    account.account_route_generation, outbox.payload_json,
                    account.last_login_at AS login_at
               FROM identity_accounts account
               JOIN core_event_outbox outbox
                 ON outbox.tenant_id = account.tenant_id
                AND outbox.outbox_kind = 'account_routing'
                AND outbox.subject_id = account.id
                AND outbox.event_type = 'account_created'
                AND outbox.route_generation = account.account_route_generation
                AND outbox.status = 'succeeded'
              WHERE account.tenant_id = ?
                AND account.account_type = 'user'
                AND account.lifecycle_state = 'active'
                AND account.directory_publication_state = 'active'
                AND account.last_login_at IS NOT NULL
              ORDER BY login_at DESC, account.id DESC
              LIMIT ?`
          )
          .bind(input.tenantId, limit)
          .all<RecentLoginRow>();

        return Promise.all(
          response.results.map<Promise<RecentLoginCandidate>>(async (row) => {
            if (
              !Number.isSafeInteger(row.login_at) ||
              row.login_at < 0 ||
              row.tenant_id !== input.tenantId ||
              !SAFE_ID.test(row.id) ||
              !isValidPersistedUserId(row.user_id)
            ) {
              throw new Error('cross_shard_recent_login_invalid');
            }
            const route = await validatedAccountRoute({
              row,
              tenantId: input.tenantId,
              coreShard: shard,
              piiShards: sources.pii,
            });
            return {
              account: {
                id: row.id,
                legacyUserId: row.user_id,
                tenantId: row.tenant_id,
                accountType: row.account_type,
                lifecycleState: row.lifecycle_state,
                displayLabel: row.display_label,
                createdAt: row.created_at,
                coreBindingRef: route.coreBindingRef,
                piiBindingRef: route.piiBindingRef,
              },
              activityId: row.id,
              timestamp: row.login_at,
              shardId: shard.shardId,
            };
          })
        );
      }
    );

    return pages
      .flat()
      .sort(
        (left, right) =>
          right.timestamp - left.timestamp || right.activityId.localeCompare(left.activityId)
      )
      .slice(0, limit)
      .map(({ shardId: _shardId, ...item }) => item);
  }
}

interface ExactAccountRow extends AccountRow {
  directory_publication_state: string;
}

interface BoundShardMetadataRow {
  binding_ref: string;
  data_role: string;
  residency_partition: string;
}

/**
 * active_search: active accounts; account_lifecycle: active or deprovisioned; account_delete: any
 * account in any lifecycle and publication state (the deletion runner's precondition decides
 * eligibility; spec S6 PR 2a §7); admin_view: any account not deleted (suspended and locked too),
 * to show who it is.
 */
type ExactAccountSearchPurpose =
  | 'active_search'
  | 'account_lifecycle'
  | 'account_delete'
  | 'admin_view';

function exactAccountStateClause(purpose: ExactAccountSearchPurpose): string {
  return purpose === 'account_delete'
    ? ''
    : purpose === 'account_lifecycle'
      ? "AND account.lifecycle_state IN ('active', 'deprovisioned') AND account.directory_publication_state = 'active'"
      : purpose === 'admin_view'
        ? "AND account.lifecycle_state NOT IN ('deleting', 'deleted') AND account.directory_publication_state = 'active'"
        : "AND account.lifecycle_state = 'active' AND account.directory_publication_state = 'active'";
}

/**
 * The PII owner row an account must have for each purpose. One place, so the Lookup path and the
 * fan-out paths cannot treat a purpose differently. `account_delete` requires none: the deletion
 * creates the erasing anchor when there is no PII row (spec §7), so only the route's PII shard is
 * checked.
 */
function exactAccountPiiOwnerSql(
  purpose: Exclude<ExactAccountSearchPurpose, 'account_delete'>
): string {
  return purpose === 'account_lifecycle' || purpose === 'admin_view'
    ? `SELECT user_id AS owner_id FROM account_pii_records
           WHERE tenant_id = ? AND user_id = ? LIMIT 1`
    : `SELECT user_id AS owner_id FROM account_pii_records
           WHERE tenant_id = ? AND user_id = ?
             AND lifecycle_state = 'active' LIMIT 1`;
}

/**
 * The creation row an account resolves through. `account_delete` takes it in any status
 * (`prepared`, `leased`, `blocked` after a deletion of an unpublished account, `succeeded`).
 */
function creationOutboxStatusClause(purpose: ExactAccountSearchPurpose): string {
  return purpose === 'account_delete' ? '' : "AND outbox.status = 'succeeded'";
}

/** The PII owner check of a resolved account (none for `account_delete`). */
async function verifyPiiOwner(
  source: DatabaseSource,
  purpose: ExactAccountSearchPurpose,
  tenantId: string,
  userId: string
): Promise<boolean> {
  if (purpose === 'account_delete') return true;
  const row = await noRetryDatabaseAdapter(source, 'cross-shard-account-pii').queryOne<{
    owner_id: string;
  }>(exactAccountPiiOwnerSql(purpose), [tenantId, userId]);
  return row?.owner_id === userId;
}

async function primaryAccountRow(
  target: { source: D1Database },
  tenantId: string,
  accountId: string,
  purpose: ExactAccountSearchPurpose
): Promise<ExactAccountRow | null> {
  const stateClause = exactAccountStateClause(purpose).replaceAll('account.', '');
  return target.source
    .withSession('first-primary')
    .prepare(
      `SELECT id, user_id, tenant_id, account_type, lifecycle_state, display_label,
              created_at, account_route_generation, directory_publication_state, '' AS payload_json
         FROM identity_accounts
        WHERE tenant_id = ? AND id = ? ${stateClause}
        LIMIT 1`
    )
    .bind(tenantId, accountId)
    .first<ExactAccountRow>();
}

async function findAccountLifecycleByFanout(input: {
  env: Env;
  tenantId: string;
  accountId: string;
  legacyUserId: string;
  purpose: Exclude<ExactAccountSearchPurpose, 'active_search'>;
}): Promise<CrossShardAccountListItem[]> {
  const sources = await activeRouteSources(input.env, input.tenantId);
  const candidates = (
    await mapConcurrent([...sources.core.values()], FANOUT_CONCURRENCY, async (shard) => {
      const row = await noRetryDatabaseAdapter(
        shard.source,
        'cross-shard-account-core'
      ).queryOne<ExactAccountRow>(
        `SELECT account.id, account.user_id, account.tenant_id, account.account_type,
                  account.lifecycle_state, account.display_label, account.created_at,
                  account.account_route_generation, account.directory_publication_state,
                  outbox.payload_json
             FROM identity_accounts account
             JOIN core_event_outbox outbox
               ON outbox.tenant_id = account.tenant_id
              AND outbox.outbox_kind = 'account_routing'
              AND outbox.subject_id = account.id
              AND outbox.event_type = 'account_created'
              AND outbox.route_generation = account.account_route_generation
              ${creationOutboxStatusClause(input.purpose)}
            WHERE account.tenant_id = ?
              AND (account.id = ? OR account.user_id = ?)
              ${exactAccountStateClause(input.purpose)}
            LIMIT 1`,
        [input.tenantId, input.accountId, input.legacyUserId]
      );
      return row ? { row, shard } : null;
    })
  ).filter(
    (candidate): candidate is { row: ExactAccountRow; shard: ActiveAccountShard } => !!candidate
  );
  if (candidates.length === 0) {
    const bound = await findAccountLifecycleAcrossBoundShards(input);
    if (bound.length > 0 || input.purpose !== 'account_delete') return bound;
    return findRestoredDeletionByAcceptRow({ ...input, sources });
  }
  if (candidates.length !== 1) throw new Error('cross_shard_account_search_ambiguous');

  const { row, shard } = candidates[0];
  if (
    row.account_type !== 'user' ||
    row.user_id !== input.legacyUserId ||
    !isValidPersistedUserId(row.user_id)
  ) {
    return [];
  }
  const route = await validatedAccountRoute({
    row,
    tenantId: input.tenantId,
    coreShard: shard,
    piiShards: sources.pii,
  });
  const pii = [...sources.pii.values()].find(
    (candidate) => candidate.bindingRef === route.piiBindingRef
  );
  if (!pii) throw new Error('cross_shard_account_route_invalid');
  if (!(await verifyPiiOwner(pii.source, input.purpose, input.tenantId, row.user_id))) {
    throw new Error('cross_shard_account_pii_owner_invalid');
  }
  return [
    {
      id: row.id,
      legacyUserId: row.user_id,
      tenantId: row.tenant_id,
      accountType: row.account_type,
      lifecycleState: row.lifecycle_state,
      displayLabel: row.display_label,
      createdAt: row.created_at,
      coreBindingRef: route.coreBindingRef,
      piiBindingRef: route.piiBindingRef,
    },
  ];
}

/**
 * The `account_delete` accept-row fallback (spec §7): a deletion restored into a target without
 * its routing rows (rebuilt, not restored) has no creation row, but the restore's reassert stage
 * rebuilt its accept row. Live accounts never match (the lifecycle condition); they stay
 * unresolved until routing is rebuilt (limit G-R).
 */
async function findRestoredDeletionByAcceptRow(input: {
  tenantId: string;
  accountId: string;
  legacyUserId: string;
  sources: Awaited<ReturnType<typeof activeRouteSources>>;
}): Promise<CrossShardAccountListItem[]> {
  const deletionId = await accountDeletionId(input.tenantId, input.accountId);
  const candidates = (
    await mapConcurrent([...input.sources.core.values()], FANOUT_CONCURRENCY, async (shard) => {
      const row = await noRetryDatabaseAdapter(
        shard.source,
        'cross-shard-account-core'
      ).queryOne<ExactAccountRow>(
        `SELECT account.id, account.user_id, account.tenant_id, account.account_type,
                  account.lifecycle_state, account.display_label, account.created_at,
                  account.account_route_generation, account.directory_publication_state,
                  outbox.payload_json
             FROM identity_accounts account
             JOIN core_event_outbox outbox
               ON outbox.tenant_id = account.tenant_id
              AND outbox.outbox_kind = 'account_routing'
              AND outbox.subject_id = account.id
              AND outbox.event_type = 'account_deleted'
              AND outbox.id = ?
              AND outbox.route_generation = account.account_route_generation
            WHERE account.tenant_id = ?
              AND (account.id = ? OR account.user_id = ?)
              AND account.lifecycle_state IN ('deleting', 'deleted')
            LIMIT 1`,
        [
          accountDeletionAcceptRowId(deletionId),
          input.tenantId,
          input.accountId,
          input.legacyUserId,
        ]
      );
      return row ? { row, shard } : null;
    })
  ).filter(
    (candidate): candidate is { row: ExactAccountRow; shard: ActiveAccountShard } => !!candidate
  );
  if (candidates.length === 0) return [];
  if (candidates.length !== 1) throw new Error('cross_shard_account_search_ambiguous');
  const { row, shard } = candidates[0];
  if (
    row.account_type !== 'user' ||
    row.id !== input.accountId ||
    row.user_id !== input.legacyUserId ||
    !isValidPersistedUserId(row.user_id)
  ) {
    return [];
  }
  const route = await validatedAccountRoute({
    row,
    tenantId: input.tenantId,
    coreShard: shard,
    piiShards: input.sources.pii,
    acceptOperationId: accountDeletionAcceptOperationId(deletionId),
  });
  return [
    {
      id: row.id,
      legacyUserId: row.user_id,
      tenantId: row.tenant_id,
      accountType: row.account_type,
      lifecycleState: row.lifecycle_state,
      displayLabel: row.display_label,
      createdAt: row.created_at,
      coreBindingRef: route.coreBindingRef,
      piiBindingRef: route.piiBindingRef,
    },
  ];
}

async function findAccountLifecycleAcrossBoundShards(input: {
  env: Env;
  tenantId: string;
  accountId: string;
  legacyUserId: string;
  purpose: Exclude<ExactAccountSearchPurpose, 'active_search'>;
}): Promise<CrossShardAccountListItem[]> {
  // Workers: the bound D1 bindings (SAFE_BINDING_REF, at most MAX_SHARDS * 4); none elsewhere.
  const bound = (await accountStoreResolverFromEnv(input.env).boundCoreSources?.()) ?? [];
  const boundCoreCandidates = await mapConcurrent(
    bound,
    FANOUT_CONCURRENCY,
    async ({ bindingRef, store }) => {
      try {
        const source = isDatabaseAdapter(store) ? store : d1Source(store);
        const coreMetaQuery = buildReadShardMetadataQuery('tenant_core/users');
        // Each read in its own primary session, as before.
        const rawCoreMetadata = await noRetryDatabaseAdapter(
          source,
          'cross-shard-account-bound-core'
        ).queryOne<Record<string, unknown>>(coreMetaQuery.sql, coreMetaQuery.params);
        const metadata = coreMetaQuery.consolidated
          ? parseShardMetadataCoordinationRow(rawCoreMetadata)
          : (rawCoreMetadata as BoundShardMetadataRow | null);
        if (metadata?.binding_ref !== bindingRef || metadata.data_role !== 'tenant_core/users') {
          return null;
        }
        const row = await noRetryDatabaseAdapter(
          source,
          'cross-shard-account-bound-core'
        ).queryOne<ExactAccountRow>(
          `SELECT account.id, account.user_id, account.tenant_id, account.account_type,
                    account.lifecycle_state, account.display_label, account.created_at,
                    account.account_route_generation, account.directory_publication_state,
                    outbox.payload_json
               FROM identity_accounts account
               JOIN core_event_outbox outbox
                 ON outbox.tenant_id = account.tenant_id
                AND outbox.outbox_kind = 'account_routing'
                AND outbox.subject_id = account.id
                AND outbox.event_type = 'account_created'
                AND outbox.route_generation = account.account_route_generation
                ${creationOutboxStatusClause(input.purpose)}
              WHERE account.tenant_id = ?
                AND (account.id = ? OR account.user_id = ?)
                ${exactAccountStateClause(input.purpose)}
              LIMIT 1`,
          [input.tenantId, input.accountId, input.legacyUserId]
        );
        return row ? { bindingRef, metadata, row, source } : null;
      } catch {
        return null;
      }
    }
  );
  const matches = boundCoreCandidates.filter(
    (
      candidate
    ): candidate is {
      bindingRef: string;
      metadata: BoundShardMetadataRow;
      row: ExactAccountRow;
      source: DatabaseSource;
    } => !!candidate
  );
  if (matches.length === 0) return [];
  if (matches.length !== 1) throw new Error('cross_shard_account_search_ambiguous');
  const { bindingRef, metadata, row } = matches[0];
  if (
    row.account_type !== 'user' ||
    row.tenant_id !== input.tenantId ||
    row.user_id !== input.legacyUserId ||
    !isValidPersistedUserId(row.user_id)
  ) {
    return [];
  }
  let publication: AccountDirectoryPublication;
  try {
    publication = await validateAccountDirectoryPublication(JSON.parse(row.payload_json));
  } catch {
    throw new Error('cross_shard_account_route_invalid');
  }
  const coreTargets = publication.routeProjection.targets.filter(
    (target) => target.dataRole === 'tenant_core/users'
  );
  const piiTargets = publication.routeProjection.targets.filter(
    (target) => target.dataRole === 'tenant_pii'
  );
  if (
    publication.tenantId !== input.tenantId ||
    publication.accountId !== row.id ||
    publication.routeProjection.accountRouteGeneration !== row.account_route_generation ||
    coreTargets.length !== 1 ||
    piiTargets.length !== 1 ||
    coreTargets[0].bindingRef !== bindingRef ||
    coreTargets[0].residencyPartition !== metadata.residency_partition
  ) {
    throw new Error('cross_shard_account_route_invalid');
  }
  const piiTarget = piiTargets[0];
  const piiValue = (input.env as unknown as Record<string, unknown>)[piiTarget.bindingRef];
  const piiSource = d1Source(piiValue as ResolvedTenantDatabaseSource['source']);
  const piiMetaQuery = buildReadShardMetadataQuery('tenant_pii');
  const rawPiiMetadata = await noRetryDatabaseAdapter(
    piiSource,
    'cross-shard-account-bound-pii'
  ).queryOne<Record<string, unknown>>(piiMetaQuery.sql, piiMetaQuery.params);
  const piiMetadata = piiMetaQuery.consolidated
    ? parseShardMetadataCoordinationRow(rawPiiMetadata)
    : (rawPiiMetadata as BoundShardMetadataRow | null);
  if (
    piiMetadata?.binding_ref !== piiTarget.bindingRef ||
    piiMetadata.data_role !== 'tenant_pii' ||
    piiMetadata.residency_partition !== piiTarget.residencyPartition ||
    piiTarget.residencyPartition !== coreTargets[0].residencyPartition
  ) {
    throw new Error('cross_shard_account_route_invalid');
  }
  if (!(await verifyPiiOwner(piiSource, input.purpose, input.tenantId, row.user_id))) {
    throw new Error('cross_shard_account_pii_owner_invalid');
  }
  return [
    {
      id: row.id,
      legacyUserId: row.user_id,
      tenantId: row.tenant_id,
      accountType: row.account_type,
      lifecycleState: row.lifecycle_state,
      displayLabel: row.display_label,
      createdAt: row.created_at,
      coreBindingRef: bindingRef,
      piiBindingRef: piiTarget.bindingRef,
    },
  ];
}

export class CrossShardAccountExactSearchService {
  constructor(private readonly env: Env) {}

  /** Current signed inventory only: unknown owners are absent, never guessed from other bindings. */
  async findAdminContacts(input: {
    tenantId: string;
    userIds: readonly string[];
  }): Promise<Map<string, CrossShardAccountListItem>> {
    const userIds = [...new Set(input.userIds)];
    if (
      !SAFE_ID.test(input.tenantId) ||
      userIds.length > 500 ||
      userIds.some((id) => !isValidPersistedUserId(id))
    ) {
      throw new Error('invalid_cross_shard_account_search');
    }
    if (!userIds.length) return new Map();
    const registry = this.env.TENANT_RUNTIME_REGISTRY;
    if (!registry || !this.env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS) {
      throw new Error('cross_shard_account_lookup_registry_unavailable');
    }
    // All role/shard resolutions see exactly the same signed snapshot and generation bytes.
    // Only get(text) is used by the canonical resolver; no global cache or KV writes are added.
    const pinned = new Map<string, Promise<string | null>>();
    const registryView = {
      get: (key: string) => {
        let read = pinned.get(key);
        if (!read) {
          read = registry.get(key);
          pinned.set(key, read);
        }
        return read;
      },
    };
    const env = new Proxy(this.env, {
      get: (target, key, receiver): unknown =>
        key === 'TENANT_RUNTIME_REGISTRY' ? registryView : Reflect.get(target, key, receiver),
    });
    const sources = await activeRouteSources(env, input.tenantId);
    const reads = new AdminContactReadBatch();
    const candidates = new Map<
      string,
      Array<{ row: ExactAccountRow; shard: ActiveAccountShard }>
    >();
    await Promise.all(
      [...sources.core.values()].flatMap((shard) => {
        const tasks: Promise<void>[] = [];
        // tenant + 2 * 49 IDs stays below D1's 100 bound parameters per statement.
        for (let offset = 0; offset < userIds.length; offset += 49) {
          const ids = userIds.slice(offset, offset + 49);
          const placeholders = ids.map(() => '?').join(',');
          tasks.push(
            reads
              .adapter(shard.source)
              .query<ExactAccountRow>(
                `SELECT account.id, account.user_id, account.tenant_id, account.account_type,
                  account.lifecycle_state, account.display_label, account.created_at,
                  account.account_route_generation, account.directory_publication_state,
                  outbox.payload_json
             FROM identity_accounts account
             JOIN core_event_outbox outbox
               ON outbox.tenant_id = account.tenant_id
              AND outbox.outbox_kind = 'account_routing'
              AND outbox.subject_id = account.id
              AND outbox.event_type = 'account_created'
              AND outbox.route_generation = account.account_route_generation
              AND outbox.status = 'succeeded'
            WHERE account.tenant_id = ?
              AND (account.id IN (${placeholders}) OR account.user_id IN (${placeholders}))
              ${exactAccountStateClause('admin_view')}`,
                [
                  input.tenantId,
                  ...ids.map((id) => (id.startsWith('account:') ? id : `account:${id}`)),
                  ...ids,
                ]
              )
              .then((rows) => {
                for (const row of rows) {
                  for (const id of ids) {
                    if (
                      row.id !== (id.startsWith('account:') ? id : `account:${id}`) &&
                      row.user_id !== id
                    )
                      continue;
                    const matches = candidates.get(id) ?? [];
                    matches.push({ row, shard });
                    candidates.set(id, matches);
                  }
                }
              })
          );
        }
        return tasks;
      })
    );
    const routes = new Map<string, CrossShardAccountListItem>();
    for (const [id, matches] of candidates) {
      if (matches.length !== 1) throw new Error('cross_shard_account_search_ambiguous');
      const { row, shard } = matches[0];
      if (row.tenant_id !== input.tenantId) throw new Error('cross_shard_account_route_invalid');
      if (row.account_type !== 'user' || row.user_id !== id || !isValidPersistedUserId(row.user_id))
        continue;
      const route = await validatedAccountRoute({
        row,
        tenantId: input.tenantId,
        coreShard: shard,
        piiShards: sources.pii,
      });
      routes.set(id, {
        id: row.id,
        legacyUserId: row.user_id,
        tenantId: row.tenant_id,
        accountType: row.account_type,
        lifecycleState: row.lifecycle_state,
        displayLabel: row.display_label,
        createdAt: row.created_at,
        ...route,
      });
    }
    await Promise.all(
      [...sources.pii.values()].flatMap((shard) => {
        const ids = [...routes]
          .filter(([, route]) => route.piiBindingRef === shard.bindingRef)
          .map(([id]) => id);
        const tasks: Promise<void>[] = [];
        for (let offset = 0; offset < ids.length; offset += 99) {
          const chunk = ids.slice(offset, offset + 99);
          tasks.push(
            reads
              .adapter(shard.source)
              .query<{ owner_id: string }>(
                `SELECT user_id AS owner_id FROM account_pii_records
            WHERE tenant_id = ?
              AND user_id IN (${chunk.map(() => '?').join(',')})`,
                [input.tenantId, ...chunk]
              )
              .then((rows) => {
                const present = new Set(rows.map((row) => row.owner_id));
                for (const id of chunk) if (!present.has(id)) routes.delete(id);
              })
          );
        }
        return tasks;
      })
    );
    return routes;
  }

  async find(input: {
    tenantId: string;
    identifier: string;
    purpose?: ExactAccountSearchPurpose;
    indexKind?: LookupIdentifierKind;
    externalSubjectIssuer?: string;
  }): Promise<CrossShardAccountListItem[]> {
    if (!SAFE_ID.test(input.tenantId) || input.identifier.length > 320) {
      throw new Error('invalid_cross_shard_account_search');
    }
    const lookupRegistry = () => {
      const environmentId = this.env.AUTHRIM_ENVIRONMENT_NAME;
      const store = this.env.TENANT_RUNTIME_REGISTRY;
      const publicJwks = this.env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS;
      if (!environmentId || !SAFE_ID.test(environmentId) || !store || !publicJwks) {
        throw new Error('cross_shard_account_lookup_registry_unavailable');
      }
      return { environmentId, store, publicJwks };
    };
    // Workers checks the registry before anything else, as it always did. A runtime with an
    // account store port has no registry: only the Lookup path below needs one there.
    if (!this.env.ACCOUNT_STORES) lookupRegistry();
    const identifier = input.identifier.trim();
    const purpose = input.purpose ?? 'active_search';
    const indexKind = input.indexKind ?? (identifier.includes('@') ? 'email_exact' : 'account_id');
    const indexValue =
      indexKind === 'external_subject'
        ? {
            issuer: input.externalSubjectIssuer ?? '',
            subject: identifier,
          }
        : indexKind === 'account_id' && !identifier.startsWith('account:')
          ? `account:${identifier}`
          : identifier;
    // Lookup destination verification is deliberately active-only. Lifecycle operations instead
    // resolve the account from its signed creation outbox across the bounded shard inventory, so
    // deprovisioned accounts remain addressable while deleted accounts resolve to not found.
    if (purpose !== 'active_search' && indexKind === 'account_id') {
      return findAccountLifecycleByFanout({
        env: this.env,
        tenantId: input.tenantId,
        accountId: indexValue as string,
        legacyUserId: identifier,
        purpose,
      });
    }
    const registry = lookupRegistry();
    const indexes = await createLookupBlindIndexes(
      indexKind,
      indexValue,
      (await loadLookupHmacRuntimeKeys(this.env)).readKeys
    );
    const assignments = await loadVerifiedLookupBucketAssignmentProvider({
      store: registry.store,
      environmentId: registry.environmentId,
      publicJwks: registry.publicJwks,
    });
    const resolver = new LookupRouteResolver(
      this.env as unknown as { [bindingRef: string]: unknown },
      assignments
    );
    const memberships = (await resolver.resolveMemberships({ indexes })).filter(
      (membership) => membership.tenantId === input.tenantId
    );
    if (memberships.length === 0) {
      return purpose === 'active_search' || indexKind !== 'account_id'
        ? []
        : findAccountLifecycleByFanout({
            env: this.env,
            tenantId: input.tenantId,
            accountId: indexValue as string,
            legacyUserId: identifier,
            purpose,
          });
    }
    if (memberships.length !== 1) throw new Error('cross_shard_account_search_ambiguous');
    const membership = memberships[0];
    const sources = await activeRouteSources(this.env, input.tenantId);
    const observedBindingRouteGenerations = Object.fromEntries(
      [...sources.core.values(), ...sources.pii.values()].map((source) => [
        source.bindingRef,
        source.routeGeneration,
      ])
    );
    const destination: { account: ExactAccountRow | null } = { account: null };
    try {
      const core = await resolver.resolveTargetAndRevalidate({
        membership,
        dataRole: 'tenant_core/users',
        residencyPartition:
          membership.routeProjection.targets.find(
            (target) => target.dataRole === 'tenant_core/users'
          )?.residencyPartition ?? '',
        observedBindingRouteGenerations,
        verifyAtDestination: async (target) => {
          destination.account = await primaryAccountRow(
            target,
            input.tenantId,
            membership.accountId,
            purpose
          );
          return destination.account !== null;
        },
      });
      const account = destination.account;
      if (!account) throw new Error('cross_shard_account_row_invalid');
      if (account.account_type !== 'user') return [];
      const piiResidency = membership.routeProjection.targets.find(
        (target) => target.dataRole === 'tenant_pii'
      )?.residencyPartition;
      if (!piiResidency) throw new Error('cross_shard_account_route_invalid');
      const pii = await resolver.resolveTargetAndRevalidate({
        membership,
        dataRole: 'tenant_pii',
        residencyPartition: piiResidency,
        observedBindingRouteGenerations,
        verifyAtDestination: (target) =>
          verifyPiiOwner(target.source, purpose, input.tenantId, account.user_id),
      });
      return [
        {
          id: account.id,
          legacyUserId: account.user_id,
          tenantId: account.tenant_id,
          accountType: account.account_type,
          lifecycleState: account.lifecycle_state,
          displayLabel: account.display_label,
          createdAt: account.created_at,
          coreBindingRef: core.bindingRef,
          piiBindingRef: pii.bindingRef,
        },
      ];
    } catch (error) {
      if (
        purpose !== 'active_search' &&
        error instanceof Error &&
        error.message === 'lookup_destination_revalidation_failed'
      ) {
        // The account is not in a state this purpose can see (being deleted, for one). Only an
        // account id can be looked for on the shards without the Lookup route; an email or an
        // external subject has nothing else to match, so the account is not found. A delete retry
        // still reports the failure rather than treat the account as gone.
        if (indexKind !== 'account_id') {
          if (purpose === 'account_delete') throw error;
          return [];
        }
        const fallback = await findAccountLifecycleByFanout({
          env: this.env,
          tenantId: input.tenantId,
          accountId: indexValue as string,
          legacyUserId: identifier,
          purpose,
        });
        if (fallback.length === 0 && purpose === 'account_delete') throw error;
        return fallback;
      }
      throw error;
    }
  }
}

/** An account's lifecycle and its directory removals, as its core shard holds them. */
export interface AccountDeletionStateOnShard {
  lifecycleState: string;
  removals: { total: number; succeeded: number };
}

/**
 * Finds the account, in any lifecycle state, on the tenant's current core shards (the registry's
 * assignment: after a placement migration, the target's), with its directory removals on the same
 * shard. Null when no current shard holds it; more than one is refused (an ambiguous placement).
 */
export async function findAccountDeletionStateOnTenantShards(
  env: Env,
  tenantId: string,
  accountId: string
): Promise<AccountDeletionStateOnShard | null> {
  const sources = await activeRouteSources(env, tenantId);
  const found = (
    await mapConcurrent([...sources.core.values()], FANOUT_CONCURRENCY, async (shard) => {
      const source = isDatabaseAdapter(shard.source) ? shard.source : d1Source(shard.source);
      const store = noRetryDatabaseAdapter(source, 'account-deletion-state');
      const account = await store.queryOne<{ lifecycle_state: string }>(
        'SELECT lifecycle_state FROM identity_accounts WHERE tenant_id = ? AND id = ?',
        [tenantId, accountId],
        { consistencyClass: 'primary_required' }
      );
      if (!account) return null;
      const removals = await store.queryOne<{ total: number | null; succeeded: number | null }>(
        `SELECT COUNT(*) AS total,
                CAST(COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0) AS BIGINT) AS succeeded
           FROM core_event_outbox
          WHERE tenant_id = ? AND outbox_kind = 'account_routing'
            AND subject_id = ? AND event_type = 'account_deleted'`,
        [tenantId, accountId],
        { consistencyClass: 'primary_required' }
      );
      return {
        lifecycleState: account.lifecycle_state,
        removals: {
          total: Number(removals?.total ?? 0),
          succeeded: Number(removals?.succeeded ?? 0),
        },
      } satisfies AccountDeletionStateOnShard;
    })
  ).filter((value): value is AccountDeletionStateOnShard => value !== null);
  if (found.length > 1) throw new Error('cross_shard_account_search_ambiguous');
  return found[0] ?? null;
}
