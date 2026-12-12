import { readRenderedMigrationSql } from '../../../../test/helpers/migration-source.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from './test-sqlite';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  encodeColdSweepScopeKey,
  ensureColdErasureSweep,
  ensureColdTenantPurge,
  parseColdSweepJobConfig,
  parseColdSweepJobCursor,
  parseColdSweepJobResult,
  type ColdSweepJobConfig,
  type ColdSweepJobCursor,
  type ColdSweepJobResult,
} from '@authrim/ar-lib-core/services/log-archive-cold-sweeps';
import {
  logArchiveTenantBucket,
  type ColdDataFile,
  type ColdDropRule,
  type ColdRewriteResult,
  type ColdRowRewriter,
} from '@authrim/ar-lib-logging/iceberg';
import { coldSweepSkipReason, sweepColdArchive } from '../log-archive-cold-sweep';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const COLD = 'cc2d8f7a-861e-4b6e-9df1-48faea8ae806';
const DAY = 1_792_972_800_000;
const SUBJECT = '11111111-2222-4333-8444-555555555555';
const TENANT_KEY = 't_tenant_a';
const ERASURE_ID = 'erasure-1';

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
  db.exec(
    [
      extractSection(ddl, '-- 4.32 Admin jobs', '-- 4.34 Log chunk record index'),
      extractSection(ddl, '-- 4.37 Log Iceberg governance', '-- 4.38 Logging delivery events'),
    ].join('\n')
  );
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

interface FakeFile extends ColdDataFile {
  /** What the rule would drop, by rule kind. */
  drops: { expired: number; subject: number };
  reads: number;
}

/** A rewriter whose files only remember how many rows each rule would remove. */
function fakeRewriter(files: FakeFile[]) {
  const ruleKinds: string[] = [];
  const rewrites: { day: number; bucket: number; paths: string[]; dropped: number }[] = [];
  /** Snapshots other writers (a compaction) committed meanwhile. */
  const external = { count: 0 };
  const current = () => 1 + rewrites.length + external.count;
  const stub = {
    async list() {
      return { files: files.map((f) => ({ ...f })), snapshotId: String(current()) };
    },
    async lineage() {
      return {
        current: String(current()),
        ancestors: new Set(Array.from({ length: current() }, (_, i) => String(i + 1))),
        snapshotIds: new Set(Array.from({ length: current() }, (_, i) => String(i + 1))),
      };
    },
    async count(file: ColdDataFile, rule: ColdDropRule) {
      const f = files.find((candidate) => candidate.path === file.path)!;
      f.reads++;
      return rule.kind === 'expired' ? f.drops.expired : f.drops.subject;
    },
    async rewrite(input: {
      rule: ColdDropRule;
      bucket: number;
      dayStartMs: number;
      files: readonly ColdDataFile[];
      expectedDropped: number;
    }): Promise<ColdRewriteResult> {
      ruleKinds.push(input.rule.kind);
      rewrites.push({
        day: input.dayStartMs,
        bucket: input.bucket,
        paths: input.files.map((f) => f.path),
        dropped: input.expectedDropped,
      });
      for (const file of input.files) {
        const f = files.find((candidate) => candidate.path === file.path)!;
        if (input.rule.kind === 'expired') f.drops.expired = 0;
        else f.drops.subject = 0;
      }
      return {
        status: 'committed',
        snapshotId: String(current()),
        inputFiles: input.files.length,
        outputFiles: 1,
        droppedRows: input.expectedDropped,
        keptRows: 1,
      };
    },
  };
  return { rewriter: stub as unknown as ColdRowRewriter, rewrites, external, ruleKinds };
}

function file(
  path: string,
  bucket: number,
  dayIndex: number,
  over: Partial<FakeFile> = {}
): FakeFile {
  return {
    path,
    bucket,
    dayStartMs: DAY + dayIndex * 86_400_000,
    sizeBytes: 1000,
    recordCount: 10,
    drops: { expired: 0, subject: 0 },
    reads: 0,
    ...over,
  };
}

/** What the reaper records once nothing older than the sweep's snapshot is left. */
function markReclaimed(db: ReturnType<typeof openAdmin>['db']) {
  for (const row of db
    .prepare(
      "SELECT id,result FROM admin_jobs WHERE job_type='log_archive_cold_sweep' AND status='completed'"
    )
    .all() as Array<{ id: string; result: string | null }>) {
    const parsed = parseColdSweepJobResult(row.result);
    const next: ColdSweepJobResult = {
      ...parsed,
      reclaimed_snapshot_id: parsed.completed_snapshot_id ?? '1',
      reclaimed_sequence: 1,
    };
    db.prepare(
      "UPDATE admin_jobs SET result=? WHERE id=? AND job_type='log_archive_cold_sweep'"
    ).run(JSON.stringify(next), row.id);
  }
}

async function setup() {
  const { db, admin } = openAdmin();
  const bucket = await logArchiveTenantBucket(TENANT_KEY);
  db.prepare(
    `INSERT INTO log_iceberg_governance(id,governance_kind,tenant_id,tenant_key,source_dataset,subject_id,state,created_at,updated_at) VALUES(?,'subject_erasure',?,?,?,?,?,?,?)`
  ).run(ERASURE_ID, 'tenant-a', TENANT_KEY, 'pii.pii_log', SUBJECT, 'pending', 1_000, 1_000);
  return { db, admin, bucket };
}

const sweepStates = (db: InstanceType<typeof DatabaseSync>) =>
  (
    db
      .prepare(
        "SELECT id,status,started_at,config,cursor_json,result FROM admin_jobs WHERE job_type='log_archive_cold_sweep'"
      )
      .all() as Array<{
      id: string;
      status: string;
      started_at: number | null;
      config: string | null;
      cursor_json: string | null;
      result: string | null;
    }>
  )
    .map((r) => {
      const cfg = parseColdSweepJobConfig(r.config)!;
      const cur = parseColdSweepJobCursor(r.cursor_json);
      const res = parseColdSweepJobResult(r.result);
      return {
        id: r.id,
        kind: cfg.kind,
        state: r.status,
        cursor_day: cur.day,
        cursor_path: cur.path,
        pass_started_at: r.started_at,
        removed_rows: res.removed_rows,
      };
    })
    .sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));

const ensure = (admin: DatabaseAdapter) =>
  ensureColdErasureSweep(admin, {
    coldTableUuid: COLD,
    erasureId: ERASURE_ID,
    tenantKey: TENANT_KEY,
    sourceDataset: 'pii.pii_log',
    subjectId: SUBJECT,
  });

describe('coldSweepSkipReason', () => {
  const ready = {
    AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: 'cold',
    LOG_ARCHIVE_COLD: {},
    LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: 'x',
    DB_ADMIN: {},
  };
  const check = (over: Record<string, unknown>) =>
    coldSweepSkipReason({ ...ready, ...over } as unknown as Env);
  it('applies whenever a cold archive exists, whatever the transfer flag says', () => {
    expect(check({})).toBeNull();
    expect(
      check({
        AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: undefined,
        LOG_ARCHIVE_COLD: undefined,
        LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: undefined,
      })
    ).toBe('cold_not_configured');
    expect(check({ LOG_ARCHIVE_COLD: undefined })).toBe('cold_binding_missing');
    expect(check({ LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: undefined })).toBe(
      'cold_catalog_credentials_missing'
    );
    expect(check({ DB_ADMIN: undefined })).toBe('admin_database_missing');
  });
});

describe('ensureColdErasureSweep', () => {
  it('records the obligation once and reports it open until the sweep completes', async () => {
    const { db, admin } = await setup();
    expect(await ensure(admin)).toEqual({ complete: false });
    expect(await ensure(admin)).toEqual({ complete: false });
    expect(sweepStates(db)).toHaveLength(1);
    db.prepare(
      "UPDATE admin_jobs SET status='completed' WHERE job_type='log_archive_cold_sweep'"
    ).run();
    // Finished in the live table, but not yet physically: older snapshots may still hold the rows.
    expect(await ensure(admin)).toEqual({ complete: false });
    markReclaimed(db);
    expect(await ensure(admin)).toEqual({ complete: true });
  });

  it('refuses an identity that is not the erasure it names', async () => {
    const { admin } = await setup();
    await expect(
      ensureColdErasureSweep(admin, {
        coldTableUuid: COLD,
        erasureId: ERASURE_ID,
        tenantKey: 'someone-else',
        sourceDataset: 'pii.pii_log',
        subjectId: SUBJECT,
      })
    ).rejects.toThrow('log_archive_cold_sweep_identity_changed');
  });
});

describe('sweepColdArchive: erasure', () => {
  const run = (
    s: Awaited<ReturnType<typeof setup>>,
    rewriter: ColdRowRewriter,
    runStartedAt: number,
    now = () => runStartedAt
  ) =>
    sweepColdArchive({
      admin: s.admin,
      rewriter,
      coldTableUuid: COLD,
      assertLease: async () => {},
      now,
      runStartedAt,
    });

  it('does not count a pass from a run that began before the deny', async () => {
    const s = await setup();
    await ensure(s.admin);
    const { rewriter, rewrites } = fakeRewriter([
      file('a', s.bucket, 0, { drops: { expired: 0, subject: 2 } }),
    ]);
    // The deny was committed at 1000; a run that started at 1000 is not after it.
    await run(s, rewriter, 1_000);
    expect(rewrites).toHaveLength(0);
    expect(sweepStates(s.db).find((r) => r.kind === 'erasure')).toMatchObject({
      state: 'pending',
      pass_started_at: null,
    });
    const result = await run(s, rewriter, 2_000);
    expect(result).toMatchObject({ erasureSweeps: 1, erasureCompleted: 1, removedRows: 2 });
    expect(sweepStates(s.db).find((r) => r.kind === 'erasure')).toMatchObject({
      state: 'completed',
      removed_rows: 2,
    });
    markReclaimed(s.db);
    expect(await ensure(s.admin)).toEqual({ complete: true });
  });

  it('looks only at the files of the subject’s bucket, day by day', async () => {
    const s = await setup();
    await ensure(s.admin);
    const other = (s.bucket + 1) % 32;
    const files = [
      file('mine-0', s.bucket, 0, { drops: { expired: 0, subject: 1 } }),
      file('mine-2', s.bucket, 2, { drops: { expired: 0, subject: 3 } }),
      // No row of it expires, so the expiry sweep of the same run does not read it either.
      file('other', other, 1, { expiresAtMin: null, drops: { expired: 0, subject: 9 } }),
    ];
    const { rewriter, rewrites } = fakeRewriter(files);
    await run(s, rewriter, 2_000);
    expect(rewrites.map((r) => r.paths)).toEqual([['mine-0'], ['mine-2']]);
    expect(files.find((f) => f.path === 'other')!.reads).toBe(0);
  });

  it('purges a whole tenant: its bucket only, tenant rule, complete only after reclaim', async () => {
    const s = await setup();
    expect(
      await ensureColdTenantPurge(s.admin, { coldTableUuid: COLD, tenantKey: TENANT_KEY })
    ).toEqual({
      complete: false,
    });
    expect(
      await ensureColdTenantPurge(s.admin, { coldTableUuid: COLD, tenantKey: TENANT_KEY })
    ).toEqual({
      complete: false,
    });
    expect(sweepStates(s.db)).toHaveLength(1);
    // The marker row passes the real CHECK of consolidated admin_jobs (real SQL, not a mock).
    const storedJobs = (
      s.db
        .prepare("SELECT tenant_key,config FROM admin_jobs WHERE job_type='log_archive_cold_sweep'")
        .all() as Array<{ tenant_key: string; config: string }>
    ).map((r) => {
      const cfg = parseColdSweepJobConfig(r.config)!;
      return {
        kind: cfg.kind,
        erasure_id: cfg.erasure_id,
        source_dataset: cfg.source_dataset,
        subject_id: cfg.subject_id,
        tenant_key: r.tenant_key,
      };
    });
    expect(storedJobs).toEqual([
      {
        kind: 'erasure',
        erasure_id: `tenant-purge:${TENANT_KEY}`,
        source_dataset: '*tenant*',
        subject_id: '',
        tenant_key: TENANT_KEY,
      },
    ]);
    // The deny time is the database clock; the run below uses the test's own clock.
    for (const row of s.db
      .prepare("SELECT id,config FROM admin_jobs WHERE job_type='log_archive_cold_sweep'")
      .all() as Array<{ id: string; config: string }>) {
      const cfg = parseColdSweepJobConfig(row.config)!;
      s.db
        .prepare("UPDATE admin_jobs SET config=? WHERE id=? AND job_type='log_archive_cold_sweep'")
        .run(JSON.stringify({ ...cfg, denied_at: 1000 }), row.id);
    }
    const files = [
      file('mine', s.bucket, 0, { drops: { expired: 0, subject: 2 } }),
      file('other', (s.bucket + 1) % 32, 1, {
        expiresAtMin: null,
        drops: { expired: 0, subject: 9 },
      }),
    ];
    const { rewriter, rewrites, ruleKinds } = fakeRewriter(files);
    expect(await run(s, rewriter, 2_000)).toMatchObject({ tenantPurgesOpen: 1 });
    expect(rewrites.map((r) => r.paths)).toEqual([['mine']]);
    expect(ruleKinds).toEqual(['tenant']);
    expect(sweepStates(s.db)[0].state).toBe('completed');
    expect(
      await ensureColdTenantPurge(s.admin, { coldTableUuid: COLD, tenantKey: TENANT_KEY })
    ).toEqual({ complete: false });
    markReclaimed(s.db);
    expect(await run(s, rewriter, 3_000)).toMatchObject({ tenantPurgesOpen: 0 });
    expect(
      await ensureColdTenantPurge(s.admin, { coldTableUuid: COLD, tenantKey: TENANT_KEY })
    ).toEqual({ complete: true });
    await expect(
      ensureColdTenantPurge(s.admin, { coldTableUuid: COLD, tenantKey: 'not a key' })
    ).rejects.toThrow('cold_tenant_key_invalid');
  });

  it('resumes after the last clean day when a run runs out of time', async () => {
    const s = await setup();
    await ensure(s.admin);
    const files = [
      file('d0', s.bucket, 0, { drops: { expired: 0, subject: 1 } }),
      file('d1', s.bucket, 1, { drops: { expired: 0, subject: 1 } }),
    ];
    const { rewriter, rewrites } = fakeRewriter(files);
    let clock = 2_000;
    let calls = 0;
    // The clock jumps past the run budget once the first day has been rewritten.
    const now = () => (rewrites.length >= 1 && calls++ >= 0 ? clock + 10 * 60_000 : clock);
    const first = await run(s, rewriter, 2_000, now);
    expect(first).toMatchObject({ erasureCompleted: 0 });
    expect(sweepStates(s.db).find((r) => r.kind === 'erasure')).toMatchObject({
      state: 'sweeping',
      cursor_day: DAY,
      cursor_path: 'd0',
    });
    const second = await run(s, rewriter, 3_000);
    expect(second).toMatchObject({ erasureCompleted: 1 });
    expect(rewrites.map((r) => r.paths)).toEqual([['d0'], ['d1']]);
  });

  it('completes an erasure with nothing to remove', async () => {
    const s = await setup();
    await ensure(s.admin);
    const { rewriter, rewrites } = fakeRewriter([file('a', s.bucket, 0)]);
    expect(await run(s, rewriter, 2_000)).toMatchObject({ erasureCompleted: 1, removedRows: 0 });
    expect(rewrites).toHaveLength(0);
  });
});

describe('sweepColdArchive: bounds', () => {
  const run = (
    s: Awaited<ReturnType<typeof setup>>,
    rewriter: ColdRowRewriter,
    runStartedAt: number,
    now = () => runStartedAt
  ) =>
    sweepColdArchive({
      admin: s.admin,
      rewriter,
      coldTableUuid: COLD,
      assertLease: async () => {},
      now,
      runStartedAt,
    });

  it('splits a partition into sets that respect the input byte bound', async () => {
    const s = await setup();
    await ensure(s.admin);
    const big = 3 * 1024 * 1024;
    const files = ['a', 'b', 'c'].map((name) =>
      file(name, s.bucket, 0, { sizeBytes: big, drops: { expired: 0, subject: 1 } })
    );
    const { rewriter, rewrites } = fakeRewriter(files);
    await run(s, rewriter, 2_000);
    // 3 MiB x 3 never fit one 5 MiB set.
    expect(rewrites.map((r) => r.paths)).toEqual([['a'], ['b'], ['c']]);
  });

  it('makes progress inside one partition that is too large to scan in one run', async () => {
    const s = await setup();
    await ensure(s.admin);
    // 60 files in one partition; only the last one has the subject. Each scan costs a second and the
    // run budget is 3 minutes, so one run cannot get there, but the resume point must move on.
    const files = Array.from({ length: 60 }, (_, i) =>
      file(`f${String(i).padStart(2, '0')}`, s.bucket, 0, {
        drops: { expired: 0, subject: i === 59 ? 1 : 0 },
        expiresAtMin: null,
      })
    );
    const { rewriter, rewrites } = fakeRewriter(files);
    let t = 2_000;
    const slowRewriter = {
      ...rewriter,
      list: rewriter.list.bind(rewriter),
      rewrite: rewriter.rewrite.bind(rewriter),
      count: async (f: ColdDataFile, rule: ColdDropRule) => {
        t += 4_000;
        return rewriter.count(f, rule);
      },
    } as unknown as ColdRowRewriter;
    const first = await run(s, slowRewriter, 2_000, () => t);
    expect(first).toMatchObject({ erasureCompleted: 0 });
    const afterFirst = sweepStates(s.db).find((r) => r.kind === 'erasure')!;
    expect(afterFirst.cursor_path).not.toBe('');
    expect(afterFirst.cursor_path < 'f59').toBe(true);
    // Later runs start at the saved point, so the last file is reached.
    let result: Record<string, unknown> = first;
    for (let i = 0; i < 5 && !result.erasureCompleted; i++) {
      t = 2_000;
      result = await run(s, slowRewriter, 3_000 + i, () => t);
    }
    expect(result.erasureCompleted).toBe(1);
    expect(rewrites.map((r) => r.paths)).toEqual([['f59']]);
  });

  it('rewrites the hits at the front of a slow partition instead of scanning it all first', async () => {
    const s = await setup();
    await ensure(s.admin);
    const files = Array.from({ length: 60 }, (_, i) =>
      file(`f${String(i).padStart(2, '0')}`, s.bucket, 0, {
        drops: { expired: 0, subject: i === 0 ? 1 : 0 },
        expiresAtMin: null,
      })
    );
    const { rewriter, rewrites } = fakeRewriter(files);
    let t = 2_000;
    const slow = {
      ...rewriter,
      list: rewriter.list.bind(rewriter),
      lineage: (rewriter as never as { lineage: () => unknown }).lineage.bind(rewriter),
      rewrite: rewriter.rewrite.bind(rewriter),
      count: async (f: ColdDataFile, rule: ColdDropRule) => {
        t += 4_000;
        return rewriter.count(f, rule);
      },
    } as unknown as ColdRowRewriter;
    await run(s, slow, 2_000, () => t);
    // The run could not scan 60 files, yet the file with the subject was rewritten.
    expect(rewrites.map((r) => r.paths)).toEqual([['f00']]);
  });

  it('looks at the partition again from its first file when another writer replaced files', async () => {
    const s = await setup();
    await ensure(s.admin);
    const files = Array.from({ length: 40 }, (_, i) =>
      file(`f${String(i).padStart(2, '0')}`, s.bucket, 0, {
        drops: { expired: 0, subject: 0 },
        expiresAtMin: null,
      })
    );
    const f = fakeRewriter(files);
    let t = 2_000;
    const slow = {
      list: f.rewriter.list.bind(f.rewriter),
      lineage: (f.rewriter as never as { lineage: () => unknown }).lineage.bind(f.rewriter),
      rewrite: f.rewriter.rewrite.bind(f.rewriter),
      count: async (file: ColdDataFile, rule: ColdDropRule) => {
        t += 6_000;
        return f.rewriter.count(file, rule);
      },
    } as unknown as ColdRowRewriter;
    await run(s, slow, 2_000, () => t);
    const saved = sweepStates(s.db).find((r) => r.kind === 'erasure')!;
    expect(saved.state).toBe('sweeping');
    expect(saved.cursor_path).not.toBe('');
    // A compaction replaces the files: one now sorts before the cursor and holds the subject.
    f.external.count++;
    files.push(file('a-new', s.bucket, 0, { drops: { expired: 0, subject: 1 } }));
    t = 2_000;
    const result = await run(s, f.rewriter, 3_000);
    expect(result).toMatchObject({ erasureCompleted: 1 });
    expect(f.rewrites.map((r) => r.paths)).toEqual([['a-new']]);
  });

  it('starts the whole pass over when its saved snapshot is not in the table history', async () => {
    const s = await setup();
    await ensure(s.admin);
    const day0 = file('d0', s.bucket, 0, { drops: { expired: 0, subject: 1 } });
    const day1 = file('d1', s.bucket, 1);
    const { rewriter, rewrites } = fakeRewriter([day0, day1]);
    // A pass reached day 1, then the table was rolled back to a state that still holds day 0's rows.
    const erasureCur: ColdSweepJobCursor = {
      day: day1.dayStartMs,
      bucket: s.bucket,
      path: 'd1',
      snapshot: '99',
      partition_hash: null,
    };
    s.db
      .prepare(
        "UPDATE admin_jobs SET status='sweeping', started_at=2000, cursor_json=? WHERE job_type='log_archive_cold_sweep' AND scope_key LIKE '%:erasure:%'"
      )
      .run(JSON.stringify(erasureCur));
    await run(s, rewriter, 3_000);
    expect(rewrites.map((r) => r.paths)).toEqual([['d0']]);
  });

  it('reopens every finished sweep whose snapshot is gone, not only the newest', async () => {
    const s = await setup();
    await ensure(s.admin);
    const { rewriter } = fakeRewriter([file('a', s.bucket, 0)]);
    await run(s, rewriter, 2_000);
    const baseJob = s.db
      .prepare(
        "SELECT tenant_id,tenant_key,started_at,config,cursor_json,created_at,updated_at FROM admin_jobs WHERE job_type='log_archive_cold_sweep' AND scope_key LIKE '%:erasure:%'"
      )
      .get() as {
      tenant_id: string;
      tenant_key: string;
      started_at: number | null;
      config: string;
      cursor_json: string;
      created_at: number;
      updated_at: number;
    };
    const baseCfg = parseColdSweepJobConfig(baseJob.config)!;
    const otherCfg: ColdSweepJobConfig = {
      ...baseCfg,
      erasure_id: 'er-2',
      subject_id: 'subject-2',
    };
    const otherRes: ColdSweepJobResult = {
      completed_snapshot_id: '99',
      reclaimed_snapshot_id: null,
      reclaimed_sequence: null,
      removed_rows: 0,
    };
    s.db
      .prepare(
        `INSERT INTO admin_jobs (id,tenant_id,tenant_key,job_type,status,scope_key,started_at,config,cursor_json,result,created_at,updated_at)
         VALUES ('other',?,?,'log_archive_cold_sweep','completed',?,?,?,?,?,?,?)`
      )
      .run(
        baseJob.tenant_id,
        baseJob.tenant_key,
        encodeColdSweepScopeKey(COLD, 'erasure', 'other'),
        baseJob.started_at,
        JSON.stringify(otherCfg),
        baseJob.cursor_json,
        JSON.stringify(otherRes),
        baseJob.created_at,
        baseJob.updated_at
      );
    const result = await run(s, rewriter, 3_000);
    expect(result).toMatchObject({ erasureReopened: 1 });
    const otherRaw = s.db
      .prepare(
        "SELECT result FROM admin_jobs WHERE id='other' AND job_type='log_archive_cold_sweep'"
      )
      .get() as { result: string | null };
    const other = { snap: parseColdSweepJobResult(otherRaw.result).completed_snapshot_id };
    // It was reopened and swept again, so it no longer points at the vanished snapshot.
    expect(other.snap).not.toBe('99');
  });

  it('keeps its place when only another partition changed meanwhile', async () => {
    const s = await setup();
    await ensure(s.admin);
    const files = Array.from({ length: 40 }, (_, i) =>
      file(`f${String(i).padStart(2, '0')}`, s.bucket, 0)
    );
    const f = fakeRewriter(files);
    let t = 2_000;
    const slow = {
      list: f.rewriter.list.bind(f.rewriter),
      lineage: (f.rewriter as never as { lineage: () => unknown }).lineage.bind(f.rewriter),
      rewrite: f.rewriter.rewrite.bind(f.rewriter),
      count: async (x: ColdDataFile, rule: ColdDropRule) => {
        t += 6_000;
        return f.rewriter.count(x, rule);
      },
    } as unknown as ColdRowRewriter;
    await run(s, slow, 2_000, () => t);
    const saved = sweepStates(s.db).find((r) => r.kind === 'erasure')!;
    const reads = files.reduce((n, x) => n + x.reads, 0);
    // A file lands in another day: the table has a new snapshot, this partition is untouched.
    f.external.count++;
    files.push(file('z', s.bucket, 3));
    t = 2_000;
    await run(s, slow, 3_000, () => t);
    const secondRun = files.reduce((n, x) => n + x.reads, 0) - reads;
    expect(saved.cursor_path).not.toBe('');
    expect(files.find((x) => x.path === saved.cursor_path)!.reads).toBe(1);
    expect(secondRun).toBeGreaterThan(0);
  });

  it('reopens a sweep finished on an empty table once the table has a snapshot', async () => {
    const s = await setup();
    await ensure(s.admin);
    s.db
      .prepare(
        "UPDATE admin_jobs SET status='completed', result=? WHERE job_type='log_archive_cold_sweep' AND scope_key LIKE '%:erasure:%'"
      )
      .run(
        JSON.stringify({
          completed_snapshot_id: 'none',
          reclaimed_snapshot_id: null,
          reclaimed_sequence: null,
          removed_rows: 0,
        } satisfies ColdSweepJobResult)
      );
    const { rewriter } = fakeRewriter([file('a', s.bucket, 0)]);
    const result = await run(s, rewriter, 3_000);
    expect(result).toMatchObject({ erasureReopened: 1 });
  });

  it('does not finish a sweep that another run reset while this one was scanning', async () => {
    const s = await setup();
    await ensure(s.admin);
    const f = fakeRewriter([file('a', s.bucket, 0)]);
    const stale = {
      list: f.rewriter.list.bind(f.rewriter),
      lineage: (f.rewriter as never as { lineage: () => unknown }).lineage.bind(f.rewriter),
      rewrite: f.rewriter.rewrite.bind(f.rewriter),
      count: async (x: ColdDataFile, rule: ColdDropRule) => {
        // A newer run takes the sweep back to the start while this scan is in flight.
        s.db
          .prepare(
            "UPDATE admin_jobs SET status='pending', started_at=NULL WHERE job_type='log_archive_cold_sweep' AND scope_key LIKE '%:erasure:%'"
          )
          .run();
        return f.rewriter.count(x, rule);
      },
    } as unknown as ColdRowRewriter;
    await run(s, stale, 2_000);
    expect(await ensure(s.admin)).toEqual({ complete: false });
  });

  it('reopens a finished sweep when the cold table no longer has its snapshot', async () => {
    const s = await setup();
    await ensure(s.admin);
    const { rewriter } = fakeRewriter([file('a', s.bucket, 0)]);
    await run(s, rewriter, 2_000);
    // The table was restored to an older state: the sweep's snapshot is not in its history.
    for (const row of s.db
      .prepare(
        "SELECT id,result FROM admin_jobs WHERE job_type='log_archive_cold_sweep' AND scope_key LIKE '%:erasure:%'"
      )
      .all() as Array<{ id: string; result: string | null }>) {
      const parsed = parseColdSweepJobResult(row.result);
      s.db
        .prepare("UPDATE admin_jobs SET result=? WHERE id=? AND job_type='log_archive_cold_sweep'")
        .run(JSON.stringify({ ...parsed, completed_snapshot_id: '99' }), row.id);
    }
    const again = await run(s, rewriter, 3_000);
    expect(again).toMatchObject({ erasureReopened: 1, erasureCompleted: 1 });
  });

  it('does not reopen a reclaimed sweep because its watermark was released for a waiting sweep', async () => {
    const s = await setup();
    await ensure(s.admin);
    const { rewriter } = fakeRewriter([file('a', s.bucket, 0)]);
    await run(s, rewriter, 2_000);
    markReclaimed(s.db);
    // Another finished sweep waits for the reaper, and its snapshot is in the table.
    const baseJob = s.db
      .prepare(
        "SELECT tenant_id,tenant_key,started_at,config,cursor_json,created_at,updated_at FROM admin_jobs WHERE job_type='log_archive_cold_sweep' AND scope_key LIKE '%:erasure:%'"
      )
      .get() as {
      tenant_id: string;
      tenant_key: string;
      started_at: number | null;
      config: string;
      cursor_json: string;
      created_at: number;
      updated_at: number;
    };
    const baseCfg = parseColdSweepJobConfig(baseJob.config)!;
    s.db
      .prepare(
        `INSERT INTO admin_jobs (id,tenant_id,tenant_key,job_type,status,scope_key,started_at,config,cursor_json,result,created_at,updated_at)
         VALUES ('waiting',?,?,'log_archive_cold_sweep','completed',?,?,?,?,?,?,?)`
      )
      .run(
        baseJob.tenant_id,
        baseJob.tenant_key,
        encodeColdSweepScopeKey(COLD, 'erasure', 'waiting'),
        baseJob.started_at,
        JSON.stringify({
          ...baseCfg,
          erasure_id: 'er-2',
          subject_id: 'subject-2',
        } satisfies ColdSweepJobConfig),
        baseJob.cursor_json,
        JSON.stringify({
          completed_snapshot_id: '1',
          reclaimed_snapshot_id: null,
          reclaimed_sequence: null,
          removed_rows: 0,
        } satisfies ColdSweepJobResult),
        baseJob.created_at,
        baseJob.updated_at
      );
    for (const row of s.db
      .prepare(
        "SELECT id,result FROM admin_jobs WHERE job_type='log_archive_cold_sweep' AND scope_key LIKE '%:erasure:%' AND id<>'waiting'"
      )
      .all() as Array<{ id: string; result: string | null }>) {
      const parsed = parseColdSweepJobResult(row.result);
      s.db
        .prepare("UPDATE admin_jobs SET result=? WHERE id=? AND job_type='log_archive_cold_sweep'")
        .run(JSON.stringify({ ...parsed, reclaimed_snapshot_id: '99' }), row.id);
    }
    expect(await run(s, rewriter, 3_000)).toMatchObject({ erasureReopened: 0 });
  });

  it('reopens a reclaimed sweep when the newest reclaim watermark is no longer in the table', async () => {
    const s = await setup();
    await ensure(s.admin);
    const { rewriter } = fakeRewriter([file('a', s.bucket, 0)]);
    await run(s, rewriter, 2_000);
    markReclaimed(s.db);
    expect(await ensure(s.admin)).toEqual({ complete: true });
    // Reclaimed, and the table still has the watermark: left alone.
    expect(await run(s, rewriter, 3_000)).toMatchObject({ erasureReopened: 0 });
    expect(await ensure(s.admin)).toEqual({ complete: true });
    // The table went back to a state before the watermark.
    for (const row of s.db
      .prepare(
        "SELECT id,result FROM admin_jobs WHERE job_type='log_archive_cold_sweep' AND scope_key LIKE '%:erasure:%'"
      )
      .all() as Array<{ id: string; result: string | null }>) {
      const parsed = parseColdSweepJobResult(row.result);
      s.db
        .prepare("UPDATE admin_jobs SET result=? WHERE id=? AND job_type='log_archive_cold_sweep'")
        .run(JSON.stringify({ ...parsed, reclaimed_snapshot_id: '99' }), row.id);
    }
    const again = await run(s, rewriter, 4_000);
    expect(again).toMatchObject({ erasureReopened: 1, erasureCompleted: 1 });
    expect(await ensure(s.admin)).toEqual({ complete: false });
  });

  it('does not declare an erasure finished while a transfer batch may still commit', async () => {
    const s = await setup();
    await ensure(s.admin);
    s.db
      .prepare(
        `INSERT INTO log_object_catalog(id,object_kind,tenant_key,cold_table_uuid,bucket_start_at,bucket_end_at,bucket,record_count,status,metadata_json,created_at,updated_at)
         VALUES('b1','cold_batch',?,?,?,?,?,1,'planned','{}',1,?)`
      )
      .run(`bucket-${s.bucket}`, COLD, DAY, DAY + 86_400_000, s.bucket, 1_000_000);
    const { rewriter } = fakeRewriter([file('a', s.bucket, 0)]);
    const held = await run(s, rewriter, 2_000_000);
    expect(held).toMatchObject({ erasureCompleted: 0, erasureHeldByTransfer: 1, erasureSweeps: 0 });
    expect(await ensure(s.admin)).toEqual({ complete: false });
    // No pass runs meanwhile, and none carries over: the sweep starts from scratch afterwards.
    expect(sweepStates(s.db).find((r) => r.kind === 'erasure')).toMatchObject({
      state: 'pending',
      pass_started_at: null,
      cursor_day: -1,
    });
    // Once the pin has expired (25 hours) the batch cannot commit any more.
    const later = await run(s, rewriter, 1_000_000 + 26 * 3_600_000);
    expect(later).toMatchObject({ erasureCompleted: 1 });
  });
});

describe('sweepColdArchive: expiry', () => {
  const run = (
    s: Awaited<ReturnType<typeof setup>>,
    rewriter: ColdRowRewriter,
    runStartedAt: number,
    nowMs: number
  ) =>
    sweepColdArchive({
      admin: s.admin,
      rewriter,
      coldTableUuid: COLD,
      assertLease: async () => {},
      now: () => nowMs,
      runStartedAt,
    });

  it('reads only files that may hold expired rows and removes them', async () => {
    const s = await setup();
    const NOW = DAY + 10 * 86_400_000;
    const files = [
      file('none', s.bucket, 0, { expiresAtMin: null }),
      file('later', s.bucket, 0, { expiresAtMin: NOW + 1 }),
      file('due', s.bucket, 1, { expiresAtMin: NOW - 1, drops: { expired: 4, subject: 0 } }),
      file('unknown', s.bucket, 2, { drops: { expired: 1, subject: 0 } }),
    ];
    const { rewriter, rewrites } = fakeRewriter(files);
    const result = await run(s, rewriter, 5_000, NOW);
    expect(result).toMatchObject({ expiryRan: true, expiryCycleCompleted: true, removedRows: 5 });
    expect(rewrites.map((r) => r.paths)).toEqual([['due'], ['unknown']]);
    expect(files.find((f) => f.path === 'none')!.reads).toBe(0);
    expect(files.find((f) => f.path === 'later')!.reads).toBe(0);
  });

  it('starts the next cycle only after the interval', async () => {
    const s = await setup();
    const NOW = DAY + 10 * 86_400_000;
    const { rewriter } = fakeRewriter([file('a', s.bucket, 0)]);
    await run(s, rewriter, 5_000, NOW);
    s.db
      .prepare(
        "UPDATE admin_jobs SET updated_at=5000 WHERE job_type='log_archive_cold_sweep' AND scope_key LIKE '%:expiry:%'"
      )
      .run();
    expect(await run(s, rewriter, 5_000 + 60_000, NOW)).toMatchObject({ expiryRan: false });
    const later = await run(s, rewriter, 5_000 + 6 * 3_600_000, NOW);
    expect(later).toMatchObject({ expiryRan: true, expiryCycleCompleted: true });
  });
});
