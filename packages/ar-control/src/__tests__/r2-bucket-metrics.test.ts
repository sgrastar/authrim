import { describe, expect, it } from 'vitest';
import { getR2BucketMetricInventory, reportR2BucketMetrics } from '../r2-bucket-metrics';
import { controlDatabase, d1Over } from './support/sqlite-d1';

function database(): D1Database {
  const db = controlDatabase({ foreignKeys: true });
  db.exec(`
    INSERT INTO control_environments (
      environment_id, environment_name, issuer, created_at, updated_at
    ) VALUES ('test', 'test', 'urn:authrim:control:test', 1, 1);
  `);
  return d1Over(db);
}

const pluginMetric = {
  binding: 'PLUGIN_BUNDLES' as const,
  objectCount: 3,
  totalBytes: 512,
  oldestObjectAt: 1_000,
  encryptionMethods: { 'plugin-bundle': 3 },
  retentionOverdueObjects: null,
  retentionPolicy: 'Referenced signed bundles retained',
  scanComplete: true,
  measuredAt: 2_000,
};

describe('Control R2 bucket metric aggregation', () => {
  it('persists owner-scoped reports and returns explicit pending entries for missing buckets', async () => {
    const db = database();
    const inventory = await reportR2BucketMetrics(
      db,
      'test',
      'ar-plugin-runner',
      { metrics: [pluginMetric] },
      3_000
    );

    expect(inventory.metrics).toHaveLength(8);
    expect(inventory.metrics.find((metric) => metric.binding === 'PLUGIN_BUNDLES')).toMatchObject({
      ownerWorker: 'ar-plugin-runner',
      availability: 'current',
      objectCount: 3,
      reportedAt: 3_000,
    });
    expect(
      inventory.metrics.find((metric) => metric.binding === 'MIGRATION_RELEASES')
    ).toMatchObject({
      ownerWorker: 'ar-control',
      availability: 'pending',
      unavailableReason: 'metric_not_reported',
    });
  });

  it('rejects a reporter that attempts to claim another Worker owner bucket', async () => {
    await expect(
      reportR2BucketMetrics(database(), 'test', 'ar-plugin-runner', {
        metrics: [{ ...pluginMetric, binding: 'PUBLIC_ASSETS' }],
      })
    ).rejects.toThrow('invalid_r2_bucket_metric_report');
  });

  it('marks reports stale after the bounded freshness window', async () => {
    const db = database();
    await reportR2BucketMetrics(db, 'test', 'ar-plugin-runner', { metrics: [pluginMetric] }, 1_000);
    const inventory = await getR2BucketMetricInventory(db, 'test', 1_000 + 24 * 60 * 60 * 1000 + 1);
    expect(inventory.metrics.find((metric) => metric.binding === 'PLUGIN_BUNDLES')).toMatchObject({
      availability: 'stale',
      unavailableReason: 'metric_report_stale',
    });
  });

  it('keeps a report current through the exact freshness deadline', async () => {
    const db = database();
    await reportR2BucketMetrics(db, 'test', 'ar-plugin-runner', { metrics: [pluginMetric] }, 1_000);
    const inventory = await getR2BucketMetricInventory(db, 'test', 1_000 + 24 * 60 * 60 * 1000);
    expect(inventory.metrics.find((metric) => metric.binding === 'PLUGIN_BUNDLES')).toMatchObject({
      availability: 'current',
      unavailableReason: null,
    });
  });

  it.each([
    ['negative object count', { objectCount: -1 }],
    ['fractional byte count', { totalBytes: 1.5 }],
    ['future oldest object', { oldestObjectAt: 2_001 }],
    ['future measurement', { measuredAt: 303_001 }],
    ['malformed encryption method', { encryptionMethods: { 'secret/key': 1 } }],
    ['negative encryption count', { encryptionMethods: { aes: -1 } }],
    ['non-boolean scan flag', { scanComplete: 1 }],
    ['unbounded retention policy', { retentionPolicy: 'x'.repeat(257) }],
  ])('rejects %s without persisting a partial report', async (_reason, override) => {
    const db = database();
    await expect(
      reportR2BucketMetrics(
        db,
        'test',
        'ar-plugin-runner',
        { metrics: [{ ...pluginMetric, ...override }] },
        3_000
      )
    ).rejects.toThrow('invalid_r2_bucket_metric_report');
    const inventory = await getR2BucketMetricInventory(db, 'test', 3_000);
    expect(inventory.metrics.find((metric) => metric.binding === 'PLUGIN_BUNDLES')).toMatchObject({
      availability: 'pending',
      reportedAt: null,
    });
  });

  it('rejects a duplicate binding before persisting either metric', async () => {
    const db = database();
    const metric = { ...pluginMetric, binding: 'PUBLIC_ASSETS' as const };
    await expect(
      reportR2BucketMetrics(db, 'test', 'ar-management', { metrics: [metric, metric] }, 3_000)
    ).rejects.toThrow('invalid_r2_bucket_metric_report');
    const inventory = await getR2BucketMetricInventory(db, 'test', 3_000);
    expect(inventory.metrics.find((item) => item.binding === 'PUBLIC_ASSETS')?.availability).toBe(
      'pending'
    );
  });
});
