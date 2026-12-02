/**
 * Policy resolver — exact-output pinning tests (mutation-testing driven).
 */

/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/only-throw-error -- contracts are built as loose fixtures */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PolicyResolverService, createPolicyResolver } from '../policy-resolver';

const NOW = Date.UTC(2030, 0, 1);
const EXPECTED_ID = 'res_qrrm3u';

function tenant(overrides: Record<string, any> = {}): any {
  return {
    tenantId: 'tenant-a',
    version: 2,
    oauth: {
      maxAccessTokenExpiry: 3600,
      maxRefreshTokenExpiry: 86400,
      maxIdTokenExpiry: 3600,
      maxAuthCodeTtl: 600,
      allowedIdTokenSigningAlgs: ['RS256', 'PS256'],
      allowedResponseTypes: ['code'],
      pkceRequirement: 'optional',
      parRequirement: 'optional',
      jarmEnabled: true,
      refreshTokenRotation: true,
      refreshIdTokenReissue: false,
    },
    encryption: {
      allowedSigningAlgorithms: ['RS256', 'PS256'],
      allowedKeyEncryptionAlgorithms: ['RSA-OAEP'],
      allowedContentEncryptionAlgorithms: ['A256GCM'],
      piiEncryptionRequired: true,
    },
    session: {
      maxSessionAge: 86400,
      idleTimeout: 3600,
      maxConcurrentSessions: 5,
      slidingSessionEnabled: true,
    },
    consent: { maxRememberDuration: 86400 },
    authMethods: {
      passkey: 'enabled',
      emailCode: 'enabled',
      password: 'enabled',
      externalIdp: 'enabled',
      did: 'enabled',
    },
    security: {
      tier: 'high',
      mfa: {
        requirement: 'optional',
        allowedMethods: ['totp', 'passkey'],
        rememberDurationMax: 3600,
      },
    },
    scopes: { allowedScopes: ['openid', 'profile', 'email'], forbiddenScopes: ['admin'] },
    rateLimit: { loginAttemptsPerMinute: 10, tokenRequestsPerMinute: 100 },
    ...overrides,
  };
}

function client(overrides: Record<string, any> = {}): any {
  return {
    clientId: 'client-1',
    version: 3,
    tenantContractVersion: 2,
    oauth: {
      accessTokenExpiry: 1800,
      refreshTokenExpiry: 43200,
      idTokenExpiry: 1800,
      authCodeTtl: 300,
      idTokenSigningAlg: 'RS256',
      allowedResponseTypes: ['code'],
      allowedGrantTypes: ['authorization_code'],
      pkceRequired: false,
      parRequired: false,
      refreshTokenRotation: undefined,
      refreshIdTokenReissue: undefined,
    },
    encryption: {
      keyEncryptionAlg: 'RSA-OAEP',
      contentEncryptionAlg: 'A256GCM',
      encryptIdToken: true,
      encryptUserInfo: false,
    },
    consent: {
      policy: 'explicit',
      rememberDuration: 3600,
      implicitScopes: ['openid'],
      allowGranularConsent: true,
    },
    authMethods: {
      passkey: true,
      emailCode: true,
      password: true,
      externalIdp: true,
      did: false,
      preferredMethod: 'passkey',
      allowedExternalIdpIds: ['google'],
    },
    scopes: {
      allowedScopes: ['openid', 'profile'],
      defaultScopes: ['openid'],
      allowDynamicScopes: false,
    },
    clientType: { type: 'confidential', isFirstParty: false },
    metadata: { notes: 'Notes' },
    ...overrides,
  };
}

const merge = (base: any, key: string, extra: Record<string, any>) => ({
  [key]: { ...base[key], ...extra },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => {
  vi.useRealTimers();
});

async function resolveOk(t: any, c: any, options?: any, cache?: any) {
  const result = await new PolicyResolverService(cache).resolve(t, c, options);
  if (!result.success) throw new Error(`expected success: ${result.error.message}`);
  return result;
}

describe('resolve: failures', () => {
  it('rejects a client that references a newer tenant version', async () => {
    const result = await new PolicyResolverService().resolve(
      tenant(),
      client({ tenantContractVersion: 3 })
    );
    expect(result).toEqual({
      success: false,
      error: {
        code: 'CNTR001',
        message: 'Client references tenant version 3 but current is 2',
        category: 'resolution',
      },
    });
  });

  it('accepts a client at the same or an older tenant version', async () => {
    expect(
      (await new PolicyResolverService().resolve(tenant(), client({ tenantContractVersion: 2 })))
        .success
    ).toBe(true);
    expect(
      (await new PolicyResolverService().resolve(tenant(), client({ tenantContractVersion: 1 })))
        .success
    ).toBe(true);
  });

  it('wraps unexpected failures as resolution errors', async () => {
    const broken = tenant();
    delete broken.oauth;
    const result = await new PolicyResolverService().resolve(broken, client());
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('CNTR020');
    expect(result.error.category).toBe('resolution');
    expect(result.error.message).not.toBe('');
    const thrower = new PolicyResolverService({
      get: async () => {
        throw 'plain string';
      },
    } as any);
    // cache errors are swallowed; force a non-Error throw through the tenant getter
    const evil = tenant();
    Object.defineProperty(evil, 'version', {
      get() {
        throw 'plain string';
      },
    });
    const failure = await thrower.resolve(evil, client());
    expect(failure).toEqual({
      success: false,
      error: {
        code: 'CNTR020',
        message: 'Unknown error during resolution',
        category: 'resolution',
      },
    });
  });
});

describe('resolve: policy', () => {
  it('builds the full policy for a typical client', async () => {
    const result = await resolveOk(tenant(), client());
    expect(result.warnings).toBeUndefined();
    expect(result.debug).toBeUndefined();
    const policy = result.policy;
    expect(policy.resolvedAt).toBe('2030-01-01T00:00:00.000Z');
    expect(policy.resolutionId).toMatch(/^res_[0-9a-z]+$/);
    expect(policy).toMatchObject({
      tenantPolicyVersion: 2,
      clientProfileVersion: 3,
      tenantId: 'tenant-a',
      clientId: 'client-1',
      oauth: {
        accessTokenExpiry: 1800,
        refreshTokenExpiry: 43200,
        idTokenExpiry: 1800,
        authCodeTtl: 300,
        idTokenSigningAlg: 'RS256',
        allowedResponseTypes: ['code'],
        allowedGrantTypes: ['authorization_code'],
        pkceRequired: false,
        parRequired: false,
        jarmEnabled: true,
        refreshTokenRotation: true,
        refreshIdTokenReissue: false,
        accessTokenFormat: 'jwt',
        idTokenAudFormat: 'array',
      },
      encryption: {
        signingAlgorithm: 'RS256',
        keyEncryptionAlg: 'RSA-OAEP',
        contentEncryptionAlg: 'A256GCM',
        encryptIdToken: true,
        encryptUserInfo: false,
        piiEncryptionRequired: true,
      },
      session: {
        maxSessionAge: 86400,
        idleTimeout: 3600,
        maxConcurrentSessions: 5,
        slidingSessionEnabled: true,
      },
      consent: {
        policy: 'explicit',
        rememberDuration: 3600,
        implicitScopes: ['openid'],
        allowGranularConsent: true,
        isFirstParty: false,
      },
      authMethods: {
        passkey: true,
        emailCode: true,
        password: true,
        externalIdp: true,
        did: false,
        preferred: 'passkey',
        availableExternalIdpIds: ['google'],
      },
      mfa: {
        required: false,
        conditional: false,
        availableMethods: ['totp', 'passkey'],
        canRemember: true,
        rememberDuration: 3600,
      },
      scopes: { available: ['openid', 'profile'], default: ['openid'], dynamicAllowed: false },
      security: {
        tier: 'high',
        pkceRequired: false,
        parRequired: false,
        clientType: 'confidential',
        loginAttemptsPerMinute: 10,
        tokenRequestsPerMinute: 100,
      },
      clientInfo: {
        clientId: 'client-1',
        displayName: 'Notes',
        isFirstParty: false,
        applicationType: 'web',
      },
    });
  });

  it('caps expiry values at the tenant maximum and warns for access tokens only', async () => {
    const result = await resolveOk(
      tenant(),
      client({
        oauth: {
          ...client().oauth,
          accessTokenExpiry: 7200,
          refreshTokenExpiry: 999999,
          idTokenExpiry: 9999,
          authCodeTtl: 9999,
        },
      })
    );
    expect(result.policy.oauth).toMatchObject({
      accessTokenExpiry: 3600,
      refreshTokenExpiry: 86400,
      idTokenExpiry: 3600,
      authCodeTtl: 600,
    });
    expect(result.warnings).toEqual([
      {
        code: 'OAUTH_EXPIRY_CAPPED',
        message: 'Access token expiry capped from 7200 to 3600',
        field: 'oauth.accessTokenExpiry',
        severity: 'warning',
      },
    ]);
    // exactly at the cap: no warning
    const atCap = await resolveOk(
      tenant(),
      client({ oauth: { ...client().oauth, accessTokenExpiry: 3600 } })
    );
    expect(atCap.warnings).toBeUndefined();
  });

  it('defaults the auth code TTL to 600 seconds', async () => {
    const result = await resolveOk(
      tenant({ oauth: { ...tenant().oauth, maxAuthCodeTtl: 1000 } }),
      client({ oauth: { ...client().oauth, authCodeTtl: undefined } })
    );
    expect(result.policy.oauth.authCodeTtl).toBe(600);
    const capped = await resolveOk(
      tenant({ oauth: { ...tenant().oauth, maxAuthCodeTtl: 100 } }),
      client({ oauth: { ...client().oauth, authCodeTtl: undefined } })
    );
    expect(capped.policy.oauth.authCodeTtl).toBe(100);
  });

  it('falls back to the first allowed signing algorithm and filters response types', async () => {
    const result = await resolveOk(
      tenant(),
      client({
        oauth: {
          ...client().oauth,
          idTokenSigningAlg: 'ES256',
          allowedResponseTypes: ['code', 'token', 'id_token'],
        },
      })
    );
    expect(result.policy.oauth.idTokenSigningAlg).toBe('RS256');
    expect(result.policy.oauth.allowedResponseTypes).toEqual(['code']);
    expect(result.policy.encryption.signingAlgorithm).toBe('RS256');
    // a supported non-first algorithm is kept
    const kept = await resolveOk(
      tenant(),
      client({ oauth: { ...client().oauth, idTokenSigningAlg: 'PS256' } })
    );
    expect(kept.policy.oauth.idTokenSigningAlg).toBe('PS256');
    expect(kept.policy.encryption.signingAlgorithm).toBe('PS256');
  });

  it('combines PKCE and PAR requirements', async () => {
    const run = async (
      pkceRequirement: string,
      parRequirement: string,
      pkceRequired: boolean,
      parRequired: boolean
    ) =>
      resolveOk(
        tenant({ oauth: { ...tenant().oauth, pkceRequirement, parRequirement } }),
        client({ oauth: { ...client().oauth, pkceRequired, parRequired } })
      );
    for (const [req, clientVal, expected] of [
      ['required', false, true],
      ['recommended', false, true],
      ['optional', false, false],
      ['optional', true, true],
    ] as const) {
      expect((await run(req, 'optional', clientVal, false)).policy.oauth.pkceRequired).toBe(
        expected
      );
    }
    // security.pkceRequired only follows "required" (not "recommended")
    expect((await run('recommended', 'optional', false, false)).policy.security.pkceRequired).toBe(
      false
    );
    expect((await run('required', 'optional', false, false)).policy.security.pkceRequired).toBe(
      true
    );
    expect((await run('optional', 'optional', true, false)).policy.security.pkceRequired).toBe(
      true
    );
    for (const [req, clientVal, expected] of [
      ['required', false, true],
      ['recommended', false, false],
      ['optional', false, false],
      ['optional', true, true],
    ] as const) {
      const result = await run('optional', req, false, clientVal);
      expect(result.policy.oauth.parRequired).toBe(expected);
      expect(result.policy.security.parRequired).toBe(expected);
    }
  });

  it('client rotation / reissue settings win over the tenant when defined', async () => {
    const inherit = await resolveOk(tenant(), client());
    expect(inherit.policy.oauth.refreshTokenRotation).toBe(true);
    expect(inherit.policy.oauth.refreshIdTokenReissue).toBe(false);
    const override = await resolveOk(
      tenant(),
      client({
        oauth: { ...client().oauth, refreshTokenRotation: false, refreshIdTokenReissue: true },
      })
    );
    expect(override.policy.oauth.refreshTokenRotation).toBe(false);
    expect(override.policy.oauth.refreshIdTokenReissue).toBe(true);
  });

  it('only keeps allowed key / content encryption algorithms', async () => {
    const unsupported = await resolveOk(
      tenant(),
      client({
        encryption: {
          ...client().encryption,
          keyEncryptionAlg: 'ECDH-ES',
          contentEncryptionAlg: 'A128GCM',
        },
      })
    );
    expect(unsupported.policy.encryption.keyEncryptionAlg).toBeUndefined();
    expect(unsupported.policy.encryption.contentEncryptionAlg).toBeUndefined();
    const absent = await resolveOk(
      tenant(),
      client({
        encryption: {
          ...client().encryption,
          keyEncryptionAlg: undefined,
          contentEncryptionAlg: undefined,
        },
      })
    );
    expect(absent.policy.encryption.keyEncryptionAlg).toBeUndefined();
    expect(absent.policy.encryption.contentEncryptionAlg).toBeUndefined();
  });

  it('caps the consent remember duration and defaults it to the tenant maximum', async () => {
    const capped = await resolveOk(
      tenant(),
      client({ consent: { ...client().consent, rememberDuration: 999999 } })
    );
    expect(capped.policy.consent.rememberDuration).toBe(86400);
    const defaulted = await resolveOk(
      tenant(),
      client({
        consent: { ...client().consent, rememberDuration: undefined, implicitScopes: undefined },
      })
    );
    expect(defaulted.policy.consent.rememberDuration).toBe(86400);
    expect(defaulted.policy.consent.implicitScopes).toEqual([]);
    const first = await resolveOk(
      tenant(),
      client({ clientType: { type: 'public', isFirstParty: true } })
    );
    expect(first.policy.consent.isFirstParty).toBe(true);
    expect(first.policy.clientInfo).toMatchObject({ isFirstParty: true, applicationType: 'spa' });
    expect(first.policy.security.clientType).toBe('public');
  });

  it('enables an auth method only when both tenant and client enable it', async () => {
    const methods = ['passkey', 'emailCode', 'password', 'externalIdp', 'did'] as const;
    for (const method of methods) {
      for (const [tenantSetting, expected] of [
        ['enabled', true],
        ['required', true],
        ['disabled', false],
      ] as const) {
        const result = await resolveOk(
          tenant({ authMethods: { ...tenant().authMethods, [method]: tenantSetting } }),
          client({ authMethods: { ...client().authMethods, [method]: true } })
        );
        expect(result.policy.authMethods[method]).toBe(expected);
        const clientOff = await resolveOk(
          tenant({ authMethods: { ...tenant().authMethods, [method]: tenantSetting } }),
          client({ authMethods: { ...client().authMethods, [method]: false } })
        );
        expect(clientOff.policy.authMethods[method]).toBe(false);
      }
    }
  });

  it('warns when a client enables passkeys the tenant disabled', async () => {
    const result = await resolveOk(
      tenant({ authMethods: { ...tenant().authMethods, passkey: 'disabled' } }),
      client()
    );
    expect(result.warnings).toEqual([
      {
        code: 'AUTH_METHOD_DISABLED',
        message: 'Passkey is disabled at tenant level',
        field: 'authMethods.passkey',
        severity: 'warning',
      },
    ]);
    const clientOff = await resolveOk(
      tenant({ authMethods: { ...tenant().authMethods, passkey: 'disabled' } }),
      client({ authMethods: { ...client().authMethods, passkey: false } })
    );
    expect(clientOff.warnings).toBeUndefined();
  });

  it('derives MFA settings from the tenant requirement', async () => {
    const mfa = (requirement: string, rememberDurationMax = 3600) =>
      resolveOk(
        tenant({
          security: {
            ...tenant().security,
            mfa: { requirement, allowedMethods: ['totp'], rememberDurationMax },
          },
        }),
        client()
      );
    expect((await mfa('required')).policy.mfa).toEqual({
      required: true,
      conditional: false,
      availableMethods: ['totp'],
      canRemember: true,
      rememberDuration: 3600,
    });
    expect((await mfa('conditional', 0)).policy.mfa).toEqual({
      required: false,
      conditional: true,
      availableMethods: ['totp'],
      canRemember: false,
      rememberDuration: 0,
    });
    expect((await mfa('disabled', 1)).policy.mfa).toMatchObject({
      required: false,
      conditional: false,
      canRemember: true,
    });
  });

  it('filters scopes by the tenant allow and forbid lists and reports the filtered ones', async () => {
    const result = await resolveOk(
      tenant(),
      client({
        scopes: {
          allowedScopes: ['openid', 'profile', 'admin', 'unknown'],
          defaultScopes: ['openid', 'admin', 'unknown'],
          allowDynamicScopes: true,
        },
      })
    );
    expect(result.policy.scopes).toEqual({
      available: ['openid', 'profile'],
      default: ['openid'],
      dynamicAllowed: true,
    });
    expect(result.warnings).toEqual([
      {
        code: 'SCOPES_FILTERED',
        message: 'Scopes filtered by tenant policy: admin, unknown',
        field: 'scopes.allowedScopes',
        severity: 'info',
      },
    ]);
  });

  it('derives flow constraints from the tenant configuration', async () => {
    const result = await resolveOk(tenant(), client());
    const flow = result.policy.flowConstraints;
    expect(flow.availableIntents).toEqual(['login', 'register', 'mfa', 'consent', 'logout']);
    expect(flow.availableCapabilities).toEqual([
      {
        type: 'capability.passkey',
        displayName: 'パスキー認証',
        category: 'authentication',
        oidcCore: false,
      },
      {
        type: 'capability.email_code',
        displayName: 'メール認証コード',
        category: 'authentication',
        oidcCore: false,
      },
      {
        type: 'capability.password',
        displayName: 'パスワード認証',
        category: 'authentication',
        oidcCore: false,
      },
      {
        type: 'capability.external_idp',
        displayName: 'ソーシャルログイン',
        category: 'authentication',
        oidcCore: false,
      },
      {
        type: 'capability.totp',
        displayName: 'TOTP (認証アプリ)',
        category: 'verification',
        oidcCore: false,
      },
      {
        type: 'capability.mfa_passkey',
        displayName: 'MFAパスキー',
        category: 'verification',
        oidcCore: false,
      },
      { type: 'capability.consent', displayName: '同意画面', category: 'consent', oidcCore: false },
      {
        type: 'capability.user_registration',
        displayName: 'ユーザー登録',
        category: 'flow_control',
        oidcCore: false,
      },
      {
        type: 'oidc.authorize',
        displayName: '認可エンドポイント',
        category: 'oidc_core',
        oidcCore: true,
      },
      {
        type: 'oidc.token',
        displayName: 'トークンエンドポイント',
        category: 'oidc_core',
        oidcCore: true,
      },
    ]);
    expect(flow.forbiddenCapabilities).toEqual([]);
    expect(flow.requiredCapabilities).toEqual([]);
  });

  it('forbids capabilities for disabled tenant auth methods and requires MFA when mandated', async () => {
    const result = await resolveOk(
      tenant({
        authMethods: {
          passkey: 'disabled',
          emailCode: 'disabled',
          password: 'disabled',
          externalIdp: 'disabled',
          did: 'enabled',
        },
        security: {
          tier: 'high',
          mfa: { requirement: 'required', allowedMethods: ['totp'], rememberDurationMax: 1 },
        },
      }),
      client()
    );
    const flow = result.policy.flowConstraints;
    const reason = 'テナントポリシーで無効化されています';
    expect(flow.forbiddenCapabilities).toEqual([
      { type: 'capability.passkey', reason, source: 'tenant' },
      { type: 'capability.email_code', reason, source: 'tenant' },
      { type: 'capability.password', reason, source: 'tenant' },
      { type: 'capability.external_idp', reason, source: 'tenant' },
    ]);
    expect(flow.availableCapabilities.map((c: any) => c.type)).toEqual([
      'capability.totp',
      'capability.consent',
      'capability.user_registration',
      'oidc.authorize',
      'oidc.token',
    ]);
    expect(flow.requiredCapabilities).toEqual([
      { type: 'mfa', reason: 'MFA必須ポリシー', source: 'tenant' },
    ]);
    // MFA disabled: no MFA capabilities at all
    const noMfa = await resolveOk(
      tenant({
        security: {
          tier: 'high',
          mfa: {
            requirement: 'disabled',
            allowedMethods: ['totp', 'passkey'],
            rememberDurationMax: 1,
          },
        },
      }),
      client()
    );
    expect(
      noMfa.policy.flowConstraints.availableCapabilities.map((c: any) => c.type)
    ).not.toContain('capability.totp');
    expect(
      noMfa.policy.flowConstraints.availableCapabilities.map((c: any) => c.type)
    ).not.toContain('capability.mfa_passkey');
    // only the passkey MFA method allowed
    const passkeyOnly = await resolveOk(
      tenant({
        security: {
          tier: 'high',
          mfa: { requirement: 'optional', allowedMethods: ['passkey'], rememberDurationMax: 1 },
        },
      }),
      client()
    );
    const types = passkeyOnly.policy.flowConstraints.availableCapabilities.map((c: any) => c.type);
    expect(types).toContain('capability.mfa_passkey');
    expect(types).not.toContain('capability.totp');
  });

  it('generates distinct, stable-format resolution ids', async () => {
    const a = (await resolveOk(tenant(), client())).policy.resolutionId;
    expect(a).toBe(EXPECTED_ID);
    vi.setSystemTime(new Date(NOW + 1));
    const b = (await resolveOk(tenant(), client())).policy.resolutionId;
    expect(a).not.toBe(b);
    expect(a).toBe('res_' + a.slice(4));
    const other = (await resolveOk(tenant(), client({ clientId: 'client-2' }))).policy.resolutionId;
    expect(other).not.toBe(b);
  });

  it('includes debug steps and timing when requested', async () => {
    const result = await resolveOk(tenant(), client(), { includeDebug: true });
    expect(result.debug?.cacheHit).toBe(false);
    expect(result.debug?.durationMs).toBe(0);
    expect(result.debug?.steps.map((s: any) => s.step)).toEqual([
      'validateVersions',
      'resolveOAuthSettings',
      'resolveEncryptionSettings',
      'resolveSessionSettings',
      'resolveConsentSettings',
      'resolveAuthMethods',
      'resolveMfaSettings',
      'resolveScopeSettings',
      'resolveSecuritySettings',
      'resolveFlowConstraints',
    ]);
    expect(result.debug?.steps[0]).toMatchObject({
      input: { tenantVersion: 2, clientTenantVersion: 2 },
      output: { valid: true, error: undefined },
      changed: false,
    });
    expect(result.debug?.steps.slice(1).every((s: any) => s.changed === true)).toBe(true);
    expect(result.debug?.steps.every((s: any) => s.durationMs === 0)).toBe(true);
    const t = tenant();
    const c = client();
    expect(result.debug?.steps.slice(1).map((s: any) => s.input)).toEqual([
      { tenant: t.oauth, client: c.oauth },
      { tenant: t.encryption, client: c.encryption },
      { tenant: t.session },
      { tenant: t.consent, client: c.consent },
      { tenant: t.authMethods, client: c.authMethods },
      { tenantSecurity: t.security.mfa },
      { tenant: t.scopes, client: c.scopes },
      { tenantSecurity: t.security, tenantRateLimit: t.rateLimit },
      { tenantAuthMethods: t.authMethods, tenantSecurity: t.security },
    ]);
  });
});

describe('resolve: caching', () => {
  const kv = () => {
    const store = new Map<string, string>();
    return {
      store,
      get: vi.fn(async (key: string, type?: string) => {
        const value = store.get(key);
        return value === undefined ? null : type === 'json' ? JSON.parse(value) : value;
      }),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
    };
  };

  it('stores the resolved policy under a versioned key with the TTL', async () => {
    const cache = kv();
    const result = await resolveOk(tenant(), client(), undefined, cache);
    expect(cache.put).toHaveBeenCalledWith(
      'resolved_policy:tenant-a:client-1:2:3',
      JSON.stringify(result.policy),
      { expirationTtl: 300 }
    );
    const custom = kv();
    await new PolicyResolverService(custom as any, 42).resolve(tenant(), client());
    expect(custom.put.mock.calls[0][2]).toEqual({ expirationTtl: 42 });
    const viaFactory = kv();
    await createPolicyResolver(viaFactory as any, 7).resolve(tenant(), client());
    expect(viaFactory.put.mock.calls[0][2]).toEqual({ expirationTtl: 7 });
  });

  it('serves a cached policy, with debug info when asked', async () => {
    const cache = kv();
    const first = await resolveOk(tenant(), client(), undefined, cache);
    const hit = await resolveOk(tenant(), client(), undefined, cache);
    expect(hit).toEqual({ success: true, policy: first.policy, debug: undefined });
    const debug = await resolveOk(tenant(), client(), { includeDebug: true }, cache);
    expect(debug.debug).toEqual({
      steps: [],
      durationMs: 0,
      cacheHit: true,
      cacheKey: 'resolved_policy:tenant-a:client-1:2:3',
    });
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it('bypasses the cache with forceRefresh or useCache=false (but still stores)', async () => {
    const cache = kv();
    await resolveOk(tenant(), client(), undefined, cache);
    cache.get.mockClear();
    await resolveOk(tenant(), client(), { useCache: false }, cache);
    expect(cache.get).not.toHaveBeenCalled();
    await resolveOk(tenant(), client(), { forceRefresh: true }, cache);
    expect(cache.put).toHaveBeenCalledTimes(3);
    // different versions use different keys
    await resolveOk(tenant({ version: 5 }), client({ tenantContractVersion: 5 }), undefined, cache);
    expect(cache.put).toHaveBeenCalledTimes(4);
  });

  it('survives cache failures', async () => {
    const failing = {
      get: vi.fn(async () => {
        throw new Error('kv down');
      }),
      put: vi.fn(async () => {
        throw new Error('kv down');
      }),
    };
    const result = await resolveOk(tenant(), client(), undefined, failing);
    expect(result.success).toBe(true);
    expect(failing.get).toHaveBeenCalled();
    expect(failing.put).toHaveBeenCalled();
  });
});

describe('validateClientAgainstTenant', () => {
  const validate = (t: any, c: any) =>
    new PolicyResolverService().validateClientAgainstTenant(t, c);

  it('accepts a conforming client and lists the validated fields', async () => {
    expect(await validate(tenant(), client())).toEqual({
      valid: true,
      errors: [],
      warnings: [],
      validatedFields: [
        'oauth.accessTokenExpiry',
        'oauth.refreshTokenExpiry',
        'oauth.idTokenSigningAlg',
        'oauth.idTokenSigningAlg',
        'scopes.allowedScopes',
        'authMethods.passkey',
        'authMethods.emailCode',
        'authMethods.password',
        'authMethods.externalIdp',
        'authMethods.did',
        'consent.rememberDuration',
      ],
      skippedFields: [],
    });
  });

  it('reports every violated constraint', async () => {
    const result = await validate(
      tenant({
        authMethods: { ...tenant().authMethods, did: 'disabled' },
      }),
      client({
        oauth: {
          ...client().oauth,
          accessTokenExpiry: 3601,
          refreshTokenExpiry: 86401,
          idTokenSigningAlg: 'ES256',
        },
        scopes: {
          ...client().scopes,
          allowedScopes: ['openid', 'admin', 'weird', 'weirder'],
        },
        authMethods: { ...client().authMethods, did: true },
        consent: { ...client().consent, rememberDuration: 86401 },
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      {
        code: 'CNTR011',
        message: 'Access token expiry 3601 exceeds tenant max 3600',
        category: 'validation',
        field: 'oauth.accessTokenExpiry',
      },
      {
        code: 'CNTR011',
        message: 'Refresh token expiry 86401 exceeds tenant max 86400',
        category: 'validation',
        field: 'oauth.refreshTokenExpiry',
      },
      {
        code: 'CNTR012',
        message: 'ID token signing algorithm ES256 not in allowed list',
        category: 'validation',
        field: 'oauth.idTokenSigningAlg',
      },
      {
        code: 'CNTR012',
        message: 'Signing algorithm ES256 not allowed',
        category: 'validation',
        field: 'oauth.idTokenSigningAlg',
      },
      {
        code: 'CNTR016',
        message: 'Forbidden scopes used: admin',
        category: 'validation',
        field: 'scopes.allowedScopes',
      },
      {
        code: 'CNTR016',
        message: 'Scopes not in tenant allowed list: weird, weirder',
        category: 'validation',
        field: 'scopes.allowedScopes',
      },
      {
        code: 'CNTR017',
        message: 'Auth method did is disabled at tenant level',
        category: 'validation',
        field: 'authMethods.did',
      },
      {
        code: 'CNTR011',
        message: 'Consent remember duration 86401 exceeds tenant max 86400',
        category: 'validation',
        field: 'consent.rememberDuration',
      },
    ]);
  });

  it('allows values exactly at the tenant maximum and an unset remember duration', async () => {
    const result = await validate(
      tenant(),
      client({
        oauth: { ...client().oauth, accessTokenExpiry: 3600, refreshTokenExpiry: 86400 },
        consent: { ...client().consent, rememberDuration: 86400 },
      })
    );
    expect(result.valid).toBe(true);
    const unset = await validate(
      tenant(),
      client({ consent: { ...client().consent, rememberDuration: undefined } })
    );
    expect(unset.valid).toBe(true);
  });

  it('reports a forbidden scope without also reporting it as not allowed', async () => {
    const result = await validate(
      tenant(),
      client({ scopes: { ...client().scopes, allowedScopes: ['admin'] } })
    );
    expect(result.errors.map((e: any) => e.message)).toEqual(['Forbidden scopes used: admin']);
  });

  it('only flags auth methods the client enables', async () => {
    const result = await validate(
      tenant({
        authMethods: {
          passkey: 'disabled',
          emailCode: 'disabled',
          password: 'disabled',
          externalIdp: 'disabled',
          did: 'disabled',
        },
      }),
      client({
        authMethods: {
          ...client().authMethods,
          passkey: false,
          emailCode: true,
          password: false,
          externalIdp: true,
          did: false,
        },
      })
    );
    expect(result.errors.map((e: any) => e.field)).toEqual([
      'authMethods.emailCode',
      'authMethods.externalIdp',
    ]);
  });
});

describe('getAvailableOptions', () => {
  const policyFor = async (t: any = tenant(), c: any = client()) => (await resolveOk(t, c)).policy;
  const options = async (t?: any, c?: any) =>
    new PolicyResolverService().getAvailableOptions(await policyFor(t, c));

  it('lists auth methods with availability, requirement and priority', async () => {
    const result = await options();
    expect(result.availableAuthMethods).toEqual([
      {
        id: 'passkey',
        displayName: 'パスキー（指紋・顔認証）',
        available: true,
        required: true,
        priority: 1,
      },
      {
        id: 'emailCode',
        displayName: 'メール認証コード',
        available: true,
        required: false,
        priority: 4,
      },
      { id: 'password', displayName: 'パスワード', available: true, required: false, priority: 3 },
      {
        id: 'externalIdp',
        displayName: 'ソーシャルログイン / SSO',
        available: true,
        required: false,
        priority: 2,
      },
      { id: 'did', displayName: '分散型ID', available: false, required: false, priority: 6 },
    ]);
  });

  it('gives the preferred method priority 1', async () => {
    for (const [method, id] of [
      ['emailCode', 'emailCode'],
      ['password', 'password'],
      ['externalIdp', 'externalIdp'],
      ['did', 'did'],
    ] as const) {
      const result = await options(
        undefined,
        client({ authMethods: { ...client().authMethods, preferredMethod: method } })
      );
      const byId = Object.fromEntries(result.availableAuthMethods.map((m: any) => [m.id, m]));
      expect(byId[id].priority).toBe(1);
      expect(byId.passkey.priority).toBe(5);
      expect(byId.passkey.required).toBe(false);
    }
  });

  it('maps capabilities, forbidden and required nodes', async () => {
    const result = await options(
      tenant({
        authMethods: { ...tenant().authMethods, password: 'disabled' },
        security: {
          tier: 'high',
          mfa: { requirement: 'required', allowedMethods: ['totp'], rememberDurationMax: 10 },
        },
      })
    );
    expect(result.availableCapabilities[0]).toEqual({
      type: 'capability.passkey',
      displayName: 'パスキー認証',
      available: true,
      category: 'authentication',
    });
    expect(result.forbiddenNodes).toEqual([
      {
        type: 'capability.password',
        reason: 'テナントポリシーで無効化されています',
        source: 'tenant',
      },
    ]);
    expect(result.requiredNodes).toEqual([
      { type: 'mfa', reason: 'MFA必須ポリシー', source: 'tenant' },
    ]);
  });

  it('maps compliance requirements to the tenant source', async () => {
    const policy = await policyFor();
    policy.flowConstraints.requiredCapabilities = [
      { type: 'a', reason: 'r1', source: 'compliance' },
      { type: 'b', reason: 'r2', source: 'client' },
    ];
    const result = await new PolicyResolverService().getAvailableOptions(policy);
    expect(result.requiredNodes).toEqual([
      { type: 'a', reason: 'r1', source: 'tenant' },
      { type: 'b', reason: 'r2', source: 'client' },
    ]);
  });

  it('describes scopes with display names, defaults and consent needs', async () => {
    const result = await options(
      tenant({
        scopes: {
          allowedScopes: [
            'openid',
            'profile',
            'email',
            'phone',
            'address',
            'offline_access',
            'custom',
          ],
          forbiddenScopes: [],
        },
      }),
      client({
        scopes: {
          allowedScopes: [
            'openid',
            'profile',
            'email',
            'phone',
            'address',
            'offline_access',
            'custom',
          ],
          defaultScopes: ['openid', 'email'],
          allowDynamicScopes: false,
        },
        consent: { ...client().consent, implicitScopes: ['openid', 'profile'] },
      })
    );
    expect(result.availableScopes).toEqual([
      {
        name: 'openid',
        displayName: '基本情報',
        available: true,
        default: true,
        requiresConsent: false,
      },
      {
        name: 'profile',
        displayName: 'プロフィール情報',
        available: true,
        default: false,
        requiresConsent: false,
      },
      {
        name: 'email',
        displayName: 'メールアドレス',
        available: true,
        default: true,
        requiresConsent: true,
      },
      {
        name: 'phone',
        displayName: '電話番号',
        available: true,
        default: false,
        requiresConsent: true,
      },
      {
        name: 'address',
        displayName: '住所',
        available: true,
        default: false,
        requiresConsent: true,
      },
      {
        name: 'offline_access',
        displayName: 'オフラインアクセス',
        available: true,
        default: false,
        requiresConsent: true,
      },
      {
        name: 'custom',
        displayName: 'custom',
        available: true,
        default: false,
        requiresConsent: true,
      },
    ]);
  });

  it('reports security constraints with reasons only when enforced', async () => {
    const relaxed = await options();
    expect(relaxed.securityConstraints).toEqual([
      { type: 'pkce_required', enforced: false, reason: undefined },
      { type: 'par_required', enforced: false, reason: undefined },
      { type: 'mfa_required', enforced: false, reason: undefined },
    ]);
    const strict = await options(
      tenant({
        oauth: { ...tenant().oauth, pkceRequirement: 'required', parRequirement: 'required' },
        security: {
          tier: 'high',
          mfa: { requirement: 'required', allowedMethods: ['totp'], rememberDurationMax: 10 },
        },
      })
    );
    expect(strict.securityConstraints).toEqual([
      { type: 'pkce_required', enforced: true, reason: 'セキュリティポリシーでPKCE必須' },
      { type: 'par_required', enforced: true, reason: 'セキュリティポリシーでPAR必須' },
      { type: 'mfa_required', enforced: true, reason: 'MFA必須が設定されています' },
    ]);
  });
});

describe('previewPolicyChange', () => {
  it('currently reports a safe change with no impact', async () => {
    const policy = (await resolveOk(tenant(), client())).policy;
    expect(await new PolicyResolverService().previewPolicyChange(policy, {})).toEqual({
      safe: true,
      breakingChanges: [],
      affectedClients: [],
      estimatedAffectedUsers: 0,
      warnings: [],
      recommendations: [],
    });
  });
});

void merge;
