/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unnecessary-type-assertion -- untyped fake adapter rows and table metadata */
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import type { IcebergLoadedTable } from '@authrim/ar-lib-logging/iceberg';
import {
  buildLogPlatformStatus,
  summarizeLogArchiveTable,
  type BuildLogPlatformStatusInput,
} from '../log-platform-status';

const NOW = Date.UTC(2026, 10, 26, 6, 0, 0);
const TABLE_UUID = '4eb1cd44-3610-4b17-81eb-035776e79fa2';

const pipelineEnv = {
  AUTHRIM_LOG_ARCHIVE_MODE: 'pipeline',
  AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: 'gen-2026-11-01',
  AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
  AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: '2026-11-01T00:00:00.000Z',
  AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: '98edc9b77724418e61ae577980a7369b',
  AUTHRIM_LOG_ARCHIVE_BUCKET: 'demo-log-archive',
  AUTHRIM_LOG_ARCHIVE_CATALOG_URI:
    'https://catalog.cloudflarestorage.com/98edc9b77724418e61ae577980a7369b/demo-log-archive',
  AUTHRIM_LOG_ARCHIVE_WAREHOUSE: '98edc9b77724418e61ae577980a7369b_demo-log-archive',
  AUTHRIM_LOG_ARCHIVE_NAMESPACE: 'authrim',
  AUTHRIM_LOG_ARCHIVE_TABLE: 'logs_v1',
  AUTHRIM_LOG_ARCHIVE_TABLE_UUID: TABLE_UUID,
  AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: 'f'.repeat(64),
  LOG_ARCHIVE_CATALOG_READ_TOKEN: 'read-token',
} as any;

const scheduledEnv = {
  ...pipelineEnv,
  AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
  AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS: '7',
  AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES: '15',
} as any;

function table(
  snapshots: { id: number; at: number; operation: string; files?: number; records?: number }[],
  currentId: number | null,
  uuid = TABLE_UUID
): IcebergLoadedTable {
  return {
    metadataLocation: 's3://demo-log-archive/metadata/v9.metadata.json',
    metadata: {
      'table-uuid': uuid,
      'current-snapshot-id': currentId,
      snapshots: snapshots.map((s) => ({
        'snapshot-id': s.id,
        'timestamp-ms': s.at,
        summary: {
          operation: s.operation,
          ...(s.files === undefined ? {} : { 'total-data-files': String(s.files) }),
          ...(s.records === undefined ? {} : { 'total-records': String(s.records) }),
        },
      })),
    } as any,
  };
}

/** Answers each SQL by the table it reads; unknown statements return nothing. */
function fakeAdapter(rows: Record<string, unknown>): DatabaseAdapter {
  const pick = (sql: string) => {
    for (const [needle, value] of Object.entries(rows)) if (sql.includes(needle)) return value;
    return undefined;
  };
  return {
    query: vi.fn(async (sql: string) => (pick(sql) as unknown[]) ?? []),
    queryOne: vi.fn(async (sql: string) => pick(sql) ?? null),
  } as unknown as DatabaseAdapter;
}

const okProbe = {
  ok: true,
  reason: null,
  has_archive: true,
  coverage: { consistency: 'eventual' as const, pending_deliveries: 0, complete: false },
};

function input(overrides: Partial<BuildLogPlatformStatusInput>): BuildLogPlatformStatusInput {
  return {
    env: pipelineEnv,
    adapter: fakeAdapter({}),
    repository: {
      detectCatalogRepairFindings: vi.fn(async () => []),
      readCoverageLastCheckedAt: vi.fn(async () => null),
    },
    tenantId: 'tenant-a',
    platform: false,
    tenantKey: 'tk-a',
    now: NOW,
    readProbe: okProbe,
    loadTable: async () => table([], null),
    ...overrides,
  };
}

describe('summarizeLogArchiveTable', () => {
  it('reads the current snapshot and the newest compaction from the metadata alone', () => {
    const summary = summarizeLogArchiveTable(
      table(
        [
          { id: 1, at: NOW - 5000, operation: 'append', files: 600, records: 1700 },
          { id: 2, at: NOW - 4000, operation: 'replace', files: 11, records: 1700 },
          { id: 3, at: NOW - 3000, operation: 'append', files: 12, records: 1732 },
          { id: 4, at: NOW - 6000, operation: 'replace', files: 9 },
        ],
        3
      )
    );
    expect(summary).toEqual({
      uuid: TABLE_UUID,
      snapshot_count: 4,
      current_snapshot: {
        id: '3',
        committed_at: NOW - 3000,
        operation: 'append',
        total_data_files: 12,
        total_records: 1732,
      },
      last_compaction_at: NOW - 4000,
    });
  });

  it('keeps 64-bit snapshot IDs that arrive as bigint', () => {
    const big = 9_007_199_254_740_993n;
    const summary = summarizeLogArchiveTable({
      metadataLocation: 'x',
      metadata: {
        'table-uuid': TABLE_UUID,
        'current-snapshot-id': big,
        snapshots: [
          {
            'snapshot-id': big,
            'timestamp-ms': BigInt(NOW),
            summary: { operation: 'append', 'total-data-files': '200' },
          },
        ],
      } as any,
    });
    expect(summary.current_snapshot).toEqual({
      id: '9007199254740993',
      committed_at: NOW,
      operation: 'append',
      total_data_files: 200,
      total_records: null,
    });
  });

  it('tolerates a table without snapshots or summaries', () => {
    expect(summarizeLogArchiveTable(table([], null))).toEqual({
      uuid: TABLE_UUID,
      snapshot_count: 0,
      current_snapshot: null,
      last_compaction_at: null,
    });
    const bare = table([{ id: 7, at: NOW, operation: 'append' }], 7);
    delete (bare.metadata as any).snapshots[0].summary;
    expect(summarizeLogArchiveTable(bare).current_snapshot).toEqual({
      id: '7',
      committed_at: NOW,
      operation: null,
      total_data_files: null,
      total_records: null,
    });
  });
});

describe('buildLogPlatformStatus', () => {
  it('reports an unconfigured archive without touching the catalog', async () => {
    const loadTable = vi.fn();
    const status = await buildLogPlatformStatus(input({ env: {} as any, loadTable }));
    expect(loadTable).not.toHaveBeenCalled();
    expect(status.archive).toMatchObject({
      configured: false,
      configuration_error: 'log_iceberg_configuration_required',
      reachable: false,
      table: null,
      table_size_hint: null,
    });
    expect(status.delivery).toEqual({
      recent: { prepared: 0, published: 0, aborted: 0, ingested: 0 },
      last_ingested_at: null,
      oldest_prepared_at: null,
      outbox: null,
      export: null,
    });
    expect(status.audit_coverage.last_checked_at).toBeNull();
    expect(status.audit_coverage.covered).toBeGreaterThan(0);
  });

  it('reports the archive query engine to a platform caller without exposing the token', async () => {
    const plain = await buildLogPlatformStatus(input({ platform: true, tenantId: null }));
    expect(plain.archive.query_engine).toEqual({
      selected: 'current',
      source: 'default',
      r2_sql_token_bound: false,
      cold_r2_sql_token_bound: false,
      cold_read: { selected: 'off', active: false, inactive_reason: null },
    });

    const secret = 'r2-sql-secret-value';
    const bound = await buildLogPlatformStatus(
      input({
        platform: true,
        tenantId: null,
        env: {
          ...pipelineEnv,
          AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE: 'r2_sql',
          LOG_ARCHIVE_R2_SQL_READ_TOKEN: secret,
        },
      })
    );
    expect(bound.archive.query_engine).toEqual({
      selected: 'r2_sql',
      source: 'env',
      r2_sql_token_bound: true,
      cold_r2_sql_token_bound: false,
      cold_read: { selected: 'off', active: false, inactive_reason: null },
    });
    expect(JSON.stringify(bound)).not.toContain(secret);
  });

  it('says why a selected cold read does nothing, and whether the cold R2 SQL token is bound', async () => {
    const onR2Sql = await buildLogPlatformStatus(
      input({
        platform: true,
        tenantId: null,
        env: {
          ...(input({}).env as object),
          AUTHRIM_LOG_ARCHIVE_COLD_READ: 'on',
          AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE: 'r2_sql',
          LOG_ARCHIVE_R2_SQL_READ_TOKEN: 'x',
        } as any,
      })
    );
    // r2_sql reads the cold table too now; without a cold archive it says so, like the current engine.
    expect(onR2Sql.archive.query_engine?.cold_read).toEqual({
      selected: 'on',
      active: false,
      inactive_reason: 'cold_not_configured',
    });
    const withColdToken = await buildLogPlatformStatus(
      input({
        platform: true,
        tenantId: null,
        env: {
          ...(input({}).env as object),
          AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE: 'r2_sql',
          LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN: 'cold-secret-value',
        } as any,
      })
    );
    expect(withColdToken.archive.query_engine?.cold_r2_sql_token_bound).toBe(true);
    expect(JSON.stringify(withColdToken)).not.toContain('cold-secret-value');
    const unconfigured = await buildLogPlatformStatus(
      input({
        platform: true,
        tenantId: null,
        env: { ...(input({}).env as object), AUTHRIM_LOG_ARCHIVE_COLD_READ: 'on' } as any,
      })
    );
    expect(unconfigured.archive.query_engine?.cold_read).toMatchObject({
      selected: 'on',
      active: false,
      inactive_reason: 'cold_not_configured',
    });
  });

  it('still reports the query engine of an unconfigured archive to a platform caller', async () => {
    const status = await buildLogPlatformStatus(
      input({ env: {} as any, platform: true, tenantId: null })
    );
    expect(status.archive.configured).toBe(false);
    expect(status.archive.query_engine).toEqual({
      selected: 'current',
      source: 'default',
      r2_sql_token_bound: false,
      cold_r2_sql_token_bound: false,
      cold_read: { selected: 'off', active: false, inactive_reason: null },
    });
  });

  it('reports the hot table manifest count to a platform caller only, and survives an unreadable list', async () => {
    const hotManifestStatus = vi.fn(async () => ({ dataManifests: 21, lastRewriteAt: NOW - 5000 }));
    const platform = await buildLogPlatformStatus(
      input({ platform: true, tenantId: null, hotManifestStatus })
    );
    expect(platform.archive.hot_manifests).toEqual({
      data_manifests: 21,
      rewrite_threshold: 16,
      last_rewrite_at: NOW - 5000,
    });

    const tenant = await buildLogPlatformStatus(input({ hotManifestStatus }));
    expect(tenant.archive.hot_manifests).toBeNull();

    const broken = await buildLogPlatformStatus(
      input({
        platform: true,
        tenantId: null,
        hotManifestStatus: async () => {
          throw new Error('unreadable');
        },
      })
    );
    expect(broken.archive.hot_manifests).toBeNull();
    expect(broken.archive.reachable).toBe(true);
  });

  it('reports the cold transfer progress to a platform caller only, when a cold table is configured', async () => {
    const env = {
      ...pipelineEnv,
      AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID: 'cold-uuid',
      AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'on',
    };
    const day3 = NOW - 86_400_000 * 3;
    const day4 = NOW - 86_400_000 * 4;
    const day5 = NOW - 86_400_000 * 5;
    const adapter = fakeAdapter({
      // The list of completed days in the recopy window (2 due, 1 recently recopied).
      'SELECT state_key,value_json FROM admin_coordination_state': [
        {
          state_key: String(day5).padStart(16, '0'),
          value_json: JSON.stringify({ completed_at: day5, recopied_at: null }),
        },
        {
          state_key: String(day4).padStart(16, '0'),
          value_json: JSON.stringify({ completed_at: day4, recopied_at: null }),
        },
        {
          state_key: String(day3).padStart(16, '0'),
          value_json: JSON.stringify({ completed_at: day3, recopied_at: NOW - 1000 }),
        },
      ],
      'MAX(state_key) AS newest': {
        days: 3,
        rows: 120,
        newest: String(day3).padStart(16, '0'),
      },
    });
    const platform = await buildLogPlatformStatus(
      input({ env, adapter, platform: true, tenantId: null })
    );
    expect(platform.archive.cold_transfer).toEqual({
      enabled: true,
      selected: 'on',
      source: 'env',
      complete_days: 3,
      rows: 120,
      newest_complete_day: NOW - 86_400_000 * 3,
      recopy_due_days: 2,
      recopy_window_days: 7,
    });
    expect(
      (await buildLogPlatformStatus(input({ env, adapter }))).archive.cold_transfer
    ).toBeNull();
    // No cold table configured: nothing to report.
    const plain = await buildLogPlatformStatus(input({ adapter, platform: true, tenantId: null }));
    expect(plain.archive.cold_transfer).toBeNull();
    // The markers table not being there yet (database not migrated) must not fail the view.
    const broken = {
      ...adapter,
      queryOne: async (sql: string, ...rest: unknown[]) => {
        if (sql.includes("namespace='log_cold_day_marker'")) throw new Error('no such table');
        return (adapter.queryOne as (...args: unknown[]) => unknown)(sql, ...rest);
      },
    } as unknown as typeof adapter;
    const status = await buildLogPlatformStatus(
      input({ env, adapter: broken, platform: true, tenantId: null })
    );
    expect(status.archive.cold_transfer).toBeNull();
  });

  it('has no hot manifest count in the scheduled mode', async () => {
    const status = await buildLogPlatformStatus(
      input({
        env: scheduledEnv,
        platform: true,
        tenantId: null,
        hotManifestStatus: async () => ({ dataManifests: 40, lastRewriteAt: null }),
      })
    );
    expect(status.archive.hot_manifests).toBeNull();
  });

  it('reports a hot-only deployment as having no archive, never as a healthy one', async () => {
    const hotOnlyEnv = {
      AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
      AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
      AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: pipelineEnv.AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION,
      AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
      AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: pipelineEnv.AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT,
    } as any;
    const loadTable = vi.fn(async () => table([], null));
    const adapter = fakeAdapter({
      'SELECT MIN(ingested_at) AS oldest FROM log_iceberg_records': {
        oldest: NOW - 90 * 86_400_000,
      },
    });
    const status = await buildLogPlatformStatus(
      input({
        env: hotOnlyEnv,
        adapter,
        platform: true,
        tenantId: null,
        tenantKey: null,
        loadTable,
      })
    );
    expect(status.archive).toMatchObject({
      configured: true,
      mode: 'scheduled',
      hot_only: true,
      local_staging_only: false,
      reachable: false,
      reachability_error: 'log_iceberg_hot_only_archive_not_provided',
      export_interval_minutes: null,
      table: null,
    });
    expect(loadTable).not.toHaveBeenCalled();
    // Nothing exports: no backlog that would look like a stalled exporter.
    expect(status.delivery.export).toBeNull();
    const remote = await buildLogPlatformStatus(input({ env: scheduledEnv }));
    expect(remote.archive).toMatchObject({ hot_only: false, local_staging_only: false });
  });

  it('reports to a platform caller when the least recently re-verified hot-only fence was visited', async () => {
    const hotOnlyEnv = {
      AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
      AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
      AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: pipelineEnv.AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION,
      AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
      AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: pipelineEnv.AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT,
    } as any;
    const platform = { platform: true, tenantId: null, tenantKey: null } as const;
    // node-pg answers BIGINT as a string; the older of the two fence kinds wins.
    const adapter = fakeAdapter({
      'MIN(updated_at) AS oldest FROM admin_jobs': { oldest: String(NOW - 5_000) },
      'MIN(updated_at) AS oldest FROM log_iceberg_governance': { oldest: NOW - 9_000 },
    });
    const status = await buildLogPlatformStatus(input({ env: hotOnlyEnv, adapter, ...platform }));
    expect(status.archive.hot_only_reverify_oldest_at).toBe(NOW - 9_000);
    // No completed fence.
    const none = await buildLogPlatformStatus(
      input({ env: hotOnlyEnv, adapter: fakeAdapter({}), ...platform })
    );
    expect(none.archive.hot_only_reverify_oldest_at).toBeNull();
    // A tenant caller never sees the platform-wide rotation.
    const tenant = await buildLogPlatformStatus(input({ env: hotOnlyEnv, adapter }));
    expect(tenant.archive.hot_only_reverify_oldest_at).toBeNull();
    // Not hot-only.
    const remote = await buildLogPlatformStatus(input({ env: scheduledEnv, adapter, ...platform }));
    expect(remote.archive.hot_only_reverify_oldest_at).toBeNull();
    // An unreadable fence table does not take the view down.
    const failing = {
      ...fakeAdapter({}),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('MIN(updated_at) AS oldest')) throw new Error('no such table');
        return null;
      }),
    } as unknown as DatabaseAdapter;
    const unreadable = await buildLogPlatformStatus(
      input({ env: hotOnlyEnv, adapter: failing, ...platform })
    );
    expect(unreadable.archive.hot_only_reverify_oldest_at).toBeNull();
  });

  it('keeps the query engine out of a tenant caller view', async () => {
    const status = await buildLogPlatformStatus(
      input({
        env: { ...pipelineEnv, AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE: 'r2_sql' },
      })
    );
    expect(status.archive.query_engine).toBeNull();
  });

  it('flags, for a platform caller, a pipeline archive whose table outgrew the read limit', async () => {
    const adapter = fakeAdapter({
      "AND status = 'prepared'": { oldest: NOW - 5000 },
      "object_kind = 'iceberg_publication'": [
        { state: 'published', total: '40' },
        { state: 'prepared', total: 2 },
      ],
      "SUM(CASE WHEN state IN ('preparing','pending')": {
        pending: '3',
        queued: 1,
        oldest_pending_at: NOW - 60000,
        orphaned: '1',
        oldest_orphaned_at: NOW - 7_200_000,
        abandoned: '2',
      },
      'WHERE last_error_code IS NOT NULL': { last_error_code: 'stream_timeout' },
      "WHERE state = 'ingested' AND stream_acknowledged_at IS NOT NULL": {
        total: '38',
        last_at: NOW - 240000,
      },
      'FROM log_chunk_record_index': { total: 5 },
      'FROM logging_usage_aggregates': [{ lane: 'critical', status: 'delivered', total: 9 }],
    });
    const repository = {
      detectCatalogRepairFindings: vi.fn(async () => [
        { safety: 'safe_auto', plane: 'sensitive_detail' },
        { safety: 'safe_auto', plane: 'archive' },
      ]),
      readCoverageLastCheckedAt: vi.fn(async () => NOW - 1000),
    } as any;
    const status = await buildLogPlatformStatus(
      input({
        adapter,
        repository,
        platform: true,
        loadTable: async () =>
          table([{ id: 1, at: NOW - 1000, operation: 'append', files: 603, records: 1700 }], 1),
      })
    );
    expect(status.archive).toMatchObject({
      configured: true,
      mode: 'pipeline',
      generation: 'gen-2026-11-01',
      reachable: true,
      reachability_error: null,
      table_size_hint: { max_files: 128, data_files_over_limit: true },
      export_interval_minutes: null,
      read_probe: okProbe,
    });
    expect(status.archive.table?.current_snapshot?.total_data_files).toBe(603);
    expect(status.archive.table?.last_compaction_at).toBeNull();
    expect(status.delivery).toEqual({
      recent: { prepared: 2, published: 40, aborted: 0, ingested: 38 },
      last_ingested_at: NOW - 240000,
      oldest_prepared_at: NOW - 5000,
      outbox: {
        pending: 3,
        queued: 1,
        oldest_pending_at: NOW - 60000,
        orphaned: 1,
        oldest_orphaned_at: NOW - 7_200_000,
        abandoned: 2,
        last_error_code: 'stream_timeout',
      },
      export: null,
    });
    expect(status.audit_coverage.last_checked_at).toBe(NOW - 1000);
    expect(status.chunk_catalog).toEqual({
      scan_limit: 200,
      sampled_repair_findings: 2,
      sampled_sensitive_detail_findings: 1,
      sensitive_detail_index: [{ store: 'DB_ADMIN', indexed_objects: 5, error: null }],
    });
    expect(status.delivery_lanes).toEqual([{ lane: 'critical', status: 'delivered', total: 9 }]);
    // Tenant scoping: the tenant id goes to the Iceberg tables, the tenant key to the lanes.
    const sql = (adapter.query as any).mock.calls.map((c: unknown[]) => c[0] as string);
    const publicationSql = sql.find((s: string) =>
      s.includes("object_kind = 'iceberg_publication'")
    );
    expect(publicationSql).toContain('tenant_id = ?');
    // The counts are the window's, not the generation's lifetime.
    expect(publicationSql).toContain('created_at >= ?');
    expect(sql.find((s: string) => s.includes('logging_usage_aggregates'))).toContain(
      'tenant_key = ?'
    );
    expect(repository.detectCatalogRepairFindings).toHaveBeenCalledWith(
      expect.objectContaining({ tenantKey: 'tk-a', now: NOW })
    );
  });

  it('keeps the shared table statistics away from a tenant caller', async () => {
    const status = await buildLogPlatformStatus(
      input({
        platform: false,
        loadTable: async () =>
          table([{ id: 1, at: NOW - 1000, operation: 'append', files: 603, records: 1700 }], 1),
      })
    );
    expect(status.archive.reachable).toBe(true);
    expect(status.archive.table).toBeNull();
    expect(status.archive.table_size_hint).toBeNull();
    expect(status.archive.read_probe).toEqual(okProbe);
  });

  it('keeps answering when the catalog is unreachable or belongs to another table', async () => {
    const down = await buildLogPlatformStatus(
      input({
        loadTable: async () => {
          throw new Error('iceberg_catalog_http_503');
        },
      })
    );
    expect(down.archive).toMatchObject({
      configured: true,
      reachable: false,
      reachability_error: 'iceberg_catalog_http_503',
      table: null,
    });
    // A message that is not one of our codes (an HTTP body, a driver text) never gets through.
    const noisy = await buildLogPlatformStatus(
      input({
        loadTable: async () => {
          throw new Error('503 Service Unavailable: <html>upstream connect error</html>');
        },
      })
    );
    expect(noisy.archive.reachability_error).toBe('unknown_error');
    const other = await buildLogPlatformStatus(
      input({ loadTable: async () => table([], null, 'another-table-uuid') })
    );
    expect(other.archive.reachable).toBe(false);
    expect(other.archive.reachability_error).toBe('log_iceberg_table_identity_changed');
  });

  it('reads the export batch and watermark in scheduled mode, platform-wide for a platform caller', async () => {
    const adapter = fakeAdapter({
      "last_error_code IS NOT NULL AND status <> 'done'": {
        id: 'batch-7',
        last_error_code: 'catalog_commit_conflict',
        updated_at: NOW - 900,
      },
      'SELECT MIN(created_at) AS oldest FROM log_object_catalog': { oldest: NOW - 3000 },
      'SELECT MIN(ingested_at) AS oldest FROM log_iceberg_records': {
        oldest: NOW - 7 * 86_400_000 - 7000,
      },
      "object_kind = 'iceberg_batch'": {
        state: 'verified',
        last_error_code: null,
        updated_at: NOW - 500,
      },
      "namespace = 'iceberg_watermark'": {
        correlation_id: '42',
        epoch_or_version: '17',
        updated_at: NOW - 400,
      },
    });
    const status = await buildLogPlatformStatus(
      input({
        env: scheduledEnv,
        adapter,
        tenantId: null,
        platform: true,
        tenantKey: null,
        sensitiveDetailIndexStores: [
          {
            store: 'LOGGING_INDEX_DB',
            adapter: fakeAdapter({ 'FROM log_chunk_record_index': { total: '7' } }),
          },
          {
            store: 'DB',
            adapter: {
              query: vi.fn(async () => []),
              queryOne: vi.fn(async () => {
                throw new Error('no such table: log_chunk_record_index');
              }),
            } as unknown as DatabaseAdapter,
          },
        ],
        loadTable: async () =>
          table([{ id: 42, at: NOW - 400, operation: 'replace', files: 3, records: 10 }], 42),
      })
    );
    expect(status.delivery.outbox).toBeNull();
    expect(status.chunk_catalog.sensitive_detail_index).toEqual([
      { store: 'LOGGING_INDEX_DB', indexed_objects: 7, error: null },
      { store: 'DB', indexed_objects: null, error: 'index_table_missing' },
    ]);
    expect(status.delivery.export).toEqual({
      last_state: 'verified',
      last_error_code: null,
      updated_at: NOW - 500,
      active_failure: {
        batch_id: 'batch-7',
        error_code: 'catalog_commit_conflict',
        updated_at: NOW - 900,
      },
      oldest_unfinished_at: NOW - 3000,
      oldest_eligible_since: NOW - 7000,
      watermark: { snapshot_id: '42', minimum_sequence_number: 17, updated_at: NOW - 400 },
    });
    expect(status.archive.table?.last_compaction_at).toBe(NOW - 400);
    const sql = (adapter.query as any).mock.calls.map((c: unknown[]) => c[0] as string);
    expect(
      sql.find((s: string) => s.includes("object_kind = 'iceberg_publication'"))
    ).not.toContain('tenant_id = ?');
  });
});
