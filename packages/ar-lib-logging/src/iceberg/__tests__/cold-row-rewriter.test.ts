import { describe, expect, it, vi } from 'vitest';
import { parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { ColdIcebergWriter } from '../cold-writer.js';
import { ColdCompactor } from '../cold-compactor.js';
import { ColdRowRewriter, coldRowDropped } from '../cold-row-rewriter.js';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
} from '../cold-schema.js';
import { logArchiveTenantBucket } from '../tenant-bucket.js';
import { IcebergBudgetError, type IcebergTableMetadata } from '../types.js';
import { LOCATION, MemoryCatalog, MemoryJournal, MemoryStore, record } from './fixtures.js';

vi.setConfig({ testTimeout: 30_000 });

const DAY = 1_792_972_800_000;
const NOW = DAY + 3 * 86_400_000;
const SUBJECT = '11111111-2222-4333-8444-555555555555';

function coldMetadata(): IcebergTableMetadata {
  return {
    'format-version': 2,
    'table-uuid': 'cc2d8f7a-861e-4b6e-9df1-48faea8ae806',
    location: LOCATION,
    'last-sequence-number': 0,
    'last-updated-ms': DAY,
    'last-column-id': 21,
    'current-schema-id': 0,
    schemas: [structuredClone(LOG_ARCHIVE_COLD_ICEBERG_SCHEMA)],
    'default-spec-id': 0,
    'partition-specs': [structuredClone(LOG_ARCHIVE_COLD_PARTITION_SPEC)],
    'last-partition-id': 1001,
    'sort-orders': [structuredClone(LOG_ARCHIVE_COLD_WRITE_ORDER)],
    'default-sort-order-id': 1,
  } as unknown as IcebergTableMetadata;
}

async function seeded(chunks: Array<Parameters<typeof record>[0][]>) {
  const catalog = new MemoryCatalog();
  catalog.metadata = coldMetadata();
  const store = new MemoryStore();
  const journal = new MemoryJournal();
  const writer = new ColdIcebergWriter({
    catalog,
    store,
    journal,
    storageGeneration: 'new-generation',
    tableLocation: LOCATION,
  });
  const tenant = 't_tenant_a';
  const bucket = await logArchiveTenantBucket(tenant);
  let n = 0;
  for (const [i, rows] of chunks.entries())
    await writer.appendChunk({
      batchId: `cold_seed_${i}`,
      fence: journal.activeFence,
      bucket,
      dayStartMs: DAY,
      records: rows.map((overrides) =>
        record({ tenant_key: tenant, event_id: `e${n++}`, event_at: DAY + n, ...overrides })
      ),
    });
  let leaseOk = true;
  const fence = {
    async assertFence() {
      if (!leaseOk) throw new Error('lease lost');
    },
  };
  const rewriter = new ColdRowRewriter({ catalog, store, fence, tableLocation: LOCATION });
  return {
    catalog,
    store,
    journal,
    rewriter,
    bucket,
    tenant,
    fence,
    loseLease: () => (leaseOk = false),
  };
}

async function liveIds(f: Awaited<ReturnType<typeof seeded>>): Promise<string[]> {
  const { files } = await f.rewriter.list();
  const out: string[] = [];
  for (const file of files) {
    const bytes = await f.store.read(file.path, 1 << 30);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    for (const r of await parquetReadObjects({ file: buffer, compressors }))
      out.push(String(r.event_id));
  }
  return out.sort();
}

describe('coldRowDropped', () => {
  it('drops a row exactly when expires_at has passed, and only the named subject', () => {
    const expired = { kind: 'expired', nowMs: 100 } as const;
    expect(coldRowDropped(expired, { expires_at: 100n })).toBe(true);
    expect(coldRowDropped(expired, { expires_at: 101n })).toBe(false);
    expect(coldRowDropped(expired, { expires_at: null })).toBe(false);
    const subject = {
      kind: 'subject',
      tenantKey: 't',
      sourceDataset: 'pii.pii_log',
      subjectId: 's',
    } as const;
    const base = { tenant_key: 't', source_dataset: 'pii.pii_log', subject_id: 's' };
    expect(coldRowDropped(subject, base)).toBe(true);
    expect(coldRowDropped(subject, { ...base, subject_id: 'x' })).toBe(false);
    expect(coldRowDropped(subject, { ...base, tenant_key: 'u' })).toBe(false);
    expect(coldRowDropped(subject, { ...base, source_dataset: 'core.event_log' })).toBe(false);
    const tenant = { kind: 'tenant', tenantKey: 't' } as const;
    expect(coldRowDropped(tenant, base)).toBe(true);
    expect(coldRowDropped(tenant, { ...base, subject_id: null })).toBe(true);
    expect(coldRowDropped(tenant, { ...base, tenant_key: 'u' })).toBe(false);
  });
});

describe('ColdRowRewriter', () => {
  it('removes expired rows by rewriting the file, keeping every other row once', async () => {
    const f = await seeded([
      [{ expires_at: NOW - 1 }, { expires_at: NOW + 1000 }, { expires_at: null }],
      [{ expires_at: NOW }, { expires_at: NOW + 5 }],
    ]);
    const rule = { kind: 'expired', nowMs: NOW } as const;
    const { files, snapshotId } = await f.rewriter.list();
    expect(files).toHaveLength(2);
    const counts = await Promise.all(files.map((file) => f.rewriter.count(file, rule)));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2);
    const result = await f.rewriter.rewrite({
      rule,
      bucket: f.bucket,
      dayStartMs: DAY,
      files,
      baseSnapshotId: snapshotId!,
      expectedDropped: 2,
    });
    expect(result).toMatchObject({ status: 'committed', droppedRows: 2, keptRows: 3 });
    expect(await liveIds(f)).toEqual(['e1', 'e2', 'e4']);
    // The same request again finds its own snapshot.
    expect(
      await f.rewriter.rewrite({
        rule,
        bucket: f.bucket,
        dayStartMs: DAY,
        files,
        baseSnapshotId: snapshotId!,
        expectedDropped: 2,
      })
    ).toMatchObject({ status: 'already-applied' });
  });

  it('drops the files entirely when every row goes', async () => {
    const f = await seeded([[{ expires_at: NOW - 1 }, { expires_at: NOW - 2 }]]);
    const { files, snapshotId } = await f.rewriter.list();
    const result = await f.rewriter.rewrite({
      rule: { kind: 'expired', nowMs: NOW },
      bucket: f.bucket,
      dayStartMs: DAY,
      files,
      baseSnapshotId: snapshotId!,
      expectedDropped: 2,
    });
    expect(result).toMatchObject({ status: 'committed', outputFiles: 0, keptRows: 0 });
    expect(await liveIds(f)).toEqual([]);
  });

  it('removes one subject of one tenant and nothing else', async () => {
    const pii = { source_dataset: 'pii.pii_log' };
    const f = await seeded([
      [
        { ...pii, subject_id: SUBJECT },
        { ...pii, subject_id: '99999999-2222-4333-8444-555555555555' },
        { subject_id: SUBJECT, source_dataset: 'core.event_log' },
      ],
    ]);
    const rule = {
      kind: 'subject',
      tenantKey: f.tenant,
      sourceDataset: 'pii.pii_log',
      subjectId: SUBJECT,
    } as const;
    const { files, snapshotId } = await f.rewriter.list();
    expect(await f.rewriter.count(files[0], rule)).toBe(1);
    await f.rewriter.rewrite({
      rule,
      bucket: f.bucket,
      dayStartMs: DAY,
      files,
      baseSnapshotId: snapshotId!,
      expectedDropped: 1,
    });
    expect(await liveIds(f)).toEqual(['e1', 'e2']);
  });

  it('removes every row of one tenant and leaves another tenant of the same bucket', async () => {
    const f0 = await seeded([]);
    let other = '';
    for (let i = 0; !other; i++) {
      const key = `t_neighbour_${i}`;
      if ((await logArchiveTenantBucket(key)) === f0.bucket) other = key;
    }
    const f = await seeded([[{}, {}, { tenant_key: other }]]);
    const rule = { kind: 'tenant', tenantKey: f.tenant } as const;
    const { files, snapshotId } = await f.rewriter.list();
    expect(await f.rewriter.count(files[0], rule)).toBe(2);
    await f.rewriter.rewrite({
      rule,
      bucket: f.bucket,
      dayStartMs: DAY,
      files,
      baseSnapshotId: snapshotId!,
      expectedDropped: 2,
    });
    expect(await liveIds(f)).toEqual(['e2']);
  });

  it('refuses to commit when the rewrite would remove another number of rows', async () => {
    const f = await seeded([[{ expires_at: NOW - 1 }, { expires_at: null }]]);
    const { files, snapshotId } = await f.rewriter.list();
    await expect(
      f.rewriter.rewrite({
        rule: { kind: 'expired', nowMs: NOW },
        bucket: f.bucket,
        dayStartMs: DAY,
        files,
        baseSnapshotId: snapshotId!,
        expectedDropped: 2,
      })
    ).rejects.toThrow('row count mismatch');
    expect(await liveIds(f)).toEqual(['e0', 'e1']);
  });

  it('skips when the files changed since they were listed (a compaction won)', async () => {
    const f = await seeded([[{ expires_at: NOW - 1 }], [{ expires_at: null }]]);
    const { files, snapshotId } = await f.rewriter.list();
    const compactor = new ColdCompactor({
      catalog: f.catalog,
      store: f.store,
      fence: f.fence,
      tableLocation: LOCATION,
    });
    const plan = await compactor.plan(NOW + 10 * 86_400_000);
    for (const set of plan?.sets ?? []) await compactor.compactSet(set, plan!.baseSnapshotId);
    const result = await f.rewriter.rewrite({
      rule: { kind: 'expired', nowMs: NOW },
      bucket: f.bucket,
      dayStartMs: DAY,
      files,
      baseSnapshotId: snapshotId!,
      expectedDropped: 1,
    });
    expect(result).toEqual({ status: 'skipped', reason: 'inputs-changed' });
  });

  it('stops writing once the lease is lost', async () => {
    const f = await seeded([[{ expires_at: NOW - 1 }, { expires_at: null }]]);
    const { files, snapshotId } = await f.rewriter.list();
    f.loseLease();
    await expect(
      f.rewriter.rewrite({
        rule: { kind: 'expired', nowMs: NOW },
        bucket: f.bucket,
        dayStartMs: DAY,
        files,
        baseSnapshotId: snapshotId!,
        expectedDropped: 1,
      })
    ).rejects.toThrow('lease lost');
    expect(await liveIds(f)).toEqual(['e0', 'e1']);
  });

  it('refuses a set whose input bytes exceed the bound, but takes one large file alone', async () => {
    const f = await seeded([[{ expires_at: null }]]);
    const { snapshotId } = await f.rewriter.list();
    const fake = (path: string, sizeBytes: number) => ({
      path,
      bucket: f.bucket,
      dayStartMs: DAY,
      sizeBytes,
      recordCount: 1,
    });
    const base = {
      rule: { kind: 'expired', nowMs: NOW } as const,
      bucket: f.bucket,
      dayStartMs: DAY,
    };
    await expect(
      f.rewriter.rewrite({
        ...base,
        files: [fake('a', 3 << 20), fake('b', 3 << 20)],
        baseSnapshotId: snapshotId!,
        expectedDropped: 1,
      })
    ).rejects.toThrow('input byte budget');
    // One file of 6 MiB is within the single-file limit: it gets past the bound (and then fails
    // only because the fake file does not exist).
    await expect(
      f.rewriter.rewrite({
        ...base,
        files: [fake('a', 6 << 20)],
        baseSnapshotId: snapshotId!,
        expectedDropped: 1,
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'inputs-changed' });
  });

  it('rejects a set that is empty, too large or has nothing to remove', async () => {
    const f = await seeded([[{ expires_at: null }]]);
    const { files, snapshotId } = await f.rewriter.list();
    const base = {
      rule: { kind: 'expired', nowMs: NOW } as const,
      bucket: f.bucket,
      dayStartMs: DAY,
    };
    await expect(
      f.rewriter.rewrite({ ...base, files: [], baseSnapshotId: snapshotId!, expectedDropped: 1 })
    ).rejects.toBeInstanceOf(IcebergBudgetError);
    await expect(
      f.rewriter.rewrite({ ...base, files, baseSnapshotId: snapshotId!, expectedDropped: 0 })
    ).rejects.toBeInstanceOf(IcebergBudgetError);
  });

  it('lists the expires_at lower bound of each file as a pruning hint', async () => {
    const f = await seeded([
      [{ expires_at: NOW + 10 }, { expires_at: NOW + 99 }],
      [{ expires_at: null }],
    ]);
    const { files } = await f.rewriter.list();
    const mins = files.map((file) => file.expiresAtMin).sort();
    expect(mins).toEqual([NOW + 10, null]);
  });
});
