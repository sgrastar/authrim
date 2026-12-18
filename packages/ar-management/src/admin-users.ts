import { accountLifecycleAuditFromContext } from './account-lifecycle-audit';
import { Context } from 'hono';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  eraseRetainedAccountPii,
  findPiiOnlyErasureBlocker,
  redactEarlierWebhookEmailSnapshots,
  reevaluateDynamicMembershipsAfterErasure,
  stopDynamicMembershipsForErasure,
  type PiiOnlyErasureBlocker,
} from './account-pii-only-erasure';
import {
  mergeUpstreamTokenRevocationSummaries,
  revokeUpstreamTokensBeforeErasure,
} from './pii-only-upstream-token-revocation';
import {
  SchemaLoader,
  CanonicalIdentityRepository,
  CanonicalRuntimeUserProjectionRepository,
  CanonicalRuntimeUserWriter,
  createEndUserClaimSourceHook,
  CanonicalSensitiveValueResolver,
  GuestLifecycleRepository,
  resolveAccountRegistrationState,
  invalidateUserCache,
  getTenantIdFromContext,
  getTenantMetadataContextFromHono,
  createPIIContextFromHono,
  createAccountAuthContextFromHono,
  createAuthContextFromHono,
  hasPIIDatabase,
  generateUserIdFromSettings,
  ensureDatabaseAdapter,
  isDatabaseSource,
  createErrorResponse,
  createTenantPlacementWriteFenceResponse,
  AR_ERROR_CODES,
  escapeLikePattern,
  getLogger,
  getSessionRevocationStore,
  publishEvent,
  USER_EVENTS,
  type UserEventData,
  validateCustomClaimWrite,
  persistCustomClaimWrite,
  customClaimCopyStep,
  readAccountPiiRecord,
  extractSensitiveFieldFromPiiRecord,
  toStoredUserCustomFieldRows,
  withGroupInputWrite,
  withGroupInputWriteReporting,
  readProfileUpdateLeaseConflict,
  isExistingUserUpdateField,
  ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE,
  CanonicalAccountRemovedError,
  type ExistingUserProfileChanges,
  type ExistingUserUpdateField,
  type ExistingUserUpdatePhases,
  type ExistingUserUpdateResult,
  type GroupInputBoundaryReport,
  syncUserLifecycleState,
  getRequiredCustomClaimViolationStatuses,
  resolveCustomClaimRuntimeSourcesFromEnv,
  resolveCustomClaimRuntimeSourcesFromHono,
  resolveAccountDataContextFromHono,
  DefaultIALUnavailableError,
  resolveTenantPolicyInitialAssurance,
  type CanonicalRuntimeUserProjection,
  type InitialAssuranceEvidence,
  checkEmailRegistration,
  type PiiAccessLog,
  deleteAnonymizationMappingStatement,
  forgetCachedAnonymizedUserId,
} from '@authrim/ar-lib-core';
import { resolveAaguidAuthenticator } from '@authrim/ar-lib-core/webauthn/aaguid-metadata';
import type { RuntimeAccountDirectoryReadPort } from '@authrim/ar-lib-core/types/runtime-data-ports';
import {
  ADMIN_USER_CREATE_RESERVED_FIELDS,
  ADMIN_USER_UPDATE_RESERVED_FIELDS,
  VALID_USER_LIFECYCLE_STATES,
  extractCustomClaimInput,
  logSanitizedError,
  getErrorDetailsForResponse,
  toMilliseconds,
} from './admin-shared';
import { getAdminAuth } from './admin-tenant-access';
import {
  readAdminUserProfile,
  normalizeProfileInput,
  canonicalProfileValues,
  profileStorageKey,
  PROFILE_STRING_FIELDS,
} from './admin-user-profile';
import { changeAdminUserEmail } from './admin-user-email';
import {
  AccountCreationOperationRepository,
  hashAccountCreationRequest,
} from './account-creation-operation';
import {
  executeDurableInitialAccountDirectoryWrite,
  resolveInitialAccountDirectoryWriteTargets,
} from './account-directory-producer';
import { accountStoreResolverFromEnv } from './account-store-resolver';
import {
  ACCOUNT_CREATION_REREGISTRATION_BLOCKED,
  ACCOUNT_REGISTRATION_CHECK_UNAVAILABLE,
  isAccountDirectoryWriteBindingUnavailable,
  isLookupRegistryGenerationPropagating,
} from './account-directory-errors';
import { writeCanonicalAccountAuthoritative } from './account-authoritative-write';
import {
  eraseAccountPiiAfterDirectoryRemovalPrepared,
  fenceAccountDeletion,
  AccountDeletionHeldError,
} from './account-directory-removal-producer';
import {
  CrossShardAccountExactSearchService,
  CrossShardAccountListService,
  type CrossShardAccountListItem,
} from './cross-shard-account-list';
import { deleteAccount, deleteAccountAuthorizationRows } from './account-deletion';
import {
  accountDeletionAcceptedBody,
  afterAccountDeletionTaken,
  accountDeletionRefusalResponse,
} from './account-deletion-http';
import { eraseAccountIdentifierValues } from './account-identifier-erasure';
import { findActiveAccountLegalHold } from './account-legal-hold-guard';
import { isInactiveAccountRouteError } from './account-route-errors';
import { resolveAdminAccountWriteSources } from './admin-account-write-sources';
import {
  ADMIN_USER_PII_FIELDS,
  createAdminPiiAccessLog,
  noteAdminPiiRead,
  requestPiiStore,
  scheduleAdminPiiAccessLog,
} from './admin-pii-access-log';
import {
  prepareAccountTombstone,
  TombstoneRetentionDaysInvalidError,
  writeAccountTombstone,
  type PreparedAccountTombstone,
} from './account-tombstone-write';
import { usesRoutedAccountStorage } from './tenant-routed-storage';
import {
  findRuntimeDirectoryAdminUser,
  listRuntimeDirectoryAdminUsers,
} from './runtime-account-directory-list';
import { adminActorIdFromContext, withAdminSessionEndLogout } from './admin-session-end';
import { transitionEndingSessions } from './session-end-logout';
import { recordAdminOperationAudit } from './admin-operation-audit';

function usesTenantD1Storage(c: Context<{ Bindings: Env }>): boolean {
  return usesRoutedAccountStorage(getTenantMetadataContextFromHono(c));
}

function resolveAdminPiiAdapter(
  c: Context<{ Bindings: Env }>,
  tenantId: string
): DatabaseAdapter | null {
  if (hasPIIDatabase(c)) {
    return createPIIContextFromHono(c, tenantId).defaultPiiAdapter;
  }
  return c.env.DB_PII ? ensureDatabaseAdapter(c.env.DB_PII, 'pii') : null;
}

function createCanonicalRuntimeUserWriter(
  c: Context<{ Bindings: Env }>,
  coreAdapter: DatabaseAdapter,
  tenantId: string,
  accountPii?: DatabaseAdapter
): CanonicalRuntimeUserWriter {
  const piiAdapter = accountPii ?? resolveAdminPiiAdapter(c, tenantId);
  if (!piiAdapter) throw new Error('admin_user_pii_database_required');
  return new CanonicalRuntimeUserWriter(
    new CanonicalIdentityRepository(coreAdapter, tenantId),
    piiAdapter,
    createEndUserClaimSourceHook(c.env)
  );
}

function createCanonicalRuntimeUserProjectionRepository(
  c: Context<{ Bindings: Env }>,
  coreAdapter: DatabaseAdapter,
  tenantId: string
): CanonicalRuntimeUserProjectionRepository | null {
  if (!hasPIIDatabase(c)) {
    if (!c.env.DB_PII) return null;
  }
  const piiAdapter = resolveAdminPiiAdapter(c, tenantId);
  if (!piiAdapter) return null;
  return new CanonicalRuntimeUserProjectionRepository(
    coreAdapter,
    tenantId,
    new CanonicalSensitiveValueResolver(piiAdapter)
  );
}

/**
 * An unknown user has no Lookup route, so resolving its account databases fails before any query;
 * answer that as the not-found the handler would give for a missing projection.
 */
function accountRouteNotFoundResponse(c: Context<{ Bindings: Env }>, error: unknown) {
  if (!(error instanceof Error) || error.message !== 'account_data_route_not_found') return null;
  return c.json(
    {
      error: 'not_found',
      error_description: 'The requested resource was not found',
    },
    404
  );
}

function userTypeFromAccountType(accountType: string): string {
  if (accountType === 'admin') {
    return 'admin';
  }
  if (accountType === 'service_account') {
    return 'm2m';
  }
  return 'end_user';
}

function normalizeAdminEmailInput(
  email: unknown
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof email !== 'string') {
    return { ok: false, error: 'Email is required' };
  }

  const normalized = email.trim();
  if (!normalized) {
    return { ok: false, error: 'Email is required' };
  }
  // eslint-disable-next-line no-control-regex -- reject ASCII controls in an identifier boundary
  if (normalized.length > 254 || /[\s\x00-\x1f\x7f]/.test(normalized)) {
    return { ok: false, error: 'Email must be a valid email address' };
  }

  const parts = normalized.split('@');
  if (parts.length !== 2) {
    return { ok: false, error: 'Email must be a valid email address' };
  }

  const [localPart, domain] = parts;
  if (!localPart || localPart.length > 64 || !domain || domain.length > 253) {
    return { ok: false, error: 'Email must be a valid email address' };
  }
  if (localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) {
    return { ok: false, error: 'Email must be a valid email address' };
  }

  const labels = domain.split('.');
  const validDomain =
    labels.length >= 2 &&
    labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)
    );
  if (!validDomain) {
    return { ok: false, error: 'Email must be a valid email address' };
  }

  return { ok: true, value: normalized };
}

function addressPartsFromProjection(projection: CanonicalRuntimeUserProjection): {
  formatted: string | null;
  street_address: string | null;
  locality: string | null;
  region: string | null;
  postal_code: string | null;
  country: string | null;
} {
  if (!projection.address_json) {
    return {
      formatted: null,
      street_address: null,
      locality: null,
      region: null,
      postal_code: null,
      country: null,
    };
  }
  try {
    const parsed = JSON.parse(projection.address_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const address = parsed as Record<string, unknown>;
      return {
        formatted: typeof address.formatted === 'string' ? address.formatted : null,
        street_address: typeof address.street_address === 'string' ? address.street_address : null,
        locality: typeof address.locality === 'string' ? address.locality : null,
        region: typeof address.region === 'string' ? address.region : null,
        postal_code: typeof address.postal_code === 'string' ? address.postal_code : null,
        country: typeof address.country === 'string' ? address.country : null,
      };
    }
  } catch {
    // Ignore malformed canonical address payloads.
  }
  return {
    formatted: null,
    street_address: null,
    locality: null,
    region: null,
    postal_code: null,
    country: null,
  };
}

function buildAddressJsonFromAdminBody(body: {
  address_formatted?: string | null;
  address_street_address?: string | null;
  address_locality?: string | null;
  address_region?: string | null;
  address_postal_code?: string | null;
  address_country?: string | null;
}): string | undefined {
  const address = {
    formatted: body.address_formatted ?? null,
    street_address: body.address_street_address ?? null,
    locality: body.address_locality ?? null,
    region: body.address_region ?? null,
    postal_code: body.address_postal_code ?? null,
    country: body.address_country ?? null,
  };
  const hasAddress = Object.values(address).some((value) => value !== null);
  return hasAddress ? JSON.stringify(address) : undefined;
}

function buildCanonicalPiiDeletionPatch(): Record<string, null> {
  return {
    email: null,
    phone_number: null,
    name: null,
    given_name: null,
    family_name: null,
    middle_name: null,
    nickname: null,
    preferred_username: null,
    profile: null,
    picture: null,
    website: null,
    gender: null,
    birthdate: null,
    zoneinfo: null,
    locale: null,
  };
}

/**
 * The canonical profile values (by storage key) that the copy step copies: what develop's
 * handler derived (formatCanonicalAdminUser of the projection) for the stored state this update
 * leaves, read under its lease after its PII write. The projection is read over the PII record at
 * `piiVersion` (null when the record is at another version); the fields U3 has yet to publish
 * are taken as U3 publishes them: a catalog field (and the phone) the record holds is referenced
 * by U3 (its value is the record's), and the phone's flag is the one U3 publishes on its contact
 * (the account's flag, or verified when this update verifies the phone the record holds).
 * Everything else (the email and its flag, the address) is the projection's.
 */
export async function copiedCanonicalProfile(
  core: DatabaseAdapter,
  pii: DatabaseAdapter,
  input: {
    tenantId: string;
    userId: string;
    piiVersion: number;
    verifyPhone: { phone: string | null } | null;
  }
): Promise<Record<string, unknown> | null> {
  const record = await readAccountPiiRecord(pii, input.tenantId, input.userId);
  if (Number(record?.version ?? 0) !== input.piiVersion) return null;
  const projection = await new CanonicalRuntimeUserProjectionRepository(
    core,
    input.tenantId,
    new CanonicalSensitiveValueResolver(pii).withScopedRecord(input.tenantId, input.userId, record)
  ).findByLegacyUserId(input.userId, { includeInactive: true });
  if (!projection) return null;
  const user: Record<string, unknown> = await formatCanonicalAdminUser(core, projection);
  // The fields this update writes (catalog fields, the phone): U3 references the ones the record
  // holds (value as the projection gives it), and leaves the others as read.
  for (const field of PROFILE_STRING_FIELDS.filter((key) => isExistingUserUpdateField(key))) {
    const value = extractSensitiveFieldFromPiiRecord(record, field);
    if (value === null || value === undefined) continue;
    if (typeof value === 'string') user[field] = value;
    else if (typeof value === 'number' || typeof value === 'boolean') user[field] = String(value);
  }
  // The phone's flag as U3 publishes it with the phone's contact: verified when the account's
  // flag (as U1 left it) is set, or when this update verifies the phone the record holds.
  if (record !== null && record.phone_number !== null && record.phone_number !== undefined) {
    const account = await core.queryOne<{ phone_number_verified: number | string }>(
      'SELECT phone_number_verified FROM identity_accounts WHERE tenant_id = ? AND user_id = ?',
      [input.tenantId, input.userId],
      { consistencyClass: 'primary_required' }
    );
    const verifies = input.verifyPhone !== null && record.phone_number === input.verifyPhone.phone;
    user.phone_number_verified = Number(account?.phone_number_verified) === 1 || verifies ? 1 : 0;
  } else {
    // No phone: U3 retires the phone's contact (the projection then has no flag set).
    user.phone_number_verified = 0;
  }
  return user;
}

/**
 * The user's last sign-in as their session state knows it (epoch ms; null when never or when it
 * cannot be read). Every sign-in that starts a session raises it, also the ones that do not
 * rewrite the account row (an email code on tenant storage, an external identity provider), so
 * it is read together with the account's own value and the later of the two is shown.
 */
export async function sessionStoreLastLoginAt(
  env: Env,
  tenantId: string,
  userId: string
): Promise<number | null> {
  try {
    return await getSessionRevocationStore(env, tenantId, userId).getLastLoginAtRpc(
      tenantId,
      userId,
      `account:${userId}`
    );
  } catch {
    // A list or a detail page is still worth showing without it.
    return null;
  }
}

function laterTimestamp(first: number | null, second: number | null): number | null {
  const a = toMilliseconds(first);
  const b = toMilliseconds(second);
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

async function formatCanonicalAdminUser(
  core: DatabaseAdapter,
  projection: CanonicalRuntimeUserProjection,
  sessionLastLoginAt: number | null = null
) {
  const lifecycle =
    projection.account_type === 'user'
      ? await new GuestLifecycleRepository(core, projection.tenant_id).get(projection.id)
      : null;
  const address = addressPartsFromProjection(projection);
  const createdAt = Date.parse(projection.created_at);
  const updatedAt = Date.parse(projection.updated_at);
  const lastLoginAt = laterTimestamp(projection.last_login_at ?? null, sessionLastLoginAt);
  return {
    id: projection.id,
    tenant_id: projection.tenant_id,
    email: projection.email,
    name: projection.name,
    given_name: projection.given_name,
    family_name: projection.family_name,
    nickname: projection.nickname,
    middle_name: projection.middle_name,
    profile: projection.profile,
    preferred_username: projection.preferred_username,
    picture: projection.picture,
    phone_number: projection.phone_number,
    website: projection.website,
    gender: projection.gender,
    birthdate: projection.birthdate,
    locale: projection.locale,
    zoneinfo: projection.zoneinfo,
    address_formatted: address.formatted,
    address_street_address: address.street_address,
    address_locality: address.locality,
    address_region: address.region,
    address_postal_code: address.postal_code,
    address_country: address.country,
    declared_residence: null,
    pii_class: 'PROFILE',
    email_verified: projection.email_verified,
    phone_number_verified: projection.phone_number_verified,
    user_type: userTypeFromAccountType(projection.account_type),
    ...(projection.account_type === 'user'
      ? {
          registration_state: resolveAccountRegistrationState(
            projection.registration_state,
            lifecycle?.phase
          ),
        }
      : {}),
    is_active: projection.active,
    pii_partition: 'default',
    pii_status: projection.status === 'deleted' ? 'deleted' : 'active',
    created_at: Number.isFinite(createdAt) ? createdAt : null,
    updated_at: Number.isFinite(updatedAt) ? updatedAt : null,
    last_login_at: toMilliseconds(lastLoginAt),
    status: projection.status,
    suspended_at: toMilliseconds(projection.suspended_at),
    suspended_until: toMilliseconds(projection.suspended_until),
    locked_at: toMilliseconds(projection.locked_at),
    locked_until: toMilliseconds(projection.locked_until),
    lifecycle_state: projection.lifecycle_state,
  };
}

const ADMIN_RUNTIME_PII_FIELDS = {
  email: true,
  phone_number: true,
  name: true,
  given_name: true,
  family_name: true,
  nickname: true,
  preferred_username: true,
  picture: true,
} as const;

async function mapAdminUsersConcurrent<T, R>(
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
  await Promise.all(workers);
  return results;
}

function accountRouteAdapter(
  env: Env,
  bindingRef: string,
  partition: 'core' | 'pii'
): DatabaseAdapter {
  const source = accountStoreResolverFromEnv(env).byBindingRef(bindingRef);
  if (!isDatabaseSource(source)) throw new Error('admin_user_route_binding_unavailable');
  return ensureDatabaseAdapter(source, `admin-user-${partition}`);
}

/** Accounts an administrator may open; accounts being deleted or deleted are never shown. */
const ADMIN_VISIBLE_LIFECYCLE_STATES: ReadonlySet<string> = new Set([
  'active',
  'deprovisioned',
  'suspended',
  'locked',
]);

async function projectCrossShardAdminUser(
  env: Env,
  tenantId: string,
  item: CrossShardAccountListItem
) {
  return projectRoutedAdminUser(
    env,
    accountRouteAdapter(env, item.coreBindingRef, 'core'),
    accountRouteAdapter(env, item.piiBindingRef, 'pii'),
    tenantId,
    item
  );
}

/** A routed account's admin user object, read from the account's own Core and PII stores. */
async function projectRoutedAdminUser(
  env: Env,
  core: DatabaseAdapter,
  pii: DatabaseAdapter,
  tenantId: string,
  item: Pick<CrossShardAccountListItem, 'id' | 'legacyUserId'>
) {
  const projection = await new CanonicalRuntimeUserProjectionRepository(
    core,
    tenantId,
    new CanonicalSensitiveValueResolver(pii)
  ).findByAccountId(item.id, { includeInactive: true });
  if (!projection || projection.id !== item.legacyUserId || projection.tenant_id !== tenantId) {
    throw new Error('admin_user_route_projection_invalid');
  }
  // includeInactive lifts every lifecycle filter. The route search already left out accounts being
  // deleted, but one may have started since, before its PII is erased: re-check what was read.
  if (!ADMIN_VISIBLE_LIFECYCLE_STATES.has(projection.lifecycle_state)) {
    throw new Error('admin_user_route_projection_invalid');
  }
  return formatCanonicalAdminUser(
    core,
    projection,
    await sessionStoreLastLoginAt(env, tenantId, projection.id)
  );
}

async function crossShardAdminUsersList(
  c: Context<{ Bindings: Env }>,
  input: {
    tenantId: string;
    limit: number;
    cursor?: string;
    search?: string;
    verified?: string;
    piiStatus?: string;
    lifecycleState?: string;
  },
  accessLog: PiiAccessLog
) {
  const search = input.search ?? '';
  const exactSearch = search !== '';
  const page = exactSearch
    ? {
        items: await new CrossShardAccountExactSearchService(c.env).find({
          tenantId: input.tenantId,
          identifier: search,
          // A user is found whatever its state, so a suspended or locked user can be restored. An
          // email goes through the Lookup index like any other search: restricting an account
          // leaves its Lookup route in place, and the destination check below the route is what
          // decides which states count, so `admin_view` is all it takes.
          purpose: 'admin_view' as const,
        }),
        nextCursor: null,
      }
    : await new CrossShardAccountListService(c.env, () => Math.floor(Date.now() / 1000)).list({
        tenantId: input.tenantId,
        limit: input.limit,
        cursor: input.cursor,
        accountType: 'user',
        includeRestricted: true,
      });
  const projected = await mapAdminUsersConcurrent(page.items, 4, async (item) => ({
    item,
    user: await projectCrossShardAdminUser(c.env, input.tenantId, item),
  }));
  const returned = exactSearch
    ? projected.filter(
        ({ user }) =>
          (input.verified === undefined ||
            Boolean(user.email_verified) === (input.verified === 'true')) &&
          (input.piiStatus === undefined || input.piiStatus === user.pii_status) &&
          (input.lifecycleState === undefined || user.lifecycle_state === input.lifecycleState)
      )
    : projected;
  for (const { item, user } of returned) {
    noteAdminPiiRead(
      accessLog,
      {
        key: item.piiBindingRef,
        adapter: accountRouteAdapter(c.env, item.piiBindingRef, 'pii'),
      },
      user.id,
      user,
      ADMIN_USER_PII_FIELDS
    );
  }
  const users = returned.map(({ user }) => user);
  return {
    users,
    pagination: {
      mode: exactSearch ? ('exact' as const) : ('cursor' as const),
      limit: input.limit,
      nextCursor: page.nextCursor,
      hasNext: page.nextCursor !== null,
    },
  };
}

/**
 * The routed users list through the runtime's account directory port (a runtime without the
 * Cloudflare registry). The same response, filters and PII read records as the cross-shard list;
 * the stores come from the port instead of request-visible bindings.
 */
async function runtimeDirectoryAdminUsersList(
  c: Context<{ Bindings: Env }>,
  directory: RuntimeAccountDirectoryReadPort,
  input: {
    tenantId: string;
    limit: number;
    cursor?: string;
    search?: string;
    verified?: string;
    piiStatus?: string;
    lifecycleState?: string;
  },
  accessLog: PiiAccessLog
) {
  const search = input.search ?? '';
  const exactSearch = search !== '';
  const page = exactSearch
    ? {
        entries: await findRuntimeDirectoryAdminUser(directory, {
          tenantId: input.tenantId,
          identifier: search,
        }),
        nextCursor: null,
      }
    : await listRuntimeDirectoryAdminUsers(directory, {
        tenantId: input.tenantId,
        limit: input.limit,
        cursor: input.cursor,
        secret: c.env.LOGGING_CURSOR_HMAC_SECRET,
        now: Math.floor(Date.now() / 1000),
      });
  const projected = await mapAdminUsersConcurrent(page.entries, 4, async (entry) => {
    const pii = ensureDatabaseAdapter(entry.piiDb, 'admin-user-pii');
    return {
      entry,
      pii,
      user: await projectRoutedAdminUser(
        c.env,
        ensureDatabaseAdapter(entry.coreDb, 'admin-user-core'),
        pii,
        input.tenantId,
        entry
      ),
    };
  });
  const returned = exactSearch
    ? projected.filter(
        ({ user }) =>
          (input.verified === undefined ||
            Boolean(user.email_verified) === (input.verified === 'true')) &&
          (input.piiStatus === undefined || input.piiStatus === user.pii_status) &&
          (input.lifecycleState === undefined || user.lifecycle_state === input.lifecycleState)
      )
    : projected;
  for (const { entry, pii, user } of returned) {
    noteAdminPiiRead(
      accessLog,
      { key: entry.piiBindingRef, adapter: pii },
      user.id,
      user,
      ADMIN_USER_PII_FIELDS
    );
  }
  return {
    users: returned.map(({ user }) => user),
    pagination: {
      mode: exactSearch ? ('exact' as const) : ('cursor' as const),
      limit: input.limit,
      nextCursor: page.nextCursor,
      hasNext: page.nextCursor !== null,
    },
  };
}

function parseAdminUsersPositiveInteger(
  value: string | undefined,
  fallback: number,
  maximum: number
): number | null {
  const candidate = value ?? String(fallback);
  if (!/^\d+$/u.test(candidate)) return null;
  const parsed = Number(candidate);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= maximum ? parsed : null;
}

function isInvalidCrossShardCursorError(error: Error): boolean {
  return new Set([
    'invalid_cross_shard_cursor',
    'unsupported_cross_shard_cursor_version',
    'cross_shard_cursor_tenant_mismatch',
    'cross_shard_cursor_query_mismatch',
    'cross_shard_cursor_expired',
    'invalid_cross_shard_cursor_time',
    'invalid_cross_shard_cursor_count',
    'invalid_shard_cursor',
    'duplicate_cursor_shard',
  ]).has(error.message);
}

async function maybeDeleteCanonicalRuntimeUserForAdmin(
  c: Context<{ Bindings: Env }>,
  coreAdapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<void> {
  await createCanonicalRuntimeUserWriter(c, coreAdapter, tenantId).deleteRuntimeUser(userId);
}

/**
 * Get admin statistics.
 * GET /admin/stats
 */
export async function adminStatsHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const todayStart = new Date().setHours(0, 0, 0, 0);

    type RecentActivity = {
      type: string;
      userId: string;
      email: string | null;
      name: string | null;
      timestamp: number;
    };

    const [totalClientsResult, recentClients] = await Promise.all([
      authCtx.coreAdapter.queryOne<{ count: number }>(
        'SELECT COUNT(*) as count FROM oauth_clients WHERE tenant_id = ?',
        [tenantId]
      ),
      authCtx.coreAdapter.query<{
        client_id: string;
        client_name: string;
        created_at: number;
      }>(
        `SELECT client_id, client_name, created_at
           FROM oauth_clients
          WHERE tenant_id = ?
          ORDER BY created_at DESC, client_id DESC
          LIMIT 10`,
        [tenantId]
      ),
    ]);

    let dashboardStats: {
      activeUsers: number;
      totalUsers: number;
      newUsersToday: number;
      loginsToday: number;
    };
    let userActivity: RecentActivity[];

    if (usesTenantD1Storage(c)) {
      const accountService = new CrossShardAccountListService(c.env, () =>
        Math.floor(Date.now() / 1000)
      );
      const [shardedStats, recentRegistrations, recentLogins] = await Promise.all([
        accountService.dashboardStats({
          tenantId,
          activeSince: thirtyDaysAgo,
          todayStart,
        }),
        accountService.list({ tenantId, limit: 10, accountType: 'user' }),
        accountService.recentLogins({ tenantId, limit: 10 }),
      ]);
      dashboardStats = shardedStats;
      const [registrationUsers, loginUsers] = await Promise.all([
        mapAdminUsersConcurrent(recentRegistrations.items, 4, (item) =>
          projectCrossShardAdminUser(c.env, tenantId, item)
        ),
        mapAdminUsersConcurrent(recentLogins, 4, (login) =>
          projectCrossShardAdminUser(c.env, tenantId, login.account)
        ),
      ]);
      userActivity = [
        ...recentRegistrations.items.map((item, index) => ({
          type: 'user_registration',
          userId: item.legacyUserId,
          email: registrationUsers[index].email,
          name: registrationUsers[index].name,
          timestamp: item.createdAt,
        })),
        ...recentLogins.map((login, index) => ({
          type: 'login',
          userId: login.account.legacyUserId,
          email: loginUsers[index].email,
          name: loginUsers[index].name,
          timestamp: login.timestamp,
        })),
      ];
    } else {
      const projectionRepository = createCanonicalRuntimeUserProjectionRepository(
        c,
        authCtx.coreAdapter,
        tenantId
      );
      if (!projectionRepository) {
        return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
      }
      const [accountStats, recentRegistrations, recentLogins] = await Promise.all([
        authCtx.coreAdapter.queryOne<{
          total_users: number;
          new_users_today: number;
          active_users: number;
          logins_today: number;
        }>(
          `SELECT COUNT(*) AS total_users,
                  COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0)
                    AS new_users_today,
                  COALESCE(SUM(CASE WHEN CAST(json_extract(
                    CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
                    '$.last_login_at'
                  ) AS INTEGER) >= ? THEN 1 ELSE 0 END), 0) AS active_users,
                  COALESCE(SUM(CASE WHEN CAST(json_extract(
                    CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
                    '$.last_login_at'
                  ) AS INTEGER) >= ? THEN 1 ELSE 0 END), 0) AS logins_today
             FROM identity_accounts
            WHERE tenant_id = ?
              AND account_type = 'user'
              AND lifecycle_state = 'active'`,
          [todayStart, thirtyDaysAgo, todayStart, tenantId]
        ),
        authCtx.coreAdapter.query<{ id: string; created_at: number }>(
          `SELECT user_id as id, created_at
             FROM identity_accounts
            WHERE tenant_id = ?
              AND account_type = 'user'
              AND lifecycle_state = 'active'
              AND user_id IS NOT NULL
            ORDER BY created_at DESC, id DESC
            LIMIT 10`,
          [tenantId]
        ),
        authCtx.coreAdapter.query<{ id: string; created_at: number }>(
          `SELECT user_id as id,
                  CAST(json_extract(metadata_json, '$.last_login_at') AS INTEGER) AS created_at
             FROM identity_accounts
            WHERE tenant_id = ?
              AND account_type = 'user'
              AND lifecycle_state = 'active'
              AND user_id IS NOT NULL
              AND json_valid(metadata_json)
              AND json_type(metadata_json, '$.last_login_at') IN ('integer', 'real')
            ORDER BY created_at DESC, id DESC
            LIMIT 10`,
          [tenantId]
        ),
      ]);
      dashboardStats = {
        activeUsers: Number(accountStats?.active_users ?? 0),
        totalUsers: Number(accountStats?.total_users ?? 0),
        newUsersToday: Number(accountStats?.new_users_today ?? 0),
        loginsToday: Number(accountStats?.logins_today ?? 0),
      };
      const ids = [...new Set([...recentRegistrations, ...recentLogins].map((row) => row.id))];
      const projections = new Map(
        await Promise.all(
          ids.map(async (id) => [id, await projectionRepository.findByLegacyUserId(id)] as const)
        )
      );
      userActivity = [
        ...recentRegistrations.map((user) => ({
          type: 'user_registration',
          userId: user.id,
          email: projections.get(user.id)?.email ?? null,
          name: projections.get(user.id)?.name ?? null,
          timestamp: toMilliseconds(user.created_at) ?? 0,
        })),
        ...recentLogins.map((login) => ({
          type: 'login',
          userId: login.id,
          email: projections.get(login.id)?.email ?? null,
          name: projections.get(login.id)?.name ?? null,
          timestamp: toMilliseconds(login.created_at) ?? 0,
        })),
      ];
    }

    const recentActivity = [
      ...userActivity,
      ...recentClients.flatMap<RecentActivity>((client) => {
        const timestamp = toMilliseconds(client.created_at);
        return typeof client.client_id === 'string' &&
          typeof client.client_name === 'string' &&
          timestamp !== null
          ? [
              {
                type: 'client_registration',
                userId: client.client_id,
                email: null,
                name: client.client_name,
                timestamp,
              },
            ]
          : [];
      }),
    ]
      .sort(
        (left, right) => right.timestamp - left.timestamp || left.userId.localeCompare(right.userId)
      )
      .slice(0, 10);

    const piiStatusCounts = {
      none: 0,
      pending: 0,
      active: dashboardStats.totalUsers,
      failed: 0,
      deleted: 0,
    };

    return c.json({
      stats: {
        activeUsers: dashboardStats.activeUsers,
        totalUsers: dashboardStats.totalUsers,
        registeredClients: Number(totalClientsResult?.count ?? 0),
        newUsersToday: dashboardStats.newUsersToday,
        loginsToday: dashboardStats.loginsToday,
        piiHealth: {
          statusCounts: piiStatusCounts,
          repairNeeded: piiStatusCounts.pending + piiStatusCounts.failed,
          partialPIIUsers: piiStatusCounts.pending + piiStatusCounts.failed,
        },
      },
      recentActivity,
    });
  } catch (error) {
    logSanitizedError('Admin stats error', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Get paginated list of users.
 * GET /admin/users
 */
export async function adminUsersListHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const page = parseAdminUsersPositiveInteger(c.req.query('page'), 1, Number.MAX_SAFE_INTEGER);
    const limit = parseAdminUsersPositiveInteger(c.req.query('limit'), 20, 100);
    if (page === null || limit === null) {
      return c.json(
        {
          error: 'invalid_pagination',
          error_description: 'page and limit must be positive integers within their bounds',
        },
        400
      );
    }
    const search = c.req.query('search') || '';
    const verified = c.req.query('verified');
    const piiStatus = c.req.query('pii_status');
    const lifecycleState = c.req.query('lifecycle_state');
    const cursor = c.req.query('cursor');
    const accessLog = createAdminPiiAccessLog(c, tenantId, 'admin.users.list');
    if (usesTenantD1Storage(c)) {
      if (
        !search &&
        (verified !== undefined || piiStatus !== undefined || lifecycleState !== undefined)
      ) {
        return c.json(
          {
            error: 'unsupported_sharded_user_filter',
            error_description: 'Use exact identifier search for sharded user storage',
          },
          400
        );
      }
      const listInput = {
        tenantId,
        limit,
        cursor,
        search,
        verified,
        piiStatus,
        lifecycleState,
      };
      // A runtime that supplies its own account directory is read through it; otherwise the
      // registry-backed cross-shard listing, unchanged.
      const directory = c.env.RUNTIME_DATA_PORTS?.accountDirectory;
      const body = directory
        ? await runtimeDirectoryAdminUsersList(c, directory, listInput, accessLog)
        : await crossShardAdminUsersList(c, listInput, accessLog);
      scheduleAdminPiiAccessLog(c, accessLog, tenantId);
      return c.json(body);
    }
    const offset = (page - 1) * limit;
    const projectionRepository = createCanonicalRuntimeUserProjectionRepository(
      c,
      authCtx.coreAdapter,
      tenantId
    );
    if (!projectionRepository) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    const [accountRows] = await Promise.all([
      authCtx.coreAdapter.query<{ user_id: string }>(
        `SELECT user_id
           FROM identity_accounts
          WHERE tenant_id = ?
            AND user_id IS NOT NULL
            AND lifecycle_state = 'active'
          ORDER BY created_at DESC`,
        [tenantId]
      ),
    ]);
    const projections: CanonicalRuntimeUserProjection[] = [];
    for (const row of accountRows) {
      const projection = await projectionRepository.findByLegacyUserId(row.user_id);
      if (projection) {
        projections.push(projection);
      }
    }

    const escapedSearch = search ? escapeLikePattern(search).toLowerCase() : '';
    const filteredUsers = projections.filter((projection) => {
      if (search) {
        const haystack = [projection.email, projection.name, projection.preferred_username]
          .filter(Boolean)
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(escapedSearch.replace(/\\/g, ''))) {
          return false;
        }
      }
      if (verified !== undefined && Boolean(projection.email_verified) !== (verified === 'true')) {
        return false;
      }
      if (piiStatus !== undefined && piiStatus !== (projection.active ? 'active' : 'deleted')) {
        return false;
      }
      if (
        lifecycleState !== undefined &&
        VALID_USER_LIFECYCLE_STATES.has(lifecycleState) &&
        projection.lifecycle_state !== lifecycleState
      ) {
        return false;
      }
      return true;
    });

    const total = filteredUsers.length;
    const totalPages = Math.ceil(total / limit);
    // The session state is asked only for the rows of this page, a few at a time.
    const formattedUsers = await mapAdminUsersConcurrent(
      filteredUsers.slice(offset, offset + limit),
      4,
      async (projection) =>
        formatCanonicalAdminUser(
          authCtx.coreAdapter,
          projection,
          await sessionStoreLastLoginAt(c.env, tenantId, projection.id)
        )
    );

    const piiAdapter = resolveAdminPiiAdapter(c, tenantId);
    if (piiAdapter) {
      const store = requestPiiStore(c, piiAdapter);
      for (const user of formattedUsers) {
        noteAdminPiiRead(accessLog, store, user.id, user, ADMIN_USER_PII_FIELDS);
      }
      scheduleAdminPiiAccessLog(c, accessLog, tenantId);
    }

    return c.json({
      users: formattedUsers,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'cursor_stale') {
      return c.json(
        {
          error: 'cursor_stale',
          error_description: 'The account shard set changed; restart pagination',
        },
        409
      );
    }
    if (error instanceof Error && isInvalidCrossShardCursorError(error)) {
      return c.json(
        { error: 'invalid_cursor', error_description: 'The pagination cursor is invalid' },
        400
      );
    }
    if (error instanceof Error && error.message === 'invalid_cross_shard_account_search') {
      return c.json(
        { error: 'invalid_search', error_description: 'The exact identifier search is invalid' },
        400
      );
    }
    if (
      error instanceof Error &&
      (error.message === 'lookup_route_binding_generation_stale' ||
        error.message === 'lookup_route_binding_unavailable')
    ) {
      c.header('Retry-After', '5');
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'The tenant runtime route is refreshing; retry shortly',
        },
        503
      );
    }
    logSanitizedError('Admin users list error', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * A suspended or locked user has no authentication route, so its request account context cannot be
 * resolved. Read the account through its admin-view route instead, so an administrator can still
 * open the user to restore it. Credentials and custom fields are not read for such a user.
 */
async function adminRestrictedUserDetail(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  userId: string
) {
  const matches = await new CrossShardAccountExactSearchService(c.env).find({
    tenantId,
    identifier: userId,
    indexKind: 'account_id',
    purpose: 'admin_view',
  });
  const item = matches[0];
  if (matches.length !== 1 || !item || item.tenantId !== tenantId || item.legacyUserId !== userId) {
    return c.json(
      { error: 'not_found', error_description: 'The requested resource was not found' },
      404
    );
  }
  let user: Awaited<ReturnType<typeof projectCrossShardAdminUser>>;
  try {
    user = await projectCrossShardAdminUser(c.env, tenantId, item);
  } catch (error) {
    // Deletion began after the route search: the user is no longer visible.
    if (error instanceof Error && error.message === 'admin_user_route_projection_invalid') {
      return c.json(
        { error: 'not_found', error_description: 'The requested resource was not found' },
        404
      );
    }
    throw error;
  }
  const accessLog = createAdminPiiAccessLog(c, tenantId, 'admin.users.get');
  noteAdminPiiRead(
    accessLog,
    { key: item.piiBindingRef, adapter: accountRouteAdapter(c.env, item.piiBindingRef, 'pii') },
    user.id,
    user,
    ADMIN_USER_PII_FIELDS
  );
  scheduleAdminPiiAccessLog(c, accessLog, tenantId);
  return c.json({
    user,
    passkeys: [],
    totp_credentials: [],
    missing_required_fields: [],
    customFields: [],
    restricted: true,
  });
}

/**
 * Get user details by ID.
 * GET /admin/users/:id
 */
export async function adminUserGetHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = c.req.param('id')!;
    const tenantId = getTenantIdFromContext(c);
    const tenantD1 = usesTenantD1Storage(c);
    if (tenantD1) {
      try {
        await resolveAccountDataContextFromHono(c, userId);
      } catch (error) {
        if (!isInactiveAccountRouteError(error)) throw error;
        return await adminRestrictedUserDetail(c, tenantId, userId);
      }
    }
    const authCtx = tenantD1
      ? createAccountAuthContextFromHono(c, tenantId)
      : createAuthContextFromHono(c, tenantId);
    const projectionRepository = createCanonicalRuntimeUserProjectionRepository(
      c,
      authCtx.coreAdapter,
      tenantId
    );
    if (!projectionRepository) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    const projection = await projectionRepository.findByLegacyUserId(userId, {
      includeInactive: true,
    });

    if (!projection) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    const [passkeys, totpCredentials, latestSession] = await Promise.all([
      authCtx.repositories.passkey.findByUserId(userId),
      authCtx.repositories.totp.findByUserId(userId),
      sessionStoreLastLoginAt(c.env, tenantId, userId),
    ]);
    const customClaimSources = tenantD1
      ? await resolveCustomClaimRuntimeSourcesFromHono(c, tenantId)
      : await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId);
    if (!customClaimSources.nonPiiDb || !customClaimSources.piiDb) {
      throw new Error('admin_user_custom_claim_sources_required');
    }
    const customFieldsRow = await ensureDatabaseAdapter(
      customClaimSources.nonPiiDb,
      'admin-user-get-custom-fields'
    ).queryOne<{ custom_fields_json: string | null }>(
      'SELECT custom_fields_json FROM identity_accounts WHERE tenant_id = ? AND user_id = ? LIMIT 1',
      [tenantId, userId]
    );
    const customFields = toStoredUserCustomFieldRows(customFieldsRow?.custom_fields_json);

    const requiredViolations = await getRequiredCustomClaimViolationStatuses({
      db: customClaimSources.nonPiiDb,
      schemaDb: customClaimSources.schemaDb,
      stateDb: authCtx.coreAdapter,
      dbPii: customClaimSources.piiDb,
      cache: c.env.SETTINGS || null,
      tenantId,
      userIds: [userId],
      syncLifecycleState: false,
    });
    const missingRequiredFields = requiredViolations.users[0]?.missingRequiredFields ?? [];

    const formattedUser = await formatCanonicalAdminUser(
      authCtx.coreAdapter,
      projection,
      latestSession
    );

    const formattedPasskeys = passkeys.map((p) => ({
      id: p.id,
      credential_id: p.credential_id,
      device_name: p.device_name,
      aaguid: p.aaguid ?? null,
      provider: resolveAaguidAuthenticator(p.aaguid),
      created_at: toMilliseconds(p.created_at),
      last_used_at: toMilliseconds(p.last_used_at),
    }));
    const formattedTotpCredentials = totpCredentials.map((credential) => ({
      id: credential.id,
      label: credential.label,
      algorithm: credential.algorithm,
      digits: credential.digits,
      period: credential.period,
      window: credential.window,
      status: credential.status,
      created_at: toMilliseconds(credential.created_at),
      activated_at: toMilliseconds(credential.activated_at),
      last_used_at: toMilliseconds(credential.last_used_at),
    }));

    const piiAdapter = resolveAdminPiiAdapter(c, tenantId);
    if (piiAdapter) {
      const accessLog = createAdminPiiAccessLog(c, tenantId, 'admin.users.get');
      noteAdminPiiRead(
        accessLog,
        requestPiiStore(c, piiAdapter),
        formattedUser.id,
        formattedUser,
        ADMIN_USER_PII_FIELDS
      );
      scheduleAdminPiiAccessLog(c, accessLog, tenantId);
    }

    return c.json({
      user: formattedUser,
      passkeys: formattedPasskeys,
      totp_credentials: formattedTotpCredentials,
      missing_required_fields: missingRequiredFields.map((field) => ({
        field_key: field.fieldKey,
        label: field.label,
        field_type: field.fieldType,
      })),
      customFields,
    });
  } catch (error) {
    logSanitizedError('Admin user get error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to retrieve user',
      },
      500
    );
  }
}

/** Schema and current values for a user editor; guarded by admin:users:write. */
export async function adminUserProfileHandler(c: Context<{ Bindings: Env }>) {
  c.header('Cache-Control', 'no-store');
  try {
    const tenantId = getTenantIdFromContext(c);
    const userId = c.req.param('id')!;
    const sources = await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId, {
      accountId: userId,
    });
    if (!sources.nonPiiDb || !sources.piiDb) throw new Error('admin_user_profile_sources_required');
    const core = ensureDatabaseAdapter(sources.nonPiiDb, 'admin-profile-core');
    const pii = ensureDatabaseAdapter(sources.piiDb, 'admin-profile-pii');
    const projection = await new CanonicalRuntimeUserProjectionRepository(
      core,
      tenantId,
      new CanonicalSensitiveValueResolver(pii)
    ).findByLegacyUserId(userId, { includeInactive: true });
    if (!projection)
      return c.json({ error: 'not_found', error_description: 'User was not found' }, 404);
    if (projection.status === 'deleted') {
      return c.json(
        { error: 'access_denied', error_description: 'Personal data has been deleted' },
        403
      );
    }
    const user = await formatCanonicalAdminUser(core, projection);
    const profile = await readAdminUserProfile({
      schemaDb: sources.schemaDb,
      core,
      pii,
      tenantId,
      userId,
      user,
    });
    const accessLog = createAdminPiiAccessLog(c, tenantId, 'admin.users.profile');
    noteAdminPiiRead(
      accessLog,
      requestPiiStore(c, pii),
      userId,
      Object.fromEntries(profile.fields.map((field) => [field.field_key, field.value])),
      profile.fields.filter((field) => field.is_pii).map((field) => field.field_key)
    );
    scheduleAdminPiiAccessLog(c, accessLog, tenantId);
    return c.json(profile);
  } catch (error) {
    const notFound = accountRouteNotFoundResponse(c, error);
    if (notFound) return notFound;
    logSanitizedError('Admin user profile read failed', error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to retrieve the profile schema' },
      500
    );
  }
}

/**
 * Reset user TOTP credentials.
 * POST /admin/users/:id/totp/reset
 */
export async function adminUserTotpResetHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = c.req.param('id')!;
    const tenantId = getTenantIdFromContext(c);
    // The user and its TOTP credentials live in the account's databases; the tenant metadata
    // database does not hold them once accounts are routed.
    await resolveAccountDataContextFromHono(c, userId);
    const authCtx = createAccountAuthContextFromHono(c, tenantId);
    const projectionRepository = createCanonicalRuntimeUserProjectionRepository(
      c,
      authCtx.coreAdapter,
      tenantId
    );
    if (!projectionRepository) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    const projection = await projectionRepository.findByLegacyUserId(userId, {
      includeInactive: true,
    });
    if (!projection) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    const deleted = await authCtx.repositories.totp.deleteByUserId(userId);
    await recordAdminOperationAudit(c, {
      action: 'admin.user.totp.reset',
      resourceType: 'user',
      resourceId: userId,
      metadata: { deleted },
      severity: 'warning',
      endUser: { userId: userId },
    });

    return c.json({ ok: true, deleted });
  } catch (error) {
    const notFoundResponse = accountRouteNotFoundResponse(c, error);
    if (notFoundResponse) return notFoundResponse;
    logSanitizedError('Admin user TOTP reset error', error);
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Create a new user.
 * POST /admin/users
 */
export async function adminUserCreateHandler(c: Context<{ Bindings: Env }>) {
  try {
    const body = await c.req.json<{
      email: string;
      name?: string;
      given_name?: string;
      family_name?: string;
      nickname?: string;
      preferred_username?: string;
      picture?: string;
      email_verified?: boolean;
      phone_number?: string;
      phone_number_verified?: boolean;
      user_type?: string;
      [key: string]: string | boolean | number | null | undefined;
    }>();

    const {
      email,
      name,
      given_name,
      family_name,
      nickname,
      preferred_username,
      picture,
      email_verified,
      phone_number,
      phone_number_verified,
      user_type,
    } = body;
    if (body.registration_state !== undefined) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'registration_state is read-only; use the account upgrade flow',
        },
        400
      );
    }
    if (body.user_type === 'anonymous') {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Guest accounts must be created through the guest login flow',
        },
        400
      );
    }
    const customFieldInput = extractCustomClaimInput(body, ADMIN_USER_CREATE_RESERVED_FIELDS);

    const emailValidation = normalizeAdminEmailInput(email);
    if (!emailValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: emailValidation.error,
        },
        400
      );
    }
    const normalizedEmail = emailValidation.value;

    const idempotencyKey = c.req.header('Idempotency-Key')?.trim();
    if (
      !idempotencyKey ||
      idempotencyKey.length < 8 ||
      idempotencyKey.length > 128 ||
      // eslint-disable-next-line no-control-regex -- reject header control bytes before persistence
      /[\x00-\x1f\x7f]/u.test(idempotencyKey)
    ) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'A valid Idempotency-Key header is required',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);
    const adminAuth = getAdminAuth(c);
    const actorId = adminAuth?.actorId ?? adminAuth?.userId;
    if (!actorId) {
      return c.json(
        {
          error: 'access_denied',
          error_description: 'Administrator authentication context is required',
        },
        403
      );
    }
    const customClaimSources = await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId);
    const authCtx = createAuthContextFromHono(c, tenantId);

    // A new account has no Lookup route (and therefore no account data context) yet. The fixed
    // bootstrap PII binding still proves that PII storage is configured; Control allocates the
    // account's authoritative D1 targets below.
    const hasInitialPiiTarget =
      customClaimSources.piiDb !== null ||
      hasPIIDatabase(c) ||
      c.env.DB_PII !== undefined ||
      c.env.ACCOUNT_STORES !== undefined;
    if (!hasInitialPiiTarget) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    const customFieldValidation = await validateCustomClaimWrite({
      db: customClaimSources.schemaDb,
      dbPii: customClaimSources.schemaDb,
      schemaDb: customClaimSources.schemaDb,
      tenantId,
      submitted: customFieldInput,
      requireCompleteRecord: true,
    });

    if (!customFieldValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: customFieldValidation.error,
          missing_required_fields: customFieldValidation.missingRequiredFields?.map((field) => ({
            field_key: field.fieldKey,
            label: field.label,
            field_type: field.fieldType,
          })),
        },
        400
      );
    }

    // The tenant's default IAL for accounts the organisation creates (recorded as evidence with
    // the account). Not knowing it, the account is not created: it would lack the evidence.
    let initialAssurance: InitialAssuranceEvidence | null;
    try {
      initialAssurance = await resolveTenantPolicyInitialAssurance(c.env, tenantId);
    } catch (error) {
      if (!(error instanceof DefaultIALUnavailableError)) throw error;
      logSanitizedError(
        'Default IAL could not be read for an administrator-created account',
        error
      );
      c.header('Retry-After', '5');
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'The default identity assurance level is unavailable; try again',
        },
        503
      );
    }

    const requestHash = await hashAccountCreationRequest({
      ...body,
      email: normalizedEmail,
    });
    const operationRepository = new AccountCreationOperationRepository(authCtx.coreAdapter);
    // A re-send of a creation that was refused with a conflict (the address reserved, or found
    // deleted after the reservation) goes straight to the producer, which repeats its rollback
    // and answers the same 409. Every other request is checked first, as before.
    const [previous] = await operationRepository.findByIdempotencyKeys({
      tenantId,
      actorId,
      idempotencyKeys: [idempotencyKey],
    });
    const resendsConflict =
      previous !== undefined &&
      previous.status === 'blocked' &&
      previous.requestHash === requestHash &&
      previous.publication !== null &&
      (previous.lastErrorCode === ACCOUNT_CREATION_REREGISTRATION_BLOCKED ||
        previous.lastErrorCode === 'directory_identifier_reservation_conflict');

    // An address of an account deleted within the retention period, where the tenant blocks
    // re-registration: refused as an address already in use is, without saying it was deleted.
    const registration = resendsConflict
      ? 'allowed'
      : await checkEmailRegistration(c.env, {
          tenantId,
          email: normalizedEmail,
        });
    if (registration === 'unavailable') {
      c.header('Retry-After', '5');
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'Account creation is temporarily unavailable; try again',
        },
        503
      );
    }
    if (registration === 'blocked') {
      return c.json(
        {
          error: 'conflict',
          error_description: 'Unable to create user with the provided information',
        },
        409
      );
    }

    const candidateUserId = await generateUserIdFromSettings(c.env, tenantId, c.env);
    const result = await executeDurableInitialAccountDirectoryWrite(
      c.env,
      {
        tenantId,
        actorId,
        idempotencyKey,
        requestHash,
        candidateOperationId: `account-create-${crypto.randomUUID()}`,
        candidateUserId,
        email: normalizedEmail,
        residencyPolicyId: c.env.DEFAULT_RESIDENCY_PROFILE_ID ?? 'builtin:residency:default',
        residencyPartition: 'default',
      },
      {
        operationRepository,
        // The address again, once this operation holds its claims (a deletion may have released
        // it since the check above).
        recheckRegistrationAfterReservation: () =>
          checkEmailRegistration(c.env, { tenantId, email: normalizedEmail }),
        async writeAuthoritative(context) {
          const { userId } = await writeCanonicalAccountAuthoritative({
            publication: context.publication,
            tenantCoreUsers: context.tenantCoreUsers,
            tenantPii: context.tenantPii,
            runtimeUser: {
              active: true,
              emailVerified: email_verified ?? false,
              phoneNumberVerified: phone_number_verified ?? false,
              userType: typeof user_type === 'string' ? user_type : 'end_user',
              displayName: name ?? preferred_username ?? normalizedEmail,
              sourceRef: 'admin:/users',
              piiFields: ADMIN_RUNTIME_PII_FIELDS,
              sensitiveValues: {
                email: normalizedEmail,
                phone_number: phone_number ?? null,
                name: name ?? null,
                given_name: given_name ?? null,
                family_name: family_name ?? null,
                nickname: nickname ?? null,
                preferred_username: preferred_username ?? null,
                picture: picture ?? null,
              },
            },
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
          await syncUserLifecycleState({
            db: context.tenantCoreUsers,
            dbPii: context.tenantPii,
            schemaDb: customClaimSources.schemaDb,
            stateDb: context.tenantCoreUsers,
            tenantId,
            userId,
            accountAuthenticationEnv: c.env,
            lifecycleAudit: await accountLifecycleAuditFromContext(c, 'user.lifecycle_changed'),
          });
        },
      }
    );

    if (result.delivery.status === 202) {
      await recordAdminOperationAudit(c, {
        action: 'user.creation.pending',
        resourceType: 'user',
        resourceId: result.operation.userId,
        metadata: {
          operation_id: result.operation.operationId,
        },
        endUser: { userId: result.operation.userId },
      });
      return c.json(
        {
          status: 'pending',
          state: result.operation.status,
          operation_id: result.operation.operationId,
          status_url: `/api/admin/users/operations/${encodeURIComponent(
            result.operation.operationId
          )}`,
        },
        202
      );
    }

    const targets = await resolveInitialAccountDirectoryWriteTargets(c.env, result.publication);
    const projectionRepository = new CanonicalRuntimeUserProjectionRepository(
      ensureDatabaseAdapter(targets.tenantCoreUsers, 'admin-user-create-result-core'),
      tenantId,
      new CanonicalSensitiveValueResolver(
        ensureDatabaseAdapter(targets.tenantPii, 'admin-user-create-result-pii')
      )
    );
    const createdProjection = await projectionRepository.findByLegacyUserId(
      result.operation.userId
    );
    const createdUser = createdProjection
      ? await formatCanonicalAdminUser(
          ensureDatabaseAdapter(targets.tenantCoreUsers, 'admin-user-create-result-core'),
          createdProjection
        )
      : null;
    if (!createdUser) throw new Error('account_creation_active_projection_missing');

    await recordAdminOperationAudit(c, {
      action: 'user.created',
      resourceType: 'user',
      resourceId: result.operation.userId,
      metadata: {
        user_type,
        ...(initialAssurance ? { initial_ial: initialAssurance.level } : {}),
      },
      endUser: { userId: result.operation.userId },
    });

    return c.json(
      {
        user: createdUser,
      },
      201
    );
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    if (
      error instanceof Error &&
      (error.message === 'account_creation_operation_idempotency_conflict' ||
        error.message === 'directory_identifier_reservation_conflict')
    ) {
      return c.json(
        {
          error: 'conflict',
          error_description: 'Unable to create user with the provided information',
        },
        409
      );
    }
    if (error instanceof Error && error.message === ACCOUNT_REGISTRATION_CHECK_UNAVAILABLE) {
      c.header('Retry-After', '5');
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'Account creation is temporarily unavailable; try again',
        },
        503
      );
    }
    if (
      error instanceof Error &&
      error.message === 'control_account_allocation_capacity_unavailable'
    ) {
      c.header('Retry-After', '10');
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'Account capacity is being provisioned',
        },
        503
      );
    }
    if (error instanceof Error && error.message === 'control_account_allocation_rpc_unavailable') {
      c.header('Retry-After', '5');
      return c.json(
        {
          error: 'CONTROL_PLANE_RELEASE_ROLLOUT_UNAVAILABLE',
          error_description: 'Control plane is temporarily unavailable during rollout',
        },
        503
      );
    }
    if (isAccountDirectoryWriteBindingUnavailable(error)) {
      c.header('Retry-After', '1');
      return c.json(
        {
          error: 'runtime_binding_propagating',
          error_description: 'Runtime database binding is propagating; retry shortly',
        },
        503
      );
    }
    if (isLookupRegistryGenerationPropagating(error)) {
      c.header('Retry-After', '1');
      return c.json(
        {
          error: 'snapshot_generation_propagating',
          error_description: 'Runtime lookup registry generation is propagating; retry shortly',
        },
        503
      );
    }
    logSanitizedError('Admin user create error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create user',
        ...getErrorDetailsForResponse(error, c.env),
      },
      500
    );
  }
}

export async function adminUserCreationOperationHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const adminAuth = getAdminAuth(c);
    const actorId = adminAuth?.actorId ?? adminAuth?.userId;
    if (!actorId) {
      return c.json(
        { error: 'access_denied', error_description: 'Administrator authentication is required' },
        403
      );
    }
    const operation = await new AccountCreationOperationRepository(
      createAuthContextFromHono(c, tenantId).coreAdapter
    ).findForActor({
      tenantId,
      actorId,
      operationId: c.req.param('operationId')!,
    });
    if (!operation) {
      return c.json(
        { error: 'not_found', error_description: 'Account creation operation was not found' },
        404
      );
    }
    return c.json({
      operation_id: operation.operationId,
      state: operation.status,
      ...(operation.status === 'succeeded' ? { user_id: operation.userId } : {}),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      /^(account_creation_(tenant|actor|operation)_id_invalid)$/u.test(error.message)
    ) {
      return c.json(
        { error: 'not_found', error_description: 'Account creation operation was not found' },
        404
      );
    }
    logSanitizedError('Admin account creation operation read error', error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to read account creation operation' },
      500
    );
  }
}

/**
 * Update user.
 * PUT /admin/users/:id
 */
/** The built-in profile fields an update writes (the email is the replacement's, never this). */
const ADMIN_USER_UPDATE_PROFILE_FIELDS = [
  'phone_number',
  'name',
  'given_name',
  'family_name',
  'nickname',
  'preferred_username',
  'picture',
] as const satisfies readonly ExistingUserUpdateField[];

function userUpdateInProgressResponse(c: Context<{ Bindings: Env }>, retryAfterSeconds: number) {
  c.header('Retry-After', String(retryAfterSeconds));
  return c.json(
    {
      error: 'user_update_in_progress',
      error_description: 'Another update of this user is in progress; retry after it ends',
      retry_after: retryAfterSeconds,
    },
    409
  );
}

/**
 * Whether the update left its data in a known state with its references recomputed (the group
 * input boundary is then settled `completed`; otherwise `failed`, as a write that threw).
 */
function userUpdateDataSettled(phases: ExistingUserUpdatePhases): boolean {
  return (
    phases.core !== 'unknown' &&
    phases.pii !== 'unknown' &&
    phases.pii !== 'partially_applied' &&
    phases.references !== 'unconfirmed' &&
    phases.copies !== 'unknown'
  );
}

/**
 * The answer to an update that ran (spec S6 PR 3 §2.3–2.4), by the data: the steps after a unit
 * applied (cache, outcome record, the user's history, the event, the read back) are logged when
 * they fail and never change the answer.
 */
/**
 * The account lifecycle change that follows an admin profile update (required fields complete or
 * not): not needed (no copies written), applied, or unconfirmed (attempted; it failed or its
 * result is not known).
 */
type AdminUserLifecycleFollowUp = 'not_needed' | 'applied' | 'unconfirmed';

async function answerAdminUserUpdate(
  c: Context<{ Bindings: Env }>,
  input: {
    tenantId: string;
    userId: string;
    update: Extract<ExistingUserUpdateResult, { status: 'ran' }>;
    boundary: GroupInputBoundaryReport;
    /** The submitted PII field names (what a partial update asks to re-send). */
    resendFields: string[];
    registrationState: string | null | undefined;
    changedFields: string[];
    accountCore: DatabaseAdapter;
    projectionRepository: CanonicalRuntimeUserProjectionRepository;
    /** The lifecycle follow-up after the update (never part of the update's own outcome). */
    lifecycleFollowUp?: AdminUserLifecycleFollowUp;
  }
): Promise<Response> {
  const log = getLogger(c).module('ADMIN-USER');
  const { update, boundary, userId, tenantId } = input;
  /** A step after a unit applied: its failure is logged and never changes the answer. */
  const logged = async (message: string, action: string, step: () => unknown) => {
    try {
      await step();
    } catch (error) {
      log.error(message, { action }, error as Error);
    }
  };
  const { phases, operationId } = update;
  const recorded = await update.recordOutcome({ group_boundary: boundary });
  if (!recorded && phases.core !== 'unknown')
    log.error('Admin user update outcome not recorded', { action: 'user.updated' });

  if (phases.core !== 'applied') {
    if (phases.core === 'unknown') {
      // Maybe applied: whatever was cached is dropped.
      await logged('Failed to invalidate user cache', 'invalidate_cache', () =>
        invalidateUserCache(c.env, tenantId, userId)
      );
      return c.json(
        {
          error: 'user_update_outcome_pending',
          error_description:
            'Whether the update was applied is not known yet; read the user before changing it again',
          operation_id: operationId,
          phases,
          group_boundary: boundary,
        },
        503
      );
    }
    if (update.stopped?.reason === 'account_removed')
      return c.json(
        { error: 'not_found', error_description: 'The requested resource was not found' },
        404
      );
    if (update.stopped?.reason === 'update_in_progress')
      return userUpdateInProgressResponse(c, update.stopped.retryAfterSeconds);
    return c.json(
      {
        error: 'user_update_not_applied',
        error_description: 'The user changed meanwhile and nothing was updated; read it and retry',
        operation_id: operationId,
        phases,
      },
      409
    );
  }

  const valuesStored =
    (phases.pii === 'applied' || phases.pii === 'not_needed') &&
    (phases.copies === 'applied' || phases.copies === 'not_needed');
  // Never more than proven: success needs the references unit confirmed too.
  const fullyApplied = valuesStored && phases.references === 'confirmed';
  await logged('Failed to invalidate user cache', 'invalidate_cache', () =>
    invalidateUserCache(c.env, tenantId, userId)
  );
  // The user's history (the admin record is the outcome above, co-committed with the change).
  await logged('User history entry not recorded', 'user.updated', () =>
    recordAdminOperationAudit(c, {
      adminRecordCoCommitted: true,
      action: 'user.updated',
      resourceType: 'user',
      resourceId: userId,
      result: fullyApplied ? 'success' : 'failure',
      metadata: {
        registration_state: input.registrationState,
        changed_fields: input.changedFields,
        operation_id: operationId,
        phases,
      },
      endUser: { userId: userId },
    })
  );
  // Not awaited (as before): its failure is logged.
  void logged('Failed to publish user.updated event', 'publish_event', () =>
    publishEvent(c, {
      type: USER_EVENTS.UPDATED,
      tenantId,
      data: { userId } satisfies UserEventData,
    })
  );

  if (phases.pii === 'unknown' || phases.copies === 'unknown')
    return c.json(
      {
        error: 'user_update_outcome_pending',
        error_description:
          'Whether the profile values were stored is not known yet; read the user before changing it again',
        operation_id: operationId,
        phases,
        group_boundary: boundary,
      },
      503
    );
  if (!valuesStored)
    return c.json(
      {
        error: 'user_update_partial',
        error_description:
          'The account flags were updated but the profile values were not all stored; read the user, then re-send the fields listed',
        operation_id: operationId,
        phases,
        group_boundary: boundary,
        resend_fields: input.resendFields,
      },
      500
    );
  if (!fullyApplied)
    return c.json(
      {
        error: 'user_update_references_unconfirmed',
        error_description:
          'The update was stored, but its profile references were not confirmed; read the user before changing it again',
        operation_id: operationId,
        phases,
        group_boundary: boundary,
      },
      500
    );
  if (input.lifecycleFollowUp === 'unconfirmed')
    return c.json(
      {
        error: 'user_update_lifecycle_unconfirmed',
        error_description:
          'The update was stored, but the account lifecycle change that follows it was not confirmed; read the user before changing it again',
        operation_id: operationId,
        phases,
        group_boundary: boundary,
        lifecycle_follow_up: input.lifecycleFollowUp,
      },
      500
    );
  if (boundary !== 'completed')
    return c.json(
      {
        error: 'user_update_boundary_unsettled',
        error_description:
          'The update was stored, but group membership evaluation was not released for it',
        operation_id: operationId,
        phases,
        group_boundary: boundary,
      },
      500
    );
  try {
    const updatedProjection = await input.projectionRepository.findByLegacyUserId(userId, {
      includeInactive: true,
    });
    if (!updatedProjection) throw new Error('admin_profile_write_not_found');
    return c.json({ user: await formatCanonicalAdminUser(input.accountCore, updatedProjection) });
  } catch (error) {
    log.error('Updated user not read back', { action: 'read_back' }, error as Error);
    return c.json({ user: null, refetch: true, operation_id: operationId });
  }
}

export async function adminUserUpdateHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = c.req.param('id')!;
    const tenantId = getTenantIdFromContext(c);
    // The admin write route: a suspended or locked account too, never one being deleted.
    const customClaimSources = await resolveAdminAccountWriteSources(c.env, tenantId, userId);
    if (!customClaimSources.nonPiiDb || !customClaimSources.piiDb) {
      throw new Error('admin_user_custom_claim_sources_required');
    }
    const input = await c.req.json<unknown>();
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return c.json(
        { error: 'invalid_request', error_description: 'A profile object is required' },
        400
      );
    }
    const body = normalizeProfileInput(input as Record<string, unknown>);
    for (const value of Object.values(body)) {
      if (
        value !== null &&
        typeof value === 'object' &&
        (!Array.isArray(value) || value.some((item) => item !== null && typeof item === 'object'))
      ) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Profile attributes must be scalar values or flat arrays',
          },
          400
        );
      }
    }
    for (const key of PROFILE_STRING_FIELDS) {
      if (body[key] !== undefined && body[key] !== null && typeof body[key] !== 'string') {
        return c.json(
          { error: 'invalid_request', error_description: `${key} must be a string` },
          400
        );
      }
    }
    for (const key of ['email_verified', 'phone_number_verified']) {
      if (body[key] !== undefined && typeof body[key] !== 'boolean') {
        return c.json(
          { error: 'invalid_request', error_description: `${key} must be a boolean` },
          400
        );
      }
    }
    if (body.email !== undefined) {
      const email = normalizeAdminEmailInput(body.email);
      if (!email.ok)
        return c.json({ error: 'invalid_request', error_description: email.error }, 400);
      body.email = email.value.toLowerCase();
    }
    if (body.registration_state !== undefined) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'registration_state is read-only; use the account upgrade flow',
        },
        400
      );
    }
    const customFieldInput = extractCustomClaimInput(
      body,
      new Set([...ADMIN_USER_UPDATE_RESERVED_FIELDS, ...PROFILE_STRING_FIELDS])
    );
    const changedFields = Object.keys(body)
      .filter((key) => body[key] !== undefined)
      .sort();
    const accountCore = ensureDatabaseAdapter(customClaimSources.nonPiiDb, 'admin-update-core');
    const accountPii = ensureDatabaseAdapter(customClaimSources.piiDb, 'admin-update-pii');
    const projectionRepository = new CanonicalRuntimeUserProjectionRepository(
      accountCore,
      tenantId,
      new CanonicalSensitiveValueResolver(accountPii)
    );
    if (!projectionRepository) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    const existingProjection = await projectionRepository.findByLegacyUserId(userId, {
      includeInactive: true,
    });

    if (!existingProjection) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    if (
      body.user_type === 'anonymous' ||
      (existingProjection.registration_state === 'guest' &&
        typeof body.user_type === 'string' &&
        body.user_type !== 'end_user')
    ) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Registration changes require the account upgrade flow',
        },
        400
      );
    }

    if (existingProjection.status === 'deleted') {
      return c.json(
        { error: 'access_denied', error_description: 'Personal data has been deleted' },
        403
      );
    }
    const savedUser = await formatCanonicalAdminUser(accountCore, existingProjection);
    const profileSchemas = await new SchemaLoader(
      customClaimSources.schemaDb,
      null
    ).loadActiveSchemas(tenantId);
    for (const [key, value] of Object.entries(customFieldInput)) {
      const schema = profileSchemas.find((candidate) => candidate.field_key === key);
      if (schema && Array.isArray(value) && schema.cardinality !== 'multi') {
        return c.json(
          {
            error: 'invalid_request',
            error_description: `${schema.display_label || key} is single-valued`,
          },
          400
        );
      }
    }
    const submittedProfile = {
      ...customFieldInput,
      ...canonicalProfileValues(profileSchemas, savedUser, body),
    };
    const profileValidation = await validateCustomClaimWrite({
      db: customClaimSources.nonPiiDb,
      dbPii: customClaimSources.piiDb,
      schemaDb: customClaimSources.schemaDb,
      tenantId,
      userId,
      submitted: submittedProfile,
      requireCompleteRecord: true,
    });

    if (!profileValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: profileValidation.error,
          missing_required_fields: profileValidation.missingRequiredFields?.map((field) => ({
            field_key: field.fieldKey,
            label: field.label,
            field_type: field.fieldType,
          })),
        },
        400
      );
    }

    // The schema-managed attribute values are a profile projection consumed by required-field
    // checks and neutral claim mappings. Keep them aligned with the canonical profile.
    const customFieldValidation = profileValidation;
    const hasSubmittedCustomChanges = Object.keys(customFieldInput).some((key) =>
      profileValidation.schemas.some((schema) => schema.field_key === key)
    );
    const additionalProfile = Object.fromEntries(
      PROFILE_STRING_FIELDS.filter(
        (key) =>
          !(key in ADMIN_RUNTIME_PII_FIELDS) &&
          body[key] !== undefined &&
          profileSchemas.some((schema) => profileStorageKey(schema.field_key) === key)
      ).map((key) => [key, body[key] === null ? '' : (body[key] as string)])
    );
    const hasCustomFieldChanges =
      Object.keys(customFieldValidation.nonPiiValues).length > 0 ||
      Object.keys(customFieldValidation.piiValues).length > 0 ||
      customFieldValidation.nonPiiKeysToDelete.length > 0 ||
      customFieldValidation.piiKeysToDelete.length > 0;

    if (
      body.email === undefined &&
      Object.keys(additionalProfile).length === 0 &&
      body.email_verified === undefined &&
      body.phone_number_verified === undefined &&
      body.user_type === undefined &&
      body.name === undefined &&
      body.given_name === undefined &&
      body.family_name === undefined &&
      body.nickname === undefined &&
      body.preferred_username === undefined &&
      body.phone_number === undefined &&
      body.picture === undefined &&
      !hasSubmittedCustomChanges
    ) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'No fields to update',
        },
        400
      );
    }

    // Refused before any write when another update holds the account's update lease now (the
    // update's own compare-and-set decides again, after the writes below).
    const busy = await readProfileUpdateLeaseConflict(accountCore, { tenantId, userId });
    if (busy) return userUpdateInProgressResponse(c, busy.retryAfterSeconds);

    if (typeof body.email === 'string') {
      const adminAuth = getAdminAuth(c);
      const actorId = adminAuth?.actorId ?? adminAuth?.userId;
      if (!actorId)
        return c.json(
          { error: 'access_denied', error_description: 'Administrator context is required' },
          403
        );
      const changed = await changeAdminUserEmail(c, {
        tenantId,
        userId,
        actorId,
        pii: accountPii,
        oldEmail: existingProjection.email,
        newEmail: body.email,
      });
      if (changed) body.email_verified = false;
    }
    // Only the submitted fields (no fill-in from the read above); the email value is the
    // replacement's above, never this update's.
    const fields: Partial<Record<ExistingUserUpdateField, string | null>> = {};
    for (const key of ADMIN_USER_UPDATE_PROFILE_FIELDS) {
      if (body[key] !== undefined) fields[key] = body[key] as string | null;
    }
    for (const [key, value] of Object.entries(additionalProfile)) {
      if (isExistingUserUpdateField(key)) fields[key] = value;
    }
    const changes: ExistingUserProfileChanges = {
      ...(typeof body.email_verified === 'boolean' ? { emailVerified: body.email_verified } : {}),
      ...(typeof body.phone_number_verified === 'boolean'
        ? { phoneNumberVerified: body.phone_number_verified }
        : {}),
      fields,
    };
    const writer = createCanonicalRuntimeUserWriter(c, accountCore, tenantId, accountPii);
    // Field names only, never values.
    const audit = await accountLifecycleAuditFromContext(c, 'user.updated', {
      registration_state: existingProjection.registration_state,
      changed_fields: changedFields,
    });
    // The lifecycle follow-up (after the update): reported apart from the update's own outcome.
    let lifecycleFollowUp: AdminUserLifecycleFollowUp = 'not_needed';
    const { result: update, boundary } = await withGroupInputWriteReporting(
      accountCore,
      tenantId,
      userId,
      'admin:user-update',
      async () => {
        // The schema-managed copies (and the tenant's own custom fields sent with them) are
        // written by the update itself, after its intent, under its lease (the copy step).
        const update = await writer.updateExistingUser({
          userId,
          tenantId,
          changes,
          audit,
          ...(hasCustomFieldChanges
            ? {
                copies: customClaimCopyStep({
                  db: customClaimSources.nonPiiDb,
                  dbPii: customClaimSources.piiDb,
                  schemaDb: customClaimSources.schemaDb,
                  tenantId,
                  userId,
                  // Built when the step runs, under the lease and after the update's writes,
                  // from the PII record at the version the copy's compare-and-set will be at and
                  // the account's stored flags, never from the read above; only the tenant's own
                  // custom values come from the request.
                  prepare: async (fence) => {
                    const stored = await copiedCanonicalProfile(accountCore, accountPii, {
                      tenantId,
                      userId,
                      piiVersion: fence.piiVersion,
                      verifyPhone: fence.verifyPhone,
                    });
                    if (!stored) return null;
                    const copied = await validateCustomClaimWrite({
                      db: customClaimSources.nonPiiDb,
                      dbPii: customClaimSources.piiDb,
                      schemaDb: customClaimSources.schemaDb,
                      tenantId,
                      userId,
                      submitted: {
                        ...customFieldInput,
                        ...canonicalProfileValues(profileSchemas, stored, {}),
                      },
                      requireCompleteRecord: true,
                    });
                    return copied.ok ? copied : null;
                  },
                }),
              }
            : {}),
        });
        // The lifecycle follows the copies written (required fields complete or not). The update
        // has committed by now: a failure here never makes it "not made" (its outcome is still
        // recorded and the caches invalidated); it is answered as the follow-up's own.
        if (update.status === 'ran' && update.phases.copies === 'applied') {
          try {
            await syncUserLifecycleState({
              db: customClaimSources.nonPiiDb,
              dbPii: customClaimSources.piiDb,
              schemaDb: customClaimSources.schemaDb,
              stateDb: accountCore,
              tenantId,
              userId,
              accountAuthenticationEnv: c.env,
              lifecycleAudit: await accountLifecycleAuditFromContext(c, 'user.lifecycle_changed'),
            });
            lifecycleFollowUp = 'applied';
          } catch (error) {
            lifecycleFollowUp = 'unconfirmed';
            getLogger(c)
              .module('ADMIN-USER')
              .error(
                'User lifecycle follow-up after the update not confirmed',
                { action: 'user.lifecycle_changed' },
                error as Error
              );
          }
        }
        return update;
      },
      (result) =>
        result.status === 'in_progress' || userUpdateDataSettled(result.phases)
          ? 'completed'
          : 'failed'
    );
    if (update.status === 'in_progress')
      return userUpdateInProgressResponse(c, update.retryAfterSeconds);
    return await answerAdminUserUpdate(c, {
      tenantId,
      userId,
      update,
      boundary,
      // With the custom fields sent (their copy step may be what did not complete).
      resendFields: [...new Set([...Object.keys(fields), ...Object.keys(customFieldInput)])].sort(),
      registrationState: existingProjection.registration_state,
      changedFields,
      accountCore,
      projectionRepository,
      lifecycleFollowUp,
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'profile_alias_conflict' || code === 'admin_email_idempotency_required') {
      return c.json(
        {
          error: 'invalid_request',
          error_description:
            code === 'profile_alias_conflict'
              ? 'Conflicting profile aliases'
              : 'A valid Idempotency-Key is required to change email',
        },
        400
      );
    }
    if (
      code === 'admin_email_change_conflict' ||
      code === 'directory_identifier_reservation_conflict' ||
      code === 'identifier_replacement_reservation_conflict' ||
      code === 'identifier_replacement_operation_active' ||
      code === 'identifier_replacement_idempotency_conflict' ||
      code === 'account_identifier_addition_outbox_conflict'
    ) {
      return c.json(
        {
          error: 'conflict',
          error_description: 'Email address is already in use or a change is in progress',
        },
        409
      );
    }
    if (code === 'admin_email_change_recovery_required') {
      return c.json(
        {
          error: 'identifier_replacement_forward_repair',
          error_description:
            'The email change requires administrator recovery before it can continue',
        },
        409
      );
    }
    if (code === 'admin_email_change_pending') {
      c.header('Retry-After', '5');
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'The email change is being completed; retry shortly',
        },
        503
      );
    }
    const notFoundResponse = accountRouteNotFoundResponse(c, error);
    if (notFoundResponse) return notFoundResponse;
    if (error instanceof CanonicalAccountRemovedError)
      return c.json(
        { error: 'not_found', error_description: 'The requested resource was not found' },
        404
      );
    if (code === ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE)
      return c.json(
        {
          error: 'account_lifecycle_audit_unavailable',
          error_description: 'The change cannot be audited now, so it was not made; try again',
        },
        503
      );
    logSanitizedError('Admin user update error', error);
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to update user',
      },
      500
    );
  }
}

/**
 * Delete user.
 * DELETE /admin/users/:id
 */
export async function adminUserDeleteHandler(c: Context<{ Bindings: Env }>) {
  // The request time, before anything else (request order; spec S6 PR 2a §7).
  const requestedAtMs = Date.now();
  try {
    const userId = c.req.param('id')!;
    const tenantId = getTenantIdFromContext(c);
    if (usesTenantD1Storage(c)) {
      const routes = await new CrossShardAccountExactSearchService(c.env).find({
        tenantId,
        identifier: userId,
        purpose: 'account_delete',
      });
      if (routes.length === 0) {
        return c.json(
          {
            error: 'not_found',
            error_description: 'The requested resource was not found',
          },
          404
        );
      }
      if (routes.length !== 1 || routes[0].legacyUserId !== userId) {
        throw new Error('admin_user_route_projection_invalid');
      }
      const route = routes[0];
      const core = accountRouteAdapter(c.env, route.coreBindingRef, 'core');
      const pii = accountRouteAdapter(c.env, route.piiBindingRef, 'pii');
      const projection = await new CanonicalRuntimeUserProjectionRepository(
        core,
        tenantId,
        new CanonicalSensitiveValueResolver(pii)
      ).findByAccountId(route.id, { includeInactive: true });
      // A deletion already under way may have erased the projection: the runner adopts it.
      if (projection && (projection.id !== userId || projection.tenant_id !== tenantId)) {
        throw new Error('admin_user_route_projection_invalid');
      }
      // The shared runner (account-deletion.ts); a retry or a deletion in progress is adopted
      // from its stored plan.
      const result = await deleteAccount(c.env, {
        tenantId,
        userId,
        core,
        pii,
        kind: 'delete',
        source: 'admin_user_delete',
        email: projection?.email,
        tombstone: {
          deletedBy: 'admin',
          reason: 'admin_action',
          metadata: { source: 'admin_api' },
        },
        actor: (await accountLifecycleAuditFromContext(c, 'user.deleted')).actor,
        requestedAtMs,
        newRequest: true,
        logoutTrigger: { action: 'user.deleted', actorId: adminActorIdFromContext(c) },
      });
      const refused = accountDeletionRefusalResponse(c, result);
      if (refused) return refused;
      // Taken: from here on nothing turns the answer into a 500 (afterAccountDeletionTaken). The
      // authoritative record is the `user.deleted` lifecycle audit co-committed with the
      // acceptance; this operation audit and the cache invalidation are best effort (a failure
      // of either cannot undo the deletion, so it is logged instead of answered as a 500). When
      // that acceptance record is this request's (it names this administrator and the deletion),
      // only the user's history entry is written here: one deletion, one admin record. A request
      // that adopted a deletion already accepted gets its own admin record, as before.
      await afterAccountDeletionTaken(c, 'delete_user_cache', () =>
        invalidateUserCache(c.env, tenantId, userId)
      );
      await afterAccountDeletionTaken(c, 'delete_admin_audit', () =>
        recordAdminOperationAudit(c, {
          ...(result.acceptanceAudited ? { adminRecordCoCommitted: true as const } : {}),
          action: 'user.deleted',
          resourceType: 'user',
          resourceId: userId,
          metadata: {
            registration_state: projection?.registration_state,
            deletion_id: result.deletionId,
            deletion_status: result.outcome,
          },
          endUser: { userId: userId },
        })
      );
      if (result.outcome === 'accepted') return c.json(accountDeletionAcceptedBody(result), 202);
      return c.json({
        success: true,
        message: 'User deleted successfully',
      });
    }
    // A tenant without routed accounts (spec §9): the legacy delete on its default databases. NOT
    // the shared deletion contract: no permanent identifier ban and no identifier-value erasure
    // run here, and there is no stored plan or recovery. Those need the account directory and the
    // identifier stores of a routed tenant, which a single-database tenant does not have; do not
    // read this branch as equivalent to the routed one.
    const authCtx = createAuthContextFromHono(c, tenantId);
    const projectionRepository = createCanonicalRuntimeUserProjectionRepository(
      c,
      authCtx.coreAdapter,
      tenantId
    );
    if (!projectionRepository) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    const projection = await projectionRepository.findByLegacyUserId(userId, {
      includeInactive: true,
    });

    if (!projection) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    const legalHold = await findActiveAccountLegalHold(authCtx.coreAdapter, tenantId, userId);
    if (legalHold) {
      return c.json(
        {
          error: 'legal_hold_active',
          error_description: 'User is under legal hold and cannot be deleted',
          hold_id: legalHold.holdId,
        },
        409
      );
    }

    const tombstoneInput = await prepareAccountTombstone(c.env, {
      tenantId,
      email: projection.email,
    });
    // As above: the sessions the deletion ends are told after the response.
    const deletingOperationId = crypto.randomUUID();
    await withAdminSessionEndLogout(
      c,
      {
        tenantId,
        trigger: {
          action: 'user.deleted',
          operationId: deletingOperationId,
          actorId: adminActorIdFromContext(c),
        },
      },
      async (ended) => {
        const deletingVersionMs = Date.now();
        await transitionEndingSessions(c.env, ended, {
          tenantId,
          userId,
          lifecycle: 'deleting',
          sourceVersionMs: deletingVersionMs,
          operationId: deletingOperationId,
        });

        // Holds fenced off before anything is erased (see fenceAccountDeletion).
        await fenceAccountDeletion(authCtx.coreAdapter, { tenantId, userId });
        const piiAdapter = resolveAdminPiiAdapter(c, tenantId);
        if (piiAdapter) {
          await writeAccountTombstone(piiAdapter, {
            tenantId,
            userId,
            prepared: tombstoneInput,
            deletedBy: 'admin',
            reason: 'admin_action',
            metadata: {
              source: 'admin_api',
              timestamp: new Date().toISOString(),
            },
          });
          // The account's PII, as the routed deletion erases it (linked identities, response
          // records, subject identifiers, ...): there is no Lookup directory to remove routes from
          // here, but the PII is the person's all the same.
          await eraseAccountPiiAfterDirectoryRemovalPrepared(piiAdapter, {
            tenantId,
            userId,
            core: authCtx.coreAdapter,
          });
          // The audit pseudonym, after the tombstone: a late audit write does not create it again.
          const pseudonym = deleteAnonymizationMappingStatement(tenantId, userId);
          await piiAdapter.execute(pseudonym.sql, pseudonym.params);
          forgetCachedAnonymizedUserId(tenantId, userId);
        }

        // The identifier material imported for the account (stored identifiers, identifier
        // sources), as the routed deletion erases it.
        await eraseAccountIdentifierValues(c.env, { tenantId, userId });
        await maybeDeleteCanonicalRuntimeUserForAdmin(c, authCtx.coreAdapter, tenantId, userId);
        // Its direct role assignments and every group membership row, in its account database
        // (the tenant's own database here, as for the routed deletion's account database).
        await deleteAccountAuthorizationRows(
          authCtx.coreAdapter,
          { tenantId, userId },
          c.env.REBAC_CACHE
        );
        await transitionEndingSessions(c.env, ended, {
          tenantId,
          userId,
          lifecycle: 'deleted',
          sourceVersionMs: Math.max(Date.now(), deletingVersionMs + 1),
          operationId: crypto.randomUUID(),
        });
      }
    );
    await invalidateUserCache(c.env, tenantId, userId);

    const log = getLogger(c).module('ADMIN-USER');
    publishEvent(c, {
      type: USER_EVENTS.DELETED,
      tenantId,
      data: {
        userId,
      } satisfies UserEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish user.deleted event', { action: 'publish_event' }, err as Error);
    });

    await recordAdminOperationAudit(c, {
      action: 'user.deleted',
      resourceType: 'user',
      resourceId: userId,
      metadata: {
        registration_state: projection?.registration_state,
      },
      endUser: { userId: userId },
    });

    return c.json({
      success: true,
      message: 'User deleted successfully',
    });
  } catch (error) {
    // A hold placed after the check above: the deletion stopped before anything was erased.
    if (error instanceof AccountDeletionHeldError) {
      return c.json(
        {
          error: 'legal_hold_active',
          error_description: 'User is under legal hold and cannot be deleted',
        },
        409
      );
    }
    logSanitizedError('Admin user delete error', error);
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to delete user',
      },
      500
    );
  }
}

/**
 * Retry PII creation for a user with failed PII status.
 * POST /admin/users/:id/retry-pii
 */
export async function adminUserRetryPiiHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = c.req.param('id')!;
    const tenantId = getTenantIdFromContext(c);
    // Read and write the user in its account's databases, as the update handler does: once tenant
    // D1 routing places accounts, the tenant metadata database does not hold the user.
    const accountSources = await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId, {
      accountId: userId,
    });
    if (!accountSources.nonPiiDb || !accountSources.piiDb) {
      throw new Error('admin_user_account_sources_required');
    }
    const accountCore = ensureDatabaseAdapter(accountSources.nonPiiDb, 'admin-retry-pii-core');
    const accountPii = ensureDatabaseAdapter(accountSources.piiDb, 'admin-retry-pii-pii');
    const projectionRepository = new CanonicalRuntimeUserProjectionRepository(
      accountCore,
      tenantId,
      new CanonicalSensitiveValueResolver(accountPii)
    );
    const projection = await projectionRepository.findByLegacyUserId(userId, {
      includeInactive: true,
    });

    if (!projection) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    const body = await c.req.json<{
      email: string;
      name?: string;
      given_name?: string;
      family_name?: string;
      nickname?: string;
      preferred_username?: string;
      phone_number?: string;
      picture?: string;
      website?: string;
      gender?: string;
      birthdate?: string;
      locale?: string;
      zoneinfo?: string;
      address_formatted?: string;
      address_street_address?: string;
      address_locality?: string;
      address_region?: string;
      address_postal_code?: string;
      address_country?: string;
      declared_residence?: string;
    }>();

    if (!body.email) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'email is required',
        },
        400
      );
    }

    // Setting another address: refused, as an address in use is, when it belongs to an account
    // deleted within the retention period and the tenant blocks re-registration.
    if (body.email.trim().toLowerCase() !== projection.email?.trim().toLowerCase()) {
      const registration = await checkEmailRegistration(c.env, { tenantId, email: body.email });
      if (registration === 'unavailable') {
        c.header('Retry-After', '5');
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'The email address cannot be checked now; try again',
          },
          503
        );
      }
      if (registration === 'blocked') {
        return c.json(
          {
            error: 'conflict',
            error_description: 'Unable to update user with the provided information',
          },
          409
        );
      }
    }

    const addressJson = buildAddressJsonFromAdminBody(body);
    await createCanonicalRuntimeUserWriter(
      c,
      accountCore,
      tenantId,
      accountPii
    ).syncFromRuntimeUser({
      userId,
      tenantId,
      active: Boolean(projection.active),
      emailVerified: Boolean(projection.email_verified),
      phoneNumberVerified: Boolean(projection.phone_number_verified),
      userType: userTypeFromAccountType(projection.account_type),
      displayName: body.name ?? projection.name ?? body.email,
      sourceRef: 'admin:/users/retry-pii',
      piiFields: {
        email: true,
        phone_number: body.phone_number !== undefined,
        name: body.name !== undefined,
        given_name: body.given_name !== undefined,
        family_name: body.family_name !== undefined,
        nickname: body.nickname !== undefined,
        preferred_username: body.preferred_username !== undefined,
        picture: body.picture !== undefined,
        website: body.website !== undefined,
        gender: body.gender !== undefined,
        birthdate: body.birthdate !== undefined,
        locale: body.locale !== undefined,
        zoneinfo: body.zoneinfo !== undefined,
      },
      sensitiveValues: {
        email: body.email,
        phone_number: body.phone_number,
        name: body.name,
        given_name: body.given_name,
        family_name: body.family_name,
        nickname: body.nickname,
        preferred_username: body.preferred_username,
        picture: body.picture,
        website: body.website,
        gender: body.gender,
        birthdate: body.birthdate,
        locale: body.locale,
        zoneinfo: body.zoneinfo,
      },
      ...(addressJson !== undefined ? { addressJson } : {}),
    });

    await invalidateUserCache(c.env, tenantId, userId);

    return c.json({
      success: true,
      message: 'Canonical PII values updated successfully',
      user_id: userId,
      pii_status: 'active',
    });
  } catch (error) {
    const notFoundResponse = accountRouteNotFoundResponse(c, error);
    if (notFoundResponse) return notFoundResponse;
    logSanitizedError('Admin user retry PII error', error);
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to retry PII creation',
        ...getErrorDetailsForResponse(error, c.env),
      },
      500
    );
  }
}

/**
 * Delete user's PII data only.
 * DELETE /admin/users/:id/pii
 */
const PII_ONLY_ERASURE_BLOCKER_DESCRIPTIONS: Record<PiiOnlyErasureBlocker, string> = {
  identifier_change_in_progress:
    'An identifier change of the user is in progress; retry once it has finished',
  external_unlink_in_progress:
    'An external identifier of the user is being unlinked; retry once it has finished',
  guest_upgrade_in_progress:
    'A guest registration of the user is in progress; retry once it has finished',
  account_provisioning_pending:
    'An account creation by an identity provider is pending; retry once it has finished',
};

export async function adminUserDeletePiiHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = c.req.param('id')!;
    const tenantId = getTenantIdFromContext(c);
    // The user, its legal holds, its tombstone and its PII all live in the account's databases,
    // as for retry-PII; the tenant metadata database does not hold them once accounts are routed.
    const accountSources = await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId, {
      accountId: userId,
    });
    if (!accountSources.nonPiiDb || !accountSources.piiDb) {
      throw new Error('admin_user_account_sources_required');
    }
    const accountCore = ensureDatabaseAdapter(accountSources.nonPiiDb, 'admin-delete-pii-core');
    const accountPii = ensureDatabaseAdapter(accountSources.piiDb, 'admin-delete-pii-pii');
    const projectionRepository = new CanonicalRuntimeUserProjectionRepository(
      accountCore,
      tenantId,
      new CanonicalSensitiveValueResolver(accountPii)
    );
    const projection = await projectionRepository.findByLegacyUserId(userId, {
      includeInactive: true,
    });

    if (!projection) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    const legalHold = await findActiveAccountLegalHold(accountCore, tenantId, userId);
    if (legalHold) {
      return c.json(
        {
          error: 'legal_hold_active',
          error_description: 'User is under legal hold and PII cannot be deleted',
          hold_id: legalHold.holdId,
        },
        409
      );
    }

    // An identifier change under way, or an identity provider's account creation pending, still
    // needs the values: the deletion waits for it (nothing is erased).
    const blocker = await findPiiOnlyErasureBlocker(accountPii, { tenantId, userId });
    if (blocker) {
      return c.json(
        {
          error: blocker,
          error_description: PII_ONLY_ERASURE_BLOCKER_DESCRIPTIONS[blocker],
        },
        409
      );
    }

    let body: { reason?: string; retention_days?: number } = {};
    try {
      body = await c.req.json();
    } catch {
      // No body is fine, use defaults.
    }

    const deletionReason = body.reason ?? 'user_request';
    let tombstoneInput: PreparedAccountTombstone;
    try {
      tombstoneInput = await prepareAccountTombstone(c.env, {
        tenantId,
        email: projection.email,
        retentionDays: body.retention_days,
      });
    } catch (error) {
      if (!(error instanceof TombstoneRetentionDaysInvalidError)) throw error;
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'retention_days must be a whole number of days from 1 to 3650',
        },
        400
      );
    }
    const retentionDays = tombstoneInput.retentionDays;

    await writeAccountTombstone(accountPii, {
      tenantId,
      userId,
      prepared: tombstoneInput,
      deletedBy: 'admin',
      reason: deletionReason,
      metadata: {
        source: 'admin_api_pii_deletion',
        timestamp: new Date().toISOString(),
        user_active: true,
      },
    });

    // The whole erasure is one group input write: while it runs, the subject's service-group
    // inputs read as unsettled, so no evaluation publishes a result taken mid-erasure (a failure
    // leaves the boundary failed, as for any writer: fail closed until it is retried or accepted).
    const { firstRevocation, secondRevocation, startedSince } = await withGroupInputWrite(
      accountCore,
      tenantId,
      userId,
      'pii_only_erasure',
      async () => {
        // Dynamic group memberships derived from the values being erased stop counting now.
        await stopDynamicMembershipsForErasure(
          accountCore,
          { tenantId, userId },
          c.env.REBAC_CACHE
        );

        // The addresses earlier webhook events kept, redacted (before the profile changes: the
        // deletion's own notice that the address was removed is still delivered).
        await redactEarlierWebhookEmailSnapshots(accountPii, { tenantId, userId });

        await createCanonicalRuntimeUserWriter(
          c,
          accountCore,
          tenantId,
          accountPii
        ).syncFromRuntimeUser({
          userId,
          tenantId,
          active: Boolean(projection.active),
          emailVerified: false,
          phoneNumberVerified: false,
          userType: userTypeFromAccountType(projection.account_type),
          displayName: null,
          sourceRef: 'admin:/users/pii',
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
          sensitiveValues: buildCanonicalPiiDeletionPatch(),
          addressJson: null,
          customAttributesJson: null,
        });
        // The erasure below nulls the linked identities' stored provider tokens, after which their
        // grants can no longer be revoked: ar-bridge revokes them first. Best-effort and time-limited:
        // a revocation that fails or is slow never stops the deletion (its audit entry records it).
        // A token a sign-in stores between that read and the erasure is erased unrevoked (no lock is
        // shared with sign-ins; the window lasts at most the time limit).
        const revocationLog = getLogger(c).module('ADMIN-USER');
        const firstRevocation = await revokeUpstreamTokensBeforeErasure(
          c.env,
          accountPii,
          { tenantId, userId },
          revocationLog
        );
        // The values the writer only marked deleted, the linked identities' provider profile and
        // tokens, the custom attributes and the screen response records (the tombstone written above
        // keeps a later screen from recording new ones). The sign-in identifiers stay.
        await eraseRetainedAccountPii(accountPii, accountCore, { tenantId, userId });
        // The identifiers and identifier-source values imported for the account (the account stays;
        // a step that needs one then has none).
        await eraseAccountIdentifierValues(c.env, { tenantId, userId });
        // An operation started since the check above keeps its values until it has finished: the
        // deletion is not reported done (running it again then erases them). One that finished in
        // the meantime is erased by a second pass (the erasure is idempotent).
        const startedSince = await findPiiOnlyErasureBlocker(accountPii, { tenantId, userId });
        let secondRevocation: typeof firstRevocation | null = null;
        if (!startedSince) {
          // A change finished in the meantime also kept its addresses in a webhook snapshot (the
          // deletion's own removal notice stays, as above).
          await redactEarlierWebhookEmailSnapshots(accountPii, { tenantId, userId });
          // Tokens stored since the first pass (an identity provider's account creation finished,
          // or a sign-in through a provider): revoked too. Without any, no call is made.
          secondRevocation = await revokeUpstreamTokensBeforeErasure(
            c.env,
            accountPii,
            { tenantId, userId },
            revocationLog
          );
          await eraseRetainedAccountPii(accountPii, accountCore, { tenantId, userId });
          await eraseAccountIdentifierValues(c.env, { tenantId, userId });
        }
        // Again after the erasure (a publication racing it is made stale too), then the subject's
        // service groups are evaluated on what is left; until that publishes, none counts.
        await stopDynamicMembershipsForErasure(
          accountCore,
          { tenantId, userId },
          c.env.REBAC_CACHE
        );
        return { firstRevocation, secondRevocation, startedSince };
      }
    );
    // After the boundary has settled (an evaluation inside it would only find it unsettled).
    await reevaluateDynamicMembershipsAfterErasure(c.env, { tenantId, userId });
    const upstreamTokenRevocation = mergeUpstreamTokenRevocationSummaries(
      firstRevocation,
      secondRevocation
    );

    await invalidateUserCache(c.env, tenantId, userId);
    // Recorded also when an operation holds part of it: the PII was erased.
    const auditDetails = {
      reason: deletionReason,
      retention_days: retentionDays,
      upstream_token_revocation: upstreamTokenRevocation,
      ...(startedSince ? { retry_required: true, waiting_for: startedSince } : {}),
    };
    // A grant left valid at a provider (not revoked) is worth an administrator's look.
    const revocationSettled =
      upstreamTokenRevocation.status === 'no_tokens' ||
      upstreamTokenRevocation.status === 'completed';
    await recordAdminOperationAudit(c, {
      action: 'user.pii_deleted',
      resourceType: 'user',
      resourceId: userId,
      metadata: auditDetails,
      severity: revocationSettled ? 'info' : 'warning',
      endUser: { userId: userId },
    });

    if (startedSince) {
      return c.json(
        {
          error: startedSince,
          error_description: `${PII_ONLY_ERASURE_BLOCKER_DESCRIPTIONS[startedSince]} (PII was erased; run the deletion again then)`,
        },
        409
      );
    }

    return c.json({
      success: true,
      message: 'User PII deleted successfully. User account remains active.',
      user_id: userId,
      pii_status: 'deleted',
      tombstone_created: true,
      retention_days: retentionDays,
    });
  } catch (error) {
    const notFoundResponse = accountRouteNotFoundResponse(c, error);
    if (notFoundResponse) return notFoundResponse;
    logSanitizedError('Admin user delete PII error', error);
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to delete user PII',
        ...getErrorDetailsForResponse(error, c.env),
      },
      500
    );
  }
}
