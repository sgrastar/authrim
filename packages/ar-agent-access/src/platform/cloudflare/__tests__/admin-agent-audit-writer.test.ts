import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core/db/adapter';
import { decryptLogIcebergRecord } from '@authrim/ar-lib-core/services/log-iceberg-record';
import { decodeLogIcebergRow } from '@authrim/ar-lib-core/services/log-iceberg-row-codec';
import {
  createLogIcebergWritePort,
  type LogIcebergRuntimeEnv,
} from '@authrim/ar-lib-core/services/log-iceberg-runtime';
import { SqlLogIcebergRecordStore } from '@authrim/ar-lib-core/services/log-iceberg-store';
import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import type { AdminAgentAuditWrite } from '../../../core/audit';
import { createCloudflareAdminAgentAuditWriter } from '../admin-agent-audit-writer';

interface SqliteDatabase {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint };
  };
}

vi.mock(
  '@authrim/ar-lib-logging/iceberg/capabilities',
  async (original): Promise<Record<string, unknown>> => ({
    ...(await original<Record<string, unknown>>()),
    LOG_ARCHIVE_IMPLEMENTED_MODES: ['scheduled', 'pipeline'],
  })
);

function createInMemoryPlane(plane: 'core' | 'admin'): {
  db: SqliteDatabase;
  adapter: DatabaseAdapter;
} {
  const SqliteCtor = DatabaseSync as unknown as new (path: string) => SqliteDatabase;
  const db = new SqliteCtor(':memory:');
  const folder = new URL(`../../../../../../migrations/${plane}/d1/`, import.meta.url);
  for (const sql of readCurrentStreamSql(folder)) db.exec(sql);
  if (plane === 'admin') {
    db.exec(
      "CREATE VIEW IF NOT EXISTS log_iceberg_subject_erasures AS SELECT id, tenant_id, tenant_key, source_dataset, subject_id, state FROM log_iceberg_governance WHERE governance_kind = 'subject_erasure'"
    );
  }
  db.exec('PRAGMA foreign_keys=ON');
  const bindValues = (params: readonly unknown[] = []) =>
    params.map((v) =>
      v === undefined ? null : (v as string | number | bigint | Uint8Array | null)
    );
  const execute = async (sql: string, params?: unknown[]) => ({
    success: true,
    rowsAffected: Number(db.prepare(sql).run(...bindValues(params)).changes),
  });
  const adapter: DatabaseAdapter = {
    query: async <T>(sql: string, params?: unknown[]) =>
      db.prepare(sql).all(...bindValues(params)) as T[],
    queryOne: async <T>(sql: string, params?: unknown[]) =>
      (db.prepare(sql).get(...bindValues(params)) as T | undefined) ?? null,
    execute,
    batch: async (statements: PreparedStatement[]) => {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const statement of statements) {
          out.push(await execute(statement.sql, statement.params));
        }
        db.exec('COMMIT');
        return out;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    transaction: async () => {
      throw new Error('Use atomic batch');
    },
    getType: () => 'd1',
    close: async () => {},
    isHealthy: async () => ({ healthy: true, latencyMs: 0, type: 'd1' }),
  };
  return { db, adapter };
}

function createAuditProducerFixture(mode: 'scheduled' | 'pipeline') {
  const core = createInMemoryPlane('core');
  const admin = createInMemoryPlane('admin');
  const staging = new SqlLogIcebergRecordStore(admin.adapter);
  const now = Date.now();
  const keys = { rootKeyHex: 'ab'.repeat(32), contentHmacKeyHex: 'cd'.repeat(32), keyVersion: 1 };
  for (const [id, key] of [
    ['tenant-a', 'key-a'],
    ['tenant-b', 'key-b'],
  ] as const) {
    core.db
      .prepare(
        'INSERT INTO tenants(id,tenant_code,tenant_key,name,created_at,updated_at) VALUES(?,?,?,?,?,?)'
      )
      .run(id, id, key, id, now, now);
  }
  const accountId = 'a'.repeat(32);
  const config = {
    mode,
    generation: 'new-generation',
    schemaVersion: 1 as const,
    activatedAt: Math.max(0, now - 30 * 86_400_000),
    accountId,
    bucket: 'authrim-test',
    warehouse: `${accountId}_authrim-test`,
    catalogUri: `https://catalog.cloudflarestorage.com/${accountId}/authrim-test`,
    namespace: 'authrim',
    table: 'logs_v1',
    tableUuid: 'bba2d8f7-861e-4b6e-9df1-48faea8ae805',
    physicalFingerprint: 'a'.repeat(64),
    dbRetentionDays: mode === 'scheduled' ? 7 : null,
    exportIntervalMinutes: mode === 'scheduled' ? 10 : null,
  };
  const objects = new Map<string, { text: string; metadata: Record<string, string> }>();
  const queueMessages: unknown[] = [];
  const bucket = {
    async head(key: string) {
      const value = objects.get(key);
      return value
        ? {
            size: new TextEncoder().encode(value.text).byteLength,
            customMetadata: value.metadata,
            etag: key,
          }
        : null;
    },
    async put(key: string, value: string, options?: { customMetadata?: Record<string, string> }) {
      if (objects.has(key)) return null;
      objects.set(key, { text: value, metadata: options?.customMetadata ?? {} });
      return { key };
    },
    async get(key: string) {
      const value = objects.get(key);
      if (!value) return null;
      const bytes = new TextEncoder().encode(value.text);
      return {
        size: bytes.length,
        customMetadata: value.metadata,
        body: new ReadableStream({
          start(c) {
            c.enqueue(bytes);
            c.close();
          },
        }),
      };
    },
    async delete(key: string) {
      objects.delete(key);
    },
  };
  const env = {
    AUTHRIM_ENVIRONMENT_NAME: 'test',
    CONTROL: {
      acquireTenantBackupMutationPermit: async () => ({ admitted: true }),
      completeTenantBackupMutationPermit: async () => ({ completed: true }),
    },
    DB: core.adapter,
    DB_ADMIN: admin.adapter,
    AUTHRIM_LOG_ARCHIVE_MODE: mode,
    AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: config.generation,
    AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
    AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: new Date(config.activatedAt).toISOString(),
    AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: config.accountId,
    AUTHRIM_LOG_ARCHIVE_BUCKET: config.bucket,
    AUTHRIM_LOG_ARCHIVE_CATALOG_URI: config.catalogUri,
    AUTHRIM_LOG_ARCHIVE_WAREHOUSE: config.warehouse,
    AUTHRIM_LOG_ARCHIVE_NAMESPACE: config.namespace,
    AUTHRIM_LOG_ARCHIVE_TABLE: config.table,
    AUTHRIM_LOG_ARCHIVE_TABLE_UUID: config.tableUuid,
    AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: config.physicalFingerprint,
    ...(mode === 'scheduled'
      ? {
          AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS: '7',
          AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES: '10',
        }
      : {}),
    OBJECT_ENCRYPTION_ROOT_KEY: keys.rootKeyHex,
    LOG_ARCHIVE_CONTENT_HMAC_KEY: keys.contentHmacKeyHex,
    LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
      schema_version: 1,
      current_version: 1,
      roots: { 1: keys.rootKeyHex },
    }),
    LOG_ARCHIVE: bucket,
    LOGGING_DELIVERY_QUEUE: {
      send: async (value: unknown) => {
        queueMessages.push(value);
      },
    },
    LOG_ARCHIVE_STREAM: {
      send: async () => {},
    },
  } as unknown as LogIcebergRuntimeEnv;
  (env as unknown as { LOG_ARCHIVE_WRITER: unknown }).LOG_ARCHIVE_WRITER =
    createLogIcebergWritePort(env, config, Date.now, {
      resolveCorePublicationSource: async () => core.adapter,
    });
  const rows = async (sourceDataset: string, tenantId = 'tenant-a') => {
    const tenantKeyRow = core.db
      .prepare('SELECT tenant_key FROM tenants WHERE id=?')
      .get(tenantId) as { tenant_key?: string } | undefined;
    const tenantKey = String(tenantKeyRow?.tenant_key);
    const records =
      mode === 'scheduled'
        ? await staging.readTenant({
            tenantId,
            tenantKey,
            sourceDataset,
            now,
          })
        : (
            admin.db
              .prepare(
                "SELECT payload_key FROM log_iceberg_outbox WHERE tenant_id=? AND source_dataset=? AND state IN('pending','queued','ingested') ORDER BY id"
              )
              .all(tenantId, sourceDataset) as Array<{ payload_key: string }>
          ).map(
            (row) =>
              JSON.parse(objects.get(String(row.payload_key))!.text) as Parameters<
                typeof decryptLogIcebergRecord
              >[0]
          );
    return Promise.all(
      records.map(async (record) =>
        decodeLogIcebergRow(
          await decryptLogIcebergRecord(record, { tenantKey, sourceDataset }, async () => keys),
          tenantId,
          record.event_id
        )
      )
    );
  };
  return {
    now,
    env,
    adminDb: admin.db,
    adminAdapter: admin.adapter,
    objects,
    queueMessages,
    rows,
    close: () => {
      core.db.close();
      admin.db.close();
    },
  };
}

const audit = (at: number): AdminAgentAuditWrite => ({
  id: 'grant-audit-1',
  tenantId: 'tenant-a',
  adminUserId: 'admin-a',
  action: 'agent_grant.update',
  resourceType: 'agent_grant',
  resourceId: 'grant-a',
  severity: 'critical',
  actorType: 'agent',
  actorSub: 'actor-a',
  grantId: 'grant-a',
  metadata: { private_email: 'private@example.invalid' },
  createdAt: at,
});

for (const mode of ['scheduled', 'pipeline'] as const)
  describe(`${mode} atomic Admin audit`, () => {
    it('commits business evidence and only the selected durable destination', async () => {
      const f = createAuditProducerFixture(mode);
      try {
        f.adminDb.exec(
          "CREATE TABLE audit_business(id TEXT PRIMARY KEY, version INTEGER, mutation TEXT); INSERT INTO audit_business VALUES('one',1,NULL)"
        );
        const prepare = createCloudflareAdminAgentAuditWriter(f.env);
        const statements = await prepare(f.adminAdapter, audit(f.now), {
          from: 'audit_business',
          where: "id='one' AND version=2 AND mutation='accepted'",
          params: [],
        });
        await f.adminAdapter.batch([
          {
            sql: "UPDATE audit_business SET version=2,mutation='accepted' WHERE id='one' AND version=1",
          },
          ...statements,
        ]);
        expect(
          f.adminDb
            .prepare("SELECT COUNT(*) n FROM admin_audit_log WHERE event_kind = 'receipt'")
            .get()
        ).toMatchObject({
          n: 1,
        });
        const rows = await f.rows('admin.admin_audit_log');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          id: 'grant-audit-1',
          actor_sub: 'actor-a',
          grant_id: 'grant-a',
        });
        expect((rows[0] as Record<string, unknown>).metadata_json).not.toContain(
          'private@example.invalid'
        );
        expect(
          f.adminDb
            .prepare("SELECT COUNT(*) n FROM log_iceberg_records WHERE record_kind = 'record'")
            .get()
        ).toMatchObject({
          n: mode === 'scheduled' ? 1 : 0,
        });
        expect(f.objects.size).toBe(mode === 'pipeline' ? 1 : 0);
        expect(f.queueMessages).toHaveLength(0); // The durable minute scanner dispatches this batch.
        await f.adminAdapter.batch(await prepare(f.adminAdapter, audit(f.now)));
        expect(await f.rows('admin.admin_audit_log')).toHaveLength(1);
        await expect(async () =>
          f.adminAdapter.batch(
            await prepare(f.adminAdapter, {
              ...audit(f.now),
              metadata: { private_email: 'different@example.invalid' },
            })
          )
        ).rejects.toThrow();
        expect(await f.rows('admin.admin_audit_log')).toHaveLength(1);
      } finally {
        f.close();
      }
    });

    it('publishes nothing when the CAS changes zero rows or a later statement rolls back', async () => {
      const f = createAuditProducerFixture(mode);
      try {
        f.adminDb.exec(
          "CREATE TABLE audit_business(id TEXT PRIMARY KEY, version INTEGER, mutation TEXT); INSERT INTO audit_business VALUES('one',1,NULL)"
        );
        const prepare = createCloudflareAdminAgentAuditWriter(f.env);
        const guard = {
          from: 'audit_business',
          where: "id='one' AND version=2 AND mutation='accepted'",
          params: [],
        };
        await f.adminAdapter.batch([
          { sql: "UPDATE audit_business SET version=2,mutation='accepted' WHERE version=9" },
          ...(await prepare(f.adminAdapter, audit(f.now), guard)),
        ]);
        expect(await f.rows('admin.admin_audit_log')).toHaveLength(0);
        expect(
          f.adminDb
            .prepare("SELECT COUNT(*) n FROM admin_audit_log WHERE event_kind = 'receipt'")
            .get()
        ).toMatchObject({
          n: 0,
        });
        await expect(
          f.adminAdapter.batch([
            { sql: "UPDATE audit_business SET version=2,mutation='accepted' WHERE version=1" },
            ...(await prepare(f.adminAdapter, audit(f.now), guard)),
            { sql: 'INSERT INTO audit_business(id) VALUES(NULL)' },
            { sql: 'SELECT * FROM missing_audit_business_table' },
          ])
        ).rejects.toThrow();
        expect(
          f.adminDb.prepare("SELECT version FROM audit_business WHERE id='one'").get()
        ).toMatchObject({ version: 1 });
        expect(await f.rows('admin.admin_audit_log')).toHaveLength(0);
        expect(
          f.adminDb
            .prepare("SELECT COUNT(*) n FROM admin_audit_log WHERE event_kind = 'receipt'")
            .get()
        ).toMatchObject({
          n: 0,
        });
        expect(f.queueMessages).toHaveLength(0);
        if (mode === 'pipeline')
          expect(f.adminDb.prepare('SELECT state FROM log_iceberg_outbox').all()).toEqual([
            { state: 'preparing' },
          ]);
      } finally {
        f.close();
      }
    });
  });
