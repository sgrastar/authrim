// The fence a settings write is decided under: its row, and the saves that commit with it, over the
// Admin stream on SQLite. The adapter rolls a batch back when a statement's expectedRowsAffected
// does not hold, as the PostgreSQL adapter does.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { ConflictError, SettingsManager, generateVersion } from '../../utils/settings-manager';
import { DatabaseSettingsCanonicalStore } from '../settings-canonical-store';
import {
  DEPLOYMENT_FENCE_SCOPE,
  batchWasRolledBack,
  moveSettingsWriteFence,
  readSettingsWriteFence,
} from '../settings-write-fence';
import { DatabaseSync, type SQLInputValue } from './sqlite-history-fixture';

const ADMIN_MIGRATIONS = new URL('../../../../../migrations/admin/d1/', import.meta.url);
const KEY = { scopeId: DEPLOYMENT_FENCE_SCOPE, name: 'example' };
const TENANT = { type: 'tenant', id: 'tenant-a' } as const;

let db: DatabaseSync;
let database: DatabaseAdapter;
let batches: PreparedStatement[][];
/** Runs once, just before the next batch: another writer in between. */
let between: (() => Promise<void>) | null;
/** Fails the next batch after it committed: its answer is lost. */
let loseAnswer: boolean;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(ADMIN_MIGRATIONS)) db.exec(sql);
  batches = [];
  between = null;
  loseAnswer = false;
  const bind = (params: unknown[] = []) => params as SQLInputValue[];
  database = {
    query: async (sql: string, params?: unknown[]) => db.prepare(sql).all(...bind(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      db.prepare(sql).get(...bind(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => ({
      success: true,
      rowsAffected: Number(db.prepare(sql).run(...bind(params)).changes),
    }),
    batch: async (statements: PreparedStatement[]) => {
      const other = between;
      between = null;
      await other?.();
      batches.push(statements);
      db.exec('BEGIN');
      try {
        for (const { sql, params, expectedRowsAffected } of statements) {
          const changed = Number(db.prepare(sql).run(...bind(params)).changes);
          if (expectedRowsAffected !== undefined && changed !== expectedRowsAffected)
            throw new Error('database_batch_rows_affected_mismatch');
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      if (loseAnswer) throw new Error('connection terminated');
      return [];
    },
  } as unknown as DatabaseAdapter;
});

const rows = () =>
  db
    .prepare(
      'SELECT scope_id, namespace, state_key, epoch_or_version FROM admin_coordination_state WHERE state_key LIKE ?'
    )
    .all('settings_fence:%');
const move = async () => {
  await database.batch([...(await readSettingsWriteFence(database, KEY)).statements]);
};

describe('the fence', () => {
  it('makes its row once, and lets one of two overlapping writers commit', async () => {
    const [first, second] = [
      await readSettingsWriteFence(database, KEY),
      await readSettingsWriteFence(database, KEY),
    ];
    const row = {
      scope_id: '__platform__',
      namespace: 'scheduled_task_lease',
      state_key: 'settings_fence:example',
    };
    expect(rows()).toEqual([{ ...row, epoch_or_version: 0 }]);
    expect(await first.moved()).toBe(false);
    await database.batch([...first.statements]);
    expect(await second.moved()).toBe(true);
    await expect(database.batch([...second.statements])).rejects.toThrow(
      'database_batch_rows_affected_mismatch'
    );
    expect(rows()).toEqual([{ ...row, epoch_or_version: 1 }]);
    // Another scope or name is another fence.
    const other = await readSettingsWriteFence(database, { ...KEY, scopeId: 'tenant-a' });
    await database.batch([...other.statements]);
    expect(rows()).toHaveLength(2);
  });

  it('is moved on from wherever it is, with or without its row, and every reader loses', async () => {
    await moveSettingsWriteFence(database, KEY);
    expect(rows()).toMatchObject([{ state_key: 'settings_fence:example', epoch_or_version: 1 }]);
    const read = await readSettingsWriteFence(database, KEY);
    await moveSettingsWriteFence(database, KEY);
    await moveSettingsWriteFence(database, KEY);
    expect(rows()).toMatchObject([{ epoch_or_version: 3 }]);
    expect(await read.moved()).toBe(true);
    await expect(database.batch([...read.statements])).rejects.toThrow(
      'database_batch_rows_affected_mismatch'
    );
    await move();
    expect(rows()).toMatchObject([{ epoch_or_version: 4 }]);
  });

  it('names a write of another database until another one is named', async () => {
    const write = { intentId: 'intent-1', tenantId: 'tenant-a', requestedAt: 1_700_000_000_000 };
    const [first, late] = [
      await readSettingsWriteFence(database, KEY),
      await readSettingsWriteFence(database, KEY),
    ];
    expect(first.namedWrite).toBeNull();
    await database.batch([...first.statementsNaming(write)]);
    // The other reader lost, whichever way it moves the fence, and names nothing.
    await expect(
      database.batch([...late.statementsNaming({ ...write, intentId: 'intent-2' })])
    ).rejects.toThrow('database_batch_rows_affected_mismatch');
    expect(await late.moved()).toBe(true);
    expect((await readSettingsWriteFence(database, KEY)).namedWrite).toEqual(write);

    // A move that names no write leaves the name: that write may still be open.
    await move();
    await moveSettingsWriteFence(database, KEY);
    const read = await readSettingsWriteFence(database, KEY);
    expect(read.namedWrite).toEqual(write);
    const next = { ...write, intentId: 'intent-3' };
    await database.batch([...read.statementsNaming(next)]);
    expect((await readSettingsWriteFence(database, KEY)).namedWrite).toEqual(next);
  });

  it('is not read when what it names is not understood', async () => {
    await move();
    db.prepare('UPDATE admin_coordination_state SET value_json = ? WHERE state_key = ?').run(
      JSON.stringify({ outside_write: { intentId: 'intent-1' } }),
      'settings_fence:example'
    );
    await expect(readSettingsWriteFence(database, KEY)).rejects.toThrow(
      'settings_write_fence_invalid'
    );
  });

  it('reads a counter the driver answers as a string', async () => {
    const fence = await readSettingsWriteFence(
      { queryOne: async () => ({ epoch: '7' }) as never, execute: database.execute },
      KEY
    );
    expect(fence.statements[0].params?.at(-1)).toBe(7);
    expect(await fence.moved()).toBe(false);
  });

  it.each([
    [new Error('database_batch_rows_affected_mismatch'), true],
    [Object.assign(new Error('duplicate'), { code: '23505' }), true],
    [Object.assign(new Error('serialize'), { code: '40001' }), true],
    [Object.assign(new Error('deadlock'), { code: '40P01' }), true],
    [new Error('failed', { cause: new Error('UNIQUE constraint failed: t.id') }), true],
    // Unknown completion, a lost answer, and a batch tried more than once.
    [Object.assign(new Error('unknown'), { code: '40003' }), false],
    [new Error('connection terminated'), false],
    [Object.assign(new Error('duplicate'), { code: '23505', attempts: 2 }), false],
  ])('tells a rolled back batch from an unknown one: %s', (error, expected) => {
    expect(batchWasRolledBack(error)).toBe(expected);
  });
});

describe('a save with a fence', () => {
  const CATEGORIES = ['security', 'oauth'] as const;
  const auditCallback = vi.fn(async () => undefined);
  const store = () => new DatabaseSettingsCanonicalStore(database);
  const audits = () => db.prepare('SELECT resource_id FROM admin_audit_log ORDER BY id').all();
  const documents = () => db.prepare('SELECT id FROM settings_documents ORDER BY id').all();

  function manager(coCommitted = true) {
    const settings = new SettingsManager({
      env: {},
      kv: null,
      canonicalStore: store(),
      cacheTTL: 0,
      strictReads: true,
      auditCallback,
      ...(coCommitted
        ? {
            coCommitAudit: async (event: { category: string }) => [
              {
                sql: `INSERT INTO admin_audit_log (id, tenant_id, action, resource_id, result, created_at)
                      VALUES (?, 'tenant-a', 'fixture.audit', ?, 'success', 1)`,
                params: [crypto.randomUUID(), event.category],
              },
            ],
          }
        : {}),
    });
    for (const category of CATEGORIES)
      settings.registerCategory({
        category,
        label: category,
        description: category,
        settings: {
          [`${category}.enabled`]: {
            key: `${category}.enabled`,
            type: 'boolean',
            default: false,
            label: 'Enabled',
            description: 'fixture',
          },
        },
      });
    return settings;
  }
  /** Saves one category, or both together, each switched on from what is stored. */
  async function save(kind: 'one' | 'both', settings = manager()) {
    const fence = await readSettingsWriteFence(database, KEY);
    const changes = [];
    for (const category of CATEGORIES)
      changes.push({
        category,
        request: {
          ifMatch: (await settings.getAll(category, TENANT)).version,
          set: { [`${category}.enabled`]: true },
        },
      });
    return kind === 'one'
      ? settings.patch('security', TENANT, changes[0].request, 'admin-1', { fence })
      : settings.patchMany(TENANT, changes, 'admin-1', fence);
  }
  const seed = async () => {
    for (const category of CATEGORIES) {
      const data = { [`${category}.enabled`]: false };
      await store().create(category, TENANT, { data, version: generateVersion(data) });
    }
  };

  describe.each(['one', 'both'] as const)('of %s', (kind) => {
    it.each([
      ['stored', true],
      ['not stored yet', false],
    ])('moves the fence in its own batch, documents %s', async (_name, stored) => {
      if (stored) await seed();
      await save(kind);
      expect(batches).toHaveLength(1);
      expect(rows()).toMatchObject([{ epoch_or_version: 1 }]);
      expect(audits()).toHaveLength(kind === 'one' ? 1 : 2);
    });

    it.each([
      ['stored', true],
      ['not stored yet', false],
    ])(
      'is a conflict that saves nothing when the fence moved, documents %s',
      async (_name, stored) => {
        if (stored) await seed();
        const before = documents();
        const settings = manager();
        const { version } = await settings.getAll('security', TENANT);
        between = move;
        const error = await save(kind, settings).catch((thrown: unknown) => thrown);
        expect(error).toBeInstanceOf(ConflictError);
        // The document itself has not changed, so its version is still the one to save from.
        expect(error).toMatchObject({
          currentVersion: version,
          message: 'Other settings were updated at the same moment. Please try again.',
        });
        expect(documents()).toEqual(before);
        expect((await settings.getAll('security', TENANT)).version).toBe(version);
        expect(audits()).toEqual([]);
        expect(rows()).toMatchObject([{ epoch_or_version: 1 }]);
        await save(kind, settings);
        expect(rows()).toMatchObject([{ epoch_or_version: 2 }]);
      }
    );

    it('names the newer version when the document moved with the fence', async () => {
      await seed();
      const other = { 'security.enabled': false, extra: 1 };
      between = async () => {
        await move();
        await store().replace('security', TENANT, { data: other, version: generateVersion(other) });
      };
      await expect(save(kind)).rejects.toMatchObject({ currentVersion: generateVersion(other) });
    });

    it('passes on any other failure, and a lost answer though the fence has moved', async () => {
      await seed();
      db.exec(
        "CREATE TRIGGER refuse BEFORE INSERT ON admin_audit_log BEGIN SELECT RAISE(ABORT, 'record_refused'); END"
      );
      await expect(save(kind)).rejects.toThrow('record_refused');
      expect(rows()).toMatchObject([{ epoch_or_version: 0 }]);
      db.exec('DROP TRIGGER refuse');
      loseAnswer = true;
      await expect(save(kind)).rejects.toThrow('connection terminated');
      expect(rows()).toMatchObject([{ epoch_or_version: 1 }]);
    });

    it('is refused where no audit record commits with it', async () => {
      await expect(save(kind, manager(false))).rejects.toThrow('settings_write_fence_unsupported');
      expect(batches).toEqual([]);
      expect(rows()).toMatchObject([{ epoch_or_version: 0 }]);
    });
  });

  it('leaves the fence alone on a dry run', async () => {
    const settings = manager(false);
    const { version } = await settings.getAll('security', TENANT);
    const fence = await readSettingsWriteFence(database, KEY);
    await settings.patch(
      'security',
      TENANT,
      { ifMatch: version, set: { 'security.enabled': true } },
      'admin-1',
      { fence, dryRun: true }
    );
    expect(await fence.moved()).toBe(false);
  });
});
