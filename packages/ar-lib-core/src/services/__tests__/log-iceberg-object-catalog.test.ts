import { randomBytes } from 'node:crypto';
import type { R2Bucket } from '@cloudflare/workers-types';
import { describe, expect, it } from 'vitest';
import {
  createEmptyScheduledLogArchiveTableMetadata,
  IcebergCatalogConflictError,
  logArchivePhysicalFingerprint,
} from '@authrim/ar-lib-logging/iceberg';
import { readRenderedMigrationSql } from '../../../../../test/helpers/migration-source.mjs';
import type { DatabaseAdapter } from '../../db/adapter';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { createSqlObjectStoreIcebergCatalog } from '../log-iceberg-object-catalog';
import { resolveLogIcebergConfig, type LogIcebergRemoteConfig } from '../log-iceberg-config';
import { prepareLogIcebergRowWrite } from '../log-iceberg-emitter';
import { runLogIcebergExport } from '../log-iceberg-export';
import { readLogIcebergDataset, readLogIcebergNewestFirstPage } from '../log-iceberg-read';
import { runLogIcebergRetention, runLogIcebergSnapshotMaintenance } from '../log-iceberg-retention';
import { createLogIcebergWritePort, type LogIcebergRuntimeEnv } from '../log-iceberg-runtime';
import { eraseLogIcebergSubject } from '../log-iceberg-subject-erasure';
import { consolidatedAdminLogSchemaSql } from './log-iceberg-test-fixture';

function createMemoryR2Bucket(): R2Bucket & {
  files: Map<string, { bytes: Uint8Array; etag: string; customMetadata: Record<string, string> }>;
} {
  const files = new Map<
    string,
    { bytes: Uint8Array; etag: string; uploaded: Date; customMetadata: Record<string, string> }
  >();
  let seq = 0;

  const toMeta = (
    key: string,
    entry: {
      bytes: Uint8Array;
      etag: string;
      uploaded: Date;
      customMetadata: Record<string, string>;
    },
    sizeOverride?: number
  ): R2Object => ({
    key,
    version: entry.etag,
    size: sizeOverride ?? entry.bytes.byteLength,
    etag: entry.etag,
    httpEtag: `"${entry.etag}"`,
    checksums: { toJSON: () => ({}) },
    uploaded: entry.uploaded,
    httpMetadata: {},
    customMetadata: { ...entry.customMetadata },
    storageClass: 'Standard',
    writeHttpMetadata() {},
  });

  const toBody = (meta: R2Object, slice: Uint8Array): R2ObjectBody =>
    Object.assign(Object.create(meta) as R2Object, meta, {
      body: new ReadableStream<Uint8Array>({
        start(c) {
          if (slice.byteLength > 0) c.enqueue(slice);
          c.close();
        },
      }),
      bodyUsed: false,
      async arrayBuffer() {
        const out = new ArrayBuffer(slice.byteLength);
        new Uint8Array(out).set(slice);
        return out;
      },
      async bytes() {
        return new Uint8Array(slice);
      },
      async text() {
        return new TextDecoder().decode(slice);
      },
      async json<T>() {
        return JSON.parse(new TextDecoder().decode(slice)) as T;
      },
      async blob() {
        const out = new ArrayBuffer(slice.byteLength);
        new Uint8Array(out).set(slice);
        return new Blob([out]);
      },
    });

  const bucket = {
    files,
    async head(key: string) {
      const found = files.get(key);
      return found ? toMeta(key, found) : null;
    },
    async get(key: string, options?: R2GetOptions) {
      const found = files.get(key);
      if (!found) return null;
      let slice = found.bytes;
      const range = options?.range as
        | { offset?: number; length?: number; suffix?: number }
        | undefined;
      if (range && typeof range === 'object') {
        if (typeof range.suffix === 'number') {
          slice = found.bytes.subarray(Math.max(0, found.bytes.byteLength - range.suffix));
        } else {
          const start = range.offset ?? 0;
          const end = range.length !== undefined ? start + range.length : found.bytes.byteLength;
          slice = found.bytes.subarray(start, end);
        }
      }
      return toBody(toMeta(key, found, found.bytes.byteLength), slice);
    },
    async put(
      key: string,
      value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
      options?: R2PutOptions
    ) {
      const cond = options?.onlyIf as
        | { etagDoesNotMatch?: string; etagMatches?: string }
        | undefined;
      const existing = files.get(key);
      if (cond?.etagDoesNotMatch === '*' && existing) return null;
      if (cond?.etagMatches && existing?.etag !== cond.etagMatches) return null;
      let bytes: Uint8Array;
      if (value === null) bytes = new Uint8Array(0);
      else if (typeof value === 'string') bytes = new TextEncoder().encode(value);
      else if (value instanceof Uint8Array) bytes = new Uint8Array(value);
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value.slice(0));
      else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(
          value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
        );
      } else {
        bytes = new Uint8Array(await (value as Blob).arrayBuffer());
      }
      seq += 1;
      const entry = {
        bytes,
        etag: `etag-${seq}`,
        uploaded: new Date(),
        customMetadata: options?.customMetadata ? { ...options.customMetadata } : {},
      };
      files.set(key, entry);
      return toMeta(key, entry);
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        files.delete(key);
      }
    },
    async list(options?: R2ListOptions) {
      const prefix = options?.prefix ?? '';
      const matched = [...files.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      const limit = options?.limit ?? 1000;
      const page = matched.slice(0, limit);
      return {
        objects: page.map(([k, v]) => toMeta(k, v)),
        truncated: matched.length > limit,
        delimitedPrefixes: [],
      };
    },
  };
  return bucket as unknown as R2Bucket & {
    files: Map<string, { bytes: Uint8Array; etag: string; customMetadata: Record<string, string> }>;
  };
}

function assertNoUntypedPostgresIsNullParameter(sql: string): void {
  // PostgreSQL cannot infer parameter types for bare `? IS NULL` (`$N IS NULL`); parameters must
  // be explicitly cast (`CAST(? AS BIGINT) IS NULL` or `CAST(? AS TEXT) IS NULL`).
  expect(sql).not.toMatch(/\?\s*IS\s+NULL/iu);
}

function createSqliteAdapter(): DatabaseAdapter {
  const fixture = sqliteAdapter();
  fixture.db.exec(consolidatedAdminLogSchemaSql());
  fixture.db.exec(
    readRenderedMigrationSql(
      new URL('../../../../../migrations/admin/d1/', import.meta.url),
      '009_log_iceberg_outbox_neighbours_index.sql'
    )
  );
  fixture.db.exec(
    readRenderedMigrationSql(
      new URL('../../../../../migrations/admin/d1/', import.meta.url),
      '011_admin_coordination_tenant_runtime_bootstrap.sql'
    )
  );
  fixture.db.exec(`
    INSERT OR IGNORE INTO tenants (id, tenant_code, name, tenant_key, created_at, updated_at)
    VALUES ('default', 'default', 'Default', 'tkey_default_0001', 0, 0);
    UPDATE tenants SET tenant_key = 'tkey_default_0001' WHERE id = 'default';
  `);
  const inner = fixture.adapter;
  return {
    getType: () => inner.getType(),
    query: (sql, params, options) => {
      assertNoUntypedPostgresIsNullParameter(sql);
      return inner.query(sql, params, options);
    },
    queryOne: (sql, params, options) => {
      assertNoUntypedPostgresIsNullParameter(sql);
      return inner.queryOne(sql, params, options);
    },
    execute: (sql, params) => {
      assertNoUntypedPostgresIsNullParameter(sql);
      return inner.execute(sql, params);
    },
    batch: (statements) => {
      for (const stmt of statements) {
        assertNoUntypedPostgresIsNullParameter(stmt.sql);
      }
      return inner.batch(statements);
    },
    transaction: (fn) => inner.transaction(fn),
    isHealthy: () => inner.isHealthy(),
    close: () => inner.close(),
  };
}

describe('createSqlObjectStoreIcebergCatalog end-to-end Iceberg S3 export, cold read, retention, GC & subject erasure', () => {
  it('exports hot SQL rows to Iceberg Parquet in object storage, deletes verified hot rows, reads cold Parquet, enforces CAS, and purges expired snapshots + GDPR subjects', async () => {
    const admin = createSqliteAdapter();
    const bucket = createMemoryR2Bucket();
    const rootKey = randomBytes(32).toString('hex');
    const hmacKey = randomBytes(32).toString('hex');
    const tableUuid = '11111111-2222-4333-8444-555555555555';
    const generation = 'aws-admin-audit-testgen001';
    const bucketName = 'fresh-test-123456789012-ap-northeast-1-logs';
    const physicalFingerprint = await logArchivePhysicalFingerprint(
      createEmptyScheduledLogArchiveTableMetadata({
        tableUuid,
        location: `s3://${bucketName}/authrim_logs/log_events`,
        storageGeneration: generation,
      })
    );

    const kvMap = new Map<string, string>();
    const kv = {
      get: async (k: string) => kvMap.get(k) ?? null,
      put: async (k: string, v: string) => {
        kvMap.set(k, v);
      },
      delete: async (k: string) => {
        kvMap.delete(k);
      },
    };

    const baseEnv: LogIcebergRuntimeEnv = {
      DB: admin,
      DB_ADMIN: admin,
      AUTHRIM_CONFIG: kv as never,
      AUTHRIM_WORKER_SCRIPT_NAME: 'fresh-test-ar-management',
      AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
      AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: generation,
      AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
      AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: '2026-01-01T00:00:00.000Z',
      AUTHRIM_LOG_ARCHIVE_CATALOG_URI: `https://authrim-iceberg-catalog.aws.internal/123456789012/${bucketName}`,
      AUTHRIM_LOG_ARCHIVE_WAREHOUSE: `123456789012_${bucketName}`,
      AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: '123456789012',
      AUTHRIM_LOG_ARCHIVE_BUCKET: bucketName,
      AUTHRIM_LOG_ARCHIVE_NAMESPACE: 'authrim_logs',
      AUTHRIM_LOG_ARCHIVE_TABLE: 'log_events',
      AUTHRIM_LOG_ARCHIVE_TABLE_UUID: tableUuid,
      AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: physicalFingerprint,
      AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS: '7',
      AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES: '1',
      LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
        schema_version: 1,
        current_version: 1,
        roots: { 1: rootKey },
      }),
      OBJECT_ENCRYPTION_ROOT_KEY: rootKey,
      OBJECT_ENCRYPTION_KEY_VERSION: '1',
      LOG_ARCHIVE_CONTENT_HMAC_KEY: hmacKey,
      LOG_ARCHIVE: bucket,
      LOG_ARCHIVE_CATALOG_PORT: (cfg: LogIcebergRemoteConfig, access: 'read' | 'write') =>
        createSqlObjectStoreIcebergCatalog({
          admin,
          bucket,
          config: cfg,
          access,
        }),
      CONTROL: {
        acquireTenantBackupMutationPermit: async () => ({ admitted: true }),
        completeTenantBackupMutationPermit: async () => {},
        acquireEnvironmentBackupMutationPermit: async () => ({ admitted: true }),
        completeEnvironmentBackupMutationPermit: async () => {},
      },
    };

    const config = resolveLogIcebergConfig(baseEnv) as LogIcebergRemoteConfig;
    baseEnv.LOG_ARCHIVE_WRITER = createLogIcebergWritePort(baseEnv, config, Date.now, {
      resolveCorePublicationSource: async () => admin,
    });

    // 1. Empty catalog loadTable performs zero DB or S3 writes.
    const readOnlyCatalog = createSqlObjectStoreIcebergCatalog({
      admin,
      bucket,
      config,
      access: 'read',
    });
    const initial = await readOnlyCatalog.loadTable();
    expect(initial.metadata['table-uuid']).toBe(tableUuid);
    expect(initial.metadata['current-snapshot-id'] ?? null).toBeNull();
    expect(bucket.files.size).toBe(0);

    // 2. Serving write with AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE=enabled skips admin_jobs write.
    const nowMs = Date.now();
    const oldEventAt = nowMs - 10 * 24 * 60 * 60 * 1000; // 10 days old (> 7-day DB retention)
    const expiredEventAt = nowMs - 20 * 24 * 60 * 60 * 1000;

    const servingEnv: LogIcebergRuntimeEnv = {
      ...baseEnv,
      AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE: 'enabled',
    };

    const write1 = await prepareLogIcebergRowWrite(servingEnv, admin, {
      tenantId: 'default',
      sourceDataset: 'admin.admin_audit_log',
      logType: 'settings.updated',
      eventAt: oldEventAt,
      expiresAt: oldEventAt + 365 * 24 * 60 * 60 * 1000,
      ingestedAt: oldEventAt,
      row: {
        id: 'evt-keep-cold-1',
        tenant_id: 'default',
        action: 'settings.updated',
        created_at: oldEventAt,
      },
      overview: { result: 'success', severity: 'info' },
    });
    const write2 = await prepareLogIcebergRowWrite(servingEnv, admin, {
      tenantId: 'default',
      sourceDataset: 'admin.admin_audit_log',
      logType: 'settings.expired',
      eventAt: expiredEventAt,
      expiresAt: nowMs - 24 * 60 * 60 * 1000, // already past cold TTL!
      ingestedAt: expiredEventAt,
      row: {
        id: 'evt-expire-cold-2',
        tenant_id: 'default',
        action: 'settings.expired',
        created_at: expiredEventAt,
      },
      overview: { result: 'success', severity: 'info' },
    });
    const erasedSubjectId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const piiWrite = await prepareLogIcebergRowWrite(servingEnv, admin, {
      tenantId: 'default',
      sourceDataset: 'pii.pii_log',
      logType: 'profile.updated',
      eventAt: oldEventAt,
      expiresAt: oldEventAt + 365 * 24 * 60 * 60 * 1000,
      ingestedAt: oldEventAt,
      overview: { subject_id: erasedSubjectId, result: 'success', severity: 'info' },
      row: {
        id: 'evt-pii-subject-1',
        tenant_id: 'default',
        user_id: erasedSubjectId,
        created_at: oldEventAt,
      },
    });
    await admin.batch([...write1.statements, ...write2.statements, ...piiWrite.statements]);

    // Verify serving write did NOT insert into admin_jobs yet.
    const jobsBeforeScopeReg = await admin.query<{ id: string }>(
      "SELECT id FROM admin_jobs WHERE job_type = 'log_iceberg_retention'"
    );
    expect(jobsBeforeScopeReg).toHaveLength(0);

    // 3. Export hot rows to S3 Iceberg Parquet: exportLogIcebergBatch atomically registers the
    //    missing admin_jobs retention scopes in the same batch that deletes verified hot rows!
    const exported1 = await runLogIcebergExport(baseEnv);
    const exported2 = await runLogIcebergExport(baseEnv);
    expect(exported1.moved + exported2.moved).toBe(3);

    const jobsAfterExport = await admin.query<{ scope_key: string }>(
      "SELECT scope_key FROM admin_jobs WHERE job_type = 'log_iceberg_retention' ORDER BY scope_key ASC"
    );
    expect(jobsAfterExport).toHaveLength(2);
    expect(jobsAfterExport.map((j) => j.scope_key.split('\t')[3])).toEqual([
      'admin.admin_audit_log',
      'pii.pii_log',
    ]);

    const remainingHot = await admin.query<{ id: string }>(
      "SELECT id FROM log_iceberg_records WHERE record_kind = 'record'"
    );
    expect(remainingHot).toHaveLength(0);
    expect([...bucket.files.keys()].some((k) => k.endsWith('.parquet'))).toBe(true);
    expect([...bucket.files.keys()].some((k) => k.endsWith('.metadata.json'))).toBe(true);

    // 4. Read cold Parquet rows transparently via shared reader!
    // In scheduled mode, newest-first returns null so Admin API readers fall back to readLogIcebergDataset.
    const page = await readLogIcebergNewestFirstPage(baseEnv, {
      tenantId: 'default',
      sourceDataset: 'admin.admin_audit_log',
      limit: 10,
      now: nowMs,
      timestamp: { column: 'created_at', unit: 'milliseconds' },
    });
    expect(page).toBeNull();
    const initialColdRead = await readLogIcebergDataset(baseEnv, {
      tenantId: 'default',
      sourceDataset: 'admin.admin_audit_log',
      now: nowMs,
    });
    expect(initialColdRead.hasArchive).toBe(true);
    expect(initialColdRead.rows.map((r) => r.id)).toEqual(['evt-keep-cold-1']);

    // 5. Verify CAS conflict detection when committing against a stale snapshot requirement.
    const writeCatalog = createSqlObjectStoreIcebergCatalog({
      admin,
      bucket,
      config,
      access: 'write',
    });
    const filesBeforeConflict = bucket.files.size;
    await expect(
      writeCatalog.commit({
        requirements: [{ type: 'assert-ref-snapshot-id', ref: 'main', 'snapshot-id': null }],
        updates: [{ action: 'set-properties', updates: { 'authrim.test': 'conflict' } }],
      })
    ).rejects.toBeInstanceOf(IcebergCatalogConflictError);
    // Losing metadata file was cleaned up!
    expect(bucket.files.size).toBe(filesBeforeConflict);

    // 6. Run cold TTL retention (removes evt-expire-cold-2 from Parquet) & snapshot GC.
    for (let step = 0; step < 80; step += 1) {
      const ret = await runLogIcebergRetention(baseEnv, {
        tenantId: 'default',
        sourceDataset: 'admin.admin_audit_log',
      });
      if (ret.complete) break;
    }
    for (let step = 0; step < 80; step += 1) {
      const snap = await runLogIcebergSnapshotMaintenance(baseEnv);
      if (snap.complete) break;
    }

    const afterRetention = await readLogIcebergDataset(baseEnv, {
      tenantId: 'default',
      sourceDataset: 'admin.admin_audit_log',
      now: nowMs,
    });
    expect(afterRetention.rows.map((r) => r.id)).toEqual(['evt-keep-cold-1']);

    // 7. GDPR subject erasure rewrites cold PII Parquet so `erasedSubjectId` is physically gone.
    let erasureComplete = false;
    for (let step = 0; step < 80; step += 1) {
      const erasure = await eraseLogIcebergSubject(baseEnv, {
        tenantId: 'default',
        sourceDataset: 'pii.pii_log',
        subjectId: erasedSubjectId,
      });
      if (erasure.complete) {
        erasureComplete = true;
        break;
      }
    }
    expect(erasureComplete).toBe(true);
    const piiAfterErasure = await readLogIcebergDataset(baseEnv, {
      tenantId: 'default',
      sourceDataset: 'pii.pii_log',
      now: nowMs,
    });
    expect(piiAfterErasure.rows).toHaveLength(0);

    // 8. Verify standard Iceberg v2 metadata-log tracks retained previous metadata files in object storage.
    const finalLoaded = await readOnlyCatalog.loadTable();
    const metadataLog = finalLoaded.metadata['metadata-log'] ?? [];
    expect(metadataLog.length).toBeGreaterThan(0);
    expect(metadataLog.length).toBeLessThanOrEqual(127);
    for (const entry of metadataLog) {
      const key = entry['metadata-file'].replace(`s3://${bucketName}/`, '');
      expect(bucket.files.has(key)).toBe(true);
    }

    await admin.close();
  });

  it('retains burst metadata files across the 5-minute reader grace window and reloads on concurrent pointer advance', async () => {
    const admin = createSqliteAdapter();
    const bucket = createMemoryR2Bucket();
    const tableUuid = '22222222-3333-4444-8555-666666666666';
    const generation = 'aws-admin-audit-burstgen002';
    const bucketName = 'fresh-test-123456789012-ap-northeast-1-logs';
    const physicalFingerprint = await logArchivePhysicalFingerprint(
      createEmptyScheduledLogArchiveTableMetadata({
        tableUuid,
        location: `s3://${bucketName}/authrim_logs/log_events`,
        storageGeneration: generation,
      })
    );
    const config: LogIcebergRemoteConfig = {
      mode: 'scheduled',
      hotOnly: false,
      localStagingOnly: false,
      deferRetentionScope: false,
      generation,
      schemaVersion: 1,
      activatedAt: 1_760_000_000_000,
      catalogUri: `https://authrim-iceberg-catalog.aws.internal/123456789012/${bucketName}`,
      warehouse: `123456789012_${bucketName}`,
      accountId: '123456789012',
      bucket: bucketName,
      namespace: 'authrim_logs',
      table: 'log_events',
      tableUuid,
      physicalFingerprint,
      dbRetentionDays: 7,
      exportIntervalMinutes: 1,
    };

    let clockMs = 1_760_000_000_000;
    const writer = createSqlObjectStoreIcebergCatalog({
      admin,
      bucket,
      config,
      access: 'write',
      now: () => clockMs,
    });

    // 12 rapid commits within 1 second: all 12 metadata files stay alive inside the 5-minute grace window.
    for (let i = 1; i <= 12; i += 1) {
      clockMs += 50;
      await writer.commit({
        requirements: [],
        updates: [{ action: 'set-properties', updates: { 'authrim.seq': String(i) } }],
      });
    }
    const metadataKeysDuringBurst = [...bucket.files.keys()].filter((k) =>
      k.endsWith('.metadata.json')
    );
    expect(metadataKeysDuringBurst).toHaveLength(12);

    // Advance 6 minutes (> 5-minute grace): the next commit prunes superseded files beyond the 8 minimum.
    clockMs += 6 * 60_000;
    const afterGrace = await writer.commit({
      requirements: [],
      updates: [{ action: 'set-properties', updates: { 'authrim.seq': '13' } }],
    });
    const metadataKeysAfterGrace = [...bucket.files.keys()].filter((k) =>
      k.endsWith('.metadata.json')
    );
    expect(metadataKeysAfterGrace).toHaveLength(8);

    // Simulate a reader whose first S3 GET sees a retired metadata file right as a writer commits rev 14.
    let interceptedOnce = false;
    const racingBucket: Pick<R2Bucket, 'get' | 'put' | 'delete'> = {
      get: async (key, options) => {
        if (
          !interceptedOnce &&
          key === afterGrace.metadataLocation.replace(`s3://${bucketName}/`, '')
        ) {
          interceptedOnce = true;
          await writer.commit({
            requirements: [],
            updates: [{ action: 'set-properties', updates: { 'authrim.seq': '14' } }],
          });
          return null;
        }
        return bucket.get(key, options);
      },
      put: (key, val, opt) => bucket.put(key, val, opt),
      delete: (key) => bucket.delete(key),
    };
    const reader = createSqlObjectStoreIcebergCatalog({
      admin,
      bucket: racingBucket,
      config,
      access: 'read',
    });
    const reloaded = await reader.loadTable();
    expect(reloaded.metadata.properties?.['authrim.seq']).toBe('14');

    // Simulate transient S3 delete failures on retirement AND an orphaned pre-CAS metadata PUT:
    // durable GC markers retry failed deletes and reclaim unreferenced staged objects while
    // never deleting an object still referenced by the live pointer.
    let failAllDeletes = true;
    const flakyDeleteBucket: Pick<R2Bucket, 'get' | 'put' | 'delete'> = {
      get: (key, options) => bucket.get(key, options),
      put: (key, val, opt) => bucket.put(key, val, opt),
      delete: async (key) => {
        if (failAllDeletes) {
          throw new Error('s3_delete_temporarily_unavailable');
        }
        await bucket.delete(key);
      },
    };
    const flakyWriter = createSqlObjectStoreIcebergCatalog({
      admin,
      bucket: flakyDeleteBucket,
      config,
      access: 'write',
      now: () => clockMs,
    });
    clockMs += 6 * 60_000;
    await flakyWriter.commit({
      requirements: [],
      updates: [{ action: 'set-properties', updates: { 'authrim.seq': '15' } }],
    });
    const keysWhileDeleteFailing = [...bucket.files.keys()].filter((k) =>
      k.endsWith('.metadata.json')
    );
    expect(keysWhileDeleteFailing.length).toBeGreaterThan(8);

    // Simulate a crash after S3 PUT before CAS update by staging an unreferenced metadata file & marker.
    const orphanUri = `s3://${bucketName}/authrim_logs/log_events/metadata/v99-orphan.metadata.json`;
    const orphanKey = 'authrim_logs/log_events/metadata/v99-orphan.metadata.json';
    await bucket.put(orphanKey, '{}');
    await admin.execute(
      `INSERT INTO admin_coordination_state
         (scope_id, namespace, state_key, status, epoch_or_version, correlation_id, value_json, updated_at)
       VALUES ('__platform__', 'tenant_runtime_bootstrap', ?, 'pending', 99, 'orphan', ?, ?)`,
      [
        `iceberg_catalog_gc:${tableUuid}:staged:orphan`,
        JSON.stringify({ kind: 'staged', location: orphanUri, createdAtMs: clockMs }),
        clockMs,
      ]
    );

    // Read-only catalog loadTable never mutates GC markers, and refuses sweepPendingMetadata.
    await reader.loadTable();
    expect(bucket.files.has(orphanKey)).toBe(true);
    await expect(reader.sweepPendingMetadata?.()).rejects.toThrow(
      'log_iceberg_catalog_write_denied'
    );

    // Once S3 deletes recover and the 60s staged grace elapses, scheduled maintenance sweeps both
    // retired & orphan files WITHOUT needing any subsequent catalog commit!
    failAllDeletes = false;
    clockMs += 6 * 60_000;
    const sweepEnv: LogIcebergRuntimeEnv = {
      DB: admin,
      DB_ADMIN: admin,
      AUTHRIM_WORKER_SCRIPT_NAME: 'fresh-test-ar-management',
      AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
      AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: generation,
      AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
      AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: '2026-01-01T00:00:00.000Z',
      AUTHRIM_LOG_ARCHIVE_CATALOG_URI: `https://authrim-iceberg-catalog.aws.internal/123456789012/${bucketName}`,
      AUTHRIM_LOG_ARCHIVE_WAREHOUSE: `123456789012_${bucketName}`,
      AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: '123456789012',
      AUTHRIM_LOG_ARCHIVE_BUCKET: bucketName,
      AUTHRIM_LOG_ARCHIVE_NAMESPACE: 'authrim_logs',
      AUTHRIM_LOG_ARCHIVE_TABLE: 'log_events',
      AUTHRIM_LOG_ARCHIVE_TABLE_UUID: tableUuid,
      AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: config.physicalFingerprint,
      AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS: '7',
      AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES: '1',
      LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
        schema_version: 1,
        current_version: 1,
        roots: { 1: 'a'.repeat(64) },
      }),
      OBJECT_ENCRYPTION_ROOT_KEY: 'a'.repeat(64),
      OBJECT_ENCRYPTION_KEY_VERSION: '1',
      LOG_ARCHIVE_CONTENT_HMAC_KEY: 'b'.repeat(64),
      LOG_ARCHIVE: flakyDeleteBucket as R2Bucket,
      LOG_ARCHIVE_CATALOG_PORT: (cfg: LogIcebergRemoteConfig, access: 'read' | 'write') =>
        createSqlObjectStoreIcebergCatalog({
          admin,
          bucket: flakyDeleteBucket,
          config: cfg,
          access,
          now: () => clockMs,
        }),
      CONTROL: {
        acquireTenantBackupMutationPermit: async () => ({ admitted: true }),
        completeTenantBackupMutationPermit: async () => {},
        acquireEnvironmentBackupMutationPermit: async () => ({ admitted: true }),
        completeEnvironmentBackupMutationPermit: async () => {},
      },
    };
    const sweepResult = await runLogIcebergSnapshotMaintenance(sweepEnv);
    expect(sweepResult.progressed).toBe(true);
    expect(bucket.files.has(orphanKey)).toBe(false);
    const keysAfterRecovery = [...bucket.files.keys()].filter((k) => k.endsWith('.metadata.json'));
    expect(keysAfterRecovery).toHaveLength(8);
    const latestAfterSweep = await reader.loadTable();
    expect(latestAfterSweep.metadata.properties?.['authrim.seq']).toBe('15');

    // Verify deadlineMs caps per-delete timeout and halts the sweep loop instead of waiting 16 * 30s.
    const deleteTimeouts: Array<number | undefined> = [];
    for (let idx = 0; idx < 4; idx += 1) {
      const slowUri = `s3://${bucketName}/authrim_logs/log_events/metadata/v200-slow-${idx}.metadata.json`;
      await bucket.put(`authrim_logs/log_events/metadata/v200-slow-${idx}.metadata.json`, '{}');
      await admin.execute(
        `INSERT INTO admin_coordination_state
           (scope_id, namespace, state_key, status, epoch_or_version, correlation_id, value_json, updated_at)
         VALUES ('__platform__', 'tenant_runtime_bootstrap', ?, 'pending', 200, 'slow', ?, ?)`,
        [
          `iceberg_catalog_gc:${tableUuid}:retired:slow-${idx}`,
          JSON.stringify({ kind: 'retired', location: slowUri, createdAtMs: clockMs }),
          clockMs,
        ]
      );
    }
    const deadlineAwareBucket = {
      get: (key: string, options?: Parameters<R2Bucket['get']>[1]) => bucket.get(key, options),
      put: (
        key: string,
        val: Parameters<R2Bucket['put']>[1],
        opt?: Parameters<R2Bucket['put']>[2]
      ) => bucket.put(key, val, opt),
      delete: (key: string | string[]) => bucket.delete(key),
      deleteWithOptions: async (_key: string, options?: { timeoutMs?: number }) => {
        deleteTimeouts.push(options?.timeoutMs);
        clockMs += 1_500;
        throw new Error('s3_delete_timed_out');
      },
    };
    const deadlineWriter = createSqlObjectStoreIcebergCatalog({
      admin,
      bucket: deadlineAwareBucket,
      config,
      access: 'write',
      now: () => clockMs,
    });
    const sweepStart = clockMs;
    const boundedGc = await deadlineWriter.sweepPendingMetadata?.({
      deadlineMs: sweepStart + 1_200,
    });
    expect(boundedGc).toEqual({ reclaimed: 0, hasMore: true });
    // Stopped after the very first delete attempt (timeout capped to 1,200 ms) instead of trying all 4!
    expect(deleteTimeouts).toEqual([1_200]);

    // Verify emitLogIcebergRow (`writeRecords`), `commitSignInAttempt`, and `registerPiiPurgeScope`
    // all defer `admin_jobs` writes when `AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE=enabled`.
    const { buildLogIcebergRowRecord, emitLogIcebergRow } = await import('../log-iceberg-emitter');
    const { signInAttemptLogLogicalHmac } = await import('../log-iceberg-sign-in-attempt');
    const burstRootKey = randomBytes(32).toString('hex');
    const burstHmacKey = randomBytes(32).toString('hex');
    const servingEnv: LogIcebergRuntimeEnv = {
      DB: admin,
      DB_ADMIN: admin,
      AUTHRIM_WORKER_SCRIPT_NAME: 'fresh-burst-ar-management',
      AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
      AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE: 'enabled',
      AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: generation,
      AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
      AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: new Date(1_760_000_000_000).toISOString(),
      AUTHRIM_LOG_ARCHIVE_CATALOG_URI: `https://authrim-iceberg-catalog.aws.internal/123456789012/${bucketName}`,
      AUTHRIM_LOG_ARCHIVE_WAREHOUSE: `123456789012_${bucketName}`,
      AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: '123456789012',
      AUTHRIM_LOG_ARCHIVE_BUCKET: bucketName,
      AUTHRIM_LOG_ARCHIVE_NAMESPACE: 'authrim_logs',
      AUTHRIM_LOG_ARCHIVE_TABLE: 'log_events',
      AUTHRIM_LOG_ARCHIVE_TABLE_UUID: tableUuid,
      AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: physicalFingerprint,
      AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS: '7',
      AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES: '1',
      LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
        schema_version: 1,
        current_version: 1,
        roots: { 1: burstRootKey },
      }),
      OBJECT_ENCRYPTION_ROOT_KEY: burstRootKey,
      OBJECT_ENCRYPTION_KEY_VERSION: '1',
      LOG_ARCHIVE_CONTENT_HMAC_KEY: burstHmacKey,
      LOG_ARCHIVE: bucket,
      CONTROL: sweepEnv.CONTROL,
    };
    const servingWriter = createLogIcebergWritePort(
      servingEnv,
      resolveLogIcebergConfig(servingEnv)
    );
    servingEnv.LOG_ARCHIVE_WRITER = servingWriter;
    await emitLogIcebergRow(servingEnv, {
      tenantId: 'default',
      sourceDataset: 'admin.admin_audit_log',
      logType: 'normal',
      eventAt: clockMs,
      expiresAt: clockMs + 86_400_000,
      ingestedAt: clockMs,
      row: {
        id: 'evt-direct-emit-1',
        tenant_id: 'default',
        action: 'settings.direct_emit',
        created_at: clockMs,
      },
      overview: { result: 'success', severity: 'info' },
    });
    await servingWriter.registerPiiPurgeScope('default');
    const siaEventId = `sia:v1:${'a'.repeat(64)}`;
    const failedAtSec = Math.floor(clockMs / 1000);
    const siaRow = {
      id: siaEventId,
      tenant_id: 'default',
      event_type: 'flow.sign_in_attempt.failed',
      user_id: null,
      created_at: failedAtSec,
    };
    const siaLogicalHmac = await signInAttemptLogLogicalHmac(servingEnv, {
      tenantId: 'default',
      eventId: siaEventId,
      row: siaRow,
    });
    await servingWriter.reserveSignInAttempt({
      tenantId: 'default',
      eventId: siaEventId,
      failedAt: failedAtSec,
      logicalHmac: siaLogicalHmac,
    });
    const siaRecord = await buildLogIcebergRowRecord(servingEnv, {
      tenantId: 'default',
      sourceDataset: 'core.flow_audit_events',
      logType: 'normal',
      eventAt: failedAtSec * 1000,
      expiresAt: null,
      ingestedAt: clockMs,
      row: siaRow,
      overview: { action: 'flow.sign_in_attempt.failed', result: 'failure', severity: 'warn' },
    });
    await servingWriter.commitSignInAttempt({
      tenantId: 'default',
      eventId: siaEventId,
      record: siaRecord,
    });
    const deferredJobs = await admin.query<{ scope_key: string }>(
      "SELECT scope_key FROM admin_jobs WHERE job_type = 'log_iceberg_retention'"
    );
    // Only the earlier snapshot-maintenance checkpoint row exists; all 3 serving writers deferred admin_jobs!
    expect(deferredJobs.map((j) => j.scope_key.split('\t')[3])).toEqual(['system.snapshot_gc']);

    await admin.close();
  });
});
