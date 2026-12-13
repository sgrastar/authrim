// The log store's hot (database) side on a real PostgreSQL migrated with the admin-postgresql stream,
// in the hot-only configuration (AUTHRIM_LOG_ARCHIVE_HOT_ONLY=enabled, no remote archive): a prepared
// row write co-committed with a caller statement and the admin audit receipt, read back through
// the hot read and decrypted; an idempotent duplicate; a failed batch that leaves nothing; and the
// restore-hold guard judged by the database clock. Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PostgresAdapter, PreparedStatement } from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { resolveLogIcebergConfig } from '@authrim/ar-lib-core/services/log-iceberg-config';
import {
  prepareLogIcebergRowWrite,
  type LogIcebergRowWrite,
} from '@authrim/ar-lib-core/services/log-iceberg-emitter';
import type { LogIcebergRuntimeEnv } from '@authrim/ar-lib-core/services/log-iceberg-runtime';
import {
  SqlLogIcebergRecordStore,
  logIcebergRecordId,
} from '@authrim/ar-lib-core/services/log-iceberg-store';
import { filterUnErasedLogIcebergRecords } from '@authrim/ar-lib-core/services/log-iceberg-erasure-filter';
import { filterPublishedCoreLogRecords } from '@authrim/ar-lib-core/services/log-iceberg-core-publication';
import { decryptLogIcebergRecord } from '@authrim/ar-lib-core/services/log-iceberg-record';
import { decodeLogIcebergRow } from '@authrim/ar-lib-core/services/log-iceberg-row-codec';
import {
  adminAuditReceiptStatement,
  confirmAdminAuditReceipt,
} from '@authrim/ar-lib-core/services/admin-audit-receipts';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createAwsAdminDatabaseAdapter } from './admin-database';

type LogArchiveRecord = Awaited<ReturnType<typeof prepareLogIcebergRowWrite>>['record'];

const adminMigrations = new URL('../../../../migrations/admin/postgresql/', import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

const TENANT = 'tenant-a';
const TENANT_KEY = 'tk-tenant-a';
const DATASET = 'admin.admin_audit_log';
const KEYS = { rootKeyHex: 'ab'.repeat(32), contentHmacKeyHex: 'cd'.repeat(32), keyVersion: 1 };
const ACTIVATED_AT = '2026-01-01T00:00:00.000Z';

const env = {
  AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
  AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
  AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: 'aws-hot-generation-0001',
  AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
  AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: ACTIVATED_AT,
  OBJECT_ENCRYPTION_ROOT_KEY: KEYS.rootKeyHex,
  LOG_ARCHIVE_CONTENT_HMAC_KEY: KEYS.contentHmacKeyHex,
  LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
    schema_version: 1,
    current_version: 1,
    roots: { 1: KEYS.rootKeyHex },
  }),
  // Only the tenant key lookup is used on the scheduled path; any other call is a test failure.
  LOG_ARCHIVE_WRITER: {
    resolveTenantKey: async (tenantId: string) => {
      if (tenantId !== TENANT) throw new Error('unexpected_tenant');
      return TENANT_KEY;
    },
  },
} as unknown as LogIcebergRuntimeEnv;

(databaseUrl ? describe : describe.skip)('log store hot side on PostgreSQL (hot-only)', () => {
  const databaseName = `authrim_log_hot_pg_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let databaseCreated = false;
  let adapter: PostgresAdapter;
  let pool: Pool;
  const now = Date.now();

  beforeAll(async () => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${databaseName}`;
    const targetUrl = url.toString();
    admin = new Pool({ connectionString: databaseUrl, max: 1 });
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    const migrator = new Client({ connectionString: targetUrl });
    await migrator.connect();
    try {
      for (const filename of freshInstallMigrationFiles(await readdir(adminMigrations))) {
        const sql = await readFile(new URL(filename, adminMigrations), 'utf8');
        await migrator.query(
          `SET search_path TO public;\n${renderPortableMigrationSql(sql, 'postgres')}`
        );
      }
    } finally {
      await migrator.end();
    }
    // The production Admin adapter (int8 as numbers) and a raw pool for direct assertions.
    adapter = createAwsAdminDatabaseAdapter(targetUrl);
    pool = new Pool({ connectionString: targetUrl, max: 1 });
  });

  afterAll(async () => {
    await adapter?.close();
    await pool?.end();
    if (admin) {
      if (databaseCreated) {
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const { rows } = await admin.query<{ n: string }>(
            'SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = $1',
            [databaseName]
          );
          if (Number(rows[0]?.n ?? 0) === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      }
      await admin.end();
    }
  });

  const input = (
    eventId: string,
    expiresAt: number | null = null,
    action = 'user.update'
  ): LogIcebergRowWrite => ({
    tenantId: TENANT,
    sourceDataset: DATASET,
    logType: 'admin_audit',
    eventAt: now,
    ingestedAt: now,
    expiresAt,
    row: {
      id: eventId,
      tenant_id: TENANT,
      action,
      metadata_json: JSON.stringify({ note: `private ${eventId}` }),
    },
  });

  const callerStatement = (key: string): PreparedStatement => ({
    sql: "INSERT INTO admin_coordination_state(scope_id,namespace,state_key,updated_at) VALUES(?,'runtime_probe',?,?)",
    params: ['log-hot-test', key, now],
  });

  async function count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await pool.query<{ n: string }>(sql, params);
    return Number(rows[0]?.n ?? 0);
  }
  const records = (eventId: string) =>
    count(
      "SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record' AND tenant_key=$1 AND event_id=$2",
      [TENANT_KEY, eventId]
    );
  const receipts = (eventId: string) =>
    count("SELECT COUNT(*) AS n FROM admin_audit_log WHERE id=$1 AND event_kind='receipt'", [
      eventId,
    ]);

  /** The hot read as the local/hot-only read port does it, decrypted and decoded. */
  async function readHot(): Promise<Record<string, unknown>[]> {
    const hot = await new SqlLogIcebergRecordStore(adapter).readTenant({
      tenantId: TENANT,
      tenantKey: TENANT_KEY,
      sourceDataset: DATASET,
      now: Date.now(),
    });
    const visible = await filterPublishedCoreLogRecords(
      adapter,
      TENANT,
      await filterUnErasedLogIcebergRecords(adapter, TENANT, hot)
    );
    return Promise.all(
      visible.map(async (record: LogArchiveRecord) =>
        decodeLogIcebergRow(
          await decryptLogIcebergRecord(
            record,
            { tenantKey: TENANT_KEY, sourceDataset: DATASET },
            async () => KEYS
          ),
          TENANT,
          record.event_id
        )
      )
    );
  }

  it('resolves the hot-only configuration with no retention job statement', async () => {
    expect(resolveLogIcebergConfig(env)).toMatchObject({ hotOnly: true, tableUuid: null });
    const prepared = await prepareLogIcebergRowWrite(env, adapter, input('audit-config'));
    expect(prepared.statements).toHaveLength(2);
    expect(prepared.statements.some(({ sql }) => sql.includes('admin_jobs'))).toBe(false);
  });

  it('co-commits the record with a caller statement and the receipt, reads it back and confirms the receipt', async () => {
    const prepared = await prepareLogIcebergRowWrite(env, adapter, input('audit-1'));
    await adapter.batch([
      callerStatement('commit-1'),
      adminAuditReceiptStatement(prepared.record, TENANT),
      ...prepared.statements,
    ]);
    await confirmAdminAuditReceipt(adapter, prepared.record, TENANT);
    expect(await records('audit-1')).toBe(1);
    const rows = await readHot();
    expect(rows.map((row) => [row.id, row.action, row.metadata_json])).toEqual([
      // The list row never carries the protected detail: metadata is moved into the nested envelope.
      ['audit-1', 'user.update', null],
    ]);
    // Only ciphertext is stored.
    const { rows: stored } = await pool.query<{ parts_json: string }>(
      "SELECT parts_json FROM log_iceberg_records WHERE record_kind='record' AND event_id=$1",
      ['audit-1']
    );
    expect(stored[0]?.parts_json).not.toContain('private audit-1');
    let counted = 0;
    await new SqlLogIcebergRecordStore(adapter).countTenant(
      { tenantId: TENANT, tenantKey: TENANT_KEY, sourceDataset: DATASET, now: Date.now() },
      (page) => {
        counted += page.length;
      }
    );
    expect(counted).toBe(1);
  });

  it('accepts a duplicate put idempotently: the same statements and a fresh preparation', async () => {
    const first = await prepareLogIcebergRowWrite(env, adapter, input('audit-dup'));
    const batch = [adminAuditReceiptStatement(first.record, TENANT), ...first.statements];
    await adapter.batch(batch);
    await adapter.batch(batch);
    // Same content, fresh encryption nonce: a retry, never an overwrite.
    const again = await prepareLogIcebergRowWrite(env, adapter, input('audit-dup'));
    expect(again.record.payload_hmac).toBe(first.record.payload_hmac);
    await adapter.batch([adminAuditReceiptStatement(again.record, TENANT), ...again.statements]);
    await confirmAdminAuditReceipt(adapter, first.record, TENANT);
    expect(await records('audit-dup')).toBe(1);
    expect(await receipts('audit-dup')).toBe(1);
    // Different content under the same event id is a collision, refused by the database.
    const other = await prepareLogIcebergRowWrite(
      env,
      adapter,
      input('audit-dup', null, 'user.delete')
    );
    await expect(adapter.batch(other.statements)).rejects.toThrow();
    expect((await readHot()).filter((row) => row.id === 'audit-dup')).toHaveLength(1);
  });

  it('leaves no record and no receipt when the caller statement of the batch fails', async () => {
    const prepared = await prepareLogIcebergRowWrite(env, adapter, input('audit-fail'));
    await expect(
      adapter.batch([
        callerStatement('fail-1'),
        adminAuditReceiptStatement(prepared.record, TENANT),
        ...prepared.statements,
        // The same caller row again: a primary-key violation after the log statements.
        callerStatement('fail-1'),
      ])
    ).rejects.toThrow();
    expect(await records('audit-fail')).toBe(0);
    expect(await receipts('audit-fail')).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM admin_coordination_state WHERE namespace='runtime_probe' AND state_key=$1",
        ['fail-1']
      )
    ).toBe(0);
    await expect(confirmAdminAuditReceipt(adapter, prepared.record, TENANT)).rejects.toThrow(
      'admin_audit_receipt_conflict'
    );
  });

  async function hold(
    record: LogArchiveRecord,
    state: 'holding' | 'aborted',
    expiresAt: number | null
  ): Promise<void> {
    await pool.query(
      `INSERT INTO log_iceberg_governance(id,governance_kind,tenant_id,operation_id,storage_generation,payload_hmac,state,expires_at,created_at,updated_at)
       VALUES($1,'restore_hold',$2,$3,$4,$5,$6,$7,$8,$8)`,
      [
        await logIcebergRecordId(record),
        TENANT,
        `restore-op-${record.event_id}`,
        record.storage_generation,
        record.payload_hmac,
        state,
        expiresAt,
        now,
      ]
    );
  }

  it('refuses a write under an aborted or expired restore hold (database clock), and the batch rolls back when the caller requires the row', async () => {
    // Aborted hold: the guarded INSERTs write nothing.
    const aborted = await prepareLogIcebergRowWrite(env, adapter, input('audit-hold-aborted'));
    await hold(aborted.record, 'aborted', null);
    await adapter.batch(aborted.statements);
    expect(await records('audit-hold-aborted')).toBe(0);
    // With the record statement required to write, the refusal rolls the whole batch back.
    await expect(
      adapter.batch([
        callerStatement('hold-1'),
        adminAuditReceiptStatement(aborted.record, TENANT),
        ...aborted.statements.map((statement) => ({ ...statement, expectedRowsAffected: 1 })),
      ])
    ).rejects.toThrow();
    expect(await records('audit-hold-aborted')).toBe(0);
    expect(await receipts('audit-hold-aborted')).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM admin_coordination_state WHERE namespace='runtime_probe' AND state_key=$1",
        ['hold-1']
      )
    ).toBe(0);

    // A matching hold that expired by the database clock refuses; one that has not, admits.
    const past = now - 60_000;
    const expired = await prepareLogIcebergRowWrite(
      env,
      adapter,
      input('audit-hold-expired', past)
    );
    await hold(expired.record, 'holding', past);
    await adapter.batch(expired.statements);
    expect(await records('audit-hold-expired')).toBe(0);
    const future = now + 86_400_000;
    const live = await prepareLogIcebergRowWrite(env, adapter, input('audit-hold-live', future));
    await hold(live.record, 'holding', future);
    await adapter.batch(live.statements);
    expect(await records('audit-hold-live')).toBe(1);
    // A hold whose scope differs (here: its expiry) refuses as well.
    const changed = await prepareLogIcebergRowWrite(
      env,
      adapter,
      input('audit-hold-scope', future)
    );
    await hold(changed.record, 'holding', future + 1);
    await adapter.batch(changed.statements);
    expect(await records('audit-hold-scope')).toBe(0);
  });
});
