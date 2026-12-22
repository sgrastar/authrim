// The Env of a new environment's tenant: exactly its keys, nothing of the console, the restored
// environments or Cloudflare; real ports over the tenant's roles and the state stores, which
// refuse by name what this stage does not offer; key state is only ever opened, never sealed.
import { beforeEach, describe, expect, it } from 'vitest';
import type { LookupMembershipReader } from '../data-runtime';
import { AWS_ACCOUNT_CORE_STORE, AWS_ACCOUNT_PII_STORE } from '../admin/admin-account-stores';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  createLookupBlindIndex,
  type LookupIdentifierRow,
} from '@authrim/ar-lib-core/services/lookup-directory/index';
import { protocolSurface } from '@authrim/ar-lib-core/utils/protocol-surface';
import { resolveTenantLoginOrigin } from '@authrim/ar-lib-core/utils/tenant-login-origin';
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
  'IDENTITY_MAPPING_READ_PORTS',
  'IDENTITY_MAPPING_REVIEW_WRITE_PORTS',
  'ISSUER_URL',
  'KEY_RUNTIME_PORTS',
  'KV',
  'LOGIN_UI_ENABLED',
  'LOGIN_UI_EXECUTION_HOST_MODE',
  'NAMED_PROFILE_READ_PORTS',
  'NOTIFICATION_DELIVERY_PORT',
  'OIDC_PROTOCOL_SURFACE',
  'PASSKEY_ENROLMENT_PUBLICATION',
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

  it("resolves the tenant's login origin to the manifest's login UI origin, on either host layout", async () => {
    const own = freshTenantRuntime(databases).runtime.env;
    await expect(resolveTenantLoginOrigin(own, TENANT)).resolves.toBe(LOGIN);
    const shared = freshTenantRuntime(databases, {
      manifest: oidcManifest({ loginUiOrigin: ISSUER }),
    }).runtime.env;
    await expect(resolveTenantLoginOrigin(shared, TENANT)).resolves.toBe(ISSUER);
  });

  it('refuses inputs it cannot serve, by code only', () => {
    for (const overrides of [
      { manifest: oidcManifest({ tenantId: '-bad' as 'default' }) },
      { manifest: oidcManifest({ tenantId: 'UPPER' as 'default' }) },
      { environmentName: 'bad name' },
      { flowHmacSecret: 'short' },
      { loginUiProxySecret: 'P'.repeat(42) },
      { lookupReadKeys: [] },
      { settingsReaderDb: databases.coreEndUser },
      { piiEndUserDb: databases.coreEndUser },
      { piiEndUserDb: databases.settingsReader },
      { coreEndUserPublicationDb: databases.coreEndUser },
      { lookupEndUserPublicationDb: databases.coreEndUserPublication },
      { lookupEndUserPublicationDb: databases.piiEndUser },
    ]) {
      expect(() => freshTenantRuntime(databases, overrides)).toThrow(
        /^aws_fresh_tenant_input_invalid$/u
      );
    }
    // A stage with no protocol surface row (every known stage has one) cannot start serving.
    expect(() =>
      freshTenantRuntime(databases, { manifest: oidcManifest({ stage: 'E' as never }) })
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
      piiEndUserDb: count(databases.piiEndUser),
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

  it('refuses the PII audit port by name; an account no Lookup row names is not found', async () => {
    const { runtime } = freshTenantRuntime(databases);
    const data = runtime.env.RUNTIME_DATA_PORTS;
    // The live membership reader over the Lookup publication role: no row, no account.
    await expect(
      data?.resolveAccount({
        tenantId: TENANT,
        indexKind: 'email_exact',
        identifier: 'a@example.test',
      })
    ).rejects.toThrow('account_data_route_not_found');
    // The audit port would hand out the PII database an audit row is written through; the PII
    // end-user role only reads, so it is never offered, whatever the account.
    await expect(
      data?.resolveAccountPiiForAudit({ tenantId: TENANT, accountId: 'acct-1' })
    ).rejects.toThrow(ACCOUNT_PII_UNAVAILABLE);
    await expect(
      data?.resolveAccountCore({ tenantId: TENANT, accountId: 'acct-1' })
    ).rejects.toThrow('account_data_route_not_found');
    expect(data?.accountDirectory).toBeUndefined();
  });

  describe('account PII through the default PII binding', () => {
    const ACCOUNT_ID = 'account:user-1';
    const KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };
    const ROUTE = {
      schemaVersion: 1,
      accountRouteGeneration: 1,
      residencyPolicyId: 'default',
      targets: [AWS_ACCOUNT_CORE_STORE, AWS_ACCOUNT_PII_STORE].map((store) => ({
        dataRole: store.dataRole,
        residencyPartition: store.residencyPartition,
        shardId: store.shardId,
        bindingRef: store.bindingRef,
        requiredBindingRouteGeneration: store.routeGeneration,
      })),
    };

    /** A membership reader that knows one active account, as a Lookup database would. */
    async function membership(): Promise<LookupMembershipReader> {
      const index = await createLookupBlindIndex('account_id', ACCOUNT_ID, KEY);
      const row: LookupIdentifierRow = {
        virtual_bucket: index.virtualBucket,
        index_kind: index.indexKind,
        normalization_version: index.normalizationVersion,
        hmac_key_generation: index.hmacKeyGeneration,
        identifier_blind_digest: index.digest,
        tenant_id: TENANT,
        account_id: ACCOUNT_ID,
        route_schema_version: ROUTE.schemaVersion,
        account_route_generation: ROUTE.accountRouteGeneration,
        required_binding_route_generation: 1,
        residency_policy_id: ROUTE.residencyPolicyId,
        route_projection_json: JSON.stringify(ROUTE),
        tenant_lifecycle_state: 'active',
        runtime_route_status: 'active',
        lifecycle_state: 'active',
      };
      return {
        activeRows: async (_tenantId, wanted) =>
          wanted.digest === index.digest && wanted.indexKind === index.indexKind ? [row] : [],
        coreRouteGeneration: async () => ROUTE.accountRouteGeneration,
      };
    }

    beforeEach(() => {
      databases.coreDb
        .prepare(
          `INSERT INTO identity_accounts
             (id, tenant_id, user_id, account_type, lifecycle_state,
              directory_publication_state, created_at, updated_at)
           VALUES (?, ?, 'user-1', 'end_user', 'active', 'active', 1, 1)`
        )
        .run(ACCOUNT_ID, TENANT);
      databases.piiDb
        .prepare(
          `INSERT INTO account_pii_records
             (tenant_id, account_id, user_id, subject_id, email, created_at, updated_at)
           VALUES (?, ?, 'user-1', 'subject-1', 'a@example.test', 1, 1)`
        )
        .run(TENANT, ACCOUNT_ID);
    });

    it('hands the account its Core and PII connections, and the PII read goes through the PII role', async () => {
      const { runtime } = freshTenantRuntime(databases, {
        lookupMembershipReader: await membership(),
      });
      const resolved = await runtime.env.RUNTIME_DATA_PORTS?.resolveAccount({
        tenantId: TENANT,
        indexKind: 'account_id',
        identifier: ACCOUNT_ID,
      });
      expect(resolved?.accountId).toBe(ACCOUNT_ID);
      expect(resolved?.coreDb).toBe(databases.coreEndUser);
      expect(resolved?.piiDb).toBe(databases.piiEndUser);
      expect(resolved?.piiBindingRef).toBe(AWS_ACCOUNT_PII_STORE.bindingRef);
      const row = await (resolved?.piiDb as DatabaseAdapter).queryOne<{ email: string }>(
        'SELECT email FROM account_pii_records WHERE tenant_id = ? AND account_id = ?',
        [TENANT, ACCOUNT_ID]
      );
      expect(row?.email).toBe('a@example.test');
    });

    it('still never offers the PII audit port, even for a known account', async () => {
      const { runtime } = freshTenantRuntime(databases, {
        lookupMembershipReader: await membership(),
      });
      await expect(
        runtime.env.RUNTIME_DATA_PORTS?.resolveAccountPiiForAudit({
          tenantId: TENANT,
          accountId: ACCOUNT_ID,
        })
      ).rejects.toThrow(ACCOUNT_PII_UNAVAILABLE);
    });

    it('names no PII connection for any other binding', async () => {
      const reader = await membership();
      const elsewhere = {
        ...ROUTE,
        targets: ROUTE.targets.map((target) =>
          target.dataRole === 'tenant_pii' ? { ...target, bindingRef: 'ELSEWHERE_TDB_PII' } : target
        ),
      };
      const { runtime } = freshTenantRuntime(databases, {
        lookupMembershipReader: {
          ...reader,
          activeRows: async (tenantId, wanted) =>
            (await reader.activeRows(tenantId, wanted)).map((row) => ({
              ...row,
              route_projection_json: JSON.stringify(elsewhere),
            })),
        },
      });
      await expect(
        runtime.env.RUNTIME_DATA_PORTS?.resolveAccount({
          tenantId: TENANT,
          indexKind: 'account_id',
          identifier: ACCOUNT_ID,
        })
      ).rejects.toThrow('aws_data_pii_route_missing');
    });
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

  it('records the two-segment events of consent and sign-out, and refuses one segment', async () => {
    const { runtime, audit } = freshTenantRuntime(databases);
    const events = runtime.env.EVENT_RUNTIME_PORTS!;
    for (const type of ['consent.granted', 'user.logout']) {
      await expect(
        events.publish({ type, tenantId: TENANT, data: { userId: 'user-1', clientId: 'app' } })
      ).resolves.toMatchObject({ success: true });
    }
    expect(audit.append).toHaveBeenCalledTimes(2);
    await expect(
      events.publish({ type: 'consent', tenantId: TENANT, data: { userId: 'user-1' } })
    ).rejects.toThrow('aws_event_delivery_unsupported');
  });

  it("reads a platform-wide setting as the tenant's own: absent unless written there", async () => {
    await databases.prepare();
    const { runtime } = freshTenantRuntime(databases);
    const config = runtime.env.AUTHRIM_CONFIG as unknown as {
      get(key: string): Promise<string | null>;
    };
    await expect(config.get('rate_limit_profile_override')).resolves.toBeNull();
  });

  it('keeps transient SAML keys to their prefix', async () => {
    const { runtime } = freshTenantRuntime(databases);
    const state = runtime.env.STATE_STORE as unknown as { get(key: string): Promise<unknown> };
    await expect(state.get('session:default:abc')).rejects.toThrow();
  });
});
