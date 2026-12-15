/**
 * The `account.updated` (custom profile) notification of a personal custom-claim write, on SQLite
 * stores with the Core and PII D1 migrations and the D1 post-commit model (a batch whose CAS
 * statement changes no row still commits its other statements):
 * - the event's snapshot is one replaceable slot per account, so repeated writes do not grow the
 *   snapshot document;
 * - the outbox row is gated on the exact snapshot text its attempt's CAS wrote, so an attempt
 *   that loses the CAS to a concurrent write leaves no event; its retry emits its own.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import type { DatabaseAdapter, PreparedStatement } from '../../../db/adapter';
import { renderPortableMigrationSql } from '../../../migrations/sql-portability';
import {
  ACCOUNT_UPDATED_SNAPSHOT_SLOT,
  pruneExpiredAccountWebhookSnapshots,
} from '../../account-webhook-snapshots';
import { persistCustomClaimWrite, validateCustomClaimWrite } from '../write-validator';

const TENANT = 'tenant-a';
const USER = 'user-a';

function openStore(family: 'core' | 'pii') {
  const db = new DatabaseSync(':memory:');
  const directory = new URL(`../../../../../../migrations/${family}/d1/`, import.meta.url);
  for (const sql of readCurrentStreamSql(directory)) {
    db.exec(renderPortableMigrationSql(sql, 'sqlite'));
  }
  const run = (statement: PreparedStatement) => ({
    success: true,
    rowsAffected: Number(
      db
        .prepare(statement.sql)
        .run(...((statement.params ?? []).map((v) => v ?? null) as SQLInputValue[])).changes
    ),
  });
  const adapter: DatabaseAdapter & { beforeBatch?: () => Promise<void> } = {
    getType: () => 'd1',
    isHealthy: async () => ({ healthy: true, latencyMs: 0, type: 'd1' }),
    close: async () => {},
    transaction: async () => {
      throw new Error('use batch');
    },
    query: async <T>(sql: string, params: unknown[] = []) =>
      db.prepare(sql).all(...(params as SQLInputValue[])) as T[],
    queryOne: async <T>(sql: string, params: unknown[] = []) =>
      (db.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined) ?? null,
    execute: async (sql: string, params: unknown[] = []) => run({ sql, params }),
    // D1 post-commit model: every statement runs and the batch commits whatever the counts.
    batch: async (statements: PreparedStatement[]) => {
      const hook = adapter.beforeBatch;
      adapter.beforeBatch = undefined;
      if (hook) await hook();
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(run);
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, adapter };
}

describe('custom-profile account.updated snapshot slot', () => {
  let core: ReturnType<typeof openStore>;
  let pii: ReturnType<typeof openStore>;

  async function write(value: string): Promise<void> {
    const validation = await validateCustomClaimWrite({
      db: core.adapter,
      dbPii: pii.adapter,
      schemaDb: core.adapter,
      tenantId: TENANT,
      userId: USER,
      submitted: { favourite: value },
    });
    if (!validation.ok) throw new Error(validation.error);
    await persistCustomClaimWrite({
      db: core.adapter,
      dbPii: pii.adapter,
      schemaDb: core.adapter,
      tenantId: TENANT,
      userId: USER,
      validation,
    });
  }
  const outboxIds = () =>
    (
      pii.db
        .prepare(
          `SELECT id FROM pii_event_outbox WHERE tenant_id = ? AND topic = 'account.webhook' ORDER BY id`
        )
        .all(TENANT) as Array<{ id: string }>
    ).map(({ id }) => id);
  const snapshotText = () =>
    (
      pii.db
        .prepare(`SELECT webhook_snapshot_json AS s FROM account_pii_records WHERE user_id = ?`)
        .get(USER) as { s: string | null }
    ).s;

  beforeEach(() => {
    core = openStore('core');
    pii = openStore('pii');
    core.db
      .prepare(
        `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
         VALUES (?, 'code-a', 'key-a', 'Tenant A', 1, 1)`
      )
      .run(TENANT);
    core.db
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, user_id, account_type, lifecycle_state,
           registration_state, directory_publication_state, created_at, updated_at)
         VALUES (?, ?, ?, 'user', 'active', 'registered', 'active', 1, 1)`
      )
      .run(`account:${USER}`, TENANT, USER);
    core.db
      .prepare(
        `INSERT INTO custom_claim_schemas (
           id, tenant_id, field_key, display_label, field_type, cardinality, is_pii, is_required,
           is_active, operation_status, validation_rules, created_at, updated_at
         ) VALUES ('schema-favourite', ?, 'favourite', 'Favourite', 'string', 'single', 1, 0, 1,
           'active', NULL, 1, 1)`
      )
      .run(TENANT);
  });

  it('keeps one slot per account: 50 consecutive writes leave the document the same size', async () => {
    await write('value-00');
    const first = snapshotText();
    expect(first).not.toBeNull();
    const slot = JSON.parse(first ?? '{}') as Record<string, Record<string, unknown>>;
    expect(Object.keys(slot)).toEqual([ACCOUNT_UPDATED_SNAPSHOT_SLOT]);
    expect(slot[ACCOUNT_UPDATED_SNAPSHOT_SLOT]).toMatchObject({
      event_type: 'account.updated',
      email_before_json: null,
      email_after_json: null,
      event_id: outboxIds()[0],
    });

    for (let index = 1; index < 50; index += 1) {
      await write(`value-${String(index).padStart(2, '0')}`);
      expect(snapshotText()?.length).toBe(first?.length);
    }
    expect(outboxIds()).toHaveLength(50);
    // The slot names the latest attempt's event.
    const latest = JSON.parse(snapshotText() ?? '{}') as Record<string, { event_id: string }>;
    expect(outboxIds()).toContain(latest[ACCOUNT_UPDATED_SNAPSHOT_SLOT].event_id);

    // It carries no e-mail, so the prune never selects it (even once expired).
    const before = snapshotText();
    await pruneExpiredAccountWebhookSnapshots(pii.adapter, TENANT, Date.now() + 30 * 86400_000);
    expect(snapshotText()).toBe(before);
  });

  it('writes no event for an attempt that loses the CAS to a concurrent write; its retry emits its own', async () => {
    await write('initial');
    const lost: string[] = [];
    // A reads the record, then B's write commits before A's batch runs: A's CAS changes no row.
    const original = pii.adapter.batch.bind(pii.adapter);
    let interleaved = false;
    pii.adapter.batch = async (statements, options) => {
      const outbox = statements.find(({ sql }) => sql.includes('INSERT INTO pii_event_outbox'));
      if (!interleaved && outbox) {
        interleaved = true;
        lost.push(String(outbox.params?.[0]));
        pii.adapter.batch = original;
        await write('from-b');
      }
      return original(statements, options);
    };

    await write('from-a');

    expect(lost).toHaveLength(1);
    const ids = outboxIds();
    // initial, B, and A's retry: three committed CAS writes, three events; A's lost attempt none.
    expect(ids).toHaveLength(3);
    expect(ids).not.toContain(lost[0]);
    const latest = JSON.parse(snapshotText() ?? '{}') as Record<string, { event_id: string }>;
    expect(ids).toContain(latest[ACCOUNT_UPDATED_SNAPSHOT_SLOT].event_id);
    const attrs = pii.db
      .prepare(`SELECT custom_attributes_json AS a FROM account_pii_records WHERE user_id = ?`)
      .get(USER) as { a: string };
    expect(JSON.parse(attrs.a)).toEqual({ favourite: 'from-a' });
  });
});
