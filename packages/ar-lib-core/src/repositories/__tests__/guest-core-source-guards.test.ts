import { afterEach, describe, expect, it } from 'vitest';
import {
  GuestLifecycleRepository,
  parseGuestDevicesJson,
  parseTotpBackupCodesJson,
} from '../guest-lifecycle';
import { CanonicalIdentityRepository } from '../identity/canonical-identity';
import { createAccountLegalHold } from '../../db/account-governance-mutations';
import { sqliteAdapter } from './sqlite-core-schema';
import { guestDeletionReceiptFixture } from '../../services/__tests__/guest-deletion-receipt-fixture';
import { guestErasureBoundaryId } from '../../services/guest-deletion-receipt';
import {
  createGuestDeletionProgress,
  type GuestDeletionProgress,
} from '../../services/guest-deletion-progress';

const stores: ReturnType<typeof sqliteAdapter>[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.db.close()));

async function fixture() {
  const store = sqliteAdapter();
  stores.push(store);
  store.db.exec('PRAGMA foreign_keys=ON');
  const route = guestDeletionReceiptFixture();
  store.db
    .prepare(
      'INSERT INTO tenants(id,tenant_code,tenant_key,name,created_at,updated_at) VALUES(?,?,?,?,1,1)'
    )
    .run(route.tenantId, route.tenantId, 'key-guard', 'Fixture');
  store.db
    .prepare(
      `INSERT INTO identity_accounts(id,tenant_id,account_type,lifecycle_state,user_id,registration_state,directory_publication_state,account_route_generation,created_at,updated_at)
       VALUES(?,?,'user','active',?,'guest','active',1,1,1)`
    )
    .run(route.accountId, route.tenantId, route.userId);
  store.db
    .prepare(
      `INSERT INTO guest_accounts(tenant_id,user_id,client_id,created_at,deletion_due_at,policy_version,primary_device_id,primary_resume_credential_hash,devices_json,updated_at)
       VALUES(?,?,?,1,100,'policy:1','device-1',?,?,1)`
    )
    .run(
      route.tenantId,
      route.userId,
      'app',
      'ab'.repeat(32),
      JSON.stringify([
        {
          id: 'device-1',
          resume_credential_hash: 'ab'.repeat(32),
          expires_at: null,
          created_at: 1,
          last_used_at: 1,
          is_active: 1,
        },
      ])
    );
  const adapter = { ...store.adapter, getType: () => 'd1' as const };
  const repository = new GuestLifecycleRepository(adapter, route.tenantId);
  const passkey = (id: string, credential = id, userId = route.userId) =>
    store.db
      .prepare(
        'INSERT INTO passkeys(id,tenant_id,user_id,credential_id,public_key,counter,created_at) VALUES(?,?,?,?,?,0,1)'
      )
      .run(id, route.tenantId, userId, credential, 'fixture-key');
  passkey('key-1');
  passkey('key-2');
  store.db
    .prepare(
      'INSERT INTO totp_credentials(id,tenant_id,user_id,secret_encrypted,backup_codes_json,created_at) VALUES(?,?,?,?,?,1)'
    )
    .run(
      'totp-1',
      route.tenantId,
      route.userId,
      'fixture-secret',
      JSON.stringify([
        {
          id: 'backup-1',
          code_hash: 'fixture-hash',
          code_prefix: 'fixture',
          created_at: 1,
          used_at: null,
        },
      ])
    );
  await repository.admitDeletion({
    userId: route.userId,
    accountId: route.accountId,
    operationId: route.operationId,
    routeJson: JSON.stringify(route),
    expectedRevision: 1,
    accountRouteGeneration: 1,
    now: 2000,
    startedAtMs: 2000000,
    origin: 'admin',
    task: {
      auditId: route.completionAuditId,
      actorUserId: 'fixture-admin',
      ipAddress: 'fixture',
      userAgent: 'fixture',
      metadataJson: '{}',
      createdAt: 2000,
    },
  });
  const started = {
    ...route,
    execution: {
      phase: 'erasure_started' as const,
      boundaryId: await guestErasureBoundaryId(route.operationId),
      erasureStartedAtMs: 2000001,
    },
  };
  const start = () =>
    repository.confirmErasureStart({
      userId: route.userId,
      accountId: route.accountId,
      operationId: route.operationId,
      expectedRevision: 2,
      acceptedRouteJson: JSON.stringify(route),
      erasureStartedRouteJson: JSON.stringify(started),
      accountRouteGeneration: 1,
      now: 2001,
    });
  const progress: GuestDeletionProgress = {
    ...(await createGuestDeletionProgress(started, [1])),
    stage: 'drain_passkeys',
  };
  const save = (json: string) =>
    store.db
      .prepare(
        "UPDATE core_event_outbox SET metadata_json=? WHERE id=? AND outbox_kind='guest_deletion_audit'"
      )
      .run(json, route.completionAuditId);
  const readEpoch = () =>
    (
      store.db
        .prepare(
          "SELECT epoch_or_version FROM core_coordination_state WHERE scope_id='__shard__' AND namespace='guest_mutation_epoch' AND state_key='singleton'"
        )
        .get() as { epoch_or_version: number } | undefined
    )?.epoch_or_version ?? null;
  return {
    ...store,
    adapter,
    repository,
    route,
    started,
    start,
    progress,
    save,
    passkey,
    readEpoch,
  };
}

describe('same-Core Guest trigger-free CAS fencing and coordination epoch guards', () => {
  it('operates with zero triggers and zero views while advancing guest_mutation_epoch monotonically', async () => {
    const f = await fixture();
    expect(
      f.db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('trigger', 'view')").all()
    ).toEqual([]);
    const afterAdmit = f.readEpoch();
    expect(afterAdmit).toBe(1);
    await f.start();
    expect(f.readEpoch()).toBe(2);
  });

  it('fails closed when the guest_mutation_epoch row in core_coordination_state is missing', async () => {
    const f = await fixture();
    f.db.exec(
      "DELETE FROM core_coordination_state WHERE scope_id='__shard__' AND namespace='guest_mutation_epoch' AND state_key='singleton'"
    );
    await expect(f.start()).rejects.toThrow('guest_core_admission_unavailable');
  });

  it('fences upgrade, retention, and non-deletion canonical updates once deletion is admitted and started', async () => {
    const f = await fixture();
    expect(await f.repository.beginUpgrade(f.route.userId, 'late-up', 2005, 2605)).toBe(false);
    expect(await f.repository.acquireHold(f.route.userId, 2005, 10)).toBeNull();
    expect(await f.repository.applyRetention(f.route.userId, 2, 7, 'v2', 2005)).toBe(false);

    await f.start();
    const canonical = new CanonicalIdentityRepository(f.adapter, f.route.tenantId);
    expect(
      await canonical.updateAccountRuntimeFields(f.route.accountId, {
        lifecycleState: 'active',
        displayLabel: 'resurrected',
      })
    ).toBe(false);
    await createAccountLegalHold(f.adapter, {
      tenantId: f.route.tenantId,
      accountId: f.route.accountId,
      holdId: 'late-hold',
      eventId: 'late-hold-ev',
      operationId: 'late-hold-op',
      actor: 'admin',
      reasonCode: 'litigation',
      caseReference: null,
      expiresAt: null,
      now: 2006,
    });
    expect(f.db.prepare('SELECT * FROM legal_holds').all()).toEqual([]);
    expect(
      f.db
        .prepare('SELECT lifecycle_state FROM identity_accounts WHERE id=?')
        .get(f.route.accountId)
    ).toEqual({ lifecycle_state: 'deleting' });
  });

  it('requires started receipt, matching operation, allowed stage, and exact CAS progress before draining any source', async () => {
    const f = await fixture();
    const nextProgress = JSON.stringify({
      ...f.progress,
      revision: f.progress.revision + 2,
      cursor: 'key-1',
      highWater: 'key-1',
    });
    f.save(JSON.stringify(f.progress));

    // Before confirmErasureStart, passing the accepted route receipt is rejected.
    await expect(
      f.repository.drainCorePage({
        routeJson: JSON.stringify(f.route),
        userId: f.route.userId,
        expectedProgressJson: JSON.stringify(f.progress),
        nextProgressJson: nextProgress,
        table: 'passkeys',
        ids: ['key-1'],
      })
    ).rejects.toThrow('guest_deletion_source_unverified');
    expect(f.db.prepare('SELECT count(*) AS n FROM passkeys').get()).toEqual({ n: 2 });

    await f.start();

    // Wrong stage in stored progress prevents draining passkeys.
    f.save(JSON.stringify({ ...f.progress, stage: 'capture_email' }));
    expect(
      await f.repository.drainCorePage({
        routeJson: JSON.stringify(f.started),
        userId: f.route.userId,
        expectedProgressJson: JSON.stringify(f.progress),
        nextProgressJson: nextProgress,
        table: 'passkeys',
        ids: ['key-1'],
      })
    ).toBe(false);
    expect(f.db.prepare('SELECT count(*) AS n FROM passkeys').get()).toEqual({ n: 2 });

    // Foreign operation_id on core_event_outbox fails closed.
    f.save(JSON.stringify(f.progress));
    f.db
      .prepare(
        "UPDATE core_event_outbox SET operation_id='foreign-operation' WHERE id=? AND outbox_kind='guest_deletion_audit'"
      )
      .run(f.route.completionAuditId);
    await expect(
      f.repository.drainCorePage({
        routeJson: JSON.stringify(f.started),
        userId: f.route.userId,
        expectedProgressJson: JSON.stringify(f.progress),
        nextProgressJson: nextProgress,
        table: 'passkeys',
        ids: ['key-1'],
      })
    ).rejects.toThrow('guest_deletion_source_unverified');
    expect(f.db.prepare('SELECT count(*) AS n FROM passkeys').get()).toEqual({ n: 2 });
  });

  it('drains only the exact requested IDs across passkeys, guest_accounts.devices_json, and totp_credentials.backup_codes_json and clears corePermit atomically', async () => {
    const f = await fixture();
    await f.start();

    // Drain only key-1; key-2 remains intact.
    f.save(JSON.stringify(f.progress));
    const afterKey1 = {
      ...f.progress,
      revision: f.progress.revision + 2,
      cursor: 'key-1',
      highWater: 'key-1',
    };
    expect(
      await f.repository.drainCorePage({
        routeJson: JSON.stringify(f.started),
        userId: f.route.userId,
        expectedProgressJson: JSON.stringify(f.progress),
        nextProgressJson: JSON.stringify(afterKey1),
        table: 'passkeys',
        ids: ['key-1'],
      })
    ).toBe(true);
    expect(f.db.prepare('SELECT id FROM passkeys ORDER BY id').all()).toEqual([{ id: 'key-2' }]);

    // Drain guest_devices (inside guest_accounts.devices_json).
    const devProgress: GuestDeletionProgress = { ...afterKey1, stage: 'drain_guest_devices' };
    f.save(JSON.stringify(devProgress));
    const afterDev = {
      ...devProgress,
      revision: devProgress.revision + 2,
      cursor: 'device-1',
      highWater: 'device-1',
    };
    expect(
      await f.repository.drainCorePage({
        routeJson: JSON.stringify(f.started),
        userId: f.route.userId,
        expectedProgressJson: JSON.stringify(devProgress),
        nextProgressJson: JSON.stringify(afterDev),
        table: 'guest_devices',
        ids: ['device-1'],
      })
    ).toBe(true);
    const guestRow = f.db
      .prepare(
        'SELECT primary_device_id, primary_resume_credential_hash, devices_json FROM guest_accounts'
      )
      .get() as {
      primary_device_id: string | null;
      primary_resume_credential_hash: string | null;
      devices_json: string;
    };
    expect(guestRow.primary_device_id).toBeNull();
    expect(guestRow.primary_resume_credential_hash).toBeNull();
    expect(parseGuestDevicesJson(guestRow.devices_json)).toEqual([]);

    // Drain totp_backup_codes (inside totp_credentials.backup_codes_json).
    const backupProgress: GuestDeletionProgress = { ...afterDev, stage: 'drain_totp_backup_codes' };
    f.save(JSON.stringify(backupProgress));
    const afterBackup = {
      ...backupProgress,
      revision: backupProgress.revision + 2,
      cursor: 'backup-1',
      highWater: 'backup-1',
    };
    expect(
      await f.repository.drainCorePage({
        routeJson: JSON.stringify(f.started),
        userId: f.route.userId,
        expectedProgressJson: JSON.stringify(backupProgress),
        nextProgressJson: JSON.stringify(afterBackup),
        table: 'totp_backup_codes',
        ids: ['backup-1'],
      })
    ).toBe(true);
    const totpRow = f.db
      .prepare('SELECT backup_codes_json FROM totp_credentials WHERE id=?')
      .get('totp-1') as { backup_codes_json: string };
    expect(parseTotpBackupCodesJson(totpRow.backup_codes_json)).toEqual([]);

    const storedMeta = f.db
      .prepare(
        "SELECT metadata_json FROM core_event_outbox WHERE id=? AND outbox_kind='guest_deletion_audit'"
      )
      .get(f.route.completionAuditId) as { metadata_json: string };
    expect(storedMeta.metadata_json).not.toContain('"corePermit":{');
  });

  it('rejects receipt pin mutations and boundary rollback in confirmErasureStart', async () => {
    const f = await fixture();
    const tamperedStarted = {
      ...f.started,
      piiPin: { ...f.started.piiPin, assignmentGeneration: 2 },
    };
    await expect(
      f.repository.confirmErasureStart({
        userId: f.route.userId,
        accountId: f.route.accountId,
        operationId: f.route.operationId,
        expectedRevision: 2,
        acceptedRouteJson: JSON.stringify(f.route),
        erasureStartedRouteJson: JSON.stringify(tamperedStarted),
        accountRouteGeneration: 1,
        now: 2001,
      })
    ).rejects.toThrow('guest_deletion_boundary_invalid');
  });
});
