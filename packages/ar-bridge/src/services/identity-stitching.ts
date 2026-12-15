/**
 * Identity Stitching Service
 * Handles automatic linking of external identities to existing users
 * with JIT Provisioning, policy evaluation, and rule-based group joins
 */

import { externalSignupInvitationEmailCheck } from '@authrim/ar-lib-core/services/external-signup-invitation';
import type { Env } from '@authrim/ar-lib-core';
import {
  createAuditLog,
  createLogger,
  type DatabaseAdapter,
  type DatabaseSource,
  ensureDatabaseAdapter,
  type JITProvisioningConfig,
  type DenyErrorCode,
  DEFAULT_JIT_CONFIG,
  createRuleEvaluator,
  type TenantRBACDatabases,
  assignScopedRoleToUser,
  upsertGroupMembership,
  generateEmailDomainHashWithVersion,
  getEmailDomainHashConfig,
  validateCustomClaimWrite,
  persistCustomClaimWrite,
  syncUserLifecycleState,
  accountLifecycleAuditFromEnv,
  systemLifecycleAuditActor,
  type ValidatedCustomClaimWriteResult,
  resolveCustomClaimRuntimeSourcesFromEnv,
  resolveTenantUserStoreSourcesFromEnv,
  CanonicalRuntimeUserStore,
  resolveAccountDataContext,
  resolveAccountDataContextByIdentifier,
  resolveTenantMetadataContext,
  type AuthAccountProvisioningInput,
  parseJitAllowedProviderIds,
  jitSettingValuesWellTyped,
  resolveEffectiveSettings,
  updateProfileOnLogin,
  checkEmailRegistration,
  emailDomainAllowed,
  profileAllowsHandle,
  readAuthenticationProfile,
  roleScopeTargetError,
} from '@authrim/ar-lib-core';
import { externalEmailCheckNeeded, providerHandle } from './external-email-check';
import {
  ExternalIdPError,
  ExternalIdPErrorCode,
  type HandleIdentityParams,
  type HandleIdentityResult,
  type StitchingConfig,
  type UserInfo,
  type TokenResponse,
} from '../types';
import {
  findLinkedIdentity,
  createLinkedIdentity,
  updateLinkedIdentity,
  activatePendingLinkedIdentity,
  findPendingLinkedIdentityProvisioning,
} from './linked-identity-store';
import { decrypt, encrypt, getEncryptionKey } from '../utils/crypto';
import { assertExternalProviderUsageAllowed } from './external-usage-gate';

/**
 * Get identity stitching configuration
 * Priority: Cache → KV → Environment Variables → Default
 */
export async function getStitchingConfig(env: Env): Promise<StitchingConfig> {
  // Try KV first
  if (env.SETTINGS) {
    try {
      const kvConfig = await env.SETTINGS.get('identity_stitching');
      if (kvConfig) {
        return JSON.parse(kvConfig);
      }
    } catch {
      // Ignore KV errors, fall through to env vars
    }
  }

  // Fall back to env vars
  return {
    enabled: env.ENABLE_IDENTITY_STITCHING === 'true',
    requireVerifiedEmail: env.ENABLE_IDENTITY_STITCHING_REQUIRE_VERIFIED_EMAIL !== 'false',
  };
}

/**
 * Update a linked user's profile from the provider's claims on login, when the tenant turns
 * `external_idp.jit_update_on_login` on (with JIT provisioning on): the fields the provider chooses,
 * else those the tenant chooses (`external_idp.jit_update_fields`), never the email or the account
 * state. Only claims the
 * provider sends are written. A failure is logged and never fails the login.
 */
async function updateUserProfileFromProvider(
  env: Env,
  tenantId: string,
  userId: string,
  userInfo: UserInfo,
  sources: { coreDb: DatabaseSource; piiDb: DatabaseSource },
  /** The provider's own list (null: the tenant's). */
  providerFields: string[] | null | undefined
): Promise<void> {
  let users: CanonicalRuntimeUserStore;
  try {
    users = new CanonicalRuntimeUserStore({
      coreAdapter: ensureDatabaseAdapter(sources.coreDb, 'identity-stitching-profile-core'),
      piiAdapter: ensureDatabaseAdapter(sources.piiDb, 'identity-stitching-profile-pii'),
      tenantId,
    });
  } catch (error) {
    createLogger()
      .module('IDENTITY-STITCHING')
      .warn('Profile update from the identity provider failed', {
        action: 'profile_update_on_login',
        errorName: error instanceof Error ? error.name : 'Unknown error',
      });
    return;
  }
  await updateProfileOnLogin({
    env,
    tenantId,
    userId,
    claims: userInfo,
    providerFields,
    users,
  });
}

/**
 * Get JIT Provisioning configuration for a tenant: the tenant's `external_idp.jit_*` settings as
 * the Settings API resolves them (tenant, platform, the older `jit_provisioning_config` document,
 * env, defaults). JIT creates accounts, so settings that cannot be read disable it rather than
 * falling back to values that enable it.
 */
export async function getJITConfig(env: Env, tenantId: string): Promise<JITProvisioningConfig> {
  let values: Record<string, unknown>;
  try {
    // Read as saved now, not a cached copy: this decides whether an account is created (and
    // runs only then).
    values = await resolveEffectiveSettings(env, 'external-idp', {
      tenantId,
      fresh: true,
    });
  } catch {
    return { ...DEFAULT_JIT_CONFIG, enabled: false };
  }
  const providerList = values['external_idp.jit_allowed_provider_ids'];
  const role = values['external_idp.jit_default_role_id'];
  // A value of the wrong type is not taken for one that allows more: JIT stays off. The sign-up
  // prediction for prompt=create (ar-lib-core) applies the same check.
  if (
    !jitSettingValuesWellTyped(values) ||
    typeof providerList !== 'string' ||
    typeof role !== 'string'
  ) {
    return { ...DEFAULT_JIT_CONFIG, enabled: false };
  }
  return {
    enabled: values['external_idp.jit_provisioning_enabled'] === true,
    require_verified_email: values['external_idp.jit_require_verified_email'] === true,
    // Only an empty value allows every provider: one that names none allows none.
    allowed_provider_ids: parseJitAllowedProviderIds(providerList),
    // Empty: no default role.
    default_role_id: role,
  };
}

/**
 * An account made from an external identity, held to the sign-up policy of its registration Flow
 * (the one the start named, else the tenant's own): who may sign up (an invitation, the address's
 * domain), whether the Flow's authentication method profile signs people up with this provider,
 * and its `external_email_check`. The email check runs in the Login UI runtime (a session with an
 * email code bound to the interaction), which this callback cannot hold, so a sign-up that needs
 * it is refused and the person signs up by email code instead.
 */
async function assertExternalSignUpAllowed(
  env: Env,
  tenantId: string,
  params: HandleIdentityParams,
  provider: HandleIdentityParams['provider']
): Promise<void> {
  const loaded = params.loadSignUpPolicy ? await params.loadSignUpPolicy() : null;
  if (!loaded) return;
  const { policy, profileRef } = loaded;
  const email = typeof params.userInfo.email === 'string' ? params.userInfo.email : null;
  const refused =
    (policy.eligibility === 'invite' && !params.invitation) ||
    (policy.eligibility === 'domain' &&
      (!email || !emailDomainAllowed(email, policy.allowed_domains)));
  if (refused) {
    throw new ExternalIdPError(
      ExternalIdPErrorCode.JIT_PROVISIONING_DISABLED,
      'This sign-up is not open to this account.',
      { providerName: provider.name }
    );
  }
  if (profileRef !== 'default') {
    const profile = await readAuthenticationProfile(env, tenantId, profileRef);
    // The profile may list the provider by its slug or by its stable id: refused by either.
    const handles = [...new Set([providerHandle(provider), providerHandle({ id: provider.id })])];
    if (!handles.every((handle) => profileAllowsHandle(profile, handle, 'signup'))) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.JIT_PROVISIONING_DISABLED,
        'This provider does not sign people up here.',
        { providerName: provider.name }
      );
    }
  }
  const needed = externalEmailCheckNeeded(policy.external_email_check, {
    email,
    emailVerified: params.userInfo.email_verified,
    trustEmail: provider.trustEmail,
  });
  if (needed) {
    throw new ExternalIdPError(
      ExternalIdPErrorCode.EMAIL_NOT_VERIFIED,
      'The email address needs to be verified by email code before this sign-up can finish.',
      { providerName: provider.name, emailCheck: needed }
    );
  }
}

/**
 * Handle identity after successful provider authentication
 *
 * Flow:
 * 1. If linkingUserId provided → link to that user
 * 2. If existing linked identity → return that user
 * 3. If stitching enabled + email matches verified user → auto-link
 * 4. If JIT provisioning enabled → create new user
 * 5. Error: no account found
 */
export async function handleIdentity(
  env: Env,
  params: HandleIdentityParams
): Promise<HandleIdentityResult> {
  const { provider, userInfo, tokens, linkingUserId, tenantId } = params;
  const rawClaims = params.upstreamClaims ?? userInfo;
  const defaultUserStoreSources = await resolveTenantUserStoreSourcesFromEnv(env, tenantId);

  // 1. Explicit linking to existing account
  if (linkingUserId) {
    // SECURITY: Check if provider requires verified email even for explicit linking
    if (provider.requireEmailVerified && userInfo.email && !userInfo.email_verified) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.EMAIL_NOT_VERIFIED,
        'The email from your external account is not verified. Please verify your email with the provider first.',
        { providerName: provider.name }
      );
    }

    const accountContext = await resolveAccountDataContext(env, {
      tenantId,
      accountId: `account:${linkingUserId}`,
    });
    if (accountContext.legacyUserId !== linkingUserId) {
      throw new Error('external_idp_link_account_mismatch');
    }
    // The external account may already sign in to another account, whose data lives elsewhere:
    // the directory says whose it is before anything is written here.
    let externalOwner: string | null = null;
    try {
      const route = await resolveAccountDataContextByIdentifier(env, {
        tenantId,
        indexKind: 'external_subject',
        identifier: { issuer: provider.id, subject: userInfo.sub },
      });
      externalOwner = route.legacyUserId;
    } catch (routeError) {
      if (!(routeError instanceof Error && routeError.message === 'account_data_route_not_found')) {
        throw routeError;
      }
    }
    if (externalOwner !== null && externalOwner !== linkingUserId) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.ACCOUNT_ALREADY_LINKED,
        'This external account is already linked to another account.',
        { providerName: provider.name }
      );
    }
    const existingIdentity = await findLinkedIdentity(
      env,
      tenantId,
      provider.id,
      userInfo.sub,
      accountContext.piiDb
    );
    if (existingIdentity && existingIdentity.userId !== linkingUserId) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.ACCOUNT_ALREADY_LINKED,
        'This external account is already linked to another account.',
        { providerName: provider.name }
      );
    }
    const identityInput = {
      userId: linkingUserId,
      providerId: provider.id,
      providerUserId: userInfo.sub,
      providerEmail: userInfo.email,
      emailVerified: userInfo.email_verified,
      tokens,
      rawClaims,
      tenantId,
    };
    const linkedIdentityId =
      existingIdentity?.id ??
      (await createLinkedIdentity(env, identityInput, accountContext.piiDb));
    await publishTenantD1ExternalIdpRoute(env, {
      accountContext,
      linkedIdentityId,
      providerId: provider.id,
      providerUserId: userInfo.sub,
    });

    // Log audit event
    await logAuditEvent(env, {
      tenantId,
      userId: linkingUserId,
      action: 'identity_linked',
      resourceType: 'linked_identity',
      resourceId: linkedIdentityId,
      metadata: { providerId: provider.id },
    });

    return {
      status: 'ready',
      userId: linkingUserId,
      isNewUser: false,
      linkedIdentityId,
      stitchedFromExisting: false,
    };
  }

  // 2. Check for existing linked identity
  let externalRoute: Awaited<ReturnType<typeof resolveAccountDataContextByIdentifier>> | undefined;
  try {
    externalRoute = await resolveAccountDataContextByIdentifier(env, {
      tenantId,
      indexKind: 'external_subject',
      identifier: { issuer: provider.id, subject: userInfo.sub },
    });
  } catch (routeError) {
    if (!(routeError instanceof Error && routeError.message === 'account_data_route_not_found')) {
      throw routeError;
    }
  }
  const existingLink = externalRoute
    ? await findLinkedIdentity(env, tenantId, provider.id, userInfo.sub, externalRoute.piiDb)
    : await findLinkedIdentity(
        env,
        tenantId,
        provider.id,
        userInfo.sub,
        defaultUserStoreSources.piiDb
      );
  if (existingLink) {
    // Signing in to an existing account: only with a provider the tenant lets sign people in,
    // decided before anything is written.
    if (params.reauthentication !== true) {
      await assertExternalProviderUsageAllowed(env, tenantId, provider, 'login');
    }
    // The user's profile from the provider, where the tenant turns that on.
    await updateUserProfileFromProvider(
      env,
      existingLink.tenantId,
      existingLink.userId,
      userInfo,
      externalRoute ?? defaultUserStoreSources,
      provider.profileUpdateFields
    );

    // Update tokens and last login
    const updates = { tokens, lastLoginAt: Date.now(), rawClaims };
    if (externalRoute) {
      await updateLinkedIdentity(
        env,
        existingLink.tenantId,
        existingLink.id,
        updates,
        externalRoute.piiDb
      );
    } else {
      await updateLinkedIdentity(
        env,
        existingLink.tenantId,
        existingLink.id,
        updates,
        defaultUserStoreSources.piiDb
      );
    }

    return {
      status: 'ready',
      userId: existingLink.userId,
      isNewUser: false,
      linkedIdentityId: existingLink.id,
      stitchedFromExisting: false,
    };
  }
  if (externalRoute) {
    // The account was provisioned by an earlier sign-in that did not finish; finishing it (its
    // roles, groups and identity) is still a sign-up, so the tenant's switch holds, and a
    // sign-in that may not create an account (lite mode) does not finish it either.
    if (params.accountCreationAllowed === false) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.JIT_PROVISIONING_DISABLED,
        'Automatic account creation is not available for this sign-in.',
        { providerName: provider.name }
      );
    }
    await assertExternalSignUpAllowed(env, tenantId, params, provider);
    await assertExternalProviderUsageAllowed(env, tenantId, provider, 'signup');
    const completed = await completeTenantD1ExternalIdpJIT(env, {
      tenantId,
      userId: externalRoute.legacyUserId,
      providerId: provider.id,
      providerUserId: userInfo.sub,
    });
    await updateLinkedIdentity(
      env,
      tenantId,
      completed.linkedIdentityId,
      {
        tokens,
        lastLoginAt: Date.now(),
        rawClaims,
      },
      externalRoute.piiDb
    );
    return {
      status: 'ready',
      userId: externalRoute.legacyUserId,
      isNewUser: false,
      finishedAccountCreation: true,
      linkedIdentityId: completed.linkedIdentityId,
      stitchedFromExisting: false,
      roles_assigned: completed.roles_assigned,
      groups_joined: completed.groups_joined,
    };
  }

  // 3. Try identity stitching by email
  const stitchingConfig = await getStitchingConfig(env);

  // Check if user with this email already exists
  let emailRoute: Awaited<ReturnType<typeof resolveAccountDataContextByIdentifier>> | undefined;
  if (userInfo.email) {
    try {
      emailRoute = await resolveAccountDataContextByIdentifier(env, {
        tenantId,
        indexKind: 'email_exact',
        identifier: userInfo.email,
      });
    } catch (routeError) {
      if (!(routeError instanceof Error && routeError.message === 'account_data_route_not_found')) {
        throw routeError;
      }
    }
  }
  const existingUser = userInfo.email
    ? await findUserByEmail(env, userInfo.email, tenantId, emailRoute)
    : null;

  if (existingUser) {
    // The sign-in is for an existing account (linked now or asked to be linked first): only with
    // a provider the tenant lets sign people in, decided before anything is written.
    if (params.reauthentication !== true) {
      await assertExternalProviderUsageAllowed(env, tenantId, provider, 'login');
    }
    // User with this email exists - check if we can auto-link
    if (
      stitchingConfig.enabled &&
      provider.autoLinkEmail &&
      userInfo.email &&
      userInfo.email_verified
    ) {
      // Check if local email is verified
      if (!existingUser.email_verified) {
        // Local account email not verified - cannot safely auto-link
        throw new ExternalIdPError(
          ExternalIdPErrorCode.LOCAL_EMAIL_NOT_VERIFIED,
          'Your existing account email is not verified. Please verify your email first.',
          { email: userInfo.email }
        );
      }

      const existingIdentity = emailRoute
        ? await findLinkedIdentity(env, tenantId, provider.id, userInfo.sub, emailRoute.piiDb)
        : null;
      if (existingIdentity && existingIdentity.userId !== existingUser.id) {
        throw new Error('external_idp_stitch_authority_conflict');
      }
      const identityInput = {
        userId: existingUser.id,
        providerId: provider.id,
        providerUserId: userInfo.sub,
        providerEmail: userInfo.email,
        emailVerified: userInfo.email_verified,
        tokens,
        rawClaims,
        tenantId,
      };
      const linkedIdentityId =
        existingIdentity?.id ??
        (emailRoute
          ? await createLinkedIdentity(env, identityInput, emailRoute.piiDb)
          : await createLinkedIdentity(env, identityInput, defaultUserStoreSources.piiDb));
      if (emailRoute) {
        await publishTenantD1ExternalIdpRoute(env, {
          accountContext: emailRoute,
          linkedIdentityId,
          providerId: provider.id,
          providerUserId: userInfo.sub,
        });
      }

      // Log audit event for automatic stitching
      await logAuditEvent(env, {
        tenantId,
        userId: existingUser.id,
        action: 'identity_stitched',
        resourceType: 'linked_identity',
        resourceId: linkedIdentityId,
        metadata: {
          providerId: provider.id,
          stitchReason: 'email_match',
        },
      });

      return {
        status: 'ready',
        userId: existingUser.id,
        isNewUser: false,
        linkedIdentityId,
        stitchedFromExisting: true,
      };
    }

    // Stitching disabled or conditions not met - user must link manually
    throw new ExternalIdPError(
      ExternalIdPErrorCode.ACCOUNT_EXISTS_LINK_REQUIRED,
      'An account with this email already exists. Please log in with your existing credentials first, then link your account.',
      { email: userInfo.email, providerName: provider.name }
    );
  }

  // 4. No existing user - try JIT Provisioning
  if (provider.jitProvisioning) {
    // A sign-in that did not prove what a sign-up asks for (lite mode) creates nothing.
    if (params.accountCreationAllowed === false) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.JIT_PROVISIONING_DISABLED,
        'Automatic account creation is not available for this sign-in.',
        { providerName: provider.name }
      );
    }
    await assertExternalSignUpAllowed(env, tenantId, params, provider);
    // Creating an account is a sign-up: only a provider the tenant lets sign people up does it,
    // decided before anything is written. The login screen merely hides the others.
    await assertExternalProviderUsageAllowed(env, tenantId, provider, 'signup');

    // Check if provider email is verified (if we require it)
    // SECURITY: Check both global setting AND per-provider setting
    const requireVerified = stitchingConfig.requireVerifiedEmail || provider.requireEmailVerified;

    if (requireVerified && userInfo.email && !userInfo.email_verified) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.EMAIL_NOT_VERIFIED,
        'The email from your external account is not verified. Please verify your email with the provider first.',
        { providerName: provider.name }
      );
    }

    // Get JIT provisioning configuration
    const jitConfig = await getJITConfig(env, tenantId);

    // Check if JIT is enabled
    if (!jitConfig.enabled) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.JIT_PROVISIONING_DISABLED,
        'JIT Provisioning is currently disabled. Please contact your administrator.',
        { providerName: provider.name }
      );
    }

    // Check if provider is allowed
    if (
      jitConfig.allowed_provider_ids &&
      jitConfig.allowed_provider_ids.length > 0 &&
      !jitConfig.allowed_provider_ids.includes(provider.id)
    ) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.JIT_PROVISIONING_DISABLED,
        'This provider is not allowed for automatic account creation.',
        { providerName: provider.name, providerId: provider.id }
      );
    }

    // Check verified email requirement from JIT config
    // A required verified email must be there: no email is not a verified one.
    if (jitConfig.require_verified_email && (!userInfo.email || !userInfo.email_verified)) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.EMAIL_NOT_VERIFIED,
        'A verified email is required for automatic account creation.',
        { providerName: provider.name }
      );
    }

    // An invitation that names an email creates an account only for that email; a tenant that
    // requires the invited email to be verified also needs the provider to say it verified it.
    const invitationEmail = externalSignupInvitationEmailCheck(params.invitation, {
      email: userInfo.email,
      emailVerified: userInfo.email_verified,
    });
    if (invitationEmail === 'email_mismatch') {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.INVITATION_EMAIL_MISMATCH,
        'This invitation is for another email address.',
        { providerName: provider.name }
      );
    }
    if (invitationEmail === 'email_not_verified') {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.EMAIL_NOT_VERIFIED,
        'This invitation needs an email your provider has verified.',
        { providerName: provider.name }
      );
    }

    // The address of an account deleted within the retention period, where the tenant blocks
    // re-registration: refused as any other policy denial, without saying it was deleted.
    const registration = await checkEmailRegistration(env, { tenantId, email: userInfo.email });
    if (registration === 'unavailable') {
      throw new Error('external_idp_reregistration_check_unavailable');
    }
    if (registration === 'blocked') {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.POLICY_ACCESS_DENIED,
        'Access denied by policy.',
        { providerName: provider.name }
      );
    }

    const jitParams: JITProvisioningParams = {
      email: userInfo.email,
      emailVerified: userInfo.email_verified || false,
      name: userInfo.name,
      givenName: userInfo.given_name,
      familyName: userInfo.family_name,
      picture: userInfo.picture,
      locale: userInfo.locale,
      identityProviderId: provider.id,
      tenantId,
      rawClaims,
      jitConfig,
      customClaims:
        params.mappedCustomClaims ?? extractMappedCustomClaims(userInfo, provider.attributeMapping),
    };
    const jitResult = await createTenantD1UserWithJITProvisioning(env, {
      ...jitParams,
      providerUserId: userInfo.sub,
      tokens,
    });

    // Check if access was denied by policy
    if (jitResult.denied) {
      const errorCode = mapDenyCodeToErrorCode(jitResult.deny_code);
      throw new ExternalIdPError(
        errorCode,
        jitResult.deny_description || 'Access denied by policy.',
        {
          providerName: provider.name,
          deny_code: jitResult.deny_code,
        }
      );
    }

    if (jitResult.pending) {
      return {
        status: 'pending',
        userId: jitResult.userId,
        isNewUser: true,
        stitchedFromExisting: false,
        accountId: jitResult.pending.accountId,
        operationId: jitResult.pending.operationId,
        providerId: jitResult.pending.providerId,
        providerUserId: jitResult.pending.providerUserId,
      };
    }

    // A provisioned account that is not pending always comes with its activated identity.
    const linkedIdentityId = jitResult.linkedIdentityId;
    if (!linkedIdentityId) {
      throw new Error('external_idp_jit_identity_activation_failed');
    }

    // Log audit event for JIT provisioning
    await logAuditEvent(env, {
      tenantId,
      userId: jitResult.userId,
      action: 'user_jit_provisioned',
      resourceType: 'user',
      resourceId: jitResult.userId,
      metadata: {
        providerId: provider.id,
        roles_assigned: jitResult.roles_assigned,
        groups_joined: jitResult.groups_joined,
        matched_rules: jitResult.matched_rules,
      },
    });

    return {
      status: 'ready',
      userId: jitResult.userId,
      isNewUser: true,
      linkedIdentityId,
      stitchedFromExisting: false,
      roles_assigned: jitResult.roles_assigned,
      groups_joined: jitResult.groups_joined,
      attributes_set: jitResult.attributes_set,
    };
  }

  // 5. JIT disabled and no existing account
  throw new ExternalIdPError(
    ExternalIdPErrorCode.JIT_PROVISIONING_DISABLED,
    'New account registration via external providers is not available. Please register first or contact your administrator.',
    { providerName: provider.name }
  );
}

// =============================================================================
// Helper Functions
// =============================================================================

interface ExistingUser {
  id: string;
  email: string;
  email_verified: boolean;
}

async function resolveUserStoreAdapters(
  env: Env,
  tenantId: string,
  accountContext?: Awaited<ReturnType<typeof resolveAccountDataContextByIdentifier>>
): Promise<{
  coreSource: DatabaseSource;
  coreAdapter: DatabaseAdapter;
  piiAdapter: DatabaseAdapter | null;
}> {
  if (accountContext) {
    return {
      coreSource: accountContext.coreDb,
      coreAdapter: ensureDatabaseAdapter(accountContext.coreDb, 'identity-stitching-core'),
      piiAdapter: ensureDatabaseAdapter(accountContext.piiDb, 'identity-stitching-pii'),
    };
  }
  const sources = await resolveTenantUserStoreSourcesFromEnv(env, tenantId);
  return {
    coreSource: sources.coreDb,
    coreAdapter: ensureDatabaseAdapter(sources.coreDb, 'identity-stitching-core'),
    piiAdapter: sources.piiDb
      ? ensureDatabaseAdapter(sources.piiDb, 'identity-stitching-pii')
      : null,
  };
}

/**
 * Find user by email
 * PII/Non-PII DB separation: email lookup uses PII DB, status verification uses Core DB
 */
async function findUserByEmail(
  env: Env,
  email: string,
  tenantId: string,
  accountContext?: Awaited<ReturnType<typeof resolveAccountDataContextByIdentifier>>
): Promise<ExistingUser | null> {
  const { coreAdapter, piiAdapter } = await resolveUserStoreAdapters(env, tenantId, accountContext);
  if (!piiAdapter) return null;
  const runtimeUsers = new CanonicalRuntimeUserStore({ coreAdapter, piiAdapter, tenantId });
  const user = await runtimeUsers.findByEmail(email.toLowerCase());
  if (!user) return null;

  return {
    id: user.id,
    email: user.email ?? email.toLowerCase(),
    email_verified: user.email_verified === 1,
  };
}

interface CreateUserParams {
  email?: string;
  emailVerified: boolean;
  name?: string;
  givenName?: string;
  familyName?: string;
  picture?: string;
  locale?: string;
  identityProviderId: string;
  tenantId: string;
}

const CUSTOM_CLAIM_TARGET_PREFIXES = ['custom_claims.', 'custom_fields.'] as const;

function getCustomClaimFieldKey(targetClaim: string): string | null {
  for (const prefix of CUSTOM_CLAIM_TARGET_PREFIXES) {
    if (targetClaim.startsWith(prefix) && targetClaim.length > prefix.length) {
      return targetClaim.slice(prefix.length);
    }
  }

  return null;
}

function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let current: unknown = obj;

  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }

  return current;
}

function normalizeCustomClaimValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const normalized = normalizeCustomClaimValue(entry);
      if (normalized !== undefined) {
        return normalized;
      }
    }
    return undefined;
  }

  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    return value;
  }

  return undefined;
}

/**
 * Provider attributeMapping can target both standard OIDC claims and
 * custom Authrim claims. Reserve:
 * - custom_claims.<field_key>
 * - custom_fields.<field_key>
 */
function extractMappedCustomClaims(
  userInfo: UserInfo,
  attributeMapping: Record<string, string>
): Record<string, unknown> {
  const customClaims: Record<string, unknown> = {};

  for (const [targetClaim, sourcePath] of Object.entries(attributeMapping)) {
    const fieldKey = getCustomClaimFieldKey(targetClaim);
    if (!fieldKey) {
      continue;
    }

    const normalized = normalizeCustomClaimValue(getNestedValue(userInfo, sourcePath));
    if (normalized !== undefined) {
      customClaims[fieldKey] = normalized;
    }
  }

  return customClaims;
}

async function validateProvisionedCustomClaims(
  env: Env,
  tenantId: string,
  submitted: Record<string, unknown>,
  customClaimSources?: Awaited<ReturnType<typeof resolveCustomClaimRuntimeSourcesFromEnv>>
): Promise<ValidatedCustomClaimWriteResult> {
  const resolvedCustomClaimSources =
    customClaimSources ?? (await resolveCustomClaimRuntimeSourcesFromEnv(env, tenantId));
  if (!resolvedCustomClaimSources.nonPiiDb || !resolvedCustomClaimSources.piiDb) {
    throw new Error('identity_stitching_account_runtime_sources_required');
  }
  const validation = await validateCustomClaimWrite({
    db: resolvedCustomClaimSources.nonPiiDb,
    dbPii: resolvedCustomClaimSources.piiDb,
    schemaDb: resolvedCustomClaimSources.schemaDb,
    tenantId,
    submitted,
    requireCompleteRecord: true,
  });

  if (!validation.ok) {
    throw new ExternalIdPError(
      ExternalIdPErrorCode.REQUIRED_CUSTOM_CLAIMS_MISSING,
      'Automatic account creation requires additional profile attributes that are not available from the external provider.',
      {
        validationError: validation.error,
        missingRequiredFields: validation.missingRequiredFields,
      }
    );
  }

  return validation;
}

interface AuditEventParams {
  tenantId: string;
  userId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  metadata?: Record<string, unknown>;
}

/**
 * Log audit event
 */
async function logAuditEvent(env: Env, params: AuditEventParams): Promise<void> {
  try {
    await createAuditLog(env, {
      userId: params.userId,
      tenantId: params.tenantId,
      action: params.action,
      resource: params.resourceType,
      resourceId: params.resourceId,
      ipAddress: 'system',
      userAgent: 'identity-stitching',
      metadata: JSON.stringify(params.metadata || {}),
      severity: 'info',
    });
  } catch (error) {
    // Don't fail the main operation if audit logging fails
    // PII Protection: Don't log full error (may contain DB details)
    const log = createLogger().module('IDENTITY-STITCHING');
    log.error('Failed to log audit event', {
      action: 'audit_log',
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
  }
}

/**
 * Check if user has passkey credentials
 */
export async function hasPasskeyCredential(
  env: Env,
  tenantId: string,
  userId: string,
  accountContext?: Awaited<ReturnType<typeof resolveAccountDataContextByIdentifier>>
): Promise<boolean> {
  const { coreAdapter } = await resolveUserStoreAdapters(env, tenantId, accountContext);
  const result = await coreAdapter.queryOne<{ count: number }>(
    'SELECT COUNT(*) as count FROM passkeys WHERE tenant_id = ? AND user_id = ?',
    [tenantId, userId]
  );

  return (result?.count || 0) > 0;
}

// =============================================================================
// JIT Provisioning with Policy Evaluation
// =============================================================================

interface JITProvisioningParams extends CreateUserParams {
  rawClaims: Record<string, unknown>;
  jitConfig: JITProvisioningConfig;
  customClaims: Record<string, unknown>;
}

interface JITProvisioningResult {
  userId: string;
  denied: boolean;
  deny_code?: DenyErrorCode;
  deny_description?: string;
  matched_rules: string[];
  roles_assigned: Array<{
    role_id: string;
    scope_type: string;
    scope_target: string;
  }>;
  groups_joined: string[];
  attributes_set: Array<{
    name: string;
    value: string;
  }>;
  linkedIdentityId?: string;
  pending?: {
    accountId: string;
    operationId: string;
    providerId: string;
    providerUserId: string;
  };
}

/** What applying a stored plan gives: always the identity it activated (or found active). */
type AppliedJitPlan = Required<
  Pick<JITProvisioningResult, 'linkedIdentityId' | 'roles_assigned' | 'groups_joined'>
>;

interface TenantD1JITProvisioningParams extends JITProvisioningParams {
  providerUserId: string;
  tokens: TokenResponse;
}

interface TenantD1JITPlan {
  /** 2: organisations replaced by the groups the matched rules join. */
  schemaVersion: 2;
  customClaimValidation: ValidatedCustomClaimWriteResult;
  /** The groups the matched rules join, each with the rule that joins it. */
  groupJoins: Array<{ groupId: string; ruleId: string }>;
  roleAssignments: Array<{ roleId: string; scopeType: string; scopeTarget: string }>;
  defaultRoleId: string | null;
  matchedRules: string[];
  attributesSet: Array<{ name: string; value: string }>;
}

type JITRoleAssignment = TenantD1JITPlan['roleAssignments'][number];

function uniqueRoleAssignments(roles: JITRoleAssignment[]): JITRoleAssignment[] {
  const seen = new Set<string>();
  return roles.filter((role) => {
    const key = `${role.roleId}\u0000${role.scopeType}\u0000${role.scopeTarget}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('external_idp_jit_value_invalid');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  throw new Error('external_idp_jit_value_invalid');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function publishTenantD1ExternalIdpRoute(
  env: Env,
  input: {
    accountContext: Awaited<ReturnType<typeof resolveAccountDataContextByIdentifier>>;
    linkedIdentityId: string;
    providerId: string;
    providerUserId: string;
  }
): Promise<void> {
  const provisioner = env.EXTERNAL_IDP_ACCOUNT_PROVISIONER;
  if (!provisioner) throw new Error('external_idp_account_provisioner_unavailable');
  const stableInput = canonicalJson({
    tenantId: input.accountContext.tenantId,
    accountId: input.accountContext.accountId,
    userId: input.accountContext.legacyUserId,
    linkedIdentityId: input.linkedIdentityId,
    providerId: input.providerId,
    providerUserId: input.providerUserId,
  });
  const digest = await sha256Hex(stableInput);
  const operationId = `external-idp-route-${digest.slice(0, 32)}`;
  const result = await provisioner.publishExternalIdpRoute({
    schemaVersion: 1,
    operationId,
    idempotencyKey: `auth-external-idp-route:${digest}`,
    tenantId: input.accountContext.tenantId,
    accountId: input.accountContext.accountId,
    userId: input.accountContext.legacyUserId,
    linkedIdentityId: input.linkedIdentityId,
    providerId: input.providerId,
    providerUserId: input.providerUserId,
  });
  if (
    result.operationId !== operationId ||
    result.accountId !== input.accountContext.accountId ||
    (result.status !== 201 && result.status !== 202)
  ) {
    throw new Error('external_idp_route_publication_response_invalid');
  }
}

/** The identity a completed JIT hands on: its stored id must be a non-empty string. */
function assertLinkedIdentityId(id: unknown): string {
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error('external_idp_jit_identity_id_invalid');
  }
  return id;
}

async function applyTenantD1JITPlan(
  env: Env,
  input: {
    tenantId: string;
    userId: string;
    providerId: string;
    providerUserId: string;
    plan: TenantD1JITPlan;
  }
): Promise<AppliedJitPlan> {
  const account = await resolveAccountDataContextByIdentifier(env, {
    tenantId: input.tenantId,
    indexKind: 'external_subject',
    identifier: { issuer: input.providerId, subject: input.providerUserId },
  });
  if (account.legacyUserId !== input.userId) {
    throw new Error('external_idp_jit_account_route_mismatch');
  }
  const pending = await findPendingLinkedIdentityProvisioning(
    env,
    input.tenantId,
    input.providerId,
    input.providerUserId,
    account.piiDb
  );
  if (!pending) {
    const active = await findLinkedIdentity(
      env,
      input.tenantId,
      input.providerId,
      input.providerUserId,
      account.piiDb
    );
    if (active?.userId === input.userId) {
      return {
        linkedIdentityId: assertLinkedIdentityId(active.id),
        roles_assigned: [],
        groups_joined: [],
      };
    }
  }
  if (!pending || pending.userId !== input.userId) {
    throw new Error('external_idp_jit_pending_identity_not_found');
  }
  // Checked before anything is written: the stored id is what the sign-in goes on with.
  const pendingId = assertLinkedIdentityId(pending.id);

  const customClaimSources = await resolveCustomClaimRuntimeSourcesFromEnv(env, input.tenantId);
  await persistCustomClaimWrite({
    db: account.coreDb,
    dbPii: account.piiDb,
    schemaDb: customClaimSources.schemaDb,
    tenantId: input.tenantId,
    userId: input.userId,
    validation: input.plan.customClaimValidation,
  });

  // Groups and roles are defined in the tenant metadata database; the user's memberships and
  // assignments go to its account database.
  const rbac: TenantRBACDatabases = {
    metadata: (await resolveTenantMetadataContext(env, input.tenantId)).coreDb,
    account: account.coreDb,
  };
  const groupsJoined: string[] = [];
  let refusedGroups = 0;
  for (const join of input.plan.groupJoins) {
    try {
      // A membership the rule owns (assignment_source 'rule'); the user's claims are invalidated.
      await upsertGroupMembership(
        rbac,
        input.tenantId,
        input.userId,
        { groupId: join.groupId, source: 'rule', sourceRef: `role_assignment_rule:${join.ruleId}` },
        env.REBAC_CACHE
      );
      groupsJoined.push(join.groupId);
    } catch (error) {
      // A group carrying a role below its wildcard tier is not joined (refused, not failed).
      if (error instanceof Error && error.message === 'role_grant_tier_below_wildcard') {
        refusedGroups += 1;
        continue;
      }
      // A group deleted since the rule was saved is not joined; the sign-up goes on.
      if (!(error instanceof Error && error.message === 'group_not_found')) throw error;
      createLogger()
        .module('IDENTITY-STITCHING')
        .warn('JIT rule group not found; not joined', { tenantId: input.tenantId });
    }
  }

  if (refusedGroups > 0) {
    createLogger()
      .module('IDENTITY-STITCHING')
      .warn('JIT rule groups refused: they carry a role below its wildcard grant tier', {
        tenantId: input.tenantId,
        refusedGroups,
      });
  }

  const rolesAssigned: JITProvisioningResult['roles_assigned'] = [];
  // The default role is for a sign-up no rule matched. A matched rule decides the sign-up even
  // when it gives no role (it only joins groups), or its role is refused as not assignable: the
  // default role is not given in its place.
  let refusedRoles = 0;
  for (const role of input.plan.roleAssignments) {
    const assigned = await assignScopedRoleToUser(
      rbac,
      input.userId,
      role.roleId,
      role.scopeType,
      role.scopeTarget,
      input.tenantId
    );
    if (
      assigned.code === 'role_not_assignable' ||
      assigned.code === 'role_grant_tier_below_wildcard'
    )
      refusedRoles += 1;
    if (assigned.success) {
      rolesAssigned.push({
        role_id: role.roleId,
        scope_type: role.scopeType,
        scope_target: role.scopeTarget,
      });
    }
  }
  if (rolesAssigned.length === 0 && refusedRoles > 0 && input.plan.defaultRoleId) {
    createLogger()
      .module('IDENTITY-STITCHING')
      .warn('JIT roles refused as not assignable; the default role is not given', {
        tenantId: input.tenantId,
        refusedRoles,
      });
  } else if (input.plan.matchedRules.length === 0 && input.plan.defaultRoleId) {
    // A global role has an empty target, as the admin API and the role readers expect.
    const scopeTarget = '';
    const scopeType = 'global';
    const assigned = await assignScopedRoleToUser(
      rbac,
      input.userId,
      input.plan.defaultRoleId,
      scopeType,
      scopeTarget,
      input.tenantId
    );
    if (assigned.success) {
      rolesAssigned.push({
        role_id: input.plan.defaultRoleId,
        scope_type: scopeType,
        scope_target: scopeTarget,
      });
    }
  }

  await syncUserLifecycleState({
    db: account.coreDb,
    dbPii: account.piiDb,
    schemaDb: customClaimSources.schemaDb,
    stateDb: ensureDatabaseAdapter(account.coreDb, 'external-idp-jit-lifecycle'),
    tenantId: input.tenantId,
    userId: input.userId,
    accountAuthenticationEnv: env,
    lifecycleAudit: accountLifecycleAuditFromEnv(
      env,
      'user.lifecycle_changed',
      systemLifecycleAuditActor('external-idp-jit')
    ),
  });
  await activatePendingLinkedIdentity(env, pending, account.piiDb);
  return {
    linkedIdentityId: pendingId,
    roles_assigned: rolesAssigned,
    groups_joined: groupsJoined,
  };
}

/**
 * Reads a stored JIT plan, refusing one outside the limits (at most 64 group joins, 128 role
 * assignments, 128 matched rules and 128 attributes; roles of a scope and target of this tenant).
 * The same check runs on the plan built at sign-up, before the account is created, so a plan
 * outside them is refused there (`external_idp_jit_plan_invalid`) instead of on resume.
 */
function parseTenantD1JITPlan(value: string, tenantId: string): TenantD1JITPlan {
  if (new TextEncoder().encode(value).byteLength > 20 * 1024) {
    throw new Error('external_idp_jit_plan_invalid');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('external_idp_jit_plan_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('external_idp_jit_plan_invalid');
  }
  const plan = parsed as Record<string, unknown>;
  const validation = plan.customClaimValidation as Record<string, unknown> | undefined;
  const boundedString = (candidate: unknown, maximumLength = 256): candidate is string =>
    typeof candidate === 'string' && candidate.length > 0 && candidate.length <= maximumLength;
  const boundedStringArray = (candidate: unknown, maximumEntries: number): candidate is string[] =>
    Array.isArray(candidate) &&
    candidate.length <= maximumEntries &&
    candidate.every((entry) => boundedString(entry));
  const boundedStringMap = (candidate: unknown): candidate is Record<string, string> =>
    candidate !== null &&
    typeof candidate === 'object' &&
    !Array.isArray(candidate) &&
    Object.keys(candidate).length <= 64 &&
    Object.entries(candidate).every(
      ([key, entry]) => boundedString(key, 128) && boundedString(entry, 16 * 1024)
    );
  if (
    plan.schemaVersion !== 2 ||
    Object.keys(plan).length !== 7 ||
    !validation ||
    validation.ok !== true ||
    !Array.isArray(validation.schemas) ||
    validation.schemas.length > 64 ||
    !validation.schemas.every(
      (schema) =>
        schema !== null &&
        typeof schema === 'object' &&
        !Array.isArray(schema) &&
        boundedString((schema as Record<string, unknown>).field_key, 128) &&
        boundedString((schema as Record<string, unknown>).field_type, 64)
    ) ||
    !boundedStringMap(validation.nonPiiValues) ||
    !boundedStringMap(validation.piiValues) ||
    !boundedStringArray(validation.nonPiiKeysToDelete, 64) ||
    !boundedStringArray(validation.piiKeysToDelete, 64) ||
    !Array.isArray(plan.groupJoins) ||
    plan.groupJoins.length > 64 ||
    !(plan.groupJoins as unknown[]).every(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        Object.keys(entry).length === 2 &&
        boundedString((entry as Record<string, unknown>).groupId) &&
        boundedString((entry as Record<string, unknown>).ruleId)
    ) ||
    !Array.isArray(plan.roleAssignments) ||
    plan.roleAssignments.length > 128 ||
    !plan.roleAssignments.every(
      (value) =>
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).length === 3 &&
        boundedString((value as Record<string, unknown>).roleId) &&
        // A scope the readers know, with a target of that scope (a global role has an empty
        // target); the removed `org` scope is not.
        typeof (value as Record<string, unknown>).scopeTarget === 'string' &&
        ((value as Record<string, unknown>).scopeTarget as string).length <= 256 &&
        roleScopeTargetError(
          (value as Record<string, unknown>).scopeType,
          (value as Record<string, unknown>).scopeTarget,
          tenantId
        ) === null
    ) ||
    (plan.defaultRoleId !== null && !boundedString(plan.defaultRoleId)) ||
    !boundedStringArray(plan.matchedRules, 128) ||
    !Array.isArray(plan.attributesSet) ||
    plan.attributesSet.length > 128 ||
    !plan.attributesSet.every(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        Object.keys(entry).length === 2 &&
        boundedString((entry as Record<string, unknown>).name, 128) &&
        boundedString((entry as Record<string, unknown>).value, 4096)
    )
  ) {
    throw new Error('external_idp_jit_plan_invalid');
  }
  return parsed as TenantD1JITPlan;
}

export async function completeTenantD1ExternalIdpJIT(
  env: Env,
  input: {
    tenantId: string;
    userId: string;
    providerId: string;
    providerUserId: string;
  }
): Promise<AppliedJitPlan> {
  const account = await resolveAccountDataContextByIdentifier(env, {
    tenantId: input.tenantId,
    indexKind: 'external_subject',
    identifier: { issuer: input.providerId, subject: input.providerUserId },
  });
  if (account.legacyUserId !== input.userId) {
    throw new Error('external_idp_jit_account_route_mismatch');
  }
  const pending = await findPendingLinkedIdentityProvisioning(
    env,
    input.tenantId,
    input.providerId,
    input.providerUserId,
    account.piiDb
  );
  if (!pending) {
    const active = await findLinkedIdentity(
      env,
      input.tenantId,
      input.providerId,
      input.providerUserId,
      account.piiDb
    );
    if (active?.userId === input.userId) {
      return {
        linkedIdentityId: assertLinkedIdentityId(active.id),
        roles_assigned: [],
        groups_joined: [],
      };
    }
  }
  if (!pending || pending.userId !== input.userId) {
    throw new Error('external_idp_jit_pending_identity_not_found');
  }
  const plan = parseTenantD1JITPlan(
    await decrypt(pending.profileDataEncrypted, getEncryptionKey(env)),
    input.tenantId
  );
  return applyTenantD1JITPlan(env, { ...input, plan });
}

export const completeExternalIdpJIT = completeTenantD1ExternalIdpJIT;

async function createTenantD1UserWithJITProvisioning(
  env: Env,
  params: TenantD1JITProvisioningParams
): Promise<JITProvisioningResult> {
  if (!env.EXTERNAL_IDP_ACCOUNT_PROVISIONER) {
    throw new Error('external_idp_account_provisioner_unavailable');
  }
  const userStoreSources = await resolveTenantUserStoreSourcesFromEnv(env, params.tenantId);
  const customClaimSources = {
    schemaDb: (await resolveTenantMetadataContext(env, params.tenantId)).coreDb,
    nonPiiDb: userStoreSources.coreDb,
    piiDb: userStoreSources.piiDb,
  };
  const tenantMetadata = await resolveTenantMetadataContext(env, params.tenantId);
  const customClaimValidation = await validateProvisionedCustomClaims(
    env,
    params.tenantId,
    params.customClaims,
    customClaimSources
  );
  const result: JITProvisioningResult = {
    userId: '',
    denied: false,
    matched_rules: [],
    roles_assigned: [],
    groups_joined: [],
    attributes_set: [],
  };

  let emailDomainHash: string | undefined;
  let emailDomainHashVersion: number | undefined;
  if (params.email?.includes('@')) {
    const hashConfig = await getEmailDomainHashConfig(env);
    const hashResult = await generateEmailDomainHashWithVersion(params.email, hashConfig);
    emailDomainHash = hashResult.hash;
    emailDomainHashVersion = hashResult.version;
  }
  const ruleResult = await createRuleEvaluator(tenantMetadata.coreDb, env.SETTINGS).evaluate({
    email_domain_hash: emailDomainHash,
    email_domain_hash_version: emailDomainHashVersion,
    email_verified: params.emailVerified,
    idp_claims: params.rawClaims,
    provider_id: params.identityProviderId,
    user_type: 'end_user',
    tenant_id: params.tenantId,
  });
  if (ruleResult.denied) {
    return {
      ...result,
      denied: true,
      deny_code: ruleResult.deny_code,
      deny_description: ruleResult.deny_description,
      matched_rules: ruleResult.matched_rules,
    };
  }

  // Joining a group is the matched rules' (join_group); no entry is refused for want of a group.
  const groupJoins = ruleResult.groups_to_join.map((join) => ({
    groupId: join.group_id,
    ruleId: join.rule_id,
  }));

  const roleAssignments = uniqueRoleAssignments([
    ...ruleResult.roles_to_assign
      .map((role) => ({
        roleId: role.role_id,
        scopeType: role.scope_type,
        scopeTarget: role.scope_target,
      }))
      // Only a scope the readers know, with a target of that scope: a scoped role without a
      // target, or of the removed `org` scope, is never given.
      .filter(
        (role) => roleScopeTargetError(role.scopeType, role.scopeTarget, params.tenantId) === null
      ),
  ]);
  const plan: TenantD1JITPlan = {
    schemaVersion: 2,
    customClaimValidation,
    groupJoins,
    roleAssignments,
    // An empty role ID is none.
    defaultRoleId: params.jitConfig.default_role_id || null,
    matchedRules: ruleResult.matched_rules,
    attributesSet: ruleResult.attributes_to_set ?? [],
  };
  const planJson = canonicalJson(plan);
  if (new TextEncoder().encode(planJson).byteLength > 20 * 1024) {
    throw new Error('external_idp_jit_plan_too_large');
  }
  // The limits the resume reads the plan with, checked before the account is requested: a plan
  // it would refuse (more than 64 group joins, say) is refused now, not after the account exists.
  parseTenantD1JITPlan(planJson, params.tenantId);
  const identityDigest = await sha256Hex(
    `${params.tenantId}\u0000${params.identityProviderId}\u0000${params.providerUserId}`
  );
  const candidateUserId = crypto.randomUUID();
  const email = (params.email ?? `${identityDigest}@external.authrim.local`).toLowerCase();
  const runtimeUser: AuthAccountProvisioningInput['runtimeUser'] = {
    active: true,
    emailVerified: params.emailVerified,
    userType: 'end_user',
    displayName: params.name ?? null,
    sourceRef: 'auth:external_idp',
    piiFields: {
      email: true,
      given_name: params.givenName !== undefined,
      family_name: params.familyName !== undefined,
      picture: params.picture !== undefined,
      locale: params.locale !== undefined,
    },
    sensitiveValues: {
      email,
      given_name: params.givenName ?? null,
      family_name: params.familyName ?? null,
      picture: params.picture ?? null,
      locale: params.locale ?? null,
    },
    inlineProfileFields: {
      ...(emailDomainHash ? { email_domain_hash: emailDomainHash } : {}),
      ...(emailDomainHashVersion ? { email_domain_hash_version: emailDomainHashVersion } : {}),
    },
  };
  const stableRequest = canonicalJson({
    schemaVersion: 1,
    tenantId: params.tenantId,
    flow: 'external_idp',
    email,
    externalSubject: { issuer: params.identityProviderId, subject: params.providerUserId },
    runtimeUser,
    plan,
  });
  const encryptionKey = getEncryptionKey(env);
  const now = Date.now();
  const request: AuthAccountProvisioningInput = {
    schemaVersion: 1,
    operationId: `account-create-${crypto.randomUUID()}`,
    idempotencyKey: `auth-account:${await sha256Hex(stableRequest)}`,
    tenantId: params.tenantId,
    candidateUserId,
    flow: 'external_idp',
    email,
    externalSubject: { issuer: params.identityProviderId, subject: params.providerUserId },
    externalIdentity: {
      id: `external-link-${identityDigest.slice(0, 32)}`,
      providerId: params.identityProviderId,
      providerUserId: params.providerUserId,
      providerEmail: params.email?.toLowerCase() ?? null,
      emailVerified: params.emailVerified,
      accessTokenEncrypted: await encrypt(params.tokens.access_token, encryptionKey),
      refreshTokenEncrypted: params.tokens.refresh_token
        ? await encrypt(params.tokens.refresh_token, encryptionKey)
        : null,
      tokenExpiresAt: params.tokens.expires_in ? now + params.tokens.expires_in * 1000 : null,
      rawClaimsJson: JSON.stringify(params.rawClaims),
      profileDataEncrypted: await encrypt(planJson, encryptionKey),
    },
    runtimeUser,
  };
  const provisioned =
    await env.EXTERNAL_IDP_ACCOUNT_PROVISIONER.provisionExternalIdpAccount(request);
  result.userId = provisioned.userId;
  result.matched_rules = ruleResult.matched_rules;
  result.attributes_set = ruleResult.attributes_to_set;
  if (provisioned.status === 202) {
    result.pending = {
      accountId: provisioned.accountId,
      operationId: provisioned.operationId,
      providerId: params.identityProviderId,
      providerUserId: params.providerUserId,
    };
    return result;
  }
  const applied = await applyTenantD1JITPlan(env, {
    tenantId: params.tenantId,
    userId: provisioned.userId,
    providerId: params.identityProviderId,
    providerUserId: params.providerUserId,
    plan,
  });
  return { ...result, ...applied };
}

/**
 * Map deny_code to ExternalIdPErrorCode
 */
function mapDenyCodeToErrorCode(denyCode?: DenyErrorCode): ExternalIdPErrorCode {
  switch (denyCode) {
    case 'interaction_required':
      return ExternalIdPErrorCode.POLICY_INTERACTION_REQUIRED;
    case 'login_required':
      return ExternalIdPErrorCode.POLICY_LOGIN_REQUIRED;
    case 'access_denied':
    default:
      return ExternalIdPErrorCode.POLICY_ACCESS_DENIED;
  }
}
