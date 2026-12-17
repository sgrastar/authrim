// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../migrations/sql-portability';
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { D1Adapter } from '../../db/adapters/d1-adapter';
import {
  TENANT_RUNTIME_BOOTSTRAP_CONFLICT,
  TENANT_RUNTIME_BOOTSTRAP_INVALID,
  TENANT_RUNTIME_BOOTSTRAP_NAMESPACE,
  commitTenantRuntimeBootstrapWrites,
  isTenantRuntimeBootstrapConflict,
  readTenantRuntimeBootstrapPhase,
  readTenantRuntimeConfigKv,
  tenantRuntimeBootstrapPhaseWriteStatement,
  tenantRuntimeConfigKvWriteStatement,
} from '../tenant-runtime-bootstrap';

interface Sqlite {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint };
  };
  close(): void;
}

const ADMIN_MIGRATIONS = new URL('../../../../../migrations/admin/d1/', import.meta.url);
const open: Sqlite[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

/** The Admin database after every D1 migration, behind an adapter that checks CAS like D1's. */
function adminDatabase(): { db: Sqlite; adapter: DatabaseAdapter } {
  const db = new DatabaseSync(':memory:') as Sqlite;
  open.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of readCurrentStreamSql(ADMIN_MIGRATIONS))
    db.exec(renderPortableMigrationSql(sql, 'sqlite'));
  const values = (params: unknown[] = []) => params.map((v) => (v === undefined ? null : v));
  const adapter = {
    query: async (sql: string, params?: unknown[]) => db.prepare(sql).all(...values(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      db.prepare(sql).get(...values(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => ({
      success: true,
      rowsAffected: Number(db.prepare(sql).run(...values(params)).changes),
    }),
    batch: async (statements: PreparedStatement[]) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((statement) => {
          const rowsAffected = Number(
            db.prepare(statement.sql).run(...values(statement.params)).changes
          );
          if (
            statement.expectedRowsAffected !== undefined &&
            rowsAffected !== statement.expectedRowsAffected
          )
            throw new Error('database_batch_rows_affected_mismatch');
          return { success: true, rowsAffected };
        });
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    transaction: async () => {
      throw new Error('unused');
    },
    isHealthy: async () => ({ healthy: true, latencyMs: 0 }),
    close: async () => undefined,
    getType: () => 'sqlite',
  };
  return { db, adapter: adapter as unknown as DatabaseAdapter };
}

/**
 * A D1 binding over SQLite that behaves as D1 does: a batch runs all its statements in one
 * transaction and reports each statement's row count only after it has committed. Row counts
 * are then compared by the real D1Adapter, after the commit.
 */
function d1Binding(db: Sqlite): D1Database {
  const values = (params: unknown[]) => params.map((v) => (v === undefined ? null : v));
  const bound = (sql: string, params: unknown[]) => ({
    run: async () => ({
      success: true,
      results: [],
      meta: { changes: Number(db.prepare(sql).run(...values(params)).changes) },
    }),
  });
  return {
    prepare: (sql: string) => ({
      ...bound(sql, []),
      bind: (...params: unknown[]) => bound(sql, params),
    }),
    batch: async (statements: { run(): Promise<unknown> }[]) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

function d1AdminDatabase(): { db: Sqlite; d1: DatabaseAdapter } {
  const { db } = adminDatabase();
  return { db, d1: new D1Adapter({ db: d1Binding(db), retryConfig: { maxRetries: 0 } }) };
}

function storedKeys(db: Sqlite): unknown[] {
  return db
    .prepare(
      'SELECT state_key, epoch_or_version FROM admin_coordination_state WHERE namespace = ? ORDER BY state_key'
    )
    .all(TENANT_RUNTIME_BOOTSTRAP_NAMESPACE);
}

const TENANT = 'default';
const prepared = { formatVersion: 1 as const, preparedAt: 1_000, surfaceStage: 'A' };

describe('tenant runtime bootstrap rows', () => {
  it('builds portable SQL only', () => {
    const statements = [
      tenantRuntimeBootstrapPhaseWriteStatement({
        tenantId: TENANT,
        phase: 'prepared',
        value: prepared,
        now: 1,
        expectedVersion: null,
      }),
      tenantRuntimeBootstrapPhaseWriteStatement({
        tenantId: TENANT,
        phase: 'prepared',
        value: prepared,
        now: 1,
        expectedVersion: 3,
      }),
      tenantRuntimeConfigKvWriteStatement({
        tenantId: TENANT,
        key: 'region_shard_config:default',
        value: { version: 2 },
        now: 1,
        expectedVersion: null,
      }),
    ];
    for (const { sql, expectedRowsAffected } of statements) {
      expect(expectedRowsAffected).toBe(1);
      expect(sql).not.toMatch(
        /INSERT\s+OR|REPLACE\s+INTO|json_extract|json_each|=\s*(TRUE|FALSE)|\bIS\s+\?|rowid|changes\(\)|FOR\s+UPDATE|FOR\s+SHARE|SERIALIZABLE|GLOB/iu
      );
    }
  });

  it('accepts the namespace in the migrated CHECK and refuses an unknown one', async () => {
    const { db } = adminDatabase();
    const insert = (namespace: string, status = 'active') =>
      db
        .prepare(
          `INSERT INTO admin_coordination_state (scope_id, namespace, state_key, status, updated_at)
           VALUES ('t', ?, 'k', ?, 1)`
        )
        .run(namespace, status);
    expect(() => insert(TENANT_RUNTIME_BOOTSTRAP_NAMESPACE)).not.toThrow();
    expect(() => insert('tenant_runtime_unknown')).toThrow(/CHECK/u);
    // The rebuilt table keeps the identifier write ban's status rule and its value_json rule.
    expect(() => insert('account_identifier_write', 'refused')).toThrow(/CHECK/u);
    expect(() =>
      db
        .prepare(
          `INSERT INTO admin_coordination_state (scope_id, namespace, state_key, value_json, updated_at)
           VALUES ('t', ?, 'array', '[]', 1)`
        )
        .run(TENANT_RUNTIME_BOOTSTRAP_NAMESPACE)
    ).toThrow(/CHECK/u);
  });

  it('writes the first phase once, then only over the version it read', async () => {
    const { adapter } = adminDatabase();
    expect(await readTenantRuntimeBootstrapPhase(adapter, TENANT)).toBeNull();
    const first = () =>
      tenantRuntimeBootstrapPhaseWriteStatement({
        tenantId: TENANT,
        phase: 'bootstrapping',
        value: { formatVersion: 1, surfaceStage: 'A' },
        now: 500,
        expectedVersion: null,
      });
    await commitTenantRuntimeBootstrapWrites(adapter, { writes: [first()] });
    const read = await readTenantRuntimeBootstrapPhase(adapter, TENANT);
    expect(read).toEqual({
      tenantId: TENANT,
      phase: 'bootstrapping',
      value: { formatVersion: 1, surfaceStage: 'A' },
      version: 1,
      updatedAt: 500,
    });
    // A second first write finds the row: a named conflict, nothing changed.
    await expect(
      commitTenantRuntimeBootstrapWrites(adapter, { writes: [first()] })
    ).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_CONFLICT);
    await commitTenantRuntimeBootstrapWrites(adapter, {
      writes: [
        tenantRuntimeBootstrapPhaseWriteStatement({
          tenantId: TENANT,
          phase: 'prepared',
          value: prepared,
          now: 1_000,
          expectedVersion: 1,
        }),
      ],
    });
    expect(await readTenantRuntimeBootstrapPhase(adapter, TENANT)).toMatchObject({
      phase: 'prepared',
      value: prepared,
      version: 2,
    });
  });

  it('keeps the deployment a phase was prepared for, and refuses a malformed one', async () => {
    const { adapter } = adminDatabase();
    const deployment = {
      issuerOrigin: 'https://id.example.test',
      loginUiOrigin: 'https://login.example.test',
      tokenFamilyId: 'AbCdEfGhIjKlMnOpQrStUv',
    };
    await commitTenantRuntimeBootstrapWrites(adapter, {
      writes: [
        tenantRuntimeBootstrapPhaseWriteStatement({
          tenantId: TENANT,
          phase: 'bootstrapping',
          value: { formatVersion: 1, surfaceStage: 'A', deployment },
          now: 500,
          expectedVersion: null,
        }),
      ],
    });
    expect((await readTenantRuntimeBootstrapPhase(adapter, TENANT))?.value).toEqual({
      formatVersion: 1,
      surfaceStage: 'A',
      deployment,
    });
    for (const bad of [
      { ...deployment, issuerOrigin: 'http://id.example.test' },
      { ...deployment, issuerOrigin: 'https://id.example.test/' },
      { ...deployment, loginUiOrigin: 'https://login.example.test/path' },
      { ...deployment, tokenFamilyId: 'short' },
      { ...deployment, tokenFamilyId: `${deployment.tokenFamilyId},${deployment.tokenFamilyId}` },
      { ...deployment, extra: 1 },
      { issuerOrigin: deployment.issuerOrigin, loginUiOrigin: deployment.loginUiOrigin },
      'https://id.example.test',
    ])
      expect(() =>
        tenantRuntimeBootstrapPhaseWriteStatement({
          tenantId: TENANT,
          phase: 'bootstrapping',
          value: { formatVersion: 1, surfaceStage: 'A', deployment: bad } as never,
          now: 500,
          expectedVersion: 1,
        })
      ).toThrow(TENANT_RUNTIME_BOOTSTRAP_INVALID);
  });

  it('rolls the whole batch back on a stale version and names the conflict', async () => {
    const { db, adapter } = adminDatabase();
    await commitTenantRuntimeBootstrapWrites(adapter, {
      writes: [
        tenantRuntimeBootstrapPhaseWriteStatement({
          tenantId: TENANT,
          phase: 'prepared',
          value: prepared,
          now: 1_000,
          expectedVersion: null,
        }),
      ],
    });
    const error = await commitTenantRuntimeBootstrapWrites(adapter, {
      writes: [
        // A statement co-committed with the write (an audit record in production).
        tenantRuntimeConfigKvWriteStatement({
          tenantId: TENANT,
          key: 'region_shard_config:default',
          value: { version: 2 },
          now: 2_000,
          expectedVersion: null,
        }),
        tenantRuntimeBootstrapPhaseWriteStatement({
          tenantId: TENANT,
          phase: 'enabled',
          value: { ...prepared, enabledAt: 2_000 },
          now: 2_000,
          expectedVersion: 7,
        }),
      ],
    }).catch((caught: unknown) => caught);
    expect(isTenantRuntimeBootstrapConflict(error)).toBe(true);
    expect(await readTenantRuntimeConfigKv(adapter, TENANT, 'region_shard_config:default')).toBe(
      null
    );
    expect((await readTenantRuntimeBootstrapPhase(adapter, TENANT))?.phase).toBe('prepared');
    expect(
      db
        .prepare('SELECT COUNT(*) AS n FROM admin_coordination_state WHERE namespace = ?')
        .get(TENANT_RUNTIME_BOOTSTRAP_NAMESPACE)
    ).toEqual({ n: 1 });
  });

  describe('on the D1 adapter, which compares row counts after the batch has committed', () => {
    const configFirst = () =>
      tenantRuntimeConfigKvWriteStatement({
        tenantId: TENANT,
        key: 'region_shard_config:default',
        value: { version: 2 },
        now: 2_000,
        expectedVersion: null,
      });
    const phase = (expectedVersion: number | null) =>
      tenantRuntimeBootstrapPhaseWriteStatement({
        tenantId: TENANT,
        phase: 'prepared',
        value: prepared,
        now: 2_000,
        expectedVersion,
      });

    it('commits the valid write of a batch with a stale one when only row counts guard it', async () => {
      // The batch as the statements alone would send it: D1 commits, then the count mismatches.
      const { db, d1 } = d1AdminDatabase();
      await commitTenantRuntimeBootstrapWrites(d1, { writes: [phase(null)] });
      await expect(d1.batch([configFirst(), phase(7)], { retry: false })).rejects.toThrow(
        'database_batch_rows_affected_mismatch'
      );
      expect(storedKeys(db)).toEqual([
        { state_key: 'config_kv:region_shard_config:default', epoch_or_version: 1 },
        { state_key: 'phase', epoch_or_version: 1 },
      ]);
    });

    it('commits nothing of a batch holding a stale version', async () => {
      const { db, d1 } = d1AdminDatabase();
      await commitTenantRuntimeBootstrapWrites(d1, { writes: [phase(null)] });
      const error = await commitTenantRuntimeBootstrapWrites(d1, {
        writes: [configFirst(), phase(7)],
      }).catch((caught: unknown) => caught);
      expect(isTenantRuntimeBootstrapConflict(error)).toBe(true);
      expect(storedKeys(db)).toEqual([{ state_key: 'phase', epoch_or_version: 1 }]);
      // The same batch over the version read commits whole.
      await commitTenantRuntimeBootstrapWrites(d1, { writes: [configFirst(), phase(1)] });
      expect(storedKeys(db)).toEqual([
        { state_key: 'config_kv:region_shard_config:default', epoch_or_version: 1 },
        { state_key: 'phase', epoch_or_version: 2 },
      ]);
    });

    it('commits nothing of a first write that another first write has beaten', async () => {
      const { db, d1 } = d1AdminDatabase();
      await commitTenantRuntimeBootstrapWrites(d1, { writes: [phase(null)] });
      await expect(
        commitTenantRuntimeBootstrapWrites(d1, { writes: [phase(null)] })
      ).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_CONFLICT);
      // A first write of another row in the same batch is not left behind either.
      await expect(
        commitTenantRuntimeBootstrapWrites(d1, { writes: [configFirst(), phase(null)] })
      ).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_CONFLICT);
      expect(storedKeys(db)).toEqual([{ state_key: 'phase', epoch_or_version: 1 }]);
    });

    it('refuses a batch without a write of this module or with two writes of one row', async () => {
      const { d1 } = d1AdminDatabase();
      await expect(
        commitTenantRuntimeBootstrapWrites(d1, { writes: [{ ...phase(null) }] })
      ).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_INVALID);
      await expect(
        commitTenantRuntimeBootstrapWrites(d1, { writes: [phase(null), phase(1)] })
      ).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_INVALID);
    });

    it('commits nothing of a batch mixing a write with a copied stale write', async () => {
      const { db, d1 } = d1AdminDatabase();
      await commitTenantRuntimeBootstrapWrites(d1, { writes: [phase(null)] });
      // Sent as statements alone, the copy would let the config write commit (see above).
      const copied = { ...phase(7) };
      for (const commit of [
        { writes: [configFirst(), copied] },
        { writes: [configFirst()], companions: [copied] },
      ])
        await expect(commitTenantRuntimeBootstrapWrites(d1, commit)).rejects.toThrow(
          TENANT_RUNTIME_BOOTSTRAP_INVALID
        );
      expect(storedKeys(db)).toEqual([{ state_key: 'phase', epoch_or_version: 1 }]);
    });

    it('refuses a companion that is a write of this module or names its namespace', async () => {
      const { db, d1 } = d1AdminDatabase();
      const own: PreparedStatement = {
        sql: `UPDATE admin_coordination_state SET updated_at = 9 WHERE namespace = ?`,
        params: [TENANT_RUNTIME_BOOTSTRAP_NAMESPACE],
      };
      for (const companions of [[phase(null)], [own]])
        await expect(
          commitTenantRuntimeBootstrapWrites(d1, { writes: [configFirst()], companions })
        ).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_INVALID);
      expect(storedKeys(db)).toEqual([]);
    });
  });

  describe('a failed batch', () => {
    const write = () =>
      tenantRuntimeConfigKvWriteStatement({
        tenantId: TENANT,
        key: 'k',
        value: {},
        now: 1,
        expectedVersion: null,
      });
    /** Raised the way node-pg raises a server error (fields of the ErrorResponse message). */
    function pgNotNull(table: string): Error {
      return Object.assign(new Error(`null value in column "scope_id" violates not-null`), {
        code: '23502',
        column: 'scope_id',
        table,
      });
    }
    function failingWith(error: unknown): DatabaseAdapter {
      return {
        batch: async () => {
          throw error;
        },
      } as unknown as DatabaseAdapter;
    }

    it("names the conflict when PostgreSQL refuses the guard's own row", async () => {
      await expect(
        commitTenantRuntimeBootstrapWrites(failingWith(pgNotNull('admin_coordination_state')), {
          writes: [write()],
        })
      ).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_CONFLICT);
    });

    it('keeps the error of a NOT NULL failure on scope_id of another table', async () => {
      const original = pgNotNull('admin_audit_receipts');
      const error = await commitTenantRuntimeBootstrapWrites(failingWith(original), {
        writes: [write()],
      }).catch((caught: unknown) => caught);
      expect(error).toBe(original);
      const untabled = Object.assign(new Error('not null'), { code: '23502', column: 'scope_id' });
      const second = await commitTenantRuntimeBootstrapWrites(failingWith(untabled), {
        writes: [write()],
      }).catch((caught: unknown) => caught);
      expect(second).toBe(untabled);
    });
  });

  it('stores and replaces a configuration document under its key', async () => {
    const { adapter } = adminDatabase();
    const key = 'region_shard_config:default';
    await commitTenantRuntimeBootstrapWrites(adapter, {
      writes: [
        tenantRuntimeConfigKvWriteStatement({
          tenantId: TENANT,
          key,
          value: { version: 2, residency: { mode: 'single' } },
          now: 10,
          expectedVersion: null,
        }),
      ],
    });
    expect(await readTenantRuntimeConfigKv(adapter, TENANT, key)).toEqual({
      tenantId: TENANT,
      key,
      value: { version: 2, residency: { mode: 'single' } },
      version: 1,
      updatedAt: 10,
    });
    await commitTenantRuntimeBootstrapWrites(adapter, {
      writes: [
        tenantRuntimeConfigKvWriteStatement({
          tenantId: TENANT,
          key,
          value: { version: 2 },
          now: 20,
          expectedVersion: 1,
        }),
      ],
    });
    expect(await readTenantRuntimeConfigKv(adapter, TENANT, key)).toMatchObject({
      value: { version: 2 },
      version: 2,
    });
    // Another tenant's key is another row.
    expect(await readTenantRuntimeConfigKv(adapter, 'other', key)).toBeNull();
  });

  it.each([
    ['a prepared phase without its time', 'prepared', { formatVersion: 1, surfaceStage: 'A' }],
    ['an enabled phase without its time', 'enabled', prepared],
    ['a bootstrapping phase with an enabled time', 'bootstrapping', { ...prepared, enabledAt: 2 }],
    ['an unknown field', 'prepared', { ...prepared, extra: true }],
    ['another format version', 'prepared', { ...prepared, formatVersion: 2 }],
    ['an empty stage', 'prepared', { ...prepared, surfaceStage: '' }],
    ['enabled before prepared', 'enabled', { ...prepared, enabledAt: 999 }],
  ])('refuses %s', (_label, phase, value) => {
    expect(() =>
      tenantRuntimeBootstrapPhaseWriteStatement({
        tenantId: TENANT,
        phase: phase as 'prepared',
        value: value as typeof prepared,
        now: 1,
        expectedVersion: null,
      })
    ).toThrow(TENANT_RUNTIME_BOOTSTRAP_INVALID);
  });

  it('refuses bad arguments and a malformed stored row', async () => {
    const write = (overrides: Record<string, unknown>) => () =>
      tenantRuntimeConfigKvWriteStatement({
        tenantId: TENANT,
        key: 'k',
        value: {},
        now: 1,
        expectedVersion: null,
        ...overrides,
      });
    for (const overrides of [
      { tenantId: '' },
      { key: '' },
      { key: 'a\nb' },
      { value: [] },
      { now: -1 },
      { expectedVersion: 0 },
    ])
      expect(write(overrides)).toThrow(TENANT_RUNTIME_BOOTSTRAP_INVALID);
    await expect(
      commitTenantRuntimeBootstrapWrites({} as DatabaseAdapter, { writes: [] })
    ).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_INVALID);
    const { db, adapter } = adminDatabase();
    db.prepare(
      `INSERT INTO admin_coordination_state (scope_id, namespace, state_key, status, epoch_or_version, value_json, updated_at)
       VALUES (?, ?, 'phase', 'unknown', 1, '{}', 1)`
    ).run(TENANT, TENANT_RUNTIME_BOOTSTRAP_NAMESPACE);
    await expect(readTenantRuntimeBootstrapPhase(adapter, TENANT)).rejects.toThrow(
      TENANT_RUNTIME_BOOTSTRAP_INVALID
    );
  });
});
