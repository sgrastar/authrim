import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import {
  createD1ConsistencyRequest,
  createLookupBlindIndexes,
  loadVerifiedLookupBucketAssignmentProvider,
  LookupDirectoryRepository,
  mergeRotatingLookupMemberships,
  validateAccountDirectoryPublication,
  validateAccountDirectoryRemovalPublication,
  validateAccountRouteProjection,
  type AccountDirectoryPublication,
  type AccountRouteProjection,
  type ControlTenantDisasterRecoveryLookupStage,
  type ControlTenantDisasterRecoveryLookupWork,
  type ControlTenantDisasterRecoveryTarget,
  type Env,
  type LookupBlindIndex,
  type LookupShardRegistryRange,
  type ResolvedLookupMembership,
} from '@authrim/ar-lib-core';
import {
  LOOKUP_MAX_VIRTUAL_BUCKET,
  LOOKUP_VIRTUAL_BUCKET_COUNT,
} from '@authrim/ar-lib-core/services/lookup-directory/contract';
import { retireAccountIndex } from './account-directory-removal';
import { createLookupBucketWriteResolver } from './lookup-bucket-write-route';
import { loadLookupHmacRuntimeKeys } from './lookup-hmac-runtime';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_BINDING = /^[A-Z][A-Z0-9_]{0,127}$/u;
const PAGE_SIZE = 25;
const RETIRE_PAGE_SIZE = 50;
const DEADLINE_MS = 20_000;

interface SourceCursorRow {
  id: string;
  created_at: number | string;
}

interface AccountSourceRow extends SourceCursorRow {
  tenant_id: string;
  account_route_generation: number | string;
  payload_json: string;
}

interface EmailSourceRow extends SourceCursorRow {
  tenant_id: string;
  owner_id: string;
  email: string;
}

interface ExternalSourceRow extends SourceCursorRow {
  tenant_id: string;
  user_id: string;
  provider_id: string;
  provider_user_id: string;
}

interface LookupVerificationRow {
  virtual_bucket: number | string;
  index_kind: 'account_id' | 'email_exact' | 'external_subject';
  normalization_version: number | string;
  hmac_key_generation: number | string;
  identifier_blind_digest: string;
  tenant_id: string;
  account_id: string;
  route_schema_version: number | string;
  account_route_generation: number | string;
  required_binding_route_generation: number | string;
  residency_policy_id: string;
  route_projection_json: string;
  tenant_lifecycle_state: string;
  runtime_route_status: string;
  lifecycle_state: string;
}

function integer(value: unknown, minimum: number, code: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new Error(code);
  return parsed;
}

function id(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function binding(env: Env, bindingRef: string, code: string): D1Database {
  if (!SAFE_BINDING.test(bindingRef)) throw new Error(code);
  const value = (env as unknown as Record<string, unknown>)[bindingRef];
  if (!value || typeof value !== 'object') throw new Error(code);
  const candidate = value as Partial<D1Database>;
  if (
    typeof candidate.prepare !== 'function' ||
    typeof candidate.batch !== 'function' ||
    typeof candidate.withSession !== 'function'
  ) {
    throw new Error(code);
  }
  return value as D1Database;
}

function primary(database: D1Database): D1DatabaseSession {
  if (typeof database.withSession !== 'function') throw new Error('d1_sessions_api_required');
  return database.withSession('first-primary');
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function canonicalRanges(ranges: LookupShardRegistryRange[]): LookupShardRegistryRange[] {
  if (ranges.length < 1 || ranges.length > LOOKUP_VIRTUAL_BUCKET_COUNT) {
    throw new Error('tenant_dr_lookup_ranges_invalid');
  }
  let nextBucket = 0;
  return ranges.map((range, index) => {
    if (
      range.startBucket !== nextBucket ||
      !Number.isSafeInteger(range.endBucket) ||
      range.endBucket < range.startBucket ||
      range.endBucket > LOOKUP_MAX_VIRTUAL_BUCKET ||
      !SAFE_ID.test(range.lookupShardId) ||
      !SAFE_BINDING.test(range.bindingRef) ||
      !Number.isSafeInteger(range.assignmentGeneration) ||
      range.assignmentGeneration < 1
    ) {
      throw new Error('tenant_dr_lookup_ranges_invalid');
    }
    nextBucket = range.endBucket + 1;
    if (index === ranges.length - 1 && range.endBucket !== LOOKUP_MAX_VIRTUAL_BUCKET) {
      throw new Error('tenant_dr_lookup_ranges_invalid');
    }
    return { ...range };
  });
}

function lookupShards(ranges: LookupShardRegistryRange[]) {
  const shards = new Map<string, { lookupShardId: string; bindingRef: string }>();
  for (const range of ranges) {
    const existing = shards.get(range.lookupShardId);
    if (existing && existing.bindingRef !== range.bindingRef) {
      throw new Error('tenant_dr_lookup_shard_binding_conflict');
    }
    shards.set(range.lookupShardId, {
      lookupShardId: range.lookupShardId,
      bindingRef: range.bindingRef,
    });
  }
  return [...shards.values()].sort((left, right) =>
    left.lookupShardId.localeCompare(right.lookupShardId)
  );
}

function exactPinnedRoute(
  work: ControlTenantDisasterRecoveryLookupWork,
  route: AccountRouteProjection,
  source: ControlTenantDisasterRecoveryTarget
): void {
  if (route.targets.length < 2 || route.targets.length > work.targets.length) {
    throw new Error('tenant_dr_lookup_route_mismatch');
  }
  const pinned = new Map(
    work.targets.map((target) => [
      `${target.dataRole}\0${target.residencyPartition}\0${target.shardId}`,
      target,
    ])
  );
  for (const target of route.targets) {
    const expected = pinned.get(
      `${target.dataRole}\0${target.residencyPartition}\0${target.shardId}`
    );
    if (
      !expected ||
      expected.bindingRef !== target.bindingRef ||
      expected.shardGeneration !== target.requiredBindingRouteGeneration
    ) {
      throw new Error('tenant_dr_lookup_route_mismatch');
    }
  }
  const sourceTarget = route.targets.filter(
    (target) =>
      target.dataRole === source.dataRole &&
      target.residencyPartition === source.residencyPartition &&
      target.shardId === source.shardId &&
      target.bindingRef === source.bindingRef
  );
  if (sourceTarget.length !== 1) throw new Error('tenant_dr_lookup_source_route_mismatch');
}

async function accountPublication(
  work: ControlTenantDisasterRecoveryLookupWork,
  source: ControlTenantDisasterRecoveryTarget,
  row: AccountSourceRow
): Promise<AccountDirectoryPublication> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json) as unknown;
  } catch {
    throw new Error('tenant_dr_lookup_publication_invalid');
  }
  const publication = await validateAccountDirectoryPublication(
    parsed as AccountDirectoryPublication
  );
  if (
    publication.tenantId !== work.tenantId ||
    row.tenant_id !== work.tenantId ||
    publication.accountId !== row.id ||
    publication.routeProjection.accountRouteGeneration !==
      integer(row.account_route_generation, 1, 'tenant_dr_lookup_route_mismatch')
  ) {
    throw new Error('tenant_dr_lookup_publication_mismatch');
  }
  exactPinnedRoute(work, publication.routeProjection, source);
  return publication;
}

async function resolveAccountMembership(
  env: Env,
  work: ControlTenantDisasterRecoveryLookupWork,
  accountId: string,
  keys: Awaited<ReturnType<typeof loadLookupHmacRuntimeKeys>>,
  lookupForBucket: (virtualBucket: number) => Promise<D1Database>
): Promise<ResolvedLookupMembership> {
  const indexes = await createLookupBlindIndexes('account_id', accountId, keys.writeKeys);
  const resultSets = await Promise.all(
    indexes.map(
      async (index) =>
        (
          await new LookupDirectoryRepository(
            await lookupForBucket(index.virtualBucket)
          ).findActiveMemberships(index, createD1ConsistencyRequest('primary_required'))
        ).memberships
    )
  );
  const memberships = mergeRotatingLookupMemberships(resultSets).filter(
    (membership) => membership.tenantId === work.tenantId && membership.accountId === accountId
  );
  if (memberships.length !== 1) throw new Error('tenant_dr_lookup_account_route_missing');
  return memberships[0];
}

async function upsertIdentifier(input: {
  lookupForBucket: (virtualBucket: number) => Promise<D1Database>;
  operationId: string;
  index: LookupBlindIndex;
  tenantId: string;
  accountId: string;
  route: AccountRouteProjection;
  now: number;
}): Promise<boolean> {
  const session = primary(await input.lookupForBucket(input.index.virtualBucket));
  const existing = await session
    .prepare(
      `SELECT route_projection_json, lifecycle_state FROM lookup_identifiers
        WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
          AND hmac_key_generation = ? AND identifier_blind_digest = ?
          AND tenant_id = ? AND account_id = ?`
    )
    .bind(
      input.index.virtualBucket,
      input.index.indexKind,
      input.index.normalizationVersion,
      input.index.hmacKeyGeneration,
      input.index.digest,
      input.tenantId,
      input.accountId
    )
    .first<{ route_projection_json: string; lifecycle_state: string }>();
  const routeJson = JSON.stringify(input.route);
  if (existing) {
    if (existing.route_projection_json !== routeJson || existing.lifecycle_state !== 'active') {
      throw new Error('tenant_dr_lookup_existing_row_conflict');
    }
    return false;
  }
  if (input.index.indexKind !== 'account_id') {
    await session
      .prepare(
        `INSERT INTO lookup_identifier_claims (
           claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
           hmac_key_generation, identifier_blind_digest, claim_id, account_id,
           claim_state, operation_id, committed_at, created_at, updated_at
         ) VALUES ('reservation', ?, ?, ?, ?, ?, ?, '', ?, 'committed', ?, ?, ?, ?)
         ON CONFLICT (
           claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
           hmac_key_generation, identifier_blind_digest, claim_id
         ) DO NOTHING`
      )
      .bind(
        input.index.virtualBucket,
        input.tenantId,
        input.index.indexKind,
        input.index.normalizationVersion,
        input.index.hmacKeyGeneration,
        input.index.digest,
        input.accountId,
        `tenant-dr:${input.operationId}`,
        input.now,
        input.now,
        input.now
      )
      .run();
    const reservation = await session
      .prepare(
        `SELECT account_id, operation_id, claim_state
           FROM lookup_identifier_claims
          WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
            AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
            AND identifier_blind_digest = ? AND claim_id = ''`
      )
      .bind(
        input.index.virtualBucket,
        input.tenantId,
        input.index.indexKind,
        input.index.normalizationVersion,
        input.index.hmacKeyGeneration,
        input.index.digest
      )
      .first<{ account_id: string; operation_id: string; claim_state: string }>();
    if (
      reservation?.account_id !== input.accountId ||
      reservation.operation_id !== `tenant-dr:${input.operationId}` ||
      reservation.claim_state !== 'committed'
    ) {
      throw new Error('tenant_dr_lookup_reservation_conflict');
    }
  }
  const publicationCounter = await session
    .prepare(`SELECT 1 AS present FROM lookup_bucket_counters WHERE virtual_bucket = ?`)
    .bind(input.index.virtualBucket)
    .first<{ present: number }>();
  if (publicationCounter?.present !== 1) {
    throw new Error('tenant_dr_lookup_publication_counter_missing');
  }
  await session.batch([
    session
      .prepare(
        `UPDATE lookup_bucket_counters
            SET estimated_active_identifier_count = estimated_active_identifier_count + 1,
                reconciliation_cursor = 'identifier-batch',
                reconciliation_error_code = NULL,
                updated_at = ?,
                successful_route_publication_count = successful_route_publication_count + 1,
                publication_counter_updated_at = CASE
                  WHEN publication_counter_updated_at >= ? THEN publication_counter_updated_at
                  ELSE ?
                END
          WHERE virtual_bucket = ?
            AND NOT EXISTS (
              SELECT 1 FROM lookup_identifiers
               WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
                 AND hmac_key_generation = ? AND identifier_blind_digest = ?
                 AND tenant_id = ? AND account_id = ?
            )`
      )
      .bind(
        input.now,
        input.now,
        input.now,
        input.index.virtualBucket,
        input.index.virtualBucket,
        input.index.indexKind,
        input.index.normalizationVersion,
        input.index.hmacKeyGeneration,
        input.index.digest,
        input.tenantId,
        input.accountId
      ),
    session
      .prepare(
        `INSERT INTO lookup_identifiers (
         virtual_bucket, index_kind, normalization_version, hmac_key_generation,
         identifier_blind_digest, tenant_id, account_id, route_schema_version,
         account_route_generation, required_binding_route_generation, residency_policy_id,
         route_projection_json, tenant_lifecycle_state, runtime_route_status,
         lifecycle_state, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'active', 'active', ?, ?)
       ON CONFLICT (
         virtual_bucket, index_kind, normalization_version, hmac_key_generation,
         identifier_blind_digest, tenant_id, account_id
       ) DO NOTHING`
      )
      .bind(
        input.index.virtualBucket,
        input.index.indexKind,
        input.index.normalizationVersion,
        input.index.hmacKeyGeneration,
        input.index.digest,
        input.tenantId,
        input.accountId,
        input.route.schemaVersion,
        input.route.accountRouteGeneration,
        Math.max(...input.route.targets.map((target) => target.requiredBindingRouteGeneration)),
        input.route.residencyPolicyId,
        routeJson,
        input.now,
        input.now
      ),
  ]);
  const reflected = await session
    .prepare(
      `SELECT route_projection_json, lifecycle_state FROM lookup_identifiers
        WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
          AND hmac_key_generation = ? AND identifier_blind_digest = ?
          AND tenant_id = ? AND account_id = ?`
    )
    .bind(
      input.index.virtualBucket,
      input.index.indexKind,
      input.index.normalizationVersion,
      input.index.hmacKeyGeneration,
      input.index.digest,
      input.tenantId,
      input.accountId
    )
    .first<{ route_projection_json: string; lifecycle_state: string }>();
  if (reflected?.route_projection_json !== routeJson || reflected.lifecycle_state !== 'active') {
    throw new Error('tenant_dr_lookup_reflection_failed');
  }
  return true;
}

function sourceTargets(
  work: ControlTenantDisasterRecoveryLookupWork,
  stage: Exclude<ControlTenantDisasterRecoveryLookupStage, 'cleanup' | 'retire_deleted' | 'verify'>
) {
  const role =
    stage === 'email_exact' || stage === 'external_pii' ? 'tenant_pii' : 'tenant_core/users';
  return work.targets.filter((target) => target.dataRole === role);
}

function nextStage(
  stage: Exclude<ControlTenantDisasterRecoveryLookupStage, 'cleanup' | 'retire_deleted' | 'verify'>
) {
  const transitions = {
    account_id: 'email_exact',
    email_exact: 'external_core',
    external_core: 'external_pii',
    external_pii: 'verify',
  } as const;
  return transitions[stage];
}

/** Exported for the restore ordering test (reassert before the reprojection's source reads). */
export function tenantDisasterRecoveryLookupSourceSql(
  stage: Exclude<ControlTenantDisasterRecoveryLookupStage, 'cleanup' | 'retire_deleted' | 'verify'>
) {
  return sourceSql(stage);
}

function sourceSql(
  stage: Exclude<ControlTenantDisasterRecoveryLookupStage, 'cleanup' | 'retire_deleted' | 'verify'>
) {
  if (stage === 'account_id') {
    return `SELECT account.id, account.tenant_id, account.created_at,
                   account.account_route_generation, outbox.payload_json
              FROM identity_accounts account
              JOIN core_event_outbox outbox
                ON outbox.tenant_id = account.tenant_id
               AND outbox.outbox_kind = 'account_routing'
               AND outbox.subject_id = account.id
               AND outbox.event_type = 'account_created'
               AND outbox.route_generation = account.account_route_generation
             WHERE account.tenant_id = ? AND account.lifecycle_state = 'active'
               AND account.directory_publication_state = 'active'
               AND outbox.status = 'succeeded'
               AND (account.created_at > ? OR (account.created_at = ? AND account.id > ?))
             ORDER BY account.created_at, account.id LIMIT ?`;
  }
  if (stage === 'email_exact') {
    return `SELECT account_id AS id, tenant_id, user_id AS owner_id, email, created_at
              FROM account_pii_records
             WHERE tenant_id = ? AND email IS NOT NULL AND email <> ''
               AND lifecycle_state = 'active'
               AND (created_at > ? OR (created_at = ? AND account_id > ?))
             ORDER BY created_at, account_id LIMIT ?`;
  }
  if (stage === 'external_core') {
    // A deletion keeps the account's passkeys while its route is retired (retire_deleted): such
    // a row has no route to project and is no Lookup identifier any more, so it is not read.
    return `SELECT id, tenant_id, user_id, provider_id, provider_user_id, created_at
              FROM (
                SELECT 'passkey:' || id AS id, tenant_id, user_id,
                       'urn:authrim:passkey:' || lower(rp_id) AS provider_id,
                       credential_id AS provider_user_id, created_at
                  FROM passkeys WHERE rp_id IS NOT NULL AND rp_id <> ''
                UNION ALL
                SELECT 'anonymous:' || primary_device_id AS id, tenant_id, user_id,
                       'urn:authrim:guest-resume:v1' AS provider_id,
                       primary_resume_credential_hash AS provider_user_id, created_at
                  FROM guest_accounts
                 WHERE primary_device_id IS NOT NULL
                   AND primary_resume_credential_hash IS NOT NULL
                   AND phase IN ('active', 'upgrading')
              ) authority
             WHERE tenant_id = ?
               AND NOT EXISTS (
                 SELECT 1 FROM identity_accounts account
                  WHERE account.tenant_id = authority.tenant_id
                    AND account.id = 'account:' || authority.user_id
                    AND account.lifecycle_state IN ('deleting', 'deleted')
               )
               AND (created_at > ? OR (created_at = ? AND id > ?))
             ORDER BY created_at, id LIMIT ?`;
  }
  return `SELECT 'linked:' || id AS id, tenant_id, user_id, provider_id,
                 provider_user_id, linked_at AS created_at
            FROM linked_identities
           WHERE tenant_id = ?
             AND (linked_at > ? OR (linked_at = ? AND 'linked:' || id > ?))
           ORDER BY linked_at, 'linked:' || id LIMIT ?`;
}

async function cleanupPage(
  env: Env,
  work: ControlTenantDisasterRecoveryLookupWork,
  shards: ReturnType<typeof lookupShards>
) {
  const index = work.progress.targetIndex;
  if (index >= shards.length) {
    return checkpoint(env, work, {
      nextStage: 'retire_deleted',
      targetIndex: 0,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
    });
  }
  const shard = shards[index];
  const session = primary(binding(env, shard.bindingRef, 'tenant_dr_lookup_binding_unavailable'));
  const now = Math.floor(Date.now() / 1000);
  await session.batch([
    session
      .prepare(
        `UPDATE lookup_bucket_counters
            SET estimated_active_identifier_count = CASE
                  WHEN estimated_active_identifier_count > (
                    SELECT COUNT(*) FROM lookup_identifiers
                     WHERE lookup_identifiers.virtual_bucket = lookup_bucket_counters.virtual_bucket
                       AND lookup_identifiers.tenant_id = ?
                       AND lookup_identifiers.lifecycle_state = 'active'
                  )
                  THEN estimated_active_identifier_count - (
                    SELECT COUNT(*) FROM lookup_identifiers
                     WHERE lookup_identifiers.virtual_bucket = lookup_bucket_counters.virtual_bucket
                       AND lookup_identifiers.tenant_id = ?
                       AND lookup_identifiers.lifecycle_state = 'active'
                  )
                  ELSE 0
                END,
                reconciliation_cursor = 'identifier-batch',
                reconciliation_error_code = NULL,
                updated_at = ?
          WHERE EXISTS (
            SELECT 1 FROM lookup_identifiers
             WHERE lookup_identifiers.virtual_bucket = lookup_bucket_counters.virtual_bucket
               AND lookup_identifiers.tenant_id = ?
               AND lookup_identifiers.lifecycle_state = 'active'
          )`
      )
      .bind(work.tenantId, work.tenantId, now, work.tenantId),
    session.prepare(`DELETE FROM lookup_identifiers WHERE tenant_id = ?`).bind(work.tenantId),
    session.prepare(`DELETE FROM lookup_identifier_claims WHERE tenant_id = ?`).bind(work.tenantId),
  ]);
  const remaining = await session
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM lookup_identifier_claims WHERE tenant_id = ?) AS claims,
         (SELECT COUNT(*) FROM lookup_identifiers WHERE tenant_id = ?) AS identifiers`
    )
    .bind(work.tenantId, work.tenantId)
    .first<{
      claims: number | string;
      identifiers: number | string;
    }>();
  if (!remaining || Number(remaining.claims) !== 0 || Number(remaining.identifiers) !== 0) {
    throw new Error('tenant_dr_lookup_cleanup_not_reflected');
  }
  return checkpoint(env, work, {
    nextStage: 'cleanup',
    targetIndex: index + 1,
    afterCreatedAt: 0,
    afterId: '',
    afterRowId: 0,
  });
}

interface DeletedAccountRow {
  id: string;
  created_at: number | string;
}

/**
 * The route projection a retired row carries. A retired row is never routed (it is disabled for
 * good and the verification skips it), but the columns are required: an account-scope removal
 * publication of the account, else its creation publication of the latest route generation. An account with neither
 * was never published, so no publication exists that a replay could bring back.
 */
async function retiredRowRoute(
  session: D1DatabaseSession,
  tenantId: string,
  accountId: string,
  removals: Array<{ routeProjection: AccountRouteProjection }>
): Promise<AccountRouteProjection | null> {
  if (removals.length > 0) return removals[removals.length - 1].routeProjection;
  const created = await session
    .prepare(
      `SELECT payload_json FROM core_event_outbox
        WHERE tenant_id = ? AND outbox_kind = 'account_routing' AND subject_id = ?
          AND event_type = 'account_created'
        ORDER BY route_generation DESC, id DESC LIMIT 1`
    )
    .bind(tenantId, accountId)
    .first<{ payload_json: string }>();
  if (!created) return null;
  try {
    return (
      await validateAccountDirectoryPublication(
        JSON.parse(created.payload_json) as AccountDirectoryPublication
      )
    ).routeProjection;
  } catch {
    throw new Error('tenant_dr_lookup_publication_invalid');
  }
}

/**
 * Lookup DR stage `retire_deleted` (spec §4 T): after the cleanup and before any active account
 * is projected, every restored `deleting`/`deleted` account has its indexes retired (T1): the
 * current-key `account_id` indexes, and the indexes of each of its account-scope removal
 * publications (`account_deleted`). The source is the restored `identity_accounts` alone, with no
 * outbox precondition, paged by (created_at, id). Retired rows are not projections: they are not
 * counted, and the verification skips them.
 */
async function retirePage(
  env: Env,
  work: ControlTenantDisasterRecoveryLookupWork,
  startedAt: number
) {
  const targets = work.targets.filter((target) => target.dataRole === 'tenant_core/users');
  const index = work.progress.targetIndex;
  if (index >= targets.length) {
    return checkpoint(env, work, {
      nextStage: 'account_id',
      targetIndex: 0,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
    });
  }
  const source = targets[index];
  const session = primary(binding(env, source.bindingRef, 'tenant_dr_lookup_source_unavailable'));
  const rows = await session
    .prepare(
      `SELECT id, created_at FROM identity_accounts
        WHERE tenant_id = ? AND lifecycle_state IN ('deleting', 'deleted')
          AND (created_at > ? OR (created_at = ? AND id > ?))
        ORDER BY created_at, id LIMIT ${RETIRE_PAGE_SIZE}`
    )
    .bind(
      work.tenantId,
      work.progress.afterCreatedAt,
      work.progress.afterCreatedAt,
      work.progress.afterId
    )
    .all<DeletedAccountRow>();
  if (rows.results.length === 0) {
    return checkpoint(env, work, {
      nextStage: 'retire_deleted',
      targetIndex: index + 1,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
    });
  }
  const keys = await loadLookupHmacRuntimeKeys(env, { bypassCache: true });
  const lookupForBucket = await createLookupBucketWriteResolver(env);
  let afterCreatedAt = work.progress.afterCreatedAt;
  let afterId = work.progress.afterId;
  for (const account of rows.results) {
    if (Date.now() - startedAt >= DEADLINE_MS) break;
    const createdAt = integer(account.created_at, 0, 'tenant_dr_lookup_source_row_invalid');
    const accountId = id(account.id, 'tenant_dr_lookup_source_row_invalid');
    const removalRows = await session
      .prepare(
        `SELECT payload_json, created_at FROM core_event_outbox
          WHERE tenant_id = ? AND outbox_kind = 'account_routing' AND subject_id = ?
            AND event_type = 'account_deleted'
          ORDER BY id`
      )
      .bind(work.tenantId, accountId)
      .all<{ payload_json: string; created_at: number | string }>();
    const removals = [];
    // The retirement time is the deletion's own stored time (its earliest removal row), so a
    // retry and every mirror write the same value (see retireAccountIndex); without a removal
    // row, the time of this run.
    let retiredAt: number | null = null;
    for (const row of removalRows.results) {
      let removal: Awaited<ReturnType<typeof validateAccountDirectoryRemovalPublication>>;
      try {
        removal = await validateAccountDirectoryRemovalPublication(
          JSON.parse(row.payload_json) as Parameters<
            typeof validateAccountDirectoryRemovalPublication
          >[0]
        );
      } catch {
        throw new Error('tenant_dr_lookup_removal_publication_invalid');
      }
      if (
        removal.scope !== 'account' ||
        removal.tenantId !== work.tenantId ||
        removal.accountId !== accountId
      ) {
        throw new Error('tenant_dr_lookup_removal_publication_invalid');
      }
      removals.push(removal);
      const preparedAt = integer(row.created_at, 0, 'tenant_dr_lookup_removal_publication_invalid');
      retiredAt = retiredAt === null ? preparedAt : Math.min(retiredAt, preparedAt);
    }
    const route = await retiredRowRoute(session, work.tenantId, accountId, removals);
    if (route) {
      const retirement = { tenantId: work.tenantId, accountId, routeProjection: route };
      const indexes = [
        ...(await createLookupBlindIndexes('account_id', accountId, keys.writeKeys)),
        ...removals.flatMap((removal) => removal.indexes),
      ];
      const now = Math.floor(Date.now() / 1000);
      for (const lookupIndex of indexes) {
        const lookup = primary(await lookupForBucket(lookupIndex.virtualBucket));
        await retireAccountIndex(lookup, retirement, lookupIndex, retiredAt ?? now, now).run();
        const retired = await lookup
          .prepare(
            `SELECT retired_at, lifecycle_state FROM lookup_identifiers
              WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
                AND hmac_key_generation = ? AND identifier_blind_digest = ?
                AND tenant_id = ? AND account_id = ?`
          )
          .bind(
            lookupIndex.virtualBucket,
            lookupIndex.indexKind,
            lookupIndex.normalizationVersion,
            lookupIndex.hmacKeyGeneration,
            lookupIndex.digest,
            work.tenantId,
            accountId
          )
          .first<{ retired_at: number | string | null; lifecycle_state: string }>();
        if (
          retired?.retired_at === null ||
          retired?.retired_at === undefined ||
          retired.lifecycle_state !== 'disabled'
        ) {
          throw new Error('tenant_dr_lookup_retirement_not_reflected');
        }
      }
    }
    afterCreatedAt = createdAt;
    afterId = accountId;
  }
  return checkpoint(env, work, {
    nextStage: 'retire_deleted',
    targetIndex: index,
    afterCreatedAt,
    afterId,
    afterRowId: 0,
  });
}

async function sourcePage(
  env: Env,
  work: ControlTenantDisasterRecoveryLookupWork,
  stage: Exclude<ControlTenantDisasterRecoveryLookupStage, 'cleanup' | 'retire_deleted' | 'verify'>,
  startedAt: number
) {
  const targets = sourceTargets(work, stage);
  const index = work.progress.targetIndex;
  if (index >= targets.length) {
    return checkpoint(env, work, {
      nextStage: nextStage(stage),
      targetIndex: 0,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
    });
  }
  const source = targets[index];
  const session = primary(binding(env, source.bindingRef, 'tenant_dr_lookup_source_unavailable'));
  const rows = await session
    .prepare(sourceSql(stage))
    .bind(
      work.tenantId,
      work.progress.afterCreatedAt,
      work.progress.afterCreatedAt,
      work.progress.afterId,
      PAGE_SIZE
    )
    .all<AccountSourceRow | EmailSourceRow | ExternalSourceRow>();
  if (rows.results.length === 0) {
    return checkpoint(env, work, {
      nextStage: stage,
      targetIndex: index + 1,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
    });
  }
  const keys = await loadLookupHmacRuntimeKeys(env, { bypassCache: true });
  const lookupForBucket = await createLookupBucketWriteResolver(env);
  let projectedRowsDelta = 0;
  let afterCreatedAt = work.progress.afterCreatedAt;
  let afterId = work.progress.afterId;
  for (const candidate of rows.results) {
    if (Date.now() - startedAt >= DEADLINE_MS) break;
    const createdAt = integer(candidate.created_at, 1, 'tenant_dr_lookup_source_row_invalid');
    const rowId = id(candidate.id, 'tenant_dr_lookup_source_row_invalid');
    let accountId: string;
    let route: AccountRouteProjection;
    let identifierValue: string | { issuer: string; subject: string };
    if (stage === 'account_id') {
      const account = candidate as AccountSourceRow;
      const publication = await accountPublication(work, source, account);
      accountId = publication.accountId;
      route = publication.routeProjection;
      identifierValue = accountId;
    } else {
      const value = candidate as EmailSourceRow | ExternalSourceRow;
      accountId = `account:${id(
        stage === 'email_exact'
          ? (value as EmailSourceRow).owner_id
          : (value as ExternalSourceRow).user_id,
        'tenant_dr_lookup_source_account_invalid'
      )}`;
      const membership = await resolveAccountMembership(
        env,
        work,
        accountId,
        keys,
        lookupForBucket
      );
      route = membership.routeProjection;
      exactPinnedRoute(work, route, source);
      if (stage === 'email_exact') {
        const raw = (value as EmailSourceRow).email;
        if (typeof raw !== 'string' || raw.length === 0) {
          throw new Error('tenant_dr_lookup_email_invalid');
        }
        identifierValue = raw;
      } else {
        const external = value as ExternalSourceRow;
        identifierValue = {
          issuer: external.provider_id,
          subject: external.provider_user_id,
        };
      }
    }
    const indexKind =
      stage === 'account_id'
        ? 'account_id'
        : stage === 'email_exact'
          ? 'email_exact'
          : 'external_subject';
    const indexes = await createLookupBlindIndexes(indexKind, identifierValue, keys.writeKeys);
    for (const lookupIndex of indexes) {
      if (
        await upsertIdentifier({
          lookupForBucket,
          operationId: work.operationId,
          index: lookupIndex,
          tenantId: work.tenantId,
          accountId,
          route,
          now: Math.floor(Date.now() / 1000),
        })
      ) {
        projectedRowsDelta += 1;
      }
    }
    afterCreatedAt = createdAt;
    afterId = rowId;
  }
  return checkpoint(env, work, {
    nextStage: stage,
    targetIndex: index,
    afterCreatedAt,
    afterId,
    afterRowId: 0,
    projectedRowsDelta,
  });
}

function validateVerificationRow(
  work: ControlTenantDisasterRecoveryLookupWork,
  row: LookupVerificationRow
): AccountRouteProjection {
  if (
    row.tenant_id !== work.tenantId ||
    !/^[a-f0-9]{64}$/u.test(row.identifier_blind_digest) ||
    integer(row.virtual_bucket, 0, 'tenant_dr_lookup_verification_row_invalid') >
      LOOKUP_MAX_VIRTUAL_BUCKET ||
    integer(row.normalization_version, 1, 'tenant_dr_lookup_verification_row_invalid') < 1 ||
    integer(row.hmac_key_generation, 1, 'tenant_dr_lookup_verification_row_invalid') < 1 ||
    row.tenant_lifecycle_state !== 'active' ||
    row.runtime_route_status !== 'active' ||
    row.lifecycle_state !== 'active'
  ) {
    throw new Error('tenant_dr_lookup_verification_failed');
  }
  let route: AccountRouteProjection;
  try {
    route = validateAccountRouteProjection(
      JSON.parse(row.route_projection_json) as AccountRouteProjection
    );
  } catch {
    throw new Error('tenant_dr_lookup_verification_failed');
  }
  if (
    route.schemaVersion !==
      integer(row.route_schema_version, 1, 'tenant_dr_lookup_verification_failed') ||
    route.accountRouteGeneration !==
      integer(row.account_route_generation, 1, 'tenant_dr_lookup_verification_failed') ||
    route.residencyPolicyId !== row.residency_policy_id ||
    Math.max(...route.targets.map((target) => target.requiredBindingRouteGeneration)) !==
      integer(row.required_binding_route_generation, 1, 'tenant_dr_lookup_verification_failed')
  ) {
    throw new Error('tenant_dr_lookup_verification_failed');
  }
  const source = work.targets.find((target) =>
    route.targets.some((candidate) => candidate.shardId === target.shardId)
  );
  if (!source) throw new Error('tenant_dr_lookup_verification_failed');
  exactPinnedRoute(work, route, source);
  return route;
}

async function verifyPage(
  env: Env,
  work: ControlTenantDisasterRecoveryLookupWork,
  shards: ReturnType<typeof lookupShards>
) {
  const index = work.progress.targetIndex;
  if (index >= shards.length) {
    if (
      !env.CONTROL?.completeTenantDisasterRecoveryLookupReprojection ||
      work.progress.projectedRows !== work.progress.verifiedRows
    ) {
      throw new Error('tenant_dr_lookup_completion_invalid');
    }
    return env.CONTROL.completeTenantDisasterRecoveryLookupReprojection({
      operationId: work.operationId,
      ownerId: work.ownerId,
      fencingToken: work.fencingToken,
      registryDigest: work.registryDigest,
    });
  }
  const shard = shards[index];
  const session = primary(binding(env, shard.bindingRef, 'tenant_dr_lookup_binding_unavailable'));
  const rows = await session
    .prepare(
      `SELECT virtual_bucket, index_kind, normalization_version,
              hmac_key_generation, identifier_blind_digest, tenant_id, account_id,
              route_schema_version, account_route_generation,
              required_binding_route_generation, residency_policy_id,
              route_projection_json, tenant_lifecycle_state, runtime_route_status,
              lifecycle_state
         FROM lookup_identifiers
        WHERE tenant_id = ? AND retired_at IS NULL
        ORDER BY virtual_bucket, index_kind, normalization_version,
                 hmac_key_generation, identifier_blind_digest, account_id
        LIMIT ? OFFSET ?`
    )
    .bind(work.tenantId, PAGE_SIZE, work.progress.afterRowId)
    .all<LookupVerificationRow>();
  if (rows.results.length === 0) {
    return checkpoint(env, work, {
      nextStage: 'verify',
      targetIndex: index + 1,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
    });
  }
  for (const row of rows.results) {
    validateVerificationRow(work, row);
    if (row.index_kind !== 'account_id') {
      const reservation = await session
        .prepare(
          `SELECT account_id, operation_id, claim_state
             FROM lookup_identifier_claims
            WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
              AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND claim_id = ''`
        )
        .bind(
          row.virtual_bucket,
          work.tenantId,
          row.index_kind,
          row.normalization_version,
          row.hmac_key_generation,
          row.identifier_blind_digest
        )
        .first<{ account_id: string; operation_id: string; claim_state: string }>();
      if (
        reservation?.account_id !== row.account_id ||
        reservation.operation_id !== `tenant-dr:${work.operationId}` ||
        reservation.claim_state !== 'committed'
      ) {
        throw new Error('tenant_dr_lookup_verification_failed');
      }
    }
  }
  const afterRowId = work.progress.afterRowId + rows.results.length;
  return checkpoint(env, work, {
    nextStage: 'verify',
    targetIndex: index,
    afterCreatedAt: 0,
    afterId: '',
    afterRowId,
    verifiedRowsDelta: rows.results.length,
  });
}

async function checkpoint(
  env: Env,
  work: ControlTenantDisasterRecoveryLookupWork,
  input: {
    nextStage: ControlTenantDisasterRecoveryLookupStage;
    targetIndex: number;
    afterCreatedAt: number;
    afterId: string;
    afterRowId: number;
    projectedRowsDelta?: number;
    verifiedRowsDelta?: number;
  }
) {
  if (!env.CONTROL?.checkpointTenantDisasterRecoveryLookupReprojection) {
    throw new Error('tenant_dr_lookup_control_unavailable');
  }
  return env.CONTROL.checkpointTenantDisasterRecoveryLookupReprojection({
    operationId: work.operationId,
    ownerId: work.ownerId,
    fencingToken: work.fencingToken,
    registryDigest: work.registryDigest,
    lookupShardCount: work.lookupShardCount,
    stage: work.progress.stage,
    nextStage: input.nextStage,
    targetIndex: input.targetIndex,
    afterCreatedAt: input.afterCreatedAt,
    afterId: input.afterId,
    afterRowId: input.afterRowId,
    projectedRowsDelta: input.projectedRowsDelta ?? 0,
    verifiedRowsDelta: input.verifiedRowsDelta ?? 0,
  });
}

export async function processTenantDisasterRecoveryLookupReprojection(
  env: Env
): Promise<{ processed: boolean; operationId: string | null; stage: string | null }> {
  if (
    !env.CONTROL?.claimNextTenantDisasterRecoveryLookupReprojection ||
    !env.TENANT_RUNTIME_REGISTRY ||
    !env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS ||
    !env.AUTHRIM_ENVIRONMENT_NAME
  ) {
    return { processed: false, operationId: null, stage: null };
  }
  const assignments = await loadVerifiedLookupBucketAssignmentProvider({
    store: env.TENANT_RUNTIME_REGISTRY,
    environmentId: env.AUTHRIM_ENVIRONMENT_NAME,
    publicJwks: env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS,
  });
  const ranges = canonicalRanges(assignments.listActiveRanges());
  const shards = lookupShards(ranges);
  const registryDigest = await sha256(JSON.stringify(ranges));
  const ownerId = `tenant-dr-lookup:${crypto.randomUUID()}`;
  const work = await env.CONTROL.claimNextTenantDisasterRecoveryLookupReprojection({
    ownerId,
    registryDigest,
    lookupShardCount: shards.length,
  });
  if (!work) return { processed: false, operationId: null, stage: null };
  if (
    work.registryDigest !== registryDigest ||
    work.lookupShardCount !== shards.length ||
    work.environmentId !== env.AUTHRIM_ENVIRONMENT_NAME
  ) {
    throw new Error('tenant_dr_lookup_claim_mismatch');
  }
  const startedAt = Date.now();
  if (work.progress.stage === 'cleanup') {
    await cleanupPage(env, work, shards);
  } else if (work.progress.stage === 'retire_deleted') {
    await retirePage(env, work, startedAt);
  } else if (work.progress.stage === 'verify') {
    await verifyPage(env, work, shards);
  } else {
    await sourcePage(env, work, work.progress.stage, startedAt);
  }
  return { processed: true, operationId: work.operationId, stage: work.progress.stage };
}
