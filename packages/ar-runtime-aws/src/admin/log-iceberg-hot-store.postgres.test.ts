// The log store's hot (database) side on a real PostgreSQL migrated with the admin-postgresql stream,
// in the hot-only configuration (AUTHRIM_LOG_ARCHIVE_HOT_ONLY=enabled, no remote archive): a prepared
// row write co-committed with a caller statement and the admin audit receipt, read back through
// the hot read and decrypted; an idempotent duplicate; a failed batch that leaves nothing; the
// restore-hold guard judged by the database clock; and the hot-only deletion duties (expiry by the
// database clock, subject erasure to completion, tenant purge of one tenant only), the permanent
// write fence of a purged tenant, the write fence grace against a writer transaction left open
// on a second connection across the first deletion pass, and the re-verification that deletes a
// record which became visible only after its purge or erasure completed. Skipped without
// AUTHRIM_AWS_TEST_DATABASE_URL.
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
import {
  expireLogIcebergHotOnlyRecords,
  purgeLogIcebergHotOnlyTenants,
  requestLogIcebergHotOnlyTenantPurge,
  reverifyLogIcebergHotOnlyTenantPurges,
  type LogIcebergHotOnlyDeletionPorts,
} from '@authrim/ar-lib-core/services/log-iceberg-hot-only-deletion';
import {
  eraseLogIcebergSubjectPage,
  reverifyLogIcebergHotOnlySubjectErasures,
} from '@authrim/ar-lib-core/services/log-iceberg-subject-erasure';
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
const SUBJECT = '008fdf61-b30f-4b8a-97a5-16b9c5c8bdbd';
const OTHER_SUBJECT = '7d0c1a52-6f3e-4b8a-9c2d-1e5f4a3b2c1d';
const RACE_SUBJECT = '3b9e2f4a-1c5d-4e6f-8a7b-9c0d1e2f3a4b';
const RACE_TENANT = 'tenant-c';
const STRAGGLER_TENANT = 'tenant-d';
const STRAGGLER_SUBJECT = '5c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const TENANT_KEYS: Record<string, string> = {
  [TENANT]: TENANT_KEY,
  [RACE_TENANT]: 'tk-tenant-c',
  [STRAGGLER_TENANT]: 'tk-tenant-d',
};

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
      const key = TENANT_KEYS[tenantId];
      if (!key) throw new Error('unexpected_tenant');
      return key;
    },
  },
} as unknown as LogIcebergRuntimeEnv;

(databaseUrl ? describe : describe.skip)('log store hot side on PostgreSQL (hot-only)', () => {
  const databaseName = `authrim_log_hot_pg_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let databaseCreated = false;
  let adapter: PostgresAdapter;
  let pool: Pool;
  let targetUrl: string;
  const now = Date.now();

  beforeAll(async () => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${databaseName}`;
    targetUrl = url.toString();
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
    // The purged-tenant fence reads admin_jobs; no retention job row is written.
    expect(prepared.statements.some(({ sql }) => sql.includes('INSERT INTO admin_jobs'))).toBe(
      false
    );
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

  const config = resolveLogIcebergConfig(env);
  // The tenant backup permit is Control's; on this database-only test it admits every tenant.
  // The write fence grace is zero here: the tests below that are about the grace pass their own.
  const ports = (fenceGraceMs = 0): LogIcebergHotOnlyDeletionPorts => ({
    admin: adapter,
    cover: (_, run) => run(),
    fenceGraceMs,
  });
  async function write(row: LogIcebergRowWrite): Promise<void> {
    await adapter.batch((await prepareLogIcebergRowWrite(env, adapter, row)).statements);
  }

  it('pages the records newest first by position, ids ordered by byte within one instant', async () => {
    // Every record of this file shares one event time, so the id alone orders them. 'B' sorts
    // before 'a' by byte and after it in most locales: the page order must be the byte order.
    for (const id of ['page-a', 'page-B', 'page-c']) {
      const prepared = await prepareLogIcebergRowWrite(env, adapter, input(id));
      await adapter.batch(prepared.statements);
    }
    const store = new SqlLogIcebergRecordStore(adapter);
    const scope = { tenantId: TENANT, tenantKey: TENANT_KEY, sourceDataset: DATASET };
    const all = (await store.readTenant({ ...scope, now: Date.now() })).map(
      (record) => record.event_id
    );
    const expected = [...all].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    expect(expected.indexOf('page-c')).toBeLessThan(expected.indexOf('page-a'));
    expect(expected.indexOf('page-a')).toBeLessThan(expected.indexOf('page-B'));
    const got: string[] = [];
    let after: { at: number; id: string } | undefined;
    for (let guard = 0; guard < 50; guard++) {
      const page = await store.readTenantNewestFirst({
        ...scope,
        now: Date.now(),
        limit: 2,
        ...(after ? { after } : {}),
      });
      expect(page.ordered).toBe(true);
      got.push(...page.records.map((record) => record.event_id));
      if (!page.hasMore) break;
      expect(page.records).toHaveLength(2);
      after = page.last;
    }
    expect(got).toEqual(expected);
  });

  it('expires only records whose expiry passed by the database clock, keeping records without one', async () => {
    const past = Date.now() - 60_000;
    await write(input('expiry-past', past));
    await write(input('expiry-future', Date.now() + 86_400_000));
    await write(input('expiry-none', null));
    const pastId = await logIcebergRecordId({
      tenant_key: TENANT_KEY,
      source_dataset: DATASET,
      event_id: 'expiry-past',
    });
    expect(await records('expiry-past')).toBe(1);
    const result = await expireLogIcebergHotOnlyRecords(config, ports());
    expect(result).toMatchObject({ failed: 0, deferred: 0, complete: true });
    expect(result.removed).toBeGreaterThanOrEqual(1);
    expect(await records('expiry-past')).toBe(0);
    expect(await records('expiry-future')).toBe(1);
    expect(await records('expiry-none')).toBe(1);
    expect(await records('audit-1')).toBe(1);
    // The receipt stays as an erased tombstone, so a retry is not written again.
    const { rows } = await pool.query<{ state: string; expires_at: string }>(
      "SELECT state,expires_at FROM log_iceberg_records WHERE record_kind='event_receipt' AND id=$1",
      [`event_receipt:${pastId}`]
    );
    expect(rows.map((row) => [row.state, Number(row.expires_at)])).toEqual([['erased', past]]);
    await write(input('expiry-past', past));
    expect(await records('expiry-past')).toBe(0);
    expect(await expireLogIcebergHotOnlyRecords(config, ports())).toEqual({
      removed: 0,
      failed: 0,
      deferred: 0,
      complete: true,
    });
  });

  it('erases a subject physically and completes, keeping the deny for later writes', async () => {
    const pii = (eventId: string, subjectId: string): LogIcebergRowWrite => ({
      ...input(eventId),
      sourceDataset: 'pii.pii_log',
      logType: 'pii',
      overview: { subject_id: subjectId },
    });
    for (const id of ['pii-1', 'pii-2', 'pii-3']) await write(pii(id, SUBJECT));
    await write(pii('pii-other', OTHER_SUBJECT));
    const piiRecords = () =>
      count(
        "SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record' AND source_dataset='pii.pii_log'",
        []
      );
    expect(await piiRecords()).toBe(4);
    const unused = () => {
      throw new Error('hot_only_must_not_reach_the_archive');
    };
    const erase = () =>
      eraseLogIcebergSubjectPage(
        config,
        {
          admin: adapter,
          catalog: { loadTable: unused, commit: unused },
          store: unused,
          fenceGraceMs: 0,
        },
        {
          tenantId: TENANT,
          sourceDataset: 'pii.pii_log',
          subjectId: SUBJECT,
          tenantKey: TENANT_KEY,
        }
      );
    expect(await erase()).toEqual({ complete: true, removed: 3 });
    expect(await piiRecords()).toBe(1);
    const { rows } = await pool.query<{ state: string; removed_count: string }>(
      "SELECT state,removed_count FROM log_iceberg_governance WHERE governance_kind='subject_erasure' AND subject_id=$1",
      [SUBJECT]
    );
    expect(rows.map((row) => [row.state, Number(row.removed_count)])).toEqual([['completed', 3]]);
    // The lease row is released.
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM admin_coordination_state WHERE namespace='scheduled_task_lease' AND state_key='log_iceberg:hot_only'",
        []
      )
    ).toBe(0);
    // The deny keeps a later write of the subject out; a repeat is complete at once.
    await write(pii('pii-late', SUBJECT));
    expect(await piiRecords()).toBe(1);
    expect(await erase()).toEqual({ complete: true, removed: 3 });
  });

  /**
   * A writer transaction on its own connection runs its guarded INSERTs, then waits until
   * `release()`; `ran` resolves once the INSERTs are done.
   */
  function openWriter(statements: readonly PreparedStatement[]) {
    const writer = createAwsAdminDatabaseAdapter(targetUrl);
    let release!: () => void;
    let ran!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const inserted = new Promise<void>((resolve) => (ran = resolve));
    const committed = writer
      .transaction(async (tx) => {
        for (const statement of statements) await tx.execute(statement.sql, statement.params);
        ran();
        await gate;
      })
      .finally(() => writer.close());
    return { inserted, release, committed };
  }
  const GRACE = 600_000;

  it('completes an erasure only once a pass starts the grace after the deny: a writer open across the first pass is caught', async () => {
    const pii: LogIcebergRowWrite = {
      ...input('race-pii-1'),
      sourceDataset: 'pii.pii_log',
      logType: 'pii',
      overview: { subject_id: RACE_SUBJECT },
    };
    const prepared = await prepareLogIcebergRowWrite(env, adapter, pii);
    // The writer's guarded INSERTs run before the deny exists, and it has not committed.
    const writer = openWriter(prepared.statements);
    await writer.inserted;
    const unused = () => {
      throw new Error('hot_only_must_not_reach_the_archive');
    };
    const erase = () =>
      eraseLogIcebergSubjectPage(
        config,
        {
          admin: adapter,
          catalog: { loadTable: unused, commit: unused },
          store: unused,
          fenceGraceMs: GRACE,
        },
        {
          tenantId: TENANT,
          sourceDataset: 'pii.pii_log',
          subjectId: RACE_SUBJECT,
          tenantKey: TENANT_KEY,
        }
      );
    const raceRecords = () =>
      count(
        "SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record' AND source_dataset='pii.pii_log' AND event_id=$1",
        ['race-pii-1']
      );
    const erasureState = async () =>
      (
        await pool.query<{ state: string }>(
          "SELECT state FROM log_iceberg_governance WHERE governance_kind='subject_erasure' AND subject_id=$1",
          [RACE_SUBJECT]
        )
      ).rows.map((row) => row.state);
    // The first pass sees no row (uncommitted) but must not complete within the grace.
    expect(await erase()).toEqual({ complete: false, removed: 0 });
    expect(await erasureState()).toEqual(['pending']);
    writer.release();
    await writer.committed;
    // The writer committed after the deny: its record is there.
    expect(await raceRecords()).toBe(1);
    // Still within the grace: the record goes, the erasure stays open.
    expect(await erase()).toEqual({ complete: false, removed: 1 });
    expect(await erasureState()).toEqual(['pending']);
    expect(await raceRecords()).toBe(0);
    // The grace has passed since the deny's own database time: the next pass completes.
    await pool.query(
      "UPDATE log_iceberg_governance SET created_at=created_at-$1 WHERE governance_kind='subject_erasure' AND subject_id=$2",
      [GRACE + 1_000, RACE_SUBJECT]
    );
    expect(await erase()).toEqual({ complete: true, removed: 1 });
    expect(await erasureState()).toEqual(['completed']);
  });

  it('completes a tenant purge only once a pass starts the grace after the request: a writer open across the first pass is caught', async () => {
    const row = (eventId: string): LogIcebergRowWrite => ({
      ...input(eventId),
      tenantId: RACE_TENANT,
      row: { ...input(eventId).row, tenant_id: RACE_TENANT },
    });
    const tenantRecords = () =>
      count(
        "SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=$1",
        [RACE_TENANT]
      );
    const prepared = await prepareLogIcebergRowWrite(env, adapter, row('race-c-1'));
    const writer = openWriter(prepared.statements);
    await writer.inserted;
    expect(await requestLogIcebergHotOnlyTenantPurge(config, adapter, RACE_TENANT)).toBe(1);
    const purgeState = async () =>
      (
        await pool.query<{ purge_state: string }>(
          "SELECT purge_state FROM admin_jobs WHERE job_type='log_iceberg_hot_only_purge' AND tenant_id=$1",
          [RACE_TENANT]
        )
      ).rows.map((value) => value.purge_state);
    // The first pass sees no row (uncommitted) but must not complete within the grace.
    expect(await purgeLogIcebergHotOnlyTenants(config, ports(GRACE))).toMatchObject({
      removed: 0,
      completed: 0,
      complete: false,
    });
    expect(await purgeState()).toEqual(['requested']);
    writer.release();
    await writer.committed;
    expect(await tenantRecords()).toBe(1);
    // A write after the request commits is fenced at once.
    await write(row('race-c-2'));
    expect(await tenantRecords()).toBe(1);
    await pool.query(
      "UPDATE admin_jobs SET created_at=created_at-$1 WHERE job_type='log_iceberg_hot_only_purge' AND tenant_id=$2",
      [GRACE + 1_000, RACE_TENANT]
    );
    expect(await purgeLogIcebergHotOnlyTenants(config, ports(GRACE))).toMatchObject({
      removed: 1,
      completed: 1,
      complete: true,
    });
    expect(await tenantRecords()).toBe(0);
    expect(await purgeState()).toEqual(['completed']);
  });

  it('purges every record of the requested tenant only, once, and completes the request', async () => {
    await pool.query(
      `INSERT INTO log_iceberg_records(id,record_kind,tenant_id,tenant_key,source_dataset,event_id,state,event_at,created_at)
       VALUES($1,'record','tenant-b','tk-tenant-b',$2,'b-1','published',$3,$3)`,
      ['f'.repeat(64), DATASET, now]
    );
    const tenantRecords = (tenantId: string) =>
      count(
        "SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=$1",
        [tenantId]
      );
    expect(await tenantRecords(TENANT)).toBeGreaterThan(0);
    expect(await requestLogIcebergHotOnlyTenantPurge(config, adapter, TENANT)).toBe(1);
    expect(await requestLogIcebergHotOnlyTenantPurge(config, adapter, TENANT)).toBe(0);
    let result;
    for (let run = 0; run < 10; run++) {
      result = await purgeLogIcebergHotOnlyTenants(config, ports());
      if (result.completed) break;
    }
    expect(result).toMatchObject({ failed: 0, deferred: 0, completed: 1, complete: true });
    expect(await tenantRecords(TENANT)).toBe(0);
    expect(await tenantRecords('tenant-b')).toBe(1);
    const { rows } = await pool.query<{ status: string; purge_state: string }>(
      "SELECT status,purge_state FROM admin_jobs WHERE job_type='log_iceberg_hot_only_purge' AND tenant_id=$1",
      [TENANT]
    );
    expect(rows).toEqual([{ status: 'completed', purge_state: 'completed' }]);
  });
  it('keeps a purged tenant out for good, and rolls back a co-committed write that requires its record', async () => {
    // The purge of the test above completed for this tenant.
    await write(input('fence-late'));
    expect(await records('fence-late')).toBe(0);
    const prepared = await prepareLogIcebergRowWrite(
      env,
      adapter,
      input('fence-co-commit'),
      undefined,
      {
        requireRecordWritten: true,
      }
    );
    await expect(
      adapter.batch([
        callerStatement('fence-1'),
        adminAuditReceiptStatement(prepared.record, TENANT),
        ...prepared.statements,
      ])
    ).rejects.toThrow('database_batch_rows_affected_mismatch');
    expect(await records('fence-co-commit')).toBe(0);
    expect(await receipts('fence-co-commit')).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM admin_coordination_state WHERE namespace='runtime_probe' AND state_key=$1",
        ['fence-1']
      )
    ).toBe(0);
  });
  it('re-verification deletes a record that became visible behind a completed erasure or purge', async () => {
    const tenantId = STRAGGLER_TENANT;
    const tenantKey = TENANT_KEYS[tenantId];
    const row = (eventId: string, subjectId?: string): LogIcebergRowWrite => ({
      ...input(eventId),
      tenantId,
      row: { ...input(eventId).row, tenant_id: tenantId },
      ...(subjectId
        ? { sourceDataset: 'pii.pii_log', logType: 'pii', overview: { subject_id: subjectId } }
        : {}),
    });
    const tenantRecords = () =>
      count(
        "SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=$1",
        [tenantId]
      );
    /**
     * Takes an event's record and receipt rows out, as if its writer had not committed yet;
     * `commit()` puts them back exactly, bypassing every guard: a writer that was mid-commit when
     * the fence committed and became visible only after the fence completed.
     */
    const holdBack = async (eventId: string) => {
      const { rows } = await pool.query<Record<string, unknown>>(
        "SELECT * FROM log_iceberg_records WHERE tenant_id=$1 AND (id IN (SELECT id FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=$1 AND event_id=$2) OR id IN (SELECT 'event_receipt:' || id FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=$1 AND event_id=$2)) ORDER BY record_kind",
        [tenantId, eventId]
      );
      expect(rows.map((value) => value.record_kind)).toEqual(['event_receipt', 'record']);
      await pool.query('DELETE FROM log_iceberg_records WHERE id = ANY($1::text[])', [
        rows.map((value) => value.id),
      ]);
      return {
        async commit() {
          for (const value of rows) {
            const columns = Object.keys(value);
            await pool.query(
              `INSERT INTO log_iceberg_records(${columns.join(',')}) VALUES(${columns
                .map((_, i) => `$${i + 1}`)
                .join(',')})`,
              columns.map((column) => value[column])
            );
          }
        },
      };
    };

    // Subject erasure.
    await write(row('d-pii-1', STRAGGLER_SUBJECT));
    await write(row('d-pii-late', STRAGGLER_SUBJECT));
    const lateCopy = await holdBack('d-pii-late');
    const unused = () => {
      throw new Error('hot_only_must_not_reach_the_archive');
    };
    expect(
      await eraseLogIcebergSubjectPage(
        config,
        {
          admin: adapter,
          catalog: { loadTable: unused, commit: unused },
          store: unused,
          fenceGraceMs: 0,
        },
        { tenantId, sourceDataset: 'pii.pii_log', subjectId: STRAGGLER_SUBJECT, tenantKey }
      )
    ).toEqual({ complete: true, removed: 1 });
    await lateCopy.commit();
    expect(await tenantRecords()).toBe(1);
    // This erasure is the one verified least recently, so the next visit takes it.
    await pool.query(
      "UPDATE log_iceberg_governance SET updated_at=0 WHERE governance_kind='subject_erasure' AND subject_id=$1",
      [STRAGGLER_SUBJECT]
    );
    expect(await reverifyLogIcebergHotOnlySubjectErasures(config, ports())).toMatchObject({
      stragglers: 1,
      failed: 0,
      deferred: 0,
    });
    expect(await tenantRecords()).toBe(0);
    const erasure = await pool.query<{ state: string; removed_count: string; updated_at: string }>(
      "SELECT state,removed_count,updated_at FROM log_iceberg_governance WHERE governance_kind='subject_erasure' AND subject_id=$1",
      [STRAGGLER_SUBJECT]
    );
    expect(erasure.rows.map((value) => [value.state, Number(value.removed_count)])).toEqual([
      ['completed', 2],
    ]);
    // Moved to the back of the rotation by the database clock.
    expect(Number(erasure.rows[0]?.updated_at)).toBeGreaterThan(0);

    // Tenant purge.
    await write(row('d-1'));
    await write(row('d-late'));
    const lateRecord = await holdBack('d-late');
    expect(await requestLogIcebergHotOnlyTenantPurge(config, adapter, tenantId)).toBe(1);
    let result;
    for (let run = 0; run < 10; run++) {
      result = await purgeLogIcebergHotOnlyTenants(config, ports());
      if (result.completed) break;
    }
    expect(result).toMatchObject({ completed: 1 });
    await lateRecord.commit();
    expect(await tenantRecords()).toBe(1);
    await pool.query(
      "UPDATE admin_jobs SET updated_at=0 WHERE job_type='log_iceberg_hot_only_purge' AND tenant_id=$1",
      [tenantId]
    );
    expect(await reverifyLogIcebergHotOnlyTenantPurges(config, ports())).toMatchObject({
      stragglers: 1,
      failed: 0,
      deferred: 0,
    });
    expect(await tenantRecords()).toBe(0);
    const purge = await pool.query<{ status: string; purge_state: string }>(
      "SELECT status,purge_state FROM admin_jobs WHERE job_type='log_iceberg_hot_only_purge' AND tenant_id=$1",
      [tenantId]
    );
    expect(purge.rows).toEqual([{ status: 'completed', purge_state: 'completed' }]);
  });
});
