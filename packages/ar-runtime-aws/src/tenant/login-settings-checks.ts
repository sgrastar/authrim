/**
 * The sign-in settings an AWS tenant runtime can serve: passkey-only sign-in and re-authentication,
 * no human verification, the Login Flow switched on, and the login UI at the expected place. Each
 * check reads the tenant's settings and throws a named error when they ask for more.
 *
 * Shared by the restored tenant (bootstrap.ts) and the tenant a new environment creates
 * (tenant-readiness.ts); the checks themselves are the same for both.
 */
import {
  getTenantSettingsDocument,
  getUIConfig,
  humanVerificationSelectionFromSettings,
  layerTenantSettingsDocument,
  readSettingsFlag,
  type Env,
} from '@authrim/ar-lib-core';

/** A read-only key reader (a settings binding, or a restored copy of the configuration store). */
export interface SettingsKeyReader {
  get(key: string): Promise<string | null>;
}

const FLOW_FLAGS = [
  'feature.enable_login_runtime_flow',
  'feature.login_runtime_flow.enabled',
  'feature.flow_runtime.enabled',
];

export function parseSettingsDocument(raw: string | null): Record<string, unknown> {
  if (raw === null) throw new Error('aws_passkey_settings_missing');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('aws_passkey_settings_invalid');
  }
  return parsed as Record<string, unknown>;
}

function enabled(settings: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = settings[key];
  if (value === undefined) return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error('aws_passkey_settings_invalid');
}

/** What the runtime serves beside passkeys. */
export interface LoginMethodOptions {
  allowEmailOtp?: boolean;
  /** Whether it can reach external identity providers. */
  allowExternalProviders?: boolean;
}

function assertPasskeyOnlyAuthenticationMethods(
  methods: Record<string, unknown>,
  options: LoginMethodOptions = {}
): void {
  const emailOtpEnabled = enabled(methods, 'authentication-methods.email_otp.enabled', true);
  const totpEnabled = enabled(methods, 'authentication-methods.totp.enabled', false);
  const emailOtpDisallowed =
    options.allowEmailOtp !== true &&
    (enabled(methods, 'authentication-methods.email_otp.login_enabled', emailOtpEnabled) ||
      enabled(methods, 'authentication-methods.email_otp.reauth_enabled', emailOtpEnabled));
  // Even when Email OTP is allowed, check its login/reauth flags so malformed values still throw
  // aws_passkey_settings_invalid rather than going unread.
  if (options.allowEmailOtp === true) {
    enabled(methods, 'authentication-methods.email_otp.login_enabled', emailOtpEnabled);
    enabled(methods, 'authentication-methods.email_otp.reauth_enabled', emailOtpEnabled);
  }
  if (
    emailOtpDisallowed ||
    enabled(methods, 'authentication-methods.totp.login_enabled', totpEnabled) ||
    enabled(methods, 'authentication-methods.totp.reauth_enabled', totpEnabled) ||
    enabled(methods, 'authentication-methods.directory_password.enabled', false) ||
    enabled(methods, 'authentication-methods.guest.login_enabled', false)
  ) {
    throw new Error('aws_login_methods_unsupported');
  }

  // The Flow runtime consults the provider bridge when this setting is absent, so the list must be
  // written: a restored provider never expands the available handles by itself.
  const rawProviders = methods['authentication-methods.external_provider_usage'];
  let providers: unknown = rawProviders;
  if (typeof rawProviders === 'string') {
    try {
      providers = JSON.parse(rawProviders);
    } catch {
      throw new Error('aws_login_methods_unsupported');
    }
  }
  if (!Array.isArray(providers)) throw new Error('aws_login_methods_unsupported');
  if (providers.length !== 0 && options.allowExternalProviders !== true) {
    throw new Error('aws_external_providers_unsupported');
  }
}

/**
 * The tenant's authentication methods (the platform's Default methods under the tenant's, from
 * the same reader): passkey on for sign-in and re-authentication (`aws_passkey_method_disabled`),
 * no unsupported method (`aws_login_methods_unsupported`), no external provider where none can be
 * reached (`aws_external_providers_unsupported`), no human verification
 * (`aws_human_verification_unsupported`).
 */
export async function assertPasskeyLoginMethodsReady(
  settings: SettingsKeyReader,
  tenantId: string,
  options: LoginMethodOptions = {}
): Promise<void> {
  const raw = await settings.get(`settings:tenant:${tenantId}:authentication-methods`);
  const methods = await layerTenantSettingsDocument(
    { SETTINGS: settings as unknown as KVNamespace },
    'authentication-methods',
    parseSettingsDocument(raw)
  );
  const passkeyEnabled = enabled(methods, 'authentication-methods.passkey.enabled', true);
  if (
    !enabled(methods, 'authentication-methods.passkey.login_enabled', passkeyEnabled) ||
    !enabled(methods, 'authentication-methods.passkey.reauth_enabled', passkeyEnabled)
  ) {
    throw new Error('aws_passkey_method_disabled');
  }
  assertPasskeyOnlyAuthenticationMethods(methods, options);
  const humanVerification = humanVerificationSelectionFromSettings(methods);
  if (humanVerification.required.login || humanVerification.required.reauth) {
    throw new Error('aws_human_verification_unsupported');
  }
}

/**
 * The Login Flow switched on in the tenant's feature flags, and, where the tenant has an older
 * configuration store, its legacy flag too (`aws_login_flow_feature_disabled`).
 */
export async function assertLoginFlowFeaturesReady(
  env: Env,
  tenantId: string,
  configuration?: SettingsKeyReader
): Promise<void> {
  const featureSettings = await getTenantSettingsDocument(env, tenantId, 'feature-flags');
  if (FLOW_FLAGS.some((key) => readSettingsFlag(featureSettings, key) === false)) {
    throw new Error('aws_login_flow_feature_disabled');
  }
  if (!configuration) return;
  const legacyFlag = await configuration.get('flag:ENABLE_LOGIN_RUNTIME_FLOW');
  if (legacyFlag !== null && legacyFlag !== 'true') {
    throw new Error('aws_login_flow_feature_disabled');
  }
}

/** The tenant's login UI at `expected` (`aws_login_ui_profile_unsupported`). */
export async function assertLoginUiProfileReady(
  env: Env,
  tenantId: string,
  expected: { baseUrl: string; login: string; reauth: string }
): Promise<void> {
  const ui = await getUIConfig(env, tenantId, { strict: true });
  if (
    ui?.baseUrl !== expected.baseUrl ||
    ui.paths.login !== expected.login ||
    ui.paths.reauth !== expected.reauth
  ) {
    throw new Error('aws_login_ui_profile_unsupported');
  }
}
