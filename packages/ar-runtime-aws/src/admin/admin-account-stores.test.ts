// The AWS single-store parts of account create and delete, without a database: the store
// resolver's fixed values, the stateless account allocation (through the producer's own
// validator and publication builder), the shard paging, the Lookup key provider and the event
// targets. The same parts over real PostgreSQL: admin-account-stores.postgres.test.ts.
import { describe, expect, it } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { validateControlAccountRouteAllocationResult } from '@authrim/ar-lib-core/services/control-plane/control-plane-contracts';
import {
  LOOKUP_HMAC_KEY_STATE_AUDIENCE,
  fingerprintLookupHmacKey,
} from '@authrim/ar-lib-core/services/lookup-directory/hmac-key-state';
import { createLookupBlindIndexes } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import { validateAccountDirectoryPublication } from '@authrim/ar-lib-core/services/lookup-directory/publication';
import { buildInitialAccountDirectoryPublication } from '../../../ar-management/src/account-directory-producer';
import { loadLookupHmacRuntimeKeys } from '../../../ar-management/src/lookup-hmac-runtime';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSingleStoreAccountAllocation } from '../control/local-account-allocation';
import {
  AWS_ACCOUNT_CORE_STORE,
  AWS_ACCOUNT_PII_STORE,
  createAwsAccountEventTargets,
  createAwsSingleStoreAccountResolver,
} from './admin-account-stores';
import { createAwsFreshAdminEnv } from './admin-fresh-env';
import {
  AWS_ADMIN_API_USERS_LOOKUP_KEY_ROTATION_UNSUPPORTED,
  createAwsLookupHmacKeyProvider,
} from './admin-lookup-keys';

const KEY = { generation: 3, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };
const NOW_MS = 1_800_000_000_123;

function stores() {
  const core = sqliteAdapter(openSqlite());
  const pii = sqliteAdapter(openSqlite());
  const lookup = sqliteAdapter(openSqlite());
  return {
    core,
    pii,
    lookup,
    resolver: createAwsSingleStoreAccountResolver({ core, pii, lookup }),
  };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'default',
    accountIdBlindDigest: 'a'.repeat(64),
    residencyPolicyId: 'builtin:residency:default',
    residencyPartition: 'default',
    idempotencyKey: 'account-create:key-1',
    dataRoles: ['tenant_core/users', 'tenant_pii'] as Array<'tenant_core/users' | 'tenant_pii'>,
    ...overrides,
  };
}

describe('AWS single-store account resolver', () => {
  it('names one Core and one PII store with the fixed route values', async () => {
    const { core, pii, resolver } = stores();
    await expect(resolver.activeSources('default', 'tenant_core/users')).resolves.toEqual([
      {
        dataRole: 'tenant_core/users',
        residencyPartition: 'default',
        shardId: 'platform-core-default',
        bindingRef: 'PLATFORM_TDB_DEFAULT',
        routeGeneration: 1,
        store: core,
      },
    ]);
    await expect(resolver.activeSources('default', 'tenant_pii')).resolves.toEqual([
      {
        dataRole: 'tenant_pii',
        residencyPartition: 'default',
        shardId: 'platform-pii-default',
        bindingRef: 'PLATFORM_TDB_PII_DEFAULT',
        routeGeneration: 1,
        store: pii,
      },
    ]);
    await expect(resolver.activeSources('default', 'tenant_core/default' as never)).rejects.toThrow(
      'aws_account_stores_role_invalid'
    );
  });

  it('passes the route checks the allocation validator and the exact search apply to names', () => {
    // control-plane-contracts.ts SAFE_D1_BINDING, the search's binding and SAFE_ID patterns.
    for (const store of [AWS_ACCOUNT_CORE_STORE, AWS_ACCOUNT_PII_STORE]) {
      expect(store.bindingRef).toMatch(/^[A-Z][A-Z0-9_]*_TDB_[A-Z0-9_]{1,123}$/u);
      expect(store.bindingRef).toMatch(/^[A-Z][A-Z0-9_]{0,127}$/u);
      expect(store.shardId).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u);
    }
  });

  it('resolves only the two store names, every bucket to the Lookup store, no bound shards', async () => {
    const { core, pii, lookup, resolver } = stores();
    expect(resolver.byBindingRef('PLATFORM_TDB_DEFAULT')).toBe(core);
    expect(resolver.byBindingRef('PLATFORM_TDB_PII_DEFAULT')).toBe(pii);
    for (const name of ['DB', 'DB_PII', 'toString', '__proto__', 'PLATFORM_TDB_LOOKUP'])
      expect(resolver.byBindingRef(name)).toBeNull();
    await expect(resolver.lookupForBucket(0)).resolves.toBe(lookup);
    await expect(resolver.lookupForBucket(4095)).resolves.toBe(lookup);
    for (const bucket of [-1, 4096, 1.5, Number.NaN])
      await expect(resolver.lookupForBucket(bucket)).rejects.toThrow(
        'aws_account_stores_bucket_invalid'
      );
    expect(resolver.boundCoreSources).toBeUndefined();
  });

  it('refuses a missing store or one connection for two stores', () => {
    const { core, pii, lookup } = stores();
    for (const databases of [
      { core, pii: core, lookup },
      { core, pii, lookup: pii },
      { core, pii, lookup: core },
      { core, pii, lookup: undefined as unknown as DatabaseAdapter },
    ])
      expect(() => createAwsSingleStoreAccountResolver(databases)).toThrow(
        'aws_account_stores_invalid'
      );
  });

  it('names the stores by the same names in the fresh admin Env routing maps', async () => {
    const admin = sqliteAdapter(openSqlite());
    const core = sqliteAdapter(openSqlite());
    const pii = sqliteAdapter(openSqlite());
    const env = createAwsFreshAdminEnv({
      config: { profile: 'm0', mode: 'read_only', origin: 'https://admin.example.test' },
      environmentName: 'aws-test',
      databases: { admin, core, pii },
      state: {
        putKey: async () => undefined,
        getKey: async () => null,
        deleteKey: async () => false,
      },
      auth: {} as never,
      audit: { append: async () => undefined },
      lookupReadKeys: [KEY],
      loggingCursorHmacSecret: 'c'.repeat(32),
    });
    const directory = env.RUNTIME_DATA_PORTS?.accountDirectory;
    if (!directory) throw new Error('account directory missing');
    await expect(directory.listAccountStores({ tenantId: 'default' })).resolves.toEqual([
      {
        coreBindingRef: 'PLATFORM_TDB_DEFAULT',
        piiBindingRef: 'PLATFORM_TDB_PII_DEFAULT',
        coreDb: core,
        piiDb: pii,
      },
    ]);
  });
});

describe('AWS single-store account allocation', () => {
  it('answers the full allocation the validator accepts, the same on allocate, commit and re-send', async () => {
    const allocation = createAwsSingleStoreAccountAllocation({ tenantId: 'default' });
    const expected = {
      tenantId: 'default',
      residencyPolicyId: 'builtin:residency:default',
      residencyPartition: 'default',
      dataRoles: ['tenant_core/users', 'tenant_pii'] as const,
    };
    const allocated = await allocation.tryAllocateAccountRoute(request());
    expect(allocated.state).toBe('allocated');
    if (allocated.state !== 'allocated') throw new Error('unreachable');
    const validated = validateControlAccountRouteAllocationResult(allocated.allocation, expected);
    expect(validated).toEqual(allocated.allocation);
    expect(validated.targets).toEqual([
      {
        allocationId: expect.stringMatching(/^aws-alloc-[a-f0-9]{64}$/u) as unknown,
        dataRole: 'tenant_core/users',
        residencyPartition: 'default',
        shardId: 'platform-core-default',
        bindingRef: 'PLATFORM_TDB_DEFAULT',
        routeGeneration: 1,
      },
      {
        allocationId: expect.stringMatching(/^aws-alloc-[a-f0-9]{64}$/u) as unknown,
        dataRole: 'tenant_pii',
        residencyPartition: 'default',
        shardId: 'platform-pii-default',
        bindingRef: 'PLATFORM_TDB_PII_DEFAULT',
        routeGeneration: 1,
      },
    ]);
    // Deterministic per tenant, key and role; another key gives other ids.
    await expect(allocation.allocateAccountRoute(request())).resolves.toEqual(validated);
    const committed = validateControlAccountRouteAllocationResult(
      await allocation.commitAccountRoute(request()),
      expected
    );
    expect(committed).toEqual(validated);
    const other = await allocation.commitAccountRoute(request({ idempotencyKey: 'other-key' }));
    expect(other.targets.map((target) => target.allocationId)).not.toEqual(
      validated.targets.map((target) => target.allocationId)
    );
    await expect(allocation.releaseAccountRoute(request())).resolves.toBeUndefined();
  });

  it('answers exactly the roles asked for and echoes the request partition and policy', async () => {
    const allocation = createAwsSingleStoreAccountAllocation({ tenantId: 'default' });
    const pii = await allocation.commitAccountRoute(
      request({ dataRoles: ['tenant_pii'], residencyPolicyId: 'policy-2' })
    );
    expect(pii.residencyPolicyId).toBe('policy-2');
    expect(pii.targets.map((target) => target.dataRole)).toEqual(['tenant_pii']);
  });

  it('refuses another tenant and malformed requests', async () => {
    expect(() => createAwsSingleStoreAccountAllocation({ tenantId: 'Bad Tenant' })).toThrow(
      'aws_account_allocation_tenant_invalid'
    );
    const allocation = createAwsSingleStoreAccountAllocation({ tenantId: 'default' });
    for (const overrides of [
      { tenantId: 'other' },
      { idempotencyKey: '' },
      { idempotencyKey: 'a\0b' },
      { dataRoles: [] },
      { dataRoles: ['tenant_pii', 'tenant_pii'] },
      { dataRoles: ['tenant_core/default'] },
    ]) {
      await expect(allocation.commitAccountRoute(request(overrides))).rejects.toThrow(
        'aws_account_allocation_request_invalid'
      );
      await expect(allocation.releaseAccountRoute(request(overrides))).rejects.toThrow(
        'aws_account_allocation_request_invalid'
      );
    }
  });

  it('pages one Core shard by afterShardId and then ends', async () => {
    const allocation = createAwsSingleStoreAccountAllocation({ tenantId: 'default' });
    const shard = {
      shardId: 'platform-core-default',
      bindingRef: 'PLATFORM_TDB_DEFAULT',
      residencyPartition: 'default',
      routeGeneration: 1,
    };
    await expect(
      allocation.listAccountDirectorySourceShards({ afterShardId: null, limit: 1 })
    ).resolves.toEqual([shard]);
    await expect(
      allocation.listAccountDirectorySourceShards({ afterShardId: 'platform-core-a', limit: 5 })
    ).resolves.toEqual([shard]);
    for (const afterShardId of ['platform-core-default', 'platform-core-e', 'z'])
      await expect(
        allocation.listAccountDirectorySourceShards({ afterShardId, limit: 1 })
      ).resolves.toEqual([]);
    for (const page of [
      { afterShardId: null, limit: 0 },
      { afterShardId: 1 as unknown as string, limit: 1 },
    ])
      await expect(allocation.listAccountDirectorySourceShards(page)).rejects.toThrow(
        'aws_account_allocation_shard_page_invalid'
      );
  });

  it('builds the producer publication through the allocation and the key provider', async () => {
    const env = {
      CONTROL: createAwsSingleStoreAccountAllocation({ tenantId: 'default' }),
      LOOKUP_HMAC_KEYS: createAwsLookupHmacKeyProvider({
        environmentId: 'aws-test',
        lookupReadKeys: [KEY],
      }),
    } as unknown as Env;
    const publication = await buildInitialAccountDirectoryPublication(env, {
      tenantId: 'default',
      accountId: 'account:user-1',
      email: 'person@example.com',
      residencyPolicyId: 'builtin:residency:default',
      residencyPartition: 'default',
      idempotencyKey: 'account-create:key-1',
      operationId: 'op-1',
    });
    await expect(validateAccountDirectoryPublication(publication)).resolves.toEqual(publication);
    expect(publication.routeProjection.targets).toEqual([
      {
        dataRole: 'tenant_core/users',
        residencyPartition: 'default',
        shardId: 'platform-core-default',
        bindingRef: 'PLATFORM_TDB_DEFAULT',
        requiredBindingRouteGeneration: 1,
      },
      {
        dataRole: 'tenant_pii',
        residencyPartition: 'default',
        shardId: 'platform-pii-default',
        bindingRef: 'PLATFORM_TDB_PII_DEFAULT',
        requiredBindingRouteGeneration: 1,
      },
    ]);
    expect(publication.indexes.map((index) => index.hmacKeyGeneration)).toEqual([3, 3]);
  });
});

describe('AWS Lookup key provider', () => {
  it('loads the one deployment key as a stable key state, re-derived on each load', async () => {
    const provider = createAwsLookupHmacKeyProvider({
      environmentId: 'aws-test',
      lookupReadKeys: [KEY],
    });
    const loaded = await provider.load({ nowMs: NOW_MS });
    expect(loaded).toEqual({
      state: {
        iss: 'authrim-aws-deployment',
        aud: LOOKUP_HMAC_KEY_STATE_AUDIENCE,
        iat: 1_800_000_000,
        exp: 1_800_086_400,
        environmentId: 'aws-test',
        generation: 3,
        rotationState: 'stable',
        writeMode: 'current_only',
        current: {
          generation: 3,
          keyId: 'aws-lookup-3',
          slot: 'A',
          fingerprint: await fingerprintLookupHmacKey(KEY.secret),
        },
        previous: null,
      },
      readKeys: [KEY],
      writeKeys: [KEY],
    });
    const later = await provider.load({ nowMs: NOW_MS + 90_000_000 });
    expect(later.state.iat).toBe(1_800_090_000);
    expect(later.state.exp).toBe(1_800_176_400);
    // The shared loader takes the provider before any registry check.
    await expect(
      loadLookupHmacRuntimeKeys({ LOOKUP_HMAC_KEYS: provider } as unknown as Env, {
        nowMs: NOW_MS,
      })
    ).resolves.toEqual(loaded);
    const indexes = await createLookupBlindIndexes(
      'email_exact',
      'a@example.com',
      loaded.writeKeys
    );
    expect(indexes).toHaveLength(1);
  });

  it('refuses two keys (no rotation), none, a short key and an unsafe environment id', async () => {
    for (const lookupReadKeys of [[KEY, { ...KEY, generation: 4 }], []])
      expect(() =>
        createAwsLookupHmacKeyProvider({ environmentId: 'aws-test', lookupReadKeys })
      ).toThrow(AWS_ADMIN_API_USERS_LOOKUP_KEY_ROTATION_UNSUPPORTED);
    expect(() =>
      createAwsLookupHmacKeyProvider({ environmentId: 'bad id', lookupReadKeys: [KEY] })
    ).toThrow('aws_lookup_keys_invalid');
    expect(() =>
      createAwsLookupHmacKeyProvider({
        environmentId: 'aws-test',
        lookupReadKeys: [{ generation: 0, secret: KEY.secret }],
      })
    ).toThrow('aws_lookup_keys_invalid');
    const short = createAwsLookupHmacKeyProvider({
      environmentId: 'aws-test',
      lookupReadKeys: [{ generation: 1, secret: 'too-short' }],
    });
    await expect(short.load({ nowMs: NOW_MS })).rejects.toThrow('lookup_hmac_key_material_invalid');
    await expect(short.load({ nowMs: NOW_MS })).rejects.toThrow('lookup_hmac_key_material_invalid');
  });
});

describe('AWS account event targets', () => {
  it('delivers no lifecycle event to a plugin', async () => {
    await expect(createAwsAccountEventTargets().resolve('default')).resolves.toEqual([]);
  });
});
