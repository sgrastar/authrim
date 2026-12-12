import { describe, expect, it, vi } from 'vitest';
import { scanControlR2BucketMetrics } from '../r2-bucket-metrics';
import type { ControlEnv } from '../types';
import { controlDatabase, d1Over } from './support/sqlite-d1';

interface StoredReport {
  objectCount: number;
  totalBytes: number;
  oldestObjectAt: number | null;
  methods: Record<string, number>;
  scanComplete: boolean;
  measuredAt: number;
  reportedAt: number;
}

function scanFixture(initial?: { state?: string | null; report?: StoredReport | null }) {
  const db = controlDatabase({ foreignKeys: true });
  const d1 = d1Over(db);
  db.exec(`
    INSERT INTO control_environments (
      environment_id, environment_name, issuer, created_at, updated_at
    ) VALUES ('test', 'test', 'urn:authrim:control:test', 1, 1);
  `);
  if (initial?.state !== undefined && initial.state !== null) {
    // Allow corrupt JSON test case via mock override if non-JSON, else insert directly
  }
  let corruptStateOverride: string | null = null;
  if (initial?.state !== undefined && initial.state !== null) {
    try {
      JSON.parse(initial.state);
      db.prepare(
        `INSERT INTO control_coordination_state (
           scope_id, namespace, state_key, value_json, updated_at
         ) VALUES ('test', 'storage_metric_scan', 'MIGRATION_RELEASES', ?, 1)`
      ).run(initial.state);
    } catch {
      corruptStateOverride = initial.state;
    }
  }
  if (initial?.report) {
    const payload = JSON.stringify({
      ownerWorker: 'ar-control',
      objectCount: initial.report.objectCount,
      totalBytes: initial.report.totalBytes,
      oldestObjectAt: initial.report.oldestObjectAt,
      encryptionMethods: initial.report.methods,
      retentionOverdueObjects: null,
      retentionPolicy: 'Immutable release artifacts retained for supported releases',
      scanComplete: initial.report.scanComplete,
      measuredAt: initial.report.measuredAt,
      reportedAt: initial.report.reportedAt,
    });
    db.prepare(
      `INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind,
         logical_id, binding_name, deterministic_name, provisioning_state,
         latest_metrics_json, created_at, updated_at
       ) VALUES (
         'storage_metric:test:MIGRATION_RELEASES', 'test', 'platform_storage', 'object_storage',
         'MIGRATION_RELEASES', 'MIGRATION_RELEASES', 'MIGRATION_RELEASES', 'active', ?, 1, 1
       )`
    ).run(payload);
  }
  const statements: string[] = [];
  const database = {
    prepare(sql: string) {
      statements.push(sql);
      const inner = d1.prepare(sql);
      if (corruptStateOverride !== null && sql.includes('FROM control_coordination_state')) {
        return {
          bind() {
            return {
              async first<T>() {
                const value = corruptStateOverride;
                corruptStateOverride = null;
                return { value_json: value } as T;
              },
            };
          },
        };
      }
      return inner;
    },
    batch(bound: D1PreparedStatement[]) {
      return d1.batch(bound);
    },
  } as unknown as D1Database;
  const list = vi.fn();
  const env = {
    AUTHRIM_ENVIRONMENT_NAME: 'test',
    CONTROL_DB: database,
    MIGRATION_RELEASES: { list },
  } as unknown as ControlEnv;
  return {
    env,
    list,
    statements,
    get state() {
      const row = db
        .prepare(
          `SELECT value_json FROM control_coordination_state
            WHERE scope_id = 'test' AND namespace = 'storage_metric_scan'
              AND state_key = 'MIGRATION_RELEASES'`
        )
        .get() as { value_json: string | null } | undefined;
      return row?.value_json ?? null;
    },
    get report(): StoredReport | null {
      const row = db
        .prepare(
          `SELECT latest_metrics_json FROM control_resources
            WHERE resource_id = 'storage_metric:test:MIGRATION_RELEASES'`
        )
        .get() as { latest_metrics_json: string | null } | undefined;
      if (!row?.latest_metrics_json) return null;
      const parsed = JSON.parse(row.latest_metrics_json) as {
        objectCount: number;
        totalBytes: number;
        oldestObjectAt: number | null;
        encryptionMethods: Record<string, number>;
        scanComplete: boolean;
        measuredAt: number;
        reportedAt: number;
      };
      return {
        objectCount: parsed.objectCount,
        totalBytes: parsed.totalBytes,
        oldestObjectAt: parsed.oldestObjectAt,
        methods: parsed.encryptionMethods,
        scanComplete: parsed.scanComplete,
        measuredAt: parsed.measuredAt,
        reportedAt: parsed.reportedAt,
      };
    },
  };
}

describe('Control release artifact R2 metric scan', () => {
  it('persists a partial accumulator and resumes the next page without double counting', async () => {
    const fixture = scanFixture();
    fixture.list
      .mockResolvedValueOnce({
        objects: [
          { size: 10, uploaded: new Date(800) },
          { size: 20, uploaded: new Date(600) },
        ],
        truncated: true,
        cursor: 'next-page',
      })
      .mockResolvedValueOnce({
        objects: [{ size: 5, uploaded: new Date(700) }],
        truncated: false,
        cursor: undefined,
      });

    await scanControlR2BucketMetrics(fixture.env, 1_000);
    expect(fixture.list).toHaveBeenCalledWith({ limit: 1000, cursor: undefined });
    expect(fixture.report).toMatchObject({
      objectCount: 2,
      totalBytes: 30,
      oldestObjectAt: 600,
      methods: { 'release-artifact': 2 },
      scanComplete: false,
      reportedAt: 1_000,
    });
    expect(JSON.parse(fixture.state ?? '{}')).toMatchObject({ cursor: 'next-page' });

    await scanControlR2BucketMetrics(fixture.env, 2_000);
    expect(fixture.list).toHaveBeenLastCalledWith({ limit: 1000, cursor: 'next-page' });
    expect(fixture.report).toMatchObject({
      objectCount: 3,
      totalBytes: 35,
      oldestObjectAt: 600,
      methods: { 'release-artifact': 3 },
      scanComplete: true,
      measuredAt: 2_000,
    });
    expect(fixture.state).toBeNull();
  });

  it('does not rescan a recently completed inventory', async () => {
    const fixture = scanFixture({
      report: {
        objectCount: 1,
        totalBytes: 10,
        oldestObjectAt: 500,
        methods: { 'release-artifact': 1 },
        scanComplete: true,
        measuredAt: 1_000,
        reportedAt: 1_000,
      },
    });

    await scanControlR2BucketMetrics(fixture.env, 1_000 + 6 * 60 * 60 * 1000 - 1);
    expect(fixture.list).not.toHaveBeenCalled();
    expect(fixture.report?.reportedAt).toBe(1_000);
  });

  it('restarts a corrupt accumulator without passing its contents to R2', async () => {
    const fixture = scanFixture({ state: '{invalid-json' });
    fixture.list.mockResolvedValue({
      objects: [{ size: 8, uploaded: null }],
      truncated: false,
      cursor: undefined,
    });

    await scanControlR2BucketMetrics(fixture.env, 5_000);
    expect(fixture.list).toHaveBeenCalledWith({ limit: 1000, cursor: undefined });
    expect(fixture.report).toMatchObject({
      objectCount: 1,
      totalBytes: 8,
      oldestObjectAt: 5_000,
      scanComplete: true,
    });
    expect(fixture.state).toBeNull();
  });

  it('does not touch storage when the environment or release bucket is unavailable', async () => {
    const fixture = scanFixture();
    await scanControlR2BucketMetrics({ ...fixture.env, AUTHRIM_ENVIRONMENT_NAME: '' });
    await scanControlR2BucketMetrics({
      ...fixture.env,
      MIGRATION_RELEASES: undefined,
    } as unknown as ControlEnv);
    expect(fixture.statements).toEqual([]);
    expect(fixture.list).not.toHaveBeenCalled();
  });
});
