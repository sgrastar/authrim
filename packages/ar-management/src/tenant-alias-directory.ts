import {
  LOOKUP_ALIAS_LIVE_ACTIVATION_PARAMS,
  LOOKUP_ALIAS_LIVE_ACTIVATION_SQL,
  LOOKUP_ALIAS_PARAMS,
  LOOKUP_ALIAS_SQL,
  assertLookupAliasTransition,
  canonicalTenantAliasRouteProjection,
  createLookupAliasIndex,
  lookupAliasLiveActivationReflected,
  lookupAliasLiveActivationTarget,
  lookupAliasReflected,
  type LookupAliasActivation,
  resolveTenantDatabaseSourceFromRegistry,
  type Env,
  type LookupAliasDirectoryPort,
  type LookupAliasIndex,
  type LookupAliasKind,
  type LookupAliasRow,
  type LookupAliasWrite,
  type PreparedLookupAlias,
  type TenantAliasRouteProjection,
} from '@authrim/ar-lib-core';
import type { D1DatabaseSession } from '@cloudflare/workers-types';
import { createLookupBucketWriteResolver } from './lookup-bucket-write-route';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

type AliasLifecycle = LookupAliasWrite['state'];

export interface TenantAliasDirectoryInput {
  tenantId: string;
  tenantCode: string;
  tenantSlug: string;
  routeProjection: TenantAliasRouteProjection;
  now?: number;
}

export interface TenantDiscoveryAliasDirectoryInput {
  tenantId: string;
  aliasKind: Exclude<LookupAliasKind, 'tenant_code' | 'tenant_slug' | 'environment_tenant'>;
  aliasValue: string;
  routeProjection: TenantAliasRouteProjection;
  now?: number;
}

/**
 * The Cloudflare implementation of the tenant alias directory (the default): the signed shard
 * registry routes each virtual bucket to its Lookup D1 binding, written through a primary session.
 */
/** The port the deployment composed, or the binding-routed directory over `env`. */
function aliasDirectory(env: Env): LookupAliasDirectoryPort {
  return env.LOOKUP_ALIAS_DIRECTORY ?? bindingRoutedAliasDirectory(env);
}

function bindingRoutedAliasDirectory(env: Env): LookupAliasDirectoryPort {
  return {
    async discoveryRouteProjection(tenantId) {
      const store = await resolveTenantDatabaseSourceFromRegistry(env, {
        tenantId,
        role: 'tenant_core',
        dataRole: 'tenant_core/default',
        shardGroup: 'default',
        shardIndex: 0,
      });
      return {
        schemaVersion: 1,
        tenantRouteGeneration: store.bindingRouteGeneration,
        residencyPolicyId: store.residencyPolicyId,
        target: {
          dataRole: 'tenant_core/default',
          residencyPartition: store.residencyPartition,
          shardId: store.shardId,
          bindingRef: store.bindingRef,
          requiredBindingRouteGeneration: store.bindingRouteGeneration,
        },
      };
    },
    async assertWritable() {
      await createLookupBucketWriteResolver(env);
    },
    writeAliases: (write) => writeBindingRoutedAliases(env, write),
    activateLiveAliases: (activation) => activateBindingRoutedLiveAliases(env, activation),
  };
}

/**
 * The binding-routed live activation (LookupAliasDirectoryPort.activateLiveAliases): a separate
 * operation with its own statements (LOOKUP_ALIAS_LIVE_ACTIVATION_SQL); writeBindingRoutedAliases
 * and its SQL are unchanged. Each alias's two conditional statements run in one batch on its
 * bucket's Lookup D1 database (one writer), so the counter moves exactly when that batch takes the
 * alias from `pending` to `active`.
 */
async function activateBindingRoutedLiveAliases(
  env: Env,
  activation: LookupAliasActivation
): Promise<void> {
  const resolveBucket = await createLookupBucketWriteResolver(env);
  const databases = new Map<number, Awaited<ReturnType<typeof resolveBucket>>>();
  await Promise.all(
    [...new Set(activation.aliases.map(({ index }) => index.virtualBucket))].map(async (bucket) => {
      databases.set(bucket, await resolveBucket(bucket));
    })
  );
  const now = activation.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 1) throw new Error('tenant_alias_timestamp_invalid');
  const projection = canonicalTenantAliasRouteProjection(activation.routeProjection);
  const live = { ...activation, routeProjection: projection };
  const targets: AliasWriteTarget[] = [];
  for (const alias of activation.aliases) {
    const database = databases.get(alias.index.virtualBucket);
    if (!database) throw new Error('tenant_alias_bucket_unavailable');
    const session = database.withSession('first-primary');
    const existing = await session
      .prepare(LOOKUP_ALIAS_SQL.existing)
      .bind(...LOOKUP_ALIAS_PARAMS.existing(alias.index, activation.tenantId))
      .first<LookupAliasRow>();
    if (lookupAliasLiveActivationTarget(existing, projection, alias.projectionJson, alias.reusable))
      targets.push({ ...alias, session });
  }
  for (const { index, projectionJson, session } of targets) {
    const publicationCounter = await session
      .prepare(LOOKUP_ALIAS_SQL.publicationCounter)
      .bind(index.virtualBucket)
      .first<{ present: number }>();
    if (publicationCounter?.present !== 1) {
      throw new Error('tenant_alias_publication_counter_missing');
    }
    const results = await session.batch([
      session
        .prepare(LOOKUP_ALIAS_LIVE_ACTIVATION_SQL.counterActivateIfPending)
        .bind(
          ...LOOKUP_ALIAS_LIVE_ACTIVATION_PARAMS.counterActivateIfPending(
            index,
            activation.tenantId,
            projectionJson,
            now
          )
        ),
      session
        .prepare(LOOKUP_ALIAS_LIVE_ACTIVATION_SQL.activateIfLive)
        .bind(
          ...LOOKUP_ALIAS_LIVE_ACTIVATION_PARAMS.activateIfLive(
            index,
            activation.tenantId,
            projectionJson,
            now
          )
        ),
    ]);
    if (!results[results.length - 1]?.success) throw new Error('tenant_alias_write_failed');
    const reflected = await session
      .prepare(LOOKUP_ALIAS_SQL.existing)
      .bind(...LOOKUP_ALIAS_PARAMS.existing(index, activation.tenantId))
      .first<LookupAliasRow>();
    if (!lookupAliasLiveActivationReflected(reflected, live, projectionJson)) {
      throw new Error('tenant_alias_reflection_failed');
    }
  }
}

export async function resolveTenantDiscoveryAliasDirectoryInput(
  env: Env,
  input: Pick<TenantDiscoveryAliasDirectoryInput, 'tenantId' | 'aliasKind' | 'aliasValue' | 'now'>
): Promise<TenantDiscoveryAliasDirectoryInput> {
  return {
    ...input,
    routeProjection: await aliasDirectory(env).discoveryRouteProjection(input.tenantId),
  };
}

interface AliasWriteTarget extends PreparedLookupAlias {
  session: D1DatabaseSession;
}

async function preparedAliases(
  env: Env,
  input: TenantAliasDirectoryInput
): Promise<PreparedLookupAlias[]> {
  if (!SAFE_ID.test(input.tenantId)) throw new Error('tenant_alias_tenant_id_invalid');
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME?.trim();
  if (!environmentId) throw new Error('tenant_alias_environment_id_missing');
  const projection = canonicalTenantAliasRouteProjection(input.routeProjection);
  const projectionJson = JSON.stringify(projection);
  const [tenantCode, tenantSlug, environmentTenant] = await Promise.all([
    createLookupAliasIndex('tenant_code', input.tenantCode),
    createLookupAliasIndex('tenant_slug', input.tenantSlug),
    createLookupAliasIndex('environment_tenant', environmentId),
  ]);
  return [
    { index: tenantCode, projectionJson, uniqueOwner: true, reusable: false },
    { index: tenantSlug, projectionJson, uniqueOwner: true, reusable: false },
    { index: environmentTenant, projectionJson, uniqueOwner: false, reusable: false },
  ];
}

async function preparedDiscoveryAlias(
  input: TenantDiscoveryAliasDirectoryInput
): Promise<PreparedLookupAlias[]> {
  return [
    discoveryAliasOf(
      input.tenantId,
      await createLookupAliasIndex(input.aliasKind, input.aliasValue),
      input.routeProjection
    ),
  ];
}

function discoveryAliasOf(
  tenantId: string,
  index: LookupAliasIndex,
  routeProjection: TenantAliasRouteProjection
): PreparedLookupAlias {
  if (!SAFE_ID.test(tenantId)) throw new Error('tenant_alias_tenant_id_invalid');
  return {
    index,
    projectionJson: JSON.stringify(canonicalTenantAliasRouteProjection(routeProjection)),
    uniqueOwner: index.aliasKind === 'invitation_token' || index.aliasKind === 'custom_domain',
    reusable: true,
  };
}

function writePreparedAliases(
  env: Env,
  input: { tenantId: string; routeProjection: TenantAliasRouteProjection; now?: number },
  aliases: PreparedLookupAlias[],
  state: AliasLifecycle,
  activeRouteMigration = false
): Promise<void> {
  return aliasDirectory(env).writeAliases({
    tenantId: input.tenantId,
    routeProjection: input.routeProjection,
    ...(input.now !== undefined ? { now: input.now } : {}),
    aliases,
    state,
    activeRouteMigration,
  });
}

/** The binding-routed write: each virtual bucket's Lookup D1 binding, through a primary session. */
async function writeBindingRoutedAliases(env: Env, write: LookupAliasWrite): Promise<void> {
  const { aliases, state, activeRouteMigration } = write;
  const input = write;
  const resolveBucket = await createLookupBucketWriteResolver(env);
  const databases = new Map<number, Awaited<ReturnType<typeof resolveBucket>>>();

  // Resolve every physical binding before the first mutation. This keeps a missing later bucket
  // from exposing only one of the tenant's aliases.
  await Promise.all(
    [...new Set(aliases.map(({ index }) => index.virtualBucket))].map(async (bucket) => {
      databases.set(bucket, await resolveBucket(bucket));
    })
  );

  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 1) throw new Error('tenant_alias_timestamp_invalid');
  const targets: AliasWriteTarget[] = [];

  for (const { index, projectionJson, uniqueOwner, reusable } of aliases) {
    const database = databases.get(index.virtualBucket);
    if (!database) throw new Error('tenant_alias_bucket_unavailable');
    const session = database.withSession('first-primary');
    if (uniqueOwner) {
      const live = await session
        .prepare(LOOKUP_ALIAS_SQL.liveOwners)
        .bind(...LOOKUP_ALIAS_PARAMS.key(index))
        .all<LookupAliasRow>();
      if (live.results.length > 1) throw new Error('tenant_alias_live_owner_ambiguous');
      if (live.results[0] && live.results[0].tenant_id !== input.tenantId) {
        throw new Error('tenant_alias_already_owned');
      }
    }
    const existing = await session
      .prepare(LOOKUP_ALIAS_SQL.existing)
      .bind(...LOOKUP_ALIAS_PARAMS.existing(index, input.tenantId))
      .first<LookupAliasRow>();
    assertLookupAliasTransition(
      existing,
      state,
      canonicalTenantAliasRouteProjection(input.routeProjection),
      projectionJson,
      activeRouteMigration,
      reusable
    );
    targets.push({
      index,
      projectionJson,
      uniqueOwner,
      reusable,
      session,
    });
  }

  for (const { index, projectionJson, session } of targets) {
    if (state === 'active') {
      const publicationCounter = await session
        .prepare(LOOKUP_ALIAS_SQL.publicationCounter)
        .bind(index.virtualBucket)
        .first<{ present: number }>();
      if (publicationCounter?.present !== 1) {
        throw new Error('tenant_alias_publication_counter_missing');
      }
    }
    const aliasWrite = session
      .prepare(LOOKUP_ALIAS_SQL.upsert)
      .bind(...LOOKUP_ALIAS_PARAMS.upsert(index, write, projectionJson, now));
    const counterUpdate =
      state === 'active'
        ? session
            .prepare(LOOKUP_ALIAS_SQL.counterActivate)
            .bind(...LOOKUP_ALIAS_PARAMS.counterActivate(index, input.tenantId, now))
        : session
            .prepare(LOOKUP_ALIAS_SQL.counterDeactivate)
            .bind(...LOOKUP_ALIAS_PARAMS.counterDeactivate(index, input.tenantId, now));
    const results = await session.batch([counterUpdate, aliasWrite]);
    const result = results[results.length - 1];
    if (!result.success) {
      throw new Error('tenant_alias_write_failed');
    }

    const reflected = await session
      .prepare(LOOKUP_ALIAS_SQL.existing)
      .bind(...LOOKUP_ALIAS_PARAMS.existing(index, input.tenantId))
      .first<LookupAliasRow>();
    if (!lookupAliasReflected(reflected, write, projectionJson)) {
      throw new Error('tenant_alias_reflection_failed');
    }
  }
}

async function writeTenantAliases(
  env: Env,
  input: TenantAliasDirectoryInput,
  state: AliasLifecycle,
  activeRouteMigration = false
): Promise<void> {
  return writePreparedAliases(
    env,
    input,
    await preparedAliases(env, input),
    state,
    activeRouteMigration
  );
}

async function writeTenantDiscoveryAlias(
  env: Env,
  input: TenantDiscoveryAliasDirectoryInput,
  state: AliasLifecycle
): Promise<void> {
  return writePreparedAliases(env, input, await preparedDiscoveryAlias(input), state);
}

export function prepareTenantAliasDirectory(
  env: Env,
  input: TenantAliasDirectoryInput
): Promise<void> {
  return writeTenantAliases(env, input, 'pending');
}

export function activateTenantAliasDirectory(
  env: Env,
  input: TenantAliasDirectoryInput
): Promise<void> {
  return writeTenantAliases(env, input, 'active');
}

export function prepareTenantAliasPlacementMigration(
  env: Env,
  input: TenantAliasDirectoryInput
): Promise<void> {
  return writeTenantAliases(env, input, 'pending', true);
}

export function disableTenantAliasDirectory(
  env: Env,
  input: TenantAliasDirectoryInput
): Promise<void> {
  return writeTenantAliases(env, input, 'disabled');
}

/**
 * Reads what a discovery alias write reads (the lookup registry snapshot and its generation) and
 * writes nothing. A caller runs it before a step it cannot take back, so a registry that has not
 * propagated yet stops the request while the request can still be sent again unchanged.
 */
export async function assertTenantDiscoveryAliasDirectoryWritable(env: Env): Promise<void> {
  await aliasDirectory(env).assertWritable();
}

export function prepareTenantDiscoveryAliasDirectory(
  env: Env,
  input: TenantDiscoveryAliasDirectoryInput
): Promise<void> {
  return writeTenantDiscoveryAlias(env, input, 'pending');
}

export function activateTenantDiscoveryAliasDirectory(
  env: Env,
  input: TenantDiscoveryAliasDirectoryInput
): Promise<void> {
  return writeTenantDiscoveryAlias(env, input, 'active');
}

/**
 * Makes discovery alias publication retry-safe after the destination mutation has committed.
 * A pending row is activated directly; a missing or reusable disabled row is prepared and then
 * activated. Other failures (ownership, projection, signature, or storage failures) remain fatal.
 */
export async function ensureActiveTenantDiscoveryAliasDirectory(
  env: Env,
  input: TenantDiscoveryAliasDirectoryInput
): Promise<void> {
  try {
    await activateTenantDiscoveryAliasDirectory(env, input);
    return;
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code !== 'tenant_alias_not_prepared' && code !== 'tenant_alias_lifecycle_terminal') {
      throw error;
    }
  }
  await prepareTenantDiscoveryAliasDirectory(env, input);
  await activateTenantDiscoveryAliasDirectory(env, input);
}

/**
 * Activates a discovery alias only where it is `pending` or already `active`, by a write
 * conditional on that state (LookupAliasDirectoryPort.activateLiveAliases): a `disabled` alias, or
 * one never prepared, stays as it is. Never prepares.
 */
export async function activateLiveTenantDiscoveryAliasDirectory(
  env: Env,
  input: TenantDiscoveryAliasDirectoryInput
): Promise<void> {
  await aliasDirectory(env).activateLiveAliases({
    tenantId: input.tenantId,
    routeProjection: input.routeProjection,
    ...(input.now !== undefined ? { now: input.now } : {}),
    aliases: await preparedDiscoveryAlias(input),
  });
}

export function disableTenantDiscoveryAliasDirectory(
  env: Env,
  input: TenantDiscoveryAliasDirectoryInput
): Promise<void> {
  return writeTenantDiscoveryAlias(env, input, 'disabled');
}

/**
 * disableTenantDiscoveryAliasDirectoryIfPublished for a caller that kept the alias's index (its
 * one-way digest) rather than the value, such as an invitation's token once its row is gone.
 */
export async function disableTenantDiscoveryAliasIndexIfPublished(
  env: Env,
  input: { tenantId: string; index: LookupAliasIndex }
): Promise<void> {
  const routeProjection = await aliasDirectory(env).discoveryRouteProjection(input.tenantId);
  await ignoreUnpublishedAlias(
    writePreparedAliases(
      env,
      { tenantId: input.tenantId, routeProjection },
      [discoveryAliasOf(input.tenantId, input.index, routeProjection)],
      'disabled'
    )
  );
}

async function ignoreUnpublishedAlias(disabling: Promise<void>): Promise<void> {
  try {
    await disabling;
  } catch (error) {
    if (error instanceof Error && error.message === 'tenant_alias_not_prepared') return;
    throw error;
  }
}

/**
 * Deactivates a discovery alias for deletion of its destination. A tenant that has no alias row
 * for the value (the seeded Login UI client is never published to discovery) has nothing to
 * deactivate: that is a normal end. Every other failure (ownership, projection, signature,
 * unreadable directory) still fails.
 */
export async function disableTenantDiscoveryAliasDirectoryIfPublished(
  env: Env,
  input: TenantDiscoveryAliasDirectoryInput
): Promise<void> {
  await ignoreUnpublishedAlias(disableTenantDiscoveryAliasDirectory(env, input));
}
