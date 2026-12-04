import { describe, expect, it, vi } from 'vitest';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
} from '../cold-schema.js';
import type { IcebergTableMetadata } from '../types.js';
import { LOCATION } from './fixtures.js';

const entry = (content: number, partition: Record<string, unknown>) => ({
  status: 1,
  data_file: {
    content,
    file_format: 'PARQUET',
    file_path: 'd',
    partition,
    file_size_in_bytes: 1n,
    record_count: 1n,
  },
});
let mocked: unknown[] = [];
const ok = {
  manifest_path: 'm',
  added_files_count: 1,
  existing_files_count: 0,
  deleted_files_count: 0,
};
let listed: Record<string, unknown>[] = [ok];
const snapshot: Record<string, unknown> = { 'manifest-list': 'ml' };
const listCalls = vi.fn();
const fetchEntries = vi.fn(async () => mocked);
vi.mock('icebird/src/manifest.js', () => ({
  icebergManifestList: vi.fn(async () => {
    listCalls();
    return { snapshot, manifests: listed };
  }),
  fetchManifestEntries: (...args: unknown[]) =>
    (fetchEntries as (...a: unknown[]) => unknown)(...args),
}));

const { listColdDataFiles } = await import('../cold-planner.js');

function table(): IcebergTableMetadata {
  return {
    'format-version': 2,
    'table-uuid': 'cc2d8f7a-861e-4b6e-9df1-48faea8ae806',
    location: LOCATION,
    'last-sequence-number': 1,
    'last-updated-ms': 1,
    'last-column-id': 21,
    'current-schema-id': 0,
    'current-snapshot-id': 5,
    snapshots: [{ 'snapshot-id': 5, 'manifest-list': 'ml' }],
    schemas: [structuredClone(LOG_ARCHIVE_COLD_ICEBERG_SCHEMA)],
    'default-spec-id': 0,
    'partition-specs': [structuredClone(LOG_ARCHIVE_COLD_PARTITION_SPEC)],
    'last-partition-id': 1001,
    'sort-orders': [structuredClone(LOG_ARCHIVE_COLD_WRITE_ORDER)],
    'default-sort-order-id': 1,
  } as unknown as IcebergTableMetadata;
}

describe('listColdDataFiles', () => {
  it('refuses an oversized table from the manifest list, before decoding any manifest', async () => {
    listed = [
      {
        manifest_path: 'a',
        added_files_count: 1,
        existing_files_count: 0,
        deleted_files_count: 19_999,
      },
      { manifest_path: 'b', added_files_count: 0, existing_files_count: 0, deleted_files_count: 5 },
    ];
    fetchEntries.mockClear();
    await expect(listColdDataFiles({ metadata: table(), resolver: {} as never })).rejects.toThrow(
      'budget'
    );
    expect(fetchEntries).not.toHaveBeenCalled();
    listed = [ok];
  });

  it('refuses what it cannot bound: a missing count, or inline manifests without a list', async () => {
    listed = [{ manifest_path: 'a', added_files_count: 1, existing_files_count: 0 }];
    await expect(listColdDataFiles({ metadata: table(), resolver: {} as never })).rejects.toThrow(
      'file counts'
    );
    listed = [ok];
    // Inline manifests are decoded by the library while listing: refuse before calling it.
    const inline = table();
    (inline as unknown as { snapshots: unknown[] }).snapshots = [{ 'snapshot-id': 5 }];
    listCalls.mockClear();
    await expect(listColdDataFiles({ metadata: inline, resolver: {} as never })).rejects.toThrow(
      'manifest list'
    );
    expect(listCalls).not.toHaveBeenCalled();
  });

  it('refuses a cold table that carries delete files', async () => {
    mocked = [entry(1, { tenant_bucket: 1, event_day: 20_000 })];
    await expect(listColdDataFiles({ metadata: table(), resolver: {} as never })).rejects.toThrow(
      'delete files'
    );
  });

  it('reads the day partition as days since the epoch, whether an integer or a Date', async () => {
    mocked = [
      entry(0, { tenant_bucket: 1, event_day: 20_000 }),
      entry(0, { tenant_bucket: 2, event_day: new Date(20_001 * 86_400_000) }),
    ];
    const files = await listColdDataFiles({ metadata: table(), resolver: {} as never });
    expect(files.map((f) => f.dayStartMs)).toEqual([20_000 * 86_400_000, 20_001 * 86_400_000]);
  });
});
