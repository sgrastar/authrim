/**
 * The callers' entry to the account deletion runner (account-deletion.ts; spec S6 PR 2a §7): the
 * request is mapped onto the runner's plan (with the tombstone decided first), a refusal is
 * returned as the runner decides it, a deletion of another kind under way is
 * `deletion_in_progress`, and a failure after acceptance converges to `accepted` (the primary
 * holds the deletion; recovery finishes it). Over the real schemas (account-deletion-fixture).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { systemLifecycleAuditActor, type Env } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({ prepareTombstone: vi.fn() }));
vi.mock('../account-tombstone-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-tombstone-write')>()),
  prepareAccountTombstone: mocks.prepareTombstone,
}));

const { deleteAccount, deleteAccountAuthorizationRows } = await import('../account-deletion');
const { coreSchemaDatabase } = await import('./core-schema-sqlite');
const { deletionFixture, rowSnapshot, TENANT } = await import('./helpers/account-deletion-fixture');

const env = {} as Env;
let fixture: ReturnType<typeof deletionFixture> | null = null;

afterEach(() => {
  fixture?.close();
  fixture = null;
  vi.clearAllMocks();
});

async function seeded(userId = 'user-a') {
  fixture = deletionFixture();
  await fixture.seedAccount(userId);
  fixture.seedPersonalData(userId);
  mocks.prepareTombstone.mockResolvedValue({ emailBlindIndex: 'email-index-a', retentionDays: 45 });
  return fixture;
}

function input(
  f: ReturnType<typeof deletionFixture>,
  overrides: Partial<Parameters<typeof deleteAccount>[1]> = {}
): Parameters<typeof deleteAccount>[1] {
  return {
    tenantId: TENANT,
    userId: 'user-a',
    core: f.core.adapter,
    pii: f.pii.adapter,
    kind: 'delete',
    source: 'admin_user_delete',
    email: 'a@example.com',
    tombstone: { deletedBy: 'admin', reason: 'admin_action', metadata: { source: 'admin_api' } },
    actor: systemLifecycleAuditActor('test-admin'),
    requestedAtMs: f.now.ms,
    newRequest: true,
    ports: f.ports(),
    ...overrides,
  };
}

function lifecycle(f: ReturnType<typeof deletionFixture>, userId = 'user-a') {
  return (
    f.core.db
      .prepare('SELECT lifecycle_state FROM identity_accounts WHERE tenant_id = ? AND user_id = ?')
      .get(TENANT, userId) as { lifecycle_state: string }
  ).lifecycle_state;
}

describe('the shared account deletion', () => {
  it('runs the runner with the request: plan, tombstone decided first, result returned', async () => {
    const f = await seeded();
    const result = await deleteAccount(env, input(f));
    // The directory is not applied in the fixture: the removal stays pending (accepted).
    expect(result).toEqual(
      expect.objectContaining({
        outcome: 'accepted',
        deletionId: expect.stringMatching(/^account-delete:[0-9a-f]{32}$/) as unknown,
        retentionDays: 45,
      })
    );
    expect(mocks.prepareTombstone).toHaveBeenCalledWith(env, {
      tenantId: TENANT,
      email: 'a@example.com',
    });
    expect(lifecycle(f)).toBe('deleted');
    const tombstone = f.pii.db
      .prepare(
        `SELECT email_blind_index, deleted_by, deletion_reason, deletion_metadata_json
           FROM pii_erasure_tombstones
          WHERE tenant_id = ? AND user_id = ? AND erasure_kind = 'tombstone'`
      )
      .get(TENANT, 'user-a') as Record<string, string>;
    expect(tombstone).toEqual(
      expect.objectContaining({
        email_blind_index: 'email-index-a',
        deleted_by: 'admin',
        deletion_reason: 'admin_action',
      })
    );
    expect(JSON.parse(tombstone.deletion_metadata_json)).toEqual(
      expect.objectContaining({ source: 'admin_api' })
    );
  });

  it('returns a refusal as the runner decides it, nothing changed (a legal hold)', async () => {
    const f = await seeded();
    f.core.db
      .prepare(
        `UPDATE identity_accounts SET legal_hold_state = 'active', legal_hold_active = 1,
            active_legal_hold_id = 'hold-1' WHERE tenant_id = ? AND user_id = ?`
      )
      .run(TENANT, 'user-a');
    const before = [rowSnapshot(f.core.db), rowSnapshot(f.pii.db), rowSnapshot(f.admin.db)];
    await expect(deleteAccount(env, input(f))).resolves.toEqual(
      expect.objectContaining({ outcome: 'held' })
    );
    expect([rowSnapshot(f.core.db), rowSnapshot(f.pii.db), rowSnapshot(f.admin.db)]).toEqual(
      before
    );
  });

  it('converges a failure after acceptance to accepted (the primary holds the deletion)', async () => {
    const f = await seeded();
    const ports = f.ports({
      eraseIdentifierValues: async () => {
        throw new Error('identifier_store_down');
      },
    });
    await expect(deleteAccount(env, input(f, { ports }))).resolves.toEqual(
      expect.objectContaining({ outcome: 'accepted' })
    );
    expect(lifecycle(f)).toBe('deleting');
  });

  it('rethrows a failure before acceptance (nothing held)', async () => {
    const f = await seeded();
    const ports = f.ports({
      tenantRetentionDays: async () => {
        throw new Error('settings_down');
      },
      readKeys: async () => {
        throw new Error('keys_down');
      },
    });
    const before = rowSnapshot(f.core.db);
    await expect(deleteAccount(env, input(f, { ports }))).rejects.toThrow();
    expect(lifecycle(f)).toBe('active');
    expect(rowSnapshot(f.core.db)).toEqual(before);
  });

  it('answers deletion_in_progress for a request of another kind while one is under way', async () => {
    const f = await seeded();
    const failing = f.ports({
      eraseIdentifierValues: async () => {
        throw new Error('identifier_store_down');
      },
    });
    await expect(
      deleteAccount(
        env,
        input(f, { kind: 'anonymize', source: 'admin_user_anonymize', ports: failing })
      )
    ).resolves.toEqual(expect.objectContaining({ outcome: 'accepted' }));
    await expect(deleteAccount(env, input(f))).resolves.toEqual(
      expect.objectContaining({ outcome: 'deletion_in_progress' })
    );
  });

  it('removes the subject authorization rows on its own shard only (two account shards)', async () => {
    const shardA = coreSchemaDatabase();
    const shardB = coreSchemaDatabase();
    const seed = (db: typeof shardA.db, subject: string, tenant = 't1') => {
      db.prepare(
        `INSERT INTO role_assignments(id, tenant_id, subject_id, role_id, created_at, updated_at)
          VALUES (?, ?, ?, 'reader', 1, 1)`
      ).run(`ra-${tenant}-${subject}`, tenant, subject);
      for (const source of ['manual', 'scim', 'rule', 'dynamic', 'invitation'])
        db.prepare(
          `INSERT INTO group_memberships(id, tenant_id, group_id, subject_id, assignment_source,
            source_ref, created_at, updated_at) VALUES (?, ?, 'g', ?, ?, '', 1, 1)`
        ).run(`gm-${tenant}-${subject}-${source}`, tenant, subject, source);
    };
    seed(shardA.db, 'u1');
    seed(shardA.db, 'u2');
    seed(shardA.db, 'u1', 'other-tenant');
    seed(shardB.db, 'u3');
    const put = vi.fn(async () => undefined);
    await deleteAccountAuthorizationRows(shardA.adapter, { tenantId: 't1', userId: 'u1' }, {
      put,
    } as never);
    const count = (db: typeof shardA.db, table: string, subject: string, tenant = 't1') =>
      (
        db
          .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ? AND subject_id = ?`)
          .get(tenant, subject) as { n: number }
      ).n;
    expect(count(shardA.db, 'role_assignments', 'u1')).toBe(0);
    expect(count(shardA.db, 'group_memberships', 'u1')).toBe(0);
    expect(count(shardA.db, 'group_memberships', 'u2')).toBe(5);
    expect(count(shardA.db, 'group_memberships', 'u1', 'other-tenant')).toBe(5);
    expect(count(shardB.db, 'group_memberships', 'u3')).toBe(5);
    expect(put).toHaveBeenCalledWith('rbac:v2:subject-version:t1:u1', expect.any(String));
    // Idempotent.
    await deleteAccountAuthorizationRows(shardA.adapter, { tenantId: 't1', userId: 'u1' });
    shardA.db.close();
    shardB.db.close();
  });
});
