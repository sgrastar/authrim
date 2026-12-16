/**
 * K3 (Core-row lock) per helper H0–H8: a row-creating write for a subject whose Core row is
 * absent, deleting or deleted is refused (`SubjectRemovedError`) and leaves nothing; a live
 * subject (active or suspended) is written. Real D1 schema on SQLite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { DatabaseAdapter } from '../../../db/adapter';
import type { IStorageAdapter } from '../../../storage/interfaces';
import {
  seedSubjectAccount,
  sqliteAdapter,
} from '../../../repositories/__tests__/sqlite-core-schema';
import { PasskeyRepository } from '../../../repositories/core/passkey';
import type { PreparedStatement } from '../../../db/adapter';
import { RoleAssignmentStore } from '../../../storage/repositories/role-assignment-store';
import { assignScopedRoleToUser } from '../../jit-role-assignment';
import { assignTenantRoleToUser } from '../../invitation-auth-core';
import { createGroup } from '../../group-catalog';
import {
  replaceSourceMemberships,
  revokeGroupMembership,
  upsertGroupMembership,
  writeGroupMembership,
} from '../../group-membership';
import { markDynamicMembershipsStale } from '../../dynamic-groups/publication';
import { withGroupInputWrite } from '../../dynamic-groups/write-boundary';
import { bumpGroupInputRevisionStatement } from '../../../db/group-input-mutations';
import { CanonicalAccountRemovedError } from '../../../repositories/identity/canonical-identity';
import { isSubjectRemovedError, SubjectRemovedError } from '../live-subject-guard';

const TENANT = 'tenant-a';
const LIVE = 'user-live';

type Refused = 'absent' | 'deleting' | 'deleted';
const REFUSED: Refused[] = ['absent', 'deleting', 'deleted'];

describe('K3: row-creating writers refuse a removed subject', () => {
  let db: DatabaseSync;
  let adapter: DatabaseAdapter;
  let groupId: string;

  /** The subject of a refusal case: no Core row, or one in the given removed state. */
  const subjectFor = (state: Refused) => {
    const userId = `user-${state}`;
    if (state !== 'absent') seedSubjectAccount(db, TENANT, userId, state);
    return userId;
  };
  const count = (sql: string, ...params: string[]) =>
    Number((db.prepare(sql).get(...params) as { n: number }).n);
  const rowsOf = (userId: string) => ({
    passkeys: count('SELECT count(*) n FROM passkeys WHERE user_id = ?', userId),
    roles: count('SELECT count(*) n FROM role_assignments WHERE subject_id = ?', userId),
    memberships: count('SELECT count(*) n FROM group_memberships WHERE subject_id = ?', userId),
    evaluations: count(
      "SELECT count(*) n FROM dynamic_group_evaluations WHERE eval_kind = 'user_evaluation' AND user_id = ?",
      userId
    ),
  });
  const nothing = { passkeys: 0, roles: 0, memberships: 0, evaluations: 0 };

  beforeEach(async () => {
    const fixture = sqliteAdapter('core');
    db = fixture.db;
    adapter = fixture.adapter;
    seedSubjectAccount(db, TENANT, LIVE);
    db.prepare(
      `INSERT INTO roles (id, tenant_id, name, permissions_json, created_at)
       VALUES ('reader', ?, 'Reader', '["reports:read"]', 1)`
    ).run(TENANT);
    groupId = await createGroup(adapter, TENANT, { groupKey: 'team', displayName: 'Team' });
  });
  afterEach(() => db.close());

  it('SubjectRemovedError is the account-removed error', () => {
    const error = new SubjectRemovedError();
    expect(error).toBeInstanceOf(CanonicalAccountRemovedError);
    expect(error.message).toBe('canonical_account_removed');
    expect(isSubjectRemovedError(error)).toBe(true);
    expect(isSubjectRemovedError(new CanonicalAccountRemovedError())).toBe(false);
  });

  describe('H0 passkeys', () => {
    const create = (userId: string) =>
      new PasskeyRepository(adapter, TENANT).create({
        user_id: userId,
        credential_id: `cred-${userId}`,
        public_key: 'pk',
        counter: 0,
      });

    it('writes for a live subject', async () => {
      await create(LIVE);
      expect(rowsOf(LIVE).passkeys).toBe(1);
    });
    it.each(REFUSED)('refuses a subject that is %s', async (state) => {
      const userId = subjectFor(state);
      await expect(create(userId)).rejects.toBeInstanceOf(SubjectRemovedError);
      expect(rowsOf(userId)).toEqual(nothing);
    });
  });

  describe('H1 RoleAssignmentStore.createRoleAssignment', () => {
    // The Cloudflare storage adapter's atomic Core batch (batchCore) over the SQLite store.
    const batches: string[][] = [];
    const storage = (): IStorageAdapter =>
      ({
        query: (sql: string, params?: unknown[]) => adapter.query(sql, params),
        execute: async (sql: string, params?: unknown[]) => {
          const result = await adapter.execute(sql, params);
          return { success: result.success, meta: { changes: result.rowsAffected } };
        },
        batchCore: (statements: PreparedStatement[]) => {
          batches.push(statements.map(({ sql }) => sql));
          return adapter.batch(statements);
        },
      }) as unknown as IStorageAdapter;
    const create = (userId: string) =>
      new RoleAssignmentStore(storage()).createRoleAssignment({
        tenant_id: TENANT,
        subject_id: userId,
        role_id: 'reader',
        scope_type: 'global',
        scope_target: '',
      });

    it('writes for a live subject, its Core row locked first in the same batch', async () => {
      batches.length = 0;
      await create(LIVE);
      expect(rowsOf(LIVE).roles).toBe(1);
      expect(batches).toHaveLength(1);
      expect(batches[0][0]).toContain('UPDATE identity_accounts SET updated_at = updated_at');
      expect(batches[0][1]).toContain('INSERT INTO role_assignments');
    });
    it('refuses (fail closed) on a storage adapter without an atomic batch', async () => {
      const plain = {
        query: (sql: string, params?: unknown[]) => adapter.query(sql, params),
        execute: () => {
          throw new Error('must not write');
        },
      } as unknown as IStorageAdapter;
      await expect(
        new RoleAssignmentStore(plain).createRoleAssignment({
          tenant_id: TENANT,
          subject_id: LIVE,
          role_id: 'reader',
          scope_type: 'global',
          scope_target: '',
        })
      ).rejects.toThrow('role_assignment_store_batch_unavailable');
    });
    it.each(REFUSED)('refuses a subject that is %s', async (state) => {
      const userId = subjectFor(state);
      await expect(create(userId)).rejects.toBeInstanceOf(SubjectRemovedError);
      expect(rowsOf(userId)).toEqual(nothing);
    });
  });

  describe('H2 JIT role assignment', () => {
    const assign = (userId: string) =>
      assignScopedRoleToUser(
        { metadata: adapter, account: adapter },
        userId,
        'reader',
        'global',
        '',
        TENANT
      );

    it('writes for a live subject', async () => {
      await expect(assign(LIVE)).resolves.toMatchObject({ success: true });
      expect(rowsOf(LIVE).roles).toBe(1);
    });
    it.each(REFUSED)(
      'fails as the account-removed path for a subject that is %s',
      async (state) => {
        const userId = subjectFor(state);
        await expect(assign(userId)).rejects.toBeInstanceOf(CanonicalAccountRemovedError);
        expect(rowsOf(userId)).toEqual(nothing);
      }
    );
  });

  describe('H3 invitation role', () => {
    const assign = (userId: string) =>
      assignTenantRoleToUser({ metadata: adapter, account: adapter }, userId, 'reader', TENANT);

    it('writes for a live subject', async () => {
      await expect(assign(LIVE)).resolves.toMatchObject({ success: true });
      expect(rowsOf(LIVE).roles).toBe(1);
    });
    it.each(REFUSED)(
      'fails as the account-removed path for a subject that is %s',
      async (state) => {
        const userId = subjectFor(state);
        await expect(assign(userId)).rejects.toBeInstanceOf(CanonicalAccountRemovedError);
        expect(rowsOf(userId)).toEqual(nothing);
      }
    );
  });

  describe('H6 group memberships', () => {
    const dbs = () => ({ metadata: adapter, account: adapter });

    it('writes for a live subject, a suspended one included', async () => {
      seedSubjectAccount(db, TENANT, 'user-suspended', 'suspended');
      for (const userId of [LIVE, 'user-suspended']) {
        await upsertGroupMembership(dbs(), TENANT, userId, { groupId, source: 'manual' });
        expect(rowsOf(userId)).toMatchObject({ memberships: 1, evaluations: 1 });
      }
    });
    it.each(REFUSED)('upsert refuses a subject that is %s', async (state) => {
      const userId = subjectFor(state);
      await expect(
        upsertGroupMembership(dbs(), TENANT, userId, { groupId, source: 'manual' })
      ).rejects.toBeInstanceOf(SubjectRemovedError);
      expect(rowsOf(userId)).toEqual(nothing);
    });
    it.each(REFUSED)('the manual add (writeGroupMembership) refuses %s', async (state) => {
      const userId = subjectFor(state);
      await expect(
        writeGroupMembership(dbs(), TENANT, userId, { groupId, source: 'manual' })
      ).rejects.toBeInstanceOf(SubjectRemovedError);
      expect(rowsOf(userId)).toEqual(nothing);
    });
    it.each(REFUSED)('the source sync refuses %s', async (state) => {
      const userId = subjectFor(state);
      await expect(
        replaceSourceMemberships(dbs(), TENANT, userId, 'scim', 'connection', [groupId])
      ).rejects.toBeInstanceOf(SubjectRemovedError);
      expect(rowsOf(userId)).toEqual(nothing);
    });
    it('a revocation of a deleted subject reduces only: no revision row is created', async () => {
      const userId = subjectFor('deleted');
      db.prepare(
        `INSERT INTO group_memberships (id, tenant_id, group_id, subject_id, assignment_source,
           source_ref, created_at, updated_at) VALUES ('m1', ?, ?, ?, 'manual', '', 1, 1)`
      ).run(TENANT, groupId, userId);
      await revokeGroupMembership(dbs(), TENANT, userId, { groupId, source: 'manual' });
      expect(
        db.prepare("SELECT lifecycle_state FROM group_memberships WHERE id = 'm1'").get()
      ).toEqual({ lifecycle_state: 'revoked' });
      expect(rowsOf(userId).evaluations).toBe(0);
    });
  });

  describe('H7 dynamic publication pending mark', () => {
    it.each(REFUSED)('creates no evaluation row for a subject that is %s', async (state) => {
      const userId = subjectFor(state);
      await markDynamicMembershipsStale(adapter, TENANT, userId);
      expect(rowsOf(userId)).toEqual(nothing);
    });
    it('records the pending mark of a live subject', async () => {
      await markDynamicMembershipsStale(adapter, TENANT, LIVE);
      expect(
        db
          .prepare(
            "SELECT invalidation_pending FROM dynamic_group_evaluations WHERE eval_kind = 'user_evaluation' AND eval_key = ?"
          )
          .get(LIVE)
      ).toEqual({ invalidation_pending: 1 });
    });
  });

  describe('H8 group input boundary and revision', () => {
    it('begins, writes and settles for a live subject', async () => {
      const write = vi.fn(async () => 'done');
      await expect(withGroupInputWrite(adapter, TENANT, LIVE, 'test', write)).resolves.toBe('done');
      expect(write).toHaveBeenCalledOnce();
      expect(
        db
          .prepare(
            "SELECT input_revision FROM dynamic_group_evaluations WHERE eval_kind = 'user_evaluation' AND eval_key = ?"
          )
          .get(LIVE)
      ).toEqual({ input_revision: 2 });
    });
    it.each(REFUSED)('refuses the boundary of a subject that is %s', async (state) => {
      const userId = subjectFor(state);
      const write = vi.fn(async () => 'must not run');
      await expect(
        withGroupInputWrite(adapter, TENANT, userId, 'test', write)
      ).rejects.toBeInstanceOf(SubjectRemovedError);
      expect(write).not.toHaveBeenCalled();
      expect(rowsOf(userId)).toEqual(nothing);
    });
    it.each(REFUSED)('the revision bump writes nothing for a subject that is %s', async (state) => {
      const userId = subjectFor(state);
      const bump = bumpGroupInputRevisionStatement(TENANT, userId);
      await adapter.execute(bump.sql, bump.params);
      expect(rowsOf(userId)).toEqual(nothing);
    });
    it('the settle re-insert writes nothing once the subject is being deleted', async () => {
      // A boundary begun while live; the deletion is accepted before the write settles.
      await expect(
        withGroupInputWrite(adapter, TENANT, LIVE, 'test', async () => {
          db.prepare(
            "UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE user_id = ?"
          ).run(LIVE);
          db.prepare(
            "DELETE FROM dynamic_group_evaluations WHERE eval_kind = 'user_evaluation' AND eval_key = ?"
          ).run(LIVE);
          return 'done';
        })
      ).resolves.toBe('done');
      expect(
        count(
          "SELECT count(*) n FROM dynamic_group_evaluations WHERE eval_kind = 'user_evaluation' AND eval_key = ?",
          LIVE
        )
      ).toBe(0);
    });
  });
});
