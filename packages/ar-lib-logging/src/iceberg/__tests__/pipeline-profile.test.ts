import { afterEach, describe, expect, it, vi } from 'vitest';
import { icebergManifests, splitManifestEntries } from 'icebird/src/manifest.js';
import {
  inspectLogArchiveTable,
  logArchivePhysicalFingerprint,
  assertLogArchivePhysicalFingerprint,
  assertLogArchiveTableLocations,
} from '../physical-schema.js';
import { ScheduledIcebergWriter } from '../writer.js';
import { readSnapshotPage, readSnapshotRecords } from '../reader.js';
import { IcebergLifecycle } from '../lifecycle.js';
import {
  LOCATION,
  pipelineMetadata,
  MemoryCatalog,
  MemoryJournal,
  MemoryStore,
  record,
} from './fixtures.js';

function fixture(first: boolean) {
  const catalog = new MemoryCatalog();
  catalog.metadata = pipelineMetadata(first);
  const store = new MemoryStore();
  const journal = new MemoryJournal();
  const writer = new ScheduledIcebergWriter({
    catalog,
    store,
    journal,
    storageGeneration: 'new-generation',
    tableLocation: LOCATION,
  });
  const lifecycle = new IcebergLifecycle({ catalog, store, tableLocation: LOCATION });
  const read = async () =>
    readSnapshotRecords({
      table: await catalog.loadTable(),
      store,
      tenantKey: 'tenant-test',
      sourceDatasets: ['core.event_log'],
      nowMs: 1793000005000,
    });
  return { catalog, store, writer, lifecycle, read };
}

describe('new Pipeline physical profile', () => {
  afterEach(() => vi.useRealTimers());
  it('skips data manifests committed before the requested bound on the same provider day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = fixture(true);
    vi.setSystemTime(1793000010000);
    await f.writer.appendBatch({
      batchId: 'earlier-commit',
      fence: 'fence-1',
      records: [record({ event_id: 'earlier' })],
    });
    const manifests = () => [...f.store.objects.keys()].filter((key) => key.endsWith('-m0.avro'));
    const earlier = manifests();
    expect(earlier).toHaveLength(1);
    vi.setSystemTime(1793000020000);
    await f.writer.appendBatch({
      batchId: 'later-commit',
      fence: 'fence-1',
      records: [record({ event_id: 'later' })],
    });
    const scan = async (dataManifestsAddedFrom?: number) => {
      const read = vi.spyOn(f.store, 'read');
      const found = await readSnapshotRecords({
        table: await f.catalog.loadTable(),
        store: f.store,
        tenantKey: 'tenant-test',
        sourceDatasets: ['core.event_log'],
        nowMs: 1793000005000,
        ...(dataManifestsAddedFrom === undefined ? {} : { dataManifestsAddedFrom }),
      });
      const paths = read.mock.calls.map(([path]) => path);
      read.mockRestore();
      return { ids: found.records.map((row) => row.event_id).sort(), paths };
    };
    const all = await scan();
    expect(all.ids).toEqual(['earlier', 'later']);
    expect(all.paths.some((path) => earlier.includes(path))).toBe(true);
    const bounded = await scan(1793000015000);
    expect(bounded.ids).toEqual(['later']);
    expect(bounded.paths.filter((path) => earlier.includes(path))).toEqual([]);
  });
  it('prunes files outside the window yet keeps edge and skewed rows (same result as an unpruned read)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = fixture(true);
    const DAY = 86_400_000;
    const margin = 10 * 60 * 1000;
    const from = 1793000000000 + 10 * DAY;
    const bound = from - margin;
    const write = async (id: string, at: number, ingested: number, commit: number) => {
      vi.setSystemTime(commit);
      await f.writer.appendBatch({
        batchId: id,
        fence: 'fence-1',
        records: [record({ event_id: id, event_at: at, ingested_at: ingested })],
      });
    };
    // Long before the window, other ingest day.
    await write('old', from - 5 * DAY, from - 5 * DAY, from - 5 * DAY);
    // Just before the window on the same day: not in the window, may be skipped or read.
    await write('before', from - 2 * margin, from - 2 * margin, from - 2 * margin);
    // In window, ingested a few minutes BEFORE event_at (clock skew), committed before from.
    await write('skewed', from + 1000, from - margin + 1000, from - margin + 2000);
    // Exactly at the window edge, ingested and committed later than the edge.
    await write('edge', from, from + 5000, from + 6000);
    await write('late', from + 3 * 3600_000, from + 3 * 3600_000, from + 3 * 3600_000 + 9000);
    const scan = async (extra: object) => {
      const read = vi.spyOn(f.store, 'read');
      const found = await readSnapshotRecords({
        table: await f.catalog.loadTable(),
        store: f.store,
        tenantKey: 'tenant-test',
        sourceDatasets: ['core.event_log'],
        nowMs: from + DAY,
        eventAtFrom: from,
        ...extra,
      });
      const count = read.mock.calls.length;
      const paths = read.mock.calls.map(([path]) => String(path));
      read.mockRestore();
      return { ids: found.records.map((row) => row.event_id).sort(), count, paths };
    };
    const full = await scan({});
    const pruned = await scan({ providerIngestedAtFrom: bound, dataManifestsAddedFrom: bound });
    expect(full.ids).toEqual(['edge', 'late', 'skewed']);
    expect(pruned.ids).toEqual(full.ids);
    expect(pruned.count).toBeLessThan(full.count);
    // A window much longer than the table history prunes nothing and still works.
    const wide = await readSnapshotRecords({
      table: await f.catalog.loadTable(),
      store: f.store,
      tenantKey: 'tenant-test',
      sourceDatasets: ['core.event_log'],
      nowMs: from + DAY,
      eventAtFrom: from - 30 * DAY,
      providerIngestedAtFrom: from - 30 * DAY - margin,
      dataManifestsAddedFrom: from - 30 * DAY - margin,
    });
    expect(wide.records.map((row) => row.event_id).sort()).toEqual([
      'before',
      'edge',
      'late',
      'old',
      'skewed',
    ]);
  });
  it('refuses to resume a public page cursor under the manifest commit bound', async () => {
    const f = fixture(true);
    await f.writer.appendBatch({ batchId: 'one', fence: 'fence-1', records: [record()] });
    const table = await f.catalog.loadTable();
    const options = {
      table,
      store: f.store,
      tenantKey: 'tenant-test',
      sourceDatasets: ['core.event_log'],
      nowMs: 1793000005000,
      dataManifestsAddedFrom: 0,
    };
    const first = await readSnapshotPage({ ...options, pageSize: 1 });
    const cursor = first.nextCursor ?? {
      version: 1 as const,
      tableUuid: String(table.metadata['table-uuid']),
      snapshotId: String(first.snapshotId),
      physicalFingerprint: 'unused',
      scopeDigest: 'unused',
      position: { manifest: 0, entry: 0, row: 0 },
    };
    await expect(readSnapshotPage({ ...options, cursor })).rejects.toThrow(
      'Archive manifest commit bound cannot resume a page cursor'
    );
  });
  it('accepts only the provider timestamp/day shape and pins actual IDs in its fingerprint', async () => {
    for (const first of [false, true])
      for (const type of ['timestamp', 'timestamptz'] as const) {
        const table = pipelineMetadata(first, type);
        const profile = inspectLogArchiveTable(table, 'pipeline');
        expect(profile.mode).toBe('pipeline');
        expect(profile.fieldIds.tenant_key).toBe(first ? 5 : 4);
        expect(profile.providerField?.id).toBe(first ? 1 : 21);
        await expect(
          assertLogArchivePhysicalFingerprint(table, await logArchivePhysicalFingerprint(table))
        ).resolves.toMatchObject({ mode: 'pipeline' });
        expect(() => inspectLogArchiveTable(table, 'scheduled')).toThrow('mode');
      }
    const first = pipelineMetadata(true);
    const end = pipelineMetadata(false);
    expect(await logArchivePhysicalFingerprint(first)).not.toBe(
      await logArchivePhysicalFingerprint(end)
    );
    first['partition-specs'][0].fields[0].transform = 'hour';
    expect(() => inspectLogArchiveTable(first)).toThrow('DAY');
    const extra = pipelineMetadata();
    extra.schemas[0].fields.push({
      id: 22,
      name: 'other_provider_column',
      type: 'string',
      required: false,
    });
    expect(() => inspectLogArchiveTable(extra)).toThrow('columns');
  });

  it('rejects cross-bucket or cross-table catalog object locations', () => {
    const table = {
      metadata: pipelineMetadata(),
      metadataLocation: LOCATION + '/metadata/current.metadata.json',
    };
    expect(() => assertLogArchiveTableLocations(table, 'authrim-test')).not.toThrow();
    expect(() => assertLogArchiveTableLocations(table, 'foreign-bucket')).toThrow('bucket');
    expect(() =>
      assertLogArchiveTableLocations(
        { ...table, metadataLocation: 's3://authrim-test/another-table/metadata/current.json' },
        'authrim-test'
      )
    ).toThrow('table');
  });

  it('writes day-partitioned files, applies position deletes and restores across provider ID placement', async () => {
    const f = fixture(true);
    const keep = record({ event_id: 'keep', ingested_at: 1793000001000 });
    const expired = record({
      event_id: 'expired',
      ingested_at: 1793000001000 + 86400000,
      expires_at: 1793000005000,
    });
    const receipt = await f.writer.appendBatch({
      batchId: 'partitioned',
      fence: 'fence-1',
      records: [keep, expired],
    });
    const rawResolver = {
      reader: async (path: string) => {
        const bytes = await f.store.read(path, 1024 * 1024);
        return {
          byteLength: bytes.byteLength,
          slice: (start: number, end?: number) =>
            Uint8Array.from(bytes.subarray(start, end)).buffer,
        };
      },
    };
    const groups = await icebergManifests({ metadata: f.catalog.metadata, resolver: rawResolver });
    const files = splitManifestEntries(groups).dataEntries;
    expect(files).toHaveLength(2);
    expect(
      new Set(files.map((entry) => String(entry.data_file.partition.__ingest_ts_day))).size
    ).toBe(2);
    const found = await f.read();
    expect(found.records).toEqual([keep]);
    expect(found.records[0]).not.toHaveProperty('__ingest_ts');
    const captured = await f.lifecycle.pinSnapshot('dr-pipeline', receipt.snapshotId);
    expect(
      await f.lifecycle.deleteExpiredRows({
        tenantKey: 'tenant-test',
        sourceDatasets: ['core.event_log'],
        nowMs: 1793000005000,
      })
    ).toBe(1);
    expect((await f.read()).records).toEqual([keep]);
    const target = fixture(false);
    await target.writer.appendBatch({
      batchId: 'restore',
      fence: 'fence-1',
      records: found.records,
    });
    expect((await target.read()).records).toEqual([keep]);
    expect(captured.metadata.refs?.['dr-pipeline']?.type).toBe('tag');
  });
});
