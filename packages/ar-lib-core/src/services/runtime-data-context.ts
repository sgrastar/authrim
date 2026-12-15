import type { D1Database } from '@cloudflare/workers-types';
import type { Context as HonoContext } from 'hono';
import { ensureDatabaseAdapter, type DatabaseSource } from '../db';
import type { CanonicalOtpLoginUser } from '../repositories/identity/canonical-runtime-user-store';
import type { Env } from '../types/env';
import { isValidPersistedUserId } from '../utils/id';
import type { UserCacheScope, UserPiiCacheMode } from '../utils/kv';
import {
  createLookupBlindIndexes,
  loadVerifiedLookupBucketAssignmentProvider,
  loadVerifiedLookupHmacKeyState,
  LookupRouteResolver,
  LookupDirectoryRepository,
  mergeRotatingLookupMemberships,
  resolveLookupHmacKeys,
  type ResolvedLookupHmacKeys,
  type ResolvedLookupMembership,
  type ResolvedLookupTarget,
  type LookupIdentifierKind,
} from './lookup-directory';
import { createD1ConsistencyRequest } from './control-plane';
import {
  buildReadShardMetadataQuery,
  parseShardMetadataCoordinationRow,
} from './control-plane/coordination-state';
import {
  resolveTenantDatabaseSourceFromRegistry,
  type ResolvedTenantDatabaseSource,
} from './tenant-database-resolver';

const RUNTIME_STATE_CACHE_TTL_MS = 30_000;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

interface CachedRuntimeState<T> {
  value: T;
  loadedAt: number;
}

interface AccountDestinationRow {
  id: string;
  user_id: string;
  lifecycle_state: string;
  directory_publication_state: string;
  account_route_generation: number | string;
}

interface OtpAccountDestinationRow extends AccountDestinationRow {
  account_type: string;
  subject_lifecycle_state: string;
  display_name: string | null;
  email_verified: number | string;
  created_at: number | string;
}

interface ShardMetadataRow {
  binding_ref: string;
  data_role: string;
  residency_partition: string;
}

export interface TenantMetadataContext {
  tenantId: string;
  coreDb: DatabaseSource;
  route: ResolvedTenantDatabaseSource;
}

/** A non-Cloudflare runtime has no D1 binding identity or registry row to expose. */
export interface PortableTenantMetadataContext {
  runtimeKind: 'portable';
  tenantId: string;
  coreDb: DatabaseSource;
  route: Pick<ResolvedTenantDatabaseSource, 'allocationScope'>;
}

export type AnyTenantMetadataContext = TenantMetadataContext | PortableTenantMetadataContext;

/**
 * Which accounts a context may be resolved for besides active ones (an opt-in for callers that
 * act on the account's data, never for an authentication decision): `restricted` also accepts
 * suspended and locked accounts (directory publication still active).
 */
export type AccountLifecycleAcceptance = 'restricted';

/**
 * Internally also `any`: every account the route still names, whatever its state. Only the
 * read-only probe below uses it; no context of such an account leaves this module.
 */
type InternalLifecycleAcceptance = AccountLifecycleAcceptance | 'any';

/** The account states `restricted` accepts besides `active`. */
export const RESTRICTED_ACCOUNT_LIFECYCLE_STATES: readonly string[] = ['suspended', 'locked'];

export interface AccountDataContext {
  tenantId: string;
  accountId: string;
  legacyUserId: string;
  /**
   * The account's lifecycle state where the account was read (absent from runtime ports, which
   * resolve active accounts only).
   */
  lifecycleState?: string;
  membership: ResolvedLookupMembership;
  coreDb: DatabaseSource;
  piiDb: DatabaseSource;
  coreBindingRef: string;
  piiBindingRef: string;
  coreResidencyPartition: string;
  piiResidencyPartition: string;
  accountRouteGeneration: number;
  userCacheScope: UserCacheScope;
  piiCacheMode: UserPiiCacheMode;
}

export interface AccountCoreDataContext {
  tenantId: string;
  accountId: string;
  legacyUserId: string;
  membership: ResolvedLookupMembership;
  coreDb: DatabaseSource;
  coreBindingRef: string;
  coreResidencyPartition: string;
  accountRouteGeneration: number;
}

export interface OtpAccountCoreDataContext extends AccountCoreDataContext {
  user: CanonicalOtpLoginUser;
}

/** An account's Lookup membership resolved to its Core destination only. */
interface AccountCoreRouteResolutionBase {
  resolver: LookupRouteResolver;
  membership: ResolvedLookupMembership;
  accountId: string;
  observedBindingRouteGenerations: Readonly<Record<string, number>>;
  coreResidency: string;
  coreRoute: ResolvedTenantDatabaseSource;
}

interface AccountRouteResolutionBase extends AccountCoreRouteResolutionBase {
  piiResidency: string;
  piiRoute: ResolvedTenantDatabaseSource;
}

const hmacKeyCache = new WeakMap<object, CachedRuntimeState<ResolvedLookupHmacKeys>>();

function requiredEnvironment(env: Env): {
  environmentId: string;
  store: KVNamespace;
  publicJwks: string;
} {
  if (
    !env.AUTHRIM_ENVIRONMENT_NAME ||
    !SAFE_ID.test(env.AUTHRIM_ENVIRONMENT_NAME) ||
    !env.TENANT_RUNTIME_REGISTRY ||
    !env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS
  ) {
    throw new Error('account_data_runtime_registry_unavailable');
  }
  return {
    environmentId: env.AUTHRIM_ENVIRONMENT_NAME,
    store: env.TENANT_RUNTIME_REGISTRY,
    publicJwks: env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS,
  };
}

function normalizeAccountId(value: string): string {
  const normalized = value.trim();
  const accountId = normalized.startsWith('account:') ? normalized : `account:${normalized}`;
  if (!SAFE_ID.test(accountId)) throw new Error('account_data_account_id_invalid');
  return accountId;
}

function timestampToIso(value: number | string): string | null {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp)) return null;
  const absolute = Math.abs(timestamp);
  const milliseconds =
    absolute < 100_000_000_000
      ? timestamp * 1000
      : absolute < 100_000_000_000_000
        ? timestamp
        : absolute < 100_000_000_000_000_000
          ? timestamp / 1000
          : timestamp / 1_000_000;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function loadHmacKeys(env: Env, now: number): Promise<ResolvedLookupHmacKeys> {
  const cached = hmacKeyCache.get(env);
  if (cached && now - cached.loadedAt < RUNTIME_STATE_CACHE_TTL_MS) return cached.value;
  const runtime = requiredEnvironment(env);
  const state = await loadVerifiedLookupHmacKeyState({
    store: runtime.store,
    environmentId: runtime.environmentId,
    publicJwks: runtime.publicJwks,
    now: Math.floor(now / 1000),
  });
  const value = await resolveLookupHmacKeys({
    state,
    slotA: env.LOOKUP_HMAC_KEY_SLOT_A,
    slotB: env.LOOKUP_HMAC_KEY_SLOT_B,
  });
  hmacKeyCache.set(env, { value, loadedAt: now });
  return value;
}

async function firstPrimary<T>(
  source: D1Database,
  sql: string,
  params: unknown[]
): Promise<T | null> {
  return source
    .withSession('first-primary')
    .prepare(sql)
    .bind(...params)
    .first<T>();
}

async function verifyShardMetadata(
  target: ResolvedLookupTarget,
  expectedRole: 'tenant_core/users' | 'tenant_pii'
): Promise<boolean> {
  const query = buildReadShardMetadataQuery(expectedRole);
  const row = query.consolidated
    ? parseShardMetadataCoordinationRow(
        await firstPrimary<{
          epoch_or_version: number | string;
          value_json: string | null;
          updated_at: number | string;
        }>(target.source, query.sql, query.params)
      )
    : await firstPrimary<ShardMetadataRow>(target.source, query.sql, query.params);
  return (
    row?.binding_ref === target.bindingRef &&
    row.data_role === expectedRole &&
    row.residency_partition === target.residencyPartition
  );
}

type AccountRouteIdentifierInput = {
  tenantId: string;
  indexKind: LookupIdentifierKind;
  identifier: string | { issuer: string; subject: string };
  expectedAccountId?: string;
  nowMs?: number;
  /** Read the Lookup membership from the directory's primary, not from a cached route. */
  freshRoute?: boolean;
};

type RouteTarget = ResolvedLookupMembership['routeProjection']['targets'][number];

/** The tenant's one Lookup membership for the identifier, with the generations it observed. */
async function resolveAccountMembershipByIdentifier(env: Env, input: AccountRouteIdentifierInput) {
  if (!SAFE_ID.test(input.tenantId)) throw new Error('account_data_tenant_id_invalid');
  const now = input.nowMs ?? Date.now();
  const runtime = requiredEnvironment(env);
  const [keys, assignments] = await Promise.all([
    loadHmacKeys(env, now),
    loadVerifiedLookupBucketAssignmentProvider({
      store: runtime.store,
      environmentId: runtime.environmentId,
      publicJwks: runtime.publicJwks,
      now: Math.floor(now / 1000),
    }),
  ]);
  const indexes = await createLookupBlindIndexes(input.indexKind, input.identifier, keys.readKeys);
  const resolver = new LookupRouteResolver(env as unknown as Record<string, unknown>, assignments);
  const memberships = (
    await resolver.resolveMemberships({
      indexes,
      ...(input.freshRoute
        ? { bypassCache: true, consistency: createD1ConsistencyRequest('primary_required') }
        : {}),
    })
  ).filter((membership) => {
    if (membership.tenantId !== input.tenantId) return false;
    return (
      input.expectedAccountId === undefined || membership.accountId === input.expectedAccountId
    );
  });
  if (memberships.length !== 1) {
    throw new Error(
      memberships.length === 0 ? 'account_data_route_not_found' : 'account_data_route_ambiguous'
    );
  }
  const membership = memberships[0];
  const observedBindingRouteGenerations = Object.fromEntries(
    membership.routeProjection.targets.map((target) => [
      target.bindingRef,
      target.requiredBindingRouteGeneration,
    ])
  );
  return { resolver, membership, accountId: membership.accountId, observedBindingRouteGenerations };
}

/** The route's target for a data role: the first residency the route names for it. */
function routeTargetFor(
  membership: ResolvedLookupMembership,
  dataRole: 'tenant_core/users' | 'tenant_pii'
): RouteTarget | null {
  const residency = membership.routeProjection.targets.find(
    (target) => target.dataRole === dataRole
  )?.residencyPartition;
  if (!residency) return null;
  return (
    membership.routeProjection.targets.find(
      (target) => target.dataRole === dataRole && target.residencyPartition === residency
    ) ?? null
  );
}

function resolveRouteTargetSource(
  env: Env,
  tenantId: string,
  role: 'tenant_core' | 'tenant_pii',
  target: RouteTarget
) {
  return resolveTenantDatabaseSourceFromRegistry(env, {
    tenantId,
    role,
    dataRole: target.dataRole,
    residencyPartition: target.residencyPartition,
    shardId: target.shardId,
    bindingRef: target.bindingRef,
    requiredBindingRouteGeneration: target.requiredBindingRouteGeneration,
  });
}

/**
 * The account's route to its Core destination alone. The route must still be complete (name a
 * PII destination too), but that destination's binding is not resolved, so a Core-only reader
 * never reaches the PII store.
 */
async function resolveAccountCoreRouteBaseByIdentifier(
  env: Env,
  input: AccountRouteIdentifierInput
): Promise<AccountCoreRouteResolutionBase> {
  const base = await resolveAccountMembershipByIdentifier(env, input);
  const coreTarget = routeTargetFor(base.membership, 'tenant_core/users');
  if (!coreTarget || !routeTargetFor(base.membership, 'tenant_pii')) {
    throw new Error('account_data_route_incomplete');
  }
  const coreRoute = await resolveRouteTargetSource(env, input.tenantId, 'tenant_core', coreTarget);
  return { ...base, coreResidency: coreTarget.residencyPartition, coreRoute };
}

async function resolveAccountRouteBaseByIdentifier(
  env: Env,
  input: AccountRouteIdentifierInput
): Promise<AccountRouteResolutionBase> {
  const base = await resolveAccountMembershipByIdentifier(env, input);
  const coreTarget = routeTargetFor(base.membership, 'tenant_core/users');
  const piiTarget = routeTargetFor(base.membership, 'tenant_pii');
  if (!coreTarget || !piiTarget) throw new Error('account_data_route_incomplete');
  const [coreRoute, piiRoute] = await Promise.all([
    resolveRouteTargetSource(env, input.tenantId, 'tenant_core', coreTarget),
    resolveRouteTargetSource(env, input.tenantId, 'tenant_pii', piiTarget),
  ]);

  return {
    ...base,
    coreResidency: coreTarget.residencyPartition,
    piiResidency: piiTarget.residencyPartition,
    coreRoute,
    piiRoute,
  };
}

async function resolveCoreAccountDestination(
  base: AccountCoreRouteResolutionBase,
  tenantId: string,
  options: { otpTrustedEmail?: string; acceptLifecycle?: InternalLifecycleAcceptance } = {}
): Promise<{
  target: ResolvedLookupTarget;
  account: AccountDestinationRow;
  otpUser: CanonicalOtpLoginUser | null;
}> {
  const account: { value: AccountDestinationRow | null } = { value: null };
  const otpUser: { value: CanonicalOtpLoginUser | null } = { value: null };
  const otpTrustedEmail = options.otpTrustedEmail?.trim().toLowerCase() || null;
  if (options.otpTrustedEmail !== undefined && !otpTrustedEmail) {
    throw new Error('account_data_otp_email_invalid');
  }
  const target = await base.resolver.resolveTargetAndRevalidate({
    membership: base.membership,
    dataRole: 'tenant_core/users',
    residencyPartition: base.coreResidency,
    observedBindingRouteGenerations: base.observedBindingRouteGenerations,
    verifyAtDestination: async (candidate) => {
      if (
        candidate.source !== base.coreRoute.source ||
        candidate.bindingRef !== base.coreRoute.bindingRef ||
        candidate.shardId !== base.coreRoute.shardId ||
        candidate.requiredBindingRouteGeneration !== base.coreRoute.bindingRouteGeneration
      ) {
        return false;
      }
      const session = candidate.source.withSession('first-primary');
      const shardMetadataQuery = buildReadShardMetadataQuery('tenant_core/users');
      const statements = [
        session.prepare(shardMetadataQuery.sql).bind(...shardMetadataQuery.params),
        otpTrustedEmail
          ? session
              .prepare(
                `SELECT account.id,
                        account.user_id,
                        account.lifecycle_state,
                        account.directory_publication_state,
                        account.account_route_generation,
                        account.account_type,
                        account.created_at,
                        subject.lifecycle_state AS subject_lifecycle_state,
                        COALESCE(subject.display_label, account.display_label) AS display_name,
                        COALESCE(
                          (
                            SELECT CASE WHEN contact.verification_state = 'verified' THEN 1 ELSE 0 END
                              FROM contact_points contact
                             WHERE contact.tenant_id = account.tenant_id
                               AND contact.subject_id = subject.id
                               AND contact.contact_type = 'email'
                               AND contact.lifecycle_state = 'active'
                             LIMIT 1
                          ),
                          (
                            SELECT CASE WHEN contact.verification_state = 'verified' THEN 1 ELSE 0 END
                              FROM contact_points contact
                             WHERE contact.tenant_id = account.tenant_id
                               AND contact.account_id = account.id
                               AND contact.contact_type = 'email'
                               AND contact.lifecycle_state = 'active'
                             LIMIT 1
                          ),
                          0
                        ) AS email_verified
                   FROM identity_accounts account
                   JOIN identity_subjects subject
                     ON subject.id = account.primary_subject_id
                    AND subject.tenant_id = account.tenant_id
                  WHERE account.tenant_id = ? AND account.id = ?
                  LIMIT 1`
              )
              .bind(tenantId, base.accountId)
          : session
              .prepare(
                `SELECT id, user_id, lifecycle_state, directory_publication_state,
                        account_route_generation
                   FROM identity_accounts WHERE tenant_id = ? AND id = ? LIMIT 1`
              )
              .bind(tenantId, base.accountId),
      ];
      const results = await session.batch(statements);
      if (
        results.length !== statements.length ||
        results.some((result) => result.success !== true)
      ) {
        return false;
      }
      const rawMetadata = results[0]?.results[0] as Record<string, unknown> | undefined;
      const metadata: ShardMetadataRow | undefined = shardMetadataQuery.consolidated
        ? (parseShardMetadataCoordinationRow(rawMetadata) ?? undefined)
        : (rawMetadata as ShardMetadataRow | undefined);
      account.value = (results[1]?.results[0] as AccountDestinationRow | undefined) ?? null;
      if (
        metadata?.binding_ref !== candidate.bindingRef ||
        metadata.data_role !== 'tenant_core/users' ||
        metadata.residency_partition !== candidate.residencyPartition
      ) {
        return false;
      }
      const accepted = (row: AccountDestinationRow): boolean =>
        options.acceptLifecycle === 'any' ||
        (row.directory_publication_state === 'active' &&
          (row.lifecycle_state === 'active' ||
            (options.acceptLifecycle === 'restricted' &&
              RESTRICTED_ACCOUNT_LIFECYCLE_STATES.includes(row.lifecycle_state))));
      // The shard is the one routed to; only the account there is gone or no longer active.
      if (
        account.value === null ||
        (account.value.id === base.accountId &&
          Number(account.value.account_route_generation) ===
            base.membership.accountRouteGeneration &&
          !accepted(account.value))
      ) {
        return 'account_inactive';
      }
      if (
        account.value?.id !== base.accountId ||
        !accepted(account.value) ||
        Number(account.value.account_route_generation) !== base.membership.accountRouteGeneration
      ) {
        return false;
      }
      if (otpTrustedEmail) {
        const otpRow = account.value as OtpAccountDestinationRow;
        const createdAt = timestampToIso(otpRow.created_at);
        if (!otpRow.account_type || !otpRow.subject_lifecycle_state || !createdAt) return false;
        otpUser.value = {
          id: otpRow.user_id,
          email: otpTrustedEmail,
          name: otpRow.display_name,
          active: otpRow.subject_lifecycle_state === 'active' ? 1 : 0,
          email_verified: Number(otpRow.email_verified) === 1 ? 1 : 0,
          account_type: otpRow.account_type,
          created_at: createdAt,
        };
      }
      return true;
    },
  });
  if (!account.value || !isValidPersistedUserId(account.value.user_id)) {
    throw new Error('account_data_destination_account_invalid');
  }
  return { target, account: account.value, otpUser: otpUser.value };
}

function piiCacheMode(env: Env): UserPiiCacheMode {
  return env.PII_CACHE_MODE === 'merged' ||
    env.PII_CACHE_MODE === 'encrypted_short_ttl' ||
    env.PII_CACHE_MODE === 'no_cross_request_pii'
    ? env.PII_CACHE_MODE
    : 'encrypted_short_ttl';
}

export async function resolveTenantMetadataContext(
  env: Env,
  tenantId: string
): Promise<AnyTenantMetadataContext> {
  if (!SAFE_ID.test(tenantId)) throw new Error('tenant_metadata_tenant_id_invalid');
  if (env.RUNTIME_DATA_PORTS) {
    const resolved = await env.RUNTIME_DATA_PORTS.resolveTenant(tenantId);
    if (resolved.runtimeKind !== 'portable' || resolved.tenantId !== tenantId || !resolved.coreDb) {
      throw new Error('tenant_metadata_context_conflict');
    }
    return resolved;
  }
  const route = await resolveTenantDatabaseSourceFromRegistry(env, {
    tenantId,
    role: 'tenant_core',
    dataRole: 'tenant_core/default',
    shardGroup: 'default',
    shardIndex: 0,
  });
  return {
    tenantId,
    coreDb: route.source,
    route,
  };
}

/** The account's routed PII destination, revalidated there (the PII store holds no lifecycle). */
function resolvePiiAccountDestination(
  base: AccountRouteResolutionBase
): Promise<ResolvedLookupTarget> {
  return base.resolver.resolveTargetAndRevalidate({
    membership: base.membership,
    dataRole: 'tenant_pii',
    residencyPartition: base.piiResidency,
    observedBindingRouteGenerations: base.observedBindingRouteGenerations,
    verifyAtDestination: (target) => {
      if (
        target.source !== base.piiRoute.source ||
        target.bindingRef !== base.piiRoute.bindingRef ||
        target.shardId !== base.piiRoute.shardId ||
        target.requiredBindingRouteGeneration !== base.piiRoute.bindingRouteGeneration
      ) {
        return Promise.resolve(false);
      }
      return verifyShardMetadata(target, 'tenant_pii');
    },
  });
}

type AccountContextIdentifierInput = {
  tenantId: string;
  indexKind: LookupIdentifierKind;
  identifier: string | { issuer: string; subject: string };
  expectedAccountId?: string;
  nowMs?: number;
  /** See AccountLifecycleAcceptance. Runtime ports resolve active accounts only. */
  acceptLifecycle?: AccountLifecycleAcceptance;
  /**
   * Read the route from the Lookup directory's primary instead of a cached one (up to the
   * memory cache's lifetime old), for a caller that acts on who holds the identifier now.
   * Runtime ports cannot promise that: the resolution is refused there.
   */
  freshRoute?: boolean;
};

export async function resolveAccountDataContextByIdentifier(
  env: Env,
  input: AccountContextIdentifierInput
): Promise<AccountDataContext> {
  // Only `restricted` is public (a cast cannot widen it).
  const acceptance: unknown = input.acceptLifecycle;
  if (acceptance !== undefined && acceptance !== 'restricted') {
    throw new Error('account_data_lifecycle_acceptance_invalid');
  }
  return resolveAccountContextInternal(env, input);
}

async function resolveAccountContextInternal(
  env: Env,
  input: Omit<AccountContextIdentifierInput, 'acceptLifecycle'> & {
    acceptLifecycle?: InternalLifecycleAcceptance;
  }
): Promise<AccountDataContext> {
  if (env.RUNTIME_DATA_PORTS) {
    if (!SAFE_ID.test(input.tenantId)) throw new Error('account_data_tenant_id_invalid');
    // A fresh route cannot be promised through the ports: refused rather than served cached.
    if (input.freshRoute) throw new Error('account_data_fresh_route_unsupported');
    // Ports resolve active accounts only, which is stricter than any acceptance asked for.
    const { acceptLifecycle: _acceptLifecycle, freshRoute: _freshRoute, ...portInput } = input;
    const resolved = await env.RUNTIME_DATA_PORTS.resolveAccount(portInput);
    const expectedAccountId = input.expectedAccountId
      ? normalizeAccountId(input.expectedAccountId)
      : input.indexKind === 'account_id' && typeof input.identifier === 'string'
        ? normalizeAccountId(input.identifier)
        : undefined;
    if (
      resolved.tenantId !== input.tenantId ||
      !resolved.accountId ||
      resolved.accountId !== normalizeAccountId(resolved.accountId) ||
      (expectedAccountId !== undefined && resolved.accountId !== expectedAccountId) ||
      resolved.membership.tenantId !== input.tenantId ||
      resolved.membership.accountId !== resolved.accountId ||
      !resolved.coreDb ||
      !resolved.piiDb
    ) {
      throw new Error('account_data_context_conflict');
    }
    return resolved;
  }
  const base = await resolveAccountRouteBaseByIdentifier(env, input);
  // Both are checked; a failure of the PII destination is reported before the core's, so that an
  // inactive account is reported only where both destinations are the ones routed to.
  const [coreSettled, piiSettled] = await Promise.allSettled([
    resolveCoreAccountDestination(base, input.tenantId, { acceptLifecycle: input.acceptLifecycle }),
    resolvePiiAccountDestination(base),
  ]);
  if (piiSettled.status === 'rejected') throw piiSettled.reason;
  if (coreSettled.status === 'rejected') throw coreSettled.reason;
  const coreResolution = coreSettled.value;
  const pii = piiSettled.value;
  const { target: core, account: accountRow } = coreResolution;
  const { membership, accountId } = base;
  const userCacheScope: UserCacheScope = {
    routeGeneration: `account:${membership.accountRouteGeneration}`,
    bindingGeneration: `core:${core.requiredBindingRouteGeneration}:pii:${pii.requiredBindingRouteGeneration}`,
    schemaGeneration: `route:${membership.routeProjection.schemaVersion}`,
  };
  return {
    tenantId: input.tenantId,
    accountId,
    legacyUserId: accountRow.user_id,
    lifecycleState: accountRow.lifecycle_state,
    membership,
    coreDb: core.source,
    piiDb: pii.source,
    coreBindingRef: core.bindingRef,
    piiBindingRef: pii.bindingRef,
    coreResidencyPartition: core.residencyPartition,
    piiResidencyPartition: pii.residencyPartition,
    accountRouteGeneration: membership.accountRouteGeneration,
    userCacheScope,
    piiCacheMode: piiCacheMode(env),
  };
}

/**
 * Read the actual primary Lookup membership for a held DR boundary. Signed registry documents
 * locate its shard; neither runtime membership caches nor KV route payloads are accepted as the
 * account authority. The caller pins the returned targets to its sealed database inventory.
 * Suspended/locked accounts are intentionally retained; this is not an authentication decision.
 */
export async function resolveAccountRouteForSamlDrSnapshot(
  env: Env,
  input: { tenantId: string; accountId: string; accountRouteGeneration: number; nowMs: number }
): Promise<ResolvedLookupMembership['routeProjection']> {
  if (
    env.ENABLE_SAML_DR_EXPORT !== 'true' ||
    env.RUNTIME_DATA_PORTS ||
    !SAFE_ID.test(input.tenantId) ||
    normalizeAccountId(input.accountId) !== input.accountId ||
    !Number.isSafeInteger(input.accountRouteGeneration) ||
    input.accountRouteGeneration < 1 ||
    !Number.isSafeInteger(input.nowMs) ||
    input.nowMs < 0
  )
    throw new Error('saml_dr_account_route_invalid');
  const runtime = requiredEnvironment(env);
  const verified = {
    store: runtime.store,
    environmentId: runtime.environmentId,
    publicJwks: runtime.publicJwks,
    now: Math.floor(input.nowMs / 1000),
  };
  const [state, assignments] = await Promise.all([
    loadVerifiedLookupHmacKeyState(verified),
    loadVerifiedLookupBucketAssignmentProvider(verified),
  ]);
  const keys = await resolveLookupHmacKeys({
    state,
    slotA: env.LOOKUP_HMAC_KEY_SLOT_A,
    slotB: env.LOOKUP_HMAC_KEY_SLOT_B,
  });
  const indexes = await createLookupBlindIndexes('account_id', input.accountId, keys.readKeys);
  const resultSets = await Promise.all(
    indexes.map(async (index) => {
      const assignment = await assignments.resolveActiveAssignment(index.virtualBucket);
      if (
        assignment.state !== 'active' ||
        assignment.virtualBucket !== index.virtualBucket ||
        !/^[A-Z][A-Z0-9_]{0,127}$/u.test(assignment.bindingRef)
      )
        throw new Error('saml_dr_account_route_invalid');
      const binding = (env as unknown as Record<string, unknown>)[assignment.bindingRef] as
        | D1Database
        | undefined;
      if (!binding || typeof binding.withSession !== 'function')
        throw new Error('saml_dr_account_route_invalid');
      return (
        await new LookupDirectoryRepository(binding).findActiveMemberships(
          index,
          createD1ConsistencyRequest('primary_required')
        )
      ).memberships;
    })
  );
  const memberships = mergeRotatingLookupMemberships(resultSets).filter(
    (membership) =>
      membership.tenantId === input.tenantId && membership.accountId === input.accountId
  );
  if (
    memberships.length !== 1 ||
    memberships[0].accountRouteGeneration !== input.accountRouteGeneration ||
    memberships[0].routeProjection.accountRouteGeneration !== input.accountRouteGeneration
  )
    throw new Error('saml_dr_account_route_invalid');
  return structuredClone(memberships[0].routeProjection);
}

/**
 * The Core database holding an account, for the session lifecycle gate only: the account is
 * accepted in any state (the gate reads and judges it; nothing else leaves this function).
 * `not_found` when the directory routes no such account or the routed shard no longer holds it.
 */
export async function resolveAccountCoreForLifecycleGate(
  env: Env,
  input: { tenantId: string; accountId: string; nowMs?: number }
): Promise<DatabaseSource | 'not_found'> {
  const accountId = normalizeAccountId(input.accountId);
  if (!SAFE_ID.test(input.tenantId)) throw new Error('account_data_tenant_id_invalid');
  const ports = env.RUNTIME_DATA_PORTS;
  if (ports) {
    if (typeof ports.resolveAccountCoreForLifecycleGate !== 'function')
      throw new Error('account_lifecycle_gate_unavailable');
    return ports.resolveAccountCoreForLifecycleGate({ ...input, accountId });
  }
  let base: AccountCoreRouteResolutionBase;
  try {
    base = await resolveAccountCoreRouteBaseByIdentifier(env, {
      tenantId: input.tenantId,
      indexKind: 'account_id',
      identifier: accountId,
      expectedAccountId: accountId,
      nowMs: input.nowMs,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'account_data_route_not_found')
      return 'not_found';
    throw error;
  }
  try {
    const { target } = await resolveCoreAccountDestination(base, input.tenantId, {
      acceptLifecycle: 'any',
    });
    return target.source;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'lookup_destination_revalidation_failed' &&
      error.cause === 'account_inactive'
    )
      return 'not_found';
    throw error;
  }
}

export async function resolveAccountCoreDataContext(
  env: Env,
  input: { tenantId: string; accountId: string; nowMs?: number }
): Promise<AccountCoreDataContext> {
  const accountId = normalizeAccountId(input.accountId);
  if (env.RUNTIME_DATA_PORTS) {
    if (!SAFE_ID.test(input.tenantId)) throw new Error('account_data_tenant_id_invalid');
    const resolved = await env.RUNTIME_DATA_PORTS.resolveAccountCore({ ...input, accountId });
    if (
      resolved.tenantId !== input.tenantId ||
      resolved.accountId !== accountId ||
      resolved.membership.tenantId !== input.tenantId ||
      resolved.membership.accountId !== accountId ||
      !resolved.coreDb
    ) {
      throw new Error('account_data_context_conflict');
    }
    return resolved;
  }
  const base = await resolveAccountCoreRouteBaseByIdentifier(env, {
    tenantId: input.tenantId,
    indexKind: 'account_id',
    identifier: accountId,
    expectedAccountId: accountId,
    nowMs: input.nowMs,
  });
  const { target, account } = await resolveCoreAccountDestination(base, input.tenantId);
  return {
    tenantId: input.tenantId,
    accountId,
    legacyUserId: account.user_id,
    membership: base.membership,
    coreDb: target.source,
    coreBindingRef: target.bindingRef,
    coreResidencyPartition: target.residencyPartition,
    accountRouteGeneration: base.membership.accountRouteGeneration,
  };
}

/**
 * Resolve an OTP identifier to its authoritative Core shard and return the complete minimal
 * login projection from the destination revalidation batch. The trusted email is already bound
 * to the account by the Lookup membership, so this path intentionally does not touch tenant PII.
 */
export async function resolveOtpAccountCoreDataContextByIdentifier(
  env: Env,
  input: {
    tenantId: string;
    indexKind: 'email_exact' | 'account_id';
    identifier: string;
    trustedEmail: string;
    expectedAccountId?: string;
    expectedLegacyUserId?: string;
    nowMs?: number;
  }
): Promise<OtpAccountCoreDataContext> {
  const identifier =
    input.indexKind === 'account_id' ? normalizeAccountId(input.identifier) : input.identifier;
  const expectedAccountId =
    input.expectedAccountId !== undefined
      ? normalizeAccountId(input.expectedAccountId)
      : input.indexKind === 'account_id'
        ? identifier
        : undefined;
  const trustedEmail = input.trustedEmail.trim().toLowerCase();
  if (input.indexKind === 'email_exact' && input.identifier.trim().toLowerCase() !== trustedEmail) {
    throw new Error('account_data_otp_email_route_mismatch');
  }
  const base = await resolveAccountCoreRouteBaseByIdentifier(env, {
    tenantId: input.tenantId,
    indexKind: input.indexKind,
    identifier,
    expectedAccountId,
    nowMs: input.nowMs,
  });
  const { target, account, otpUser } = await resolveCoreAccountDestination(base, input.tenantId, {
    otpTrustedEmail: trustedEmail,
  });
  if (input.expectedLegacyUserId !== undefined && account.user_id !== input.expectedLegacyUserId) {
    throw new Error('account_data_otp_route_mismatch');
  }
  if (!otpUser) throw new Error('account_data_otp_projection_invalid');
  return {
    tenantId: input.tenantId,
    accountId: base.accountId,
    legacyUserId: account.user_id,
    membership: base.membership,
    coreDb: target.source,
    coreBindingRef: target.bindingRef,
    coreResidencyPartition: target.residencyPartition,
    accountRouteGeneration: base.membership.accountRouteGeneration,
    user: otpUser,
  };
}

export async function resolveAccountDataContext(
  env: Env,
  input: {
    tenantId: string;
    accountId: string;
    nowMs?: number;
    /** See AccountLifecycleAcceptance. */
    acceptLifecycle?: AccountLifecycleAcceptance;
    /** See resolveAccountDataContextByIdentifier. */
    freshRoute?: boolean;
  }
): Promise<AccountDataContext> {
  const accountId = normalizeAccountId(input.accountId);
  return resolveAccountDataContextByIdentifier(env, {
    tenantId: input.tenantId,
    indexKind: 'account_id',
    identifier: accountId,
    expectedAccountId: accountId,
    nowMs: input.nowMs,
    ...(input.acceptLifecycle ? { acceptLifecycle: input.acceptLifecycle } : {}),
    ...(input.freshRoute ? { freshRoute: true } : {}),
  });
}

/** What an identity provider's data deletion request needs to know of an account, read-only. */
export interface ProviderDataDeletionAccountProbe {
  accountId: string;
  legacyUserId: string;
  /** The account's lifecycle state at its Core destination (active, suspended, deleting, ...). */
  lifecycleState: string;
  /** Whether an active legal hold names the account (its authoritative state). */
  legalHoldActive: boolean;
  /**
   * Whether the account's PII still holds data received for the subject: a linked identity of
   * the provider and subject (any provisioning state), or an unlink operation of it whose raw
   * issuer and subject were not erased yet. With an operation id instead of a subject, whether
   * that operation still holds its raw values.
   */
  providerDataRemains: boolean;
}

async function sha256HexOf(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Read, without handing out the account's databases, what a provider data deletion request
 * needs to know of the account a route names, whatever the account's state (being deleted,
 * deleted, publication disabled): its lifecycle state, whether a legal hold names it, and
 * whether data received for the subject (or held by an unlink operation) remains. The route is
 * read from the Lookup directory's primary. Refused on runtime ports.
 */
export async function probeAccountForProviderDataDeletion(
  env: Env,
  input: {
    tenantId: string;
    /** The account: the one the provider subject routes to, or one by its id. */
    account: { issuer: string; subject: string } | { accountId: string };
    /** What to look for: data for the provider subject, or an unlink operation's raw values. */
    remains: { issuer: string; subject: string } | { unlinkOperationId: string };
  }
): Promise<ProviderDataDeletionAccountProbe> {
  const context =
    'accountId' in input.account
      ? await resolveAccountContextInternal(env, {
          tenantId: input.tenantId,
          indexKind: 'account_id',
          identifier: normalizeAccountId(input.account.accountId),
          expectedAccountId: normalizeAccountId(input.account.accountId),
          acceptLifecycle: 'any',
          freshRoute: true,
        })
      : await resolveAccountContextInternal(env, {
          tenantId: input.tenantId,
          indexKind: 'external_subject',
          identifier: { issuer: input.account.issuer, subject: input.account.subject },
          acceptLifecycle: 'any',
          freshRoute: true,
        });
  const core = ensureDatabaseAdapter(context.coreDb, 'provider-data-deletion-probe-core');
  const pii = ensureDatabaseAdapter(context.piiDb, 'provider-data-deletion-probe-pii');
  const strict = { consistencyClass: 'primary_required' as const };
  const hold = await core.queryOne<{ id: string }>(
    `SELECT id FROM legal_holds
      WHERE tenant_id = ? AND subject_type = 'account' AND subject_id = ? AND state = 'active'
      LIMIT 1`,
    [input.tenantId, context.accountId],
    strict
  );
  let remains: boolean;
  if ('unlinkOperationId' in input.remains) {
    const operation = await pii.queryOne<{ operation_id: string }>(
      `SELECT operation_id FROM pii_identity_operations
        WHERE operation_id = ? AND operation_kind = 'external_unlink'
          AND tenant_id = ? AND account_id = ?
          AND raw_values_erased_at IS NULL
        LIMIT 1`,
      [input.remains.unlinkOperationId, input.tenantId, context.accountId],
      strict
    );
    remains = Boolean(operation);
  } else {
    const { issuer, subject } = input.remains;
    const [link, issuerDigest, subjectDigest] = await Promise.all([
      pii.queryOne<{ id: string }>(
        `SELECT id FROM linked_identities
          WHERE tenant_id = ? AND user_id = ? AND provider_id = ? AND provider_user_id = ?
          LIMIT 1`,
        [input.tenantId, context.legacyUserId, issuer, subject],
        strict
      ),
      sha256HexOf(issuer),
      sha256HexOf(subject),
    ]);
    const operation = link
      ? null
      : await pii.queryOne<{ operation_id: string }>(
          `SELECT operation_id FROM pii_identity_operations
            WHERE operation_kind = 'external_unlink'
              AND tenant_id = ? AND account_id = ? AND issuer_sha256 = ? AND subject_sha256 = ?
              AND raw_values_erased_at IS NULL
            LIMIT 1`,
          [input.tenantId, context.accountId, issuerDigest, subjectDigest],
          strict
        );
    remains = Boolean(link || operation);
  }
  return {
    accountId: context.accountId,
    legacyUserId: context.legacyUserId,
    lifecycleState: context.lifecycleState ?? 'unknown',
    legalHoldActive: Boolean(hold),
    providerDataRemains: remains,
  };
}

/**
 * The account's PII store, for its audit pseudonym (user_anonymization_map) only. Unlike an
 * account context it also resolves while the account is not active (suspended, locked, being
 * deleted), since the audits of those changes still name the user. The route and the PII
 * destination are verified as for an account context; the Core account is not read.
 */
export async function resolveAccountPiiSourceForAudit(
  env: Env,
  input: { tenantId: string; accountId: string; nowMs?: number }
): Promise<DatabaseSource> {
  const accountId = normalizeAccountId(input.accountId);
  if (env.RUNTIME_DATA_PORTS) {
    if (!SAFE_ID.test(input.tenantId)) throw new Error('account_data_tenant_id_invalid');
    return env.RUNTIME_DATA_PORTS.resolveAccountPiiForAudit({ ...input, accountId });
  }
  const base = await resolveAccountRouteBaseByIdentifier(env, {
    tenantId: input.tenantId,
    indexKind: 'account_id',
    identifier: accountId,
    expectedAccountId: accountId,
    nowMs: input.nowMs,
  });
  return (await resolvePiiAccountDestination(base)).source;
}

export async function resolveAccountDataContextByIdentifierFromHono(
  c: HonoContext<{ Bindings: Env }>,
  input: {
    indexKind: 'email_exact' | 'external_subject';
    identifier: string | { issuer: string; subject: string };
  }
): Promise<AccountDataContext> {
  const tenantId =
    ((c as unknown as { get(key: string): unknown }).get('tenantId') as string) ?? '';
  const existing = getAccountDataContextFromHono(c);
  if (existing) {
    if (existing.tenantId !== tenantId) throw new Error('account_data_context_conflict');
    return existing;
  }
  const resolved = await resolveAccountDataContextByIdentifier(c.env, {
    tenantId,
    indexKind: input.indexKind,
    identifier: input.identifier,
  });
  (c as unknown as { set(key: string, value: unknown): void }).set('accountDataContext', resolved);
  return resolved;
}

export async function resolveOtpAccountCoreDataContextByIdentifierFromHono(
  c: HonoContext<{ Bindings: Env }>,
  input: {
    indexKind: 'email_exact' | 'account_id';
    identifier: string;
    trustedEmail: string;
    expectedAccountId?: string;
    expectedLegacyUserId?: string;
  }
): Promise<OtpAccountCoreDataContext> {
  const tenantId =
    ((c as unknown as { get(key: string): unknown }).get('tenantId') as string) ?? '';
  return resolveOtpAccountCoreDataContextByIdentifier(c.env, {
    tenantId,
    ...input,
  });
}

export function getTenantMetadataContextFromHono(
  c: HonoContext<{ Bindings: Env }>
): AnyTenantMetadataContext | undefined {
  return (c as unknown as { get(key: string): unknown }).get('tenantMetadataContext') as
    | AnyTenantMetadataContext
    | undefined;
}

/** Control-plane callers require a real registry identity and must reject a portable route. */
export function getRegistryTenantMetadataRoute(
  metadata: AnyTenantMetadataContext | undefined
): ResolvedTenantDatabaseSource | undefined {
  const route = metadata?.route;
  if (!route) return undefined;
  if (metadata && 'runtimeKind' in metadata && metadata.runtimeKind === 'portable') {
    throw new Error('tenant_metadata_registry_route_required');
  }
  return route as ResolvedTenantDatabaseSource;
}

/**
 * Whether the tenant's accounts are routed through Lookup to their own databases (the
 * `tenant_core/users` and `tenant_pii` shards) instead of being kept in the tenant metadata
 * database. Both allocation scopes route accounts. The registry resolves every tenant metadata
 * context with a route in one of them (resolveTenantMetadataContext returns one or throws), so in
 * a deployed Worker this is true exactly when the request resolved a tenant metadata context.
 * A context without an allocation scope (only a single-database setup builds one) keeps its
 * accounts in the metadata database. A scope this code does not know is refused rather than read
 * as unrouted, which would send account reads and writes to the metadata database.
 *
 * This is the one definition: every Worker that chooses between the metadata database and the
 * account databases decides with it (ar-auth and ar-management call it through their
 * `usesRoutedAccountStorage` wrappers). It used to be three: ar-auth's tenant-exclusive-only
 * check sent shared-pool tenants' passkey, email-code and TOTP requests to the metadata database.
 */
export function usesRoutedAccountStorage(metadata: AnyTenantMetadataContext | undefined): boolean {
  const allocationScope = (metadata?.route as Partial<ResolvedTenantDatabaseSource> | undefined)
    ?.allocationScope;
  if (allocationScope === undefined || allocationScope === null) return false;
  switch (allocationScope) {
    case 'shared_pool':
    case 'tenant_exclusive':
      return true;
    default: {
      // A new allocation scope must be classified here before it compiles.
      const unknownScope: never = allocationScope;
      throw new Error('tenant_metadata_allocation_scope_invalid', { cause: unknownScope });
    }
  }
}

export function getAccountDataContextFromHono(
  c: HonoContext<{ Bindings: Env }>
): AccountDataContext | undefined {
  return (c as unknown as { get(key: string): unknown }).get('accountDataContext') as
    | AccountDataContext
    | undefined;
}

export async function resolveAccountDataContextFromHono(
  c: HonoContext<{ Bindings: Env }>,
  accountId: string
): Promise<AccountDataContext> {
  const tenantId =
    ((c as unknown as { get(key: string): unknown }).get('tenantId') as string) ?? '';
  const normalizedAccountId = normalizeAccountId(accountId);
  const existing = getAccountDataContextFromHono(c);
  if (existing) {
    if (existing.tenantId !== tenantId || existing.accountId !== normalizedAccountId) {
      throw new Error('account_data_context_conflict');
    }
    return existing;
  }
  const resolved = await resolveAccountDataContext(c.env, {
    tenantId,
    accountId: normalizedAccountId,
  });
  (c as unknown as { set(key: string, value: unknown): void }).set('accountDataContext', resolved);
  return resolved;
}
