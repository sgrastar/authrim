/**
 * K3 for the manual group add (`writeGroupMembership`): the subject's lock, the insert, the
 * reactivation of a revoked row and the input-revision bump are one batch. Post-commit model: an
 * acceptance that commits right after the writer's first round trip must find nothing written
 * after it (no reactivation of a revoked row, no revision bump). Real D1 schema on SQLite, with
 * and without `batchWithResults`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { seedSubjectAccount, sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { createGroup } from '../group-catalog';
import { writeGroupMembership } from '../group-membership';
import { SubjectRemovedError } from '../account-lifecycle/live-subject-guard';

const TENANT = 'tenant-a';
const USER = 'user-a';

describe('manual group add vs an acceptance committed after its first round trip', () => {
  let db: DatabaseSync;
  let adapter: DatabaseAdapter;
  let groupId: string;

  beforeEach(async () => {
    const fixture = sqliteAdapter('core');
    db = fixture.db;
    adapter = fixture.adapter;
    seedSubjectAccount(db, TENANT, USER);
    groupId = await createGroup(adapter, TENANT, { groupKey: 'team', displayName: 'Team' });
  });
  afterEach(() => db.close());

  const rows = () => ({
    memberships: db
      .prepare(
        'SELECT id, lifecycle_state, updated_at FROM group_memberships WHERE subject_id = ? ORDER BY id'
      )
      .all(USER),
    evaluations: db
      .prepare(
        "SELECT eval_key, input_revision FROM dynamic_group_evaluations WHERE eval_kind = 'user_evaluation' AND user_id = ?"
      )
      .all(USER),
  });

  /** `batchWithResults` over the same database: one transaction, RETURNING rows read. */
  const withResults = (base: DatabaseAdapter): DatabaseAdapter =>
    ({
      ...base,
      getType: () => base.getType(),
      async batchWithResults(statements: PreparedStatement[]) {
        db.exec('BEGIN');
        try {
          const results = statements.map((statement) => {
            const params = (statement.params ?? []) as SQLInputValue[];
            if (/RETURNING/u.test(statement.sql)) {
              const returned = db.prepare(statement.sql).all(...params);
              return { success: true, rowsAffected: returned.length, rows: returned };
            }
            const changes = Number(db.prepare(statement.sql).run(...params).changes);
            return { success: true, rowsAffected: changes, rows: [] };
          });
          db.exec('COMMIT');
          return results;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    }) as unknown as DatabaseAdapter;

  /**
   * The account database as the writer sees it: after its first call returns, the deletion's
   * acceptance commits, and the rows are recorded as they stood at that moment.
   */
  const acceptedAfterFirstCall = (base: DatabaseAdapter) => {
    const state: { atAcceptance: ReturnType<typeof rows> | null } = { atAcceptance: null };
    const after = <T>(result: T): T => {
      if (state.atAcceptance === null) {
        db.prepare(
          "UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE tenant_id = ? AND user_id = ?"
        ).run(TENANT, USER);
        state.atAcceptance = rows();
      }
      return result;
    };
    const wrapped = {
      ...base,
      getType: () => base.getType(),
      query: async (sql: string, params?: unknown[]) => after(await base.query(sql, params)),
      queryOne: async (sql: string, params?: unknown[]) => after(await base.queryOne(sql, params)),
      execute: async (sql: string, params?: unknown[]) => after(await base.execute(sql, params)),
      batch: async (statements: PreparedStatement[]) => after(await base.batch(statements)),
      ...(base.batchWithResults
        ? {
            batchWithResults: async (statements: PreparedStatement[]) =>
              after(await base.batchWithResults!(statements)),
          }
        : {}),
    } as unknown as DatabaseAdapter;
    return { wrapped, state };
  };

  const seedRevoked = () =>
    db
      .prepare(
        `INSERT INTO group_memberships (id, tenant_id, group_id, subject_id, assignment_source,
           source_ref, lifecycle_state, created_at, updated_at)
         VALUES ('m1', ?, ?, ?, 'manual', '', 'revoked', 1, 1)`
      )
      .run(TENANT, groupId, USER);

  for (const variant of ['batch', 'batchWithResults'] as const) {
    describe(`with ${variant}`, () => {
      const account = () => (variant === 'batch' ? adapter : withResults(adapter));

      it('does not reactivate a revoked row after the acceptance', async () => {
        seedRevoked();
        const { wrapped, state } = acceptedAfterFirstCall(account());
        const outcome = await writeGroupMembership(
          { metadata: adapter, account: wrapped },
          TENANT,
          USER,
          { groupId, source: 'manual' }
        ).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        expect(state.atAcceptance).not.toBeNull();
        // Nothing the writer did is later than the acceptance.
        expect(rows()).toEqual(state.atAcceptance);
        // Either the whole write committed before the acceptance, or it was refused.
        if ('error' in outcome) expect(outcome.error).toBeInstanceOf(SubjectRemovedError);
        else expect(outcome.value.changed).toBe(true);
      });

      it('does not bump the input revision after the acceptance', async () => {
        const { wrapped, state } = acceptedAfterFirstCall(account());
        await writeGroupMembership({ metadata: adapter, account: wrapped }, TENANT, USER, {
          groupId,
          source: 'manual',
        }).catch((error: unknown) => {
          expect(error).toBeInstanceOf(SubjectRemovedError);
        });
        expect(rows()).toEqual(state.atAcceptance);
      });

      it('a live subject gets the row reactivated and its revision bumped once', async () => {
        seedRevoked();
        const result = await writeGroupMembership(
          { metadata: adapter, account: account() },
          TENANT,
          USER,
          { groupId, source: 'manual' }
        );
        expect(result).toMatchObject({ id: 'm1', changed: true });
        expect(rows().memberships).toEqual([
          { id: 'm1', lifecycle_state: 'active', updated_at: result.updatedAt },
        ]);
        expect(rows().evaluations).toEqual([{ eval_key: USER, input_revision: 1 }]);
        // Already active: nothing changes, no bump.
        const again = await writeGroupMembership(
          { metadata: adapter, account: account() },
          TENANT,
          USER,
          { groupId, source: 'manual' }
        );
        expect(again.changed).toBe(false);
        expect(rows().evaluations).toEqual([{ eval_key: USER, input_revision: 1 }]);
      });
    });
  }
});
