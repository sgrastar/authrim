import { describe, expect, it } from 'vitest';
import { avroWrite } from 'icebird/avro';
import { avroMetadata } from 'icebird/src/avro/avro.metadata.js';
import { avroRead } from 'icebird/src/avro/avro.read.js';
import { ByteWriter } from 'hyparquet-writer/src/bytewriter.js';
import { inspectLogArchiveTable } from '../physical-schema.js';
import type { ArchiveManifestEntry } from '../manifest-scan.js';
import { readSnapshotPage, readSnapshotRecords } from '../reader.js';
import { ScheduledIcebergWriter } from '../writer.js';
import {
  LOCATION,
  MemoryCatalog,
  MemoryJournal,
  MemoryStore,
  pipelineMetadata,
  record,
} from './fixtures.js';

// Reproduces a live Pipeline file: logical bounds cover its ordinary IDs but omit a longer
// event that is present in the same Parquet file. No archived user data is copied into this fixture.
describe('Pipeline manifest metrics do not establish absence', () => {
  it.each([
    ['event_id', 'e-ordinary'],
    ['tenant_key', 'other-tenant'],
    ['source_dataset', 'core.event_log'],
  ] as const)('reads actual scoped rows despite incomplete %s bounds', async (field, bound) => {
    const catalog = new MemoryCatalog();
    catalog.metadata = pipelineMetadata(true);
    const store = new MemoryStore();
    const writer = new ScheduledIcebergWriter({
      catalog,
      store,
      journal: new MemoryJournal(),
      storageGeneration: 'new-generation',
      tableLocation: LOCATION,
    });
    const eventId = 'log_archive_probe_v1:00000000-0000-4000-8000-000000000001:1';
    const target = record({ event_id: eventId, source_dataset: 'runtime.admin_job_events' });
    await writer.appendBatch({
      batchId: 'mixed-provider-file',
      fence: 'fence-1',
      records: [
        target,
        record({ event_id: 'e-ordinary', source_dataset: 'runtime.admin_job_events' }),
      ],
    });
    await writer.appendBatch({
      batchId: 'other-tenant',
      fence: 'fence-1',
      records: [
        record({
          event_id: eventId,
          tenant_key: 'other-tenant',
          source_dataset: 'runtime.admin_job_events',
        }),
      ],
    });
    await writer.appendBatch({
      batchId: 'other-dataset',
      fence: 'fence-1',
      records: [record({ event_id: eventId, source_dataset: 'core.event_log' })],
    });
    const table = await catalog.loadTable();
    const fieldId = inspectLogArchiveTable(table.metadata, 'pipeline').fieldIds[field];
    // Rewrites one Avro OCF with mutated records, keeping its non-Avro metadata.
    const rewriteAvro = async (
      bytes: Uint8Array,
      mutate: (records: Record<string, unknown>[]) => void
    ): Promise<Uint8Array> => {
      const reader = {
        view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        offset: 0,
      };
      const { metadata, syncMarker } = avroMetadata(reader);
      const records = avroRead({ reader, metadata, syncMarker }) as Record<string, unknown>[];
      mutate(records);
      const output = new ByteWriter();
      const extra = Object.fromEntries(
        Object.entries(metadata)
          .filter(([key]) => !key.startsWith('avro.'))
          .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])
      );
      await avroWrite({
        writer: output,
        schema: metadata['avro.schema'] as Parameters<typeof avroWrite>[0]['schema'],
        records,
        metadata: extra,
      });
      return Uint8Array.from(output.getBytes());
    };
    const rewrittenLength = new Map<string, number>();
    for (const [path, saved] of store.objects) {
      if (!path.endsWith('-m0.avro')) continue;
      const bytes = await rewriteAvro(saved.bytes, (records) => {
        for (const entry of records as ArchiveManifestEntry[]) {
          entry.data_file.lower_bounds = [{ key: fieldId, value: new TextEncoder().encode(bound) }];
          entry.data_file.upper_bounds = [{ key: fieldId, value: new TextEncoder().encode(bound) }];
        }
      });
      store.objects.set(path, { ...saved, bytes });
      rewrittenLength.set(path, bytes.byteLength);
    }
    const rewritten = rewrittenLength.size;
    // Manifest lists advertise each manifest's length; the reader verifies it, so a fixture
    // that rewrites manifests in place must keep the lists consistent as a real commit would.
    for (const [path, saved] of store.objects) {
      if (!path.endsWith('.avro') || path.endsWith('-m0.avro')) continue;
      const bytes = await rewriteAvro(saved.bytes, (records) => {
        for (const manifest of records) {
          const length = rewrittenLength.get(String(manifest.manifest_path));
          if (length !== undefined) manifest.manifest_length = BigInt(length);
        }
      });
      store.objects.set(path, { ...saved, bytes });
    }
    expect(rewritten).toBe(3);
    const options = {
      table,
      store,
      tenantKey: 'tenant-test',
      sourceDatasets: ['runtime.admin_job_events'],
      eventIds: [eventId],
      nowMs: 1793000005000,
    };
    const all = await readSnapshotRecords(options);
    expect(all.records).toEqual([target]);
    const page = await readSnapshotPage({ ...options, pageSize: 1 });
    expect(page.records).toEqual([target]);
  });
});
