import { readMigrationSource } from '../../../../../test/helpers/migration-source.mjs';

import { vi } from 'vitest';
import { DatabaseSync, type SQLiteDatabase, type SQLInputValue } from '../test-sqlite';
import { ensureFixtureSubjectRow, isLiveSubjectLock } from './live-subject-fixture';

const consolidatedCoreMigration = readMigrationSource(
  new URL('../../../../../migrations/core/d1/', import.meta.url),
  '008_consolidate_core_schema.sql'
);

const FIXTURE_STATEMENT = Symbol('group_boundary_fixture_statement');

interface FixtureStatement {
  [FIXTURE_STATEMENT]: true;
  execute: () => D1Result;
}

function isFixtureStatement(value: unknown): value is FixtureStatement {
  return typeof value === 'object' && value !== null && FIXTURE_STATEMENT in value;
}

/**
 * Records a subject's lifecycle state in the fixture's `identity_accounts` (K3). A subject the
 * test never names is live: the fixture adds it as `active` the first time a K3 lock names it.
 */
export function setGroupBoundaryFixtureSubjectState(
  database: SQLiteDatabase,
  tenantId: string,
  userId: string,
  lifecycleState: string
): void {
  database
    .prepare(
      `INSERT INTO identity_accounts (tenant_id, user_id, lifecycle_state, updated_at)
       VALUES (?, ?, ?, 0)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET lifecycle_state = excluded.lifecycle_state`
    )
    .run(tenantId, userId, lifecycleState);
}

/** Real dynamic_group_evaluations boundary and revision rows; unrelated fixture SQL keeps its own behavior. */
export function installGroupBoundaryFixture(binding: D1Database): SQLiteDatabase {
  const database = new DatabaseSync(':memory:');
  const evaluations = consolidatedCoreMigration.match(
    /CREATE TABLE(?: IF NOT EXISTS)? dynamic_group_evaluations \([\s\S]*?\n\);/u
  )?.[0];
  if (!evaluations) throw new Error('group_boundary_fixture_schema_missing');
  database.exec(evaluations);
  // The columns the K3 guard reads (liveSubjectGuard): the lock and the gated inserts.
  database.exec(`CREATE TABLE identity_accounts (
    tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, lifecycle_state TEXT NOT NULL,
    updated_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, user_id))`);
  const prepare = vi.spyOn(binding, 'prepare');
  const prepareOriginal = prepare.getMockImplementation();
  if (!prepareOriginal) throw new Error('core_prepare_fixture_missing');
  prepare.mockImplementation((sql) => {
    // The K3 lock (S0) is routed here with the rows it gates.
    const lock = isLiveSubjectLock(sql);
    if (!lock && !/\bdynamic_group_evaluations\b/u.test(sql))
      return prepareOriginal.call(binding, sql);
    const statement = (params: unknown[] = []): D1PreparedStatement => {
      const values = params.map((value): SQLInputValue => {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          value === null ||
          value instanceof Uint8Array
        )
          return value;
        throw new Error('group_boundary_fixture_parameter_invalid');
      });
      const execute = (): D1Result => {
        const totalChanges = () => {
          const row = database.prepare('SELECT total_changes() AS n').get() as { n: unknown };
          if (typeof row.n !== 'number' || !Number.isSafeInteger(row.n) || row.n < 0)
            throw new Error('group_boundary_fixture_changes_invalid');
          return row.n;
        };
        // A subject the test did not name is live (see setGroupBoundaryFixtureSubjectState).
        ensureFixtureSubjectRow(
          database,
          sql,
          values,
          `INSERT INTO identity_accounts (tenant_id, user_id, lifecycle_state, updated_at)
           VALUES (?, ?, 'active', 0) ON CONFLICT (tenant_id, user_id) DO NOTHING`
        );
        const before = totalChanges();
        database.prepare(sql).run(...values);
        return {
          success: true,
          results: [],
          meta: { changes: totalChanges() - before },
        } as unknown as D1Result;
      };
      return {
        [FIXTURE_STATEMENT]: true,
        execute,
        bind: (...next: unknown[]) => statement(next),
        first: async () => database.prepare(sql).get(...values) ?? null,
        all: async () => ({ success: true, results: database.prepare(sql).all(...values) }),
        run: async () => execute(),
      } as unknown as D1PreparedStatement;
    };
    return statement();
  });

  const originalBatch =
    typeof binding.batch === 'function' ? binding.batch.bind(binding) : undefined;
  (binding as { batch: D1Database['batch'] }).batch = vi.fn(
    async <T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
      if (statements.length > 0 && statements.every((stmt) => isFixtureStatement(stmt))) {
        database.exec('BEGIN');
        try {
          const results = statements.map((stmt) => (stmt as unknown as FixtureStatement).execute());
          database.exec('COMMIT');
          return results as D1Result<T>[];
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      }
      if (originalBatch) return originalBatch<T>(statements);
      throw new Error('group_boundary_fixture_batch_missing');
    }
  ) as unknown as D1Database['batch'];

  return database;
}
