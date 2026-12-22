import { resolve } from 'node:path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  createEmptyScheduledLogArchiveTableMetadata,
  logArchivePhysicalFingerprint,
} from '@authrim/ar-lib-core/services/log-iceberg-catalog';
import { decryptLogIcebergRecord } from '@authrim/ar-lib-core/services/log-iceberg-record';
import { shouldDeferLogIcebergRetentionScope } from '@authrim/ar-lib-core/services/log-iceberg-retention-scope';
import { decodeLogIcebergRow } from '@authrim/ar-lib-core/services/log-iceberg-row-codec';
import { runAwsScheduledPlatformMaintenance } from '@authrim/ar-management/aws-admin-api';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import { describe, expect, it, vi } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { generateAwsAdminAuditLogStore } from '../admin/admin-audit-store';
import { createAwsMaintenanceAccountStoreResolver } from '../admin/admin-account-stores';
import { createAwsScheduledJobsConfigStore } from '../admin/admin-fresh-env';
import {
  createAwsAdminTenantConfigStore,
  createInMemoryRuntimeRegistryKv,
} from '../admin/admin-tenant-provisioner';
import {
  awsAuditDrainReceiptKey,
  computeAwsAuditStagingInputDigest,
  createPostgresAuditRuntimePorts,
} from '../storage/postgres-audit';
import { PostgresTransientStateStore } from '../storage/postgres-transient-state';
import {
  AWS_SCHEDULED_LOG_ARCHIVE_PHYSICAL_FINGERPRINT,
  composeAwsLogArchiveEnv,
  createAwsMaintenanceAuditDataPorts,
  deriveAwsLogArchiveTableUuid,
  drainAwsPostgresAuditEventsToLogStore,
  parseAwsLogArchiveConfigFromEnv,
  registerMissingAwsLogIcebergRetentionScopes,
} from './aws-log-archive';
import { createS3LogArchiveBucket } from './s3-log-archive-bucket';

describe('createS3LogArchiveBucket (AWS S3 -> R2Bucket adapter)', () => {
  const ACCOUNT = '123456789012';
  const BUCKET = 'fresh-test-123456789012-ap-northeast-1-logs';
  const REGION = 'ap-northeast-1';

  it('maps Range requests and preserves total object size from ContentRange for Parquet footer reads', async () => {
    const sent: unknown[] = [];
    const sliceBytes = new TextEncoder().encode('PAR1');
    const client = {
      send: vi.fn(async (command: unknown): Promise<unknown> => {
        sent.push(command);
        if (command instanceof GetObjectCommand) {
          return {
            Body: {
              transformToByteArray: async () => sliceBytes,
            },
            ContentLength: 4,
            ContentRange: 'bytes 4092-4095/4096',
            ETag: '"abc123"',
            VersionId: 'v1',
            LastModified: new Date('2026-06-01T00:00:00.000Z'),
            ContentType: 'application/vnd.apache.parquet',
          };
        }
        throw new Error('unexpected command');
      }),
    };
    const bucket = createS3LogArchiveBucket({
      bucket: BUCKET,
      bucketOwner: ACCOUNT,
      region: REGION,
      readOnly: true,
      client,
    });

    const obj = await bucket.get('authrim_logs/log_events/data/batch.parquet', {
      range: { suffix: 4 },
    });
    if (!obj) throw new Error('expected R2Object');
    expect(obj.size).toBe(4096);
    expect(obj.etag).toBe('abc123');
    const text = await (obj as { text(): Promise<string> }).text();
    expect(text).toBe('PAR1');

    const cmd = sent[0] as GetObjectCommand;
    expect(cmd.input).toMatchObject({
      Bucket: BUCKET,
      ExpectedBucketOwner: ACCOUNT,
      Key: 'authrim_logs/log_events/data/batch.parquet',
      Range: 'bytes=-4',
    });
  });

  it('enforces readOnly mode in-process before issuing PutObject or DeleteObject', async () => {
    const client = { send: vi.fn() };
    const bucket = createS3LogArchiveBucket({
      bucket: BUCKET,
      bucketOwner: ACCOUNT,
      region: REGION,
      readOnly: true,
      client,
    });
    await expect(bucket.put('k', 'v')).rejects.toThrow('aws_log_archive_bucket_read_only');
    await expect(bucket.delete('k')).rejects.toThrow('aws_log_archive_bucket_read_only');
    expect(client.send).not.toHaveBeenCalled();
  });

  it('maps conditional PutObject conflicts (412/409) and missing keys (404) to null', async () => {
    const client = {
      send: vi.fn(async (command: unknown): Promise<unknown> => {
        if (command instanceof PutObjectCommand) {
          if (command.input.IfNoneMatch === '*') {
            return Object.assign(new Error('PreconditionFailed'), {
              name: 'PreconditionFailed',
              $metadata: { httpStatusCode: 412 },
            });
          }
        }
        if (command instanceof HeadObjectCommand || command instanceof GetObjectCommand) {
          throw Object.assign(new Error('NoSuchKey'), {
            name: 'NoSuchKey',
            $metadata: { httpStatusCode: 404 },
          });
        }
        if (command instanceof DeleteObjectCommand) {
          throw Object.assign(new Error('NoSuchKey'), {
            name: 'NoSuchKey',
            $metadata: { httpStatusCode: 404 },
          });
        }
        if (command instanceof ListObjectsV2Command) {
          return {
            Contents: [{ Key: 'a/1.parquet', Size: 120, ETag: '"e1"' }],
            IsTruncated: true,
            NextContinuationToken: 'tok-2',
            CommonPrefixes: [{ Prefix: 'a/' }],
          };
        }
        return {};
      }),
    };
    // Make the 412 branch reject instead of resolve
    client.send.mockImplementationOnce(async (command: unknown) => {
      const cmd = command as PutObjectCommand;
      expect(cmd.input.IfNoneMatch).toBe('*');
      expect(cmd.input.ChecksumAlgorithm).toBe('SHA256');
      expect(cmd.input.ChecksumSHA256).toBe(btoa(String.fromCharCode(0xaa).repeat(32)));
      throw Object.assign(new Error('PreconditionFailed'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      });
    });

    const bucket = createS3LogArchiveBucket({
      bucket: BUCKET,
      bucketOwner: ACCOUNT,
      region: REGION,
      readOnly: false,
      client,
    });

    const conflict = await bucket.put('meta/v1.json', '{}', {
      onlyIf: { etagDoesNotMatch: '*' },
      sha256: 'aa'.repeat(32),
    });
    expect(conflict).toBeNull();

    // Unquoted R2 etagMatches values are normalized to quoted HTTP If-Match headers for S3.
    const sentIfMatch: string[] = [];
    client.send.mockImplementationOnce(async (command: unknown) => {
      const cmd = command as PutObjectCommand;
      sentIfMatch.push(cmd.input.IfMatch ?? '');
      return { ETag: '"e2"' };
    });
    const replaced = await bucket.put('data/erased.parquet', new Uint8Array(0), {
      onlyIf: { etagMatches: 'e1-unquoted' },
      customMetadata: { authrim_iceberg_gc_erased: '1' },
    });
    expect(sentIfMatch).toEqual(['"e1-unquoted"']);
    expect(replaced?.etag).toBe('e2');
    expect(replaced?.customMetadata).toEqual({ authrim_iceberg_gc_erased: '1' });
    expect(await bucket.get('missing.json')).toBeNull();
    expect(await bucket.head('missing.json')).toBeNull();
    await expect(bucket.delete('missing.json')).resolves.toBeUndefined();

    const listed = await bucket.list({ prefix: 'a/', limit: 10 });
    expect(listed.truncated).toBe(true);
    if (listed.truncated) expect(listed.cursor).toBe('tok-2');
    expect(listed.objects.map((o) => o.key)).toEqual(['a/1.parquet']);
  });
});

describe('AWS log archive configuration, physical fingerprint & audit staging drain', () => {
  it('matches logArchivePhysicalFingerprint and parses AUTHRIM_AWS_LOG_ARCHIVE_BUCKET strictly', async () => {
    const sample = createEmptyScheduledLogArchiveTableMetadata({
      tableUuid: '00000000-0000-4000-8000-000000000000',
      location: 's3://authrim-sample-logs/authrim_logs/log_events',
      storageGeneration: 'sample-generation',
      lastUpdatedMs: 0,
    });
    expect(AWS_SCHEDULED_LOG_ARCHIVE_PHYSICAL_FINGERPRINT).toBe(
      await logArchivePhysicalFingerprint(sample)
    );

    expect(
      parseAwsLogArchiveConfigFromEnv({}, { accountId: '123456789012', region: 'ap-northeast-1' })
    ).toBeUndefined();
    expect(
      parseAwsLogArchiveConfigFromEnv(
        { AUTHRIM_AWS_LOG_ARCHIVE_BUCKET: 'fresh-123456789012-ap-northeast-1-logs' },
        { accountId: '123456789012', region: 'ap-northeast-1' }
      )
    ).toEqual({
      accountId: '123456789012',
      bucket: 'fresh-123456789012-ap-northeast-1-logs',
      region: 'ap-northeast-1',
    });
    expect(() =>
      parseAwsLogArchiveConfigFromEnv(
        { AUTHRIM_AWS_LOG_ARCHIVE_BUCKET: 'Invalid.Dots.Bucket' },
        { accountId: '123456789012', region: 'ap-northeast-1' }
      )
    ).toThrow('aws_log_archive_config_invalid');

    const uuid1 = deriveAwsLogArchiveTableUuid({
      accountId: '123456789012',
      bucket: 'fresh-123456789012-ap-northeast-1-logs',
      storageGeneration: 'gen-1',
    });
    expect(uuid1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  });

  it('drains authrim_aws_audit_events into log_iceberg_records and runs scheduled platform maintenance sweeps', async () => {
    const store = generateAwsAdminAuditLogStore(1_760_000_000_000);
    const stagedRows: Array<{
      tenant_id: string;
      id: string;
      created_at_ms: number;
      action: string;
      payload: Record<string, unknown>;
    }> = [
      {
        tenant_id: 'default',
        id: 'audit-login-1',
        created_at_ms: 1_760_000_010_000,
        action: 'auth.passkey.succeeded',
        payload: {
          userId: 'raw-user-1',
          resource: 'session',
          resourceId: `sid_${'a'.repeat(64)}`,
          severity: 'info',
          metadata: { ip_masked: true, clientId: 'web-app', userId: 'raw-user-1' },
        },
      },
      {
        tenant_id: 'default',
        id: 'audit-login-fail-1',
        created_at_ms: 1_760_000_011_000,
        action: 'auth.passkey.failed',
        payload: {
          userId: 'raw-erased-user-2',
          resource: 'user',
          resourceId: 'raw-erased-user-2',
          severity: 'warning',
          metadata: JSON.stringify({
            errorCode: 'invalid_assertion',
            client_id: 'web-app',
            resourceId: 'raw-erased-user-2',
          }),
        },
      },
      {
        tenant_id: 'default',
        id: 'audit-token-fail-1',
        created_at_ms: 1_760_000_012_000,
        action: 'token.exchange',
        payload: {
          userId: 'system',
          resource: 'token',
          resourceId: '',
          severity: 'critical',
          metadata: { result: 'failure', error_code: 'invalid_grant' },
        },
      },
    ];
    const batches: Array<Array<{ sql: string; params?: unknown[] }>> = [];
    const executedSql: string[] = [];

    const adminDb: DatabaseAdapter = {
      getType: () => 'postgres',
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM log_iceberg_records') && sql.includes('tenant_key > ?')) {
          const afterKey = typeof params?.[1] === 'string' ? params[1] : '';
          if (afterKey === '') {
            return {
              tenant_id: 'default',
              tenant_key: 'tkey_default',
              source_dataset: 'core.event_log',
            } as never;
          }
        }
        return null;
      }),
      execute: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        return { rowsAffected: 1, success: true };
      }),
      batch: vi.fn(async (stmts: readonly unknown[]) => {
        batches.push([...(stmts as Array<{ sql: string; params?: unknown[] }>)]);
        return stmts.map(() => ({ rowsAffected: 1, success: true }));
      }),
      transaction: async <T>(fn: (tx: DatabaseAdapter) => Promise<T>) => fn(adminDb),
      isHealthy: vi.fn(async () => ({ healthy: true, latencyMs: 1, type: 'postgres' as const })),
      close: vi.fn(async () => {}),
    };

    let activeUser1Pseudonym: string | null = 'anon-uuid-user-1';
    let failPiiLookupOnce = true;
    const piiDb: DatabaseAdapter = {
      ...adminDb,
      queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
        if (failPiiLookupOnce) {
          failPiiLookupOnce = false;
          throw new Error('postgres_statement_timeout');
        }
        if (
          sql.includes('FROM pii_erasure_tombstones') &&
          params?.[1] === 'raw-user-1' &&
          activeUser1Pseudonym !== null
        ) {
          return { anonymized_user_id: activeUser1Pseudonym } as never;
        }
        return null;
      }),
      batch: vi.fn(async () => {
        // Simulate erased/frozen subject for raw-erased-user-2 so no mapping is created
        throw new Error('account_pii_erasure_mutation_blocked');
      }),
    };

    const coreDb: DatabaseAdapter = {
      ...adminDb,
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT tenant_key FROM tenants')) {
          return { tenant_key: 'tkey_default' } as never;
        }
        return null;
      }),
    };

    const receipts = new Map<string, { payload: unknown; expiresAtMs: number }>();
    let failReceiptTtlUpdateOnce = false;
    let failStagingDeleteOnce = true;
    const stateDb = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('SELECT tenant_id, id')) {
          const out = stagedRows.map((item) => ({
            ...item,
            payload: structuredClone(item.payload),
          }));
          return { rows: out };
        }
        if (sql.includes('SELECT payload') && sql.includes('FROM authrim_aws_transient_state')) {
          const tenantId = typeof params?.[0] === 'string' ? params[0] : '';
          const id = typeof params?.[1] === 'string' ? params[1] : '';
          const entry = receipts.get(`${tenantId}:${id}`);
          if (!entry) return { rows: [] };
          if (sql.includes('expires_at_ms >')) {
            const nowMs = typeof params?.[2] === 'number' ? params[2] : 0;
            return entry.expiresAtMs > nowMs
              ? { rows: [{ payload: entry.payload }] }
              : { rows: [] };
          }
          return { rows: [{ payload: entry.payload }] };
        }
        if (sql.includes('INSERT INTO authrim_aws_transient_state')) {
          const tenantId = typeof params?.[0] === 'string' ? params[0] : '';
          const id = typeof params?.[1] === 'string' ? params[1] : '';
          const payloadJson = typeof params?.[2] === 'string' ? params[2] : '{}';
          const expiresAtMs = typeof params?.[4] === 'number' ? params[4] : 0;
          const mapKey = `${tenantId}:${id}`;
          if (receipts.has(mapKey)) {
            return { rows: [] };
          }
          const parsed = JSON.parse(payloadJson) as unknown;
          receipts.set(mapKey, { payload: parsed, expiresAtMs });
          return { rows: [{ payload: parsed }] };
        }
        if (
          sql.includes('WITH deleted AS') &&
          sql.includes('DELETE FROM authrim_aws_audit_events')
        ) {
          if (failStagingDeleteOnce) {
            failStagingDeleteOnce = false;
            throw new Error('transient_state_delete_failed');
          }
          if (failReceiptTtlUpdateOnce) {
            failReceiptTtlUpdateOnce = false;
            throw new Error('receipt_ttl_update_failed');
          }
          const minGraceMs = typeof params?.[0] === 'number' ? params[0] : 0;
          for (let idx = 1; idx + 1 < (params?.length ?? 0); idx += 2) {
            const tenantId = typeof params?.[idx] === 'string' ? (params[idx] as string) : '';
            const eventId =
              typeof params?.[idx + 1] === 'string' ? (params[idx + 1] as string) : '';
            const existing = receipts.get(`${tenantId}:${awsAuditDrainReceiptKey(eventId)}`);
            if (existing) {
              const retention =
                typeof (existing.payload as { retentionUntil?: unknown })?.retentionUntil ===
                'number'
                  ? ((existing.payload as { retentionUntil: number }).retentionUntil ?? 0)
                  : 0;
              existing.expiresAtMs = Math.max(minGraceMs, retention);
            }
          }
          stagedRows.splice(0);
          return { rows: [] };
        }
        return { rows: [] };
      }),
    };

    const archiveEnv = composeAwsLogArchiveEnv({
      store,
      environmentName: 'fresh-test',
      adminDb,
      coreDb,
      archive: {
        accountId: '123456789012',
        bucket: 'fresh-test-123456789012-ap-northeast-1-logs',
        region: 'ap-northeast-1',
        s3Client: { send: vi.fn(async () => ({})) },
      },
      maintenanceMode: true,
    });

    const settingsStore = new Map<string, string>();
    const env = {
      ...archiveEnv,
      DB: coreDb,
      DB_ADMIN: adminDb,
      DB_PII: piiDb,
      DEFAULT_TENANT_ID: 'default',
      ACCOUNT_STORES: createAwsMaintenanceAccountStoreResolver({ core: coreDb, pii: piiDb }),
      SETTINGS: {
        get: async (key: string) => settingsStore.get(key) ?? null,
      },
    } as unknown as Env;

    // Attempt 0: transient PII DB failure propagates without pinning a `null` receipt!
    await expect(
      drainAwsPostgresAuditEventsToLogStore({
        stateDb: stateDb as never,
        adminDb,
        env,
        deadlineMs: 1_760_000_050_000,
        clock: () => 1_760_000_019_000,
      })
    ).rejects.toThrow('postgres_statement_timeout');
    expect(receipts.size).toBe(0);
    expect(stagedRows).toHaveLength(3);

    // Attempt 1 commits to adminDb, then fails on staging DELETE; PII mapping rotates/erases AND
    // 15+ minutes elapse (even for an old event already past its retentionUntil!).
    await expect(
      drainAwsPostgresAuditEventsToLogStore({
        stateDb: stateDb as never,
        adminDb,
        env,
        deadlineMs: 1_900_000_050_000,
        clock: () => 1_900_000_000_000,
      })
    ).rejects.toThrow('transient_state_delete_failed');
    expect(stagedRows).toHaveLength(3);
    // In-flight receipt stays protected for 30 days (> 15-minute retry interval) even past retentionUntil!
    expect(
      receipts.get(`default:${awsAuditDrainReceiptKey('audit-login-1')}`)?.expiresAtMs
    ).toBeGreaterThanOrEqual(1_900_000_000_000 + 30 * 24 * 60 * 60 * 1000);
    activeUser1Pseudonym = 'anon-uuid-rotated-later';
    // Even if tenant retention config changes between retry attempts, the receipt pins retentionUntil!
    settingsStore.set(
      'settings:tenant:default:tenant',
      JSON.stringify({
        'tenant.audit_profile_id': 'builtin:audit:archive-only-logpush',
      })
    );

    const drained = await drainAwsPostgresAuditEventsToLogStore({
      stateDb: stateDb as never,
      adminDb,
      env,
      deadlineMs: 1_900_001_000_000,
      clock: () => 1_900_000_950_000,
    });
    expect(drained).toEqual({ drained: 3, more: false });
    expect(stagedRows).toHaveLength(0);
    expect(batches).toHaveLength(2);
    // Once staging DELETE succeeds, receipt expires_at_ms transitions to the 24h post-drain resend window!
    expect(receipts.get(`default:${awsAuditDrainReceiptKey('audit-login-1')}`)?.expiresAtMs).toBe(
      1_900_000_950_000 + 24 * 60 * 60 * 1000
    );

    // Post-drain resend AFTER staging rows were deleted AND pseudonym rotated again:
    // persistent receipt in authrim_aws_transient_state preserves the exact payload_hmac!
    activeUser1Pseudonym = 'anon-uuid-rotated-post-drain';
    stagedRows.push({
      tenant_id: 'default',
      id: 'audit-login-1',
      created_at_ms: 1_760_000_010_000,
      action: 'auth.passkey.succeeded',
      payload: {
        userId: 'raw-user-1',
        resource: 'session',
        resourceId: `sid_${'a'.repeat(64)}`,
        severity: 'info',
        metadata: { ip_masked: true, clientId: 'web-app', userId: 'raw-user-1' },
      },
    });
    const postDrainResend = await drainAwsPostgresAuditEventsToLogStore({
      stateDb: stateDb as never,
      adminDb,
      env,
      deadlineMs: 1_760_000_050_000,
      clock: () => 1_760_000_030_000,
    });
    expect(postDrainResend).toEqual({ drained: 1, more: false });
    expect(stagedRows).toHaveLength(0);
    expect(batches).toHaveLength(3);

    const firstRecordInserts = (batches[0] ?? []).filter((stmt) =>
      stmt.sql.includes("SELECT ?,'record'")
    );
    const recordInserts = (batches[1] ?? []).filter((stmt) =>
      stmt.sql.includes("SELECT ?,'record'")
    );
    const postDrainRecordInserts = (batches[2] ?? []).filter((stmt) =>
      stmt.sql.includes("SELECT ?,'record'")
    );
    expect(recordInserts).toHaveLength(3);
    // Both pre-DELETE retry and post-DELETE resend produce identical payload_hmac values!
    expect(recordInserts.map((stmt) => stmt.params?.[9])).toEqual(
      firstRecordInserts.map((stmt) => stmt.params?.[9])
    );
    expect(postDrainRecordInserts[0]?.params?.[9]).toBe(firstRecordInserts[0]?.params?.[9]);
    type StoredLogArchiveRecord = Parameters<typeof decryptLogIcebergRecord>[0];
    const decodedRows = await Promise.all(
      recordInserts.map(async (stmt) => {
        const header = JSON.parse(String(stmt.params?.[11])) as Omit<
          StoredLogArchiveRecord,
          'detail_ciphertext'
        >;
        const parts = JSON.parse(String(stmt.params?.[12])) as string[];
        const fullRecord: StoredLogArchiveRecord = {
          ...header,
          detail_ciphertext: parts.join(''),
        };
        const body = await decryptLogIcebergRecord(
          fullRecord,
          {
            tenantKey: 'tkey_default',
            sourceDataset: 'core.event_log',
            eventId: fullRecord.event_id,
          },
          async () => ({
            rootKeyHex: store.rootKey,
            keyVersion: Number.parseInt(store.keyVersion, 10),
            contentHmacKeyHex: store.contentHmacKey,
          })
        );
        const row = decodeLogIcebergRow(body, 'default', fullRecord.event_id);
        return { header, row };
      })
    );
    expect(decodedRows[0]?.header).toMatchObject({
      action: 'auth.passkey.succeeded',
      result: 'success',
      severity: 'info',
      reason_code: null,
      client_id: 'web-app',
      subject_id: 'anon-uuid-user-1',
      resource_id: `sid_${'a'.repeat(64)}`,
    });
    expect(decodedRows[0]?.row).toMatchObject({
      event_category: 'auth',
      result: 'success',
      severity: 'info',
      error_code: null,
      anonymized_user_id: 'anon-uuid-user-1',
      // Default shared audit event retention is 90 days (not hardcoded 365 days), pinned across retries!
      retention_until: 1_760_000_010_000 + 90 * 24 * 60 * 60 * 1000,
    });
    expect(String(decodedRows[0]?.row.details_json)).not.toContain('raw-user-1');
    expect(String(decodedRows[0]?.row.details_json)).not.toContain(
      '_authrimDrainedAnonymizedUserId'
    );

    // A newly drained event after tenant configured 30-day eventLogRetentionDays honors 30 days!
    stagedRows.push({
      tenant_id: 'default',
      id: 'audit-custom-retention-30d',
      created_at_ms: 1_760_000_040_000,
      action: 'auth.passkey.succeeded',
      payload: {
        userId: 'system',
        resource: 'session',
        resourceId: `sid_${'c'.repeat(64)}`,
        severity: 'info',
        metadata: JSON.stringify({ result: 'success' }),
      },
    });
    await drainAwsPostgresAuditEventsToLogStore({
      stateDb: stateDb as never,
      adminDb,
      env,
      deadlineMs: 1_760_000_050_000,
      clock: () => 1_760_000_041_000,
    });
    const customRecordStmt = (batches[3] ?? []).find((stmt) =>
      stmt.sql.includes("SELECT ?,'record'")
    );
    const customRecordHeader = JSON.parse(String(customRecordStmt?.params?.[11])) as {
      expires_at: number;
    };
    expect(customRecordHeader.expires_at).toBe(1_760_000_040_000 + 30 * 24 * 60 * 60 * 1000);

    // System events (`logSystemEvent`) drain into `runtime.system_events` with `source`, `target_type`,
    // and `target_id`, and if receipt TTL transition fails, staging DELETE is prevented!
    failReceiptTtlUpdateOnce = true;
    stagedRows.push({
      tenant_id: 'default',
      id: 'sys-evt-webhook-1',
      created_at_ms: 1_760_000_045_000,
      action: 'webhook.outbox.dropped',
      payload: {
        userId: 'system',
        resource: 'account_webhook_outbox',
        resourceId: 'default',
        ipAddress: 'system',
        userAgent: 'authrim/account_webhook_outbox',
        severity: 'warning',
        metadata: JSON.stringify({
          dropped_count: 2,
          source_dataset: 'runtime.system_events',
        }),
      },
    });
    await expect(
      drainAwsPostgresAuditEventsToLogStore({
        stateDb: stateDb as never,
        adminDb,
        env,
        deadlineMs: 1_760_000_050_000,
        clock: () => 1_760_000_046_000,
      })
    ).rejects.toThrow('receipt_ttl_update_failed');
    expect(stagedRows).toHaveLength(1);

    await drainAwsPostgresAuditEventsToLogStore({
      stateDb: stateDb as never,
      adminDb,
      env,
      deadlineMs: 1_760_000_050_000,
      clock: () => 1_760_000_047_000,
    });
    expect(stagedRows).toHaveLength(0);
    const sysRecordStmt = (batches[5] ?? []).find((stmt) => stmt.sql.includes("SELECT ?,'record'"));
    const sysHeader = JSON.parse(String(sysRecordStmt?.params?.[11])) as Omit<
      StoredLogArchiveRecord,
      'detail_ciphertext'
    >;
    const sysParts = JSON.parse(String(sysRecordStmt?.params?.[12])) as string[];
    expect(sysHeader.source_dataset).toBe('runtime.system_events');
    expect(sysHeader.subject_id).toBeNull();
    expect(sysHeader.resource_id).toBe('default');
    const sysBody = await decryptLogIcebergRecord(
      { ...sysHeader, detail_ciphertext: sysParts.join('') },
      {
        tenantKey: 'tkey_default',
        sourceDataset: 'runtime.system_events',
        eventId: sysHeader.event_id,
      },
      async () => ({
        rootKeyHex: store.rootKey,
        keyVersion: Number.parseInt(store.keyVersion, 10),
        contentHmacKeyHex: store.contentHmacKey,
      })
    );
    const sysRow = decodeLogIcebergRow(sysBody, 'default', sysHeader.event_id);
    expect(sysRow).toMatchObject({
      source: 'authrim/account_webhook_outbox',
      event_type: 'webhook.outbox.dropped',
      target_type: 'account_webhook_outbox',
      target_id: 'default',
    });
    expect(String(sysRow.details_json)).toContain('dropped_count');
    expect(String(sysRow.details_json)).not.toContain('source_dataset');

    // Erased/unresolvable user never falls back to raw userId or raw user resourceId!
    expect(decodedRows[1]?.header).toMatchObject({
      action: 'auth.passkey.failed',
      result: 'failure',
      severity: 'warn',
      reason_code: 'invalid_assertion',
      client_id: 'web-app',
      subject_id: null,
      resource_id: null,
    });
    expect(decodedRows[1]?.row).toMatchObject({
      event_category: 'auth',
      result: 'failure',
      severity: 'warn',
      error_code: 'invalid_assertion',
      anonymized_user_id: null,
    });
    expect(String(decodedRows[1]?.row.details_json)).not.toContain('raw-erased-user-2');

    expect(decodedRows[2]?.header).toMatchObject({
      action: 'token.exchange',
      result: 'failure',
      severity: 'critical',
      reason_code: 'invalid_grant',
      subject_id: null,
    });
    expect(decodedRows[2]?.row).toMatchObject({
      event_category: 'token',
      result: 'failure',
      severity: 'critical',
      error_code: 'invalid_grant',
      anonymized_user_id: null,
    });

    const registered = await registerMissingAwsLogIcebergRetentionScopes(env, adminDb);
    expect(registered).toEqual({ registered: 1, more: false });

    const kv = new Map<string, string>();
    let prunedPermits = 0;
    const maintenanceResult = await runAwsScheduledPlatformMaintenance({
      env,
      tenantId: 'default',
      state: {
        get: async (k) => kv.get(k) ?? null,
        put: async (k, v) => {
          kv.set(k, v);
        },
      },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      deadlineMs: 1_760_000_100_000,
      clock: () => 1_760_000_030_000,
      hooks: {
        drainAuditEvents: async () => ({ drained: 3, more: false }),
        registerRetentionScopes: async () => ({ registered: 1, more: false }),
        pruneControlPermits: async () => {
          prunedPermits += 1;
          return 4;
        },
      },
    });

    expect(maintenanceResult.failed).toBe(0);
    expect(maintenanceResult.units).toBeGreaterThan(0);
    expect(prunedPermits).toBe(1);
    expect(executedSql.some((s) => s.includes('DELETE FROM admin_sessions'))).toBe(true);
    expect(executedSql.some((s) => s.includes('DELETE FROM password_reset_tokens'))).toBe(true);
    expect(executedSql.some((s) => s.includes('DELETE FROM idempotency_records'))).toBe(true);

    // When `audit_retention` fails inside `runTrackedMaintenanceTask`, `failed` and `error` propagate to the stage!
    const failingWriterEnv = {
      ...env,
      AUTHRIM_CONFIG: {
        get: async (k: string) => kv.get(k) ?? null,
        put: async (k: string, v: string) => {
          kv.set(k, v);
        },
      },
      LOG_ARCHIVE_WRITER: {
        reconcileCorePublications: vi.fn(async () => {
          throw new Error('s3_access_denied');
        }),
      },
    } as unknown as Env;
    const failedMaintenance = await runAwsScheduledPlatformMaintenance({
      env: failingWriterEnv,
      tenantId: 'default',
      state: {
        get: async (k) => kv.get(k) ?? null,
        put: async (k, v) => {
          kv.set(k, v);
        },
      },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      deadlineMs: 1_760_000_200_000,
      clock: () => 1_760_000_120_000,
    });
    expect(failedMaintenance.failed).toBeGreaterThanOrEqual(1);
    expect(failedMaintenance.error).toBe('log_iceberg_maintenance_deferred');
  });

  it('walks scopes via LIMIT 1 B-tree prefix seeks with SET LOCAL statement_timeout, persists cursor, and preserves non-jobs KV delegate operations', async () => {
    const store = generateAwsAdminAuditLogStore(1_760_000_000_000);
    const allScopes = [
      { tenant_id: 'tenant-a', tenant_key: 'tkey-0001', source_dataset: 'admin.admin_audit_log' },
      { tenant_id: 'tenant-a', tenant_key: 'tkey-0001', source_dataset: 'core.event_log' },
      { tenant_id: 'tenant-b', tenant_key: 'tkey-0002', source_dataset: 'core.event_log' },
      { tenant_id: 'tenant-c', tenant_key: 'tkey-0003', source_dataset: 'pii.pii_log' },
    ];
    const executedStatements: string[] = [];
    let existingIdToSkip: string | null = null;
    let insertCount = 0;

    const adminDb: DatabaseAdapter = {
      getType: () => 'postgres',
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM log_iceberg_records')) {
          if (sql.includes('AND tenant_key = ?') && sql.includes('AND source_dataset > ?')) {
            const tkey = typeof params?.[1] === 'string' ? params[1] : '';
            const afterDs = typeof params?.[2] === 'string' ? params[2] : '';
            return (allScopes.find((s) => s.tenant_key === tkey && s.source_dataset > afterDs) ??
              null) as never;
          }
          if (sql.includes('AND tenant_key > ?')) {
            const afterKey = typeof params?.[1] === 'string' ? params[1] : '';
            return (allScopes.find((s) => s.tenant_key > afterKey) ?? null) as never;
          }
        }
        if (sql.includes("SELECT id FROM admin_jobs WHERE job_type = 'log_iceberg_retention'")) {
          const candidateId = typeof params?.[0] === 'string' ? params[0] : '';
          if (!existingIdToSkip) {
            existingIdToSkip = candidateId;
            return { id: candidateId } as never;
          }
          return candidateId === existingIdToSkip ? ({ id: candidateId } as never) : null;
        }
        return null;
      }),
      execute: vi.fn(async (sql: string) => {
        executedStatements.push(sql);
        if (sql.includes('INSERT INTO admin_jobs')) {
          insertCount += 1;
        }
        return { rowsAffected: 1, success: true };
      }),
      batch: vi.fn(async (stmts: readonly unknown[]) =>
        stmts.map(() => ({ rowsAffected: 1, success: true }))
      ),
      transaction: async <T>(fn: (tx: DatabaseAdapter) => Promise<T>) => fn(adminDb),
      isHealthy: vi.fn(async () => ({ healthy: true, latencyMs: 1, type: 'postgres' as const })),
      close: vi.fn(async () => {}),
    };

    const cursorStore = new Map<string, string>();
    const archiveEnv = {
      ...composeAwsLogArchiveEnv({
        store,
        environmentName: 'fresh-test',
        adminDb,
        coreDb: adminDb,
        archive: {
          accountId: '123456789012',
          bucket: 'fresh-test-123456789012-ap-northeast-1-logs',
          region: 'ap-northeast-1',
          s3Client: { send: vi.fn(async () => ({})) },
        },
        maintenanceMode: true,
      }),
      AUTHRIM_CONFIG: {
        get: async (k: string) => cursorStore.get(k) ?? null,
        put: async (k: string, v: string) => {
          cursorStore.set(k, v);
        },
      },
    } as unknown as Env;

    const cursorKey = `jobs:log-iceberg:scope-scan-cursor:${store.storageGeneration}`;
    const firstPass = await registerMissingAwsLogIcebergRetentionScopes(archiveEnv, adminDb, {
      maxScopes: 2,
      deadlineMs: 2_500,
      clock: () => 1_000,
    });
    expect(firstPass).toEqual({ registered: 1, more: true });
    expect(cursorStore.get(cursorKey)).toBe(
      JSON.stringify({ tenantKey: 'tkey-0001', sourceDataset: 'core.event_log' })
    );
    expect(executedStatements).toContain('SET LOCAL statement_timeout = 1500');

    const secondPass = await registerMissingAwsLogIcebergRetentionScopes(archiveEnv, adminDb, {
      maxScopes: 5,
      deadlineMs: 5_000,
      clock: () => 1_000,
    });
    expect(secondPass).toEqual({ registered: 2, more: false });
    expect(cursorStore.get(cursorKey)).toBe('');
    expect(insertCount).toBe(3);

    const stateMap = new Map<string, string>([
      ['authrim-config:jobs:status:audit_retention', '{"lastRun":123}'],
    ]);
    const delegateMap = new Map<string, string>([['tenant:regions', '{"ap":"tokyo"}']]);
    const kv = createAwsScheduledJobsConfigStore(
      {
        getKey: async ({ key }) => stateMap.get(key) ?? null,
        putKey: async ({ key, value }) => {
          stateMap.set(key, value);
        },
        deleteKey: async ({ key }) => stateMap.delete(key),
      },
      {
        writable: false,
        delegate: {
          get: async (key, options) => {
            const raw = delegateMap.get(key) ?? null;
            if (
              raw !== null &&
              typeof options === 'object' &&
              options !== null &&
              (options as { type?: string }).type === 'json'
            ) {
              return JSON.parse(raw) as unknown;
            }
            return raw;
          },
          list: async (options) => {
            const prefix = options?.prefix ?? '';
            const keys = [...delegateMap.keys()]
              .filter((name) => name.startsWith(prefix))
              .map((name) => ({ name }));
            return { keys, list_complete: true, cacheStatus: null };
          },
          put: async (key, value) => {
            delegateMap.set(key, value);
          },
          delete: async (key) => {
            delegateMap.delete(key);
          },
        },
      }
    );

    expect(await kv.get('jobs:status:audit_retention', { type: 'json' })).toEqual({ lastRun: 123 });
    expect(await kv.getWithMetadata('jobs:status:audit_retention', { type: 'json' })).toEqual({
      value: { lastRun: 123 },
      metadata: null,
      cacheStatus: null,
    });
    expect(await kv.get('tenant:regions', { type: 'json' })).toEqual({ ap: 'tokyo' });
    expect(await kv.getWithMetadata('tenant:regions', { type: 'json' })).toEqual({
      value: { ap: 'tokyo' },
      metadata: null,
      cacheStatus: null,
    });
    expect(await kv.list({ prefix: 'tenant:' })).toEqual({
      keys: [{ name: 'tenant:regions' }],
      list_complete: true,
      cacheStatus: null,
    });
    await kv.put?.('tenant:new-config', 'ok');
    expect(delegateMap.get('tenant:new-config')).toBe('ok');
    await kv.delete?.('tenant:new-config');
    expect(delegateMap.has('tenant:new-config')).toBe(false);
    await expect(kv.put?.('jobs:forbidden', '1')).rejects.toThrow(
      'aws_scheduled_jobs_config_read_only'
    );

    // Writable scheduled jobs store passes PostgresTransientStateStore's 30-day MAX_TTL_MS check,
    // and maintenanceMode explicitly clears serving AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE!
    const recordedStatePuts: Array<{ id: string; ttlChecked: boolean }> = [];
    const realTransientState = new PostgresTransientStateStore({
      query: vi.fn(async (_sql: string, params?: readonly unknown[]) => {
        const keyParam = typeof params?.[1] === 'string' ? params[1] : '';
        recordedStatePuts.push({ id: keyParam, ttlChecked: true });
        return { rows: [], rowCount: 1 };
      }),
    });
    const writableJobsKv = createAwsScheduledJobsConfigStore(realTransientState, {
      writable: true,
    });
    await expect(
      writableJobsKv.put?.('jobs:log-iceberg:stage-rotation:gen-1', '2')
    ).resolves.toBeUndefined();
    expect(recordedStatePuts).toEqual([
      { id: 'authrim-config:jobs:log-iceberg:stage-rotation:gen-1', ttlChecked: true },
    ]);

    const servingArchiveEnv = composeAwsLogArchiveEnv({
      store,
      environmentName: 'fresh-test',
      adminDb,
      coreDb: adminDb,
      archive: {
        accountId: '123456789012',
        bucket: 'fresh-test-123456789012-ap-northeast-1-logs',
        region: 'ap-northeast-1',
        s3Client: { send: vi.fn(async () => ({})) },
      },
      maintenanceMode: false,
    });
    expect(servingArchiveEnv.AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE).toBe('enabled');
    const mergedMaintEnv = {
      ...servingArchiveEnv,
      ...composeAwsLogArchiveEnv({
        store,
        environmentName: 'fresh-test',
        adminDb,
        coreDb: adminDb,
        archive: {
          accountId: '123456789012',
          bucket: 'fresh-test-123456789012-ap-northeast-1-logs',
          region: 'ap-northeast-1',
          s3Client: { send: vi.fn(async () => ({})) },
        },
        maintenanceMode: true,
      }),
    };
    expect(mergedMaintEnv.AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE).toBeUndefined();
  });

  it('keeps createPostgresAuditRuntimePorts.append idempotent after drain deleted the staging row via persistent receipt and binds maintenance data ports directly to core/pii', async () => {
    const storedByKey = new Map<string, Record<string, unknown>>();
    const receiptsByKey = new Map<string, { payload: unknown; expiresAtMs: number }>();
    const fakeStateDb = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM authrim_aws_transient_state')) {
          const tenantId = typeof params?.[0] === 'string' ? params[0] : '';
          const id = typeof params?.[1] === 'string' ? params[1] : '';
          const nowMs = typeof params?.[2] === 'number' ? params[2] : 0;
          const found = receiptsByKey.get(`${tenantId}:${id}`);
          return found && found.expiresAtMs > nowMs
            ? { rows: [{ payload: found.payload }] }
            : { rows: [] };
        }
        const tenantId = typeof params?.[0] === 'string' ? params[0] : '';
        const id = typeof params?.[1] === 'string' ? params[1] : '';
        const payloadText = typeof params?.[4] === 'string' ? params[4] : '{}';
        const incoming = JSON.parse(payloadText) as Record<string, unknown>;
        const mapKey = `${tenantId}:${id}`;
        const existing = storedByKey.get(mapKey);
        if (!existing) {
          storedByKey.set(mapKey, incoming);
          return { rows: [{ id }] };
        }
        if (JSON.stringify(existing) === JSON.stringify(incoming)) {
          return { rows: [{ id }] };
        }
        return { rows: [] };
      }),
    };

    const auditPorts = createPostgresAuditRuntimePorts(fakeStateDb as never, ['default'], {
      checkDrainedReceipt: true,
      clock: () => 1_760_000_010_000,
    });
    const sampleEntry = {
      id: 'evt-idempotent-1',
      tenantId: 'default',
      userId: 'user-99',
      action: 'user.login',
      resource: 'session',
      resourceId: `sid_${'b'.repeat(64)}`,
      ipAddress: '203.0.113.10',
      userAgent: 'vitest',
      metadata: JSON.stringify({ result: 'success' }),
      severity: 'info' as const,
      createdAt: 1_760_000_000_000,
    };

    await auditPorts.append(sampleEntry);
    const saved = storedByKey.get('default:evt-idempotent-1');
    if (!saved) throw new Error('expected saved staging row');

    // Simulate completed drain: persistent receipt written and staging row deleted!
    receiptsByKey.set(`default:${awsAuditDrainReceiptKey(sampleEntry.id)}`, {
      payload: {
        inputDigest: computeAwsAuditStagingInputDigest({
          tenantId: sampleEntry.tenantId,
          id: sampleEntry.id,
          createdAt: sampleEntry.createdAt,
          action: sampleEntry.action,
          payload: saved,
        }),
        anonymizedUserId: 'anon-pinned-99',
      },
      expiresAtMs: 1_790_000_000_000,
    });
    storedByKey.delete('default:evt-idempotent-1');

    // Re-sending identical entry AFTER staging row was drained and deleted succeeds without re-staging!
    await expect(auditPorts.append(sampleEntry)).resolves.toBeUndefined();
    expect(storedByKey.size).toBe(0);
    // Conflicting post-drain payload still fails closed with aws_audit_event_conflict!
    await expect(auditPorts.append({ ...sampleEntry, action: 'user.logout' })).rejects.toThrow(
      'aws_audit_event_conflict'
    );

    // Dedicated maintenance data ports resolve PII directly from piiMaint even without Lookup.
    const coreQueryOne = vi.fn(async () => ({ id: 'account:user-99' }));
    const coreMaint = {
      queryOne: coreQueryOne,
    } as unknown as DatabaseAdapter;
    const piiQueryOne = vi.fn(async () => null);
    const piiMaint = {
      queryOne: piiQueryOne,
    } as unknown as DatabaseAdapter;
    const maintPorts = createAwsMaintenanceAuditDataPorts({ core: coreMaint, pii: piiMaint });
    const resolvedPii = await maintPorts.resolveAccountPiiForAudit({
      tenantId: 'default',
      accountId: 'account:user-99',
    });
    expect(resolvedPii).toBe(piiMaint);
    expect(piiQueryOne).toHaveBeenCalledWith(expect.stringContaining('FROM account_pii_records'), [
      'default',
      'user-99',
      'default',
      'account:user-99',
    ]);
    expect(coreQueryOne).toHaveBeenCalledWith(expect.stringContaining('FROM identity_accounts'), [
      'account:user-99',
      'default',
      'default',
      'user-99',
    ]);
  });

  it('creates and resolves audit pseudonyms against current Core/PII/Admin schemas without users_core or pre-existing anonymization_map rows', async () => {
    const repoRoot = resolve(__dirname, '../../../..');
    const coreSqlite = openSqlite();
    for (const sql of readCurrentStreamSql(resolve(repoRoot, 'migrations/core/d1'))) {
      coreSqlite.exec(sql);
    }
    const piiSqlite = openSqlite();
    for (const sql of readCurrentStreamSql(resolve(repoRoot, 'migrations/pii/d1'))) {
      piiSqlite.exec(sql);
    }
    const adminSqlite = openSqlite();
    for (const sql of readCurrentStreamSql(resolve(repoRoot, 'migrations/admin/d1'))) {
      adminSqlite.exec(sql);
    }

    // Confirm legacy users_core table does NOT exist in the current Core schema.
    expect(
      coreSqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users_core'")
        .get()
    ).toBeUndefined();

    const nowSec = 1_760_000_000;
    const nowMs = nowSec * 1000;
    coreSqlite
      .prepare(
        `INSERT INTO tenants (id, tenant_code, tenant_key, name, is_default, created_at, updated_at, lifecycle_state)
         VALUES ('tenant-live', 'code-live', 'tkey_live', 'Live Tenant', 1, ?, ?, 'active')`
      )
      .run(nowSec, nowSec);
    // 1. Account in identity_accounts with NO account_pii_records row and NO anonymization_map row yet.
    coreSqlite
      .prepare(
        `INSERT INTO identity_accounts (
           id, tenant_id, account_type, lifecycle_state, user_id, created_at, updated_at, directory_publication_state
         ) VALUES ('account:fresh-core-user-1', 'tenant-live', 'end_user', 'active', 'fresh-core-user-1', ?, ?, 'active')`
      )
      .run(nowSec, nowSec);
    // 2. Account in account_pii_records (canonical `account:<id>` account_id) with NO anonymization_map row yet.
    piiSqlite
      .prepare(
        `INSERT INTO account_pii_records (
           tenant_id, account_id, user_id, subject_id, lifecycle_state, claims_json, custom_attributes_json, version, created_at, updated_at
         ) VALUES ('tenant-live', 'account:pii-record-user-2', 'pii-record-user-2', 'subject:pii-record-user-2', 'active', '{}', '{}', 1, ?, ?)`
      )
      .run(nowMs, nowMs);

    const coreAdapter = sqliteAdapter(coreSqlite, 'd1');
    const piiAdapter = sqliteAdapter(piiSqlite, 'd1');
    const adminAdapter = sqliteAdapter(adminSqlite, 'd1');
    const store = generateAwsAdminAuditLogStore(nowMs);

    const stagedRows = [
      {
        tenant_id: 'tenant-live',
        id: 'evt-core-only-1',
        created_at_ms: nowMs + 1_000,
        action: 'auth.passkey.succeeded',
        payload: {
          userId: 'fresh-core-user-1',
          resource: 'session',
          resourceId: `sid_${'d'.repeat(64)}`,
          severity: 'info',
          metadata: { result: 'success', userId: 'fresh-core-user-1' },
        },
      },
      {
        tenant_id: 'tenant-live',
        id: 'evt-ghost-404',
        created_at_ms: nowMs + 2_000,
        action: 'auth.passkey.failed',
        payload: {
          userId: 'ghost-nonexistent-user',
          resource: 'user',
          resourceId: 'ghost-nonexistent-user',
          severity: 'warning',
          metadata: { result: 'failure', errorCode: 'user_not_found' },
        },
      },
    ];
    const receipts = new Map<string, { payload: unknown; expiresAtMs: number }>();
    const makeStateDb = (rows: typeof stagedRows) => ({
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('SELECT tenant_id, id')) {
          return { rows: rows.map((r) => ({ ...r, payload: structuredClone(r.payload) })) };
        }
        if (sql.includes('SELECT payload') && sql.includes('FROM authrim_aws_transient_state')) {
          const tenantParam = typeof params?.[0] === 'string' ? params[0] : '';
          const idParam = typeof params?.[1] === 'string' ? params[1] : '';
          const entry = receipts.get(`${tenantParam}:${idParam}`);
          const minMs = typeof params?.[2] === 'number' ? params[2] : 0;
          return entry && entry.expiresAtMs > minMs
            ? { rows: [{ payload: entry.payload }] }
            : { rows: [] };
        }
        if (sql.includes('INSERT INTO authrim_aws_transient_state')) {
          const tenantParam = typeof params?.[0] === 'string' ? params[0] : '';
          const idParam = typeof params?.[1] === 'string' ? params[1] : '';
          const key = `${tenantParam}:${idParam}`;
          if (receipts.has(key)) return { rows: [] };
          const payloadJson = typeof params?.[2] === 'string' ? params[2] : '{}';
          const parsed = JSON.parse(payloadJson) as unknown;
          const expiresAtMs = typeof params?.[4] === 'number' ? params[4] : 0;
          receipts.set(key, { payload: parsed, expiresAtMs });
          return { rows: [{ payload: parsed }] };
        }
        if (sql.includes('DELETE FROM authrim_aws_audit_events')) {
          rows.splice(0);
          return { rows: [] };
        }
        return { rows: [] };
      }),
    });

    const baseArchiveEnv = composeAwsLogArchiveEnv({
      store,
      environmentName: 'fresh-live',
      adminDb: adminAdapter,
      coreDb: coreAdapter,
      archive: {
        accountId: '123456789012',
        bucket: 'fresh-live-123456789012-ap-northeast-1-logs',
        region: 'ap-northeast-1',
        s3Client: { send: vi.fn(async () => ({})) },
      },
      maintenanceMode: true,
    });

    // Pass 1: Core + PII wired (`env.DB` + `env.DB_PII`), no Lookup runtime ports.
    const drained1 = await drainAwsPostgresAuditEventsToLogStore({
      stateDb: makeStateDb(stagedRows) as never,
      adminDb: adminAdapter,
      env: {
        ...baseArchiveEnv,
        DB: coreAdapter,
        DB_ADMIN: adminAdapter,
        DB_PII: piiAdapter,
        DEFAULT_TENANT_ID: 'tenant-live',
      } as unknown as Env,
      deadlineMs: nowMs + 30_000,
      clock: () => nowMs + 5_000,
    });
    expect(drained1).toEqual({ drained: 2, more: false });

    const createdCoreUserMap = piiSqlite
      .prepare(
        `SELECT anonymized_user_id FROM pii_erasure_tombstones
          WHERE tenant_id = 'tenant-live' AND erasure_kind = 'anonymization_map' AND record_id = 'fresh-core-user-1'`
      )
      .get() as { anonymized_user_id?: string } | undefined;
    expect(createdCoreUserMap?.anonymized_user_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
    );

    // Non-existent subject never fabricates an anchor or anonymization_map row.
    expect(
      piiSqlite
        .prepare(
          `SELECT 1 FROM pii_erasure_tombstones WHERE tenant_id = 'tenant-live' AND record_id = 'ghost-nonexistent-user'`
        )
        .get()
    ).toBeUndefined();
    expect(
      piiSqlite
        .prepare(
          `SELECT 1 FROM account_pii_records WHERE tenant_id = 'tenant-live' AND user_id = 'ghost-nonexistent-user'`
        )
        .get()
    ).toBeUndefined();

    // Pass 2: PII-only fallback (`DB: undefined`) resolves `account_pii_records.account_id = 'account:pii-record-user-2'`.
    const piiOnlyRows = [
      {
        tenant_id: 'tenant-live',
        id: 'evt-pii-only-2',
        created_at_ms: nowMs + 3_000,
        action: 'auth.passkey.succeeded',
        payload: {
          userId: 'pii-record-user-2',
          resource: 'session',
          resourceId: `sid_${'e'.repeat(64)}`,
          severity: 'info',
          metadata: { result: 'success', userId: 'pii-record-user-2' },
        },
      },
    ];
    const drained2 = await drainAwsPostgresAuditEventsToLogStore({
      stateDb: makeStateDb(piiOnlyRows) as never,
      adminDb: adminAdapter,
      env: {
        ...baseArchiveEnv,
        DB: undefined,
        DB_ADMIN: adminAdapter,
        DB_PII: piiAdapter,
        DEFAULT_TENANT_ID: 'tenant-live',
        LOG_ICEBERG_TENANT_KEYS_JSON: JSON.stringify({ 'tenant-live': 'tkey_live' }),
      } as unknown as Env,
      deadlineMs: nowMs + 30_000,
      clock: () => nowMs + 6_000,
    });
    expect(drained2).toEqual({ drained: 1, more: false });

    const createdPiiUserMap = piiSqlite
      .prepare(
        `SELECT anonymized_user_id FROM pii_erasure_tombstones
          WHERE tenant_id = 'tenant-live' AND erasure_kind = 'anonymization_map' AND record_id = 'pii-record-user-2'`
      )
      .get() as { anonymized_user_id?: string } | undefined;
    expect(createdPiiUserMap?.anonymized_user_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
    );

    const storedEvents = adminSqlite
      .prepare(
        `SELECT event_id, header_json FROM log_iceberg_records
          WHERE record_kind = 'record' ORDER BY event_id ASC`
      )
      .all() as Array<{ event_id: string; header_json: string }>;
    expect(storedEvents).toHaveLength(3);
    const byId = new Map(
      storedEvents.map((row) => [
        row.event_id,
        JSON.parse(row.header_json) as { subject_id: string | null },
      ])
    );
    expect(byId.get('evt-core-only-1')?.subject_id).toBe(createdCoreUserMap?.anonymized_user_id);
    expect(byId.get('evt-ghost-404')?.subject_id).toBeNull();
    expect(byId.get('evt-pii-only-2')?.subject_id).toBe(createdPiiUserMap?.anonymized_user_id);
  });

  it('registers pii_log_purge scopes even when log_iceberg_records has a multi-page backlog, scopes deferral to scheduled mode, and lists jobs:* keys with getWithMetadata parity', async () => {
    expect(
      shouldDeferLogIcebergRetentionScope(
        { AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE: 'enabled' },
        { mode: 'scheduled' }
      )
    ).toBe(true);
    expect(
      shouldDeferLogIcebergRetentionScope(
        { AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE: 'enabled' },
        { mode: 'pipeline' }
      )
    ).toBe(false);

    const migrationsRoot = resolve(__dirname, '../../../../migrations');
    const coreSqlite = openSqlite();
    for (const sql of readCurrentStreamSql(resolve(migrationsRoot, 'core/d1'))) {
      coreSqlite.exec(sql);
    }
    const piiSqlite = openSqlite();
    for (const sql of readCurrentStreamSql(resolve(migrationsRoot, 'pii/d1'))) {
      piiSqlite.exec(sql);
    }
    const adminSqlite = openSqlite();
    for (const sql of readCurrentStreamSql(resolve(migrationsRoot, 'admin/d1'))) {
      adminSqlite.exec(sql);
    }

    const nowSec = 1_785_000_000;
    const nowMs = nowSec * 1000;
    coreSqlite
      .prepare(
        `INSERT INTO tenants (id, tenant_code, tenant_key, name, is_default, lifecycle_state, created_at, updated_at)
         VALUES ('tenant-purge', 'code-purge', 'tkey_purge', 'Purge Tenant', 0, 'active', ?, ?),
                ('tenant-hot', 'code-hot', 'tkey_hot', 'Hot Tenant', 0, 'active', ?, ?)`
      )
      .run(nowSec, nowSec, nowSec, nowSec);

    piiSqlite
      .prepare(
        `INSERT INTO pii_coordination_state (
           scope_id, namespace, state_key, epoch_or_version, correlation_id, updated_at
         ) VALUES ('tenant-purge', 'pii_log_purge', 'user-purge-1', 1, '11111111-1111-4111-8111-111111111111', ?)`
      )
      .run(nowMs);

    const store = generateAwsAdminAuditLogStore(nowMs);
    const coreAdapter = sqliteAdapter(coreSqlite, 'd1');
    const piiAdapter = sqliteAdapter(piiSqlite, 'd1');
    const adminAdapter = sqliteAdapter(adminSqlite, 'd1');

    // Seed 3 distinct `log_iceberg_records` scopes so `maxScopes: 2` leaves `logMore === true`.
    for (const ds of ['core.event_log', 'runtime.system_events', 'runtime.admin_job_events']) {
      adminSqlite
        .prepare(
          `INSERT INTO log_iceberg_records (
             id, record_kind, tenant_id, tenant_key, source_dataset, event_id, storage_generation,
             event_at, ingested_at, payload_hmac, envelope_digest, header_json, body_bytes, part_count, created_at
           ) VALUES (?, 'record', 'tenant-hot', 'tkey_hot', ?, ?, ?, ?, ?, ?, ?, '{}', 16, 1, ?)`
        )
        .run(
          `rec_${ds}`,
          ds,
          `evt_${ds}`,
          store.storageGeneration,
          nowMs,
          nowMs,
          'a'.repeat(64),
          'b'.repeat(64),
          nowMs
        );
    }

    const kvRows = new Map<string, string>();
    const pgState = new PostgresTransientStateStore({
      query: async <Row extends Record<string, unknown>>(
        sql: string,
        params: unknown[] = []
      ): Promise<{ rows: Row[]; rowCount: number | null }> => {
        if (sql.includes('/* aws-transient:put-key */')) {
          const id = typeof params[1] === 'string' ? params[1] : '';
          const payloadRaw = typeof params[2] === 'string' ? params[2] : '{}';
          const parsed = JSON.parse(payloadRaw) as { value?: string };
          kvRows.set(id, parsed.value ?? '');
          return { rows: [{ id } as unknown as Row], rowCount: 1 };
        }
        if (sql.includes('/* aws-transient:get-key */')) {
          const id = typeof params[1] === 'string' ? params[1] : '';
          const val = kvRows.get(id);
          return val !== undefined
            ? { rows: [{ payload: { value: val } } as unknown as Row], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (sql.includes('/* aws-transient:list-keys */')) {
          const prefix = typeof params[1] === 'string' ? params[1] : '';
          const after = typeof params[2] === 'string' ? params[2] : null;
          const limit = typeof params[3] === 'number' ? params[3] : 1000;
          const matching = [...kvRows.keys()]
            .filter((k) => k.startsWith(prefix) && (after === null || k > after))
            .sort()
            .slice(0, limit)
            .map((id) => ({ id }) as unknown as Row);
          return { rows: matching, rowCount: matching.length };
        }
        if (sql.includes('/* aws-transient:delete-key */')) {
          const id = typeof params[1] === 'string' ? params[1] : '';
          const had = kvRows.delete(id);
          return had
            ? { rows: [{ id } as unknown as Row], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    });

    const registryDelegate = createInMemoryRuntimeRegistryKv(adminAdapter, () => nowMs);
    await registryDelegate.put('runtime:entry-a', JSON.stringify({ ok: true }));
    expect(await registryDelegate.getWithMetadata('runtime:entry-a', 'json')).toEqual({
      value: { ok: true },
      metadata: null,
      cacheStatus: null,
    });
    const tenantConfigStore = createAwsAdminTenantConfigStore(adminAdapter, () => nowMs);
    await tenantConfigStore.put('marker:prov-1', 'ready');
    expect(await tenantConfigStore.getWithMetadata('marker:prov-1')).toEqual({
      value: 'ready',
      metadata: null,
      cacheStatus: null,
    });

    const jobsConfig = createAwsScheduledJobsConfigStore(pgState, {
      writable: true,
      delegate: registryDelegate,
    });

    const archiveEnv = composeAwsLogArchiveEnv({
      store,
      environmentName: 'fresh-scope-fairness',
      adminDb: adminAdapter,
      coreDb: coreAdapter,
      archive: {
        accountId: '123456789012',
        bucket: 'fresh-scope-fairness-123456789012-ap-northeast-1-logs',
        region: 'ap-northeast-1',
        s3Client: { send: vi.fn(async () => ({})) },
      },
      maintenanceMode: true,
    });

    const reg = await registerMissingAwsLogIcebergRetentionScopes(
      {
        ...archiveEnv,
        DB: coreAdapter,
        DB_PII: piiAdapter,
        DB_ADMIN: adminAdapter,
        AUTHRIM_CONFIG: jobsConfig as unknown as KVNamespace,
      } as unknown as Env,
      adminAdapter,
      { maxScopes: 2, deadlineMs: nowMs + 10_000, clock: () => nowMs }
    );
    expect(reg.more).toBe(true);
    expect(reg.registered).toBe(2);

    // Verify `tenant-purge` (`pii.pii_log`) was registered on the VERY FIRST slice despite `logMore: true`!
    const purgeJob = adminSqlite
      .prepare(
        `SELECT tenant_id, scope_key FROM admin_jobs
          WHERE job_type = 'log_iceberg_retention' AND tenant_id = 'tenant-purge'`
      )
      .get() as { tenant_id: string; scope_key: string } | undefined;
    expect(purgeJob?.tenant_id).toBe('tenant-purge');
    expect(purgeJob?.scope_key).toContain('tkey_purge\tpii.pii_log');

    await jobsConfig.put?.('jobs:extra-cursor', 'v2');
    const page1 = await jobsConfig.list({ prefix: 'jobs:', limit: 1 });
    expect(page1.keys).toHaveLength(1);
    expect(page1.list_complete).toBe(false);
    expect(typeof page1.cursor).toBe('string');
    const page2 = await jobsConfig.list({ prefix: 'jobs:', limit: 1, cursor: page1.cursor });
    expect(page2.keys).toHaveLength(1);
    expect(page2.list_complete).toBe(false);
    expect(typeof page2.cursor).toBe('string');
    const page3 = await jobsConfig.list({ prefix: 'jobs:', limit: 10, cursor: page2.cursor });
    expect(page3.list_complete).toBe(true);
    expect([...page1.keys, ...page2.keys, ...page3.keys].map((k) => k.name)).toEqual([
      'jobs:extra-cursor',
      `jobs:log-iceberg:pii-purge-scope-scan-cursor:${store.storageGeneration}`,
      `jobs:log-iceberg:scope-scan-cursor:${store.storageGeneration}`,
    ]);
    expect(
      await jobsConfig.getWithMetadata(
        `jobs:log-iceberg:scope-scan-cursor:${store.storageGeneration}`
      )
    ).toMatchObject({
      value: expect.stringContaining('tkey_hot') as unknown,
      metadata: null,
    });
  });
});
