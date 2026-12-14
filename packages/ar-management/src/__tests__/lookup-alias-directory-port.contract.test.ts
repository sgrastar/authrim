/**
 * The tenant alias directory port's contract, run against both implementations over the same
 * Lookup schema: the binding-routed one (the default: a signed shard registry names the Lookup
 * binding of each virtual bucket) and the adapter-backed SQL one (createSqlLookupAliasDirectory,
 * one DatabaseAdapter for every bucket, supplied through `LOOKUP_ALIAS_DIRECTORY`). Every case goes
 * through ar-management's alias functions, so it checks what the handlers see.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import { DatabaseSync, type StatementSync } from './test-sqlite';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import {
  D1Adapter,
  buildLookupShardRegistryGenerationKey,
  buildLookupShardRegistrySnapshotKey,
  createLookupAliasIndex,
  createSqlLookupAliasDirectory,
  signLookupShardRegistry,
  type Env,
  type TenantAliasRouteProjection,
} from '@authrim/ar-lib-core';
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  activateLiveTenantDiscoveryAliasDirectory,
  activateTenantAliasDirectory,
  activateTenantDiscoveryAliasDirectory,
  assertTenantDiscoveryAliasDirectoryWritable,
  disableTenantDiscoveryAliasDirectoryIfPublished,
  ensureActiveTenantDiscoveryAliasDirectory,
  prepareTenantAliasDirectory,
  prepareTenantDiscoveryAliasDirectory,
  resolveTenantDiscoveryAliasDirectoryInput,
} from '../tenant-alias-directory';

type SqlValue = string | number | null | Uint8Array;

const bind = (input: unknown[]): SqlValue[] =>
  input.map((value) => {
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      value === null ||
      value instanceof Uint8Array
    )
      return value;
    throw new Error('unsupported_test_sqlite_value');
  });

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly input: SqlValue[],
    readonly sql: string
  ) {}
  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.input) as T | undefined) ?? null;
  }
  async all<T>() {
    return { success: true, results: this.statement.all(...this.input) as T[], meta: {} };
  }
  async run<T>() {
    const result = this.statement.run(...this.input);
    return { success: true, results: [] as T[], meta: { changes: Number(result.changes) } };
  }
}

/**
 * Each connection's batches, one after another: a batch awaits between its statements, so without
 * this a second caller's batch on the same connection could BEGIN inside the first's transaction.
 */
const batchChains = new WeakMap<DatabaseSync, Promise<unknown>>();
/** A test's hook, run as each batch starts (after the caller's reads), before its transaction. */
let beforeBatch: ((sql: string[]) => void) | undefined;

/** A D1 binding over node:sqlite (each batch one transaction), as the existing suite uses. */
function d1(database: DatabaseSync): D1Database {
  const session = {
    prepare: (sql: string) => ({
      bind: (...input: unknown[]) => new BoundStatement(database.prepare(sql), bind(input), sql),
    }),
    batch<T>(statements: BoundStatement[]) {
      const run = async () => {
        const results = [];
        beforeBatch?.(statements.map((statement) => statement.sql));
        database.exec('BEGIN IMMEDIATE');
        try {
          for (const statement of statements) results.push(await statement.run<T>());
          database.exec('COMMIT');
          return results;
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      };
      const next = (batchChains.get(database) ?? Promise.resolve()).then(run, run);
      batchChains.set(
        database,
        next.catch(() => undefined)
      );
      return next;
    },
    getBookmark: () => null,
  };
  return {
    ...session,
    withSession: (constraint: string) => {
      if (constraint !== 'first-primary') throw new Error('primary_session_required');
      return session as unknown as D1DatabaseSession;
    },
  } as unknown as D1Database;
}

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

function lookupDatabase(): DatabaseSync {
  const result = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1'))) {
    result.exec(sql);
  }
  return result;
}

const projection = (generation = 3): TenantAliasRouteProjection => ({
  schemaVersion: 1,
  tenantRouteGeneration: generation,
  residencyPolicyId: 'builtin:residency:default',
  target: {
    dataRole: 'tenant_core/default',
    residencyPartition: 'default',
    shardId: 'tenant-default-a',
    bindingRef: 'TEST_TDB_DEFAULT_A',
    requiredBindingRouteGeneration: generation,
  },
});

let privateJwk: JWK;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  privateJwk = { ...(await exportJWK(pair.privateKey)), kid: 'alias-port', alg: 'EdDSA' };
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'alias-port', alg: 'EdDSA' };
});

/** Each implementation's Env over the same SQLite Lookup database. */
const IMPLEMENTATIONS: Record<string, (lookup: DatabaseSync) => Promise<Env>> = {
  'binding-routed (default)': async (lookup) => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signLookupShardRegistry({
      registry: {
        environmentId: 'test',
        generation: 3,
        issuedAt: now - 1,
        expiresAt: now + 3600,
        ranges: [
          {
            startBucket: 0,
            endBucket: 4095,
            assignmentGeneration: 3,
            lookupShardId: 'lookup-a',
            bindingRef: 'LOOKUP_A',
          },
        ],
      },
      privateJwk,
    });
    const store = new Map([
      [buildLookupShardRegistrySnapshotKey('test'), token],
      [buildLookupShardRegistryGenerationKey('test'), '3'],
    ]);
    return {
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
      TENANT_RUNTIME_REGISTRY: { get: async (key: string) => store.get(key) ?? null },
      LOOKUP_A: d1(lookup),
    } as unknown as Env;
  },
  'adapter-backed SQL (LOOKUP_ALIAS_DIRECTORY)': async (lookup) =>
    ({
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      LOOKUP_ALIAS_DIRECTORY: createSqlLookupAliasDirectory({
        database: new D1Adapter({ db: d1(lookup) }),
        routeProjection: () => projection(),
      }),
    }) as unknown as Env,
};

describe.each(Object.entries(IMPLEMENTATIONS))('tenant alias directory port: %s', (_name, make) => {
  let lookup: DatabaseSync;
  let env: Env;

  beforeEach(async () => {
    lookup = lookupDatabase();
    env = await make(lookup);
  });
  afterEach(() => {
    beforeBatch = undefined;
    lookup.close();
  });

  const client = (aliasValue: string, tenantId = 'tenant-a') => ({
    tenantId,
    aliasKind: 'client_id' as const,
    aliasValue,
    routeProjection: projection(),
    now: 100,
  });
  const states = (kind = 'client_id') =>
    lookup
      .prepare(
        `SELECT tenant_id, lifecycle_state, tenant_lifecycle_state, runtime_route_status
           FROM lookup_tenant_aliases WHERE alias_kind = ? ORDER BY tenant_id`
      )
      .all(kind);
  const activeCount = async (aliasValue: string) => {
    const index = await createLookupAliasIndex('client_id', aliasValue);
    return lookup
      .prepare(
        'SELECT estimated_active_alias_count AS count FROM lookup_bucket_counters WHERE virtual_bucket = ?'
      )
      .get(index.virtualBucket) as { count: number };
  };

  it('is writable', async () => {
    await expect(assertTenantDiscoveryAliasDirectoryWritable(env)).resolves.toBeUndefined();
  });

  it('prepares an alias pending, activates it once, and counts it once however often it is ensured', async () => {
    const before = (await activeCount('client-1')).count;
    await prepareTenantDiscoveryAliasDirectory(env, client('client-1'));
    expect(states()).toEqual([
      {
        tenant_id: 'tenant-a',
        lifecycle_state: 'pending',
        tenant_lifecycle_state: 'creating',
        runtime_route_status: 'pending',
      },
    ]);
    // Preparing again (a retried request) changes nothing.
    await prepareTenantDiscoveryAliasDirectory(env, client('client-1'));
    await ensureActiveTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 101 });
    await ensureActiveTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 102 });
    expect(states()).toEqual([
      {
        tenant_id: 'tenant-a',
        lifecycle_state: 'active',
        tenant_lifecycle_state: 'active',
        runtime_route_status: 'active',
      },
    ]);
    expect((await activeCount('client-1')).count).toBe(before + 1);
  });

  it('refuses to activate an alias that was never prepared', async () => {
    await expect(activateTenantDiscoveryAliasDirectory(env, client('client-1'))).rejects.toThrow(
      'tenant_alias_not_prepared'
    );
    expect(states()).toEqual([]);
  });

  it('refuses to activate where the bucket has no publication counter, writing nothing', async () => {
    await prepareTenantDiscoveryAliasDirectory(env, client('client-1'));
    const index = await createLookupAliasIndex('client_id', 'client-1');
    lookup
      .prepare('DELETE FROM lookup_bucket_counters WHERE virtual_bucket = ?')
      .run(index.virtualBucket);
    await expect(
      activateTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 101 })
    ).rejects.toThrow();
    expect(states()).toEqual([expect.objectContaining({ lifecycle_state: 'pending' })]);
  });

  it('disables a published alias once (uncounting it), and treats a missing one as nothing to do', async () => {
    const before = (await activeCount('client-1')).count;
    await ensureActiveTenantDiscoveryAliasDirectory(env, client('client-1'));
    await disableTenantDiscoveryAliasDirectoryIfPublished(env, { ...client('client-1'), now: 101 });
    await disableTenantDiscoveryAliasDirectoryIfPublished(env, { ...client('client-1'), now: 102 });
    await disableTenantDiscoveryAliasDirectoryIfPublished(env, client('never-published'));
    expect(states()).toEqual([
      {
        tenant_id: 'tenant-a',
        lifecycle_state: 'disabled',
        tenant_lifecycle_state: 'disabled',
        runtime_route_status: 'disabled',
      },
    ]);
    expect((await activeCount('client-1')).count).toBe(before);
  });

  it('counts an alias once when two callers activate it, and uncounts it once when two disable it', async () => {
    // A second, independent instance of the implementation over the same Lookup database.
    const other = await make(lookup);
    const before = (await activeCount('client-1')).count;
    await prepareTenantDiscoveryAliasDirectory(env, client('client-1'));
    // Interleaved: both read the alias as pending before either batch runs.
    await Promise.all([
      ensureActiveTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 101 }),
      ensureActiveTenantDiscoveryAliasDirectory(other, { ...client('client-1'), now: 101 }),
    ]);
    expect(states()).toEqual([expect.objectContaining({ lifecycle_state: 'active' })]);
    expect((await activeCount('client-1')).count).toBe(before + 1);
    await Promise.all([
      disableTenantDiscoveryAliasDirectoryIfPublished(env, { ...client('client-1'), now: 102 }),
      disableTenantDiscoveryAliasDirectoryIfPublished(other, { ...client('client-1'), now: 102 }),
    ]);
    expect(states()).toEqual([expect.objectContaining({ lifecycle_state: 'disabled' })]);
    expect((await activeCount('client-1')).count).toBe(before);
  });

  it('activates live only a pending or active alias, counted once, and never a disabled or missing one', async () => {
    const before = (await activeCount('client-1')).count;
    await prepareTenantDiscoveryAliasDirectory(env, client('client-1'));
    await activateLiveTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 101 });
    await activateLiveTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 102 });
    expect(states()).toEqual([
      {
        tenant_id: 'tenant-a',
        lifecycle_state: 'active',
        tenant_lifecycle_state: 'active',
        runtime_route_status: 'active',
      },
    ]);
    expect((await activeCount('client-1')).count).toBe(before + 1);
    // Disabled: left disabled, not prepared again, not counted.
    await disableTenantDiscoveryAliasDirectoryIfPublished(env, { ...client('client-1'), now: 103 });
    await activateLiveTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 104 });
    expect(states()).toEqual([expect.objectContaining({ lifecycle_state: 'disabled' })]);
    expect((await activeCount('client-1')).count).toBe(before);
    // Never prepared: nothing written.
    await activateLiveTenantDiscoveryAliasDirectory(env, client('never-prepared'));
    expect(states()).toHaveLength(1);
  });

  it('leaves an alias disabled between the live activation read and its write as it is', async () => {
    const before = (await activeCount('client-1')).count;
    await ensureActiveTenantDiscoveryAliasDirectory(env, client('client-1'));
    const other = await make(lookup);
    const bucketOf = (await createLookupAliasIndex('client_id', 'client-1')).virtualBucket;
    // The activation reads the alias as active; its delete's disable lands before its batch.
    let raced = false;
    beforeBatch = (sql) => {
      if (raced || !sql.some((text) => text.includes("lifecycle_state IN ('pending', 'active')")))
        return;
      raced = true;
      lookup
        .prepare(
          `UPDATE lookup_tenant_aliases SET lifecycle_state = 'disabled', runtime_route_status = 'disabled',
             tenant_lifecycle_state = 'disabled', disabled_at = 102 WHERE alias_kind = 'client_id'`
        )
        .run();
      lookup
        .prepare(
          'UPDATE lookup_bucket_counters SET estimated_active_alias_count = estimated_active_alias_count - 1 WHERE virtual_bucket = ?'
        )
        .run(bucketOf);
    };
    await activateLiveTenantDiscoveryAliasDirectory(other, { ...client('client-1'), now: 103 });
    expect(raced).toBe(true);
    expect(states()).toEqual([expect.objectContaining({ lifecycle_state: 'disabled' })]);
    expect((await activeCount('client-1')).count).toBe(before);
  });

  it('counts a pending alias once when two callers activate it live', async () => {
    const other = await make(lookup);
    const before = (await activeCount('client-1')).count;
    await prepareTenantDiscoveryAliasDirectory(env, client('client-1'));
    await Promise.all([
      activateLiveTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 101 }),
      activateLiveTenantDiscoveryAliasDirectory(other, { ...client('client-1'), now: 101 }),
    ]);
    expect(states()).toEqual([expect.objectContaining({ lifecycle_state: 'active' })]);
    expect((await activeCount('client-1')).count).toBe(before + 1);
  });

  it('disables a pending alias left by a create that never committed', async () => {
    await prepareTenantDiscoveryAliasDirectory(env, client('client-1'));
    await disableTenantDiscoveryAliasDirectoryIfPublished(env, { ...client('client-1'), now: 101 });
    expect(states()).toEqual([expect.objectContaining({ lifecycle_state: 'disabled' })]);
  });

  it('prepares and activates a disabled discovery alias again (a client id reused)', async () => {
    await ensureActiveTenantDiscoveryAliasDirectory(env, client('client-1'));
    await disableTenantDiscoveryAliasDirectoryIfPublished(env, { ...client('client-1'), now: 101 });
    await prepareTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 102 });
    await ensureActiveTenantDiscoveryAliasDirectory(env, { ...client('client-1'), now: 103 });
    expect(states()).toEqual([expect.objectContaining({ lifecycle_state: 'active' })]);
  });

  it('lets two tenants own the same client id alias', async () => {
    for (const tenantId of ['tenant-a', 'tenant-b'])
      await ensureActiveTenantDiscoveryAliasDirectory(env, client('shared', tenantId));
    expect(states().map((row) => (row as { tenant_id: string }).tenant_id)).toEqual([
      'tenant-a',
      'tenant-b',
    ]);
  });

  it('refuses a projection change during activation and leaves the alias pending', async () => {
    await prepareTenantDiscoveryAliasDirectory(env, client('client-1'));
    await expect(
      activateTenantDiscoveryAliasDirectory(env, {
        ...client('client-1'),
        routeProjection: projection(4),
      })
    ).rejects.toThrow('tenant_alias_projection_changed_during_activation');
    expect(states()).toEqual([expect.objectContaining({ lifecycle_state: 'pending' })]);
  });

  it('keeps a unique tenant code to one live owner', async () => {
    const tenant = {
      tenantId: 'tenant-a',
      tenantCode: 'acme',
      tenantSlug: 'tenant-a',
      routeProjection: projection(),
      now: 100,
    };
    await prepareTenantAliasDirectory(env, tenant);
    await activateTenantAliasDirectory(env, { ...tenant, now: 101 });
    await expect(
      prepareTenantAliasDirectory(env, { ...tenant, tenantId: 'tenant-b', tenantSlug: 'tenant-b' })
    ).rejects.toThrow('tenant_alias_already_owned');
    expect(states('tenant_code')).toEqual([
      expect.objectContaining({ tenant_id: 'tenant-a', lifecycle_state: 'active' }),
    ]);
  });
});

describe('adapter-backed SQL tenant alias directory', () => {
  it('resolves a discovery alias with the deployment route projection, canonicalised', async () => {
    const lookup = lookupDatabase();
    try {
      const env = await IMPLEMENTATIONS['adapter-backed SQL (LOOKUP_ALIAS_DIRECTORY)'](lookup);
      const resolved = await resolveTenantDiscoveryAliasDirectoryInput(env, {
        tenantId: 'default',
        aliasKind: 'client_id',
        aliasValue: 'client-1',
      });
      expect(resolved.routeProjection).toEqual(projection());
    } finally {
      lookup.close();
    }
  });

  it('claims the bucket counter row first in every alias batch, before anything reads the alias', async () => {
    const lookup = lookupDatabase();
    try {
      const adapter = new D1Adapter({ db: d1(lookup) });
      const batches: Array<Array<{ sql: string; params?: readonly unknown[] }>> = [];
      const recording = new Proxy(adapter, {
        get(target, key, receiver) {
          if (key === 'batch')
            return (statements: Array<{ sql: string; params?: readonly unknown[] }>) => {
              batches.push(statements);
              return target.batch(statements as never);
            };
          const value: unknown = Reflect.get(target, key, receiver);
          return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
        },
      });
      const env = {
        AUTHRIM_ENVIRONMENT_NAME: 'test',
        LOOKUP_ALIAS_DIRECTORY: createSqlLookupAliasDirectory({
          database: recording,
          routeProjection: () => projection(),
        }),
      } as unknown as Env;
      const alias = {
        tenantId: 'tenant-a',
        aliasKind: 'client_id' as const,
        aliasValue: 'client-1',
        routeProjection: projection(),
        now: 100,
      };
      await ensureActiveTenantDiscoveryAliasDirectory(env, alias);
      await disableTenantDiscoveryAliasDirectoryIfPublished(env, { ...alias, now: 101 });
      const index = await createLookupAliasIndex('client_id', 'client-1');
      expect(batches).toHaveLength(3);
      for (const statements of batches) {
        expect(statements).toHaveLength(3);
        expect(statements[0].sql).toMatch(
          /^UPDATE lookup_bucket_counters SET updated_at = updated_at\s+WHERE virtual_bucket = \?$/u
        );
        expect(statements[0].params).toEqual([index.virtualBucket]);
        expect(statements[1].sql).toMatch(/^UPDATE lookup_bucket_counters/u);
        expect(statements[2].sql).toMatch(/^INSERT INTO lookup_tenant_aliases/u);
      }
    } finally {
      lookup.close();
    }
  });

  it('refuses a route projection that is not valid', async () => {
    const lookup = lookupDatabase();
    try {
      const port = createSqlLookupAliasDirectory({
        database: new D1Adapter({ db: d1(lookup) }),
        routeProjection: () => ({ ...projection(), schemaVersion: 0 }),
      });
      await expect(port.discoveryRouteProjection('default')).rejects.toThrow();
    } finally {
      lookup.close();
    }
  });
});
