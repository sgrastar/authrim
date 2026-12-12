import { readMigrationSource } from '../../../../../test/helpers/migration-source.mjs';
import { type DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GuestLifecycleRepository } from '../guest-lifecycle';
import { sqliteAdapter } from './sqlite-core-schema';

describe('guest lifecycle conditional SQL (consolidated core schema)', () => {
  let sqlite: DatabaseSync;
  let repository: GuestLifecycleRepository;
  let otherTenant: GuestLifecycleRepository;

  beforeEach(() => {
    const store = sqliteAdapter('core');
    sqlite = store.db;
    sqlite.exec(`
      INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
        VALUES ('tenant-1', 'tenant-1', 'key:t1', 'Tenant 1', 1, 1),
               ('tenant-2', 'tenant-2', 'key:t2', 'Tenant 2', 1, 1);
      INSERT INTO identity_accounts (
        id, tenant_id, user_id, account_type, lifecycle_state, directory_publication_state,
        deleted_at, registration_state, created_at, updated_at
      ) VALUES
        ('tenant-1:guest-1', 'tenant-1', 'guest-1', 'user', 'active', 'active', NULL, 'guest', 0, 0),
        ('tenant-2:guest-1', 'tenant-2', 'guest-1', 'user', 'active', 'active', NULL, 'guest', 0, 0),
        ('tenant-1:device-1', 'tenant-1', 'device-1', 'device', 'active', 'active', NULL, 'registered', 0, 0);
    `);
    const adapter = {
      ...store.adapter,
      getType() {
        return 'sqlite' as const;
      },
    };
    repository = new GuestLifecycleRepository(adapter, 'tenant-1');
    otherTenant = new GuestLifecycleRepository(adapter, 'tenant-2');
  });
  afterEach(() => sqlite.close());

  const enrollment = {
    userId: 'guest-1',
    clientId: 'app-1',
    createdAt: 1000,
    deletionAfterDays: 1,
    policyVersion: 'v1',
  };

  it('snapshots the creation deadline and never extends it on re-enrollment', async () => {
    await repository.enroll(enrollment);
    const again = await repository.enroll({
      ...enrollment,
      createdAt: 90000,
      deletionAfterDays: 365,
    });
    expect(again).toMatchObject({ created_at: 1000, deletion_due_at: 87400, policy_version: 'v1' });
    expect(await otherTenant.get('guest-1')).toBeNull();
    await expect(repository.enroll({ ...enrollment, userId: 'device-1' })).rejects.toThrow(
      'guest_account_enrollment_failed'
    );
  });

  it.each([-1, 0, 1])(
    'admits an upgrade only strictly before proof expiry (offset %i)',
    async (offset) => {
      await repository.enroll(enrollment);
      expect(await repository.beginUpgrade('guest-1', 'upgrade-1', 2000 + offset, 2000)).toBe(
        offset < 0
      );
      expect((await repository.get('guest-1'))?.phase).toBe(offset < 0 ? 'upgrading' : 'active');
    }
  );
  it('excludes a cleaned-up proof even when admission carries a stale time snapshot', async () => {
    await repository.enroll(enrollment);
    expect(await repository.fenceExpiredProof('guest-1', 'old', 2000, 1999)).toBe(false);
    expect(await repository.fenceExpiredProof('guest-1', 'old', 2000, 2000)).toBe(true);
    expect(await repository.beginUpgrade('guest-1', 'old', 1999, 2000)).toBe(false);
    expect(await repository.beginUpgrade('guest-1', 'new', 2000, 2001)).toBe(true);
  });
  it('never selects or admits unscheduled guests for deletion', async () => {
    await repository.enroll({ ...enrollment, deletionAfterDays: null });
    expect(await repository.listDeletionCandidates(999999999)).toEqual([]);
    expect(await repository.beginDeletion('guest-1', 'delete', 999999999)).toBe(false);
  });

  it('records an explicit administrator deletion independently of retention', async () => {
    await repository.enroll({ ...enrollment, deletionAfterDays: null });
    expect(
      await repository.beginAdministrativeDeletion(
        'guest-1',
        'admin-delete-1',
        2000,
        '{"schemaVersion":1}',
        2000001
      )
    ).toBe(true);
    expect(await repository.get('guest-1')).toMatchObject({
      phase: 'deleting',
      deletion_operation_id: 'admin-delete-1',
      deletion_route_json: '{"schemaVersion":1}',
      deletion_started_at_ms: 2000001,
    });
    expect(
      await repository.beginAdministrativeDeletion(
        'guest-1',
        'admin-delete-2',
        2001,
        '{"schemaVersion":1}'
      )
    ).toBe(false);
    expect(await repository.completeDeletion('guest-1', 'admin-delete-2', 2002)).toBe(false);
    expect(await repository.completeDeletion('guest-1', 'admin-delete-1', 2002)).toBe(true);
    expect(await repository.get('guest-1')).toMatchObject({
      phase: 'deleted',
      deletion_operation_id: 'admin-delete-1',
      deleted_at: 2002,
    });
  });

  it('acquires the hold once, rejects deletion during it, and expires at its exact boundary', async () => {
    await repository.enroll(enrollment);
    expect(await repository.acquireHold('guest-1', 87400, 10)).toMatchObject({
      upgrade_hold_until: 88000,
    });
    expect(await repository.beginDeletion('guest-1', 'delete-1', 87999)).toBe(false);
    await repository.acquireHold('guest-1', 89000, 60);
    expect(await repository.get('guest-1')).toMatchObject({ upgrade_hold_until: 88000 });
    expect(await repository.beginDeletion('guest-1', 'delete-1', 88000)).toBe(true);
    expect(await repository.acquireHold('guest-1', 88001, 10)).toBeNull();
    expect(await repository.beginUpgrade('guest-1', 'upgrade-1', 88001, 88601)).toBe(false);
  });

  it('lets only one concurrent upgrade/delete claimant win', async () => {
    await repository.enroll(enrollment);
    const winners = await Promise.all([
      repository.beginUpgrade('guest-1', 'upgrade-1', 90000, 90600),
      repository.beginDeletion('guest-1', 'delete-1', 90000),
      repository.beginUpgrade('guest-1', 'upgrade-2', 90000, 90600),
    ]);
    expect(winners).toEqual([true, false, false]);
    expect(await repository.completeUpgrade('guest-1', 'upgrade-2', 90001)).toBe(false);
    expect(await repository.completeUpgrade('guest-1', 'upgrade-1', 90001)).toBe(true);
    expect(await repository.get('guest-1')).toMatchObject({
      phase: 'registered',
      deletion_due_at: null,
    });
    expect(await repository.listDeletionCandidates(999999)).toEqual([]);
  });

  it('rolls back the stored registration if lifecycle commit fails', async () => {
    await repository.enroll(enrollment);
    await repository.beginUpgrade('guest-1', 'upgrade-1', 1000, 1600);
    sqlite.exec(`CREATE TRIGGER fail_registration BEFORE UPDATE OF phase ON guest_accounts
      WHEN NEW.phase = 'registered' BEGIN SELECT RAISE(ABORT, 'commit_failed'); END;`);
    await expect(repository.completeUpgrade('guest-1', 'upgrade-1', 1001)).rejects.toThrow(
      'commit_failed'
    );
    expect(
      sqlite
        .prepare(
          'SELECT registration_state FROM identity_accounts WHERE tenant_id = ? AND user_id = ?'
        )
        .get('tenant-1', 'guest-1')
    ).toMatchObject({ registration_state: 'guest' });
    expect(await repository.get('guest-1')).toMatchObject({ phase: 'upgrading' });
    sqlite.exec('DROP TRIGGER fail_registration');
    expect(await repository.completeUpgrade('guest-1', 'upgrade-1', 1002)).toBe(true);
    expect(
      sqlite
        .prepare(
          'SELECT registration_state FROM identity_accounts WHERE tenant_id = ? AND user_id = ?'
        )
        .get('tenant-1', 'guest-1')
    ).toMatchObject({ registration_state: 'registered' });
    expect(
      sqlite
        .prepare(
          'SELECT registration_state FROM identity_accounts WHERE tenant_id = ? AND user_id = ?'
        )
        .get('tenant-2', 'guest-1')
    ).toMatchObject({ registration_state: 'guest' });
  });

  it('retains deletion ownership across retries and fences other tenants', async () => {
    await repository.enroll(enrollment);
    await otherTenant.enroll(enrollment);
    expect(await repository.beginDeletion('guest-1', 'delete-1', 90000)).toBe(true);
    expect(await repository.listDeletionCandidates(90001)).toHaveLength(1);
    expect(await repository.completeDeletion('guest-1', 'wrong', 90002)).toBe(false);
    expect(await otherTenant.completeDeletion('guest-1', 'delete-1', 90002)).toBe(false);
    expect(await repository.completeDeletion('guest-1', 'delete-1', 90002)).toBe(true);
    expect(await otherTenant.get('guest-1')).toMatchObject({ phase: 'active' });
  });

  it('applies reviewed retention only to the unchanged active revision', async () => {
    const row = await repository.enroll(enrollment);
    expect(await repository.applyRetention('guest-1', row.revision, 7, 'v2', 1001)).toBe(true);
    expect(await repository.get('guest-1')).toMatchObject({ deletion_due_at: 605800 });
    expect(await repository.applyRetention('guest-1', row.revision, 1, 'v3', 1002)).toBe(false);
    const current = await repository.get('guest-1');
    expect(await repository.applyRetention('guest-1', current!.revision, null, 'v4', 1003)).toBe(
      true
    );
    expect(await repository.listDeletionCandidates(99999999)).toEqual([]);
    await repository.beginUpgrade('guest-1', 'u1', 1004, 1604);
    expect(await repository.applyRetention('guest-1', current!.revision + 1, 1, 'v5', 1005)).toBe(
      false
    );
  });

  it('keeps 1:1 guest_accounts and core_event_outbox DDL parity across d1 and postgresql', () => {
    const d1 = readMigrationSource(
      new URL('../../../../../migrations/core/d1/', import.meta.url),
      '008_consolidate_core_schema.sql'
    );
    const pg = readMigrationSource(
      new URL('../../../../../migrations/core/postgresql/', import.meta.url),
      '008_consolidate_core_schema.sql'
    );
    for (const table of ['guest_accounts', 'core_event_outbox']) {
      expect(d1).toContain(`CREATE TABLE ${table} (`);
      expect(pg).toContain(`CREATE TABLE ${table} (`);
    }
  });
});
