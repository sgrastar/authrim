import { describe, expect, it, vi } from 'vitest';
import { IcebergRestCatalog } from '../catalog.js';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
  inspectLogArchiveColdTable,
} from '../cold-schema.js';
import { LOG_ARCHIVE_COLD_FIELDS } from '../tenant-bucket.js';

interface ColdMeta {
  'sort-orders': { fields: { direction: string; 'source-id': number }[] }[];
  'default-sort-order-id': number;
  'format-version': number;
  schemas: { fields: { name: string; type: string; required: boolean }[] }[];
  'partition-specs': { fields: { transform: string }[] }[];
  properties: Record<string, string>;
  [key: string]: unknown;
}
interface CreateBody {
  'partition-spec': unknown;
  'write-order': unknown;
  schema: { fields: { id: number; name: string }[] };
  properties: Record<string, string>;
}

function coldMetadata(mutate?: (value: ColdMeta) => void): ColdMeta {
  const value: ColdMeta = {
    'format-version': 2,
    'table-uuid': '11111111-1111-4111-8111-111111111111',
    location: 's3://authrim-test/logs/cold',
    'last-sequence-number': 0,
    'last-updated-ms': 1,
    'last-column-id': 21,
    'current-schema-id': 0,
    schemas: [structuredClone(LOG_ARCHIVE_COLD_ICEBERG_SCHEMA)],
    'default-spec-id': 0,
    'partition-specs': [structuredClone(LOG_ARCHIVE_COLD_PARTITION_SPEC)],
    'last-partition-id': 1001,
    'default-sort-order-id': 1,
    'sort-orders': [structuredClone(LOG_ARCHIVE_COLD_WRITE_ORDER)],
    properties: {},
    snapshots: [],
  };
  mutate?.(value);
  return value;
}

describe('cold archive table shape', () => {
  it('accepts the exact cold shape', () => {
    expect(inspectLogArchiveColdTable(coldMetadata())).toBeTruthy();
  });

  it('partitions by identity(tenant_bucket) x day(event_at) on a timestamptz event_at', () => {
    expect(LOG_ARCHIVE_COLD_PARTITION_SPEC.fields.map((f) => [f.name, f.transform])).toEqual([
      ['tenant_bucket', 'identity'],
      ['event_day', 'day'],
    ]);
    const eventAt = LOG_ARCHIVE_COLD_FIELDS.find((f) => f.name === 'event_at');
    expect(eventAt?.type).toBe('timestamptz');
    expect(LOG_ARCHIVE_COLD_WRITE_ORDER.fields.map((f) => f['source-id'])).toEqual([4, 7]);
  });

  it.each([
    ['missing column', (v: ColdMeta) => v.schemas[0].fields.pop()],
    ['wrong type', (v: ColdMeta) => (v.schemas[0].fields[6].type = 'long')],
    ['wrong nullability', (v: ColdMeta) => (v.schemas[0].fields[3].required = false)],
    ['renamed column', (v: ColdMeta) => (v.schemas[0].fields[3].name = 'tenant')],
    ['no partitioning', (v: ColdMeta) => (v['partition-specs'][0].fields = [])],
    ['swapped partition order', (v: ColdMeta) => v['partition-specs'][0].fields.reverse()],
    [
      'bucket transform instead of identity',
      (v: ColdMeta) => (v['partition-specs'][0].fields[0].transform = 'bucket[32]'),
    ],
    [
      'hour instead of day',
      (v: ColdMeta) => (v['partition-specs'][0].fields[1].transform = 'hour'),
    ],
    [
      'default sort order id other than 1',
      (v: ColdMeta) => {
        const order = v['sort-orders'][0] as unknown as Record<string, number>;
        order['order-id'] = 2;
        v['default-sort-order-id'] = 2;
      },
    ],
    ['unsorted default order', (v: ColdMeta) => (v['default-sort-order-id'] = 0)],
    ['reversed sort', (v: ColdMeta) => v['sort-orders'][0]?.fields.reverse()],
    [
      'descending sort',
      (v: ColdMeta) => {
        const field = v['sort-orders'][0]?.fields[0];
        if (field) field.direction = 'desc';
      },
    ],
    ['fractional sequence number', (v: ColdMeta) => (v['last-sequence-number'] = 1.5)],
    ['unsafe sequence number', (v: ColdMeta) => (v['last-sequence-number'] = 2 ** 53)],
    ['v1 table', (v: ColdMeta) => (v['format-version'] = 1)],
  ])('refuses %s', (_label, mutate) => {
    expect(() => inspectLogArchiveColdTable(coldMetadata(mutate))).toThrow();
  });

  it('refuses a hot-shaped table through a cold catalog handle (and the reverse)', async () => {
    const request = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/config?')) return Response.json({});
      return Response.json({
        'metadata-location': 's3://authrim-test/logs/cold/metadata/00000.json',
        metadata: coldMetadata((v) => (v['partition-specs'][0].fields = [])),
      });
    });
    const base = {
      uri: 'https://catalog.example.test/iceberg',
      warehouse: 'warehouse-test',
      namespace: ['authrim', 'test'],
      table: 'cold',
      token: 'synthetic-test-token',
      fetch: request,
    };
    await expect(
      new IcebergRestCatalog({ ...base, tableKind: 'cold' }).loadTable()
    ).rejects.toThrow();
    // A valid cold table is not a valid hot/scheduled table.
    request.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/config?')) return Response.json({});
      return Response.json({
        'metadata-location': 's3://authrim-test/logs/cold/metadata/00000.json',
        metadata: coldMetadata(),
      });
    });
    await expect(new IcebergRestCatalog(base).loadTable()).rejects.toThrow();
    await expect(
      new IcebergRestCatalog({ ...base, tableKind: 'cold' }).loadTable()
    ).resolves.toBeTruthy();
  });

  it('creates the cold table with partition spec, write order and ownership properties', async () => {
    const bodies: CreateBody[] = [];
    const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/config?')) return Response.json({});
      if (init?.method === 'POST' && !url.endsWith('/namespaces')) {
        bodies.push(JSON.parse(init.body as string) as CreateBody);
        return Response.json({
          'metadata-location': 's3://authrim-test/logs/cold/metadata/00000.json',
          metadata: coldMetadata(
            (v) =>
              (v.properties = {
                'authrim.storage-generation': 'gen_1',
                'authrim.schema-digest': 'a'.repeat(64),
              })
          ),
        });
      }
      if (init?.method === 'POST') return Response.json({});
      return new Response('{}', { status: 404 });
    });
    const catalog = new IcebergRestCatalog({
      uri: 'https://catalog.example.test/iceberg',
      warehouse: 'warehouse-test',
      namespace: ['authrim', 'test'],
      table: 'cold',
      token: 'synthetic-test-token',
      tableKind: 'cold',
      fetch: request,
    });
    await catalog.prepareColdTable('gen_1', 'a'.repeat(64));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]['partition-spec']).toEqual(LOG_ARCHIVE_COLD_PARTITION_SPEC);
    expect(bodies[0]['write-order']).toEqual(LOG_ARCHIVE_COLD_WRITE_ORDER);
    expect(bodies[0].schema.fields.at(-1)).toMatchObject({ id: 21, name: 'tenant_bucket' });
    expect(bodies[0].properties['authrim.storage-generation']).toBe('gen_1');
  });

  it('refuses prepareScheduledTable on a cold handle before any request', async () => {
    const request = vi.fn(async () => Response.json({}));
    const catalog = new IcebergRestCatalog({
      uri: 'https://catalog.example.test/iceberg',
      warehouse: 'w',
      namespace: ['a'],
      table: 't',
      token: 'x',
      tableKind: 'cold',
      fetch: request,
    });
    await expect(catalog.prepareScheduledTable('gen_1', 'a'.repeat(64))).rejects.toThrow(
      'cold handle'
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses prepareColdTable on a non-cold handle', async () => {
    const catalog = new IcebergRestCatalog({
      uri: 'https://catalog.example.test/iceberg',
      warehouse: 'w',
      namespace: ['a'],
      table: 't',
      token: 'x',
    });
    await expect(catalog.prepareColdTable('gen_1', 'a'.repeat(64))).rejects.toThrow(
      'not a cold handle'
    );
  });
});
