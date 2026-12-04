import { describe, expect, it } from 'vitest';
import { parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { ColdIcebergWriter, logArchiveColdFingerprint } from '../cold-writer.js';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
} from '../cold-schema.js';
import { logArchiveTenantBucket } from '../tenant-bucket.js';
import {
  IcebergCatalogConflictError,
  IcebergCommitUnknownError,
  type IcebergLoadedTable,
  type IcebergTableMetadata,
} from '../types.js';
import { LOCATION, MemoryCatalog, MemoryJournal, MemoryStore, record } from './fixtures.js';

const DAY = 1_792_972_800_000; // 2026-10-26T00:00:00Z, a UTC midnight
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

/** Finds `count` distinct tenant keys that all fall into the same bucket. */
async function tenantsInOneBucket(count: number) {
  const found = new Map<number, string[]>();
  for (let i = 0; ; i += 1) {
    const key = `t_tenant${i}`;
    const bucket = await logArchiveTenantBucket(key);
    const list = found.get(bucket) ?? [];
    list.push(key);
    found.set(bucket, list);
    if (list.length === count) return { bucket, keys: list };
  }
}

function fixture() {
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
  return { catalog, store, journal, writer };
}
const row = (tenant: string, id: string, at = DAY + 1000) =>
  record({ tenant_key: tenant, event_id: id, event_at: at });

describe('ColdIcebergWriter', () => {
  it('writes one parquet file for a bucket x day chunk with several tenants', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(2);
    const receipt = await f.writer.appendChunk({
      batchId: 'cold_a',
      fence: f.journal.activeFence,
      bucket,
      dayStartMs: DAY,
      records: [row(keys[1], 'e2'), row(keys[0], 'e1'), row(keys[0], 'e3', DAY + 5)],
    });
    expect(receipt.sequenceNumber).toBe(1);
    expect(receipt.recordCount).toBe(3);
    const files = [...f.store.objects.keys()].filter((p) => p.endsWith('.parquet'));
    expect(files).toHaveLength(1);
    expect(files[0]).toContain('/data/authrim-cold-');
    expect(new TextDecoder().decode(f.store.objects.get(files[0])?.bytes.subarray(0, 4))).toBe(
      'PAR1'
    );
    expect(f.catalog.metadata.refs?.[receipt.pin]?.type).toBe('tag');
  });

  it('is idempotent: replaying the same batch id does not commit twice', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(1);
    const input = {
      batchId: 'cold_a',
      fence: f.journal.activeFence,
      bucket,
      dayStartMs: DAY,
      records: [row(keys[0], 'e1')],
    };
    await f.writer.appendChunk(input);
    await f.writer.appendChunk(input);
    expect(f.catalog.commitCount).toBe(1);
  });

  it('refuses a row whose tenant belongs to a different bucket', async () => {
    const f = fixture();
    const { bucket } = await tenantsInOneBucket(1);
    let other = 't_other0';
    for (let i = 1; (await logArchiveTenantBucket(other)) === bucket; i += 1) other = `t_other${i}`;
    await expect(
      f.writer.appendChunk({
        batchId: 'cold_b',
        fence: f.journal.activeFence,
        bucket,
        dayStartMs: DAY,
        records: [row(other, 'e1')],
      })
    ).rejects.toThrow('scope mismatch');
    expect(f.catalog.commitCount).toBe(0);
  });

  it('refuses rows outside the chunk day, bad day starts and non-opaque tenant keys', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(1);
    const base = { fence: f.journal.activeFence, bucket };
    await expect(
      f.writer.appendChunk({
        ...base,
        batchId: 'cold_c',
        dayStartMs: DAY,
        records: [row(keys[0], 'e1', DAY + 86_400_000)],
      })
    ).rejects.toThrow('scope mismatch');
    await expect(
      f.writer.appendChunk({
        ...base,
        batchId: 'cold_d',
        dayStartMs: DAY + 1,
        records: [row(keys[0], 'e1')],
      })
    ).rejects.toThrow();
    await expect(
      f.writer.appendChunk({
        ...base,
        batchId: 'cold_e',
        dayStartMs: DAY,
        records: [row("t_x'; DROP", 'e1')],
      })
    ).rejects.toThrow('Invalid log archive tenant key');
    await expect(
      f.writer.appendChunk({
        ...base,
        bucket: 32,
        batchId: 'cold_f',
        dayStartMs: DAY,
        records: [row(keys[0], 'e1')],
      })
    ).rejects.toThrow();
  });

  it('refuses a repeated event in one chunk and a hot-shaped table', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(1);
    await expect(
      f.writer.appendChunk({
        batchId: 'cold_g',
        fence: f.journal.activeFence,
        bucket,
        dayStartMs: DAY,
        records: [row(keys[0], 'e1'), row(keys[0], 'e1')],
      })
    ).rejects.toThrow('Repeated event');
    const hot = new MemoryCatalog(); // default fixture metadata is the hot/scheduled shape
    const writer = new ColdIcebergWriter({
      catalog: hot,
      store: new MemoryStore(),
      journal: new MemoryJournal(),
      storageGeneration: 'new-generation',
      tableLocation: LOCATION,
    });
    await expect(
      writer.appendChunk({
        batchId: 'cold_h',
        fence: 'fence-1',
        bucket,
        dayStartMs: DAY,
        records: [row(keys[0], 'e1')],
      })
    ).rejects.toThrow();
    expect(hot.commitCount).toBe(0);
  });

  it('rejects a stale fence before writing anything', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(1);
    await expect(
      f.writer.appendChunk({
        batchId: 'cold_i',
        fence: 'stale',
        bucket,
        dayStartMs: DAY,
        records: [row(keys[0], 'e1')],
      })
    ).rejects.toThrow('stale fence');
    expect(f.store.objects.size).toBe(0);
  });

  it('writes rows sorted by tenant then time with the bucket column and a timestamp event_at', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(2);
    const [first, second] = [...keys].sort();
    await f.writer.appendChunk({
      batchId: 'cold_j',
      fence: f.journal.activeFence,
      bucket,
      dayStartMs: DAY,
      records: [row(second, 'b1', DAY + 10), row(first, 'a2', DAY + 20), row(first, 'a1', DAY + 5)],
    });
    const path = [...f.store.objects.keys()].find((p) => p.endsWith('.parquet')) ?? '';
    const bytes = f.store.objects.get(path)?.bytes ?? new Uint8Array();
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const rows = await parquetReadObjects({ file: buffer, compressors });
    expect(rows.map((r) => r.event_id as string)).toEqual(['a1', 'a2', 'b1']);
    expect(rows.every((r) => r.tenant_bucket === bucket)).toBe(true);
    expect(rows[0]?.event_at).toEqual(new Date(DAY + 5));
  });

  it('keeps the validated bucket even if the caller mutates its input while awaiting', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(1);
    const input = {
      batchId: 'cold_k',
      fence: f.journal.activeFence,
      bucket,
      dayStartMs: DAY,
      records: [row(keys[0], 'e1')],
    };
    const load = f.catalog.loadTable.bind(f.catalog);
    f.catalog.loadTable = async (): Promise<IcebergLoadedTable> => {
      input.bucket = 31 - bucket;
      return load();
    };
    await f.writer.appendChunk(input);
    expect(f.journal.entries.get('cold_k')?.tenantKey).toBe(`bucket-${bucket}`);
  });

  it('recovers from a lost commit response without a second commit', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(1);
    const input = {
      batchId: 'cold_l',
      fence: f.journal.activeFence,
      bucket,
      dayStartMs: DAY,
      records: [row(keys[0], 'e1')],
    };
    f.catalog.afterCommit = async () => {
      throw new IcebergCommitUnknownError('response lost');
    };
    const receipt = await f.writer.appendChunk(input);
    expect(receipt.sequenceNumber).toBe(1);
    await f.writer.appendChunk(input);
    expect(f.catalog.commitCount).toBe(1);
  });

  it('retries the same batch after an unaccepted unknown commit and after a CAS conflict', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(1);
    const input = {
      batchId: 'cold_m',
      fence: f.journal.activeFence,
      bucket,
      dayStartMs: DAY,
      records: [row(keys[0], 'e1')],
    };
    f.catalog.beforeCommit = async () => {
      f.catalog.beforeCommit = undefined;
      throw new IcebergCommitUnknownError('disconnected');
    };
    await expect(f.writer.appendChunk(input)).rejects.toThrow(IcebergCommitUnknownError);
    expect(f.catalog.commitCount).toBe(0);
    f.catalog.beforeCommit = async () => {
      f.catalog.beforeCommit = undefined;
      throw new IcebergCatalogConflictError('CAS conflict');
    };
    await f.writer.appendChunk(input);
    expect(f.catalog.commitCount).toBe(1);
  });

  it('replays identically when equal rows from two datasets arrive in another order', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(1);
    const a = record({
      tenant_key: keys[0],
      event_id: 'same',
      source_dataset: 'core.event_log',
      event_at: DAY + 1,
    });
    const b = record({
      tenant_key: keys[0],
      event_id: 'same',
      source_dataset: 'pii.pii_log',
      event_at: DAY + 1,
    });
    const base = { batchId: 'cold_o', fence: f.journal.activeFence, bucket, dayStartMs: DAY };
    f.catalog.afterCommit = async () => {
      f.catalog.afterCommit = undefined;
      throw new IcebergCommitUnknownError('response lost');
    };
    await f.writer.appendChunk({ ...base, records: [a, b] });
    await f.writer.appendChunk({ ...base, records: [b, a] });
    expect(f.catalog.commitCount).toBe(1);
  });

  it('refuses to commit when the default sort order changes between the check and the commit', async () => {
    const f = fixture();
    const { bucket, keys } = await tenantsInOneBucket(1);
    f.catalog.beforeCommit = async () => {
      f.catalog.beforeCommit = undefined;
      (f.catalog.metadata['sort-orders'] as unknown[]).push({ 'order-id': 2, fields: [] });
      (f.catalog.metadata as unknown as Record<string, unknown>)['default-sort-order-id'] = 2;
    };
    await expect(
      f.writer.appendChunk({
        batchId: 'cold_s',
        fence: f.journal.activeFence,
        bucket,
        dayStartMs: DAY,
        records: [row(keys[0], 'e1')],
      })
    ).rejects.toThrow();
    expect(f.catalog.commitCount).toBe(0);
  });

  it('computes the same fingerprint when specs and sort orders are returned in another order', async () => {
    const a = coldMetadata();
    const b = coldMetadata();
    const extra = { 'order-id': 0, fields: [] };
    (a['sort-orders'] as unknown[]).unshift(extra);
    (b['sort-orders'] as unknown[]).push(extra);
    const spec = { 'spec-id': 1, fields: [] };
    (a['partition-specs'] as unknown[]).push(spec);
    (b['partition-specs'] as unknown[]).unshift(spec);
    // b's default spec id still points at id 0 even though it is no longer first
    expect(await logArchiveColdFingerprint(a)).toBe(await logArchiveColdFingerprint(b));
  });
});
