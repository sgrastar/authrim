import { readRenderedMigrationSql } from '../../../../test/helpers/migration-source.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from './test-sqlite';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  defaultColdSweepCursorJson,
  encodeColdSweepScopeKey,
  parseColdSweepJobResult,
  type ColdSweepJobConfig,
  type ColdSweepJobResult,
} from '@authrim/ar-lib-core/services/log-archive-cold-sweeps';
import type { ColdReclaimResult, IcebergCatalogPort } from '@authrim/ar-lib-logging/iceberg';
import {
  COLD_REAPER_GRACE_MS,
  coldBucketPort,
  coldReaperSkipReason,
  reapColdArchive,
  resolveColdSnapshotRetentionHours,
} from '../log-archive-cold-reaper';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const COLD = 'cc2d8f7a-861e-4b6e-9df1-48faea8ae806';
const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function extractSection(sql: string, startMarker: string, endMarker: string): string {
  const start = sql.indexOf(startMarker);
  const end = sql.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`Missing DDL section: ${startMarker}`);
  return sql.slice(start, end);
}

function openAdmin() {
  const db = new DatabaseSync(':memory:');
  const ddl = readRenderedMigrationSql(
    resolve(REPO_ROOT, 'migrations/admin/d1'),
    '008_consolidate_admin_schema.sql'
  );
  db.exec(extractSection(ddl, '-- 4.32 Admin jobs', '-- 4.34 Log chunk record index'));
  const run = (sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[]));
  const admin = {
    query: async (sql: string, params?: unknown[]) => run(sql, params),
    queryOne: async (sql: string, params?: unknown[]) => run(sql, params)[0] ?? null,
    execute: async (sql: string, params?: unknown[]) => {
      const result = db.prepare(sql).run(...((params ?? []) as never[]));
      return { rowsAffected: Number(result.changes), success: true };
    },
  } as unknown as DatabaseAdapter;
  return { db, admin };
}

function addSweep(
  db: ReturnType<typeof openAdmin>['db'],
  id: string,
  snapshot: string | null,
  state = 'completed'
) {
  const config: ColdSweepJobConfig = {
    cold_table_uuid: COLD,
    kind: 'erasure',
    erasure_id: `er-${id}`,
    source_dataset: 'pii.pii_log',
    subject_id: 's',
    denied_at: 1,
  };
  const result: ColdSweepJobResult = {
    completed_snapshot_id: snapshot,
    reclaimed_snapshot_id: null,
    reclaimed_sequence: null,
    removed_rows: 0,
  };
  db.prepare(
    `INSERT INTO admin_jobs (id,tenant_id,tenant_key,job_type,status,scope_key,started_at,config,cursor_json,result,created_at,updated_at)
     VALUES (?,'tenant-a','t_a','log_archive_cold_sweep',?,?,2,?,?,?,1,1)`
  ).run(
    id,
    state,
    encodeColdSweepScopeKey(COLD, 'erasure', id),
    JSON.stringify(config),
    defaultColdSweepCursorJson(),
    JSON.stringify(result)
  );
}

function setReclaimed(
  db: ReturnType<typeof openAdmin>['db'],
  id: string,
  reclaimedSnapshotId: string,
  reclaimedSequence: number
) {
  const row = db
    .prepare("SELECT result FROM admin_jobs WHERE id=? AND job_type='log_archive_cold_sweep'")
    .get(id) as { result?: string } | undefined;
  const current = parseColdSweepJobResult(row?.result);
  db.prepare("UPDATE admin_jobs SET result=? WHERE id=? AND job_type='log_archive_cold_sweep'").run(
    JSON.stringify({
      ...current,
      reclaimed_snapshot_id: reclaimedSnapshotId,
      reclaimed_sequence: reclaimedSequence,
    }),
    id
  );
}

const snap = (id: number, parent?: number) => ({
  'snapshot-id': id,
  ...(parent === undefined ? {} : { 'parent-snapshot-id': parent }),
});

function fixture(snapshots: ReturnType<typeof snap>[], reclaim?: Partial<ColdReclaimResult>) {
  const calls: { expire: unknown[]; reclaim: unknown[] } = { expire: [], reclaim: [] };
  const catalog = {
    loadTable: async () => ({
      metadata: {
        'last-sequence-number': 9,
        'current-snapshot-id': snapshots[snapshots.length - 1]['snapshot-id'],
        snapshots,
      },
    }),
  } as unknown as IcebergCatalogPort;
  const reaper = {
    expire: async (input: unknown) => {
      calls.expire.push(input);
      return 2;
    },
    reclaim: async (input: unknown): Promise<ColdReclaimResult> => {
      calls.reclaim.push(input);
      return {
        status: 'clean',
        snapshotId: '4',
        deleted: 3,
        tooYoung: 0,
        notAbsent: 0,
        ...reclaim,
      };
    },
  };
  return { calls, catalog, reaper };
}

const reap = (
  s: ReturnType<typeof openAdmin>,
  f: ReturnType<typeof fixture>,
  retentionHours = 24
) =>
  reapColdArchive({
    admin: s.admin,
    reaper: f.reaper,
    catalog: f.catalog,
    coldTableUuid: COLD,
    assertLease: async () => {},
    now: () => NOW,
    retentionHours,
  });

const reclaimedOf = (db: ReturnType<typeof openAdmin>['db'], id: string) => {
  const row = db
    .prepare("SELECT result FROM admin_jobs WHERE id=? AND job_type='log_archive_cold_sweep'")
    .get(id) as { result?: string } | undefined;
  const parsed = parseColdSweepJobResult(row?.result);
  return {
    s: parsed.reclaimed_snapshot_id,
    q: parsed.reclaimed_sequence,
  };
};

describe('resolveColdSnapshotRetentionHours', () => {
  const env = (over: Record<string, unknown>) => over as unknown as Env;
  it('defaults to 24 hours', async () => {
    expect(await resolveColdSnapshotRetentionHours(env({}))).toBe(24);
  });
  it('prefers the KV setting over the environment variable', async () => {
    const SETTINGS = { get: async () => '48' };
    expect(
      await resolveColdSnapshotRetentionHours(
        env({ SETTINGS, AUTHRIM_LOG_ARCHIVE_COLD_SNAPSHOT_RETENTION_HOURS: '12' })
      )
    ).toBe(48);
    expect(
      await resolveColdSnapshotRetentionHours(
        env({ AUTHRIM_LOG_ARCHIVE_COLD_SNAPSHOT_RETENTION_HOURS: '12' })
      )
    ).toBe(12);
  });
  it('clamps to 1 hour..90 days and ignores what is not a number', async () => {
    const hours = (value: string) =>
      resolveColdSnapshotRetentionHours(
        env({ AUTHRIM_LOG_ARCHIVE_COLD_SNAPSHOT_RETENTION_HOURS: value })
      );
    expect(await hours('0')).toBe(1);
    expect(await hours('-5')).toBe(1);
    expect(await hours('100000')).toBe(24 * 90);
    expect(await hours('soon')).toBe(24);
  });
  it('falls back when the KV read fails', async () => {
    const SETTINGS = {
      get: async () => {
        throw new Error('kv down');
      },
    };
    expect(await resolveColdSnapshotRetentionHours(env({ SETTINGS }))).toBe(24);
  });
});

describe('coldReaperSkipReason', () => {
  it('applies only with a cold archive, its bucket and its credentials', async () => {
    const base = {
      AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID: 'a',
      AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: 'b',
      AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI: 'u',
      AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE: 'a_b',
      AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE: 'n',
      AUTHRIM_LOG_ARCHIVE_COLD_TABLE: 't',
      AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID: COLD,
      AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT: 'f',
      AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'on',
      DB_ADMIN: {},
      LOG_ARCHIVE_COLD: {},
      LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: 'x',
    };
    const check = async (over: Record<string, unknown>) =>
      coldReaperSkipReason({ ...base, ...over } as unknown as Env);
    expect(await check({})).toBeNull();
    const none = Object.fromEntries(
      Object.keys(base)
        .filter(
          (key) =>
            key.startsWith('AUTHRIM_LOG_ARCHIVE_COLD_') ||
            key === 'LOG_ARCHIVE_COLD' ||
            key === 'LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN'
        )
        .map((key) => [key, undefined])
    );
    expect(await check(none)).toBe('cold_not_configured');
    expect(await check({ AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: undefined })).toBe(
      'cold_transfer_disabled'
    );
    expect(await check({ AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'off' })).toBe(
      'cold_transfer_disabled'
    );
    expect(await check({ DB_ADMIN: undefined })).toBe('admin_database_missing');
    expect(await check({ LOG_ARCHIVE_COLD: undefined })).toBe('cold_bucket_binding_missing');
    expect(await check({ LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: undefined })).toBe(
      'cold_catalog_credentials_missing'
    );
  });
});

describe('reapColdArchive', () => {
  it('expires by the retention and reclaims with the grace period and the caps', async () => {
    const s = openAdmin();
    const f = fixture([snap(1), snap(2, 1)]);
    const summary = await reap(s, f, 6);
    expect(f.calls.expire[0]).toMatchObject({
      olderThanMs: NOW - 6 * HOUR,
      protectedSnapshotIds: [],
    });
    expect(f.calls.reclaim[0]).toMatchObject({ graceMs: COLD_REAPER_GRACE_MS });
    expect(summary).toMatchObject({
      retention_hours: 6,
      snapshots_expired: 2,
      reclaim_status: 'clean',
      objects_deleted: 3,
    });
  });

  it('protects the snapshot of a finished sweep that is not reclaimed yet', async () => {
    const s = openAdmin();
    addSweep(s.db, 'a', '2');
    addSweep(s.db, 'b', '77'); // gone already: nothing to protect
    const f = fixture([snap(1), snap(2, 1), snap(3, 2)]);
    await reap(s, f);
    expect(f.calls.expire[0]).toMatchObject({ protectedSnapshotIds: [], pathAnchorIds: ['2'] });
  });

  it('records the sweep as reclaimed once its snapshot is the oldest and nothing is left to delete', async () => {
    const s = openAdmin();
    addSweep(s.db, 'a', '2');
    const f = fixture([snap(2), snap(3, 2), snap(4, 3)]);
    expect(await reap(s, f)).toMatchObject({ erasure_sweeps_reclaimed: 1 });
    // The watermark recorded is the snapshot current now, not the sweep's own.
    expect(reclaimedOf(s.db, 'a')).toEqual({ s: '4', q: 9 });
  });

  it('waits while an older snapshot (a pin) remains', async () => {
    const s = openAdmin();
    addSweep(s.db, 'a', '2');
    const f = fixture([snap(1), snap(2, 1), snap(3, 2)]);
    expect(await reap(s, f)).toMatchObject({ erasure_sweeps_reclaimed: 0 });
    expect(reclaimedOf(s.db, 'a').s).toBeNull();
  });

  it('waits while objects are still being deleted or too young', async () => {
    for (const reclaim of [
      { status: 'partial' as const },
      { status: 'table-changed' as const },
      { status: 'partial' as const, tooYoung: 2 },
    ]) {
      const s = openAdmin();
      addSweep(s.db, 'a', '2');
      const f = fixture([snap(2), snap(3, 2)], reclaim);
      const summary = await reap(s, f);
      expect(summary.erasure_sweeps_reclaimed).toBeUndefined();
      expect(reclaimedOf(s.db, 'a').s).toBeNull();
    }
  });

  it('leaves open sweeps and sweeps already reclaimed alone', async () => {
    const s = openAdmin();
    addSweep(s.db, 'open', null, 'sweeping');
    addSweep(s.db, 'done', '2');
    setReclaimed(s.db, 'done', '2', 5);
    const f = fixture([snap(2), snap(3, 2)]);
    await reap(s, f);
    expect(reclaimedOf(s.db, 'open').s).toBeNull();
    expect(reclaimedOf(s.db, 'done')).toEqual({ s: '2', q: 5 });
  });
});

describe('reapColdArchive: more cases', () => {
  it('reclaims a sweep that finished on an empty table only while the table is still empty', async () => {
    const s = openAdmin();
    addSweep(s.db, 'a', 'none');
    const empty = fixture([]);
    (empty.catalog as unknown as { loadTable: () => unknown }).loadTable = async () => ({
      metadata: { 'last-sequence-number': 0, snapshots: [] },
    });
    expect(await reap(s, empty)).toMatchObject({ erasure_sweeps_reclaimed: 1 });
    expect(reclaimedOf(s.db, 'a')).toEqual({ s: 'none', q: 0 });
    const t = openAdmin();
    addSweep(t.db, 'a', 'none');
    expect(await reap(t, fixture([snap(1)]))).toMatchObject({ erasure_sweeps_reclaimed: 0 });
  });

  it('keeps the newest reclaim watermark from being expired', async () => {
    const s = openAdmin();
    addSweep(s.db, 'old', '2');
    setReclaimed(s.db, 'old', '3', 4);
    addSweep(s.db, 'new', '5');
    setReclaimed(s.db, 'new', '6', 8);
    const f = fixture([snap(1), snap(3, 1), snap(6, 3), snap(7, 6)]);
    await reap(s, f);
    expect(f.calls.expire[0]).toMatchObject({ protectedSnapshotIds: ['6'], pathAnchorIds: [] });
  });

  it('deletes nothing while a transfer batch is still planned', async () => {
    const s = openAdmin();
    s.db
      .prepare(
        "INSERT INTO log_object_catalog (id,object_kind,tenant_key,cold_table_uuid,bucket_start_at,bucket_end_at,bucket,record_count,status,metadata_json,created_at,updated_at) VALUES (?,'cold_batch','bucket-0',?,0,86400000,0,1,'planned','{}',?,?)"
      )
      .run('b1', COLD, NOW - 1000, NOW - 1000);
    const f = fixture([snap(1)]);
    expect(await reap(s, f)).toMatchObject({ reclaim_status: 'deferred_transfer_batch_planned' });
    expect(f.calls.reclaim).toHaveLength(0);
  });
});

describe('coldBucketPort', () => {
  const LOCATION = 's3://bucket/ns/table';
  const bucket = (keys: string[]) => {
    const deleted: string[] = [];
    return {
      deleted,
      port: coldBucketPort(
        {
          list: async () => ({
            objects: keys.map((key) => ({ key, uploaded: new Date(5) })),
            truncated: false,
          }),
          head: async () => null,
          delete: async (key: string) => void deleted.push(key),
        } as never,
        LOCATION
      ),
    };
  };

  it('lists the table root and names each object by its exact key', async () => {
    const { port } = bucket(['ns/table/data/a.parquet', 'ns/table/metadata/m.avro']);
    const page = await port.list(`${LOCATION}/`);
    expect(page.objects.map((o) => o.path)).toEqual(
      ['ns/table/data/a.parquet', 'ns/table/metadata/m.avro'].map((key) => `s3://bucket/${key}`)
    );
    expect(page.objects[0].uploadedMs).toBe(5);
  });

  it('leaves out keys that are not plain paths under the table', async () => {
    const { port } = bucket([
      'ns/table/metadata/live.json?orphan',
      'ns/table/data/../../protected.bin',
      'ns/table/data//x',
      'ns/table/data/ok.parquet',
      'ns/other/data/x.parquet',
    ]);
    const page = await port.list(`${LOCATION}/`);
    expect(page.objects.map((o) => o.path)).toEqual(['s3://bucket/ns/table/data/ok.parquet']);
  });

  it('refuses to delete outside the table or through a rewritten path', async () => {
    const { port, deleted } = bucket([]);
    await expect(port.delete('s3://bucket/ns/other/data/x')).rejects.toThrow();
    await expect(port.delete('s3://bucket/ns/table/data/../../x')).rejects.toThrow();
    await expect(port.delete('s3://bucket/ns/table/metadata/a?b')).rejects.toThrow();
    await port.delete('s3://bucket/ns/table/data/ok.parquet');
    expect(deleted).toEqual(['ns/table/data/ok.parquet']);
  });
});

describe('reapColdArchive: watermark and empty tables', () => {
  it('lets an older watermark go while a later sweep waits, and reclaims that sweep', async () => {
    const s = openAdmin();
    addSweep(s.db, 'first', '2');
    setReclaimed(s.db, 'first', '3', 4);
    addSweep(s.db, 'second', '5');
    // The watermark 3 still names what sweep 5 erased: it is not kept while 5 waits.
    // (The fake expire does not drop snapshots, so the table is shown as it is after the expiry.)
    const f = fixture([snap(5), snap(6, 5)]);
    expect(await reap(s, f)).toMatchObject({ erasure_sweeps_reclaimed: 1 });
    expect(f.calls.expire[0]).toMatchObject({ protectedSnapshotIds: [], pathAnchorIds: ['5'] });
    expect(reclaimedOf(s.db, 'second').s).toBe('6');
  });

  it('treats a negative current snapshot id as no snapshot', async () => {
    const s = openAdmin();
    addSweep(s.db, 'a', 'none');
    const f = fixture([]);
    (f.catalog as unknown as { loadTable: () => unknown }).loadTable = async () => ({
      metadata: { 'last-sequence-number': 0, 'current-snapshot-id': -1, snapshots: [] },
    });
    expect(await reap(s, f)).toMatchObject({ erasure_sweeps_reclaimed: 1 });
  });
});
