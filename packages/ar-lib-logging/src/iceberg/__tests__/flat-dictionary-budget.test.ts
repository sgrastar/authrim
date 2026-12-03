import { describe, expect, it, vi } from 'vitest';
import { writeParquet } from 'icebird/src/write/parquet.js';
import { ByteWriter } from 'hyparquet-writer/src/bytewriter.js';
import { serializeTCompactProtocol } from 'hyparquet-writer/src/thrift.js';
import { decodeFlatPage } from '../flat-page.js';
import { readFlatFileWindow } from '../flat-reader.js';
import { inspectLogArchiveTable } from '../physical-schema.js';
import { safeReadResolver } from '../read-buffer.js';
import { metadata, MemoryStore, record } from './fixtures.js';

const PLAIN = 0;
const RLE = 3;
const RLE_DICTIONARY = 8;

function header(value: Record<string, unknown>): number[] {
  const writer = new ByteWriter();
  serializeTCompactProtocol(writer, value);
  return [...writer.getBytes()];
}
/** A PLAIN dictionary page of BYTE_ARRAY entries. */
function dictionaryPage(entries: string[]): Uint8Array {
  const payload: number[] = [];
  for (const entry of entries) {
    const bytes = new TextEncoder().encode(entry);
    payload.push(bytes.length & 255, (bytes.length >> 8) & 255, (bytes.length >> 16) & 255, 0);
    payload.push(...bytes);
  }
  return Uint8Array.from([
    ...header({
      field_1: 2,
      field_2: payload.length,
      field_3: payload.length,
      field_7: { field_1: entries.length, field_2: PLAIN },
    }),
    ...payload,
  ]);
}
/** A v1 RLE_DICTIONARY data page: `count` required values all pointing at `index`. */
function dictionaryDataPage(count: number, index: number): Uint8Array {
  const payload = [2, count << 1, index]; // bit width 2, one RLE run
  return Uint8Array.from([
    ...header({
      field_1: 0,
      field_2: payload.length,
      field_3: payload.length,
      field_5: { field_1: count, field_2: RLE_DICTIONARY, field_3: RLE, field_4: RLE },
    }),
    ...payload,
  ]);
}

describe('dictionary-encoded retained value budget', () => {
  it('charges dictionary text only for the rows a window keeps, not for every entry', () => {
    // The third entry is non-ASCII: text is charged per UTF-16 unit, not per UTF-8 byte.
    const entries = ['a'.repeat(1000), 'b'.repeat(1000), 'あ😀'.repeat(500)];
    let retained = 0;
    const reserve = (bytes: number) => {
      retained += bytes;
    };
    const column = { type: 'BYTE_ARRAY', optional: false };
    const dictionary = decodeFlatPage({
      page: dictionaryPage(entries),
      codec: 'UNCOMPRESSED',
      column,
      rowStart: 0,
      rowEnd: 0,
      reserve,
    });
    expect(dictionary.dictionary).toEqual(entries);
    // Dictionary decoding charges only the three slots, none of the entry text.
    expect(retained).toBe(3 * 32);
    const page = decodeFlatPage({
      page: dictionaryDataPage(16, 2),
      codec: 'UNCOMPRESSED',
      column,
      rowStart: 4,
      rowEnd: 5,
      dictionary: dictionary.dictionary,
      reserve,
    });
    expect(page.values).toEqual([entries[2]]);
    // One kept row: its slot plus its text (two bytes per UTF-16 unit: 500 × 3 units).
    expect(entries[2].length).toBe(1500);
    expect(retained).toBe(3 * 32 + 32 + 1500 * 2);
  });

  it('keeps a few rows of a dictionary-encoded ciphertext column without charging the file', async () => {
    const table = metadata();
    const store = new MemoryStore();
    // Two distinct 20 KiB ciphertexts repeated across the file make the writer
    // dictionary-encode the column, as the provider's compaction output does.
    const texts = ['x'.repeat(20 * 1024), 'y'.repeat(20 * 1024)];
    const rows = 16;
    const records = Array.from({ length: rows }, (_, index) => ({
      ...record({
        event_id: `event-${index}`,
        tenant_key: index % 2 ? 'tenant-b' : 'tenant-a',
        detail_ciphertext: texts[index % 2],
      }),
      event_at: 1793000000000n,
      ingested_at: 1793000001000n,
      expires_at: null,
    }));
    const output = new ByteWriter();
    await writeParquet({ writer: output, schema: table.schemas[0], records, codec: 'SNAPPY' });
    store.objects.set('mixed.parquet', {
      bytes: Uint8Array.from(output.getBytes()),
      identity: 'f',
    });
    const file = await safeReadResolver({
      store,
      maxFiles: 2,
      maxBytes: 8 * 1024 * 1024,
      maxFileBytes: 4 * 1024 * 1024,
      maxRows: 100_000,
      deadline: Date.now() + 60_000,
      filters: new Map(),
    }).openParquet('mixed.parquet');
    const ciphertext = file.metadata.row_groups[0].columns.find(
      (column) => column.meta_data?.path_in_schema[0] === 'detail_ciphertext'
    );
    expect(ciphertext?.meta_data?.encodings).toContain('RLE_DICTIONARY');
    const reserved = vi.spyOn(file, 'reserveValues');
    const profile = inspectLogArchiveTable(table);
    // readPage's shape: select tenant-b's rows, then read each run of rows.
    const selected = await readFlatFileWindow({
      file,
      profile,
      rowStart: 0,
      rowEnd: rows,
      select: {
        field: 'tenant_key',
        maxMatches: 128,
        matches: (value) =>
          typeof value === 'string'
            ? value === 'tenant-b'
            : value instanceof Uint8Array && new TextDecoder().decode(value) === 'tenant-b',
      },
    });
    expect(selected.rows.map((row) => Number(row.position))).toEqual([1, 3, 5, 7, 9, 11, 13, 15]);
    let kept = 0;
    for (const row of selected.rows) {
      const window = await readFlatFileWindow({
        file,
        profile,
        rowStart: Number(row.position),
        rowEnd: Number(row.position) + 1,
      });
      expect(window.rows).toHaveLength(1);
      expect(window.rows[0].values.detail_ciphertext).toBe(texts[1]);
      kept += texts[1].length * 2;
    }
    const total = reserved.mock.calls.reduce((sum, [amount]) => sum + amount, 0);
    // Eight single-row windows each decode the 40 KiB dictionary again; before
    // the fix every decode charged the whole dictionary (8 × 80 KiB = 640 KiB),
    // far above the 320 KiB of text these windows actually keep.
    expect(total).toBeGreaterThanOrEqual(kept);
    expect(total).toBeLessThan(kept + 64 * 1024);
  });
});
