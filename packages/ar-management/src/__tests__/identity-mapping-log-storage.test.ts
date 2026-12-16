import { afterEach, describe, expect, it, vi } from 'vitest';
import { logProducerFixture } from '../../../../test/helpers/log-iceberg-producer-fixture.mjs';
import { IdentityMappingControlPlaneRepository } from '../identity-mapping-control-plane';
import type { Env } from '@authrim/ar-lib-core';
import { openCoreStore, seedSubjectAccount } from './helpers/core-schema-sqlite';
const close: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  close.splice(0).forEach((f) => f());
});
async function fixture(mode: 'scheduled' | 'pipeline') {
  const f = await logProducerFixture(mode, { separateAdmin: true });
  close.push(f.close);
  f.db
    .exec(`INSERT INTO identity_subjects(id,tenant_id,subject_type,lifecycle_state,created_at,updated_at) VALUES('subject','tenant-a','person','active',1,1);
 INSERT INTO "groups"(id,tenant_id,group_key,display_name,lifecycle_state,created_at,updated_at) VALUES('group','tenant-a','group','Group','active',1,1);`);
  // Memberships are on the subject's account database, another database than tenant Core.
  const shard = openCoreStore('tenant-a');
  close.push(() => shard.db.close());
  // K3: memberships are written only for a subject with a live Core row on its shard.
  seedSubjectAccount(shard.db, 'tenant-a', 'subject');
  const repo = new IdentityMappingControlPlaneRepository(
    f.adminAdapter,
    () => f.now,
    f.adapter,
    undefined,
    f.env as Env,
    f.publicationSource,
    null,
    async (_tenantId, id) => {
      const subjectId =
        id.subjectId ??
        (
          await shard.adapter.queryOne<{ user_id: string }>(
            'SELECT user_id FROM identity_accounts WHERE id=?',
            [id.accountId]
          )
        )?.user_id;
      return subjectId
        ? { subjectId, accountId: id.accountId ?? `account:${subjectId}`, account: shard.adapter }
        : null;
    }
  );
  const rule = await repo.createProvisioningAssignmentRule('tenant-a', {
    ruleType: 'event',
    targetType: 'group',
    targetId: 'group',
    condition: { eventTypes: ['jit'] },
  });
  return { ...f, repo, rule, shard: shard.db as unknown as typeof f.db };
}
const input = { eventType: 'jit', subjectId: 'subject' } as const;
describe.each(['scheduled', 'pipeline'] as const)('Mapping producer storage (%s)', (mode) => {
  it('resolves an account-only provisioning input to the routable subject and keeps its rule ID', async () => {
    const f = await fixture(mode);
    f.shard
      .exec(`INSERT INTO identity_accounts(id,tenant_id,account_type,user_id,created_at,updated_at)
      VALUES('account:one','tenant-a','user','routable-user',1,1)`);
    await f.repo.evaluateProvisioningAssignmentRule('tenant-a', f.rule.id, {
      eventType: 'jit',
      accountId: 'account:one',
    });
    expect(
      f.shard.prepare('SELECT subject_id,assignment_source,source_ref FROM group_memberships').get()
    ).toEqual({
      subject_id: 'routable-user',
      assignment_source: 'rule',
      source_ref: f.rule.id,
    });
  });

  it('commits the membership on the account database and ownership in tenant Core with only its browsing log in Admin', async () => {
    const f = await fixture(mode);
    await expect(
      f.repo.evaluateProvisioningAssignmentRule('tenant-a', f.rule.id, input)
    ).resolves.toMatchObject({ outcome: 'assigned' });
    expect(
      f.shard.prepare('SELECT lifecycle_state FROM group_memberships').get()?.lifecycle_state
    ).toBe('active');
    expect(f.db.prepare('SELECT count(*) n FROM group_memberships').get()?.n).toBe(0);
    expect(
      f.db
        .prepare(
          "SELECT count(*) n FROM role_assignments WHERE scope_type='provisioning_ownership'"
        )
        .get()?.n
    ).toBe(1);
    expect(
      f.db
        .prepare(
          "SELECT count(*) n FROM core_audit_events WHERE event_category='provisioning_assignment'"
        )
        .get()?.n
    ).toBe(0);
    expect(
      f.adminDb.prepare("SELECT name FROM sqlite_master WHERE name='group_memberships'").get()
    ).toBeUndefined();
    expect(await f.rows('core.core_audit_events')).toEqual([
      expect.objectContaining({
        event_category: 'provisioning_assignment',
        result: 'assigned',
        subject_id: 'subject',
        payload_json: expect.stringContaining(f.rule.id) as unknown,
      }),
    ]);
    if (mode === 'pipeline')
      expect(f.adminDb.prepare('SELECT count(*) n FROM log_iceberg_records').get()?.n).toBe(0);
  });
  it('keeps failed business batches and losing rule predicates unpublished', async () => {
    const f = await fixture(mode);
    f.db.exec(
      "CREATE TRIGGER fail_ownership BEFORE INSERT ON role_assignments WHEN NEW.scope_type='provisioning_ownership' BEGIN SELECT RAISE(ABORT,'ownership failed'); END"
    );
    await expect(
      f.repo.evaluateProvisioningAssignmentRule('tenant-a', f.rule.id, input)
    ).rejects.toThrow('ownership failed');
    // The membership written first is taken back when the ownership batch fails.
    expect(
      f.shard
        .prepare("SELECT count(*) n FROM group_memberships WHERE lifecycle_state='active'")
        .get()?.n
    ).toBe(0);
    expect(await f.rows('core.core_audit_events')).toHaveLength(0);
    f.db.exec('DROP TRIGGER fail_ownership');
    const writer = f.env.LOG_ARCHIVE_WRITER!;
    const original = writer.prepareCorePublication.bind(writer);
    vi.spyOn(writer, 'prepareCorePublication').mockImplementationOnce(async (request) => {
      await original(request);
      f.db
        .prepare("UPDATE role_assignment_rules SET lifecycle_state='retired' WHERE id=?")
        .run(f.rule.id);
    });
    await expect(
      f.repo.evaluateProvisioningAssignmentRule('tenant-a', f.rule.id, input)
    ).rejects.toThrow('business state changed');
    expect(
      f.shard
        .prepare("SELECT count(*) n FROM group_memberships WHERE lifecycle_state='active'")
        .get()?.n
    ).toBe(0);
    expect(f.shard.prepare('SELECT count(*) n FROM group_memberships').get()?.n).toBe(1);
    expect(await f.rows('core.core_audit_events')).toHaveLength(0);
  });
  it('retains source commit after a dispatch failure and publishes through metadata-only recovery', async () => {
    const f = await fixture(mode);
    const writer = f.env.LOG_ARCHIVE_WRITER!;
    vi.spyOn(writer, 'publishCorePublication').mockRejectedValueOnce(new Error('response lost'));
    await expect(
      f.repo.evaluateProvisioningAssignmentRule('tenant-a', f.rule.id, input)
    ).rejects.toThrow('response lost');
    expect(
      f.shard
        .prepare("SELECT count(*) n FROM group_memberships WHERE lifecycle_state='active'")
        .get()?.n
    ).toBe(1);
    expect(await f.rows('core.core_audit_events')).toHaveLength(0);
    const pub = f.db
      .prepare("SELECT id FROM core_audit_events WHERE iceberg_state='committed'")
      .get();
    await writer.publishCorePublication({ tenantId: 'tenant-a', publicationId: String(pub?.id) });
    expect(await f.rows('core.core_audit_events')).toHaveLength(1);
  });
  it('records dry runs without granting and commits source-owned revocation with its audit', async () => {
    const f = await fixture(mode);
    await f.repo.evaluateProvisioningAssignmentRule('tenant-a', f.rule.id, {
      ...input,
      dryRun: true,
    });
    expect(f.shard.prepare('SELECT count(*) n FROM group_memberships').get()?.n).toBe(0);
    await f.repo.evaluateProvisioningAssignmentRule('tenant-a', f.rule.id, input);
    const membership = f.shard.prepare('SELECT id FROM group_memberships').get() as
      | { id: string }
      | undefined;
    f.db.exec(
      "UPDATE role_assignments SET revoke_policy='auto' WHERE scope_type='provisioning_ownership'"
    );
    const signal = {
      sourceType: 'scim',
      sourceId: 'source',
      sourceEventId: 'remote-event',
      signalType: 'scim_group_removed' as const,
      targetType: 'group_membership' as const,
      targetId: String(membership?.id),
      subjectId: 'subject',
    };
    await expect(f.repo.recordExternalLifecycleSignal('tenant-a', signal)).resolves.toMatchObject({
      decision: 'revoke',
    });
    expect(
      f.shard.prepare('SELECT lifecycle_state FROM group_memberships').get()?.lifecycle_state
    ).toBe('revoked');
    expect(
      f.db
        .prepare(
          "SELECT subject_id FROM external_lifecycle_signals WHERE record_kind='signal_event'"
        )
        .get()?.subject_id
    ).toBe('subject');
    expect(
      f.db
        .prepare(
          "SELECT processing_state FROM external_lifecycle_signals WHERE record_kind='signal_event'"
        )
        .get()?.processing_state
    ).toBe('processed');
    expect(
      f.db
        .prepare(
          "SELECT count(*) n FROM core_audit_events WHERE event_category='provisioning_revocation'"
        )
        .get()?.n
    ).toBe(0);
    expect(
      (await f.rows('core.core_audit_events')).filter(
        (r) => r.event_category === 'provisioning_revocation'
      )
    ).toEqual([expect.objectContaining({ result: 'revoke', resource_id: membership?.id })]);
    await expect(f.repo.recordExternalLifecycleSignal('tenant-a', signal)).resolves.toMatchObject({
      idempotent: true,
    });
    expect(
      (await f.rows('core.core_audit_events')).filter(
        (r) => r.event_category === 'provisioning_revocation'
      )
    ).toHaveLength(1);
  });
  it('refuses an ownership change made while the log body is prepared', async () => {
    const f = await fixture(mode);
    await f.repo.evaluateProvisioningAssignmentRule('tenant-a', f.rule.id, input);
    const membership = f.shard.prepare('SELECT id FROM group_memberships').get() as
      | { id: string }
      | undefined;
    f.db.exec(
      "UPDATE role_assignments SET revoke_policy='auto' WHERE scope_type='provisioning_ownership'"
    );
    const writer = f.env.LOG_ARCHIVE_WRITER!,
      original = writer.prepareCorePublication.bind(writer);
    vi.spyOn(writer, 'prepareCorePublication').mockImplementationOnce(async (request) => {
      await original(request);
      f.db.exec(
        "UPDATE role_assignments SET ownership_policy='manual',updated_at=updated_at+1 WHERE scope_type='provisioning_ownership'"
      );
    });
    await expect(
      f.repo.recordExternalLifecycleSignal('tenant-a', {
        sourceType: 'scim',
        sourceId: 'source',
        sourceEventId: 'remote-event',
        signalType: 'scim_group_removed',
        targetType: 'group_membership',
        targetId: String(membership?.id),
        subjectId: 'subject',
      })
    ).rejects.toThrow('business state changed');
    // The decision is committed before the membership is revoked: a refused one revokes nothing.
    expect(
      f.shard.prepare('SELECT lifecycle_state FROM group_memberships').get()?.lifecycle_state
    ).toBe('active');
    expect(
      f.db
        .prepare(
          "SELECT count(*) n FROM external_lifecycle_signals WHERE record_kind='signal_event'"
        )
        .get()?.n
    ).toBe(0);
    expect(
      (await f.rows('core.core_audit_events')).filter(
        (r) => r.event_category === 'provisioning_revocation'
      )
    ).toHaveLength(0);
  });
  it('commits Admin key mutations and encrypted audit in the same actual SQL batch', async () => {
    const f = await fixture(mode);
    const created = await f.repo.createKeyRegistry('tenant-a', {
      keyPurpose: 'test',
      scope: { tenant: true },
      algorithm: 'A256GCM',
      backendType: 'external_kms',
      materialRef: 'kms://test/key',
    });
    expect(
      f.adminDb
        .prepare("SELECT count(*) n FROM secret_key_vault WHERE vault_domain='key_registry'")
        .get()?.n
    ).toBe(1);
    expect(
      f.adminDb.prepare("SELECT name FROM sqlite_master WHERE name='key_access_events'").get()
    ).toBeUndefined();
    expect(await f.rows('admin.key_access_events')).toEqual([
      expect.objectContaining({ key_registry_id: created.id, access_type: 'registry.create' }),
    ]);
    const batch = f.adminAdapter.batch.bind(f.adminAdapter);
    vi.spyOn(f.adminAdapter, 'batch').mockImplementationOnce(async (statements) =>
      batch([...statements, { sql: 'INSERT INTO missing_table VALUES(1)', params: [] }])
    );
    await expect(
      f.repo.createKeyRegistry('tenant-a', {
        keyPurpose: 'other',
        scope: { tenant: true },
        algorithm: 'A256GCM',
        backendType: 'external_kms',
        materialRef: 'kms://test/key2',
      })
    ).rejects.toThrow('missing_table');
    expect(
      f.adminDb
        .prepare("SELECT count(*) n FROM secret_key_vault WHERE vault_domain='key_registry'")
        .get()?.n
    ).toBe(1);
    expect(await f.rows('admin.key_access_events')).toHaveLength(1);
  });
});
