/**
 * The sign-in settings an AWS tenant runtime can serve: passkeys, the other methods its deployment
 * has routes for, no human verification, the Login Flow switched on, and the login UI at the expected place. Each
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
  /**
   * Whether the login UI's own pages are served (sign-up, account and DID sign-in beside the
   * sign-in form). The restored SAML sign-in page has none of them, so switches for them stop
   * nothing there.
   */
  loginUiPages?: boolean;
}

/**
 * What this runtime does with a switch of the `authentication-methods` settings:
 * - `required`: it must be on (checked by name in assertPasskeyLoginMethodsReady);
 * - `served`: it works either way;
 * - `with_accounts`: its routes need a runtime that creates accounts (`allowEmailOtp`);
 * - `never`: no route here answers it, so it must be off;
 * - `no_effect`: nothing here offers the use (a guest upgrade needs a guest, and guest sign-in is
 *   refused), so it may stay on, as it is by default;
 * - `fallback`: the older single switch, read for each use that has none of its own.
 */
type SwitchSupport = 'required' | 'served' | 'with_accounts' | 'never' | 'no_effect' | 'fallback';

/** Every on/off switch of the category; a test fails on one the settings gain and this lacks. */
export const LOGIN_METHOD_SWITCHES: Readonly<Record<string, SwitchSupport>> = {
  'authentication-methods.passkey.enabled': 'fallback',
  'authentication-methods.passkey.login_enabled': 'required',
  'authentication-methods.passkey.reauth_enabled': 'required',
  // On by default. Where the runtime creates no accounts, registration itself is refused.
  'authentication-methods.passkey.signup_enabled': 'served',
  'authentication-methods.passkey.account_link_enabled': 'served',
  'authentication-methods.passkey.guest_upgrade_enabled': 'no_effect',
  'authentication-methods.email_otp.enabled': 'fallback',
  'authentication-methods.email_otp.login_enabled': 'with_accounts',
  'authentication-methods.email_otp.reauth_enabled': 'with_accounts',
  'authentication-methods.email_otp.signup_enabled': 'with_accounts',
  'authentication-methods.email_otp.account_link_enabled': 'with_accounts',
  'authentication-methods.email_otp.guest_upgrade_enabled': 'no_effect',
  'authentication-methods.totp.enabled': 'fallback',
  'authentication-methods.totp.login_enabled': 'never',
  'authentication-methods.totp.reauth_enabled': 'never',
  'authentication-methods.totp.signup_enabled': 'never',
  'authentication-methods.totp.account_link_enabled': 'never',
  'authentication-methods.did.login_enabled': 'never',
  'authentication-methods.directory_password.enabled': 'never',
  'authentication-methods.guest.login_enabled': 'never',
  'authentication-methods.human_verification.login_enabled': 'never',
  'authentication-methods.human_verification.signup_enabled': 'never',
  'authentication-methods.human_verification.reauth_enabled': 'never',
  'authentication-methods.signup.flow_required': 'served',
};

/** Switches for what only the login UI's own pages offer (`loginUiPages`). */
const LOGIN_UI_ONLY = /\.(?:signup_enabled|account_link_enabled)$|\.did\.login_enabled$/u;
/** Judged by the shared reader of those settings, under a code of its own. */
const HUMAN_VERIFICATION = 'authentication-methods.human_verification.';

/** The value of a use with no switch of its own: the method's older single switch. */
function useFallback(methods: Record<string, unknown>, key: string): boolean {
  if (key.startsWith('authentication-methods.email_otp.'))
    return enabled(methods, 'authentication-methods.email_otp.enabled', true);
  if (key.startsWith('authentication-methods.totp.'))
    return enabled(methods, 'authentication-methods.totp.enabled', false);
  return false;
}

/** Whether a provider's entry is a SAML provider in use: its sign-in routes are not served here. */
function usesSamlProvider(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const provider = entry as Record<string, unknown>;
  const isSaml = [provider.id, provider.providerId].some(
    (id) => typeof id === 'string' && id.startsWith('saml:')
  );
  const off = (value: unknown) => value === false || value === 'false';
  return (
    isSaml &&
    !off(provider.enabled) &&
    !['loginEnabled', 'signupEnabled', 'reauthEnabled', 'accountLinkEnabled'].every((use) =>
      off(provider[use])
    )
  );
}

function assertOnlyServedAuthenticationMethods(
  methods: Record<string, unknown>,
  options: LoginMethodOptions = {}
): void {
  let unserved = false;
  for (const [key, support] of Object.entries(LOGIN_METHOD_SWITCHES)) {
    if (support !== 'never' && support !== 'with_accounts') continue;
    if (key.startsWith(HUMAN_VERIFICATION)) continue;
    if (LOGIN_UI_ONLY.test(key) && options.loginUiPages !== true) continue;
    // Read even when the use is served, so that a malformed value is still told.
    const on = enabled(methods, key, useFallback(methods, key));
    if (on && !(support === 'with_accounts' && options.allowEmailOtp === true)) unserved = true;
  }
  if (unserved) throw new Error('aws_login_methods_unsupported');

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
  if (providers.some(usesSamlProvider)) throw new Error('aws_login_methods_unsupported');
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
  assertOnlyServedAuthenticationMethods(methods, options);
  const humanVerification = humanVerificationSelectionFromSettings(methods);
  const { login, reauth, signup } = humanVerification.required;
  if (login || reauth || (signup && options.loginUiPages === true)) {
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
