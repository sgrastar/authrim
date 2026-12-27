// Which switch of the sign-in methods an AWS tenant may have on, method by use, read against the
// settings' own list of switches so that a new one cannot be left out.
import { ALL_CATEGORY_META } from '@authrim/ar-lib-core';
import { describe, expect, it } from 'vitest';
import {
  assertPasskeyLoginMethodsReady,
  LOGIN_METHOD_SWITCHES,
  type LoginMethodOptions,
} from './login-settings-checks';

const PREFIX = 'authentication-methods.';
const BASE = {
  [`${PREFIX}passkey.enabled`]: true,
  [`${PREFIX}email_otp.enabled`]: false,
  [`${PREFIX}external_provider_usage`]: '[]',
};

async function refusal(
  change: Record<string, unknown>,
  options: LoginMethodOptions
): Promise<string | null> {
  const document = JSON.stringify({ ...BASE, ...change });
  const settings = {
    get: async (key: string) =>
      key === 'settings:tenant:default:authentication-methods' ? document : null,
  };
  return assertPasskeyLoginMethodsReady(settings, 'default', options).then(
    () => null,
    (error: Error) => error.message
  );
}

const switches = Object.values(ALL_CATEGORY_META['authentication-methods'].settings)
  .filter((setting) => setting.type === 'boolean')
  .map((setting) => setting.key);

const METHODS = 'aws_login_methods_unsupported';
const HUMAN = 'aws_human_verification_unsupported';
/** The switches refused when on: [without accounts, with accounts, on the SAML sign-in page]. */
const REFUSED: Record<string, [string | null, string | null, string | null]> = {
  'email_otp.enabled': [METHODS, null, METHODS],
  'email_otp.login_enabled': [METHODS, null, METHODS],
  'email_otp.reauth_enabled': [METHODS, null, METHODS],
  'email_otp.signup_enabled': [METHODS, null, null],
  'email_otp.account_link_enabled': [METHODS, null, null],
  'totp.enabled': [METHODS, METHODS, METHODS],
  'totp.login_enabled': [METHODS, METHODS, METHODS],
  'totp.reauth_enabled': [METHODS, METHODS, METHODS],
  'totp.signup_enabled': [METHODS, METHODS, null],
  'totp.account_link_enabled': [METHODS, METHODS, null],
  'did.login_enabled': [METHODS, METHODS, null],
  'directory_password.enabled': [METHODS, METHODS, METHODS],
  'guest.login_enabled': [METHODS, METHODS, METHODS],
  'human_verification.login_enabled': [HUMAN, HUMAN, HUMAN],
  'human_verification.reauth_enabled': [HUMAN, HUMAN, HUMAN],
  'human_verification.signup_enabled': [HUMAN, HUMAN, null],
};

describe('the switches of the sign-in methods', () => {
  it('classifies every on/off switch the settings have, and no other', () => {
    expect(switches.length).toBeGreaterThan(20);
    expect(Object.keys(LOGIN_METHOD_SWITCHES).sort()).toEqual([...switches].sort());
  });

  it.each(switches)('judges %s on', async (key) => {
    const expected = REFUSED[key.slice(PREFIX.length)] ?? [null, null, null];
    const on = { [key]: true };
    expect([
      await refusal(on, { loginUiPages: true }),
      await refusal(on, {
        loginUiPages: true,
        allowEmailOtp: true,
        allowExternalProviders: true,
      }),
      await refusal(on, {}),
    ]).toEqual(expected);
  });

  it.each(switches)('judges %s off', async (key) => {
    const required = LOGIN_METHOD_SWITCHES[key] === 'required' || key.endsWith('passkey.enabled');
    expect(await refusal({ [key]: false }, { loginUiPages: true })).toBe(
      required ? 'aws_passkey_method_disabled' : null
    );
  });

  it('lets a use with a switch of its own win over the older single one', async () => {
    const off = Object.fromEntries(
      ['login', 'reauth', 'signup', 'account_link'].map((use) => [
        `${PREFIX}totp.${use}_enabled`,
        false,
      ])
    );
    const totp = { [`${PREFIX}totp.enabled`]: true, ...off };
    expect(await refusal(totp, { loginUiPages: true })).toBeNull();
    expect(
      await refusal({ ...totp, [`${PREFIX}totp.signup_enabled`]: true }, { loginUiPages: true })
    ).toBe(METHODS);
  });

  it('refuses a malformed switch, of a use that is served too', async () => {
    for (const key of ['totp.signup_enabled', 'email_otp.signup_enabled'])
      expect(
        await refusal({ [PREFIX + key]: 'yes' }, { loginUiPages: true, allowEmailOtp: true }),
        key
      ).toBe('aws_passkey_settings_invalid');
  });

  it('refuses a SAML provider in use, and keeps one with every use off', async () => {
    const options = { loginUiPages: true, allowEmailOtp: true, allowExternalProviders: true };
    const usage = (entry: object) => ({
      [`${PREFIX}external_provider_usage`]: JSON.stringify([entry]),
    });
    const off = { loginEnabled: false, reauthEnabled: false, accountLinkEnabled: false };
    expect(await refusal(usage({ id: 'google', loginEnabled: true }), options)).toBeNull();
    expect(await refusal(usage({ id: 'saml:idp' }), options)).toBe(METHODS);
    expect(await refusal(usage({ id: 'idp', providerId: 'saml:idp' }), options)).toBe(METHODS);
    expect(await refusal(usage({ id: 'saml:idp', ...off, signupEnabled: true }), options)).toBe(
      METHODS
    );
    expect(
      await refusal(usage({ id: 'saml:idp', ...off, signupEnabled: false }), options)
    ).toBeNull();
    expect(await refusal(usage({ id: 'saml:idp', enabled: false }), options)).toBeNull();
  });
});
