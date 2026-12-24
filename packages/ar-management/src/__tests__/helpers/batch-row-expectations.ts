import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core';
import type { SQLInputValue, SQLiteDatabase } from '../test-sqlite';

/**
 * Makes a SQLite test adapter's batch hold its statements to `expectedRowsAffected`, as the real
 * adapters do: `rolled_back` like PostgreSQL (nothing of the batch stays), `after_commit` like D1
 * (the batch has committed when the mismatch is noticed).
 */
export function holdBatchRowExpectations(
  store: { db: SQLiteDatabase; adapter: DatabaseAdapter },
  mismatch: 'rolled_back' | 'after_commit'
): void {
  const { db, adapter } = store;
  adapter.batch = async (statements: PreparedStatement[]) => {
    db.exec('BEGIN');
    try {
      const results = statements.map(({ sql, params = [] }) => ({
        success: true,
        rowsAffected: Number(
          db
            .prepare(sql)
            .run(...params.map((value) => (value === undefined ? null : value) as SQLInputValue))
            .changes
        ),
      }));
      const missed = statements.some(
        ({ expectedRowsAffected }, index) =>
          expectedRowsAffected !== undefined && results[index].rowsAffected !== expectedRowsAffected
      );
      if (missed && mismatch === 'rolled_back') {
        throw new Error('database_batch_rows_affected_mismatch');
      }
      db.exec('COMMIT');
      if (missed) throw new Error('database_batch_rows_affected_mismatch');
      return results;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
}
