// An admin change committed with its audit record in one transaction (admin-audited-mutation.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, TransactionContext } from '@authrim/ar-lib-core';

const prepareAuditLog = vi.hoisted(() => vi.fn());
const writeAdminAuditLog = vi.hoisted(() => vi.fn());

vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  AdminAuditLogRepository: class {
    constructor(readonly adapter: DatabaseAdapter) {}
    prepareAuditLog(row: unknown) {
      return prepareAuditLog(this.adapter, row) as unknown;
    }
  },
}));
vi.mock('../admin-shared', () => ({
  buildAdminAuditRow: async (_c: unknown, input: { action: string }) => ({
    id: 'audit-1',
    tenant_id: 'default',
    action: input.action,
  }),
  writeAdminAuditLog,
}));

import {
  ADMIN_AUDITED_MUTATION_ENGINE_UNSUPPORTED,
  ADMIN_AUDITED_MUTATION_LOCK_UNAVAILABLE,
  ADMIN_AUDITED_MUTATION_ROWS_MISMATCH,
  runAuditedAdminMutation,
} from '../admin-audited-mutation';

const AUDIT = {
  action: 'thing.update',
  resourceType: 'thing',
  resourceId: 't1',
  result: 'success' as const,
};

/** A PostgreSQL-shaped adapter whose transaction records what ran and whether it committed. */
function fakePostgres(rows: Record<string, number> = {}) {
  const log: string[] = [];
  let outcome: 'committed' | 'rolled_back' | undefined;
  const tx: TransactionContext = {
    query: async (sql) => (log.push(sql), []),
    queryOne: async (sql) => (log.push(sql), null),
    execute: async (sql) => {
      // The administration lock opens every transaction; `locked: false` makes it match no row.
      if (sql.startsWith('UPDATE admin_roles SET updated_at = updated_at'))
        return { rowsAffected: rows.LOCK ?? 1, success: true };
      log.push(sql);
      if (sql === 'FAIL') throw new Error('sql_failed');
      return { rowsAffected: rows[sql] ?? 1, success: true };
    },
  };
  const adapter = {
    getType: () => 'postgres',
    transaction: async <T>(fn: (context: TransactionContext) => Promise<T>) => {
      try {
        const value = await fn(tx);
        outcome = 'committed';
        return value;
      } catch (error) {
        outcome = 'rolled_back';
        throw error;
      }
    },
    execute: async () => {
      throw new Error('outer adapter used inside the transaction');
    },
  } as unknown as DatabaseAdapter;
  return { adapter, log, outcome: () => outcome };
}

function context(coCommit: boolean, auth: unknown = { userId: 'admin-1' }) {
  return {
    env: coCommit ? { ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled' } : {},
    get: (key: string) => (key === 'adminAuth' ? auth : undefined),
  } as never;
}

beforeEach(() => {
  prepareAuditLog.mockReset();
  writeAdminAuditLog.mockReset();
  prepareAuditLog.mockResolvedValue({
    id: 'audit-1',
    statements: [
      { sql: 'RECEIPT', params: [], expectedRowsAffected: 1 },
      { sql: 'RECORD', params: [], expectedRowsAffected: 1 },
    ],
  });
});

describe('runAuditedAdminMutation without co-commit', () => {
  it('runs the change on the ordinary adapter, then writes the record', async () => {
    const adapter = { getType: () => 'd1' } as unknown as DatabaseAdapter;
    const value = await runAuditedAdminMutation(context(false), adapter, async (db) => {
      expect(db).toBe(adapter);
      return { value: 'done', audit: AUDIT };
    });
    expect(value).toBe('done');
    expect(writeAdminAuditLog).toHaveBeenCalledWith(expect.anything(), AUDIT);
    expect(prepareAuditLog).not.toHaveBeenCalled();
  });

  it('writes nothing for a refusal and uses the given writer otherwise', async () => {
    const adapter = { getType: () => 'd1' } as unknown as DatabaseAdapter;
    const writeAfter = vi.fn();
    await runAuditedAdminMutation(context(false), adapter, async () => ({
      value: 1,
      audit: null,
    }));
    await runAuditedAdminMutation(
      context(false),
      adapter,
      async () => ({ value: 1, audit: AUDIT }),
      { writeAfter }
    );
    expect(writeAdminAuditLog).not.toHaveBeenCalled();
    expect(writeAfter).toHaveBeenCalledExactlyOnceWith(AUDIT);
  });
});

describe('runAuditedAdminMutation with co-commit', () => {
  it('commits the change and the record in one transaction, in that order', async () => {
    const pg = fakePostgres();
    const value = await runAuditedAdminMutation(context(true), pg.adapter, async (db) => {
      await db.execute('CHANGE', []);
      return { value: 'done', audit: AUDIT };
    });
    expect(value).toBe('done');
    expect(pg.log).toEqual(['CHANGE', 'RECEIPT', 'RECORD']);
    expect(pg.outcome()).toBe('committed');
    expect(writeAdminAuditLog).not.toHaveBeenCalled();
    // The record is prepared on the transaction's adapter, not the outer one.
    expect(prepareAuditLog.mock.calls[0]?.[0]).not.toBe(pg.adapter);
  });

  it('rolls back a change that returns no record, and still answers its value', async () => {
    const pg = fakePostgres();
    const value = await runAuditedAdminMutation(context(true), pg.adapter, async (db) => {
      await db.execute('CHANGE', []);
      return { value: 'refused', audit: null };
    });
    expect(value).toBe('refused');
    expect(pg.outcome()).toBe('rolled_back');
    expect(pg.log).toEqual(['CHANGE']);
  });

  it('rolls back when a record statement writes no row', async () => {
    const pg = fakePostgres({ RECORD: 0 });
    await expect(
      runAuditedAdminMutation(context(true), pg.adapter, async (db) => {
        await db.execute('CHANGE', []);
        return { value: 1, audit: AUDIT };
      })
    ).rejects.toThrow(ADMIN_AUDITED_MUTATION_ROWS_MISMATCH);
    expect(pg.outcome()).toBe('rolled_back');
  });

  it('rolls back when the record cannot be prepared', async () => {
    prepareAuditLog.mockRejectedValue(new Error('admin_audit_prepare_engine_unsupported'));
    const pg = fakePostgres();
    await expect(
      runAuditedAdminMutation(context(true), pg.adapter, async (db) => {
        await db.execute('CHANGE', []);
        return { value: 1, audit: AUDIT };
      })
    ).rejects.toThrow('admin_audit_prepare_engine_unsupported');
    expect(pg.outcome()).toBe('rolled_back');
  });

  it('rolls back when the change caught a failed statement or a failed batch assertion', async () => {
    for (const run of [
      (db: DatabaseAdapter) => db.execute('FAIL', []),
      (db: DatabaseAdapter) =>
        db.batch([
          { sql: 'A', params: [] },
          { sql: 'B', params: [], expectedRowsAffected: 2 },
        ]),
    ]) {
      const pg = fakePostgres();
      await expect(
        runAuditedAdminMutation(context(true), pg.adapter, async (db) => {
          await run(db).catch(() => undefined);
          return { value: 1, audit: AUDIT };
        })
      ).rejects.toThrow(ADMIN_AUDITED_MUTATION_ROWS_MISMATCH);
      expect(pg.outcome()).toBe('rolled_back');
      expect(pg.log).not.toContain('RECEIPT');
    }
  });

  it('runs a batch in order inside the transaction and keeps its assertions', async () => {
    const pg = fakePostgres();
    await runAuditedAdminMutation(context(true), pg.adapter, async (db) => {
      const results = await db.batch([
        { sql: 'A', params: [], expectedRowsAffected: 1 },
        { sql: 'B', params: [] },
      ]);
      expect(results.map((result) => result.rowsAffected)).toEqual([1, 1]);
      return { value: 1, audit: AUDIT };
    });
    expect(pg.log).toEqual(['A', 'B', 'RECEIPT', 'RECORD']);
  });

  it('answers the value and commits nothing when the write matched no row', async () => {
    const pg = fakePostgres();
    const value = await runAuditedAdminMutation(context(true), pg.adapter, async (db) => {
      await db.execute('CHANGE', []);
      return { value: 'gone', changed: false, audit: AUDIT };
    });
    expect(value).toBe('gone');
    expect(pg.outcome()).toBe('rolled_back');
    expect(pg.log).toEqual(['CHANGE']);
  });

  it('writes the record after a change that matched no row when co-commit is off', async () => {
    const adapter = { getType: () => 'd1' } as unknown as DatabaseAdapter;
    await runAuditedAdminMutation(context(false), adapter, async () => ({
      value: 1,
      changed: false,
      audit: AUDIT,
    }));
    expect(writeAdminAuditLog).toHaveBeenCalledOnce();
  });

  it('refuses before the change when the administration lock row is missing', async () => {
    const pg = fakePostgres({ LOCK: 0 });
    const change = vi.fn();
    await expect(runAuditedAdminMutation(context(true), pg.adapter, change)).rejects.toThrow(
      ADMIN_AUDITED_MUTATION_LOCK_UNAVAILABLE
    );
    expect(change).not.toHaveBeenCalled();
    expect(pg.outcome()).toBe('rolled_back');
  });

  it('refuses without an authenticated administrator', async () => {
    const pg = fakePostgres();
    await expect(
      runAuditedAdminMutation(context(true, null), pg.adapter, async () => ({
        value: 1,
        audit: AUDIT,
      }))
    ).rejects.toThrow();
    expect(pg.outcome()).toBe('rolled_back');
  });

  it('refuses an engine whose transaction cannot roll back', async () => {
    const change = vi.fn();
    await expect(
      runAuditedAdminMutation(
        context(true),
        { getType: () => 'd1' } as unknown as DatabaseAdapter,
        change
      )
    ).rejects.toThrow(ADMIN_AUDITED_MUTATION_ENGINE_UNSUPPORTED);
    expect(change).not.toHaveBeenCalled();
  });
});
