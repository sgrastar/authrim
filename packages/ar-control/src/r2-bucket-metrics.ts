import {
  CONTROL_R2_BUCKET_BINDINGS,
  type ControlR2BucketBinding,
  type ControlR2BucketMetric,
  type ControlR2BucketMetricInventory,
  type ControlR2BucketMetricReportRequest,
  type ControlR2MetricOwner,
} from '@authrim/ar-lib-core/control-plane';
import type { ControlEnv } from './types';

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const COMPLETE_SCAN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_ENCRYPTION_METHODS = 16;
const SAFE_METHOD = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;

const OWNER_BY_BINDING: Record<ControlR2BucketBinding, ControlR2MetricOwner> = {
  MIGRATION_RELEASES: 'ar-control',
  PLUGIN_BUNDLES: 'ar-plugin-runner',
  PUBLIC_ASSETS: 'ar-management',
  DIAGNOSTIC_LOGS: 'ar-management',
  AUDIT_ARCHIVE: 'ar-management',
  IMPORT_ARTIFACTS: 'ar-management',
  EXPORT_ARTIFACTS: 'ar-management',
  SENSITIVE_DETAILS: 'ar-management',
};

const RETENTION_BY_BINDING: Record<ControlR2BucketBinding, string> = {
  MIGRATION_RELEASES: 'Immutable release artifacts retained for supported releases',
  PLUGIN_BUNDLES: 'Referenced signed bundles retained; superseded bundles policy managed',
  PUBLIC_ASSETS: 'Referenced objects retained; unreferenced objects removed after 24 hours',
  DIAGNOSTIC_LOGS: 'Tenant-configured; 30 days by default',
  AUDIT_ARCHIVE: 'Object-catalog and policy managed',
  IMPORT_ARTIFACTS: 'Terminal jobs: immediate; orphan uploads: 24 hours',
  EXPORT_ARTIFACTS: 'Object-catalog and policy managed',
  SENSITIVE_DETAILS: 'Object-catalog and policy managed',
};

interface StoredMetricPayload {
  ownerWorker?: string;
  objectCount: number;
  totalBytes: number;
  oldestObjectAt: number | null;
  encryptionMethods: Record<string, number>;
  retentionOverdueObjects: number | null;
  retentionPolicy: string;
  scanComplete: boolean;
  measuredAt: number;
  reportedAt: number;
}

interface StoredMetricRow {
  logical_id: string;
  latest_metrics_json: string | null;
}

const STORAGE_SCAN_NAMESPACE = 'storage_metric_scan';

function storageMetricResourceId(environmentId: string, binding: ControlR2BucketBinding): string {
  return `storage_metric:${environmentId}:${binding}`;
}

interface ScanAccumulator extends Omit<ControlR2BucketMetric, 'scanComplete' | 'measuredAt'> {
  cursor: string | null;
}

function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid_r2_bucket_metric_report');
  }
  const record = input as Record<string, unknown>;
  if (Object.keys(record).sort().join(',') !== [...keys].sort().join(',')) {
    throw new Error('invalid_r2_bucket_metric_report');
  }
  return record;
}

function safeInteger(value: unknown, nullable = false): number | null {
  if (nullable && value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error('invalid_r2_bucket_metric_report');
  }
  return value as number;
}

function parseMetric(input: unknown, owner: ControlR2MetricOwner): ControlR2BucketMetric {
  const value = exactRecord(input, [
    'binding',
    'objectCount',
    'totalBytes',
    'oldestObjectAt',
    'encryptionMethods',
    'retentionOverdueObjects',
    'retentionPolicy',
    'scanComplete',
    'measuredAt',
  ]);
  if (
    typeof value.binding !== 'string' ||
    !CONTROL_R2_BUCKET_BINDINGS.includes(value.binding as ControlR2BucketBinding) ||
    OWNER_BY_BINDING[value.binding as ControlR2BucketBinding] !== owner ||
    typeof value.retentionPolicy !== 'string' ||
    value.retentionPolicy.length < 1 ||
    value.retentionPolicy.length > 256 ||
    typeof value.scanComplete !== 'boolean' ||
    !value.encryptionMethods ||
    typeof value.encryptionMethods !== 'object' ||
    Array.isArray(value.encryptionMethods)
  ) {
    throw new Error('invalid_r2_bucket_metric_report');
  }
  const encryptionEntries = Object.entries(value.encryptionMethods as Record<string, unknown>);
  if (encryptionEntries.length > MAX_ENCRYPTION_METHODS) {
    throw new Error('invalid_r2_bucket_metric_report');
  }
  const encryptionMethods: Record<string, number> = {};
  for (const [method, count] of encryptionEntries) {
    if (!SAFE_METHOD.test(method)) throw new Error('invalid_r2_bucket_metric_report');
    encryptionMethods[method] = safeInteger(count) as number;
  }
  return {
    binding: value.binding as ControlR2BucketBinding,
    objectCount: safeInteger(value.objectCount) as number,
    totalBytes: safeInteger(value.totalBytes) as number,
    oldestObjectAt: safeInteger(value.oldestObjectAt, true),
    encryptionMethods,
    retentionOverdueObjects: safeInteger(value.retentionOverdueObjects, true),
    retentionPolicy: value.retentionPolicy,
    scanComplete: value.scanComplete,
    measuredAt: safeInteger(value.measuredAt) as number,
  };
}

function parseReport(
  input: unknown,
  owner: ControlR2MetricOwner,
  nowMs: number
): ControlR2BucketMetric[] {
  const report = exactRecord(input, ['metrics']) as unknown as ControlR2BucketMetricReportRequest;
  const maxMetrics = Object.values(OWNER_BY_BINDING).filter((value) => value === owner).length;
  if (
    !Array.isArray(report.metrics) ||
    report.metrics.length < 1 ||
    report.metrics.length > maxMetrics
  ) {
    throw new Error('invalid_r2_bucket_metric_report');
  }
  const metrics = report.metrics.map((metric) => parseMetric(metric, owner));
  if (
    metrics.some(
      (metric) =>
        metric.measuredAt > nowMs + 5 * 60 * 1000 ||
        (metric.oldestObjectAt !== null && metric.oldestObjectAt > metric.measuredAt)
    )
  ) {
    throw new Error('invalid_r2_bucket_metric_report');
  }
  if (new Set(metrics.map((metric) => metric.binding)).size !== metrics.length) {
    throw new Error('invalid_r2_bucket_metric_report');
  }
  return metrics;
}

async function storeMetrics(
  database: D1Database,
  environmentId: string,
  owner: ControlR2MetricOwner,
  metrics: ControlR2BucketMetric[],
  reportedAt: number
): Promise<void> {
  await database.batch(
    metrics.map((metric) => {
      const payload: StoredMetricPayload = {
        ownerWorker: owner,
        objectCount: metric.objectCount,
        totalBytes: metric.totalBytes,
        oldestObjectAt: metric.oldestObjectAt,
        encryptionMethods: metric.encryptionMethods,
        retentionOverdueObjects: metric.retentionOverdueObjects,
        retentionPolicy: metric.retentionPolicy,
        scanComplete: metric.scanComplete,
        measuredAt: metric.measuredAt,
        reportedAt,
      };
      return database
        .prepare(
          `INSERT INTO control_resources (
             resource_id, environment_id, resource_class, resource_kind,
             logical_id, binding_name, deterministic_name, provisioning_state,
             latest_metrics_json, created_at, updated_at
           ) VALUES (?, ?, 'platform_storage', 'object_storage', ?, ?, ?, 'active', ?, ?, ?)
           ON CONFLICT(resource_id) DO UPDATE SET
             latest_metrics_json = excluded.latest_metrics_json,
             updated_at = excluded.updated_at`
        )
        .bind(
          storageMetricResourceId(environmentId, metric.binding),
          environmentId,
          metric.binding,
          metric.binding,
          metric.binding,
          JSON.stringify(payload),
          reportedAt,
          reportedAt
        );
    })
  );
}

export async function reportR2BucketMetrics(
  database: D1Database,
  environmentId: string,
  owner: Exclude<ControlR2MetricOwner, 'ar-control'>,
  input: unknown,
  nowMs = Date.now()
): Promise<ControlR2BucketMetricInventory> {
  const metrics = parseReport(input, owner, nowMs);
  await storeMetrics(database, environmentId, owner, metrics, nowMs);
  return getR2BucketMetricInventory(database, environmentId, nowMs);
}

function decodeMethods(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(
      ([method, count]) =>
        SAFE_METHOD.test(method) &&
        typeof count === 'number' &&
        Number.isSafeInteger(count) &&
        count >= 0
    )
  ) as Record<string, number>;
}

function decodeStoredMetricPayload(raw: string | null): StoredMetricPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof parsed.objectCount !== 'number' ||
      typeof parsed.totalBytes !== 'number' ||
      typeof parsed.retentionPolicy !== 'string' ||
      typeof parsed.scanComplete !== 'boolean' ||
      typeof parsed.measuredAt !== 'number' ||
      typeof parsed.reportedAt !== 'number'
    ) {
      return null;
    }
    return {
      ownerWorker: typeof parsed.ownerWorker === 'string' ? parsed.ownerWorker : undefined,
      objectCount: parsed.objectCount,
      totalBytes: parsed.totalBytes,
      oldestObjectAt: typeof parsed.oldestObjectAt === 'number' ? parsed.oldestObjectAt : null,
      encryptionMethods: decodeMethods(parsed.encryptionMethods),
      retentionOverdueObjects:
        typeof parsed.retentionOverdueObjects === 'number' ? parsed.retentionOverdueObjects : null,
      retentionPolicy: parsed.retentionPolicy,
      scanComplete: parsed.scanComplete,
      measuredAt: parsed.measuredAt,
      reportedAt: parsed.reportedAt,
    };
  } catch {
    return null;
  }
}

export async function getR2BucketMetricInventory(
  database: D1Database,
  environmentId: string,
  nowMs = Date.now()
): Promise<ControlR2BucketMetricInventory> {
  const result = await database
    .prepare(
      `SELECT logical_id, latest_metrics_json
         FROM control_resources
        WHERE environment_id = ? AND resource_class = 'platform_storage'`
    )
    .bind(environmentId)
    .all<StoredMetricRow>();
  const byBinding = new Map<string, StoredMetricPayload>();
  for (const row of result.results) {
    const decoded = decodeStoredMetricPayload(row.latest_metrics_json);
    if (decoded) byBinding.set(row.logical_id, decoded);
  }
  return {
    metrics: CONTROL_R2_BUCKET_BINDINGS.map((binding) => {
      const row = byBinding.get(binding);
      if (!row) {
        return {
          binding,
          ownerWorker: OWNER_BY_BINDING[binding],
          availability: 'pending' as const,
          unavailableReason: 'metric_not_reported',
          reportedAt: null,
          objectCount: 0,
          totalBytes: 0,
          oldestObjectAt: null,
          encryptionMethods: {},
          retentionOverdueObjects: null,
          retentionPolicy: RETENTION_BY_BINDING[binding],
          scanComplete: false,
          measuredAt: 0,
        };
      }
      const stale = nowMs - row.reportedAt > STALE_AFTER_MS;
      return {
        binding,
        ownerWorker: OWNER_BY_BINDING[binding],
        availability: stale ? ('stale' as const) : ('current' as const),
        unavailableReason: stale ? 'metric_report_stale' : null,
        reportedAt: row.reportedAt,
        objectCount: row.objectCount,
        totalBytes: row.totalBytes,
        oldestObjectAt: row.oldestObjectAt,
        encryptionMethods: row.encryptionMethods,
        retentionOverdueObjects: row.retentionOverdueObjects,
        retentionPolicy: row.retentionPolicy,
        scanComplete: row.scanComplete,
        measuredAt: row.measuredAt,
      };
    }),
    generatedAt: nowMs,
  };
}

export async function scanControlR2BucketMetrics(
  env: ControlEnv,
  nowMs = Date.now()
): Promise<void> {
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  if (!environmentId || !env.MIGRATION_RELEASES) return;
  const state = await env.CONTROL_DB.prepare(
    `SELECT value_json FROM control_coordination_state
      WHERE scope_id = ? AND namespace = ? AND state_key = 'MIGRATION_RELEASES'`
  )
    .bind(environmentId, STORAGE_SCAN_NAMESPACE)
    .first<{ value_json: string | null }>();
  if (!state) {
    const previous = await env.CONTROL_DB.prepare(
      `SELECT latest_metrics_json FROM control_resources
        WHERE resource_id = ? AND environment_id = ? AND resource_class = 'platform_storage'`
    )
      .bind(storageMetricResourceId(environmentId, 'MIGRATION_RELEASES'), environmentId)
      .first<{ latest_metrics_json: string | null }>();
    const decodedPrevious = decodeStoredMetricPayload(previous?.latest_metrics_json ?? null);
    if (
      decodedPrevious?.scanComplete === true &&
      nowMs - decodedPrevious.reportedAt < COMPLETE_SCAN_INTERVAL_MS
    ) {
      return;
    }
  }
  let accumulator: ScanAccumulator = {
    binding: 'MIGRATION_RELEASES',
    objectCount: 0,
    totalBytes: 0,
    oldestObjectAt: null,
    encryptionMethods: {},
    retentionOverdueObjects: null,
    retentionPolicy: RETENTION_BY_BINDING.MIGRATION_RELEASES,
    cursor: null,
  };
  if (state?.value_json) {
    try {
      accumulator = JSON.parse(state.value_json) as ScanAccumulator;
    } catch {
      // Restart a corrupt, internal-only accumulator without exposing its contents.
    }
  }
  const listed = await env.MIGRATION_RELEASES.list({
    limit: 1000,
    cursor: accumulator.cursor ?? undefined,
  });
  for (const object of listed.objects) {
    const uploadedAt = object.uploaded instanceof Date ? object.uploaded.getTime() : nowMs;
    accumulator.objectCount += 1;
    accumulator.totalBytes += object.size;
    accumulator.oldestObjectAt =
      accumulator.oldestObjectAt === null
        ? uploadedAt
        : Math.min(accumulator.oldestObjectAt, uploadedAt);
    const method = 'release-artifact';
    accumulator.encryptionMethods[method] = (accumulator.encryptionMethods[method] ?? 0) + 1;
  }
  accumulator.cursor = listed.truncated ? (listed.cursor ?? null) : null;
  const metric: ControlR2BucketMetric = {
    binding: 'MIGRATION_RELEASES',
    objectCount: accumulator.objectCount,
    totalBytes: accumulator.totalBytes,
    oldestObjectAt: accumulator.oldestObjectAt,
    encryptionMethods: accumulator.encryptionMethods,
    retentionOverdueObjects: accumulator.retentionOverdueObjects,
    retentionPolicy: accumulator.retentionPolicy,
    scanComplete: !listed.truncated,
    measuredAt: nowMs,
  };
  await storeMetrics(env.CONTROL_DB, environmentId, 'ar-control', [metric], nowMs);
  if (listed.truncated) {
    await env.CONTROL_DB.prepare(
      `INSERT INTO control_coordination_state (
         scope_id, namespace, state_key, value_json, updated_at
       ) VALUES (?, ?, 'MIGRATION_RELEASES', ?, ?)
       ON CONFLICT(scope_id, namespace, state_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`
    )
      .bind(environmentId, STORAGE_SCAN_NAMESPACE, JSON.stringify(accumulator), nowMs)
      .run();
  } else {
    await env.CONTROL_DB.prepare(
      `DELETE FROM control_coordination_state
        WHERE scope_id = ? AND namespace = ? AND state_key = 'MIGRATION_RELEASES'`
    )
      .bind(environmentId, STORAGE_SCAN_NAMESPACE)
      .run();
  }
}
