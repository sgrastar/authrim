import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { DatabaseSync, type SQLiteDatabase, type SQLInputValue } from './test-sqlite';
import {
  captureAccountDeletionSnapshot,
  persistAccountEmailMutation,
  type DatabaseAdapter,
  type WebhookConfigWithScope,
} from '@authrim/ar-lib-core';
import { materializeAccountWebhookPayload } from '../account-webhook-payload';

let db: SQLiteDatabase;
let adapter: DatabaseAdapter;
const owner = {
  id: 'account:u',
  tenant_id: 't',
  user_id: 'u',
  account_type: 'user',
  registration_state: 'registered' as const,
  directory_publication_state: 'active',
  lifecycle_state: 'active',
};
const destination: WebhookConfigWithScope = {
  id: 'w',
  tenantId: 't',
  scope: 'tenant',
  name: 'Email',
  url: 'https://example.com/hook',
  events: ['account.*'],
  payloadFields: ['email'],
  active: true,
  createdAt: '2020-01-01T00:00:00Z',
  updatedAt: '2020-01-01T00:00:00Z',
  timeoutMs: 1000,
  retryPolicy: { maxRetries: 3, initialDelayMs: 1000, backoffMultiplier: 2, maxDelayMs: 60000 },
};
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(
    new URL('../../../../migrations/pii/d1/', import.meta.url)
  )) {
    db.exec(sql);
  }
  adapter = {
    async query<T>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (db.prepare(sql).get(...(params as SQLInputValue[])) ?? null) as T | null;
    },
    async execute(sql: string, params: unknown[] = []) {
      return {
        success: true,
        rowsAffected: Number(db.prepare(sql).run(...(params as SQLInputValue[])).changes),
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements)
          results.push(await adapter.execute(statement.sql, statement.params));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as DatabaseAdapter;
  db.exec(`INSERT INTO account_pii_records (
      tenant_id, account_id, user_id, subject_id, lifecycle_state,
      email, claims_json, custom_attributes_json, version, created_at, updated_at
    ) VALUES ('t', 'account:u', 'u', 'subject:u', 'active', 'old@example.com', '{}', '{}', 1, 1, 1)`);
});
afterEach(() => db.close());
const change = (email = 'new@example.com', invalid = false) => {
  if (!invalid) {
    return persistAccountEmailMutation(adapter, owner, email);
  }
  const failingAdapter: DatabaseAdapter = {
    ...adapter,
    async batch(statements) {
      return adapter.batch([
        ...statements,
        { sql: 'INSERT INTO nonexistent VALUES (1)', params: [] },
      ]);
    },
  };
  return persistAccountEmailMutation(failingAdapter, owner, email);
};
const render = async (
  eventId: string,
  eventType: string,
  webhook = destination,
  now = Date.now()
) =>
  materializeAccountWebhookPayload({
    tenantId: 't',
    userId: 'u',
    eventId,
    eventType,
    webhook,
    now,
    occurredAt: now,
    data: { userId: 'u' },
    adapters: async () => [adapter],
  });
const emailEventId = () =>
  String(
    (
      db
        .prepare(
          "SELECT id FROM pii_event_outbox WHERE topic = 'account.webhook' ORDER BY created_at, id LIMIT 1"
        )
        .get() as {
        id: string;
      }
    ).id
  );

describe('account webhook event-time field selection', () => {
  it('captures old/new email atomically and replays the original values after another change', async () => {
    await change();
    const id = emailEventId();
    const first = await render(id, 'account.email.changed');
    expect(first).toEqual({
      userId: 'u',
      account_id: 'account:u',
      changes: { email: { before: 'old@example.com', after: 'new@example.com' } },
    });
    await change('later@example.com');
    expect(await render(id, 'account.email.changed')).toEqual(first);
  });
  it('rolls back notification and snapshot if mutation fails', async () => {
    await expect(change('new@example.com', true)).rejects.toThrow();
    expect(
      db.prepare('SELECT email, webhook_snapshot_json FROM account_pii_records').get()
    ).toEqual({ email: 'old@example.com', webhook_snapshot_json: null });
    expect(
      db.prepare("SELECT * FROM pii_event_outbox WHERE topic = 'account.webhook'").all()
    ).toEqual([]);
  });
  it('does not emit a change for identical values', async () => {
    await change('old@example.com');
    expect(
      db.prepare("SELECT * FROM pii_event_outbox WHERE topic = 'account.webhook'").all()
    ).toEqual([]);
  });
  it('preserves deleted account data after physical PII removal and idempotent capture', async () => {
    await captureAccountDeletionSnapshot(adapter, owner);
    db.exec("UPDATE account_pii_records SET email = NULL, lifecycle_state = 'deleted'");
    await captureAccountDeletionSnapshot(adapter, owner);
    expect(await render('deleted-event', 'account.deleted')).toEqual({
      userId: 'u',
      account_id: 'account:u',
      before: { email: 'old@example.com' },
      after: null,
    });
  });
  it('sends identifiers only to a destination with no selected fields', async () => {
    await change();
    expect(
      await render(emailEventId(), 'account.email.changed', { ...destination, payloadFields: [] })
    ).toEqual({ userId: 'u' });
  });
  it('does not include an already removed email in an account deletion', async () => {
    db.exec("UPDATE account_pii_records SET lifecycle_state = 'deleted'");
    await captureAccountDeletionSnapshot(adapter, owner);
    expect(await render('deleted-event', 'account.deleted')).toEqual({
      userId: 'u',
      account_id: 'account:u',
      before: { email: null },
      after: null,
    });
  });
  it('does not expose malformed snapshot contents in an error', async () => {
    await change();
    const id = emailEventId();
    db.prepare(
      `UPDATE account_pii_records
          SET webhook_snapshot_json = json_set(webhook_snapshot_json, '$.' || ? || '.email_before_json', 'private@example.com')`
    ).run(id);
    await expect(render(id, 'account.email.changed')).rejects.toThrow(
      /^account_webhook_snapshot_invalid$/
    );
  });
  it.each(['tenant', 'client'] as const)('rejects invalid %s scope', async (scope) => {
    await change();
    await expect(
      render(emailEventId(), 'account.email.changed', {
        ...destination,
        scope,
        tenantId: scope === 'tenant' ? 'other' : 't',
      })
    ).rejects.toThrow('scope_denied');
  });
  it('does not expand selected fields or redirect a previously attempted payload', async () => {
    await change();
    const id = emailEventId();
    await render(id, 'account.email.changed');
    await expect(
      render(id, 'account.email.changed', {
        ...destination,
        payloadFields: ['email', 'registration_state'],
      })
    ).rejects.toThrow('selection_changed');
    await expect(
      render(id, 'account.email.changed', { ...destination, url: 'https://other.example/hook' })
    ).rejects.toThrow('selection_changed');
  });
  it('fails explicitly when a selected snapshot has expired', async () => {
    await change();
    await expect(
      render(emailEventId(), 'account.email.changed', destination, Date.now() + 8 * 86400_000)
    ).rejects.toThrow('snapshot_expired');
  });
  it('does not allow a newer configuration to select old event data', async () => {
    await change();
    await expect(
      render(emailEventId(), 'account.email.changed', {
        ...destination,
        updatedAt: '2100-01-01T00:00:00Z',
      })
    ).rejects.toThrow('selection_newer_than_event');
  });
});
