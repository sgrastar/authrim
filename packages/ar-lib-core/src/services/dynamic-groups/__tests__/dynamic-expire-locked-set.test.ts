/**
 * K3, the H7 bulk rule of `expireDynamicGroupMemberships`: a batch touches only the subjects it
 * locked (its listing), and the listing is run again for subjects that joined meanwhile.
 * Real D1 schema on SQLite; PostgreSQL (two connections) in ar-runtime-aws core-k3 (xvii).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { DatabaseAdapter } from '../../../db/adapter';
import {
  seedSubjectAccount,
  sqliteAdapter,
} from '../../../repositories/__tests__/sqlite-core-schema';
import { expireDynamicGroupMemberships } from '../publication';

const TENANT = 'tenant-a';
const GROUP = 'japan';
const LISTING = /SELECT DISTINCT subject_id FROM group_memberships/u;

describe('expireDynamicGroupMemberships: the locked set (H7 bulk rule)', () => {
  let db: DatabaseSync;
  let adapter: DatabaseAdapter;
  let listings: number;
  let batches: string[][];

  /** The account adapter, with `afterListing` run once after the first listing returned. */
  const observed = (afterListing: () => void): DatabaseAdapter => {
    listings = 0;
    batches = [];
    return {
      ...adapter,
      query: async (sql: string, params?: unknown[], options?: unknown) => {
        const rows = await (adapter.query as (...args: unknown[]) => Promise<unknown[]>)(
          sql,
          params,
          options
        );
        if (LISTING.test(sql) && ++listings === 1) afterListing();
        return rows;
      },
      batch: async (statements) => {
        batches.push(
          statements
            .filter((statement) => statement.sql.startsWith('UPDATE identity_accounts'))
            .map((statement) => String(statement.params?.[1]))
        );
        return adapter.batch(statements);
      },
    } as DatabaseAdapter;
  };
  const addDynamicMembership = (subject: string) =>
    db
      .prepare(
        `INSERT INTO group_memberships (id, tenant_id, group_id, subject_id, assignment_source,
           source_ref, stale_after, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'dynamic', 'r', 9999999999, 1, 1)`
      )
      .run(`m-${subject}`, TENANT, GROUP, subject);
  const pending = (subject: string) =>
    db
      .prepare(
        `SELECT invalidation_pending FROM dynamic_group_evaluations
          WHERE tenant_id = ? AND eval_kind = 'user_evaluation' AND eval_key = ?`
      )
      .get(TENANT, subject) ?? null;
  const staleAfter = (subject: string) =>
    Number(
      (
        db
          .prepare('SELECT stale_after FROM group_memberships WHERE subject_id = ?')
          .get(subject) as {
          stale_after: number;
        }
      ).stale_after
    );

  beforeEach(() => {
    const fixture = sqliteAdapter('core');
    db = fixture.db;
    adapter = fixture.adapter;
    for (const subject of ['early-1', 'early-2']) {
      seedSubjectAccount(db, TENANT, subject);
      addDynamicMembership(subject);
    }
  });
  afterEach(() => db.close());

  it('writes no evaluation row for a subject that joined after the listing and was then accepted for deletion', async () => {
    const account = observed(() => {
      seedSubjectAccount(db, TENANT, 'late');
      addDynamicMembership('late');
      db.prepare(
        "UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE user_id = 'late'"
      ).run();
    });

    const subjects = await expireDynamicGroupMemberships(account, TENANT, GROUP);

    // The first batch locked (and wrote for) only the subjects of its listing.
    expect(batches[0]).toEqual(['early-1', 'early-2']);
    for (const subject of ['early-1', 'early-2']) {
      expect(pending(subject)).toEqual({ invalidation_pending: 1 });
      expect(staleAfter(subject)).toBeLessThan(9999999999);
    }
    // The next round listed it, locked it (S0 found it deleting) and wrote no evaluation row.
    expect(listings).toBe(3);
    expect(batches[1]).toEqual(['late']);
    expect(pending('late')).toBeNull();
    expect(subjects.sort()).toEqual(['early-1', 'early-2', 'late']);
  });

  it('expires a live subject that joined after the listing in the next round, with its pending mark', async () => {
    const account = observed(() => {
      seedSubjectAccount(db, TENANT, 'late');
      addDynamicMembership('late');
    });

    await expireDynamicGroupMemberships(account, TENANT, GROUP);

    expect(batches).toEqual([['early-1', 'early-2'], ['late']]);
    expect(pending('late')).toEqual({ invalidation_pending: 1 });
    expect(staleAfter('late')).toBeLessThan(9999999999);
  });

  it('locks at most 90 subjects per batch, sorted', async () => {
    const many = Array.from({ length: 95 }, (_, index) => `bulk-${String(index).padStart(3, '0')}`);
    for (const subject of many) {
      seedSubjectAccount(db, TENANT, subject);
      addDynamicMembership(subject);
    }
    const account = observed(() => undefined);

    const subjects = await expireDynamicGroupMemberships(account, TENANT, GROUP);

    const all = [...many, 'early-1', 'early-2'].sort();
    expect(batches.map((locked) => locked.length)).toEqual([90, 7]);
    expect(batches.flat()).toEqual(all);
    expect(subjects.sort()).toEqual(all);
    for (const subject of all) expect(pending(subject)).toEqual({ invalidation_pending: 1 });
  });
});
