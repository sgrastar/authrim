import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { DatabaseAdapter } from '../../db/adapter';
import type { Env } from '../../types/env';
import { sqliteCoreFromTemplate } from '../../repositories/__tests__/sqlite-core-schema';
import {
  USER_FORCE_REVOKE_EVENT,
  USER_REEVALUATE_EVENT,
  emitEndUserCredentialLifecycleEvent,
  emitEndUserCredentialReevaluateEvent,
  enqueueEndUserCredentialForceRevoke,
  enqueueEndUserCredentialReevaluate,
  type EndUserCredentialEventDependencies,
} from '../end-user-credential-events';

const env = {} as Env;
const TENANT = 't1';

describe('end-user credential user events (real Core schema)', () => {
  let db: DatabaseSync;
  let adapter: DatabaseAdapter;
  let available = true;
  let clock = 10_000;
  let ids = 0;
  let resolveFails = false;
  let configured = true;
  let settingFails = false;

  const deps: EndUserCredentialEventDependencies = {
    async resolveMetadataAdapter() {
      if (resolveFails) throw new Error('metadata_unavailable');
      return adapter;
    },
    isAvailable: () => available,
    async isIssuanceConfigured() {
      if (settingFails) throw new Error('setting_unreadable');
      return configured;
    },
    now: () => clock,
    newId: () => `evt-${(ids += 1)}`,
  };

  const seedCredential = (id: string, user: string, status = 'active', mode = 'end_user_haip') => {
    const endUser = mode === 'end_user_haip';
    db.prepare(
      `INSERT INTO issued_credentials (internal_id, public_id, tenant_id, user_id, credential_type,
         format, claims, status, created_at, updated_at, credential_configuration_id, issuance_mode,
         wallet_client_id, wallet_instance_key_thumbprint, included_claims, claims_digest,
         claims_digest_key_generation, policy_revision, consent_id)
       VALUES (?, ?, ?, ?, 'vct', 'dc+sd-jwt', '{}', ?, 1, 1, 'AuthrimIdentityCredential', ?,
               ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `${id}-i`,
      id,
      TENANT,
      user,
      status,
      mode,
      endUser ? 'wallet' : null,
      endUser ? 'thumb' : null,
      '["given_name"]',
      endUser ? 'digest' : null,
      endUser ? 1 : null,
      1,
      endUser ? 'consent' : null
    );
  };
  const events = () =>
    db
      .prepare(
        "SELECT * FROM core_event_outbox WHERE outbox_kind = 'credential_revocation' ORDER BY id"
      )
      .all() as Array<Record<string, unknown>>;

  beforeEach(() => {
    ({ db, adapter } = sqliteCoreFromTemplate());
    available = true;
    clock = 10_000;
    ids = 0;
    resolveFails = false;
    configured = true;
    settingFails = false;
  });
  afterEach(() => db.close());

  const force = (over: Record<string, unknown> = {}) =>
    enqueueEndUserCredentialForceRevoke(
      env,
      { tenantId: TENANT, userId: 'u1', lifecycle: 'suspended', versionMs: 5_000, ...over },
      deps
    );

  describe('user.force_revoke', () => {
    it('writes nothing, and reads nothing, while end-user issuance is unavailable', async () => {
      available = false;
      resolveFails = true; // would throw if the metadata database were touched
      seedCredential('c1', 'u1');
      expect(await force()).toEqual({ enqueued: false, reason: 'unavailable' });
      expect(events()).toEqual([]);
    });

    it('writes nothing for a user without a live end-user credential', async () => {
      seedCredential('rev', 'u1', 'revoked');
      seedCredential('adm', 'u1', 'active', 'admin_haip');
      seedCredential('other', 'u2');
      expect(await force()).toEqual({ enqueued: false, reason: 'no_credential' });
      expect(events()).toEqual([]);
    });

    it('queues one event with identifiers only, for an active, suspended or pending credential', async () => {
      for (const [index, status] of ['active', 'suspended', 'pending'].entries()) {
        seedCredential(`c${index}`, `user-${status}`, status);
        expect(await force({ userId: `user-${status}` })).toEqual({
          enqueued: true,
          rearmed: false,
        });
      }
      const rows = events();
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({
        tenant_id: TENANT,
        event_type: USER_FORCE_REVOKE_EVENT,
        subject_type: 'account',
        status: 'pending',
        attempt_count: 0,
        next_attempt_at: 10_000,
        dedupe_key: 'user:user-active:life:5000:suspended',
      });
      expect(JSON.parse(rows[0].payload_json as string)).toEqual({
        tenant_id: TENANT,
        user_id: 'user-active',
        cause: 'lifecycle',
        lifecycle: 'suspended',
        version_ms: 5000,
      });
    });

    it('is a no-op on replay (same lifecycle version) and a new event for a later version', async () => {
      seedCredential('c1', 'u1');
      expect((await force()).enqueued).toBe(true);
      expect(await force()).toEqual({ enqueued: false, reason: 'already_queued' });
      expect(events()).toHaveLength(1);
      expect((await force({ versionMs: 9_000, lifecycle: 'deleted' })).enqueued).toBe(true);
      expect(events()).toHaveLength(2);
    });

    it('queues nothing for the active lifecycle (a resume revokes nothing)', async () => {
      seedCredential('c1', 'u1');
      expect(await force({ lifecycle: 'active' })).toEqual({
        enqueued: false,
        reason: 'no_credential',
      });
      expect(events()).toEqual([]);
    });

    it('queues nothing and does not throw for a tenant that never configured issuance', async () => {
      seedCredential('c1', 'u1');
      configured = false;
      expect(await force()).toEqual({ enqueued: false, reason: 'not_configured' });
      expect(events()).toEqual([]);
    });

    it('reads the setting row by default: no saved setting means not configured', async () => {
      seedCredential('c1', 'u1');
      const { isIssuanceConfigured: _omit, ...withDefault } = deps;
      expect(
        await enqueueEndUserCredentialForceRevoke(
          env,
          { tenantId: TENANT, userId: 'u1', lifecycle: 'locked', versionMs: 1 },
          withDefault
        )
      ).toEqual({ enqueued: false, reason: 'not_configured' });
    });

    it('treats a saved setting that cannot be parsed as configured', async () => {
      seedCredential('c1', 'u1');
      // The schema refuses malformed rows, so the unreadable row is served by the adapter.
      const malformed = {
        ...adapter,
        execute: adapter.execute.bind(adapter),
        queryOne: async (sql: string, params: unknown[]) =>
          sql.includes('credential_issuance_settings')
            ? { revision: 'x', document_json: '{}', updated_at: 1, updated_by: null }
            : adapter.queryOne(sql, params),
      } as unknown as DatabaseAdapter;
      const { isIssuanceConfigured: _omit, ...withDefault } = deps;
      expect(
        (
          await enqueueEndUserCredentialForceRevoke(
            env,
            { tenantId: TENANT, userId: 'u1', lifecycle: 'locked', versionMs: 1 },
            { ...withDefault, resolveMetadataAdapter: async () => malformed }
          )
        ).enqueued
      ).toBe(true);
    });

    it('does not throw when it cannot be told whether the tenant uses issuance', async () => {
      seedCredential('c1', 'u1');
      resolveFails = true;
      expect(await force()).toEqual({ enqueued: false, reason: 'setting_unreadable' });
      resolveFails = false;
      settingFails = true;
      await expect(
        emitEndUserCredentialLifecycleEvent(
          env,
          { tenantId: TENANT, userId: 'u1', lifecycle: 'suspended', versionMs: 1 },
          deps
        )
      ).resolves.toEqual({ enqueued: false, reason: 'setting_unreadable' });
      expect(events()).toEqual([]);
      settingFails = false;
      expect((await force()).enqueued).toBe(true); // a later transition queues
    });

    it('throws for a configured tenant whose credentials cannot be looked up, so the caller retries', async () => {
      seedCredential('c1', 'u1');
      const failing = {
        ...adapter,
        execute: adapter.execute.bind(adapter),
        queryOne: async () => {
          throw new Error('read_failed');
        },
      } as unknown as DatabaseAdapter;
      await expect(
        enqueueEndUserCredentialForceRevoke(
          env,
          { tenantId: TENANT, userId: 'u1', lifecycle: 'locked', versionMs: 1 },
          { ...deps, resolveMetadataAdapter: async () => failing }
        )
      ).rejects.toThrow('read_failed');
      expect((await force()).enqueued).toBe(true); // the retry
    });

    it('throws when the event cannot be written', async () => {
      seedCredential('c1', 'u1');
      const failing = {
        ...adapter,
        queryOne: adapter.queryOne.bind(adapter),
        execute: async () => {
          throw new Error('write_failed');
        },
      } as unknown as DatabaseAdapter;
      await expect(
        enqueueEndUserCredentialForceRevoke(
          env,
          { tenantId: TENANT, userId: 'u1', lifecycle: 'locked', versionMs: 1 },
          { ...deps, resolveMetadataAdapter: async () => failing }
        )
      ).rejects.toThrow('write_failed');
    });
  });

  describe('user.reevaluate', () => {
    const reeval = () =>
      enqueueEndUserCredentialReevaluate(
        env,
        { tenantId: TENANT, userId: 'u1', cause: 'role' },
        deps
      );

    it('writes nothing while unavailable or without a credential', async () => {
      available = false;
      seedCredential('c1', 'u1');
      expect(await reeval()).toEqual({ enqueued: false, reason: 'unavailable' });
      available = true;
      expect(
        await enqueueEndUserCredentialReevaluate(
          env,
          { tenantId: TENANT, userId: 'nobody', cause: 'attribute' },
          deps
        )
      ).toEqual({ enqueued: false, reason: 'no_credential' });
      expect(events()).toEqual([]);
    });

    it('makes a burst inside one 5-minute bucket one event, and the next bucket another', async () => {
      seedCredential('c1', 'u1');
      expect((await reeval()).enqueued).toBe(true);
      expect(await reeval()).toEqual({ enqueued: false, reason: 'already_queued' });
      expect(events()).toHaveLength(1);
      expect(events()[0]).toMatchObject({ event_type: USER_REEVALUATE_EVENT });
      expect(JSON.parse(events()[0].payload_json as string)).toEqual({
        tenant_id: TENANT,
        user_id: 'u1',
        cause: 'role',
      });
      clock += 300;
      expect((await reeval()).enqueued).toBe(true);
      expect(events()).toHaveLength(2);
    });

    it('queues a change that lands after the bucket event already succeeded, not one still waiting', async () => {
      seedCredential('c1', 'u1');
      await reeval();
      // Fresh pending (nothing started): the event will see the change.
      expect(await reeval()).toEqual({ enqueued: false, reason: 'already_queued' });
      db.prepare("UPDATE core_event_outbox SET status = 'leased'").run();
      // (a leased event gets a follow-up: see the next test)
      db.prepare("DELETE FROM core_event_outbox WHERE dedupe_key LIKE '%:next'").run();
      await reeval();
      db.prepare("DELETE FROM core_event_outbox WHERE dedupe_key LIKE '%:next'").run();
      // Succeeded: queued again, with its attempts reset.
      db.prepare(
        "UPDATE core_event_outbox SET status = 'succeeded', completed_at = 10001, attempt_count = 1"
      ).run();
      clock += 5;
      expect(await reeval()).toEqual({ enqueued: true, rearmed: true });
      expect(events()).toHaveLength(1);
      expect(events()[0]).toMatchObject({
        status: 'pending',
        attempt_count: 0,
        completed_at: null,
        next_attempt_at: 10_005,
      });
    });

    it('a change while the bucket event is leased or has progress queues one follow-up, at most one', async () => {
      seedCredential('c1', 'u1');
      await reeval();
      db.prepare("UPDATE core_event_outbox SET status = 'leased', attempt_count = 1").run();
      expect(await reeval()).toEqual({ enqueued: true, rearmed: false });
      expect(events()).toHaveLength(2);
      expect(events().map((e) => e.dedupe_key)).toEqual([
        `user:u1:reeval:${Math.floor(10_000 / 300)}`,
        `user:u1:reeval:${Math.floor(10_000 / 300)}:next`,
      ]);
      // Further changes: the follow-up has not started, it will see them.
      expect(await reeval()).toEqual({ enqueued: false, reason: 'already_queued' });
      expect(events()).toHaveLength(2);
      // The follow-up succeeded: queued again, still two rows.
      db.prepare(
        "UPDATE core_event_outbox SET status = 'succeeded' WHERE dedupe_key LIKE '%:next'"
      ).run();
      expect(await reeval()).toEqual({ enqueued: true, rearmed: true });
      expect(events()).toHaveLength(2);
    });

    it('a pending event with a cursor (progress) also gets a follow-up', async () => {
      seedCredential('c1', 'u1');
      await reeval();
      db.prepare('UPDATE core_event_outbox SET metadata_json = \'{"cursor":"c0"}\'').run();
      expect((await reeval()).enqueued).toBe(true);
      expect(events()).toHaveLength(2);
    });

    it('never throws into a write path: a failure is swallowed, the daily re-check covers it', async () => {
      seedCredential('c1', 'u1');
      resolveFails = true;
      await expect(
        emitEndUserCredentialReevaluateEvent(
          env,
          { tenantId: TENANT, userId: 'u1', cause: 'attribute' },
          deps
        )
      ).resolves.toBeUndefined();
      expect(events()).toEqual([]);
    });
  });

  it('does not use the clock of the wall: dedupe keys come from the injected time', async () => {
    seedCredential('c1', 'u1');
    const spy = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      await enqueueEndUserCredentialReevaluate(
        env,
        { tenantId: TENANT, userId: 'u1', cause: 'role' },
        deps
      );
    } finally {
      spy.mockRestore();
    }
    expect(events()[0].dedupe_key).toBe(`user:u1:reeval:${Math.floor(10_000 / 300)}`);
  });
});
