import type { D1Database } from '@cloudflare/workers-types';
import type {
  AccountStoreResolver,
  DatabaseAdapter,
  Env,
  ResolvedLookupHmacKeys,
} from '@authrim/ar-lib-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveTenantAssignedDatabaseSourcesFromRegistry: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  resolveTenantAssignedDatabaseSourcesFromRegistry:
    mocks.resolveTenantAssignedDatabaseSourcesFromRegistry,
}));

import {
  accountStoreByBindingRef,
  accountStoreResolverFromEnv,
  createWorkersAccountStoreResolver,
  noRetryD1Adapter,
  noRetryDatabaseAdapter,
} from '../account-store-resolver';
import { loadLookupHmacRuntimeKeys } from '../lookup-hmac-runtime';
import { CrossShardAccountExactSearchService } from '../cross-shard-account-list';

function d1Binding(overrides: Partial<Record<'prepare' | 'batch' | 'withSession', unknown>> = {}) {
  return {
    prepare: vi.fn(),
    batch: vi.fn(),
    withSession: vi.fn(),
    ...overrides,
  } as unknown as D1Database;
}

/** A D1 binding whose every statement fails with `error`, counting the attempts. */
function failingD1(error: unknown) {
  let attempts = 0;
  const statement = {
    bind: () => statement,
    first: async () => {
      attempts += 1;
      throw error;
    },
    all: async () => {
      attempts += 1;
      throw error;
    },
    run: async () => {
      attempts += 1;
      throw error;
    },
  };
  const binding = {
    prepare: () => statement,
    batch: async () => {
      attempts += 1;
      throw error;
    },
    withSession: () => ({ prepare: () => statement, batch: binding.batch }),
  };
  return { binding: binding as unknown as D1Database, attempts: () => attempts };
}

describe('Workers account store resolver', () => {
  beforeEach(() => {
    mocks.resolveTenantAssignedDatabaseSourcesFromRegistry.mockReset();
  });

  it('asks the registry for one role at a time, 32 stores at 4 in flight', async () => {
    const store = d1Binding();
    mocks.resolveTenantAssignedDatabaseSourcesFromRegistry.mockResolvedValue([
      {
        dataRole: 'tenant_pii',
        residencyPartition: 'default',
        shardId: 'pii-1',
        bindingRef: 'TDB_PII_1',
        bindingRouteGeneration: 3,
        source: store,
      },
    ]);
    const env = {} as Env;
    const resolver = createWorkersAccountStoreResolver(env);

    await expect(resolver.activeSources('tenant-a', 'tenant_pii')).resolves.toEqual([
      {
        dataRole: 'tenant_pii',
        residencyPartition: 'default',
        shardId: 'pii-1',
        bindingRef: 'TDB_PII_1',
        routeGeneration: 3,
        store,
      },
    ]);
    expect(mocks.resolveTenantAssignedDatabaseSourcesFromRegistry).toHaveBeenCalledTimes(1);
    expect(mocks.resolveTenantAssignedDatabaseSourcesFromRegistry).toHaveBeenCalledWith(env, {
      tenantId: 'tenant-a',
      role: 'tenant_pii',
      dataRole: 'tenant_pii',
      maxStores: 32,
      concurrency: 4,
    });

    mocks.resolveTenantAssignedDatabaseSourcesFromRegistry.mockResolvedValue([]);
    await resolver.activeSources('tenant-a', 'tenant_core/users');
    expect(mocks.resolveTenantAssignedDatabaseSourcesFromRegistry).toHaveBeenLastCalledWith(env, {
      tenantId: 'tenant-a',
      role: 'tenant_core',
      dataRole: 'tenant_core/users',
      maxStores: 32,
      concurrency: 4,
    });
    expect(mocks.resolveTenantAssignedDatabaseSourcesFromRegistry).toHaveBeenCalledTimes(2);
  });

  it('gives a binding on env as it is, and the bound bindings for the repair scan', async () => {
    const core = d1Binding();
    const env = {
      TDB_USERS_1: core,
      TDB_EMPTY: null,
      lowercase_binding: d1Binding(),
      AUTHRIM_ENVIRONMENT_NAME: 'test',
    } as unknown as Env;
    const resolver = createWorkersAccountStoreResolver(env);
    expect(resolver.byBindingRef('TDB_USERS_1')).toBe(core);
    expect(resolver.byBindingRef('TDB_EMPTY')).toBeNull();
    expect(resolver.byBindingRef('AUTHRIM_ENVIRONMENT_NAME')).toBeNull();
    expect(resolver.byBindingRef('TDB_MISSING')).toBeNull();
    const bound = await resolver.boundCoreSources!();
    expect(bound.map((entry) => entry.bindingRef)).toEqual([
      'TDB_USERS_1',
      'TDB_EMPTY',
      'AUTHRIM_ENVIRONMENT_NAME',
    ]);
    expect(bound[0].store).toBe(core);
  });

  it("uses the runtime's port when env sets one", () => {
    const port = { byBindingRef: () => null } as unknown as AccountStoreResolver;
    expect(accountStoreResolverFromEnv({ ACCOUNT_STORES: port } as unknown as Env)).toBe(port);
    expect(accountStoreResolverFromEnv({} as Env)).not.toBe(port);
  });

  it("refuses a missing or incomplete binding with the call site's error code", () => {
    const complete = d1Binding();
    const resolver = createWorkersAccountStoreResolver({
      TDB_OK: complete,
      TDB_NO_SESSIONS: d1Binding({ withSession: undefined }),
      TDB_NO_BATCH: d1Binding({ batch: undefined }),
      TDB_TEXT: 'not-a-binding',
    } as unknown as Env);
    expect(accountStoreByBindingRef(resolver, 'TDB_OK', 'site_binding_unavailable')).toBe(complete);
    for (const ref of ['TDB_NO_SESSIONS', 'TDB_NO_BATCH', 'TDB_TEXT', 'TDB_MISSING']) {
      expect(() => accountStoreByBindingRef(resolver, ref, 'site_binding_unavailable')).toThrow(
        'site_binding_unavailable'
      );
    }
    const adapter = {
      query: vi.fn(),
      queryOne: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(),
      batch: vi.fn(),
      isHealthy: vi.fn(),
      getType: vi.fn(),
      close: vi.fn(),
    } as unknown as DatabaseAdapter;
    const port = { byBindingRef: () => adapter } as unknown as AccountStoreResolver;
    expect(accountStoreByBindingRef(port, 'ANY', 'site_binding_unavailable')).toBe(adapter);
  });
});

describe('no-retry adapters at the raw D1 sites', () => {
  const failures = [
    ['a transient error', () => new Error('D1_ERROR: Network connection lost')],
    ['a mirrored read mismatch', () => new Error('lookup_write_reflection_mismatch')],
    [
      'a UNIQUE constraint error',
      () => new Error('D1_ERROR: UNIQUE constraint failed: lookup_identifiers.digest'),
    ],
  ] as const;

  it.each(failures)('surface %s itself, after one attempt', async (_name, make) => {
    const failure = make();
    const d1 = failingD1(failure);
    const adapter = noRetryD1Adapter(d1.binding, 'test-no-retry');
    await expect(adapter.queryOne('SELECT 1', [])).rejects.toBe(failure);
    expect(d1.attempts()).toBe(1);
    await expect(adapter.execute('UPDATE t SET a = ?', [1])).rejects.toBe(failure);
    expect(d1.attempts()).toBe(2);
    await expect(adapter.batch([{ sql: 'UPDATE t SET a = ?', params: [1] }])).rejects.toBe(failure);
    expect(d1.attempts()).toBe(3);
  });

  it('keep an adapter from a port as it is', () => {
    const adapter = {
      query: vi.fn(),
      queryOne: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(),
      batch: vi.fn(),
      isHealthy: vi.fn(),
      getType: vi.fn(),
      close: vi.fn(),
    } as unknown as DatabaseAdapter;
    expect(noRetryDatabaseAdapter(adapter, 'test')).toBe(adapter);
  });
});

describe('LOOKUP_HMAC_KEYS', () => {
  it("is used before the registry checks, with the caller's time", async () => {
    const keys = { writeKey: { generation: 1 } } as unknown as ResolvedLookupHmacKeys;
    const load = vi.fn(async () => keys);
    await expect(
      loadLookupHmacRuntimeKeys({ LOOKUP_HMAC_KEYS: { load } } as unknown as Env, {
        nowMs: 1234,
      })
    ).resolves.toBe(keys);
    expect(load).toHaveBeenCalledWith({ nowMs: 1234 });
  });

  it('is absent on Cloudflare, where a missing registry still refuses', async () => {
    await expect(loadLookupHmacRuntimeKeys({} as Env)).rejects.toThrow(
      'lookup_hmac_key_state_unavailable'
    );
  });
});

describe('exact account search without a Lookup registry', () => {
  it.each(['active_search', 'account_lifecycle'] as const)(
    'is unavailable for %s on Cloudflare',
    async (purpose) => {
      const search = new CrossShardAccountExactSearchService({} as Env);
      await expect(
        search.find({ tenantId: 'tenant-a', identifier: 'user-a', purpose })
      ).rejects.toThrow('cross_shard_account_lookup_registry_unavailable');
      await expect(
        search.find({ tenantId: 'tenant-a', identifier: 'person@example.com', purpose })
      ).rejects.toThrow('cross_shard_account_lookup_registry_unavailable');
    }
  );

  it('with an account store port, still needs the registry for a Lookup search only', async () => {
    const activeSources = vi.fn(async () => []);
    const env = {
      ACCOUNT_STORES: { activeSources, byBindingRef: () => null },
    } as unknown as Env;
    const search = new CrossShardAccountExactSearchService(env);
    await expect(
      search.find({ tenantId: 'tenant-a', identifier: 'user-a', purpose: 'active_search' })
    ).rejects.toThrow('cross_shard_account_lookup_registry_unavailable');
    expect(activeSources).not.toHaveBeenCalled();

    // A lifecycle search by account id reads the shards the port gives, with no registry.
    await search
      .find({ tenantId: 'tenant-a', identifier: 'user-a', purpose: 'account_lifecycle' })
      .catch(() => undefined);
    expect(activeSources).toHaveBeenCalledWith('tenant-a', 'tenant_core/users');
    expect(activeSources).toHaveBeenCalledWith('tenant-a', 'tenant_pii');
  });
});
