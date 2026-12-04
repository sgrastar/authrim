import { describe, expect, it } from 'vitest';
import {
  COLD_COMPACTION_DEFAULTS,
  coldCompactionIdentity,
  planColdCompaction,
  resolveColdCompactionConfig,
  type ColdDataFile,
} from '../cold-planner.js';

const DAY = 86_400_000;
const D0 = 1_792_972_800_000; // a UTC midnight
const KIB = 1024;

function file(i: number, over: Partial<ColdDataFile> = {}): ColdDataFile {
  return {
    path: `s3://b/data/f${String(i).padStart(3, '0')}.parquet`,
    bucket: 3,
    dayStartMs: D0,
    sizeBytes: 100 * KIB,
    recordCount: 100,
    ...over,
  };
}
const many = (n: number, over: Partial<ColdDataFile> = {}) =>
  Array.from({ length: n }, (_, i) => file(i, over));

describe('planColdCompaction', () => {
  it('waits for minFiles on an open day, then merges them', () => {
    const now = D0 + 1000;
    expect(planColdCompaction(many(7), now)).toEqual([]);
    const sets = planColdCompaction(many(8), now);
    expect(sets).toHaveLength(1);
    expect(sets[0]?.files).toHaveLength(8);
    expect(sets[0]?.totalRecords).toBe(800);
  });

  it('merges a closed day from only two files', () => {
    const closed = D0 + 4 * DAY;
    expect(planColdCompaction(many(1), closed)).toEqual([]);
    expect(planColdCompaction(many(2), closed)).toHaveLength(1);
  });

  it('never mixes buckets or days and ignores files that are already large', () => {
    const now = D0 + 10 * DAY;
    const files = [
      ...many(3),
      ...many(3, { bucket: 4 }).map((f, i) => ({ ...f, path: `s3://b/data/g${i}.parquet` })),
      ...many(3, { dayStartMs: D0 + DAY }).map((f, i) => ({
        ...f,
        path: `s3://b/data/h${i}.parquet`,
      })),
      file(99, { sizeBytes: 6 * 1024 * KIB, path: 's3://b/data/big.parquet' }),
    ];
    const sets = planColdCompaction(files, now);
    expect(sets).toHaveLength(3);
    for (const set of sets)
      for (const f of set.files) {
        expect(f.bucket).toBe(set.bucket);
        expect(f.dayStartMs).toBe(set.dayStartMs);
        expect(f.path).not.toContain('big');
      }
  });

  it('splits a partition into sets that respect the byte and file budgets', () => {
    const now = D0 + 10 * DAY;
    const sets = planColdCompaction(many(20, { sizeBytes: 1024 * KIB }), now);
    for (const set of sets) {
      expect(set.totalBytes).toBeLessThanOrEqual(COLD_COMPACTION_DEFAULTS.maxSetBytes);
      expect(set.files.length).toBeLessThanOrEqual(COLD_COMPACTION_DEFAULTS.maxSetFiles);
      expect(set.files.length).toBeGreaterThanOrEqual(2);
    }
    // 5 MiB budget at 1 MiB per file: 5 files per set, four full sets.
    expect(sets.map((s) => s.files.length)).toEqual([5, 5, 5, 5]);
  });

  it('does not plan a merge that would not reduce the file count', () => {
    const now = D0 + 10 * DAY;
    // 5,001 rows x 2 files = 10,002 rows -> two output files of 10,000: no gain.
    expect(planColdCompaction(many(2, { recordCount: 5001 }), now)).toEqual([]);
    expect(planColdCompaction(many(2, { recordCount: 4000 }), now)).toHaveLength(1);
  });

  it('splits by the row budget as well', () => {
    const now = D0 + 10 * DAY;
    const sets = planColdCompaction(many(8, { recordCount: 5000 }), now, { maxSetRows: 20_000 });
    expect(sets.length).toBeGreaterThan(1);
    for (const set of sets) expect(set.totalRecords).toBeLessThanOrEqual(20_000);
  });

  it('accepts exactly the row budget and splits one row over it', () => {
    const now = D0 + 10 * DAY;
    const exact = planColdCompaction(many(8, { recordCount: 5000 }), now);
    expect(exact).toHaveLength(1);
    expect(exact[0]?.totalRecords).toBe(40_000);
    const over = planColdCompaction(many(8, { recordCount: 5000 }), now, { maxSetRows: 39_999 });
    // 7 files (35,000 rows) fit; the 8th would be one row too many and a lone file is not merged.
    expect(over).toHaveLength(1);
    expect(over[0]?.files).toHaveLength(7);
    expect(over[0]?.totalRecords).toBe(35_000);
  });

  it('plans oldest days first and honours maxSets', () => {
    const now = D0 + 20 * DAY;
    const files = [
      ...many(2, { dayStartMs: D0 + 3 * DAY }).map((f, i) => ({
        ...f,
        path: `s3://b/data/n${i}.parquet`,
      })),
      ...many(2, { dayStartMs: D0 }).map((f, i) => ({ ...f, path: `s3://b/data/o${i}.parquet` })),
    ];
    const sets = planColdCompaction(files, now);
    expect(sets.map((s) => s.dayStartMs)).toEqual([D0, D0 + 3 * DAY]);
    expect(planColdCompaction(files, now, { maxSets: 1 })).toHaveLength(1);
  });

  it('is deterministic and independent of the input order', async () => {
    const now = D0 + 10 * DAY;
    const files = many(6);
    const a = planColdCompaction(files, now);
    const b = planColdCompaction([...files].reverse(), now);
    expect(a).toEqual(b);
    const [first] = a;
    expect(first).toBeDefined();
    const idA = await coldCompactionIdentity(first, '111');
    const idB = await coldCompactionIdentity(first, '111');
    const idC = await coldCompactionIdentity(first, '222');
    expect(idA).toEqual(idB);
    expect(idA.batchId).not.toBe(idC.batchId);
    expect(idA.batchId).toMatch(/^cold_rm_[0-9a-f]{48}$/);
  });
});

describe('resolveColdCompactionConfig', () => {
  it('fills defaults and refuses out-of-range values rather than clamping', () => {
    expect(resolveColdCompactionConfig()).toEqual(COLD_COMPACTION_DEFAULTS);
    expect(() => resolveColdCompactionConfig({ maxSetBytes: 64 * 1024 * 1024 })).toThrow(
      'maxSetBytes'
    );
    expect(() => resolveColdCompactionConfig({ minFiles: 1 })).toThrow('minFiles');
    expect(() => resolveColdCompactionConfig({ maxSets: 1.5 })).toThrow('maxSets');
  });
});
