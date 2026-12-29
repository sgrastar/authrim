/**
 * accountStoreHolding (and adminAccountCoreAdapter over it) on a runtime that sets the account
 * store port (ACCOUNT_STORES, AWS): the tenant's account Core stores come from the port, not the
 * Cloudflare registry, with the same tenant scoping, de-duplication and ambiguity refusal, over
 * real Core schemas (SQLite). Without the port the registry is read exactly as before. The same of
 * tenantRBACStores, whose stores the role and group writes use.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountRouteSource,
  AccountStoreResolver,
  DatabaseAdapter,
  Env,
} from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';

const mocks = vi.hoisted(() => {
  const route: Record<string, unknown> = { allocationScope: 'shared_pool' };
  return {
    registry: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    metadata: null as DatabaseAdapter | null,
    route,
  };
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  resolveTenantAssignedDatabaseSourcesFromRegistry: (...args: unknown[]) => mocks.registry(...args),
  createAuthContextFromHono: () => ({ coreAdapter: mocks.metadata }),
  getTenantMetadataContextFromHono: () => ({
    tenantId: 'tenant-a',
    coreDb: mocks.metadata,
    route: mocks.route,
  }),
}));

import { accountStoreHolding, tenantRBACStores } from '../rbac-account-stores';
import { adminAccountCoreAdapter } from '../admin-account-storage';

type Store = ReturnType<typeof openCoreStore>;

function account(store: Store, userId: string, lifecycle = 'active', tenantId = 'tenant-a') {
  if (tenantId !== 'tenant-a')
    store.db
      .prepare(
        `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 1) ON CONFLICT (id) DO NOTHING`
      )
      .run(tenantId, `code-${tenantId}`, `key-${tenantId}`, tenantId);
  store.db
    .prepare(
      `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
         directory_publication_state, created_at, updated_at)
       VALUES (?, ?, 'user', ?, ?, 'active', 1, 1)`
    )
    .run(`account:${userId}`, tenantId, lifecycle, userId);
}

function source(bindingRef: string, store: unknown): AccountRouteSource {
  return {
    dataRole: 'tenant_core/users',
    residencyPartition: 'default',
    shardId: `shard-${bindingRef}`,
    bindingRef,
    routeGeneration: 1,
    store: store as AccountRouteSource['store'],
  };
}

/** A port answering `sources` for every tenant, recording what it was asked. */
function port(sources: () => AccountRouteSource[]) {
  const asked: unknown[][] = [];
  const resolver: AccountStoreResolver = {
    byBindingRef: () => null,
    activeSources: async (...args) => {
      asked.push(args);
      return sources();
    },
    lookupForBucket: async () => {
      throw new Error('unused');
    },
  };
  return { env: { ACCOUNT_STORES: resolver } as unknown as Env, asked };
}

/** Counts the reads of an adapter. */
function counted(adapter: DatabaseAdapter) {
  let reads = 0;
  const queryOne: DatabaseAdapter['queryOne'] = (...args) => {
    reads += 1;
    return adapter.queryOne(...args);
  };
  const wrapped: DatabaseAdapter = { ...adapter, queryOne };
  return { adapter: wrapped, reads: () => reads };
}

describe('accountStoreHolding through the account store port', () => {
  let one: Store;
  let two: Store;

  beforeEach(() => {
    mocks.registry.mockReset();
    one = openCoreStore();
    two = openCoreStore();
  });

  it("finds the store holding a non-active account, from the tenant's port sources only", async () => {
    account(two, 'user-a', 'suspended');
    const { env, asked } = port(() => [
      source('CORE_1', one.adapter),
      source('CORE_2', two.adapter),
    ]);
    await expect(accountStoreHolding(env, 'tenant-a', 'user-a')).resolves.toBe(two.adapter);
    expect(asked).toEqual([['tenant-a', 'tenant_core/users']]);
    expect(mocks.registry).not.toHaveBeenCalled();
    await expect(accountStoreHolding(env, 'tenant-a', 'user-missing')).resolves.toBeNull();
  });

  it('reads a store two routes name once, and refuses two stores that both hold the account', async () => {
    account(one, 'user-a');
    const reading = counted(one.adapter);
    const same = port(() => [source('CORE_1', reading.adapter), source('CORE_1', reading.adapter)]);
    await expect(accountStoreHolding(same.env, 'tenant-a', 'user-a')).resolves.toBe(
      reading.adapter
    );
    expect(reading.reads()).toBe(1);

    account(two, 'user-a');
    const both = port(() => [source('CORE_1', one.adapter), source('CORE_2', two.adapter)]);
    await expect(accountStoreHolding(both.env, 'tenant-a', 'user-a')).rejects.toThrow(
      'rbac_account_store_ambiguous'
    );
  });

  it("reads each row for the tenant asked: another tenant's account is not this one's", async () => {
    account(one, 'user-a', 'active', 'tenant-b');
    const { env } = port(() => [source('CORE_1', one.adapter)]);
    await expect(accountStoreHolding(env, 'tenant-a', 'user-a')).resolves.toBeNull();
    await expect(accountStoreHolding(env, 'tenant-b', 'user-a')).resolves.toBe(one.adapter);
  });

  it('leaves a deleted account out unless a Core audit view includes it', async () => {
    account(one, 'user-a', 'deleted');
    const { env } = port(() => [source('CORE_1', one.adapter)]);
    await expect(accountStoreHolding(env, 'tenant-a', 'user-a')).resolves.toBeNull();
    await expect(
      accountStoreHolding(env, 'tenant-a', 'user-a', { includeDeleted: true })
    ).resolves.toBe(one.adapter);
  });

  it('fails closed on a port answer that is not a set of account Core stores', async () => {
    const answers: Array<() => AccountRouteSource[]> = [
      () => [],
      () => [{ ...source('PII_1', one.adapter), dataRole: 'tenant_pii' }],
      () => [source('', one.adapter)],
      () => [source('CORE_1', { not: 'a database' })],
      () => Array.from({ length: 65 }, (_, n) => source(`CORE_${n}`, one.adapter)),
    ];
    for (const answer of answers)
      await expect(accountStoreHolding(port(answer).env, 'tenant-a', 'user-a')).rejects.toThrow(
        'rbac_account_stores_unavailable'
      );
    expect(mocks.registry).not.toHaveBeenCalled();
  });

  it('gives adminAccountCoreAdapter the holding store (the suspend, lock and activate path)', async () => {
    account(two, 'user-a', 'locked');
    mocks.metadata = openCoreStore().adapter;
    const { env } = port(() => [source('CORE_1', one.adapter), source('CORE_2', two.adapter)]);
    const c = { env } as unknown as Parameters<typeof adminAccountCoreAdapter>[0];
    await expect(adminAccountCoreAdapter(c, 'tenant-a', 'user-a')).resolves.toBe(two.adapter);
  });
});

describe('accountStoreHolding without the port (Cloudflare)', () => {
  it('reads the registry as before', async () => {
    const one = openCoreStore();
    account(one, 'user-a', 'suspended');
    mocks.registry.mockReset();
    mocks.registry.mockResolvedValue([
      { bindingRef: 'TDB_USERS_1', source: one.adapter },
      { bindingRef: 'TDB_USERS_1', source: one.adapter },
    ]);
    const env = {} as Env;
    await expect(accountStoreHolding(env, 'tenant-a', 'user-a')).resolves.toBeTruthy();
    expect(mocks.registry).toHaveBeenCalledTimes(1);
    expect(mocks.registry).toHaveBeenCalledWith(env, {
      tenantId: 'tenant-a',
      role: 'tenant_core',
      dataRole: 'tenant_core/users',
      maxStores: 64,
      concurrency: 4,
    });
  });
});

describe('tenantRBACStores of a routed tenant', () => {
  const context = (env: Env) => ({ env }) as unknown as Parameters<typeof tenantRBACStores>[0];

  beforeEach(() => {
    mocks.registry.mockReset();
    mocks.route = { allocationScope: 'shared_pool' };
    mocks.metadata = openCoreStore().adapter;
  });

  it('takes the account stores from the port, for this tenant, and reads no registry', async () => {
    const [one, two] = [openCoreStore(), openCoreStore()];
    const { env, asked } = port(() => [
      source('CORE_1', one.adapter),
      source('CORE_2', two.adapter),
      source('CORE_1', one.adapter),
    ]);
    const stores = await tenantRBACStores(context(env), 'tenant-a');
    expect(stores.routed).toBe(true);
    expect(stores.metadata).toBe(mocks.metadata);
    // The port's own adapters: what they may write, these stores may.
    expect(stores.accounts).toHaveLength(2);
    expect(stores.accounts[0]).toBe(one.adapter);
    expect(stores.accounts[1]).toBe(two.adapter);
    expect(asked).toEqual([['tenant-a', 'tenant_core/users']]);
    expect(mocks.registry).not.toHaveBeenCalled();
  });

  it('fails closed on a port answer without a store', async () => {
    await expect(tenantRBACStores(context(port(() => []).env), 'tenant-a')).rejects.toThrow(
      'rbac_account_stores_unavailable'
    );
  });

  it('reads the registry without the port, the metadata database matched by its binding', async () => {
    const other = openCoreStore();
    mocks.route = { allocationScope: 'shared_pool', bindingRef: 'TDB_META' };
    mocks.registry.mockResolvedValue([
      { bindingRef: 'TDB_META', source: openCoreStore().adapter },
      { bindingRef: 'TDB_USERS_1', source: other.adapter },
    ]);
    const stores = await tenantRBACStores(context({} as Env), 'tenant-a');
    expect(mocks.registry).toHaveBeenCalledTimes(1);
    expect(stores.accounts).toHaveLength(2);
    expect(stores.accounts[0]).toBe(mocks.metadata);
    expect(stores.accounts[1]).toBe(other.adapter);
  });
});
