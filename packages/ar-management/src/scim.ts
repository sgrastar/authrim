/**
 * SCIM 2.0 User and Group Provisioning Endpoints
 *
 * Implements RFC 7643 (Core Schema) and RFC 7644 (Protocol)
 *
 * Endpoints:
 * - GET    /scim/v2/Users           - List users with filtering and pagination
 * - GET    /scim/v2/Users/{id}      - Get user by ID
 * - POST   /scim/v2/Users           - Create new user
 * - PUT    /scim/v2/Users/{id}      - Replace user
 * - PATCH  /scim/v2/Users/{id}      - Update user (partial)
 * - DELETE /scim/v2/Users/{id}      - Delete user
 * - GET    /scim/v2/Groups          - List groups
 * - GET    /scim/v2/Groups/{id}     - Get group by ID
 * - POST   /scim/v2/Groups          - Create new group
 * - PUT    /scim/v2/Groups/{id}     - Replace group
 * - PATCH  /scim/v2/Groups/{id}     - Update group (partial)
 * - DELETE /scim/v2/Groups/{id}     - Delete group
 *
 * @see https://datatracker.ietf.org/doc/html/rfc7643
 * @see https://datatracker.ietf.org/doc/html/rfc7644
 */

import { accountLifecycleAuditFromContext } from './account-lifecycle-audit';
import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { Hono, Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core/types/env';
import {
  invalidateUserCache,
  getTenantIdFromContext,
  createAuthContextFromHono,
  getLogger,
  DEFAULT_TENANT_ID,
  isDatabaseSource,
  resolveAccountDataContext,
  resolveAccountDataContextFromHono,
  hasMalformedPercentEscape,
  isSubjectRemovedError,
} from '@authrim/ar-lib-core';
import {
  type DatabaseAdapter,
  type CanonicalRuntimeUserWriteInput,
  CanonicalIdentityRepository,
  CanonicalRuntimeUserProjectionRepository,
  CanonicalRuntimeUserWriter,
  CanonicalSensitiveValueResolver,
  generateUserIdFromSettings,
  validateCustomClaimWrite,
  persistCustomClaimWrite,
  withGroupInputWrite,
  syncUserLifecycleState,
  resolveCustomClaimRuntimeSourcesFromEnv,
  ensureDatabaseAdapter,
  settleAccountLifecycle,
  transitionAccountLifecycleOnCore,
  createEnvAccountAuthStateFollower,
  DefaultIALUnavailableError,
  ScimMaxIALUnavailableError,
  resolveTenantPolicyInitialAssurance,
  RoleTierBelowWildcardError,
  ROLE_TIER_BELOW_WILDCARD,
} from '@authrim/ar-lib-core';
import { logScimAudit } from '@authrim/ar-lib-scim';
import { canonicalProjectionToScimInternalUser } from './identity-canonical-runtime';
import { deleteAccount } from './account-deletion';
import {
  AccountCreationOperationRepository,
  hashAccountCreationRequest,
} from './account-creation-operation';
import {
  ACCOUNT_CREATION_GENERATIONS_EXHAUSTED,
  ACCOUNT_CREATION_PREVIOUS_ACCOUNT_DELETING,
} from './account-creation-generation';
import {
  executeDurableInitialAccountDirectoryWrite,
  resolveInitialAccountDirectoryWriteTargets,
  type DurableInitialAccountDirectoryWriteResult,
} from './account-directory-producer';
import {
  isAccountDirectoryWriteBindingUnavailable,
  isLookupRegistryGenerationPropagating,
} from './account-directory-errors';
import { writeCanonicalAccountAuthoritative } from './account-authoritative-write';
import {
  hasUnfinishedAccountDeletion,
  AccountDeletionHeldError,
} from './account-directory-removal-producer';
import {
  CrossShardAccountExactSearchService,
  CrossShardAccountListService,
  type CrossShardAccountListItem,
} from './cross-shard-account-list';
import { applyScimInboundIdentityMapping, ScimIdentityMappingError } from './scim-identity-mapping';
import { tenantRBACStores } from './rbac-account-stores';
import {
  createScimGroup,
  deleteScimGroup,
  fetchScimUserGroups,
  findScimGroup,
  listOwnedScimMembers,
  listScimMembersOfGroups,
  splitScimGroupPatch,
  listScimGroupRows,
  scimGroupListSql,
  scimGroupNameTaken,
  setOwnedScimMembers,
  scimMemberAddRefused,
  SCIM_MEMBER_TIER_REFUSAL,
  updateScimGroup,
  type ScimGroupMember,
  type ScimGroupStores,
} from './scim-groups';
import { getScimInboundSettings } from './scim-settings';
import { syncScimIdentifierReplacements } from './scim-identifier-replacement';
import { findActiveAccountLegalHold } from './account-legal-hold-guard';
import { withAdminSessionEndLogout } from './admin-session-end';
import { endedSessionsOf } from './session-end-logout';
import {
  applyScimAssurance,
  claimOf,
  readScimAssurance,
  sameClaim,
  assertScimClaimWithinCeiling,
  ScimIalCeilingError,
  scimAssuranceResource,
  scimClaimInitialAssurance,
  scimTokenRef,
  SCIM_ASSURANCE_SCHEMA,
} from './scim-assurance';
import type { ScimAssuranceClaim } from '@authrim/ar-lib-scim';

interface ScimUserReadOptions {
  canonicalProjectionRepository?: CanonicalRuntimeUserProjectionRepository | null;
  includeInactive?: boolean;
}

type CanonicalUserFilterValue = string | number | boolean | null | undefined;

interface ScimAccountAdapters {
  coreAdapter: DatabaseAdapter;
  piiAdapter: DatabaseAdapter;
}

function createTenantMetadataAdapterFromContext(c: Context<{ Bindings: Env }>): DatabaseAdapter {
  const tenantId = getTenantIdFromContext(c);
  return createAuthContextFromHono(c, tenantId).coreAdapter;
}

function createCanonicalProjectionRepository(
  coreAdapter: DatabaseAdapter,
  piiAdapter: DatabaseAdapter,
  tenantId: string
): CanonicalRuntimeUserProjectionRepository {
  return new CanonicalRuntimeUserProjectionRepository(
    coreAdapter,
    tenantId,
    new CanonicalSensitiveValueResolver(piiAdapter)
  );
}

function adaptersFromAccountRoute(
  route: Awaited<ReturnType<typeof resolveAccountDataContext>>
): ScimAccountAdapters {
  return {
    coreAdapter: ensureDatabaseAdapter(route.coreDb, 'scim-account-core'),
    piiAdapter: ensureDatabaseAdapter(route.piiDb, 'scim-account-pii'),
  };
}

type ScimAccountSearchPurpose = 'active_search' | 'account_lifecycle' | 'account_delete_retry';

async function resolveScimAccountAdaptersFromContext(
  c: Context<{ Bindings: Env }>,
  userId: string,
  purpose: ScimAccountSearchPurpose = 'active_search'
): Promise<ScimAccountAdapters | null> {
  // The standard runtime resolver intentionally revalidates only active accounts. Lifecycle
  // operations must use the canonical cross-shard route so deprovisioned/deleting accounts stay
  // addressable without relying on an active-only loopback RPC.
  if (purpose !== 'active_search') {
    return resolveScimAccountAdapters(c.env, getTenantIdFromContext(c), userId, purpose);
  }
  try {
    return adaptersFromAccountRoute(await resolveAccountDataContextFromHono(c, userId));
  } catch (error) {
    if (
      purpose === 'active_search' &&
      error instanceof Error &&
      ['account_data_route_not_found', 'lookup_destination_revalidation_failed'].includes(
        error.message
      )
    ) {
      return null;
    }
    if (
      !(error instanceof Error) ||
      !['account_data_route_not_found', 'lookup_destination_revalidation_failed'].includes(
        error.message
      )
    ) {
      throw error;
    }
    return resolveScimAccountAdapters(c.env, getTenantIdFromContext(c), userId, purpose);
  }
}

async function resolveScimAccountAdapters(
  env: Env,
  tenantId: string,
  userId: string,
  purpose: ScimAccountSearchPurpose = 'active_search'
): Promise<ScimAccountAdapters | null> {
  if (purpose === 'active_search') {
    try {
      return adaptersFromAccountRoute(
        await resolveAccountDataContext(env, { tenantId, accountId: userId })
      );
    } catch (error) {
      if (
        error instanceof Error &&
        ['account_data_route_not_found', 'lookup_destination_revalidation_failed'].includes(
          error.message
        )
      ) {
        return null;
      }
      throw error;
    }
  }
  const routes = await new CrossShardAccountExactSearchService(env).find({
    tenantId,
    identifier: userId,
    purpose,
  });
  if (routes.length === 0) return null;
  if (routes.length !== 1 || routes[0].legacyUserId !== userId) {
    throw new Error('scim_account_route_projection_invalid');
  }
  return adaptersFromCrossShardItem(env, routes[0]);
}

function adaptersFromCrossShardItem(
  env: Env,
  item: CrossShardAccountListItem
): ScimAccountAdapters {
  const core = (env as unknown as Record<string, unknown>)[item.coreBindingRef];
  const pii = (env as unknown as Record<string, unknown>)[item.piiBindingRef];
  if (!isDatabaseSource(core) || !isDatabaseSource(pii)) {
    throw new Error('scim_account_route_binding_unavailable');
  }
  return {
    coreAdapter: ensureDatabaseAdapter(core, 'scim-list-account-core'),
    piiAdapter: ensureDatabaseAdapter(pii, 'scim-list-account-pii'),
  };
}

async function mapScimConcurrent<T, R>(
  values: readonly T[],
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
  await samlDrAll(workers);
  return results;
}

function canonicalScimRuntimeUser(
  internalUser: Partial<InternalUser>
): Omit<CanonicalRuntimeUserWriteInput, 'userId' | 'tenantId'> {
  return {
    active: internalUser.active === undefined ? true : internalUser.active !== 0,
    emailVerified: Boolean(internalUser.email_verified),
    phoneNumberVerified: Boolean(internalUser.phone_number_verified),
    userType: 'end_user',
    displayName: internalUser.name ?? internalUser.preferred_username ?? internalUser.email ?? null,
    locale: internalUser.locale ?? null,
    zoneinfo: internalUser.zoneinfo ?? null,
    sourceRef: 'scim:/Users',
    externalId: internalUser.external_id ?? null,
    passwordHash: null,
    addressJson: internalUser.address_json ?? null,
    customAttributesJson: internalUser.custom_attributes_json ?? null,
    piiFields: {
      email: true,
      phone_number: true,
      name: true,
      given_name: true,
      family_name: true,
      middle_name: true,
      nickname: true,
      preferred_username: true,
      profile: true,
      picture: true,
      website: true,
      gender: true,
      birthdate: true,
      zoneinfo: true,
      locale: true,
    },
    sensitiveValues: {
      email: internalUser.email,
      phone_number: internalUser.phone_number,
      name: internalUser.name,
      given_name: internalUser.given_name,
      family_name: internalUser.family_name,
      middle_name: internalUser.middle_name,
      nickname: internalUser.nickname,
      preferred_username: internalUser.preferred_username,
      profile: internalUser.profile,
      picture: internalUser.picture,
      website: internalUser.website,
      gender: internalUser.gender,
      birthdate: internalUser.birthdate,
      zoneinfo: internalUser.zoneinfo,
      locale: internalUser.locale,
    },
  };
}

async function maybeSyncCanonicalRuntimeUser(
  c: Context<{ Bindings: Env }>,
  coreAdapter: DatabaseAdapter,
  piiAdapter: DatabaseAdapter,
  tenantId: string,
  userId: string,
  internalUser: Partial<InternalUser>
): Promise<void> {
  const active = internalUser.active === undefined ? true : internalUser.active !== 0;
  const writer = new CanonicalRuntimeUserWriter(
    new CanonicalIdentityRepository(coreAdapter, tenantId),
    piiAdapter
  );
  await writer.syncFromRuntimeUser({
    userId,
    tenantId,
    active,
    keepExistingLifecycle: true,
    emailVerified: Boolean(internalUser.email_verified),
    phoneNumberVerified: Boolean(internalUser.phone_number_verified),
    userType: 'end_user',
    displayName: internalUser.name ?? internalUser.preferred_username ?? internalUser.email ?? null,
    locale: internalUser.locale ?? null,
    zoneinfo: internalUser.zoneinfo ?? null,
    sourceRef: 'scim:/Users',
    externalId: internalUser.external_id ?? null,
    passwordHash: null,
    addressJson: internalUser.address_json ?? null,
    customAttributesJson: internalUser.custom_attributes_json ?? null,
    piiFields: {
      email: true,
      phone_number: true,
      name: true,
      given_name: true,
      family_name: true,
      middle_name: true,
      nickname: true,
      preferred_username: true,
      profile: true,
      picture: true,
      website: true,
      gender: true,
      birthdate: true,
      zoneinfo: true,
      locale: true,
    },
    sensitiveValues: {
      email: internalUser.email,
      phone_number: internalUser.phone_number,
      name: internalUser.name,
      given_name: internalUser.given_name,
      family_name: internalUser.family_name,
      middle_name: internalUser.middle_name,
      nickname: internalUser.nickname,
      preferred_username: internalUser.preferred_username,
      profile: internalUser.profile,
      picture: internalUser.picture,
      website: internalUser.website,
      gender: internalUser.gender,
      birthdate: internalUser.birthdate,
      zoneinfo: internalUser.zoneinfo,
      locale: internalUser.locale,
    },
  });
  // The runtime sync above kept the lifecycle: the `active` flag is a lifecycle transition of its
  // own, audited and co-committed (Core decides; the authentication state follows). Core already
  // there: only settled. A deactivation's ended sessions are told to their relying parties.
  const settle = async (onSessionsEnded?: (sessionIds: string[]) => void) =>
    transitionAccountLifecycleOnCore(
      { core: coreAdapter, authState: createEnvAccountAuthStateFollower(c.env) },
      {
        tenantId,
        userId,
        lifecycleState: active ? 'active' : 'deprovisioned',
        status: active ? 'active' : 'inactive',
        operationId: crypto.randomUUID(),
        // Superseded when a change was requested after this SCIM request: the lifecycle is then
        // left as that change set it, and the response (read back from the store) shows the
        // `active` actually held, never the one asked for.
        requestedVersionMs: scimRequestedAtMs(c),
        audit: await accountLifecycleAuditFromContext(
          c,
          active ? 'user.activated' : 'user.lifecycle_changed',
          { source: 'scim' }
        ),
        convergeOnTarget: true,
        ...(onSessionsEnded ? { onSessionsEnded } : {}),
      }
    );
  // Both directions: an activation can first settle a denial Core held, ending sessions too.
  await withAdminSessionEndLogout(
    c,
    {
      tenantId,
      trigger: {
        action: active ? 'scim.user.activate' : 'scim.user.deactivate',
        operationId: crypto.randomUUID(),
        actorId: await scimActorRef(c),
      },
      audit: 'tenant',
    },
    async (ended) => {
      // Told as each step ends sessions, so a later failure never loses them.
      await settle((sessionIds) => ended.push(...endedSessionsOf(userId, sessionIds)));
    }
  );
}

/**
 * Deletes a SCIM user's account, as `DELETE /Users/:id` and a Bulk `DELETE` operation both do: the
 * tombstone, the account's PII (linked identities, response records, subject identifiers, ...),
 * the runtime user, and its Lookup directory routes. A retried deletion finds what the first
 * attempt wrote.
 */
async function deleteScimAccount(
  c: Context<{ Bindings: Env }>,
  input: {
    coreAdapter: DatabaseAdapter;
    piiAdapter: DatabaseAdapter;
    tenantId: string;
    userId: string;
    existingUser: { email?: string | null; tenant_id?: string | null };
  }
): Promise<void> {
  const { coreAdapter, piiAdapter, tenantId, userId, existingUser } = input;
  // The shared saga (account-deletion.ts), in the administrator's delete's order: the sessions
  // are ended (and their downstream logout started) before the directory removal is prepared.
  const actorId = await scimActorRef(c);
  const deleted = await deleteAccount(c.env, {
    tenantId,
    userId,
    core: coreAdapter,
    pii: piiAdapter,
    email: existingUser.email,
    tombstoneTenantId: existingUser.tenant_id || tenantId,
    tombstone: {
      deletedBy: 'scim_api',
      reason: 'scim_delete',
      metadata: { source: 'scim_api' },
    },
    erasedAtSeconds: Math.floor(Date.now() / 1000),
    endSessions: (operationId, work) =>
      withAdminSessionEndLogout(
        c,
        {
          tenantId,
          trigger: { action: 'scim.user.delete', operationId, actorId },
          audit: 'tenant',
        },
        work
      ),
  });
  // A hold placed since the handler's own check: refused as the handler refuses it.
  if (deleted.status === 'held') throw new AccountDeletionHeldError();
}

/**
 * Fetch user from both Core and PII databases and merge into InternalUser
 */
async function fetchUserWithPII(
  userId: string,
  options: ScimUserReadOptions
): Promise<InternalUser | null> {
  const canonicalProjection = await options.canonicalProjectionRepository?.findByLegacyUserId(
    userId,
    { includeInactive: options.includeInactive }
  );
  if (canonicalProjection?.lifecycle_state === 'deleted') {
    return null;
  }
  return canonicalProjection ? canonicalProjectionToScimInternalUser(canonicalProjection) : null;
}

function parseScimCustomAttributes(
  internalUser: Partial<InternalUser>
): Record<string, unknown> | undefined {
  if (!internalUser.custom_attributes_json) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(internalUser.custom_attributes_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed custom attribute payloads from mapping.
  }

  return {};
}

async function resolveScimCustomClaimSources(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  userId?: string,
  accountAdapters?: ScimAccountAdapters
) {
  if (!accountAdapters) {
    return resolveCustomClaimRuntimeSourcesFromEnv(
      c.env,
      tenantId,
      userId ? { accountId: userId } : {}
    );
  }
  const metadataSources = await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId);
  return {
    schemaDb: metadataSources.schemaDb,
    nonPiiDb: accountAdapters.coreAdapter,
    piiDb: accountAdapters.piiAdapter,
  };
}

async function validateScimCustomClaimWrite(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  internalUser: Partial<InternalUser>,
  options?: {
    userId?: string;
    mergeExistingValues?: boolean;
    deleteMissingFields?: boolean;
    accountAdapters?: ScimAccountAdapters;
  }
) {
  const customClaimSources = await resolveScimCustomClaimSources(
    c,
    tenantId,
    options?.userId,
    options?.accountAdapters
  );
  const creating = !options?.userId;
  const nonPiiDb = customClaimSources.nonPiiDb ?? customClaimSources.schemaDb;
  return validateCustomClaimWrite({
    db: nonPiiDb,
    dbPii: customClaimSources.piiDb,
    piiStorageAvailable: creating,
    schemaDb: customClaimSources.schemaDb,
    tenantId,
    userId: options?.userId,
    submitted: parseScimCustomAttributes(internalUser),
    requireCompleteRecord: true,
    mergeExistingValues: options?.mergeExistingValues,
    deleteMissingFields: options?.deleteMissingFields,
  });
}

async function persistScimCustomClaimWrite(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  userId: string,
  validation: Awaited<ReturnType<typeof validateScimCustomClaimWrite>>,
  accountAdapters?: ScimAccountAdapters
) {
  if (!validation.ok) {
    return;
  }

  const customClaimSources = await resolveScimCustomClaimSources(
    c,
    tenantId,
    userId,
    accountAdapters
  );
  if (!customClaimSources.nonPiiDb) throw new Error('scim_account_route_incomplete');
  await persistCustomClaimWrite({
    db: customClaimSources.nonPiiDb,
    dbPii: customClaimSources.piiDb,
    schemaDb: customClaimSources.schemaDb,
    tenantId,
    userId,
    validation,
  });

  // Validation requires a complete custom-claim record. Keep this lifecycle write D1-only; the
  // caller performs the single ordered AccountAuthState transition from the SCIM `active` value.
  await syncUserLifecycleState({
    db: customClaimSources.nonPiiDb,
    dbPii: customClaimSources.piiDb,
    schemaDb: customClaimSources.schemaDb,
    stateDb: ensureDatabaseAdapter(customClaimSources.nonPiiDb, 'scim-account-state'),
    tenantId,
    userId,
    requestedAtMs: scimRequestedAtMs(c),
    lifecycleAudit: await accountLifecycleAuditFromContext(c, 'user.lifecycle_changed'),
  });
}

const SCIM_GROUP_HAS_CHILDREN_DETAIL =
  'The group has child groups; move or delete them before deleting it';
const DEFAULT_IAL_UNAVAILABLE_DETAIL =
  'The default identity assurance level is unavailable; retry shortly';

const SCIM_ACCOUNT_CREATION_OPERATION_SCHEMA =
  'urn:authrim:params:scim:api:messages:2.0:AccountCreationOperation';

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function scimActorId(c: ScimContext): Promise<string> {
  const authorization = c.req.header('Authorization');
  const match = authorization?.match(/^Bearer ([^\s]+)$/u);
  if (!match) throw new Error('scim_account_actor_unavailable');
  return `scim-token:${await sha256Hex(match[1])}`;
}

/** The SCIM token that acted, for the records of a downstream logout (none when unreadable). */
async function scimActorRef(c: ScimContext): Promise<string | undefined> {
  return scimActorId(c).catch(() => undefined);
}

const SCIM_DERIVED_KEY_PREFIX = 'scim-create:';
const SCIM_PREVIOUS_ACCOUNT_DELETING_DETAIL =
  "The user's previous account is still being deleted; retry shortly";
const SCIM_GENERATIONS_EXHAUSTED_DETAIL =
  'This user has been created and deleted too many times with the same payload; send an Idempotency-Key';

function explicitScimIdempotencyKey(c: ScimContext): string | null {
  const header = c.req.header('Idempotency-Key');
  if (header === undefined) return null;
  const value = header.trim();
  if (
    value.length < 8 ||
    value.length > 128 ||
    // eslint-disable-next-line no-control-regex -- reject header control bytes before persistence
    /[\x00-\x1f\x7f]/u.test(value) ||
    // The derived keys' own namespace (and their generations'): never a caller's.
    value.startsWith(SCIM_DERIVED_KEY_PREFIX)
  ) {
    throw new Error('scim_account_idempotency_key_invalid');
  }
  return value;
}

type ScimAccountCreationSource = { kind: 'single' } | { kind: 'bulk'; bulkId: string };

type ValidScimCustomClaimWrite = Extract<
  Awaited<ReturnType<typeof validateScimCustomClaimWrite>>,
  { ok: true }
>;

async function executeScimAccountCreation(
  c: ScimContext,
  tenantId: string,
  scimUser: Partial<ScimUser>,
  internalUser: Partial<InternalUser>,
  customFieldValidation: ValidScimCustomClaimWrite,
  source: ScimAccountCreationSource,
  assurance: ScimAssuranceClaim | null
): Promise<DurableInitialAccountDirectoryWriteResult> {
  const requestHash = await hashAccountCreationRequest({ source, user: scimUser });
  const explicitKey = source.kind === 'single' ? explicitScimIdempotencyKey(c) : null;
  const idempotencyKey = explicitKey ?? `${SCIM_DERIVED_KEY_PREFIX}${requestHash}`;
  const actorId = await scimActorId(c);
  const candidateUserId = await generateUserIdFromSettings(c.env, tenantId, c.env);
  const customClaimSources = await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId);
  const operationRepository = new AccountCreationOperationRepository(
    createAuthContextFromHono(c, tenantId).coreAdapter
  );
  const userName =
    typeof scimUser.userName === 'string' ? normalizedScimUserName(scimUser.userName) : '';
  // What the token asserts for the user, else the tenant's default IAL for accounts the
  // organisation creates, recorded as evidence with the account. Not knowing the default, the
  // account is not created: it would lack the evidence.
  const initialAssurance = assurance
    ? scimClaimInitialAssurance(assurance, scimTokenRef(c))
    : await resolveTenantPolicyInitialAssurance(c.env, tenantId);

  return executeDurableInitialAccountDirectoryWrite(
    c.env,
    {
      tenantId,
      actorId,
      idempotencyKey,
      // A key derived from the payload: the same user created again after its deletion is a new
      // account. An explicit Idempotency-Key keeps the plain replay of its first result.
      ...(explicitKey === null ? { onDeletedAccount: 'renew' as const } : {}),
      requestHash,
      candidateOperationId: `account-create-${crypto.randomUUID()}`,
      candidateUserId,
      email: typeof internalUser.email === 'string' ? internalUser.email : null,
      externalSubject: scimUserNameSubject(tenantId, userName),
      residencyPolicyId: c.env.DEFAULT_RESIDENCY_PROFILE_ID ?? 'builtin:residency:default',
      residencyPartition: 'default',
    },
    {
      operationRepository,
      async writeAuthoritative(context) {
        const { userId } = await writeCanonicalAccountAuthoritative({
          publication: context.publication,
          tenantCoreUsers: context.tenantCoreUsers,
          tenantPii: context.tenantPii,
          runtimeUser: canonicalScimRuntimeUser(internalUser),
          initialAssurance,
        });
        await persistCustomClaimWrite({
          db: context.tenantCoreUsers,
          dbPii: context.tenantPii,
          schemaDb: customClaimSources.schemaDb,
          tenantId,
          userId,
          validation: customFieldValidation,
        });
        if (internalUser.active === 0) {
          // Created inactive (Core decided in the authoritative write): the state follows.
          await settleAccountLifecycle(
            {
              core: ensureDatabaseAdapter(context.tenantCoreUsers, 'scim-account-lifecycle'),
              authState: createEnvAccountAuthStateFollower(c.env),
            },
            { tenantId, userId }
          );
        } else {
          await syncUserLifecycleState({
            db: context.tenantCoreUsers,
            dbPii: context.tenantPii,
            schemaDb: customClaimSources.schemaDb,
            stateDb: context.tenantCoreUsers,
            tenantId,
            userId,
            accountAuthenticationEnv: c.env,
            requestedAtMs: scimRequestedAtMs(c),
            lifecycleAudit: await accountLifecycleAuditFromContext(c, 'user.lifecycle_changed'),
          });
        }
      },
    }
  );
}

function scimAccountCreationPending(baseUrl: string, operationId: string): Record<string, unknown> {
  return {
    schemas: [SCIM_ACCOUNT_CREATION_OPERATION_SCHEMA],
    id: operationId,
    status: 'directory_pending',
    operationId,
    meta: {
      resourceType: 'AccountCreationOperation',
      location: `${baseUrl}/scim/v2/Operations/${encodeURIComponent(operationId)}`,
    },
  };
}

const SCIM_ACCOUNT_PAGE_SIZE = 100;
const SCIM_MAX_ACCOUNT_SCAN_PAGES = 10_000;

async function fetchCrossShardCanonicalUsers(env: Env, tenantId: string): Promise<InternalUser[]> {
  const service = new CrossShardAccountListService(env, () => Math.floor(Date.now() / 1000));
  const users: InternalUser[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();

  for (let pageNumber = 0; pageNumber < SCIM_MAX_ACCOUNT_SCAN_PAGES; pageNumber += 1) {
    const page = await service.list({
      tenantId,
      accountType: 'user',
      includeInactive: true,
      limit: SCIM_ACCOUNT_PAGE_SIZE,
      cursor,
    });
    const projected = await mapScimConcurrent(page.items, 4, async (item) => {
      const { coreAdapter, piiAdapter } = adaptersFromCrossShardItem(env, item);
      const projection = await createCanonicalProjectionRepository(
        coreAdapter,
        piiAdapter,
        tenantId
      ).findByAccountId(item.id, { includeInactive: true });
      if (!projection || projection.id !== item.legacyUserId || projection.tenant_id !== tenantId) {
        throw new Error('scim_account_route_projection_invalid');
      }
      return canonicalProjectionToScimInternalUser(projection);
    });
    users.push(...projected);
    if (!page.nextCursor) return users;
    if (page.nextCursor === cursor || seenCursors.has(page.nextCursor)) {
      throw new Error('scim_account_cursor_stalled');
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  throw new Error('scim_account_scan_limit_exceeded');
}

async function projectCrossShardCanonicalUsers(
  env: Env,
  tenantId: string,
  items: CrossShardAccountListItem[]
): Promise<InternalUser[]> {
  return mapScimConcurrent(items, 4, async (item) => {
    const { coreAdapter, piiAdapter } = adaptersFromCrossShardItem(env, item);
    const projection = await createCanonicalProjectionRepository(
      coreAdapter,
      piiAdapter,
      tenantId
    ).findByAccountId(item.id, { includeInactive: true });
    if (!projection || projection.id !== item.legacyUserId || projection.tenant_id !== tenantId) {
      throw new Error('scim_account_route_projection_invalid');
    }
    return canonicalProjectionToScimInternalUser(projection);
  });
}

async function fetchCrossShardCanonicalUserPage(
  env: Env,
  tenantId: string,
  offset: number,
  count: number
): Promise<InternalUser[]> {
  if (count === 0) return [];
  const service = new CrossShardAccountListService(env, () => Math.floor(Date.now() / 1000));
  const selected: CrossShardAccountListItem[] = [];
  let remainingOffset = offset;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();

  for (let pageNumber = 0; pageNumber < SCIM_MAX_ACCOUNT_SCAN_PAGES; pageNumber += 1) {
    const page = await service.list({
      tenantId,
      accountType: 'user',
      includeInactive: true,
      limit: SCIM_ACCOUNT_PAGE_SIZE,
      cursor,
    });
    const start = Math.min(remainingOffset, page.items.length);
    remainingOffset -= start;
    selected.push(...page.items.slice(start, start + (count - selected.length)));
    if (selected.length >= count || !page.nextCursor) {
      return projectCrossShardCanonicalUsers(env, tenantId, selected);
    }
    if (page.nextCursor === cursor || seenCursors.has(page.nextCursor)) {
      throw new Error('scim_account_cursor_stalled');
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  throw new Error('scim_account_scan_limit_exceeded');
}

async function fetchCrossShardExactCanonicalUsers(
  env: Env,
  tenantId: string,
  filter: ScimFilterNode
): Promise<InternalUser[] | null> {
  if (
    filter.type !== 'comparison' ||
    filter.operator !== 'eq' ||
    typeof filter.value !== 'string'
  ) {
    return null;
  }
  const attribute = filter.attribute;
  const indexKind =
    attribute === 'id'
      ? 'account_id'
      : attribute === 'userName' || attribute === 'preferred_username'
        ? 'external_subject'
        : attribute === 'emails.value' || attribute === 'email'
          ? 'email_exact'
          : null;
  if (!indexKind) return null;
  const identifier =
    indexKind === 'external_subject' ? normalizedScimUserName(filter.value) : filter.value;
  const routes = await new CrossShardAccountExactSearchService(env).find({
    tenantId,
    identifier,
    purpose: 'account_lifecycle',
    indexKind,
    ...(indexKind === 'external_subject'
      ? { externalSubjectIssuer: `urn:authrim:scim:${tenantId}:username` }
      : {}),
  });
  return (await projectCrossShardCanonicalUsers(env, tenantId, routes)).filter((user) =>
    userMatchesScimFilter(user, filter)
  );
}

function getScimUserFilterValue(user: InternalUser, attribute: string): CanonicalUserFilterValue {
  switch (attribute) {
    case 'id':
      return user.id;
    case 'userName':
    case 'preferred_username':
      return user.preferred_username || user.email;
    case 'emails.value':
    case 'email':
      return user.email;
    case 'name':
    case 'displayName':
      return user.name;
    case 'name.givenName':
    case 'given_name':
      return user.given_name;
    case 'name.familyName':
    case 'family_name':
      return user.family_name;
    case 'active':
      return Boolean(user.active);
    case 'externalId':
    case 'external_id':
      return user.external_id;
    default:
      return undefined;
  }
}

const SUPPORTED_USER_FILTER_ATTRIBUTES = new Set([
  'id',
  'userName',
  'preferred_username',
  'emails.value',
  'email',
  'name',
  'displayName',
  'name.givenName',
  'given_name',
  'name.familyName',
  'family_name',
  'active',
  'externalId',
  'external_id',
]);

function parseSupportedUserFilter(filter: string): ScimFilterNode {
  const parsed = parseScimFilter(filter);
  if (
    parsed.type !== 'comparison' ||
    !parsed.attribute ||
    !SUPPORTED_USER_FILTER_ATTRIBUTES.has(parsed.attribute) ||
    !parsed.operator ||
    !['eq', 'co', 'sw', 'ew'].includes(parsed.operator)
  ) {
    throw new Error('Unsupported SCIM filter');
  }
  if (parsed.attribute === 'active') {
    if (parsed.operator !== 'eq' || typeof parsed.value !== 'boolean') {
      throw new Error('Unsupported SCIM active filter');
    }
  } else if (typeof parsed.value !== 'string') {
    throw new Error('SCIM filter value must be a string');
  }
  return parsed;
}

function userMatchesScimFilter(user: InternalUser, filter: ScimFilterNode): boolean {
  const attribute = filter.attribute!;
  const operator = filter.operator!;
  const actual = getScimUserFilterValue(user, attribute);
  if (operator === 'eq' && attribute === 'active') {
    return Boolean(actual) === filter.value;
  }
  const actualString = actual == null ? '' : String(actual).toLowerCase();
  const expected = String(filter.value).toLowerCase();
  switch (operator) {
    case 'eq':
      return actualString === expected;
    case 'co':
      return actualString.includes(expected);
    case 'sw':
      return actualString.startsWith(expected);
    case 'ew':
      return actualString.endsWith(expected);
    default:
      return false;
  }
}

/**
 * The email of each member, for the members of a SCIM group (read from the member's own account
 * databases; empty for a member the tenant no longer routes to).
 */
async function scimMemberDisplays(
  env: Env,
  members: ScimGroupMember[],
  tenantId: string
): Promise<{ user_id: string; email: string }[]> {
  if (members.length === 0) return [];
  return mapScimConcurrent(members, 4, async ({ subjectId }) => {
    const adapters = await resolveScimAccountAdapters(env, tenantId, subjectId);
    if (!adapters) {
      return { user_id: subjectId, email: '' };
    }
    const projection = await createCanonicalProjectionRepository(
      adapters.coreAdapter,
      adapters.piiAdapter,
      tenantId
    ).findByLegacyUserId(subjectId);
    return { user_id: subjectId, email: projection?.email ?? '' };
  });
}

/** The group's members as SCIM wrote them (see scim-groups.ts), with their emails. */
async function fetchGroupMembersWithPII(
  c: ScimContext,
  stores: ScimGroupStores,
  groupId: string,
  tenantId: string
): Promise<{ user_id: string; email: string }[]> {
  const members = await listOwnedScimMembers(stores, tenantId, groupId);
  return scimMemberDisplays(c.env, members, tenantId);
}

/** Whether the list response shows `members` (else no member is read). */
function scimGroupListNeedsMembers(params: ScimQueryParams): boolean {
  const names = (list: string[] | undefined) =>
    (list ?? []).map((name) =>
      name
        .trim()
        .toLowerCase()
        .replace(/^.*:group:/, '')
    );
  if (params.attributes && params.attributes.length > 0)
    return names(params.attributes).some(
      (name) => name === 'members' || name.startsWith('members.')
    );
  return !names(params.excludedAttributes).includes('members');
}

/**
 * The canonical user (subject) a member value names, with its account database: null when the
 * tenant routes no active account to it, or when it routes one whose SCIM User id is another
 * value (an alias such as `account:<id>`), so only the User's own id is stored as a member.
 */
async function resolveScimMemberRoute(
  env: Env,
  tenantId: string,
  value: string
): Promise<ScimGroupMember | null> {
  try {
    const route = await resolveAccountDataContext(env, { tenantId, accountId: value });
    if (route.legacyUserId !== value) return null;
    return {
      subjectId: route.legacyUserId,
      account: ensureDatabaseAdapter(route.coreDb, 'scim-member-core'),
    };
  } catch (error) {
    if (
      error instanceof Error &&
      ['account_data_route_not_found', 'lookup_destination_revalidation_failed'].includes(
        error.message
      )
    ) {
      return null;
    }
    throw error;
  }
}

/** The databases SCIM group operations use: group definitions and every account database. */
async function scimGroupStores(c: ScimContext, tenantId: string): Promise<ScimGroupStores> {
  const stores = await tenantRBACStores(c, tenantId);
  return { metadata: stores.metadata, accounts: stores.accounts, cache: c.env.REBAC_CACHE };
}

/**
 * The account database of each requested member (each once), and the members the tenant has no
 * active account for. A member already in the group (`known`, as its rows were read) is kept as
 * read, so a suspended or locked member does not fail a write that leaves it in place; only new
 * members are resolved.
 */
async function resolveScimGroupMembers(
  env: Env,
  tenantId: string,
  userIds: string[],
  known: ScimGroupMember[] = []
): Promise<{ members: ScimGroupMember[]; missing: string[] }> {
  const knownById = new Map(known.map((member) => [member.subjectId, member]));
  const uniqueUserIds = [...new Set(userIds.filter(Boolean))];
  const resolved = await mapScimConcurrent(
    uniqueUserIds,
    4,
    async (userId) => knownById.get(userId) ?? resolveScimMemberRoute(env, tenantId, userId)
  );
  const members: ScimGroupMember[] = [];
  const missing: string[] = [];
  uniqueUserIds.forEach((value, index) => {
    const member = resolved[index];
    if (member) members.push(member);
    else missing.push(value);
  });
  return { members, missing };
}

/** Whether any of the values is not the SCIM User id of an active account of the tenant. */
async function unknownScimMemberValues(
  env: Env,
  tenantId: string,
  values: string[]
): Promise<boolean> {
  const resolved = await mapScimConcurrent(values, 4, (value) =>
    resolveScimMemberRoute(env, tenantId, value)
  );
  return resolved.some((member) => member === null);
}

function resolveBulkMemberId(value: string, bulkIdMap?: Map<string, string>): string {
  if (bulkIdMap && value.startsWith('bulkId:')) {
    return bulkIdMap.get(value.substring(7)) ?? value;
  }
  return value;
}

function resolveScimGroupMemberIds(
  members: ScimGroup['members'] | undefined,
  bulkIdMap?: Map<string, string>
): string[] {
  return (members ?? []).map((member) => resolveBulkMemberId(member.value, bulkIdMap));
}

function duplicateGroupNameBulkResponse(method: string): ScimBulkOperationResponse {
  return {
    method: method as ScimBulkMethod,
    status: '409',
    response: {
      schemas: [SCIM_SCHEMAS.ERROR],
      status: '409',
      detail: 'Group with this name already exists',
      scimType: 'uniqueness',
    },
  };
}

/** The shared membership writer's refusal (RoleTierBelowWildcardError), however it is thrown. */
function isRoleTierBelowWildcardError(error: unknown): boolean {
  return (
    error instanceof RoleTierBelowWildcardError ||
    (error instanceof Error && error.message === ROLE_TIER_BELOW_WILDCARD)
  );
}

/** A bulk operation adding members to a group that carries a role below its wildcard tier. */
function memberTierRefusalBulkResponse(method: string, bulkId?: string): ScimBulkOperationResponse {
  return {
    method: method as ScimBulkMethod,
    bulkId,
    status: '409',
    response: {
      schemas: [SCIM_SCHEMAS.ERROR],
      status: '409',
      detail: SCIM_MEMBER_TIER_REFUSAL,
    },
  };
}

function invalidGroupMemberBulkResponse(
  method: string,
  bulkId?: string
): ScimBulkOperationResponse {
  return {
    method: method as ScimBulkMethod,
    bulkId,
    status: '400',
    response: {
      schemas: [SCIM_SCHEMAS.ERROR],
      status: '400',
      detail: 'Group member does not exist in this tenant',
      scimType: 'invalidValue',
    },
  };
}
import {
  // Types
  SCIM_SCHEMAS,
  SCIM_BULK_SCHEMAS,
  type ScimUser,
  type ScimGroup,
  type ScimListResponse,
  type ScimError,
  type ScimPatchOp,
  type ScimQueryParams,
  type ScimErrorType,
  type ScimBulkRequest,
  type ScimBulkResponse,
  type ScimBulkOperation,
  type ScimBulkOperationResponse,
  type ScimBulkMethod,
  type BulkOperationConfig,
  type ScimFilterNode, // Mapper utilities
  userToScim,
  groupToScim,
  scimToGroup,
  generateEtag,
  parseEtag,
  applyPatchOperations,
  validateScimUser,
  validateScimGroup,
  validateScimPatchOp,
  type InternalUser,
  // Filter utilities
  parseScimFilter,
  filterToSql, // Auth middleware
  scimAuthMiddleware,
} from '@authrim/ar-lib-scim';

/**
 * SCIM Service Provider Configuration type (RFC 7643 Section 5)
 */
interface ScimServiceProviderConfig {
  schemas: string[];
  documentationUri?: string;
  patch: { supported: boolean };
  bulk: { supported: boolean; maxOperations: number; maxPayloadSize: number };
  filter: { supported: boolean; maxResults: number };
  changePassword: { supported: boolean };
  sort: { supported: boolean };
  etag: { supported: boolean };
  authenticationSchemes: Array<{
    type: string;
    name: string;
    description: string;
    specUri?: string;
    documentationUri?: string;
    primary?: boolean;
  }>;
  meta: {
    location: string;
    resourceType: string;
    created?: string;
    lastModified?: string;
    version?: string;
  };
}

const app = new Hono<{ Bindings: Env }>();

// SCIM Discovery endpoints that should be accessible without authentication (RFC 7644 Section 4)
const SCIM_DISCOVERY_PATHS = ['/ServiceProviderConfig', '/ResourceTypes', '/Schemas'];

function isScimDiscoveryRequest(method: string, pathname: string): boolean {
  if (method !== 'GET') return false;

  const mountIndex = pathname.indexOf('/scim/v2');
  const routePath = mountIndex >= 0 ? pathname.slice(mountIndex + '/scim/v2'.length) : pathname;
  return SCIM_DISCOVERY_PATHS.some(
    (discoveryPath) =>
      routePath === discoveryPath ||
      (discoveryPath !== '/ServiceProviderConfig' &&
        routePath.startsWith(`${discoveryPath}/`) &&
        !routePath.slice(discoveryPath.length + 1).includes('/'))
  );
}

function resolveScimTenantId(c: ScimContext): string | null {
  const contextTenantId = (c as any).get?.('tenantId');
  if (typeof contextTenantId === 'string' && contextTenantId.trim()) {
    return contextTenantId.trim();
  }

  // Single-tenant deployments have an explicit deployment default. Multi-tenant
  // SCIM must be host/context resolved by the outer request context middleware.
  if (!c.env.BASE_DOMAIN) {
    return c.env.DEFAULT_TENANT_ID || DEFAULT_TENANT_ID;
  }

  return null;
}

/**
 * When each SCIM request was received, taken before anything else runs. A lifecycle change orders
 * by it (request order, not execution order): an administrator's change requested after a delayed
 * SCIM request is never lifted by it. A Bulk request's operations share the Bulk request's time.
 */
const scimRequestReceivedAt = new WeakMap<Request, number>();
app.use('*', async (c, next) => {
  scimRequestReceivedAt.set(c.req.raw, Date.now());
  await next();
});

function scimRequestedAtMs(c: Context<{ Bindings: Env }>): number {
  const receivedAt = scimRequestReceivedAt.get(c.req.raw);
  // Every request passes the middleware above; a missing entry is a wiring fault.
  if (receivedAt === undefined) throw new Error('scim_request_time_missing');
  return receivedAt;
}

// Set SCIM Content-Type for all responses (RFC 7644 Section 3.1)
app.use('*', async (c, next) => {
  await next();
  // Set Content-Type to application/scim+json for JSON responses
  const contentType = c.res.headers.get('Content-Type');
  if (contentType?.includes('application/json')) {
    c.res.headers.set('Content-Type', 'application/scim+json; charset=utf-8');
  }
});

// A malformed percent escape is refused, not repaired: Hono would decode the rest of the path and
// route on the repaired text (see hasMalformedPercentEscape), and the switches below judge that.
app.use('*', async (c, next) => {
  if (hasMalformedPercentEscape(c.req.url)) {
    return c.json(
      {
        schemas: [SCIM_SCHEMAS.ERROR],
        status: '400',
        scimType: 'invalidSyntax',
        detail: 'The request path is malformed',
      },
      400
    );
  }
  return next();
});

// Fail closed if a multi-tenant SCIM request reaches this router without a
// tenant context. In single-tenant mode we materialize the deployment default
// tenant instead of relying on an implicit string fallback in route handlers.
app.use('*', async (c, next) => {
  const tenantId = resolveScimTenantId(c);
  if (!tenantId) {
    return scimError(c, 403, 'Tenant context is required', 'invalidValue');
  }
  (c as any).set('tenantId', tenantId);
  return next();
});

// Apply SCIM authentication to all routes EXCEPT discovery endpoints
app.use('*', async (c, next) => {
  const path = c.req.path;
  // Skip auth only for anchored GET discovery routes. Reserved-looking resource
  // IDs such as /Users/Schemas must still pass through SCIM authentication.
  if (isScimDiscoveryRequest(c.req.method, path)) {
    return next();
  }
  return scimAuthMiddleware(c, next);
});

app.use('*', async (c, next) => {
  const path = c.req.path;
  if (isScimDiscoveryRequest(c.req.method, path)) return next();
  const settings = await getScimInboundSettings(c.env, getTenantIdFromContext(c));
  if (!settings.enabled) return scimError(c, 403, 'SCIM inbound provisioning is disabled');
  if (path.includes('/Users') && !settings.usersEnabled) {
    return scimError(c, 403, 'SCIM User provisioning is disabled');
  }
  if (path.includes('/Groups') && !settings.groupsEnabled) {
    return scimError(c, 403, 'SCIM Group provisioning is disabled');
  }
  if (path.endsWith('/Bulk') && !settings.bulkEnabled) {
    return scimError(c, 403, 'SCIM Bulk operations are disabled');
  }
  return next();
});

/**
 * SCIM Context type alias
 */
type ScimContext = Context<{ Bindings: Env }>;

/**
 * Helper: Get base URL from request
 */
function getBaseUrl(c: ScimContext): string {
  const url = new URL(c.req.url);
  return `${url.protocol}//${url.host}`;
}

/**
 * Helper: Return SCIM error response
 */
function scimError(
  c: ScimContext,
  status: 400 | 401 | 403 | 404 | 409 | 412 | 413 | 500 | 503,
  detail: string,
  scimType?: ScimErrorType,
  extensions?: Record<string, unknown>
): Response {
  const error: ScimError & Record<string, unknown> = {
    schemas: [SCIM_SCHEMAS.ERROR],
    status: status.toString(),
    detail,
  };

  if (scimType) {
    error.scimType = scimType;
  }

  if (extensions) {
    Object.assign(error, extensions);
  }

  return c.json(error, status);
}

/** What a SCIM client is told of a claim above the ceiling: the extension and the ceiling only. */
function scimCeilingDetail(error: ScimIalCeilingError): string {
  return `${SCIM_ASSURANCE_SCHEMA}.ial must not be above ${error.ceiling}, the highest level accepted from SCIM`;
}

const SCIM_CEILING_UNAVAILABLE_DETAIL =
  'The identity assurance ceiling for SCIM is unavailable; retry shortly';

/** The response for a claim refused by the ceiling (400), or one that could not be checked (503). */
function scimCeilingError(c: ScimContext, error: unknown): Response | null {
  if (error instanceof ScimIalCeilingError) {
    return scimError(c, 400, scimCeilingDetail(error), 'invalidValue');
  }
  if (error instanceof ScimMaxIALUnavailableError) {
    c.header('Retry-After', '5');
    return scimError(c, 503, SCIM_CEILING_UNAVAILABLE_DETAIL);
  }
  return null;
}

function scimMappingError(c: ScimContext, error: unknown): Response | null {
  if (!(error instanceof ScimIdentityMappingError)) return null;
  const status = error.code === 'mapping_required_output_missing' ? 400 : 503;
  return scimError(c, status, error.message, 'invalidValue');
}

function scimLookupInputError(c: ScimContext, error: unknown): Response | null {
  if (!(error instanceof Error) || error.message !== 'lookup_email_invalid') return null;
  return scimError(c, 400, 'A mapped email address is invalid', 'invalidValue');
}

function scimIdentifierReplacementError(c: ScimContext, error: unknown): Response | null {
  if (!(error instanceof Error)) return null;
  if (
    [
      'identifier_replacement_reservation_conflict',
      'identifier_replacement_operation_active',
      'identifier_replacement_idempotency_conflict',
      'identifier_replacement_old_route_invalid',
    ].includes(error.message)
  ) {
    return scimError(c, 409, 'User identifier already exists or is being changed', 'uniqueness');
  }
  if (error.message.startsWith('identifier_replacement_')) {
    return scimError(c, 503, 'User identifier update is temporarily unavailable');
  }
  return null;
}

async function syncUpdatedScimIdentifiers(
  c: ScimContext,
  tenantId: string,
  userId: string,
  adapters: ScimAccountAdapters,
  existingUser: InternalUser,
  internalUser: Partial<InternalUser>
): Promise<void> {
  await syncScimIdentifierReplacements({
    env: c.env,
    core: adapters.coreAdapter,
    pii: adapters.piiAdapter,
    tenantId,
    accountId: userId,
    actorRef: await scimActorId(c),
    oldValues: {
      email: existingUser.email,
      userName: existingUser.preferred_username,
    },
    newValues: {
      email: internalUser.email,
      userName: internalUser.preferred_username,
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readScimJson<T>(
  c: ScimContext
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  try {
    const text = await c.req.text();
    if (!text.trim()) {
      return {
        ok: false,
        response: scimError(c, 400, 'Request body must contain JSON', 'invalidSyntax'),
      };
    }
    return { ok: true, value: JSON.parse(text) as T };
  } catch {
    return {
      ok: false,
      response: scimError(c, 400, 'Request body contains invalid JSON', 'invalidSyntax'),
    };
  }
}

function validateScimResourceSchemas(value: unknown, requiredSchema: string): string[] {
  if (!isRecord(value) || !Array.isArray(value.schemas)) {
    return [`schemas must include ${requiredSchema}`];
  }
  if (
    !value.schemas.every((schema) => typeof schema === 'string') ||
    !value.schemas.includes(requiredSchema)
  ) {
    return [`schemas must include ${requiredSchema}`];
  }
  return [];
}

function normalizedScimUserName(value: string): string {
  return value.trim().toLowerCase();
}

function scimUserNameSubject(
  tenantId: string,
  userName: string
): {
  issuer: string;
  subject: string;
} {
  return {
    issuer: `urn:authrim:scim:${tenantId}:username`,
    subject: normalizedScimUserName(userName),
  };
}

const SCIM_PASSWORD_UNSUPPORTED_DETAIL =
  'SCIM password provisioning is not supported; use Passkey, Email Code, Directory Connector, or External IdP authentication';

function hasScimPasswordCredential(scimUser: Partial<ScimUser>): boolean {
  return Object.prototype.hasOwnProperty.call(scimUser, 'password');
}

function scimPasswordUnsupportedError(c: ScimContext): Response {
  return scimError(c, 400, SCIM_PASSWORD_UNSUPPORTED_DETAIL, 'invalidValue');
}

function scimPasswordUnsupportedBulkResponse(
  method: ScimBulkMethod,
  bulkId?: string
): ScimBulkOperationResponse {
  return {
    method,
    bulkId,
    status: '400',
    response: {
      schemas: [SCIM_SCHEMAS.ERROR],
      status: '400',
      detail: SCIM_PASSWORD_UNSUPPORTED_DETAIL,
      scimType: 'invalidValue',
    },
  };
}

function toCustomClaimErrorExtensions(validation: {
  missingRequiredFields?: Array<{ fieldKey: string; label: string; fieldType: string }>;
}): Record<string, unknown> | undefined {
  if (!validation.missingRequiredFields || validation.missingRequiredFields.length === 0) {
    return undefined;
  }

  return {
    missing_required_fields: validation.missingRequiredFields.map((field) => ({
      field_key: field.fieldKey,
      label: field.label,
      field_type: field.fieldType,
    })),
  };
}

/**
 * Allowed sortBy columns for Users (SCIM attribute -> DB column)
 * Prevents SQL injection by whitelisting valid column names
 */
const ALLOWED_USER_SORT_COLUMNS: Record<string, string> = {
  userName: 'preferred_username',
  displayName: 'name',
  name: 'name',
  'name.givenName': 'given_name',
  'name.familyName': 'family_name',
  'emails.value': 'email',
  email: 'email',
  created: 'created_at',
  lastModified: 'updated_at',
  // Also allow direct DB column names for backwards compatibility
  preferred_username: 'preferred_username',
  given_name: 'given_name',
  family_name: 'family_name',
  created_at: 'created_at',
  updated_at: 'updated_at',
  id: 'id',
};

/**
 * Allowed sortBy columns for Groups (SCIM attribute -> DB column)
 */
const ALLOWED_GROUP_SORT_COLUMNS: Record<string, string> = {
  displayName: 'display_name',
  name: 'display_name',
  created: 'created_at',
  // Also allow direct DB column names
  created_at: 'created_at',
  id: 'id',
};

/**
 * Validate and map sortBy parameter to safe DB column name
 * @returns DB column name or null if invalid
 */
function validateSortColumn(sortBy: string, allowedColumns: Record<string, string>): string | null {
  return allowedColumns[sortBy] || null;
}

/**
 * Helper: Parse query parameters
 */
function parseQueryParams(c: ScimContext): ScimQueryParams {
  const params: ScimQueryParams = {};

  const filter = c.req.query('filter');
  if (filter) params.filter = filter;

  const sortBy = c.req.query('sortBy');
  if (sortBy) params.sortBy = sortBy;

  const sortOrder = c.req.query('sortOrder');
  if (sortOrder) params.sortOrder = sortOrder as 'ascending' | 'descending';

  const startIndex = c.req.query('startIndex');
  if (startIndex) params.startIndex = Number(startIndex);

  const count = c.req.query('count');
  if (count) params.count = Number(count);

  const attributes = c.req.query('attributes');
  if (attributes) params.attributes = attributes.split(',').map((a: string) => a.trim());

  const excludedAttributes = c.req.query('excludedAttributes');
  if (excludedAttributes)
    params.excludedAttributes = excludedAttributes.split(',').map((a: string) => a.trim());

  return params;
}

function invalidPaginationParameters(params: ScimQueryParams): string | null {
  if (
    params.startIndex !== undefined &&
    (!Number.isSafeInteger(params.startIndex) || params.startIndex < 1)
  ) {
    return 'startIndex must be a positive integer';
  }
  if (params.count !== undefined && (!Number.isSafeInteger(params.count) || params.count < 0)) {
    return 'count must be a non-negative integer';
  }
  if (
    params.sortOrder !== undefined &&
    params.sortOrder !== 'ascending' &&
    params.sortOrder !== 'descending'
  ) {
    return 'sortOrder must be ascending or descending';
  }
  return null;
}

function projectScimResource<T extends object>(
  resource: T,
  params: Pick<ScimQueryParams, 'attributes' | 'excludedAttributes'>
): T {
  const source = resource as Record<string, unknown>;
  let projected: Record<string, unknown> = structuredClone(source);
  if (params.attributes?.length) {
    projected = {};
    for (const alwaysReturned of ['schemas', 'id', 'meta']) {
      if (alwaysReturned in source)
        projected[alwaysReturned] = structuredClone(source[alwaysReturned]);
    }
    for (const path of params.attributes) copyScimPath(source, projected, path);
  }
  for (const path of params.excludedAttributes ?? []) {
    const [topLevel] = scimPathParts(path);
    if (topLevel && ['schemas', 'id', 'meta'].includes(topLevel)) continue;
    deleteScimPath(projected, path);
  }
  return projected as T;
}

/** An attribute of an extension: the extension's schema URN, then the attribute path (RFC 7644 3.10). */
const EXTENSION_ATTRIBUTE_PATH = /^(urn:[^\s[\]]*?:\d+\.\d+:[A-Za-z][A-Za-z0-9]*)(?::(.+))?$/;

function scimPathParts(path: string): string[] {
  const extension = EXTENSION_ATTRIBUTE_PATH.exec(path);
  if (extension) {
    return [extension[1], ...(extension[2] ?? '').split('.').filter(Boolean)];
  }
  return path.split('.').filter(Boolean);
}

function copyScimPath(
  source: Record<string, unknown>,
  destination: Record<string, unknown>,
  path: string
): void {
  const parts = scimPathParts(path);
  let sourceCursor: unknown = source;
  let destinationCursor = destination;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!sourceCursor || typeof sourceCursor !== 'object' || !(part in sourceCursor)) return;
    const value = (sourceCursor as Record<string, unknown>)[part];
    if (index === parts.length - 1) {
      destinationCursor[part] = structuredClone(value);
      return;
    }
    if (!destinationCursor[part] || typeof destinationCursor[part] !== 'object') {
      destinationCursor[part] = {};
    }
    destinationCursor = destinationCursor[part] as Record<string, unknown>;
    sourceCursor = value;
  }
}

function deleteScimPath(resource: Record<string, unknown>, path: string): void {
  const parts = scimPathParts(path);
  let cursor = resource;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const next = cursor[parts[index]];
    if (!next || typeof next !== 'object' || Array.isArray(next)) return;
    cursor = next as Record<string, unknown>;
  }
  delete cursor[parts.at(-1)!];
}

function asksForScimAssurance(attributes: string[] | undefined): boolean {
  const schema = SCIM_ASSURANCE_SCHEMA.toLowerCase();
  return (attributes ?? []).some((attribute) => {
    const name = attribute.toLowerCase();
    return name === schema || name.startsWith(`${schema}:`);
  });
}

function invalidProjectionParameters(params: ScimQueryParams): boolean {
  return Boolean(params.attributes?.length && params.excludedAttributes?.length);
}

// ============================================================================
// SCIM Discovery Endpoints (RFC 7644 Section 4)
// ============================================================================

/**
 * GET /scim/v2/ServiceProviderConfig - Service Provider Configuration
 * RFC 7644 Section 4 - REQUIRED endpoint
 */
app.get('/ServiceProviderConfig', async (c) => {
  const baseUrl = getBaseUrl(c);
  const settings = await getScimInboundSettings(c.env, getTenantIdFromContext(c));

  const config: ScimServiceProviderConfig = {
    schemas: [SCIM_SCHEMAS.SERVICE_PROVIDER_CONFIG],
    documentationUri: `${baseUrl}/docs/scim`,
    patch: {
      supported: true,
    },
    bulk: {
      supported: settings.enabled && settings.bulkEnabled,
      maxOperations: settings.bulkMaxOperations,
      maxPayloadSize: settings.bulkMaxPayloadSize,
    },
    filter: {
      supported: true,
      maxResults: 1000,
    },
    changePassword: {
      supported: false,
    },
    sort: {
      supported: true,
    },
    etag: {
      supported: true,
    },
    authenticationSchemes: [
      {
        type: 'oauthbearertoken',
        name: 'OAuth Bearer Token',
        description: 'Authentication scheme using the OAuth Bearer Token Standard',
        specUri: 'https://tools.ietf.org/html/rfc6750',
        primary: true,
      },
    ],
    meta: {
      location: `${baseUrl}/scim/v2/ServiceProviderConfig`,
      resourceType: 'ServiceProviderConfig',
    },
  };

  return c.json(config);
});

/** The extensions of the User resource (all optional). */
const USER_SCHEMA_EXTENSIONS = [
  { schema: SCIM_SCHEMAS.ENTERPRISE_USER, required: false },
  { schema: SCIM_ASSURANCE_SCHEMA, required: false },
];

/**
 * The assurance extension's schema (Authrim's own, see scim-assurance). Its attributes are
 * returned only when asked for, as what a client holds is its own claim.
 */
function scimAssuranceSchema(baseUrl: string) {
  const attribute = (name: string, description: string, required: boolean, type = 'string') => ({
    name,
    type,
    multiValued: false,
    description,
    required,
    caseExact: false,
    mutability: 'readWrite',
    returned: 'request',
    uniqueness: 'none',
    ...(name === 'ial' ? { canonicalValues: ['IAL1', 'IAL2', 'IAL3'] } : {}),
  });
  return {
    schemas: [SCIM_SCHEMAS.SCHEMA],
    id: SCIM_ASSURANCE_SCHEMA,
    name: 'AssuranceUser',
    description:
      'The identity assurance level (NIST SP 800-63A IAL) the provisioning client asserts for the user, and when the identity was proofed. Each client replaces its own claim; a replacement without it withdraws the claim.',
    attributes: [
      attribute(
        'ial',
        'IAL1, IAL2 or IAL3, not above the highest level the tenant accepts from SCIM (IAL1 until raised)',
        true
      ),
      attribute(
        'verifiedAt',
        'When the identity was proofed (a date-time with a time zone)',
        true,
        'dateTime'
      ),
      attribute(
        'expiresAt',
        'When the claim lapses, if it does (a date-time with a time zone)',
        false,
        'dateTime'
      ),
    ],
    meta: {
      location: `${baseUrl}/scim/v2/Schemas/${encodeURIComponent(SCIM_ASSURANCE_SCHEMA)}`,
      resourceType: 'Schema',
    },
  };
}

/**
 * GET /scim/v2/ResourceTypes - Resource Type definitions
 * RFC 7644 Section 4 - REQUIRED endpoint
 */
app.get('/ResourceTypes', (c) => {
  const baseUrl = getBaseUrl(c);

  const resourceTypes = {
    schemas: [SCIM_SCHEMAS.LIST_RESPONSE],
    totalResults: 2,
    Resources: [
      {
        schemas: [SCIM_SCHEMAS.RESOURCE_TYPE],
        id: 'User',
        name: 'User',
        endpoint: '/Users',
        description: 'User Account',
        schema: SCIM_SCHEMAS.USER,
        schemaExtensions: USER_SCHEMA_EXTENSIONS,
        meta: {
          location: `${baseUrl}/scim/v2/ResourceTypes/User`,
          resourceType: 'ResourceType',
        },
      },
      {
        schemas: [SCIM_SCHEMAS.RESOURCE_TYPE],
        id: 'Group',
        name: 'Group',
        endpoint: '/Groups',
        description: 'Group',
        schema: SCIM_SCHEMAS.GROUP,
        meta: {
          location: `${baseUrl}/scim/v2/ResourceTypes/Group`,
          resourceType: 'ResourceType',
        },
      },
    ],
  };

  return c.json(resourceTypes);
});

/**
 * GET /scim/v2/ResourceTypes/:name - Single Resource Type
 */
app.get('/ResourceTypes/:name', (c) => {
  const name = c.req.param('name');
  const baseUrl = getBaseUrl(c);

  if (name === 'User') {
    return c.json({
      schemas: [SCIM_SCHEMAS.RESOURCE_TYPE],
      id: 'User',
      name: 'User',
      endpoint: '/Users',
      description: 'User Account',
      schema: SCIM_SCHEMAS.USER,
      schemaExtensions: USER_SCHEMA_EXTENSIONS,
      meta: {
        location: `${baseUrl}/scim/v2/ResourceTypes/User`,
        resourceType: 'ResourceType',
      },
    });
  }

  if (name === 'Group') {
    return c.json({
      schemas: [SCIM_SCHEMAS.RESOURCE_TYPE],
      id: 'Group',
      name: 'Group',
      endpoint: '/Groups',
      description: 'Group',
      schema: SCIM_SCHEMAS.GROUP,
      meta: {
        location: `${baseUrl}/scim/v2/ResourceTypes/Group`,
        resourceType: 'ResourceType',
      },
    });
  }

  return scimError(c, 404, 'The requested resource was not found');
});

/**
 * GET /scim/v2/Schemas - Schema definitions
 * RFC 7644 Section 4 - REQUIRED endpoint
 */
app.get('/Schemas', (c) => {
  const baseUrl = getBaseUrl(c);

  // Supported SCIM Core, Enterprise User and assurance extension schema definitions.
  const schemas = {
    schemas: [SCIM_SCHEMAS.LIST_RESPONSE],
    totalResults: 4,
    Resources: [
      {
        schemas: [SCIM_SCHEMAS.SCHEMA],
        id: SCIM_SCHEMAS.USER,
        name: 'User',
        description: 'User Account',
        attributes: [
          {
            name: 'userName',
            type: 'string',
            multiValued: false,
            required: true,
            caseExact: false,
            mutability: 'readWrite',
            returned: 'default',
            uniqueness: 'server',
          },
          {
            name: 'externalId',
            type: 'string',
            multiValued: false,
            required: false,
            caseExact: true,
            mutability: 'readWrite',
            returned: 'default',
            uniqueness: 'none',
          },
          {
            name: 'name',
            type: 'complex',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
            subAttributes: [
              { name: 'formatted', type: 'string', multiValued: false, required: false },
              { name: 'familyName', type: 'string', multiValued: false, required: false },
              { name: 'givenName', type: 'string', multiValued: false, required: false },
              { name: 'middleName', type: 'string', multiValued: false, required: false },
              { name: 'honorificPrefix', type: 'string', multiValued: false, required: false },
              { name: 'honorificSuffix', type: 'string', multiValued: false, required: false },
            ],
          },
          {
            name: 'displayName',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'nickName',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'profileUrl',
            type: 'reference',
            referenceTypes: ['external'],
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'title',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'userType',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'preferredLanguage',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'locale',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'timezone',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'emails',
            type: 'complex',
            multiValued: true,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
            subAttributes: [
              { name: 'value', type: 'string', multiValued: false, required: false },
              { name: 'type', type: 'string', multiValued: false, required: false },
              { name: 'primary', type: 'boolean', multiValued: false, required: false },
            ],
          },
          {
            name: 'phoneNumbers',
            type: 'complex',
            multiValued: true,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
            subAttributes: [
              { name: 'value', type: 'string', multiValued: false, required: false },
              { name: 'type', type: 'string', multiValued: false, required: false },
              { name: 'primary', type: 'boolean', multiValued: false, required: false },
            ],
          },
          {
            name: 'addresses',
            type: 'complex',
            multiValued: true,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
            subAttributes: [
              { name: 'formatted', type: 'string', multiValued: false, required: false },
              { name: 'streetAddress', type: 'string', multiValued: false, required: false },
              { name: 'locality', type: 'string', multiValued: false, required: false },
              { name: 'region', type: 'string', multiValued: false, required: false },
              { name: 'postalCode', type: 'string', multiValued: false, required: false },
              { name: 'country', type: 'string', multiValued: false, required: false },
              { name: 'type', type: 'string', multiValued: false, required: false },
              { name: 'primary', type: 'boolean', multiValued: false, required: false },
            ],
          },
          {
            name: 'active',
            type: 'boolean',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
        ],
        meta: {
          location: `${baseUrl}/scim/v2/Schemas/${encodeURIComponent(SCIM_SCHEMAS.USER)}`,
          resourceType: 'Schema',
        },
      },
      {
        schemas: [SCIM_SCHEMAS.SCHEMA],
        id: SCIM_SCHEMAS.GROUP,
        name: 'Group',
        description: 'Group',
        attributes: [
          {
            name: 'displayName',
            type: 'string',
            multiValued: false,
            required: true,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'members',
            type: 'complex',
            multiValued: true,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
            subAttributes: [
              { name: 'value', type: 'string', multiValued: false, required: false },
              { name: '$ref', type: 'reference', multiValued: false, required: false },
              { name: 'type', type: 'string', multiValued: false, required: false },
            ],
          },
        ],
        meta: {
          location: `${baseUrl}/scim/v2/Schemas/${encodeURIComponent(SCIM_SCHEMAS.GROUP)}`,
          resourceType: 'Schema',
        },
      },
      {
        schemas: [SCIM_SCHEMAS.SCHEMA],
        id: SCIM_SCHEMAS.ENTERPRISE_USER,
        name: 'EnterpriseUser',
        description: 'Enterprise User Extension',
        attributes: [
          {
            name: 'employeeNumber',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'costCenter',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'organization',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'department',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'division',
            type: 'string',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
          },
          {
            name: 'manager',
            type: 'complex',
            multiValued: false,
            required: false,
            mutability: 'readWrite',
            returned: 'default',
            subAttributes: [
              { name: 'value', type: 'string', multiValued: false, required: false },
              { name: '$ref', type: 'reference', multiValued: false, required: false },
              { name: 'displayName', type: 'string', multiValued: false, required: false },
            ],
          },
        ],
        meta: {
          location: `${baseUrl}/scim/v2/Schemas/${encodeURIComponent(SCIM_SCHEMAS.ENTERPRISE_USER)}`,
          resourceType: 'Schema',
        },
      },
      scimAssuranceSchema(baseUrl),
    ],
  };

  return c.json(schemas);
});

/**
 * GET /scim/v2/Schemas/:id - Single Schema
 */
app.get('/Schemas/:id', (c) => {
  const schemaId = decodeURIComponent(c.req.param('id'));
  const baseUrl = getBaseUrl(c);

  // Return schema based on ID
  if (schemaId === SCIM_SCHEMAS.USER) {
    return c.json({
      schemas: [SCIM_SCHEMAS.SCHEMA],
      id: SCIM_SCHEMAS.USER,
      name: 'User',
      description: 'User Account',
      attributes: [
        {
          name: 'userName',
          type: 'string',
          multiValued: false,
          required: true,
          caseExact: false,
          mutability: 'readWrite',
          returned: 'default',
          uniqueness: 'server',
        },
        {
          name: 'externalId',
          type: 'string',
          multiValued: false,
          required: false,
          caseExact: true,
          mutability: 'readWrite',
          returned: 'default',
          uniqueness: 'none',
        },
        {
          name: 'name',
          type: 'complex',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
          subAttributes: [
            { name: 'formatted', type: 'string', multiValued: false, required: false },
            { name: 'familyName', type: 'string', multiValued: false, required: false },
            { name: 'givenName', type: 'string', multiValued: false, required: false },
            { name: 'middleName', type: 'string', multiValued: false, required: false },
            { name: 'honorificPrefix', type: 'string', multiValued: false, required: false },
            { name: 'honorificSuffix', type: 'string', multiValued: false, required: false },
          ],
        },
        {
          name: 'displayName',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'nickName',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'profileUrl',
          type: 'reference',
          referenceTypes: ['external'],
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'title',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'userType',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'preferredLanguage',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'locale',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'timezone',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'emails',
          type: 'complex',
          multiValued: true,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
          subAttributes: [
            { name: 'value', type: 'string', multiValued: false, required: false },
            { name: 'type', type: 'string', multiValued: false, required: false },
            { name: 'primary', type: 'boolean', multiValued: false, required: false },
          ],
        },
        {
          name: 'phoneNumbers',
          type: 'complex',
          multiValued: true,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
          subAttributes: [
            { name: 'value', type: 'string', multiValued: false, required: false },
            { name: 'type', type: 'string', multiValued: false, required: false },
            { name: 'primary', type: 'boolean', multiValued: false, required: false },
          ],
        },
        {
          name: 'addresses',
          type: 'complex',
          multiValued: true,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
          subAttributes: [
            { name: 'formatted', type: 'string', multiValued: false, required: false },
            { name: 'streetAddress', type: 'string', multiValued: false, required: false },
            { name: 'locality', type: 'string', multiValued: false, required: false },
            { name: 'region', type: 'string', multiValued: false, required: false },
            { name: 'postalCode', type: 'string', multiValued: false, required: false },
            { name: 'country', type: 'string', multiValued: false, required: false },
            { name: 'type', type: 'string', multiValued: false, required: false },
            { name: 'primary', type: 'boolean', multiValued: false, required: false },
          ],
        },
        {
          name: 'active',
          type: 'boolean',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
      ],
      meta: {
        location: `${baseUrl}/scim/v2/Schemas/${encodeURIComponent(SCIM_SCHEMAS.USER)}`,
        resourceType: 'Schema',
      },
    });
  }

  if (schemaId === SCIM_SCHEMAS.GROUP) {
    return c.json({
      schemas: [SCIM_SCHEMAS.SCHEMA],
      id: SCIM_SCHEMAS.GROUP,
      name: 'Group',
      description: 'Group',
      attributes: [
        {
          name: 'displayName',
          type: 'string',
          multiValued: false,
          required: true,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'members',
          type: 'complex',
          multiValued: true,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
          subAttributes: [
            { name: 'value', type: 'string', multiValued: false, required: false },
            { name: '$ref', type: 'reference', multiValued: false, required: false },
            { name: 'type', type: 'string', multiValued: false, required: false },
          ],
        },
      ],
      meta: {
        location: `${baseUrl}/scim/v2/Schemas/${encodeURIComponent(SCIM_SCHEMAS.GROUP)}`,
        resourceType: 'Schema',
      },
    });
  }

  if (schemaId === SCIM_SCHEMAS.ENTERPRISE_USER) {
    return c.json({
      schemas: [SCIM_SCHEMAS.SCHEMA],
      id: SCIM_SCHEMAS.ENTERPRISE_USER,
      name: 'EnterpriseUser',
      description: 'Enterprise User Extension',
      attributes: [
        {
          name: 'employeeNumber',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'costCenter',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'organization',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'department',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'division',
          type: 'string',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
        },
        {
          name: 'manager',
          type: 'complex',
          multiValued: false,
          required: false,
          mutability: 'readWrite',
          returned: 'default',
          subAttributes: [
            { name: 'value', type: 'string', multiValued: false, required: false },
            { name: '$ref', type: 'reference', multiValued: false, required: false },
            { name: 'displayName', type: 'string', multiValued: false, required: false },
          ],
        },
      ],
      meta: {
        location: `${baseUrl}/scim/v2/Schemas/${encodeURIComponent(SCIM_SCHEMAS.ENTERPRISE_USER)}`,
        resourceType: 'Schema',
      },
    });
  }

  if (schemaId === SCIM_ASSURANCE_SCHEMA) {
    return c.json(scimAssuranceSchema(baseUrl));
  }

  return scimError(c, 404, 'The requested resource was not found');
});

// ============================================================================
// SCIM User Endpoints
// ============================================================================

/**
 * GET /scim/v2/Users - List users with filtering and pagination
 * PII/Non-PII DB separation: Filter on Core DB, fetch PII separately for result set
 */
app.get('/Users', async (c) => {
  try {
    const tenantId = getTenantIdFromContext(c);
    const params = parseQueryParams(c);
    const baseUrl = getBaseUrl(c);
    if (invalidProjectionParameters(params)) {
      return scimError(
        c,
        400,
        'attributes and excludedAttributes are mutually exclusive',
        'invalidValue'
      );
    }
    const paginationError = invalidPaginationParameters(params);
    if (paginationError) {
      return scimError(c, 400, paginationError, 'invalidValue');
    }

    // Pagination defaults
    const startIndex = params.startIndex ?? 1; // SCIM uses 1-based indexing
    const count = Math.min(params.count ?? 100, 1000); // Max 1000 per page
    const offset = startIndex - 1;

    let userFilter: ScimFilterNode | undefined;
    if (params.filter) {
      try {
        userFilter = parseSupportedUserFilter(params.filter);
      } catch (error) {
        // Log full error for debugging but don't expose to client
        const log = getLogger(c).module('SCIM');
        log.error('Invalid filter syntax', { action: 'list_users' }, error as Error);
        // SECURITY: Do not expose filter parsing error details
        return scimError(c, 400, 'Invalid filter syntax', 'invalidFilter');
      }
    }

    const sortColumn = params.sortBy
      ? validateSortColumn(params.sortBy, ALLOWED_USER_SORT_COLUMNS)
      : null;
    if (params.sortBy && !sortColumn) {
      return scimError(
        c,
        400,
        `Invalid sortBy attribute: ${params.sortBy}. Allowed values: ${Object.keys(ALLOWED_USER_SORT_COLUMNS).join(', ')}`,
        'invalidValue'
      );
    }

    const exactUsers = userFilter
      ? await fetchCrossShardExactCanonicalUsers(c.env, tenantId, userFilter)
      : null;
    let users: InternalUser[];
    let totalResults: number;
    if (exactUsers) {
      totalResults = exactUsers.length;
      users = exactUsers.slice(offset, offset + count);
    } else if (!userFilter && !sortColumn) {
      const service = new CrossShardAccountListService(c.env, () => Math.floor(Date.now() / 1000));
      [totalResults, users] = await Promise.all([
        service.count({ tenantId, accountType: 'user', includeInactive: true }),
        fetchCrossShardCanonicalUserPage(c.env, tenantId, offset, count),
      ]);
    } else {
      users = await fetchCrossShardCanonicalUsers(c.env, tenantId);
      if (userFilter) users = users.filter((user) => userMatchesScimFilter(user, userFilter));
      totalResults = users.length;
    }

    if (sortColumn && exactUsers === null) {
      const sortDirection = params.sortOrder === 'descending' ? -1 : 1;
      users.sort((a, b) => {
        const aValue = getScimUserFilterValue(a, sortColumn);
        const bValue = getScimUserFilterValue(b, sortColumn);
        return String(aValue ?? '').localeCompare(String(bValue ?? '')) * sortDirection;
      });
    }

    const pageUsers =
      exactUsers || (!userFilter && !sortColumn) ? users : users.slice(offset, offset + count);

    // Convert to SCIM format
    const scimUsers = pageUsers.map((user) =>
      projectScimResource(userToScim(user, { baseUrl, includeGroups: false }), params)
    );

    const response: ScimListResponse<ScimUser> = {
      schemas: [SCIM_SCHEMAS.LIST_RESPONSE],
      totalResults,
      startIndex,
      itemsPerPage: scimUsers.length,
      Resources: scimUsers,
    };

    return c.json(response);
  } catch (error) {
    const log = getLogger(c).module('SCIM');
    log.error('SCIM list users error', { action: 'list_users' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * GET /scim/v2/Users/{id} - Get user by ID
 * PII/Non-PII DB separation: Fetch from both DBs and merge
 */
app.get('/Users/:id', async (c) => {
  try {
    const userId = c.req.param('id');
    const baseUrl = getBaseUrl(c);
    const params = parseQueryParams(c);
    if (invalidProjectionParameters(params)) {
      return scimError(
        c,
        400,
        'attributes and excludedAttributes are mutually exclusive',
        'invalidValue'
      );
    }
    const tenantId = getTenantIdFromContext(c);
    const adapters = await resolveScimAccountAdaptersFromContext(c, userId, 'account_lifecycle');
    if (!adapters) {
      return scimError(c, 404, 'The requested resource was not found');
    }
    const { coreAdapter, piiAdapter } = adapters;
    const canonicalProjectionRepository = createCanonicalProjectionRepository(
      coreAdapter,
      piiAdapter,
      tenantId
    );
    const user = await fetchUserWithPII(userId, {
      canonicalProjectionRepository,
      includeInactive: true,
    });

    if (!user) {
      return scimError(c, 404, 'The requested resource was not found');
    }

    // Check ETag if If-None-Match header is present
    const ifNoneMatch = c.req.header('If-None-Match');
    if (ifNoneMatch) {
      const currentEtag = generateEtag(user);
      if (ifNoneMatch === currentEtag) {
        return c.body(null, 304); // Not Modified
      }
    }

    const groups = await fetchScimUserGroups(
      createTenantMetadataAdapterFromContext(c),
      coreAdapter,
      tenantId,
      userId,
      baseUrl
    );
    const scimUser = userToScim(user, { baseUrl, includeGroups: true, groups });

    // The assurance extension is returned only when asked for (`returned: request`): what the
    // token that is asking holds, so a client can read it back before it replaces the user.
    if (asksForScimAssurance(params.attributes)) {
      const held = await readScimAssurance(coreAdapter, tenantId, userId, scimTokenRef(c));
      if (held) {
        scimUser.schemas = [...scimUser.schemas, SCIM_ASSURANCE_SCHEMA];
        (scimUser as unknown as Record<string, unknown>)[SCIM_ASSURANCE_SCHEMA] =
          scimAssuranceResource(held);
      }
    }

    // Set ETag header
    c.header('ETag', scimUser.meta.version || '');

    return c.json(projectScimResource(scimUser, params));
  } catch (error) {
    const log = getLogger(c).module('SCIM');
    log.error('SCIM get user error', { action: 'get_user' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * GET /scim/v2/Operations/{id} - Read one account creation operation.
 */
app.get('/Operations/:id', async (c) => {
  try {
    const tenantId = getTenantIdFromContext(c);
    const actorId = await scimActorId(c);
    const operation = await new AccountCreationOperationRepository(
      createAuthContextFromHono(c, tenantId).coreAdapter
    ).findForActor({ tenantId, actorId, operationId: c.req.param('id') });
    if (!operation) {
      return scimError(c, 404, 'The requested resource was not found');
    }
    const baseUrl = getBaseUrl(c);
    return c.json({
      ...scimAccountCreationPending(baseUrl, operation.operationId),
      status: operation.status,
      ...(operation.status === 'succeeded'
        ? {
            userId: operation.userId,
            resourceLocation: `${baseUrl}/scim/v2/Users/${encodeURIComponent(operation.userId)}`,
          }
        : {}),
    });
  } catch (error) {
    const log = getLogger(c).module('SCIM');
    log.error('SCIM account creation operation error', { action: 'get_operation' }, error as Error);
    if (
      error instanceof Error &&
      /^(account_creation_(tenant|actor|operation)_id_invalid)$/u.test(error.message)
    ) {
      return scimError(c, 404, 'The requested resource was not found');
    }
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * POST /scim/v2/Users - Create new user
 * PII/Non-PII DB separation: Insert into both Core and PII DBs
 */
app.post('/Users', async (c) => {
  try {
    const parsed = await readScimJson<unknown>(c);
    if (!parsed.ok) return parsed.response;
    if (!isRecord(parsed.value)) {
      return scimError(c, 400, 'SCIM User must be an object', 'invalidSyntax');
    }
    const scimUser = parsed.value as Partial<ScimUser>;
    const baseUrl = getBaseUrl(c);
    const tenantId = getTenantIdFromContext(c);

    // Validate required fields
    const validation = validateScimUser(scimUser);
    const validationErrors = [
      ...validateScimResourceSchemas(scimUser, SCIM_SCHEMAS.USER),
      ...validation.errors,
    ];
    if (validationErrors.length > 0) {
      return scimError(c, 400, validationErrors.join(', '), 'invalidValue');
    }
    if (hasScimPasswordCredential(scimUser)) {
      return scimPasswordUnsupportedError(c);
    }
    // Convert SCIM user to internal format
    const internalUser = await applyScimInboundIdentityMapping({
      env: c.env,
      tenantId,
      user: scimUser,
    });
    const customFieldValidation = await validateScimCustomClaimWrite(c, tenantId, internalUser);
    if (!customFieldValidation.ok) {
      return scimError(
        c,
        400,
        customFieldValidation.error,
        'invalidValue',
        toCustomClaimErrorExtensions(customFieldValidation)
      );
    }

    // Set defaults
    if (!internalUser.email_verified) internalUser.email_verified = 0;
    if (internalUser.active === undefined) internalUser.active = 1;

    // A level above the tenant's ceiling for SCIM is refused before anything is created.
    await assertScimClaimWithinCeiling(c.env, tenantId, claimOf(scimUser), async () => null);

    const result = await executeScimAccountCreation(
      c,
      tenantId,
      scimUser,
      internalUser,
      customFieldValidation,
      { kind: 'single' },
      claimOf(scimUser)
    );
    if (result.delivery.status === 202) {
      c.header(
        'Location',
        `${baseUrl}/scim/v2/Operations/${encodeURIComponent(result.operation.operationId)}`
      );
      logScimAudit(c, 'scim.user.create', 'scim_user', result.operation.userId, {
        externalId: scimUser.externalId,
        operationId: result.operation.operationId,
        status: 'directory_pending',
      });
      return c.json(scimAccountCreationPending(baseUrl, result.operation.operationId), 202);
    }

    const targets = await resolveInitialAccountDirectoryWriteTargets(c.env, result.publication);
    const canonicalProjectionRepository = new CanonicalRuntimeUserProjectionRepository(
      ensureDatabaseAdapter(targets.tenantCoreUsers, 'scim-user-create-result-core'),
      tenantId,
      new CanonicalSensitiveValueResolver(
        ensureDatabaseAdapter(targets.tenantPii, 'scim-user-create-result-pii')
      )
    );

    const createdUser = await fetchUserWithPII(result.operation.userId, {
      canonicalProjectionRepository,
      includeInactive: true,
    });

    if (!createdUser) {
      return scimError(c, 500, 'Failed to create user');
    }

    const responseUser = userToScim(createdUser, { baseUrl, includeGroups: false });

    // Set Location header
    c.header('Location', responseUser.meta.location);

    // Audit log (non-blocking)
    logScimAudit(c, 'scim.user.create', 'scim_user', result.operation.userId, {
      externalId: scimUser.externalId,
      operationId: result.operation.operationId,
    });

    return c.json(responseUser, 201);
  } catch (error) {
    const ceilingResponse = scimCeilingError(c, error);
    if (ceilingResponse) return ceilingResponse;
    const mappingResponse = scimMappingError(c, error);
    if (mappingResponse) return mappingResponse;
    const lookupInputResponse = scimLookupInputError(c, error);
    if (lookupInputResponse) return lookupInputResponse;
    if (error instanceof Error) {
      if (error.message === 'scim_account_idempotency_key_invalid') {
        return scimError(
          c,
          400,
          'Idempotency-Key must contain 8 to 128 safe characters',
          'invalidValue'
        );
      }
      if (
        error.message === 'account_creation_operation_idempotency_conflict' ||
        error.message === 'directory_identifier_reservation_conflict'
      ) {
        return scimError(c, 409, 'User identifier already exists', 'uniqueness');
      }
      if (error.message === 'control_account_allocation_capacity_unavailable') {
        return scimError(c, 503, 'Account storage capacity is temporarily unavailable');
      }
      if (error.message === ACCOUNT_CREATION_PREVIOUS_ACCOUNT_DELETING) {
        c.header('Retry-After', '5');
        return scimError(c, 503, SCIM_PREVIOUS_ACCOUNT_DELETING_DETAIL);
      }
      if (error.message === ACCOUNT_CREATION_GENERATIONS_EXHAUSTED) {
        return scimError(c, 409, SCIM_GENERATIONS_EXHAUSTED_DETAIL, 'uniqueness');
      }
    }
    if (error instanceof DefaultIALUnavailableError) {
      c.header('Retry-After', '5');
      return scimError(c, 503, DEFAULT_IAL_UNAVAILABLE_DETAIL);
    }
    if (isAccountDirectoryWriteBindingUnavailable(error)) {
      c.header('Retry-After', '1');
      return scimError(c, 503, 'Runtime database binding is propagating; retry shortly');
    }
    if (isLookupRegistryGenerationPropagating(error)) {
      c.header('Retry-After', '1');
      return scimError(c, 503, 'Runtime lookup registry generation is propagating; retry shortly');
    }
    const log = getLogger(c).module('SCIM');
    log.error('SCIM create user error', { action: 'create_user' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * PUT /scim/v2/Users/{id} - Replace user (full update)
 * PII/Non-PII DB separation: Update both Core and PII DBs
 */
app.put('/Users/:id', async (c) => {
  try {
    const userId = c.req.param('id');
    const parsed = await readScimJson<unknown>(c);
    if (!parsed.ok) return parsed.response;
    if (!isRecord(parsed.value)) {
      return scimError(c, 400, 'SCIM User must be an object', 'invalidSyntax');
    }
    const scimUser = parsed.value as Partial<ScimUser>;
    const baseUrl = getBaseUrl(c);
    const tenantId = getTenantIdFromContext(c);
    const adapters = await resolveScimAccountAdaptersFromContext(c, userId, 'account_lifecycle');
    if (!adapters) {
      return scimError(c, 404, 'The requested resource was not found');
    }
    const { coreAdapter, piiAdapter } = adapters;
    const canonicalProjectionRepository = createCanonicalProjectionRepository(
      coreAdapter,
      piiAdapter,
      tenantId
    );

    // Validate required fields
    const validation = validateScimUser(scimUser);
    const validationErrors = [
      ...validateScimResourceSchemas(scimUser, SCIM_SCHEMAS.USER),
      ...validation.errors,
    ];
    if (validationErrors.length > 0) {
      return scimError(c, 400, validationErrors.join(', '), 'invalidValue');
    }
    if (hasScimPasswordCredential(scimUser)) {
      return scimPasswordUnsupportedError(c);
    }

    // Check if user exists - fetch from both DBs
    const existingUser = await fetchUserWithPII(userId, {
      canonicalProjectionRepository,
      includeInactive: true,
    });

    if (!existingUser) {
      return scimError(c, 404, 'The requested resource was not found');
    }
    // Check ETag if If-Match header is present
    const ifMatch = c.req.header('If-Match');
    if (ifMatch) {
      const currentEtag = generateEtag(existingUser);
      const requestEtag = parseEtag(ifMatch);
      if (requestEtag !== currentEtag.replace(/^W\/"|"$/g, '')) {
        return scimError(c, 412, 'Precondition failed - resource was modified', 'invalidVers');
      }
    }

    // Convert SCIM user to internal format
    const internalUser = await applyScimInboundIdentityMapping({
      env: c.env,
      tenantId,
      user: scimUser,
    });
    const customFieldValidation = await validateScimCustomClaimWrite(c, tenantId, internalUser, {
      userId,
      mergeExistingValues: false,
      deleteMissingFields: true,
      accountAdapters: adapters,
    });
    if (!customFieldValidation.ok) {
      return scimError(
        c,
        400,
        customFieldValidation.error,
        'invalidValue',
        toCustomClaimErrorExtensions(customFieldValidation)
      );
    }
    // A level above the tenant's ceiling for SCIM is refused before anything is written.
    await assertScimClaimWithinCeiling(c.env, tenantId, claimOf(scimUser), () =>
      readScimAssurance(coreAdapter, tenantId, userId, scimTokenRef(c))
    );
    internalUser.updated_at = new Date().toISOString();

    await withGroupInputWrite(coreAdapter, tenantId, userId, 'scim:user-update', async () => {
      await syncUpdatedScimIdentifiers(c, tenantId, userId, adapters, existingUser, internalUser);
      await persistScimCustomClaimWrite(c, tenantId, userId, customFieldValidation, adapters);
      await maybeSyncCanonicalRuntimeUser(
        c,
        coreAdapter,
        piiAdapter,
        tenantId,
        userId,
        internalUser
      );
    });
    // Only once the user is written: a replacement that fails (a userName already taken, say)
    // changes no evidence. A replacement states the whole resource, so leaving the extension out
    // withdraws the token's claim. If this step fails the client sends the replacement again
    // (the user write and the evidence are both safe to repeat); it is never taken for "no claim".
    await applyScimAssurance(coreAdapter, tenantId, userId, scimTokenRef(c), claimOf(scimUser));

    // Invalidate user cache (cache invalidation hook)
    await invalidateUserCache(c.env, tenantId, userId);

    // Fetch updated user from the configured runtime source.
    const updatedUser = await fetchUserWithPII(userId, {
      canonicalProjectionRepository,
      includeInactive: true,
    });

    if (!updatedUser) {
      return scimError(c, 500, 'Failed to fetch updated user');
    }

    const responseUser = userToScim(updatedUser, { baseUrl, includeGroups: false });

    // Set ETag header
    c.header('ETag', responseUser.meta.version || '');

    // Audit log (non-blocking)
    logScimAudit(c, 'scim.user.replace', 'scim_user', userId, {
      externalId: scimUser.externalId,
    });

    return c.json(responseUser);
  } catch (error) {
    const ceilingResponse = scimCeilingError(c, error);
    if (ceilingResponse) return ceilingResponse;
    const mappingResponse = scimMappingError(c, error);
    if (mappingResponse) return mappingResponse;
    const lookupInputResponse = scimLookupInputError(c, error);
    if (lookupInputResponse) return lookupInputResponse;
    const identifierResponse = scimIdentifierReplacementError(c, error);
    if (identifierResponse) return identifierResponse;
    const log = getLogger(c).module('SCIM');
    log.error('SCIM replace user error', { action: 'replace_user' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * PATCH /scim/v2/Users/{id} - Update user (partial update)
 * PII/Non-PII DB separation: Update both Core and PII DBs
 */
app.patch('/Users/:id', async (c) => {
  try {
    const userId = c.req.param('id');
    const parsed = await readScimJson<unknown>(c);
    if (!parsed.ok) return parsed.response;
    const patchValidation = validateScimPatchOp(parsed.value);
    if (!patchValidation.valid) {
      return scimError(c, 400, patchValidation.errors.join(', '), 'invalidSyntax');
    }
    const patchOp = parsed.value as ScimPatchOp;
    const baseUrl = getBaseUrl(c);
    const tenantId = getTenantIdFromContext(c);
    const adapters = await resolveScimAccountAdaptersFromContext(c, userId, 'account_lifecycle');
    if (!adapters) {
      return scimError(c, 404, 'The requested resource was not found');
    }
    const { coreAdapter, piiAdapter } = adapters;
    const canonicalProjectionRepository = createCanonicalProjectionRepository(
      coreAdapter,
      piiAdapter,
      tenantId
    );

    // Keep inactive users addressable so SCIM can reactivate or further update them.
    const existingUser = await fetchUserWithPII(userId, {
      canonicalProjectionRepository,
      includeInactive: true,
    });

    if (!existingUser) {
      return scimError(c, 404, 'The requested resource was not found');
    }

    // Check ETag if If-Match header is present
    const ifMatch = c.req.header('If-Match');
    if (ifMatch) {
      const currentEtag = generateEtag(existingUser);
      const requestEtag = parseEtag(ifMatch);
      if (requestEtag !== currentEtag.replace(/^W\/"|"$/g, '')) {
        return scimError(c, 412, 'Precondition failed - resource was modified', 'invalidVers');
      }
    }

    // Convert to SCIM format
    let scimUser = userToScim(existingUser, { baseUrl, includeGroups: false });
    // The claim the token holds is part of the resource the patch applies to, so a patch of one
    // attribute of it keeps the rest, and one that leaves it alone keeps it whole.
    const tokenRef = scimTokenRef(c);
    const heldClaim = await readScimAssurance(coreAdapter, tenantId, userId, tokenRef);
    if (heldClaim) {
      (scimUser as unknown as Record<string, unknown>)[SCIM_ASSURANCE_SCHEMA] =
        scimAssuranceResource(heldClaim);
    }

    // Apply patch operations (generic function preserves ScimUser type)
    scimUser = applyPatchOperations(scimUser, patchOp.Operations);

    // Validate after patching
    const validation = validateScimUser(scimUser);
    if (!validation.valid) {
      return scimError(c, 400, validation.errors.join(', '), 'invalidValue');
    }
    if (hasScimPasswordCredential(scimUser)) {
      return scimPasswordUnsupportedError(c);
    }
    // Convert back to internal format
    const internalUser = await applyScimInboundIdentityMapping({
      env: c.env,
      tenantId,
      user: scimUser,
    });
    const customFieldValidation = await validateScimCustomClaimWrite(c, tenantId, internalUser, {
      userId,
      mergeExistingValues: true,
      accountAdapters: adapters,
    });
    if (!customFieldValidation.ok) {
      return scimError(
        c,
        400,
        customFieldValidation.error,
        'invalidValue',
        toCustomClaimErrorExtensions(customFieldValidation)
      );
    }
    // A level above the tenant's ceiling for SCIM is refused before anything is written. Only a
    // claim the patch changed is an assertion: a patch that leaves it as it was does not read
    // the setting (and is not held up by it).
    if (!sameClaim(heldClaim, claimOf(scimUser))) {
      await assertScimClaimWithinCeiling(c.env, tenantId, claimOf(scimUser), async () => heldClaim);
    }
    internalUser.updated_at = new Date().toISOString();

    await withGroupInputWrite(coreAdapter, tenantId, userId, 'scim:user-update', async () => {
      await syncUpdatedScimIdentifiers(c, tenantId, userId, adapters, existingUser, internalUser);
      await persistScimCustomClaimWrite(c, tenantId, userId, customFieldValidation, adapters);
      await maybeSyncCanonicalRuntimeUser(
        c,
        coreAdapter,
        piiAdapter,
        tenantId,
        userId,
        internalUser
      );
    });
    // Only once the user is written (see the replacement above), and only when the patch changed
    // the claim: one that leaves it alone does not read-modify-write evidence, so it cannot undo a
    // change (another request's, or an administrator's revocation) made since it read the claim.
    if (!sameClaim(heldClaim, claimOf(scimUser))) {
      await applyScimAssurance(coreAdapter, tenantId, userId, tokenRef, claimOf(scimUser));
    }

    // Invalidate user cache (cache invalidation hook)
    await invalidateUserCache(c.env, tenantId, userId);

    // Fetch updated user from the configured runtime source.
    const updatedUser = await fetchUserWithPII(userId, {
      canonicalProjectionRepository,
      includeInactive: true,
    });

    if (!updatedUser) {
      return scimError(c, 500, 'Failed to fetch updated user');
    }

    const responseUser = userToScim(updatedUser, { baseUrl, includeGroups: false });

    // Set ETag header
    c.header('ETag', responseUser.meta.version || '');

    // Audit log (non-blocking)
    logScimAudit(c, 'scim.user.patch', 'scim_user', userId, {
      operations: patchOp.Operations?.length || 0,
    });

    return c.json(responseUser);
  } catch (error) {
    const ceilingResponse = scimCeilingError(c, error);
    if (ceilingResponse) return ceilingResponse;
    const mappingResponse = scimMappingError(c, error);
    if (mappingResponse) return mappingResponse;
    const lookupInputResponse = scimLookupInputError(c, error);
    if (lookupInputResponse) return lookupInputResponse;
    const identifierResponse = scimIdentifierReplacementError(c, error);
    if (identifierResponse) return identifierResponse;
    const log = getLogger(c).module('SCIM');
    log.error('SCIM patch user error', { action: 'patch_user' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * DELETE /scim/v2/Users/{id} - Delete user
 * PII/Non-PII DB separation: Soft delete in Core, hard delete in PII
 */
app.delete('/Users/:id', async (c) => {
  try {
    const userId = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);
    const adapters = await resolveScimAccountAdaptersFromContext(c, userId, 'account_delete_retry');
    if (!adapters) {
      return scimError(c, 404, 'The requested resource was not found');
    }
    const { coreAdapter, piiAdapter } = adapters;
    const canonicalProjectionRepository = createCanonicalProjectionRepository(
      coreAdapter,
      piiAdapter,
      tenantId
    );

    // Deactivated users remain addressable so a subsequent DELETE can complete deprovisioning.
    const existingUser = await fetchUserWithPII(userId, {
      canonicalProjectionRepository,
      includeInactive: true,
    });

    if (!existingUser) {
      // A deletion that stopped after the user could no longer be read is finished now.
      if (await hasUnfinishedAccountDeletion(coreAdapter, { tenantId, userId })) {
        // The same gate as a first attempt: a hold stops it (the fence refuses one too).
        if (await findActiveAccountLegalHold(coreAdapter, tenantId, userId)) {
          return scimError(c, 409, 'User is under legal hold and cannot be deleted');
        }
        await deleteScimAccount(c, {
          coreAdapter,
          piiAdapter,
          tenantId,
          userId,
          existingUser: { email: null, tenant_id: tenantId },
        });
        // The deletion is complete now: recorded as one (the first attempt never got this far).
        logScimAudit(c, 'scim.user.delete', 'scim_user', userId, { resumed: true }, 'warning');
        return c.body(null, 204);
      }
      return scimError(c, 404, 'The requested resource was not found');
    }

    const legalHold = await findActiveAccountLegalHold(coreAdapter, tenantId, userId);
    if (legalHold) {
      return scimError(c, 409, 'User is under legal hold and cannot be deleted');
    }

    // Check ETag if If-Match header is present
    const ifMatch = c.req.header('If-Match');
    if (ifMatch) {
      const currentEtag = generateEtag(existingUser);
      const requestEtag = parseEtag(ifMatch);
      if (requestEtag !== currentEtag.replace(/^W\/"|"$/g, '')) {
        return scimError(c, 412, 'Precondition failed - resource was modified', 'invalidVers');
      }
    }

    await deleteScimAccount(c, { coreAdapter, piiAdapter, tenantId, userId, existingUser });

    // Audit log (non-blocking) - severity: warning for deletion
    logScimAudit(
      c,
      'scim.user.delete',
      'scim_user',
      userId,
      {
        externalId: existingUser.external_id,
      },
      'warning'
    );

    return c.body(null, 204); // No Content
  } catch (error) {
    // A hold placed after the check above: the deletion stopped before anything was erased.
    if (error instanceof AccountDeletionHeldError) {
      return scimError(c, 409, 'User is under legal hold and cannot be deleted');
    }
    const log = getLogger(c).module('SCIM');
    log.error('SCIM delete user error', { action: 'delete_user' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

// ============================================================================
// SCIM Group Endpoints
// ============================================================================

/**
 * GET /scim/v2/Groups - List groups with filtering and pagination
 */
app.get('/Groups', async (c) => {
  try {
    const params = parseQueryParams(c);
    if (invalidProjectionParameters(params)) {
      return scimError(
        c,
        400,
        'attributes and excludedAttributes are mutually exclusive',
        'invalidValue'
      );
    }
    const paginationError = invalidPaginationParameters(params);
    if (paginationError) {
      return scimError(c, 400, paginationError, 'invalidValue');
    }
    const baseUrl = getBaseUrl(c);
    const tenantId = getTenantIdFromContext(c);
    const coreAdapter = createTenantMetadataAdapterFromContext(c);

    const startIndex = params.startIndex ?? 1;
    const count = Math.min(params.count ?? 100, 1000);
    const offset = startIndex - 1;

    let where: string | undefined;
    const sqlParams: (string | number | boolean | null)[] = [tenantId];

    // Apply filter if present
    if (params.filter) {
      try {
        const filterAst = parseScimFilter(params.filter);
        const attributeMap: Record<string, string> = {
          displayName: 'display_name',
          externalId: 'external_id',
        };
        const { sql: whereSql, params: whereParams } = filterToSql(filterAst, attributeMap);
        // filterToSql numbers its placeholders from ?1, which would name the tenant id bound
        // first here. Its parameters come in the order the placeholders appear, so plain `?`
        // binds each to its own.
        where = whereSql.replace(/\?\d+/g, '?');
        // Filter out undefined values from whereParams
        sqlParams.push(
          ...whereParams.filter((p): p is string | number | boolean | null => p !== undefined)
        );
      } catch (error) {
        // Log full error for debugging but don't expose to client
        const log = getLogger(c).module('SCIM');
        log.error('Invalid filter syntax', { action: 'list_groups' }, error as Error);
        // SECURITY: Do not expose filter parsing error details
        return scimError(c, 400, 'Invalid filter syntax', 'invalidFilter');
      }
    }
    const query = scimGroupListSql(where);
    let sql = query.list;

    // Get total count
    const totalResult = await coreAdapter.queryOne<{ total: number }>(query.count, sqlParams);
    const totalResults = Number(totalResult?.total || 0);

    // Apply sorting with whitelist validation (prevents SQL injection)
    if (params.sortBy) {
      const sortColumn = validateSortColumn(params.sortBy, ALLOWED_GROUP_SORT_COLUMNS);
      if (!sortColumn) {
        return scimError(
          c,
          400,
          `Invalid sortBy attribute: ${params.sortBy}. Allowed values: ${Object.keys(ALLOWED_GROUP_SORT_COLUMNS).join(', ')}`,
          'invalidValue'
        );
      }
      const sortDirection = params.sortOrder === 'descending' ? 'DESC' : 'ASC';
      sql += ` ORDER BY ${sortColumn} ${sortDirection}`;
    } else {
      sql += ' ORDER BY created_at DESC';
    }

    // Apply pagination
    sql += ` LIMIT ? OFFSET ?`;
    sqlParams.push(count, offset);

    // Execute query
    const groups = count === 0 ? [] : await listScimGroupRows(coreAdapter, sql, sqlParams);

    // The members of the whole page (one query per account database for each 90 groups), and
    // none when the response leaves `members` out.
    const withMembers = groups.length > 0 && scimGroupListNeedsMembers(params);
    const membersByGroup = withMembers
      ? await listScimMembersOfGroups(
          await scimGroupStores(c, tenantId),
          tenantId,
          groups.map((group) => group.id)
        )
      : new Map<string, ScimGroupMember[]>();
    const uniqueMembers = new Map<string, ScimGroupMember>();
    for (const members of membersByGroup.values())
      for (const member of members) uniqueMembers.set(member.subjectId, member);
    const displays = new Map(
      (await scimMemberDisplays(c.env, [...uniqueMembers.values()], tenantId)).map((member) => [
        member.user_id,
        member,
      ])
    );

    // Convert to SCIM format
    const scimGroups: ScimGroup[] = groups.map((group) => {
      const members = (membersByGroup.get(group.id) ?? []).map(
        (member) => displays.get(member.subjectId) ?? { user_id: member.subjectId, email: '' }
      );
      return projectScimResource(
        groupToScim(group, { baseUrl, includeMembers: withMembers }, members),
        params
      );
    });

    const response: ScimListResponse<ScimGroup> = {
      schemas: [SCIM_SCHEMAS.LIST_RESPONSE],
      totalResults,
      startIndex,
      itemsPerPage: scimGroups.length,
      Resources: scimGroups,
    };

    return c.json(response);
  } catch (error) {
    const log = getLogger(c).module('SCIM');
    log.error('SCIM list groups error', { action: 'list_groups' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * GET /scim/v2/Groups/{id} - Get group by ID
 */
app.get('/Groups/:id', async (c) => {
  try {
    const groupId = c.req.param('id');
    const baseUrl = getBaseUrl(c);
    const params = parseQueryParams(c);
    if (invalidProjectionParameters(params)) {
      return scimError(
        c,
        400,
        'attributes and excludedAttributes are mutually exclusive',
        'invalidValue'
      );
    }
    const tenantId = getTenantIdFromContext(c);
    const coreAdapter = createTenantMetadataAdapterFromContext(c);

    const group = await findScimGroup(coreAdapter, tenantId, groupId);

    if (!group) {
      return scimError(c, 404, 'The requested resource was not found');
    }

    // Check ETag
    const ifNoneMatch = c.req.header('If-None-Match');
    if (ifNoneMatch) {
      const currentEtag = generateEtag(group);
      if (ifNoneMatch === currentEtag) {
        return c.body(null, 304);
      }
    }

    // Fetch members (PII/Non-PII DB separation)
    const stores = await scimGroupStores(c, tenantId);
    const members = await fetchGroupMembersWithPII(c, stores, groupId, tenantId);

    const scimGroup = groupToScim(group, { baseUrl, includeMembers: true }, members);

    // Set ETag header
    c.header('ETag', scimGroup.meta.version || '');

    return c.json(projectScimResource(scimGroup, params));
  } catch (error) {
    const log = getLogger(c).module('SCIM');
    log.error('SCIM get group error', { action: 'get_group' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * POST /scim/v2/Groups - Create new group
 */
app.post('/Groups', async (c) => {
  try {
    const parsed = await readScimJson<unknown>(c);
    if (!parsed.ok) return parsed.response;
    if (!isRecord(parsed.value)) {
      return scimError(c, 400, 'SCIM Group must be an object', 'invalidSyntax');
    }
    const scimGroup = parsed.value as Partial<ScimGroup>;
    const baseUrl = getBaseUrl(c);
    const tenantId = getTenantIdFromContext(c);
    const coreAdapter = createTenantMetadataAdapterFromContext(c);

    // Validate required fields
    const validation = validateScimGroup(scimGroup);
    const validationErrors = [
      ...validateScimResourceSchemas(scimGroup, SCIM_SCHEMAS.GROUP),
      ...validation.errors,
    ];
    if (validationErrors.length > 0) {
      return scimError(c, 400, validationErrors.join(', '), 'invalidValue');
    }

    // Check for duplicate displayName
    if (await scimGroupNameTaken(coreAdapter, tenantId, scimGroup.displayName!)) {
      return scimError(c, 409, 'Group with this name already exists', 'uniqueness');
    }

    // Convert SCIM group to internal format
    const internalGroup = scimToGroup(scimGroup);

    const requested = await resolveScimGroupMembers(
      c.env,
      tenantId,
      resolveScimGroupMemberIds(scimGroup.members)
    );
    if (requested.missing.length > 0) {
      return scimError(c, 400, 'Group member does not exist in this tenant', 'invalidValue');
    }

    const stores = await scimGroupStores(c, tenantId);
    const groupId = await createScimGroup(stores, tenantId, {
      displayName: internalGroup.name!,
      externalId: internalGroup.external_id ?? null,
    });
    await setOwnedScimMembers(stores, tenantId, groupId, [], requested.members);

    // Fetch created group
    const createdGroup = await findScimGroup(coreAdapter, tenantId, groupId);

    if (!createdGroup) {
      return scimError(c, 500, 'Failed to create group');
    }

    // Fetch members (PII/Non-PII DB separation)
    const members = await fetchGroupMembersWithPII(c, stores, groupId, tenantId);

    const responseGroup = groupToScim(createdGroup, { baseUrl, includeMembers: true }, members);

    // Set Location header
    c.header('Location', responseGroup.meta.location);

    // Audit log (non-blocking)
    logScimAudit(c, 'scim.group.create', 'scim_group', groupId, {
      displayName: scimGroup.displayName,
      externalId: scimGroup.externalId,
      memberCount: scimGroup.members?.length || 0,
    });

    return c.json(responseGroup, 201);
  } catch (error) {
    // The shared membership writer refused a member add (a race past the pre-check).
    if (isRoleTierBelowWildcardError(error)) return scimError(c, 409, SCIM_MEMBER_TIER_REFUSAL);
    // K3: a member deleted after the member check (a race past it) is refused as the check
    // refuses a member that does not exist.
    if (isSubjectRemovedError(error)) {
      return scimError(c, 400, 'Group member does not exist in this tenant', 'invalidValue');
    }
    const log = getLogger(c).module('SCIM');
    log.error('SCIM create group error', { action: 'create_group' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * PUT /scim/v2/Groups/{id} - Replace group
 */
app.put('/Groups/:id', async (c) => {
  try {
    const groupId = c.req.param('id');
    const parsed = await readScimJson<unknown>(c);
    if (!parsed.ok) return parsed.response;
    if (!isRecord(parsed.value)) {
      return scimError(c, 400, 'SCIM Group must be an object', 'invalidSyntax');
    }
    const scimGroup = parsed.value as Partial<ScimGroup>;
    const baseUrl = getBaseUrl(c);
    const tenantId = getTenantIdFromContext(c);
    const coreAdapter = createTenantMetadataAdapterFromContext(c);

    // Validate required fields
    const validation = validateScimGroup(scimGroup);
    const validationErrors = [
      ...validateScimResourceSchemas(scimGroup, SCIM_SCHEMAS.GROUP),
      ...validation.errors,
    ];
    if (validationErrors.length > 0) {
      return scimError(c, 400, validationErrors.join(', '), 'invalidValue');
    }

    // Check if group exists
    const existingGroup = await findScimGroup(coreAdapter, tenantId, groupId);

    if (!existingGroup) {
      return scimError(c, 404, 'The requested resource was not found');
    }

    // Check ETag
    const ifMatch = c.req.header('If-Match');
    if (ifMatch) {
      const currentEtag = generateEtag(existingGroup);
      const requestEtag = parseEtag(ifMatch);
      if (requestEtag !== currentEtag.replace(/^W\/"|"$/g, '')) {
        return scimError(c, 412, 'Precondition failed - resource was modified', 'invalidVers');
      }
    }

    // Convert SCIM group to internal format
    const internalGroup = scimToGroup(scimGroup);
    if (
      internalGroup.name !== existingGroup.name &&
      (await scimGroupNameTaken(coreAdapter, tenantId, internalGroup.name!, groupId))
    ) {
      return scimError(c, 409, 'Group with this name already exists', 'uniqueness');
    }

    // Members that stay are kept as read; only new ones must have an active account.
    const stores = await scimGroupStores(c, tenantId);
    const current = await listOwnedScimMembers(stores, tenantId, groupId);
    const requested = await resolveScimGroupMembers(
      c.env,
      tenantId,
      resolveScimGroupMemberIds(scimGroup.members),
      current
    );
    if (requested.missing.length > 0) {
      return scimError(c, 400, 'Group member does not exist in this tenant', 'invalidValue');
    }

    if (await scimMemberAddRefused(stores, tenantId, groupId, current, requested.members)) {
      return scimError(c, 409, SCIM_MEMBER_TIER_REFUSAL);
    }
    await updateScimGroup(stores, tenantId, existingGroup, {
      displayName: internalGroup.name!,
      externalId: internalGroup.external_id ?? null,
    });

    // Replace the SCIM members only after every new member's account has been validated.
    await setOwnedScimMembers(stores, tenantId, groupId, current, requested.members);

    // Fetch updated group
    const updatedGroup = await findScimGroup(coreAdapter, tenantId, groupId);

    if (!updatedGroup) {
      return scimError(c, 500, 'Failed to fetch updated group');
    }

    // Fetch members (PII/Non-PII DB separation)
    const members = await fetchGroupMembersWithPII(c, stores, groupId, tenantId);

    const responseGroup = groupToScim(updatedGroup, { baseUrl, includeMembers: true }, members);

    // Set ETag header
    c.header('ETag', responseGroup.meta.version || '');

    // Audit log (non-blocking)
    logScimAudit(c, 'scim.group.replace', 'scim_group', groupId, {
      displayName: scimGroup.displayName,
      externalId: scimGroup.externalId,
      memberCount: scimGroup.members?.length || 0,
    });

    return c.json(responseGroup);
  } catch (error) {
    // The shared membership writer refused a member add (a race past the pre-check).
    if (isRoleTierBelowWildcardError(error)) return scimError(c, 409, SCIM_MEMBER_TIER_REFUSAL);
    // K3: a member deleted after the member check (a race past it) is refused as the check
    // refuses a member that does not exist.
    if (isSubjectRemovedError(error)) {
      return scimError(c, 400, 'Group member does not exist in this tenant', 'invalidValue');
    }
    const log = getLogger(c).module('SCIM');
    log.error('SCIM replace group error', { action: 'replace_group' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * PATCH /scim/v2/Groups/{id} - Update group (partial update)
 */
app.patch('/Groups/:id', async (c) => {
  try {
    const groupId = c.req.param('id');
    const parsed = await readScimJson<unknown>(c);
    if (!parsed.ok) return parsed.response;
    const patchValidation = validateScimPatchOp(parsed.value);
    if (!patchValidation.valid) {
      return scimError(c, 400, patchValidation.errors.join(', '), 'invalidSyntax');
    }
    const patchOp = parsed.value as ScimPatchOp;
    const baseUrl = getBaseUrl(c);
    const tenantId = getTenantIdFromContext(c);
    const coreAdapter = createTenantMetadataAdapterFromContext(c);

    // Check if group exists
    const existingGroup = await findScimGroup(coreAdapter, tenantId, groupId);

    if (!existingGroup) {
      return scimError(c, 404, 'The requested resource was not found');
    }

    // Check ETag
    const ifMatch = c.req.header('If-Match');
    if (ifMatch) {
      const currentEtag = generateEtag(existingGroup);
      const requestEtag = parseEtag(ifMatch);
      if (requestEtag !== currentEtag.replace(/^W\/"|"$/g, '')) {
        return scimError(c, 412, 'Precondition failed - resource was modified', 'invalidVers');
      }
    }

    // The SCIM members: the patch adds to (union), replaces or removes from (difference) these.
    const stores = await scimGroupStores(c, tenantId);
    const current = await listOwnedScimMembers(stores, tenantId, groupId);
    const patch = splitScimGroupPatch(
      current.map((member) => member.subjectId),
      patchOp.Operations
    );
    if (!patch.ok) {
      return scimError(c, 400, patch.detail, patch.scimType);
    }

    // The other attributes, patched on the resource without its members.
    const scimGroup = applyPatchOperations(
      groupToScim(existingGroup, { baseUrl, includeMembers: false }),
      patch.otherOperations
    );

    // Validate after patching
    const validation = validateScimGroup(scimGroup);
    if (!validation.valid) {
      return scimError(c, 400, validation.errors.join(', '), 'invalidValue');
    }

    // Convert back to internal format
    const internalGroup = scimToGroup(scimGroup);
    if (
      internalGroup.name !== existingGroup.name &&
      (await scimGroupNameTaken(coreAdapter, tenantId, internalGroup.name!, groupId))
    ) {
      return scimError(c, 409, 'Group with this name already exists', 'uniqueness');
    }

    // Members that stay are kept as read; only new ones must have an active account. A removed
    // value that is no member must still be a User's own id (an alias is refused, as on add).
    const requested = patch.changed
      ? await resolveScimGroupMembers(c.env, tenantId, patch.memberIds, current)
      : { members: current, missing: [] };
    if (
      requested.missing.length > 0 ||
      (await unknownScimMemberValues(c.env, tenantId, patch.removedValues))
    ) {
      return scimError(c, 400, 'Group member does not exist in this tenant', 'invalidValue');
    }

    // Update group
    if (await scimMemberAddRefused(stores, tenantId, groupId, current, requested.members)) {
      return scimError(c, 409, SCIM_MEMBER_TIER_REFUSAL);
    }
    await updateScimGroup(stores, tenantId, existingGroup, {
      displayName: internalGroup.name!,
      externalId: internalGroup.external_id ?? null,
    });

    // Add and revoke the SCIM rows of the members the patch added and removed.
    await setOwnedScimMembers(stores, tenantId, groupId, current, requested.members);

    // Fetch updated group
    const updatedGroup = await findScimGroup(coreAdapter, tenantId, groupId);

    if (!updatedGroup) {
      return scimError(c, 500, 'Failed to fetch updated group');
    }

    // Fetch updated members (PII/Non-PII DB separation)
    const updatedMembers = await fetchGroupMembersWithPII(c, stores, groupId, tenantId);

    const responseGroup = groupToScim(
      updatedGroup,
      { baseUrl, includeMembers: true },
      updatedMembers
    );

    // Set ETag header
    c.header('ETag', responseGroup.meta.version || '');

    // Audit log (non-blocking)
    logScimAudit(c, 'scim.group.patch', 'scim_group', groupId, {
      operations: patchOp.Operations?.length || 0,
    });

    return c.json(responseGroup);
  } catch (error) {
    // The shared membership writer refused a member add (a race past the pre-check).
    if (isRoleTierBelowWildcardError(error)) return scimError(c, 409, SCIM_MEMBER_TIER_REFUSAL);
    // K3: a member deleted after the member check (a race past it) is refused as the check
    // refuses a member that does not exist.
    if (isSubjectRemovedError(error)) {
      return scimError(c, 400, 'Group member does not exist in this tenant', 'invalidValue');
    }
    const log = getLogger(c).module('SCIM');
    log.error('SCIM patch group error', { action: 'patch_group' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * DELETE /scim/v2/Groups/{id} - Delete group
 */
app.delete('/Groups/:id', async (c) => {
  try {
    const groupId = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);
    const coreAdapter = createTenantMetadataAdapterFromContext(c);

    // Check if group exists
    const existingGroup = await findScimGroup(coreAdapter, tenantId, groupId);

    if (!existingGroup) {
      return scimError(c, 404, 'The requested resource was not found');
    }

    // Check ETag
    const ifMatch = c.req.header('If-Match');
    if (ifMatch) {
      const currentEtag = generateEtag(existingGroup);
      const requestEtag = parseEtag(ifMatch);
      if (requestEtag !== currentEtag.replace(/^W\/"|"$/g, '')) {
        return scimError(c, 412, 'Precondition failed - resource was modified', 'invalidVers');
      }
    }

    // The group, its role assignments and its memberships on every account database.
    const deletion = await deleteScimGroup(await scimGroupStores(c, tenantId), tenantId, groupId);
    if (deletion === 'has_children') {
      return scimError(c, 409, SCIM_GROUP_HAS_CHILDREN_DETAIL);
    }
    if (deletion === 'not_found') {
      return scimError(c, 404, 'The requested resource was not found');
    }

    // Audit log (non-blocking) - severity: warning for deletion
    logScimAudit(
      c,
      'scim.group.delete',
      'scim_group',
      groupId,
      {
        displayName: existingGroup.name,
        externalId: existingGroup.external_id,
      },
      'warning'
    );

    return c.body(null, 204); // No Content
  } catch (error) {
    const log = getLogger(c).module('SCIM');
    log.error('SCIM delete group error', { action: 'delete_group' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

// ============================================================================
// SCIM Bulk Operations (RFC 7644 Section 3.7)
// ============================================================================

/**
 * Resolve bulkId references in request data
 *
 * Replaces "bulkId:xyz" references with actual created resource IDs
 */
function resolveBulkIdReferences(
  data: Record<string, unknown>,
  bulkIdMap: Map<string, string>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'string' && value.startsWith('bulkId:')) {
      const bulkId = value.substring(7); // Remove "bulkId:" prefix
      const resolvedId = bulkIdMap.get(bulkId);
      if (resolvedId) {
        result[key] = resolvedId;
      } else {
        // Keep original if not yet resolved (will fail later)
        result[key] = value;
      }
    } else if (Array.isArray(value)) {
      result[key] = value.map((item) => {
        if (typeof item === 'object' && item !== null) {
          return resolveBulkIdReferences(item as Record<string, unknown>, bulkIdMap);
        }
        if (typeof item === 'string' && item.startsWith('bulkId:')) {
          const bulkId = item.substring(7);
          return bulkIdMap.get(bulkId) || item;
        }
        return item;
      });
    } else if (typeof value === 'object' && value !== null) {
      result[key] = resolveBulkIdReferences(value as Record<string, unknown>, bulkIdMap);
    } else {
      result[key] = value;
    }
  }

  return result;
}

function containsBulkIdReference(value: unknown): boolean {
  if (typeof value === 'string') return value.startsWith('bulkId:');
  if (Array.isArray(value)) return value.some(containsBulkIdReference);
  if (!value || typeof value !== 'object') return false;
  return Object.values(value as Record<string, unknown>).some(containsBulkIdReference);
}

function canProcessBulkOperationsConcurrently(
  operations: readonly ScimBulkOperation[],
  failOnErrors: number
): boolean {
  if (failOnErrors !== 0 || operations.length < 2) return false;
  const bulkIds = new Set<string>();
  for (const operation of operations) {
    if (
      operation.method !== 'POST' ||
      operation.path !== '/Users' ||
      typeof operation.bulkId !== 'string' ||
      bulkIds.has(operation.bulkId) ||
      containsBulkIdReference(operation.data)
    ) {
      return false;
    }
    bulkIds.add(operation.bulkId);
  }
  return true;
}

/**
 * POST /scim/v2/Bulk - Bulk Operations
 *
 * RFC 7644 Section 3.7 - Bulk operations allow clients to perform
 * multiple operations in a single request.
 */
app.post('/Bulk', async (c) => {
  try {
    const tenantId = getTenantIdFromContext(c);
    const baseUrl = getBaseUrl(c);
    const metadataAdapter = createTenantMetadataAdapterFromContext(c);

    // Get bulk config from KV
    const inboundSettings = await getScimInboundSettings(c.env, tenantId);
    const bulkConfig: BulkOperationConfig = {
      maxOperations: inboundSettings.bulkMaxOperations,
      maxPayloadSize: inboundSettings.bulkMaxPayloadSize,
    };

    // Check Content-Length if available
    const contentLength = c.req.header('Content-Length');
    if (contentLength) {
      const size = parseInt(contentLength, 10);
      if (size > bulkConfig.maxPayloadSize) {
        return scimError(
          c,
          413,
          `Request payload exceeds maximum size of ${bulkConfig.maxPayloadSize} bytes`,
          'tooMany'
        );
      }
    }

    // Measure the actual body too. Content-Length can be absent or inaccurate.
    let bulkRequest: ScimBulkRequest;
    try {
      const body = await c.req.text();
      if (new TextEncoder().encode(body).byteLength > bulkConfig.maxPayloadSize) {
        return scimError(
          c,
          413,
          `Request payload exceeds maximum size of ${bulkConfig.maxPayloadSize} bytes`,
          'tooMany'
        );
      }
      bulkRequest = JSON.parse(body) as ScimBulkRequest;
    } catch {
      return scimError(c, 400, 'Invalid JSON request body', 'invalidSyntax');
    }

    // Validate schema
    if (!bulkRequest.schemas || !bulkRequest.schemas.includes(SCIM_BULK_SCHEMAS.BULK_REQUEST)) {
      return scimError(
        c,
        400,
        `Request must include schema: ${SCIM_BULK_SCHEMAS.BULK_REQUEST}`,
        'invalidSyntax'
      );
    }

    // Validate operations array
    if (!Array.isArray(bulkRequest.Operations)) {
      return scimError(c, 400, 'Operations must be an array', 'invalidSyntax');
    }

    // Check operation count limit
    if (bulkRequest.Operations.length > bulkConfig.maxOperations) {
      return scimError(
        c,
        413,
        `Number of operations (${bulkRequest.Operations.length}) exceeds maximum of ${bulkConfig.maxOperations}`,
        'tooMany'
      );
    }

    // Process operations
    const failOnErrors = bulkRequest.failOnErrors ?? 0;
    let errorCount = 0;
    const results: ScimBulkOperationResponse[] = [];
    const bulkIdMap = new Map<string, string>(); // bulkId -> created resource ID

    const permissions = {
      usersEnabled: inboundSettings.usersEnabled,
      groupsEnabled: inboundSettings.groupsEnabled,
    };
    if (canProcessBulkOperationsConcurrently(bulkRequest.Operations, failOnErrors)) {
      results.push(
        ...(await mapScimConcurrent(bulkRequest.Operations, 4, (operation) =>
          processOperation(operation, bulkIdMap, tenantId, baseUrl, metadataAdapter, c, permissions)
        ))
      );
      errorCount = results.filter((result) => parseInt(result.status, 10) >= 400).length;
    } else {
      for (const operation of bulkRequest.Operations) {
        // Check if we should stop processing
        if (failOnErrors > 0 && errorCount >= failOnErrors) {
          break;
        }

        const result = await processOperation(
          operation,
          bulkIdMap,
          tenantId,
          baseUrl,
          metadataAdapter,
          c,
          permissions
        );

        results.push(result);

        // Track errors
        const statusCode = parseInt(result.status, 10);
        if (statusCode >= 400) {
          errorCount++;
        }
      }
    }

    // Build response
    const response: ScimBulkResponse = {
      schemas: [SCIM_BULK_SCHEMAS.BULK_RESPONSE],
      Operations: results,
    };

    // Audit log (non-blocking)
    logScimAudit(c, 'scim.bulk.execute', 'scim_user', 'bulk', {
      total: results.length,
      succeeded: results.length - errorCount,
      failed: errorCount,
    });

    return c.json(response, 200);
  } catch (error) {
    const log = getLogger(c).module('SCIM');
    log.error('SCIM bulk operation error', { action: 'bulk' }, error as Error);
    return scimError(c, 500, 'Internal server error');
  }
});

/**
 * Process a single bulk operation
 */
async function processOperation(
  operation: ScimBulkOperation,
  bulkIdMap: Map<string, string>,
  tenantId: string,
  baseUrl: string,
  metadataAdapter: DatabaseAdapter,
  c: Context<{ Bindings: Env }>,
  permissions: { usersEnabled: boolean; groupsEnabled: boolean }
): Promise<ScimBulkOperationResponse> {
  const { method, path, bulkId, version, data } = operation;

  // Validate path
  const pathMatch = path.match(/^\/(Users|Groups)(\/(.+))?$/);
  if (!pathMatch) {
    return {
      method,
      bulkId,
      status: '400',
      response: {
        schemas: [SCIM_SCHEMAS.ERROR],
        status: '400',
        detail: `Invalid path: ${path}. Must be /Users, /Users/{id}, /Groups, or /Groups/{id}`,
      },
    };
  }

  const resourceType = pathMatch[1] as 'Users' | 'Groups';
  const resourceId = pathMatch[3]; // May be undefined for POST

  if (
    (resourceType === 'Users' && !permissions.usersEnabled) ||
    (resourceType === 'Groups' && !permissions.groupsEnabled)
  ) {
    return {
      method,
      bulkId,
      status: '403',
      response: {
        schemas: [SCIM_SCHEMAS.ERROR],
        status: '403',
        detail: `SCIM ${resourceType} provisioning is disabled`,
      },
    };
  }

  // Validate method requirements
  if (method === 'POST' && resourceId) {
    return {
      method,
      bulkId,
      status: '400',
      response: {
        schemas: [SCIM_SCHEMAS.ERROR],
        status: '400',
        detail: 'POST operations must not include resource ID in path',
      },
    };
  }

  if (
    method === 'POST' &&
    (typeof bulkId !== 'string' ||
      bulkId.length < 1 ||
      bulkId.length > 128 ||
      // eslint-disable-next-line no-control-regex -- bulkId is persisted in the derived operation hash
      /[\x00-\x1f\x7f]/u.test(bulkId))
  ) {
    return {
      method,
      bulkId,
      status: '400',
      response: {
        schemas: [SCIM_SCHEMAS.ERROR],
        status: '400',
        detail: 'POST operations require a valid bulkId',
        scimType: 'invalidValue',
      },
    };
  }

  if (['PUT', 'PATCH', 'DELETE'].includes(method) && !resourceId) {
    return {
      method,
      bulkId,
      status: '400',
      response: {
        schemas: [SCIM_SCHEMAS.ERROR],
        status: '400',
        detail: `${method} operations require resource ID in path`,
      },
    };
  }

  if (['POST', 'PUT', 'PATCH'].includes(method) && !data) {
    return {
      method,
      bulkId,
      status: '400',
      response: {
        schemas: [SCIM_SCHEMAS.ERROR],
        status: '400',
        detail: `${method} operations require request body`,
      },
    };
  }

  // Resolve bulkId references in data
  const resolvedData = data ? resolveBulkIdReferences(data, bulkIdMap) : undefined;

  try {
    if (resourceType === 'Users') {
      return await processUserOperation(
        method,
        resourceId,
        resolvedData,
        bulkId,
        version,
        tenantId,
        baseUrl,
        bulkIdMap,
        c
      );
    } else {
      return await processGroupOperation(
        method,
        resourceId,
        resolvedData,
        bulkId,
        version,
        tenantId,
        baseUrl,
        metadataAdapter,
        bulkIdMap,
        c
      );
    }
  } catch (error) {
    const log = getLogger(c).module('SCIM');
    log.error(
      'SCIM bulk operation error',
      { action: 'bulk_operation', method, path },
      error as Error
    );
    if (isRoleTierBelowWildcardError(error)) return memberTierRefusalBulkResponse(method, bulkId);
    if (isSubjectRemovedError(error)) return invalidGroupMemberBulkResponse(method, bulkId);
    if (error instanceof ScimIalCeilingError || error instanceof ScimMaxIALUnavailableError) {
      const refused = error instanceof ScimIalCeilingError;
      const status = refused ? '400' : '503';
      return {
        method,
        bulkId,
        status,
        response: {
          schemas: [SCIM_SCHEMAS.ERROR],
          status,
          detail: refused ? scimCeilingDetail(error) : SCIM_CEILING_UNAVAILABLE_DETAIL,
          ...(refused ? { scimType: 'invalidValue' } : {}),
        },
      };
    }
    const mappingError = error instanceof ScimIdentityMappingError ? error : null;
    const lookupInputError =
      error instanceof Error && error.message === 'lookup_email_invalid' ? error : null;
    const identifierConflict =
      error instanceof Error &&
      [
        'identifier_replacement_reservation_conflict',
        'identifier_replacement_operation_active',
        'identifier_replacement_idempotency_conflict',
        'identifier_replacement_old_route_invalid',
      ].includes(error.message);
    const identifierUnavailable =
      error instanceof Error && error.message.startsWith('identifier_replacement_');
    const mappingStatus = identifierConflict
      ? '409'
      : mappingError?.code === 'mapping_required_output_missing' || lookupInputError
        ? '400'
        : mappingError
          ? '503'
          : identifierUnavailable
            ? '503'
            : '500';
    return {
      method,
      bulkId,
      status: mappingStatus,
      response: {
        schemas: [SCIM_SCHEMAS.ERROR],
        status: mappingStatus,
        detail: identifierConflict
          ? 'User identifier already exists or is being changed'
          : (mappingError?.message ??
            (lookupInputError
              ? 'A mapped email address is invalid'
              : identifierUnavailable
                ? 'User identifier update is temporarily unavailable'
                : 'Internal server error processing operation')),
        ...(identifierConflict
          ? { scimType: 'uniqueness' as ScimErrorType }
          : mappingError || lookupInputError
            ? { scimType: 'invalidValue' as ScimErrorType }
            : {}),
      },
    };
  }
}

/**
 * Process a user bulk operation
 */
async function processUserOperation(
  method: string,
  resourceId: string | undefined,
  data: Record<string, unknown> | undefined,
  bulkId: string | undefined,
  version: string | undefined,
  tenantId: string,
  baseUrl: string,
  bulkIdMap: Map<string, string>,
  c: Context<{ Bindings: Env }>
): Promise<ScimBulkOperationResponse> {
  switch (method) {
    case 'POST': {
      // Create user
      const scimUser = data as Partial<ScimUser>;
      const validation = validateScimUser(scimUser);
      const validationErrors = [
        ...validateScimResourceSchemas(scimUser, SCIM_SCHEMAS.USER),
        ...validation.errors,
      ];
      if (validationErrors.length > 0) {
        return {
          method: 'POST',
          bulkId,
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: validationErrors.join(', '),
            scimType: 'invalidValue',
          },
        };
      }
      if (hasScimPasswordCredential(scimUser)) {
        return scimPasswordUnsupportedBulkResponse('POST', bulkId);
      }
      // Convert and create
      const internalUser = await applyScimInboundIdentityMapping({
        env: c.env,
        tenantId,
        user: scimUser,
      });
      const customFieldValidation = await validateScimCustomClaimWrite(c, tenantId, internalUser);
      if (!customFieldValidation.ok) {
        return {
          method: 'POST',
          bulkId,
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: customFieldValidation.error,
            scimType: 'invalidValue',
            ...toCustomClaimErrorExtensions(customFieldValidation),
          },
        };
      }
      const now = new Date().toISOString();
      internalUser.created_at = now;
      internalUser.updated_at = now;
      if (!internalUser.email_verified) internalUser.email_verified = 0;
      if (internalUser.active === undefined) internalUser.active = 1;

      // A level above the tenant's ceiling for SCIM is refused before anything is created.
      await assertScimClaimWithinCeiling(c.env, tenantId, claimOf(scimUser), async () => null);

      let result: DurableInitialAccountDirectoryWriteResult;
      try {
        result = await executeScimAccountCreation(
          c,
          tenantId,
          scimUser,
          internalUser,
          customFieldValidation,
          { kind: 'bulk', bulkId: bulkId! },
          claimOf(scimUser)
        );
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'account_creation_operation_idempotency_conflict' ||
            error.message === 'directory_identifier_reservation_conflict')
        ) {
          return {
            method: 'POST',
            bulkId,
            status: '409',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '409',
              detail: 'User identifier already exists',
              scimType: 'uniqueness',
            },
          };
        }
        if (
          error instanceof Error &&
          error.message === 'control_account_allocation_capacity_unavailable'
        ) {
          return {
            method: 'POST',
            bulkId,
            status: '503',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '503',
              detail: 'Account storage capacity is temporarily unavailable',
            },
          };
        }
        if (
          error instanceof Error &&
          error.message === ACCOUNT_CREATION_PREVIOUS_ACCOUNT_DELETING
        ) {
          return {
            method: 'POST',
            bulkId,
            status: '503',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '503',
              detail: SCIM_PREVIOUS_ACCOUNT_DELETING_DETAIL,
            },
          };
        }
        if (error instanceof Error && error.message === ACCOUNT_CREATION_GENERATIONS_EXHAUSTED) {
          return {
            method: 'POST',
            bulkId,
            status: '409',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '409',
              detail: SCIM_GENERATIONS_EXHAUSTED_DETAIL,
              scimType: 'uniqueness',
            },
          };
        }
        if (error instanceof DefaultIALUnavailableError) {
          return {
            method: 'POST',
            bulkId,
            status: '503',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '503',
              detail: DEFAULT_IAL_UNAVAILABLE_DETAIL,
            },
          };
        }
        if (isAccountDirectoryWriteBindingUnavailable(error)) {
          return {
            method: 'POST',
            bulkId,
            status: '503',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '503',
              detail: 'Runtime database binding is propagating; retry shortly',
            },
          };
        }
        if (isLookupRegistryGenerationPropagating(error)) {
          return {
            method: 'POST',
            bulkId,
            status: '503',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '503',
              detail: 'Runtime lookup registry generation is propagating; retry shortly',
            },
          };
        }
        throw error;
      }
      const userId = result.operation.userId;

      // Store bulkId mapping for cross-references
      if (bulkId) {
        bulkIdMap.set(bulkId, userId);
      }

      if (result.delivery.status === 202) {
        return {
          method: 'POST',
          bulkId,
          location: `${baseUrl}/scim/v2/Operations/${encodeURIComponent(
            result.operation.operationId
          )}`,
          status: '202',
          response: scimAccountCreationPending(baseUrl, result.operation.operationId),
        };
      }

      let targets: Awaited<ReturnType<typeof resolveInitialAccountDirectoryWriteTargets>>;
      try {
        targets = await resolveInitialAccountDirectoryWriteTargets(c.env, result.publication);
      } catch (error) {
        if (isAccountDirectoryWriteBindingUnavailable(error)) {
          return {
            method: 'POST',
            bulkId,
            status: '503',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '503',
              detail: 'Runtime database binding is propagating; retry shortly',
            },
          };
        }
        if (isLookupRegistryGenerationPropagating(error)) {
          return {
            method: 'POST',
            bulkId,
            status: '503',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '503',
              detail: 'Runtime lookup registry generation is propagating; retry shortly',
            },
          };
        }
        throw error;
      }
      const createdProjectionRepository = new CanonicalRuntimeUserProjectionRepository(
        ensureDatabaseAdapter(targets.tenantCoreUsers, 'scim-bulk-user-create-result-core'),
        tenantId,
        new CanonicalSensitiveValueResolver(
          ensureDatabaseAdapter(targets.tenantPii, 'scim-bulk-user-create-result-pii')
        )
      );
      const createdUser = await fetchUserWithPII(userId, {
        canonicalProjectionRepository: createdProjectionRepository,
        includeInactive: true,
      });
      const responseUser = createdUser
        ? userToScim(createdUser, { baseUrl, includeGroups: false })
        : null;

      return {
        method: 'POST',
        bulkId,
        version: responseUser?.meta.version,
        location: `${baseUrl}/scim/v2/Users/${userId}`,
        status: '201',
        response: responseUser ? (responseUser as unknown as Record<string, unknown>) : undefined,
      };
    }

    case 'PUT': {
      const adapters = await resolveScimAccountAdapters(
        c.env,
        tenantId,
        resourceId!,
        'account_lifecycle'
      );
      if (!adapters) {
        return {
          method: 'PUT',
          status: '404',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '404',
            detail: 'Resource not found',
          },
        };
      }
      const { coreAdapter, piiAdapter } = adapters;
      const canonicalProjectionRepository = createCanonicalProjectionRepository(
        coreAdapter,
        piiAdapter,
        tenantId
      );
      // Replace user
      const existingUser = await fetchUserWithPII(resourceId!, {
        canonicalProjectionRepository,
        includeInactive: true,
      });
      if (!existingUser) {
        return {
          method: 'PUT',
          status: '404',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '404',
            detail: 'Resource not found',
          },
        };
      }

      // Check ETag if version provided
      if (version) {
        const currentEtag = generateEtag(existingUser);
        if (version !== currentEtag.replace(/^W\/"|"$/g, '')) {
          return {
            method: 'PUT',
            status: '412',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '412',
              detail: 'Precondition failed - resource was modified',
              scimType: 'invalidVers',
            },
          };
        }
      }

      const scimUser = data as Partial<ScimUser>;
      const validation = validateScimUser(scimUser);
      const validationErrors = [
        ...validateScimResourceSchemas(scimUser, SCIM_SCHEMAS.USER),
        ...validation.errors,
      ];
      if (validationErrors.length > 0) {
        return {
          method: 'PUT',
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: validationErrors.join(', '),
            scimType: 'invalidValue',
          },
        };
      }
      if (hasScimPasswordCredential(scimUser)) {
        return scimPasswordUnsupportedBulkResponse('PUT');
      }
      const internalUser = await applyScimInboundIdentityMapping({
        env: c.env,
        tenantId,
        user: scimUser,
      });
      const customFieldValidation = await validateScimCustomClaimWrite(c, tenantId, internalUser, {
        userId: resourceId,
        mergeExistingValues: false,
        deleteMissingFields: true,
        accountAdapters: adapters,
      });
      if (!customFieldValidation.ok) {
        return {
          method: 'PUT',
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: customFieldValidation.error,
            scimType: 'invalidValue',
            ...toCustomClaimErrorExtensions(customFieldValidation),
          },
        };
      }
      // A level above the tenant's ceiling for SCIM is refused before anything is written.
      await assertScimClaimWithinCeiling(c.env, tenantId, claimOf(scimUser), () =>
        readScimAssurance(coreAdapter, tenantId, resourceId as string, scimTokenRef(c))
      );
      internalUser.updated_at = new Date().toISOString();

      await withGroupInputWrite(
        coreAdapter,
        tenantId,
        resourceId!,
        'scim:bulk-user-update',
        async () => {
          await syncUpdatedScimIdentifiers(
            c,
            tenantId,
            resourceId!,
            adapters,
            existingUser,
            internalUser
          );
          await persistScimCustomClaimWrite(
            c,
            tenantId,
            resourceId!,
            customFieldValidation,
            adapters
          );
          await maybeSyncCanonicalRuntimeUser(
            c,
            coreAdapter,
            piiAdapter,
            tenantId,
            resourceId!,
            internalUser
          );
        }
      );
      // Only once this operation's user is written (a failed one changes no evidence).
      await applyScimAssurance(
        coreAdapter,
        tenantId,
        resourceId as string,
        scimTokenRef(c),
        claimOf(scimUser)
      );

      await invalidateUserCache(c.env, tenantId, resourceId!);

      const updatedUser = await fetchUserWithPII(resourceId!, {
        canonicalProjectionRepository,
        includeInactive: true,
      });
      const responseUser = updatedUser
        ? userToScim(updatedUser, { baseUrl, includeGroups: false })
        : null;

      return {
        method: 'PUT',
        version: responseUser?.meta.version,
        location: `${baseUrl}/scim/v2/Users/${resourceId}`,
        status: '200',
        response: responseUser ? (responseUser as unknown as Record<string, unknown>) : undefined,
      };
    }

    case 'PATCH': {
      const adapters = await resolveScimAccountAdapters(
        c.env,
        tenantId,
        resourceId!,
        'account_lifecycle'
      );
      if (!adapters) {
        return {
          method: 'PATCH',
          status: '404',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '404',
            detail: 'Resource not found',
          },
        };
      }
      const { coreAdapter, piiAdapter } = adapters;
      const canonicalProjectionRepository = createCanonicalProjectionRepository(
        coreAdapter,
        piiAdapter,
        tenantId
      );
      // Partial update user
      const existingUser = await fetchUserWithPII(resourceId!, {
        canonicalProjectionRepository,
        includeInactive: true,
      });
      if (!existingUser) {
        return {
          method: 'PATCH',
          status: '404',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '404',
            detail: 'Resource not found',
          },
        };
      }

      // Check ETag if version provided
      if (version) {
        const currentEtag = generateEtag(existingUser);
        if (version !== currentEtag.replace(/^W\/"|"$/g, '')) {
          return {
            method: 'PATCH',
            status: '412',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '412',
              detail: 'Precondition failed - resource was modified',
              scimType: 'invalidVers',
            },
          };
        }
      }

      const patchOp = data as unknown as ScimPatchOp;
      const patchValidation = validateScimPatchOp(patchOp);
      if (!patchValidation.valid) {
        return {
          method: 'PATCH',
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: patchValidation.errors.join(', '),
            scimType: 'invalidSyntax',
          },
        };
      }
      let scimUser = userToScim(existingUser, { baseUrl, includeGroups: false });
      const bulkTokenRef = scimTokenRef(c);
      const heldClaim = await readScimAssurance(
        coreAdapter,
        tenantId,
        resourceId as string,
        bulkTokenRef
      );
      if (heldClaim) {
        (scimUser as unknown as Record<string, unknown>)[SCIM_ASSURANCE_SCHEMA] =
          scimAssuranceResource(heldClaim);
      }
      scimUser = applyPatchOperations(scimUser, patchOp.Operations);

      const validation = validateScimUser(scimUser);
      if (!validation.valid) {
        return {
          method: 'PATCH',
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: validation.errors.join(', '),
            scimType: 'invalidValue',
          },
        };
      }
      if (hasScimPasswordCredential(scimUser)) {
        return scimPasswordUnsupportedBulkResponse('PATCH');
      }
      const internalUser = await applyScimInboundIdentityMapping({
        env: c.env,
        tenantId,
        user: scimUser,
      });
      const customFieldValidation = await validateScimCustomClaimWrite(c, tenantId, internalUser, {
        userId: resourceId,
        mergeExistingValues: true,
        accountAdapters: adapters,
      });
      if (!customFieldValidation.ok) {
        return {
          method: 'PATCH',
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: customFieldValidation.error,
            scimType: 'invalidValue',
            ...toCustomClaimErrorExtensions(customFieldValidation),
          },
        };
      }
      // A level above the tenant's ceiling for SCIM is refused before anything is written. Only a
      // claim the patch changed is an assertion: a patch that leaves it as it was does not read
      // the setting (and is not held up by it).
      if (!sameClaim(heldClaim, claimOf(scimUser))) {
        await assertScimClaimWithinCeiling(
          c.env,
          tenantId,
          claimOf(scimUser),
          async () => heldClaim
        );
      }
      internalUser.updated_at = new Date().toISOString();

      await withGroupInputWrite(
        coreAdapter,
        tenantId,
        resourceId!,
        'scim:bulk-user-update',
        async () => {
          await syncUpdatedScimIdentifiers(
            c,
            tenantId,
            resourceId!,
            adapters,
            existingUser,
            internalUser
          );
          await persistScimCustomClaimWrite(
            c,
            tenantId,
            resourceId!,
            customFieldValidation,
            adapters
          );
          await maybeSyncCanonicalRuntimeUser(
            c,
            coreAdapter,
            piiAdapter,
            tenantId,
            resourceId!,
            internalUser
          );
        }
      );
      // Only once this operation's user is written (a failed one changes no evidence), and only
      // when the patch changed the claim (see the single patch).
      if (!sameClaim(heldClaim, claimOf(scimUser))) {
        await applyScimAssurance(
          coreAdapter,
          tenantId,
          resourceId as string,
          bulkTokenRef,
          claimOf(scimUser)
        );
      }

      await invalidateUserCache(c.env, tenantId, resourceId!);

      const updatedUser = await fetchUserWithPII(resourceId!, {
        canonicalProjectionRepository,
        includeInactive: true,
      });
      const responseUser = updatedUser
        ? userToScim(updatedUser, { baseUrl, includeGroups: false })
        : null;

      return {
        method: 'PATCH',
        version: responseUser?.meta.version,
        location: `${baseUrl}/scim/v2/Users/${resourceId}`,
        status: '200',
        response: responseUser ? (responseUser as unknown as Record<string, unknown>) : undefined,
      };
    }

    case 'DELETE': {
      const adapters = await resolveScimAccountAdapters(
        c.env,
        tenantId,
        resourceId!,
        'account_delete_retry'
      );
      if (!adapters) {
        return {
          method: 'DELETE',
          status: '404',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '404',
            detail: 'Resource not found',
          },
        };
      }
      const { coreAdapter, piiAdapter } = adapters;
      const canonicalProjectionRepository = createCanonicalProjectionRepository(
        coreAdapter,
        piiAdapter,
        tenantId
      );
      // Delete user
      const existingUser = await fetchUserWithPII(resourceId!, {
        canonicalProjectionRepository,
        includeInactive: true,
      });
      if (!existingUser) {
        // A deletion that stopped after the user could no longer be read is finished now.
        if (await hasUnfinishedAccountDeletion(coreAdapter, { tenantId, userId: resourceId! })) {
          const held: ScimBulkOperationResponse = {
            method: 'DELETE',
            status: '409',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '409',
              detail: 'User is under legal hold and cannot be deleted',
            },
          };
          // The same gate as a first attempt: a hold stops it (the fence refuses one too).
          if (await findActiveAccountLegalHold(coreAdapter, tenantId, resourceId!)) return held;
          try {
            await deleteScimAccount(c, {
              coreAdapter,
              piiAdapter,
              tenantId,
              userId: resourceId!,
              existingUser: { email: null, tenant_id: tenantId },
            });
          } catch (error) {
            if (!(error instanceof AccountDeletionHeldError)) throw error;
            return held;
          }
          return { method: 'DELETE', status: '204' };
        }
        return {
          method: 'DELETE',
          status: '404',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '404',
            detail: 'Resource not found',
          },
        };
      }

      const legalHold = await findActiveAccountLegalHold(coreAdapter, tenantId, resourceId!);
      if (legalHold) {
        return {
          method: 'DELETE',
          status: '409',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '409',
            detail: 'User is under legal hold and cannot be deleted',
          },
        };
      }

      // Check ETag if version provided
      if (version) {
        const currentEtag = generateEtag(existingUser);
        if (version !== currentEtag.replace(/^W\/"|"$/g, '')) {
          return {
            method: 'DELETE',
            status: '412',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '412',
              detail: 'Precondition failed - resource was modified',
              scimType: 'invalidVers',
            },
          };
        }
      }

      // The whole deletion, as DELETE /Users/:id does (it used to delete the runtime user only,
      // leaving its tombstone, PII and directory routes behind).
      try {
        await deleteScimAccount(c, {
          coreAdapter,
          piiAdapter,
          tenantId,
          userId: resourceId!,
          existingUser,
        });
      } catch (error) {
        // A hold placed after the check above: the deletion stopped before anything was erased.
        if (!(error instanceof AccountDeletionHeldError)) throw error;
        return {
          method: 'DELETE',
          status: '409',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '409',
            detail: 'User is under legal hold and cannot be deleted',
          },
        };
      }

      return {
        method: 'DELETE',
        status: '204',
      };
    }

    default:
      return {
        method: method as ScimBulkMethod,
        status: '400',
        response: {
          schemas: [SCIM_SCHEMAS.ERROR],
          status: '400',
          detail: `Unsupported method: ${method}`,
        },
      };
  }
}

/**
 * Process a group bulk operation
 */
async function processGroupOperation(
  method: string,
  resourceId: string | undefined,
  data: Record<string, unknown> | undefined,
  bulkId: string | undefined,
  version: string | undefined,
  tenantId: string,
  baseUrl: string,
  coreAdapter: DatabaseAdapter,
  bulkIdMap: Map<string, string>,
  c: Context<{ Bindings: Env }>
): Promise<ScimBulkOperationResponse> {
  switch (method) {
    case 'POST': {
      // Create group
      const scimGroup = data as Partial<ScimGroup>;
      const validation = validateScimGroup(scimGroup);
      const validationErrors = [
        ...validateScimResourceSchemas(scimGroup, SCIM_SCHEMAS.GROUP),
        ...validation.errors,
      ];
      if (validationErrors.length > 0) {
        return {
          method: 'POST',
          bulkId,
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: validationErrors.join(', '),
            scimType: 'invalidValue',
          },
        };
      }

      // Check for duplicate
      if (await scimGroupNameTaken(coreAdapter, tenantId, scimGroup.displayName!)) {
        return {
          method: 'POST',
          bulkId,
          status: '409',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '409',
            detail: 'Group with this name already exists',
            scimType: 'uniqueness',
          },
        };
      }

      const internalGroup = scimToGroup(scimGroup);

      const requested = await resolveScimGroupMembers(
        c.env,
        tenantId,
        resolveScimGroupMemberIds(scimGroup.members, bulkIdMap)
      );
      if (requested.missing.length > 0) {
        return invalidGroupMemberBulkResponse('POST', bulkId);
      }

      const stores = await scimGroupStores(c, tenantId);
      const groupId = await createScimGroup(stores, tenantId, {
        displayName: internalGroup.name!,
        externalId: internalGroup.external_id ?? null,
      });
      await setOwnedScimMembers(stores, tenantId, groupId, [], requested.members);

      // Store bulkId mapping
      if (bulkId) {
        bulkIdMap.set(bulkId, groupId);
      }

      const createdGroup = await findScimGroup(coreAdapter, tenantId, groupId);
      const members = await fetchGroupMembersWithPII(c, stores, groupId, tenantId);
      const responseGroup = createdGroup
        ? groupToScim(createdGroup, { baseUrl, includeMembers: true }, members)
        : null;

      return {
        method: 'POST',
        bulkId,
        version: responseGroup?.meta.version,
        location: `${baseUrl}/scim/v2/Groups/${groupId}`,
        status: '201',
        response: responseGroup ? (responseGroup as unknown as Record<string, unknown>) : undefined,
      };
    }

    case 'PUT': {
      // Replace group
      const existingGroup = resourceId
        ? await findScimGroup(coreAdapter, tenantId, resourceId)
        : null;
      if (!existingGroup) {
        return {
          method: 'PUT',
          status: '404',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '404',
            detail: 'Resource not found',
          },
        };
      }

      if (version) {
        const currentEtag = generateEtag(existingGroup);
        if (version !== currentEtag.replace(/^W\/"|"$/g, '')) {
          return {
            method: 'PUT',
            status: '412',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '412',
              detail: 'Precondition failed - resource was modified',
              scimType: 'invalidVers',
            },
          };
        }
      }

      const scimGroup = data as Partial<ScimGroup>;
      const validation = validateScimGroup(scimGroup);
      const validationErrors = [
        ...validateScimResourceSchemas(scimGroup, SCIM_SCHEMAS.GROUP),
        ...validation.errors,
      ];
      if (validationErrors.length > 0) {
        return {
          method: 'PUT',
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: validationErrors.join(', '),
            scimType: 'invalidValue',
          },
        };
      }

      const internalGroup = scimToGroup(scimGroup);
      if (
        internalGroup.name !== existingGroup.name &&
        (await scimGroupNameTaken(coreAdapter, tenantId, internalGroup.name!, existingGroup.id))
      ) {
        return duplicateGroupNameBulkResponse('PUT');
      }

      // Members that stay are kept as read; only new ones must have an active account.
      const stores = await scimGroupStores(c, tenantId);
      const current = await listOwnedScimMembers(stores, tenantId, existingGroup.id);
      const requested = await resolveScimGroupMembers(
        c.env,
        tenantId,
        resolveScimGroupMemberIds(scimGroup.members, bulkIdMap),
        current
      );
      if (requested.missing.length > 0) {
        return invalidGroupMemberBulkResponse('PUT');
      }

      if (
        await scimMemberAddRefused(stores, tenantId, existingGroup.id, current, requested.members)
      ) {
        return memberTierRefusalBulkResponse('PUT');
      }
      await updateScimGroup(stores, tenantId, existingGroup, {
        displayName: internalGroup.name!,
        externalId: internalGroup.external_id ?? null,
      });

      // Replace the SCIM members only after every new member's account has been validated.
      await setOwnedScimMembers(stores, tenantId, existingGroup.id, current, requested.members);

      const updatedGroup = await findScimGroup(coreAdapter, tenantId, existingGroup.id);
      const members = await fetchGroupMembersWithPII(c, stores, existingGroup.id, tenantId);
      const responseGroup = updatedGroup
        ? groupToScim(updatedGroup, { baseUrl, includeMembers: true }, members)
        : null;

      return {
        method: 'PUT',
        version: responseGroup?.meta.version,
        location: `${baseUrl}/scim/v2/Groups/${resourceId}`,
        status: '200',
        response: responseGroup ? (responseGroup as unknown as Record<string, unknown>) : undefined,
      };
    }

    case 'PATCH': {
      // Partial update group
      const existingGroup = resourceId
        ? await findScimGroup(coreAdapter, tenantId, resourceId)
        : null;
      if (!existingGroup) {
        return {
          method: 'PATCH',
          status: '404',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '404',
            detail: 'Resource not found',
          },
        };
      }

      if (version) {
        const currentEtag = generateEtag(existingGroup);
        if (version !== currentEtag.replace(/^W\/"|"$/g, '')) {
          return {
            method: 'PATCH',
            status: '412',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '412',
              detail: 'Precondition failed - resource was modified',
              scimType: 'invalidVers',
            },
          };
        }
      }

      const patchOp = data as unknown as ScimPatchOp;
      const patchValidation = validateScimPatchOp(patchOp);
      if (!patchValidation.valid) {
        return {
          method: 'PATCH',
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: patchValidation.errors.join(', '),
            scimType: 'invalidSyntax',
          },
        };
      }
      // The SCIM members: the patch adds to (union), replaces or removes from (difference)
      // these; the other attributes are patched on the resource without its members.
      const stores = await scimGroupStores(c, tenantId);
      const current = await listOwnedScimMembers(stores, tenantId, existingGroup.id);
      const patch = splitScimGroupPatch(
        current.map((member) => member.subjectId),
        patchOp.Operations
      );
      if (!patch.ok) {
        return {
          method: 'PATCH',
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: patch.detail,
            scimType: patch.scimType,
          },
        };
      }
      const scimGroup = applyPatchOperations(
        groupToScim(existingGroup, { baseUrl, includeMembers: false }),
        patch.otherOperations
      );

      const validation = validateScimGroup(scimGroup);
      if (!validation.valid) {
        return {
          method: 'PATCH',
          status: '400',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '400',
            detail: validation.errors.join(', '),
            scimType: 'invalidValue',
          },
        };
      }

      const internalGroup = scimToGroup(scimGroup);
      if (
        internalGroup.name !== existingGroup.name &&
        (await scimGroupNameTaken(coreAdapter, tenantId, internalGroup.name!, existingGroup.id))
      ) {
        return duplicateGroupNameBulkResponse('PATCH');
      }

      // Members that stay are kept as read; only new ones must have an active account.
      const requested = patch.changed
        ? await resolveScimGroupMembers(
            c.env,
            tenantId,
            patch.memberIds.map((value) => resolveBulkMemberId(value, bulkIdMap)),
            current
          )
        : { members: current, missing: [] };
      if (
        requested.missing.length > 0 ||
        (await unknownScimMemberValues(
          c.env,
          tenantId,
          patch.removedValues.map((value) => resolveBulkMemberId(value, bulkIdMap))
        ))
      ) {
        return invalidGroupMemberBulkResponse('PATCH');
      }

      if (
        await scimMemberAddRefused(stores, tenantId, existingGroup.id, current, requested.members)
      ) {
        return memberTierRefusalBulkResponse('PATCH');
      }
      await updateScimGroup(stores, tenantId, existingGroup, {
        displayName: internalGroup.name!,
        externalId: internalGroup.external_id ?? null,
      });

      // Add and revoke the SCIM rows of the members the patch added and removed.
      await setOwnedScimMembers(stores, tenantId, existingGroup.id, current, requested.members);

      const updatedGroup = await findScimGroup(coreAdapter, tenantId, existingGroup.id);
      const members = await fetchGroupMembersWithPII(c, stores, existingGroup.id, tenantId);
      const responseGroup = updatedGroup
        ? groupToScim(updatedGroup, { baseUrl, includeMembers: true }, members)
        : null;

      return {
        method: 'PATCH',
        version: responseGroup?.meta.version,
        location: `${baseUrl}/scim/v2/Groups/${resourceId}`,
        status: '200',
        response: responseGroup ? (responseGroup as unknown as Record<string, unknown>) : undefined,
      };
    }

    case 'DELETE': {
      // Delete group
      const existingGroup = resourceId
        ? await findScimGroup(coreAdapter, tenantId, resourceId)
        : null;
      if (!existingGroup) {
        return {
          method: 'DELETE',
          status: '404',
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status: '404',
            detail: 'Resource not found',
          },
        };
      }

      if (version) {
        const currentEtag = generateEtag(existingGroup);
        if (version !== currentEtag.replace(/^W\/"|"$/g, '')) {
          return {
            method: 'DELETE',
            status: '412',
            response: {
              schemas: [SCIM_SCHEMAS.ERROR],
              status: '412',
              detail: 'Precondition failed - resource was modified',
              scimType: 'invalidVers',
            },
          };
        }
      }

      const deletion = await deleteScimGroup(
        await scimGroupStores(c, tenantId),
        tenantId,
        existingGroup.id
      );
      if (deletion !== 'deleted') {
        const status = deletion === 'has_children' ? '409' : '404';
        return {
          method: 'DELETE',
          status,
          response: {
            schemas: [SCIM_SCHEMAS.ERROR],
            status,
            detail:
              deletion === 'has_children' ? SCIM_GROUP_HAS_CHILDREN_DETAIL : 'Resource not found',
          },
        };
      }

      return {
        method: 'DELETE',
        status: '204',
      };
    }

    default:
      return {
        method: method as ScimBulkMethod,
        status: '400',
        response: {
          schemas: [SCIM_SCHEMAS.ERROR],
          status: '400',
          detail: `Unsupported method: ${method}`,
        },
      };
  }
}

export default app;
