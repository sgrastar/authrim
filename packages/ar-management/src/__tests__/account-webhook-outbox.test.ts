import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLiteDatabase, type SQLInputValue } from './test-sqlite';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountRegistrationState,
  DatabaseAdapter,
  Env,
  EventPublishPayload,
  EventPublishOptions,
  PreparedStatement,
} from '@authrim/ar-lib-core';
import {
  CanonicalIdentityRepository,
  checkSystemEventDetails,
  deleteUserCustomFieldValue,
  GuestLifecycleRepository,
  upsertUserCustomFieldValue,
  transitionCanonicalAccountDeletion,
  buildCoreAccountWebhookOutboxInsert,
} from '@authrim/ar-lib-core';
import {
  DROP_BATCH_PER_SHARD,
  type DroppedOutboxSystemEvent,
  processAccountWebhookOutbox,
  processScheduledAccountWebhookOutbox,
} from '../account-webhook-outbox';

let db: SQLiteDatabase;
let adapter: DatabaseAdapter;
const log = { warn: vi.fn() };
const now = 2_000_000_000_000;
const payloads: Array<{ payload: EventPublishPayload; options: EventPublishOptions }> = [];
const publish = vi.fn(async (payload: EventPublishPayload, options: EventPublishOptions) => {
  payloads.push({ payload, options });
  return true;
});
const targets = () => [{ tenantId: 't', adapters: [{ adapter, bindingRef: 'shard-1' }] }];
const run = (ready = true) =>
  processAccountWebhookOutbox({} as Env, targets(), log, {
    now: () => now,
    publisher: async () => publish,
    deletionReady: async () => ready,
  });
let sequence = 0;
function emitWebhook(input: {
  id?: string;
  tenantId?: string;
  userId?: string;
  eventType: string;
  registrationState?: AccountRegistrationState;
  previousRegistrationState?: AccountRegistrationState | null;
  changedField?: string | null;
  occurredAt?: number;
}) {
  sequence += 1;
  const stmt = buildCoreAccountWebhookOutboxInsert({
    id: input.id,
    tenantId: input.tenantId ?? 't',
    userId: input.userId ?? 'u',
    eventType: input.eventType,
    registrationState: input.registrationState ?? 'guest',
    previousRegistrationState: input.previousRegistrationState ?? null,
    changedField: input.changedField ?? null,
    occurredAt: input.occurredAt,
  });
  db.prepare(stmt.sql).run(...((stmt.params ?? []) as SQLInputValue[]));
}

async function account(
  state: AccountRegistrationState = 'guest',
  tenant = 't',
  id = 'u',
  type = 'user',
  publicationState: 'pending' | 'active' = 'active'
) {
  db.prepare(
    `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 1)
     ON CONFLICT (id) DO NOTHING`
  ).run(tenant, tenant, `key:${tenant}`, tenant);
  await new CanonicalIdentityRepository(adapter, tenant).createAccount({
    id: `${tenant}:${id}`,
    user_id: id,
    account_type: type,
    registration_state: state,
    directory_publication_state: publicationState,
  });
}

function events() {
  return (
    db
      .prepare(
        `SELECT event_type, payload_json
           FROM core_event_outbox
          WHERE outbox_kind = 'account_webhook'
          ORDER BY created_at, id`
      )
      .all() as Array<{ event_type: string; payload_json: string }>
  ).map((row) => {
    const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
    return {
      event_type: (parsed.event_type as string | undefined) ?? row.event_type,
      registration_state: (parsed.registration_state as string | undefined) ?? 'registered',
      previous_registration_state:
        (parsed.previous_registration_state as string | null | undefined) ?? null,
      changed_field: (parsed.changed_field as string | null | undefined) ?? null,
      occurred_at: Number(parsed.occurred_at ?? 0),
    };
  });
}

beforeEach(() => {
  sequence = 0;
  db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(
    new URL(`../../../../migrations/core/d1/`, import.meta.url)
  )) {
    db.exec(sql);
  }
  const runStmt = (sql: string, params: unknown[] = []) => ({
    success: true,
    rowsAffected: Number(
      db.prepare(sql).run(...params.map((p) => (p === undefined ? null : (p as SQLInputValue))))
        .changes
    ),
  });
  adapter = {
    getType: () => 'd1',
    async query<T>(sql: string, params: unknown[] = []) {
      return db
        .prepare(sql)
        .all(...params.map((p) => (p === undefined ? null : (p as SQLInputValue)))) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (db
        .prepare(sql)
        .get(...params.map((p) => (p === undefined ? null : (p as SQLInputValue)))) ??
        null) as T | null;
    },
    async execute(sql: string, params: unknown[] = []) {
      return runStmt(sql, params);
    },
    async batch(statements: PreparedStatement[]) {
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => runStmt(s.sql, s.params));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as DatabaseAdapter;
  publish.mockClear();
  payloads.length = 0;
});
afterEach(() => db.close());

describe('transactional account webhook production and delivery', () => {
  it('preserves milliseconds in explicit outbox event timestamps', () => {
    emitWebhook({ eventType: 'account.created', occurredAt: 2_000_000_000_789 });
    expect(events()[0]?.occurred_at).toBe(2_000_000_000_789);
  });
  it.each(['guest', 'registered'] as const)(
    'captures %s create, update and delete without PII',
    async (state) => {
      await account(state);
      const repo = new CanonicalIdentityRepository(adapter, 't');
      await repo.updateAccountRuntimeFields('t:u', {
        lifecycleState: 'active',
        metadata: { password_hash: 'secret' },
      });
      await transitionCanonicalAccountDeletion(adapter, {
        tenantId: 't',
        accountId: 't:u',
        state: 'deleted',
        now: 2_000,
      });
      expect(events().map((r) => r.event_type)).toEqual([
        `account.created`,
        `account.updated`,
        `account.deleted`,
      ]);
      expect(await run()).toEqual({ delivered: 3, deferred: 0 });
      expect(JSON.stringify(payloads)).not.toContain('secret');
      expect(
        payloads.every((p) => p.payload.data && p.options.durableEvent?.id.startsWith('evt_'))
      ).toBe(true);
      await run();
      expect(publish).toHaveBeenCalledTimes(3);
    }
  );
  it('waits for directory activation and ignores failed/rolled back creation', async () => {
    await expect(
      adapter.batch([
        buildCoreAccountWebhookOutboxInsert({
          tenantId: 't',
          userId: 'u',
          eventType: 'account.created',
          registrationState: 'guest',
          occurredAt: 100,
        }),
        { sql: 'INSERT INTO nonexistent_table VALUES (1)', params: [] },
      ])
    ).rejects.toThrow();
    expect(events()).toEqual([]);
    await account('guest', 't', 'p', 'user', 'pending');
    expect(events()).toEqual([]);
    emitWebhook({ userId: 'p', eventType: 'account.created' });
    expect(events().map((r) => r.event_type)).toEqual(['account.created']);
  });
  it('emits promotion only on the committed guest transition and supports the reverse transition', async () => {
    await account();
    const guestRepo = new GuestLifecycleRepository(adapter, 't');
    await guestRepo.enroll({
      userId: 'u',
      clientId: 'c',
      createdAt: 1,
      deletionAfterDays: null,
      policyVersion: 'v',
    });
    expect(await guestRepo.beginUpgrade('u', 'op-up-1', 2, 100)).toBe(true);
    expect(events()).toHaveLength(1);
    expect(await guestRepo.completeUpgrade('u', 'op-up-1', 3)).toBe(true);
    emitWebhook({
      eventType: 'account.registration.changed',
      registrationState: 'guest',
      previousRegistrationState: 'registered',
    });
    expect(
      events()
        .slice(1)
        .map(({ event_type, registration_state, previous_registration_state }) => ({
          event_type,
          registration_state,
          previous_registration_state,
        }))
    ).toEqual([
      {
        event_type: 'account.registration.changed',
        registration_state: 'registered',
        previous_registration_state: 'guest',
      },
      {
        event_type: 'account.registration.changed',
        registration_state: 'guest',
        previous_registration_state: 'registered',
      },
    ]);
  });
  it('announces promotion again after a demotion with a historical guest record', async () => {
    await account('registered');
    emitWebhook({
      eventType: 'account.registration.changed',
      registrationState: 'guest',
      previousRegistrationState: 'registered',
    });
    emitWebhook({
      eventType: 'account.registration.changed',
      registrationState: 'registered',
      previousRegistrationState: 'guest',
    });
    expect(events().map((r) => r.event_type)).toEqual([
      'account.created',
      'account.registration.changed',
      'account.registration.changed',
    ]);
  });
  it('does not announce promotion before canonical registration commits', async () => {
    await account();
    const guestRepo = new GuestLifecycleRepository(adapter, 't');
    await guestRepo.enroll({
      userId: 'u',
      clientId: 'c',
      createdAt: 1,
      deletionAfterDays: null,
      policyVersion: 'v',
    });
    expect(await guestRepo.beginUpgrade('u', 'op-up-2', 2, 100)).toBe(true);
    expect(events().map((r) => r.event_type)).toEqual(['account.created']);
  });
  it('announces guest retention changes without exposing deadlines or policy data', async () => {
    await account();
    const guestRepo = new GuestLifecycleRepository(adapter, 't');
    await guestRepo.enroll({
      userId: 'u',
      clientId: 'c',
      createdAt: 1,
      deletionAfterDays: null,
      policyVersion: 'v',
    });
    expect(await guestRepo.applyRetention('u', 1, 1, 'v2', 2, 'app-1')).toBe(true);
    expect(events().map((r) => r.event_type)).toEqual(['account.created', 'account.updated']);
    db.exec("UPDATE guest_accounts SET revision = revision + 1 WHERE tenant_id = 't'");
    expect(events()).toHaveLength(2);
    const outboxText = JSON.stringify(
      db
        .prepare("SELECT payload_json FROM core_event_outbox WHERE outbox_kind = 'account_webhook'")
        .all()
    );
    expect(outboxText).not.toContain('86401');
    expect(outboxText).not.toContain('v2');
  });
  it('waits for guest cleanup and authentication deletion before notifying', async () => {
    await account();
    await transitionCanonicalAccountDeletion(adapter, {
      tenantId: 't',
      accountId: 't:u',
      state: 'deleted',
      now: 2_000,
    });
    db.exec(
      "INSERT INTO guest_accounts (tenant_id,user_id,client_id,created_at,policy_version,updated_at,phase,deletion_operation_id,deletion_started_at_ms) VALUES ('t','u','c',1,'v',1,'deleting','op-del',1000)"
    );
    expect(events()).toHaveLength(2);
    expect(await run(true)).toEqual({ delivered: 1, deferred: 1 });
    db.exec(
      "UPDATE core_event_outbox SET next_attempt_at = 0 WHERE outbox_kind = 'account_webhook'"
    );
    db.exec("UPDATE guest_accounts SET phase = 'deleted', deleted_at = 2 WHERE tenant_id = 't'");
    expect(await run(false)).toEqual({ delivered: 0, deferred: 1 });
    expect(payloads.map((p) => p.payload.type)).not.toContain('account.deleted');
    db.exec(
      "UPDATE core_event_outbox SET next_attempt_at = 0 WHERE outbox_kind = 'account_webhook'"
    );
    await run();
    expect(payloads.at(-1)?.payload.type).toBe('account.deleted');
  });
  it('emits registered deletion after an earlier guest promotion', async () => {
    await account('registered');
    db.exec(
      "INSERT INTO guest_accounts (tenant_id,user_id,client_id,created_at,policy_version,updated_at,phase,upgraded_at,upgrade_finalized_at,upgraded_user_id,upgrade_method) VALUES ('t','u','c',1,'v',1,'registered',1,1,'u','passkey')"
    );
    await transitionCanonicalAccountDeletion(adapter, {
      tenantId: 't',
      accountId: 't:u',
      state: 'deleted',
      now: 2_000,
    });
    expect(events().at(-1)?.event_type).toBe('account.deleted');
  });
  it('retries failures with the same immutable ID and timestamp after a lease expires', async () => {
    await account();
    publish.mockResolvedValueOnce(false);
    expect(await run()).toEqual({ delivered: 0, deferred: 1 });
    const first = publish.mock.calls[0];
    expect(await run()).toEqual({ delivered: 0, deferred: 0 });
    db.exec(
      "UPDATE core_event_outbox SET next_attempt_at = 0, lease_expires_at = 1 WHERE outbox_kind = 'account_webhook'"
    );
    await run();
    expect(publish.mock.calls[1][0]).toEqual(first[0]);
    expect(publish.mock.calls[1][1].durableEvent).toEqual(first[1].durableEvent);
  });
  it('does not steal an active delivery lease', async () => {
    await account();
    db.prepare(
      "UPDATE core_event_outbox SET claim_token = ?, lease_owner = ?, lease_expires_at = ? WHERE outbox_kind = 'account_webhook'"
    ).run('other-worker', 'other-worker', now + 1000);
    expect(await run()).toEqual({ delivered: 0, deferred: 0 });
    expect(publish).not.toHaveBeenCalled();
    db.exec(
      "UPDATE core_event_outbox SET lease_expires_at = 0 WHERE outbox_kind = 'account_webhook'"
    );
    expect(await run()).toEqual({ delivered: 1, deferred: 0 });
  });
  it('isolates tenants and excludes machine subjects', async () => {
    await account('guest', 'other');
    await account('registered', 't', 'machine', 'service_account');
    expect(await run()).toEqual({ delivered: 0, deferred: 0 });
    expect(publish).not.toHaveBeenCalled();
  });
  it('captures profile and contact mutations while excluding cross-tenant writes', async () => {
    const repo = new CanonicalIdentityRepository(adapter, 't');
    await repo.createIdentityGraph({
      subject: { id: 's', subject_type: 'person' },
      account: {
        id: 't:u',
        user_id: 'u',
        account_type: 'user',
        registration_state: 'guest',
        directory_publication_state: 'active',
      },
      link: { id: 'l' },
    });
    await repo.updateAccountRuntimeFields('t:u', {
      lifecycleState: 'active',
      displayLabel: 'private-name',
    });
    await repo.createContactPoint({
      id: 'c',
      subject_id: 's',
      contact_type: 'email',
      normalized_hash: 'h1',
      value_storage_ref: 'pii://t/u/email',
    });
    await repo.createContactVerification({
      id: 'cv-1',
      contact_point_id: 'c',
      verification_type: 'email_otp',
      verification_state: 'verified',
    });
    expect(events()).toHaveLength(4);
    db.exec(
      "INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at) VALUES ('other', 'other', 'key:other', 'other', 1, 1) ON CONFLICT (id) DO NOTHING"
    );
    db.exec(
      "INSERT INTO identity_subjects (id, tenant_id, subject_type, created_at, updated_at) VALUES ('s-other', 'other', 'person', 1, 1)"
    );
    await new CanonicalIdentityRepository(adapter, 'other').createContactPoint({
      id: 'foreign',
      subject_id: 's-other',
      contact_type: 'email',
      normalized_hash: 'h2',
      value_storage_ref: 'pii://other/u/email',
    });
    expect(events().filter((e) => e.registration_state === 'guest')).toHaveLength(4);
    expect(
      JSON.stringify(
        db.prepare("SELECT * FROM core_event_outbox WHERE outbox_kind = 'account_webhook'").all()
      )
    ).not.toContain('private-name');
  });
  it('operates trigger-free and uses core_event_outbox indexes for due dispatch queries', () => {
    const triggers = db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'trigger'`).all();
    expect(triggers).toEqual([]);
    const plan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, tenant_id, event_type, subject_id, payload_json, attempt_count, created_at
             FROM core_event_outbox
            WHERE tenant_id = 't' AND outbox_kind = 'account_webhook'
              AND completed_at IS NULL
              AND status IN ('pending', 'processing', 'retry')
            ORDER BY created_at, id LIMIT 20`
        )
        .all() as Array<{ detail: string }>
    ).map(({ detail }) => detail);
    expect(plan.join(' | ')).toMatch(/USING INDEX idx_core_event_outbox_/);
  });
  it('emits one contact event when the contact names both the account and its primary subject', async () => {
    const repo = new CanonicalIdentityRepository(adapter, 't');
    await repo.createIdentityGraph({
      subject: { id: 's', subject_type: 'person' },
      account: {
        id: 't:u',
        user_id: 'u',
        account_type: 'user',
        registration_state: 'guest',
        directory_publication_state: 'active',
      },
      link: { id: 'l' },
    });
    const before = events().length;
    await repo.createContactPoint({
      id: 'c',
      account_id: 't:u',
      subject_id: 's',
      contact_type: 'email',
      normalized_hash: 'h1',
      value_storage_ref: 'pii://t/u/email',
    });
    expect(events().length - before).toBe(1);
  });
  it('captures custom profile writes and deletes without leaking field values', async () => {
    await account();
    await upsertUserCustomFieldValue({
      adapter,
      tenantId: 't',
      userId: 'u',
      fieldName: 'secret-field',
      fieldValue: 'private-value',
      fieldType: 'string',
    });
    await deleteUserCustomFieldValue({
      adapter,
      tenantId: 't',
      userId: 'u',
      fieldName: 'secret-field',
    });
    expect(events().map((r) => r.event_type)).toEqual([
      'account.created',
      'account.updated',
      'account.updated',
    ]);
    expect(
      JSON.stringify(
        db.prepare("SELECT * FROM core_event_outbox WHERE outbox_kind = 'account_webhook'").all()
      )
    ).not.toContain('private-value');
  });
  it('honors backoff committed after a concurrent worker selected the row', async () => {
    await account();
    const execute = adapter.execute.bind(adapter);
    const spy = vi.spyOn(adapter, 'execute').mockImplementation(async (sql, params) => {
      if (sql.includes('claim_token = ?')) {
        db.prepare(
          "UPDATE core_event_outbox SET next_attempt_at = ? WHERE outbox_kind = 'account_webhook'"
        ).run(now + 30_000);
      }
      return execute(sql, params);
    });
    expect(await run()).toEqual({ delivered: 0, deferred: 0 });
    expect(publish).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it.each([false, true])(
    'collects PII notifications with cleanup failure=%s',
    async (failCleanup) => {
      const pii = new DatabaseSync(':memory:');
      try {
        for (const sql of readCurrentStreamSql(
          new URL('../../../../migrations/pii/d1/', import.meta.url)
        )) {
          pii.exec(sql);
        }
        pii
          .prepare(
            `INSERT INTO pii_event_outbox
        (id, tenant_id, topic, partition_key, payload_json, status, attempt_count, next_attempt_at, created_at, updated_at)
        VALUES ('evt_pii', 't', 'account.webhook', 'u', ?, 'pending', 0, 0, 1, 1)`
          )
          .run(
            JSON.stringify({
              user_id: 'u',
              event_type: 'account.updated',
              registration_state: 'guest',
              changed_field: 'custom_profile',
              occurred_at: 1,
            })
          );
        const piiAdapter = {
          async query<T>(sql: string, params: unknown[] = []) {
            return pii.prepare(sql).all(...(params as SQLInputValue[])) as T[];
          },
          async execute(sql: string, params: unknown[] = []) {
            return {
              success: true,
              rowsAffected: Number(pii.prepare(sql).run(...(params as SQLInputValue[])).changes),
            };
          },
        } as DatabaseAdapter;
        expect(
          await processScheduledAccountWebhookOutbox({} as Env, targets(), log, {
            now: () => now,
            publisher: async () => publish,
            resolvePii: async () => [
              ...(failCleanup
                ? [
                    {
                      bindingRef: 'pii-unavailable',
                      adapter: {
                        query: async () => [],
                        execute: async () => {
                          throw new Error('cleanup unavailable');
                        },
                      } as unknown as DatabaseAdapter,
                    },
                  ]
                : []),
              { bindingRef: 'pii-1', adapter: piiAdapter },
            ],
          })
        ).toEqual({ delivered: 1, deferred: 0 });
        expect(payloads[0].options.durableEvent?.id).toBe('evt_pii');
        expect(payloads[0].payload.data?.changed_fields).toEqual(['custom_profile']);
      } finally {
        pii.close();
      }
    }
  );
  it('continues Core delivery if PII shard discovery is unavailable', async () => {
    await account();
    expect(
      await processScheduledAccountWebhookOutbox({} as Env, targets(), log, {
        now: () => now,
        publisher: async () => publish,
        resolvePii: async () => {
          throw new Error('unavailable');
        },
      })
    ).toEqual({ delivered: 1, deferred: 0 });
    expect(log.warn).toHaveBeenCalledWith('Account webhook PII shard resolution deferred', {
      tenantId: 't',
    });
  });
});

describe('the platform webhooks capability', () => {
  const settingsWith = (state: boolean | 'down') =>
    ({
      get: vi.fn(async (key: string) => {
        if (key !== 'settings:platform:tenant-capabilities') return null;
        if (state === 'down') throw new Error('kv down');
        return JSON.stringify({ 'tenant_capabilities.webhooks': state });
      }),
      put: vi.fn(),
      delete: vi.fn(),
      list: vi.fn(),
      getWithMetadata: vi.fn(),
    }) as unknown as KVNamespace;
  const audited: DroppedOutboxSystemEvent[] = [];
  const auditDropped = vi.fn(async (entry: DroppedOutboxSystemEvent) => {
    audited.push(entry);
  });
  const runWith = (
    state: boolean | 'down',
    audit: (entry: DroppedOutboxSystemEvent) => Promise<void> = auditDropped
  ) =>
    processAccountWebhookOutbox({ SETTINGS: settingsWith(state) } as Env, targets(), log, {
      now: () => now,
      publisher: async () => publish,
      deletionReady: async () => true,
      auditDropped: audit,
    });
  beforeEach(() => {
    audited.length = 0;
    auditDropped.mockClear();
  });
  const rows = () =>
    db
      .prepare(
        `SELECT completed_at AS delivered_at, attempt_count AS attempts,
                lease_expires_at AS lease_until, next_attempt_at
           FROM core_event_outbox
          WHERE outbox_kind = 'account_webhook'`
      )
      .all() as Array<Record<string, unknown>>;

  it('drops the events that become due while off, without any delivery, and keeps none', async () => {
    await account();
    const total = rows().length;
    expect(total).toBeGreaterThan(0);
    expect(await runWith(false)).toEqual({ delivered: 0, deferred: 0, dropped: total });
    expect(publish).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('dropped'), { dropped: total });
  });

  it('does not grow over many cycles while off, and replays nothing when it is back on', async () => {
    for (let cycle = 0; cycle < 5; cycle += 1) {
      await account('guest', 't', `u${cycle}`);
      await runWith(false);
      expect(rows()).toEqual([]);
    }
    expect(publish).not.toHaveBeenCalled();
    expect(await runWith(true)).toEqual({ delivered: 0, deferred: 0 });
    expect(publish).not.toHaveBeenCalled();
  });

  it('drops a bounded batch per run; what is still pending when it is turned back on is delivered', async () => {
    for (let index = 0; index < DROP_BATCH_PER_SHARD + 1; index += 1) {
      await account('guest', 't', `batch-${index}`);
    }
    const total = rows().length;
    expect(total).toBeGreaterThan(DROP_BATCH_PER_SHARD);
    const first = await runWith(false);
    expect(first.dropped).toBe(DROP_BATCH_PER_SHARD);
    expect(audited.map((entry) => entry.details.dropped)).toEqual([DROP_BATCH_PER_SHARD]);
    const remaining = total - DROP_BATCH_PER_SHARD;
    expect(rows().length).toBe(remaining);
    // Turned back on before the next drop run: the rest is delivered, deliberately.
    expect(await runWith(true)).toEqual({ delivered: remaining, deferred: 0 });
    expect(publish).toHaveBeenCalledTimes(remaining);
  });

  it('keeps the maintenance of old delivered rows running while off', async () => {
    await account();
    db.exec(
      `UPDATE core_event_outbox SET status = 'delivered', completed_at = ${now - 31 * 86400_000} WHERE outbox_kind = 'account_webhook'`
    );
    expect(rows().length).toBeGreaterThan(0);
    await runWith(false);
    expect(rows()).toEqual([]);
  });

  it('delivers as before while on', async () => {
    await account();
    const total = rows().length;
    expect(await runWith(true)).toEqual({ delivered: total, deferred: 0 });
    expect(publish).toHaveBeenCalledTimes(total);
    expect(rows().every((row) => row.delivered_at !== null)).toBe(true);
  });

  it('keeps delivering (the earlier behaviour) when the switch cannot be read', async () => {
    await account();
    const total = rows().length;
    expect(await runWith('down')).toEqual({ delivered: total, deferred: 0 });
    expect(publish).toHaveBeenCalledTimes(total);
  });
});

describe('dropped outbox events are recorded in the audit log', () => {
  const CAPS = 'settings:platform:tenant-capabilities';
  const settings = (state: boolean | 'down') =>
    ({
      get: async (key: string) => {
        if (key !== CAPS) return null;
        if (state === 'down') throw new Error('kv down');
        return JSON.stringify({ 'tenant_capabilities.webhooks': state });
      },
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ keys: [] }),
      getWithMetadata: async () => ({ value: null, metadata: null }),
    }) as unknown as KVNamespace;
  const audited: DroppedOutboxSystemEvent[] = [];
  const run = (
    state: boolean | 'down',
    audit?: (entry: DroppedOutboxSystemEvent) => Promise<void>
  ) =>
    processAccountWebhookOutbox({ SETTINGS: settings(state) } as Env, targets(), log, {
      now: () => now,
      publisher: async () => publish,
      deletionReady: async () => true,
      auditDropped:
        audit ??
        (async (entry) => {
          audited.push(entry);
        }),
    });
  const count = () =>
    (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM core_event_outbox WHERE outbox_kind = 'account_webhook'"
        )
        .get() as { n: number }
    ).n;
  beforeEach(() => {
    audited.length = 0;
  });

  it('writes one entry per tenant per run, with counts and times and no personal data', async () => {
    await account('guest', 't', 'one');
    await account('registered', 't', 'two');
    await new CanonicalIdentityRepository(adapter, 't').updateAccountRuntimeFields('t:one', {
      lifecycleState: 'active',
      metadata: { email: 'secret@example.com' },
    });
    const total = count();
    expect(total).toBeGreaterThan(2);
    const result = await run(false);
    expect(result.dropped).toBe(total);
    expect(count()).toBe(0);
    expect(publish).not.toHaveBeenCalled();
    expect(audited).toHaveLength(1);
    const entry = audited[0];
    expect(entry).toMatchObject({
      tenantId: 't',
      source: 'authrim/account_webhook_outbox',
      action: 'webhook.outbox.dropped',
      targetType: 'account_webhook_outbox',
      targetId: 't',
      severity: 'warning',
    });
    const details = entry.details;
    expect(details).toMatchObject({ capability: 'webhooks', dropped: total });
    const eventTypes = details.event_types;
    expect(Object.values(eventTypes).reduce((sum, n) => sum + n, 0)).toBe(total);
    expect(typeof details.oldest_occurred_at).toBe('number');
    expect(typeof details.newest_occurred_at).toBe('number');
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain('secret@example.com');
    expect(serialized).not.toContain('one');
  });

  it('writes an entry the system log accepts, event types with personal words included', async () => {
    await account('guest', 't', 'one');
    emitWebhook({
      id: 'evt_mail',
      tenantId: 't',
      userId: 'one',
      eventType: 'account.email.changed',
      registrationState: 'guest',
      changedField: 'email',
      occurredAt: 1,
    });
    const total = count();
    expect(await run(false)).toMatchObject({ dropped: total });
    expect(audited).toHaveLength(1);
    // The real validator of `logSystemEvent`: an event type is a kind, not a personal field.
    const details = checkSystemEventDetails(audited[0].details);
    expect(details.event_types).toMatchObject({ 'account.email.changed': 1 });
    expect(count()).toBe(0);
  });

  it('keeps the rows, and retries, when the record cannot be written', async () => {
    await account();
    const total = count();
    const failed = await run(false, async () => {
      throw new Error('audit down');
    });
    expect(failed.dropped).toBe(0);
    expect(count()).toBe(total);
    expect(audited).toHaveLength(0);
    // Next run, the record works: rows are removed after the record.
    const retried = await run(false);
    expect(retried.dropped).toBe(total);
    expect(audited).toHaveLength(1);
    expect(count()).toBe(0);
  });

  it('writes no entry when there is nothing due, when delivering, or when the switch is unreadable', async () => {
    await run(false);
    expect(audited).toHaveLength(0);
    await account();
    await run('down');
    await run(true);
    expect(audited).toHaveLength(0);
    expect(publish).toHaveBeenCalled();
  });
});
