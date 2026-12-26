/**
 * Readiness of the tenant runtime a new environment creates (tenant `default`): every condition it
 * needs to serve, each checked in turn, the first failure thrown as a named code
 * (TenantReadinessError). It reads through the tenant's own Env and its SELECT-only connections
 * only, and runs only once the tenant is prepared (see tenant-phase.ts).
 *
 * The results are kept for a short while (`cacheTtlMs`, default 5 s); a failure is never kept for
 * longer than 5 s. Concurrent checks share one run.
 *
 * The login Flow profile and the login client with its approved origin are checked by
 * AwsTenantLoginFlowCheck: by default the tenant-default login Flow, passkey only, over the
 * tenant's Core connection (passkeyOnlyOidcLoginFlowCheck); a test may inject another.
 */
import { resolveEffectiveSettings, type Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { readTenantRuntimeBootstrapPhase } from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { TOKEN_REVOCATION_MAX_TTL_SECONDS } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { protocolSurface } from '@authrim/ar-lib-core/utils/protocol-surface';
import { getRegionShardConfig } from '@authrim/ar-lib-core/utils/region-sharding';
import { tokenFamilyIds } from '@authrim/ar-lib-core/utils/token-family';
import { assertAwsEventPolicyReady } from '../event-runtime';
import { assertPasskeyOnlyOidcFlowReady } from '../ui/passkey-flow-profile';
import { KMS_PROBE_UNAVAILABLE, type KmsProbe } from '../keys/kms-probe';
import { tenantSignInSecretRefs } from '../keys/tenant-secret-refs';
import {
  assertAwsFreshEndUserGrantsReady,
  type AwsFreshEndUserGrantRoles,
} from './end-user-grants';
import { assertIdentityMappingDependenciesReady } from './identity-mapping-readiness';
import {
  assertLoginFlowFeaturesReady,
  assertLoginUiProfileReady,
  assertPasskeyLoginMethodsReady,
  type SettingsKeyReader,
} from './login-settings-checks';
import { OIDC_PROTOCOL_SURFACE_INVALID } from './oidc-surface';
import type { AwsTenantRoleConnections } from './tenant-connections';
import { TENANT_PHASE_UNAVAILABLE } from './tenant-phase';
import { keepSqlState } from '../logging/diagnostics';

export const DEFAULT_TENANT_READINESS_CACHE_TTL_MS = 5_000;
/** The longest a failed readiness is ever remembered. */
export const MAX_TENANT_READINESS_FAILURE_TTL_MS = 5_000;
/** The login client the tenant's login UI signs in with. */
export const AWS_LOGIN_UI_CLIENT_ID = 'login-ui';

/**
 * The deployment this runtime serves (its issuer and login UI origins and its token family id)
 * differs from the one environment maintenance recorded with the tenant's phase, or none was
 * recorded: the tenant was prepared for another deployment and must never be served by this one.
 */
export const AWS_TENANT_DEPLOYMENT_MISMATCH = 'aws_tenant_deployment_mismatch';

/**
 * The Env lacks a port sign-in needs: the authorization code store, the token revocation store,
 * the session client store or the refresh family store of the auth state ports, or the identity
 * mapping or named profile ports.
 */
export const AWS_TENANT_RUNTIME_PORTS_UNAVAILABLE = 'aws_tenant_runtime_ports_unavailable';
/**
 * The tenant's refresh token lifetime (its settings, or the environment's default) is one the
 * refresh family store cannot keep: a refresh token living longer than the revocation store's
 * ceiling (400 days), or a family that every rotation renews with no absolute end (or an end past
 * that ceiling), which nothing could ever clean up.
 */
export const AWS_REFRESH_TOKEN_LIFETIME_UNSUPPORTED = 'aws_refresh_token_lifetime_unsupported';
/**
 * A secret sign-in reads from the tenant's key state (the consent IP salt, the default identifier
 * salt, the mapping hash secret, the subject reference secret) does not exist or cannot be read.
 */
export const AWS_TENANT_SIGN_IN_SECRET_UNAVAILABLE = 'aws_tenant_sign_in_secret_unavailable';
/** The state database still has a database function an earlier schema created. */
export const AWS_RUNTIME_SCHEMA_LEGACY_FUNCTION = 'aws_runtime_schema_legacy_function';

/** A readiness failure; `message` is the code and carries nothing else. */
export class TenantReadinessError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'TenantReadinessError';
  }
}

/**
 * Checks the tenant-default login Flow (passkey only) and the login client with its approved
 * origin, over the tenant's Core connection. Throws a named error:
 * `aws_login_flow_profile_unsupported` (or a finer assignment/version code),
 * `aws_login_client_unavailable`, `aws_login_origin_unavailable`.
 */
export type AwsTenantLoginFlowCheck = (input: {
  coreDb: DatabaseAdapter;
  tenantId: string;
  loginUiOrigin: string;
  clientId: string;
}) => Promise<void>;

/**
 * The check the tenant runtime uses: the tenant-default login Flow published and passkey only
 * (no completion block, or an OpenID Connect one), then the login client and its approved origin.
 * Reads only Core tables the end-user role may SELECT.
 */
export const passkeyOnlyOidcLoginFlowCheck: AwsTenantLoginFlowCheck = ({
  coreDb,
  tenantId,
  loginUiOrigin,
  clientId,
}) => assertPasskeyOnlyOidcFlowReady(coreDb, tenantId, loginUiOrigin, clientId);

/** Each login role over its own connection (tenant-connections.ts). */
export interface AwsTenantReadinessInput extends AwsTenantRoleConnections {
  tenantId: string;
  /** The tenant's Env (fresh-tenant-env.ts). */
  env: Env;
  loginUiOrigin: string;
  /** The state database's AWS runtime schema check (assertAwsRuntimeSchemaReady). */
  assertStateReady(this: void): Promise<void>;
  kmsProbe: KmsProbe;
  /** Default: passkeyOnlyOidcLoginFlowCheck. */
  loginFlow?: AwsTenantLoginFlowCheck;
  /**
   * Default: assertAwsFreshEndUserGrantsReady (PostgreSQL only). A test over another engine,
   * which has no privilege catalogue, passes its own.
   */
  assertGrantsReady?: (input: AwsFreshEndUserGrantRoles) => Promise<void>;
}

/** Run `check`; a failure whose message is one of `codes` keeps it, any other becomes `fallback`. */
async function step(
  fallback: string,
  codes: readonly string[],
  check: () => unknown
): Promise<void> {
  try {
    await check();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    throw keepSqlState(
      new TenantReadinessError(codes.includes(message) ? message : fallback),
      error
    );
  }
}

/** The tenant's settings could not be read. */
export const AWS_TENANT_SETTINGS_UNAVAILABLE = 'aws_tenant_settings_unavailable';
const METHOD_CODES = [
  'aws_passkey_settings_missing',
  'aws_passkey_settings_invalid',
  'aws_passkey_method_disabled',
  'aws_login_methods_unsupported',
  'aws_external_providers_unsupported',
  'aws_human_verification_unsupported',
];

function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * Whether the refresh family store can keep the refresh tokens these `oauth` settings issue, read
 * as the token endpoint reads them: a token lives `refresh_token_expiry`; with rotation and the
 * sliding window on, every rotation renews the family, which then ends only at the absolute
 * expiry (when it is on and positive).
 */
export function refreshTokenLifetimeSupported(values: Record<string, unknown>): boolean {
  const within = (seconds: number) =>
    Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= TOKEN_REVOCATION_MAX_TTL_SECONDS;
  const ttl = Number(values['oauth.refresh_token_expiry']);
  if (!within(ttl)) return false;
  const absolute = Number(values['oauth.refresh_token_absolute_expiry']);
  const hasAbsolute =
    values['oauth.refresh_token_absolute_expiry_enabled'] !== false &&
    Number.isFinite(absolute) &&
    absolute > 0;
  const renews =
    values['oauth.refresh_token_rotation'] !== false &&
    values['oauth.refresh_token_sliding_window_enabled'] !== false;
  if (!renews) return true;
  return hasAbsolute && within(absolute);
}

/** What the settings checks read a tenant's settings with. */
export interface AwsTenantSignInSettingsInput {
  tenantId: string;
  /**
   * The tenant's Env, or one that reads the same settings (`SETTINGS`) with the same origins
   * (sign-in-origin-env.ts) and can look the tenant's custom domain up (`RUNTIME_DATA_PORTS`).
   */
  env: Env;
  loginUiOrigin: string;
  /** Whether the tenant runtime of this deployment creates accounts (its `ACCOUNT_PROVISIONER`). */
  provisionsAccounts: boolean;
  /** Whether that runtime can reach external identity providers (its `EXTERNAL_IDP`). */
  reachesExternalProviders: boolean;
}

/**
 * The readiness conditions that depend on the tenant's settings alone (its own and the platform's
 * under them), in order; throws the first failure as a TenantReadinessError. The admin side asks
 * them too, of the settings a save would leave (admin/admin-settings-save-guard.ts).
 */
export async function assertAwsTenantSignInSettingsReady(
  input: AwsTenantSignInSettingsInput
): Promise<void> {
  const { env, tenantId } = input;
  const settings = env.SETTINGS as unknown as SettingsKeyReader;
  await step(AWS_TENANT_SETTINGS_UNAVAILABLE, METHOD_CODES, () =>
    assertPasskeyLoginMethodsReady(settings, tenantId, {
      allowEmailOtp: input.provisionsAccounts,
      allowExternalProviders: input.reachesExternalProviders,
      loginUiPages: true,
    })
  );
  // A new environment has no older configuration store: only the feature flags apply.
  await step(AWS_TENANT_SETTINGS_UNAVAILABLE, ['aws_login_flow_feature_disabled'], () =>
    assertLoginFlowFeaturesReady(env, tenantId)
  );
  await step(AWS_TENANT_SETTINGS_UNAVAILABLE, ['aws_login_ui_lite_mode_unsupported'], async () => {
    const values = await resolveEffectiveSettings(env, 'login-ui', { tenantId, fresh: true });
    if (values['login-ui.lite_mode'] !== 'off')
      throw new Error('aws_login_ui_lite_mode_unsupported');
  });
  await step(
    AWS_TENANT_SETTINGS_UNAVAILABLE,
    ['aws_registration_unsupported', AWS_REFRESH_TOKEN_LIFETIME_UNSUPPORTED],
    async () => {
      const values = await resolveEffectiveSettings(env, 'oauth', { tenantId, fresh: true });
      if (isTrue(values['oauth.prompt_create_enabled']) && !input.provisionsAccounts)
        throw new Error('aws_registration_unsupported');
      if (!refreshTokenLifetimeSupported(values))
        throw new Error(AWS_REFRESH_TOKEN_LIFETIME_UNSUPPORTED);
    }
  );
  await step(AWS_TENANT_SETTINGS_UNAVAILABLE, ['aws_par_required_policy_unsupported'], async () => {
    const values = await resolveEffectiveSettings(env, 'security', { tenantId, fresh: true });
    if (isTrue(values['security.fapi_enabled']) || isTrue(values['security.par_required']))
      throw new Error('aws_par_required_policy_unsupported');
  });
  await step(AWS_TENANT_SETTINGS_UNAVAILABLE, ['aws_login_ui_profile_unsupported'], () =>
    assertLoginUiProfileReady(env, tenantId, {
      baseUrl: input.loginUiOrigin,
      login: '/login',
      reauth: '/reauth',
    })
  );
}

/**
 * The readiness conditions of the login Flow, its screen, the login client and its origin; throws
 * the first failure as a TenantReadinessError. The admin side asks them too, of the rows a write
 * would leave (admin/admin-settings-save-guard.ts).
 */
export async function assertAwsTenantLoginFlowReady(input: {
  coreDb: DatabaseAdapter;
  tenantId: string;
  loginUiOrigin: string;
  loginFlow?: AwsTenantLoginFlowCheck;
}): Promise<void> {
  await step(
    'aws_login_flow_profile_unsupported',
    [
      'aws_login_flow_profile_unsupported',
      'aws_login_flow_assignment_missing',
      'aws_login_flow_version_missing',
      'aws_login_client_unavailable',
      'aws_login_client_channel_unavailable',
      'aws_login_client_channels_invalid',
      'aws_login_origin_unavailable',
    ],
    () =>
      (input.loginFlow ?? passkeyOnlyOidcLoginFlowCheck)({
        coreDb: input.coreDb,
        tenantId: input.tenantId,
        loginUiOrigin: input.loginUiOrigin,
        clientId: AWS_LOGIN_UI_CLIENT_ID,
      })
  );
}

/** Every readiness condition in order; throws the first failure as a TenantReadinessError. */
export async function assertAwsFreshTenantReady(input: AwsTenantReadinessInput): Promise<void> {
  const { env, tenantId } = input;
  // The codes are written out here (as in tenant-action-codes.ts) so the list of readiness codes
  // can be read off this file.
  await step(
    'aws_end_user_grants_invalid',
    [
      'aws_end_user_grants_invalid',
      'aws_settings_reader_grants_invalid',
      'aws_end_user_grants_pii_invalid',
      'aws_end_user_grants_core_publication_invalid',
      'aws_end_user_grants_lookup_publication_invalid',
      'aws_end_user_grants_identity_mapping_reader_invalid',
      'aws_end_user_grants_identity_mapping_review_writer_invalid',
    ],
    () =>
      (input.assertGrantsReady ?? assertAwsFreshEndUserGrantsReady)({
        coreEndUser: input.coreEndUserDb,
        settingsReader: input.settingsReaderDb,
        piiEndUser: input.piiEndUserDb,
        coreEndUserPublication: input.coreEndUserPublicationDb,
        lookupEndUserPublication: input.lookupEndUserPublicationDb,
        identityMappingReader: input.identityMappingReaderDb,
        identityMappingReviewWriter: input.identityMappingReviewWriterDb,
      })
  );
  // The ports sign-in runs through: the token endpoint redeems codes against the code store and
  // writes what a replay owes to the revocation store, a session's clients are kept for its
  // logout, refresh tokens are issued, rotated and revoked in the family store, and the release
  // reads its mapping through the mapping ports. Only the PostgreSQL state backend has the
  // revocation, session client and family stores.
  await step(AWS_TENANT_RUNTIME_PORTS_UNAVAILABLE, [], () => {
    const auth = env.AUTH_RUNTIME_PORTS;
    if (
      !auth?.authorizationCodes ||
      !auth.tokenRevocation ||
      !auth.sessionClients ||
      !auth.refreshTokens ||
      !env.IDENTITY_MAPPING_READ_PORTS ||
      !env.IDENTITY_MAPPING_REVIEW_WRITE_PORTS ||
      !env.NAMED_PROFILE_READ_PORTS
    )
      throw new Error(AWS_TENANT_RUNTIME_PORTS_UNAVAILABLE);
  });
  await step(
    'aws_runtime_schema_incomplete',
    ['aws_runtime_schema_incomplete', AWS_RUNTIME_SCHEMA_LEGACY_FUNCTION],
    () => input.assertStateReady()
  );
  await step(OIDC_PROTOCOL_SURFACE_INVALID, [], () => {
    const surface = protocolSurface(env);
    if (surface === null || surface === 'malformed' || surface.version !== 2)
      throw new Error(OIDC_PROTOCOL_SURFACE_INVALID);
  });
  await step('token_family_id_invalid', [], () => {
    if (tokenFamilyIds(env).kind !== 'configured') throw new Error('token_family_id_invalid');
  });
  // What the phase row recorded at bootstrap (read through the settings reader, as the phase is)
  // against the origins and token family id this Env was built with.
  await step(AWS_TENANT_DEPLOYMENT_MISMATCH, [TENANT_PHASE_UNAVAILABLE], async () => {
    let recorded;
    try {
      recorded = (await readTenantRuntimeBootstrapPhase(input.settingsReaderDb, tenantId))?.value
        .deployment;
    } catch (error) {
      throw keepSqlState(new Error(TENANT_PHASE_UNAVAILABLE), error);
    }
    const served = env as { ISSUER_URL?: unknown; AUTHRIM_TOKEN_FAMILY_ID?: unknown };
    if (
      !recorded ||
      recorded.issuerOrigin !== served.ISSUER_URL ||
      recorded.loginUiOrigin !== input.loginUiOrigin ||
      recorded.tokenFamilyId !== served.AUTHRIM_TOKEN_FAMILY_ID
    )
      throw new Error(AWS_TENANT_DEPLOYMENT_MISMATCH);
  });
  await step('aws_login_ui_single_tenant_required', [], () => {
    if ((env as { BASE_DOMAIN?: unknown }).BASE_DOMAIN !== undefined)
      throw new Error('aws_login_ui_single_tenant_required');
  });
  await step(KMS_PROBE_UNAVAILABLE, [], async () => {
    const keys = env.KEY_RUNTIME_PORTS;
    if (!keys) throw new Error(KMS_PROBE_UNAVAILABLE);
    const published = await keys.getPublicKeys({ tenantId, set: 'oidc' });
    if (published.keys.length === 0) throw new Error(KMS_PROBE_UNAVAILABLE);
    await input.kmsProbe.probe(tenantId);
  });
  // Read through the key state just opened: a secret that does not exist is never made here.
  await step(AWS_TENANT_SIGN_IN_SECRET_UNAVAILABLE, [], async () => {
    const keys = env.KEY_RUNTIME_PORTS;
    if (!keys) throw new Error(AWS_TENANT_SIGN_IN_SECRET_UNAVAILABLE);
    for (const secretRef of tenantSignInSecretRefs(tenantId)) {
      const secret = await keys.getSecret({ tenantId, secretRef });
      if (typeof secret?.active?.value !== 'string' || secret.active.value.length === 0)
        throw new Error(AWS_TENANT_SIGN_IN_SECRET_UNAVAILABLE);
    }
  });
  await step('aws_region_shard_unavailable', [], () =>
    getRegionShardConfig(env, tenantId, { bypassCache: true })
  );
  await assertAwsTenantSignInSettingsReady({
    env,
    tenantId,
    loginUiOrigin: input.loginUiOrigin,
    provisionsAccounts: Boolean(env.ACCOUNT_PROVISIONER),
    reachesExternalProviders: Boolean(env.EXTERNAL_IDP),
  });
  await assertAwsTenantLoginFlowReady({
    coreDb: input.coreEndUserDb,
    tenantId,
    loginUiOrigin: input.loginUiOrigin,
    loginFlow: input.loginFlow,
  });
  await step(
    'aws_event_policy_unavailable',
    [
      'aws_event_webhooks_unsupported',
      'aws_event_internal_handlers_unsupported',
      'aws_event_policy_unavailable',
    ],
    () => assertAwsEventPolicyReady(input.coreEndUserDb, tenantId)
  );
  await step('aws_tenant_identity_mapping_dependency_unavailable', [], () =>
    assertIdentityMappingDependenciesReady({
      env,
      tenantId,
      coreDb: input.coreEndUserDb,
      mappingReaderDb: input.identityMappingReaderDb,
    })
  );
}

export interface TenantReadiness {
  /** Resolves when ready; throws a TenantReadinessError. Results are kept briefly (see above). */
  check(this: void): Promise<void>;
}

export function createAwsTenantReadiness(
  input: AwsTenantReadinessInput & {
    cacheTtlMs?: number;
    failureTtlMs?: number;
    now?: () => number;
  }
): TenantReadiness {
  const successTtl = input.cacheTtlMs ?? DEFAULT_TENANT_READINESS_CACHE_TTL_MS;
  const failureTtl =
    input.failureTtlMs ?? Math.min(successTtl, MAX_TENANT_READINESS_FAILURE_TTL_MS);
  if (!Number.isSafeInteger(successTtl) || successTtl < 0)
    throw new Error('tenant_readiness_cache_ttl_invalid');
  if (
    !Number.isSafeInteger(failureTtl) ||
    failureTtl < 0 ||
    failureTtl > MAX_TENANT_READINESS_FAILURE_TTL_MS
  )
    throw new Error('tenant_readiness_cache_ttl_invalid');
  const now = input.now ?? (() => Date.now());
  let known: { failure: TenantReadinessError | null; until: number } | undefined;
  let running: Promise<void> | undefined;
  return {
    check() {
      if (known && now() < known.until)
        return known.failure ? Promise.reject(known.failure) : Promise.resolve();
      running ??= (async () => {
        try {
          await assertAwsFreshTenantReady(input);
          known = { failure: null, until: now() + successTtl };
        } catch (error) {
          const failure =
            error instanceof TenantReadinessError
              ? error
              : keepSqlState(new TenantReadinessError('aws_tenant_readiness_failed'), error);
          known = { failure, until: now() + failureTtl };
          throw failure;
        }
      })().finally(() => {
        running = undefined;
      });
      return running;
    },
  };
}
