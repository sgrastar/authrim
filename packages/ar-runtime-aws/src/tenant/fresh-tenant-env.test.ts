// The Env of a new environment's tenant: exactly its keys, nothing of the console, the restored
// environments or Cloudflare; real ports over the two reader roles and the state stores, which
// refuse by name what this stage does not offer; key state is only ever opened, never sealed.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { protocolSurface } from '@authrim/ar-lib-core/utils/protocol-surface';
import { tokenFamilyIds } from '@authrim/ar-lib-core/utils/token-family';
import {
  FAMILY_ID,
  freshTenantDatabases,
  freshTenantRuntime,
  ISSUER,
  LOGIN,
  oidcManifest,
  PROXY_SECRET,
  TENANT,
  type FreshTenantDatabases,
} from '../__tests__/fresh-tenant-fixture';
import {
  ACCOUNT_LOOKUP_UNAVAILABLE,
  ACCOUNT_PII_UNAVAILABLE,
  KEY_STATE_SEAL_UNAVAILABLE,
  TENANT_KV_UNAVAILABLE,
  unwrapOnlyDataKeys,
} from './fresh-tenant-env';

let databases: FreshTenantDatabases;

beforeEach(async () => {
  databases = await freshTenantDatabases();
}, 60_000);

const KEYS = [
  'ALLOWED_ORIGINS',
  'AUDIT_RUNTIME_PORTS',
  'AUTHRIM_CONFIG',
  'AUTHRIM_ENVIRONMENT_NAME',
  'AUTHRIM_TOKEN_FAMILY_ID',
  'AUTH_RUNTIME_PORTS',
  'DEFAULT_TENANT_ID',
  'ENABLE_LOGIN_RUNTIME_FLOW',
  'ENVIRONMENT',
  'EVENT_RUNTIME_PORTS',
  'FLOW_RUNTIME_HMAC_SECRET',
  'ISSUER_URL',
  'KEY_RUNTIME_PORTS',
  'KV',
  'LOGIN_UI_ENABLED',
  'LOGIN_UI_EXECUTION_HOST_MODE',
  'OIDC_PROTOCOL_SURFACE',
  'RUNTIME_DATA_PORTS',
  'SETTINGS',
  'STATE_STORE',
  'UI_URL',
];

describe('the tenant Env', () => {
  it('has exactly its keys', () => {
    const { runtime } = freshTenantRuntime(databases);
    expect(Object.keys(runtime.env).sort()).toEqual(KEYS);
    for (const absent of [
      'BASE_DOMAIN',
      'DB',
      'DB_ADMIN',
      'DB_PII',
      'KEY_MANAGER',
      'KEY_MANAGER_STATE',
      'SESSION_STORE',
      'AUTH_CODE_STORE',
      'CHALLENGE_STORE',
      'SAML_RUNTIME_PORTS',
      'ACCOUNT_STORES',
      'ADMIN_API_MODE',
    ])
      expect(absent in runtime.env).toBe(false);
  });

  it('carries the manifest: tenant, origins, token family, surface', () => {
    const { runtime } = freshTenantRuntime(databases);
    const env = runtime.env as Env & Record<string, unknown>;
    expect(runtime.tenantId).toBe(TENANT);
    expect(runtime.origin).toBe(ISSUER);
    expect(runtime.fresh).toBe(true);
    expect(env.DEFAULT_TENANT_ID).toBe(TENANT);
    expect(env.ISSUER_URL).toBe(ISSUER);
    expect(env.UI_URL).toBe(LOGIN);
    expect(env.ALLOWED_ORIGINS).toBe(`${ISSUER},${LOGIN}`);
    expect(env.LOGIN_UI_EXECUTION_HOST_MODE).toBe('dedicated');
    expect(tokenFamilyIds(env)).toEqual({ kind: 'configured', ids: [FAMILY_ID] });
    expect(protocolSurface(env)).toBe(env.OIDC_PROTOCOL_SURFACE);
    expect(runtime.freshIngress.layout).toEqual(runtime.layout);
    expect(runtime.freshIngress.loginUiProxySecret).toBe(PROXY_SECRET);
    expect(typeof runtime.freshIngress.readiness).toBe('function');
  });

  it('puts the login UI on the issuer host when they share it', () => {
    const { runtime } = freshTenantRuntime(databases, {
      manifest: oidcManifest({ loginUiOrigin: ISSUER }),
    });
    const env = runtime.env as Env & Record<string, unknown>;
    expect(env.ALLOWED_ORIGINS).toBe(ISSUER);
    expect(env.LOGIN_UI_EXECUTION_HOST_MODE).toBe('issuer');
  });

  it('refuses inputs it cannot serve, by code only', () => {
    for (const overrides of [
      { manifest: oidcManifest({ tenantId: 'other' as 'default' }) },
      { environmentName: 'bad name' },
      { flowHmacSecret: 'short' },
      { loginUiProxySecret: 'P'.repeat(42) },
      { lookupReadKeys: [] },
      { settingsReaderDb: databases.coreEndUser },
    ]) {
      expect(() => freshTenantRuntime(databases, overrides)).toThrow(
        /^aws_fresh_tenant_input_invalid$/u
      );
    }
    expect(() =>
      freshTenantRuntime(databases, { manifest: oidcManifest({ stage: 'B1' }) })
    ).toThrow('oidc_protocol_surface_invalid');
  });

  it('opens nothing until asked', () => {
    let queries = 0;
    const count = <T extends object>(adapter: T) =>
      new Proxy(adapter, {
        get(target, name, receiver) {
          if (name === 'query' || name === 'queryOne') queries += 1;
          return Reflect.get(target, name, receiver) as unknown;
        },
      });
    freshTenantRuntime(databases, {
      coreEndUserDb: count(databases.coreEndUser),
      settingsReaderDb: count(databases.settingsReader),
    });
    expect(queries).toBe(0);
    expect(databases.kms.port.unwrapDataKey).not.toHaveBeenCalled();
  });
});

describe('the tenant ports', () => {
  it('reads tenant metadata over the Core end-user role', async () => {
    const { runtime } = freshTenantRuntime(databases);
    const tenant = await runtime.env.RUNTIME_DATA_PORTS?.resolveTenant(TENANT);
    expect(tenant?.tenantId).toBe(TENANT);
  });

  it('refuses account PII and lookups by name, never with empty data', async () => {
    const { runtime } = freshTenantRuntime(databases);
    const data = runtime.env.RUNTIME_DATA_PORTS;
    await expect(
      data?.resolveAccount({
        tenantId: TENANT,
        indexKind: 'email_exact',
        identifier: 'a@example.test',
      })
    ).rejects.toThrow(ACCOUNT_PII_UNAVAILABLE);
    await expect(
      data?.resolveAccountPiiForAudit({ tenantId: TENANT, accountId: 'acct-1' })
    ).rejects.toThrow(ACCOUNT_PII_UNAVAILABLE);
    await expect(
      data?.resolveAccountCore({ tenantId: TENANT, accountId: 'acct-1' })
    ).rejects.toThrow(ACCOUNT_LOOKUP_UNAVAILABLE);
    expect(data?.accountDirectory).toBeUndefined();
  });

  it('refuses the persistent KV store by name', async () => {
    const { runtime } = freshTenantRuntime(databases);
    const kv = runtime.env.KV as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    for (const method of ['get', 'put', 'delete', 'list'])
      await expect(kv[method]('key', 'value')).rejects.toThrow(TENANT_KV_UNAVAILABLE);
  });

  it('opens the sealed key state without ever asking KMS for a new data key', async () => {
    await databases.sealKeys();
    const { runtime } = freshTenantRuntime(databases);
    const keys = runtime.env.KEY_RUNTIME_PORTS;
    const oidc = await keys?.getPublicKeys({ tenantId: TENANT, set: 'oidc' });
    expect(oidc?.keys.length).toBeGreaterThan(0);
    expect(databases.kms.port.unwrapDataKey).toHaveBeenCalled();
    expect(databases.kms.port.generateDataKey).not.toHaveBeenCalled();
  });

  it('refuses to seal key state from the serving path', async () => {
    const serving = unwrapOnlyDataKeys(databases.kms.port);
    await expect(serving.generateDataKey({ tenantId: TENANT })).rejects.toThrow(
      KEY_STATE_SEAL_UNAVAILABLE
    );
    expect(databases.kms.port.generateDataKey).not.toHaveBeenCalled();
  });

  it('keeps transient SAML keys to their prefix', async () => {
    const { runtime } = freshTenantRuntime(databases);
    const state = runtime.env.STATE_STORE as unknown as { get(key: string): Promise<unknown> };
    await expect(state.get('session:default:abc')).rejects.toThrow();
  });
});
