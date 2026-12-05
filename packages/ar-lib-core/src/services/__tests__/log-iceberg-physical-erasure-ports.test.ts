import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { icebergFixture } from './log-iceberg-test-fixture';
import { logIcebergDigest } from '../log-iceberg-store';
import {
  createLogIcebergPhysicalErasurePort,
  createLogIcebergPhysicalRemovalPorts,
  createLogIcebergPhysicalRetentionPort,
} from '../log-iceberg-physical-erasure';

/**
 * The production ports wrap an R2 bucket. They must refuse any path outside the table, write
 * tombstones conditionally, and translate listings back into catalog URIs.
 */
const catalogHolder = vi.hoisted(() => ({ catalog: undefined, access: [] as string[] }));
vi.mock('../log-iceberg-catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../log-iceberg-catalog')>();
  return {
    ...actual,
    createLogIcebergCatalog: (_env: unknown, _config: unknown, access: string) => {
      catalogHolder.access.push(access);
      return catalogHolder.catalog;
    },
  };
});

interface PutCall {
  key: string;
  body: Uint8Array;
  options: { onlyIf?: Record<string, unknown>; customMetadata?: Record<string, string> };
}

describe('physical removal ports over R2', () => {
  let f: Awaited<ReturnType<typeof icebergFixture>>;
  let objects: Map<string, { size: number; etag: string; customMetadata?: Record<string, string> }>;
  let puts: PutCall[];
  let deletes: string[];
  let listCalls: Array<Record<string, unknown>>;
  let listing: { objects: Array<{ key: string }>; truncated: boolean; cursor?: string };
  let env: Parameters<typeof createLogIcebergPhysicalRemovalPorts>[0];
  let base: string;

  beforeEach(async () => {
    f = await icebergFixture();
    catalogHolder.catalog = f.catalog;
    catalogHolder.access = [];
    objects = new Map();
    puts = [];
    deletes = [];
    listCalls = [];
    listing = { objects: [], truncated: false };
    base = f.catalog.metadata.location.replace(/\/$/, '');
    const bucket = {
      head: async (key: string) => objects.get(key) ?? null,
      delete: async (key: string) => {
        deletes.push(key);
      },
      put: async (key: string, body: Uint8Array, options: PutCall['options']) => {
        puts.push({ key, body, options });
      },
      list: async (options: Record<string, unknown>) => {
        listCalls.push(options);
        return listing;
      },
    };
    env = {
      DB_ADMIN: f.adapter,
      LOG_ARCHIVE: bucket,
      LOG_ARCHIVE_CATALOG_WRITE_TOKEN: 'write',
    } as never;
  });
  afterEach(() => f.db.close());

  const keyOf = (path: string) => new URL(path).pathname.slice(1);

  it('needs both the admin database and the archive bucket', () => {
    expect(() =>
      createLogIcebergPhysicalRemovalPorts({ ...env, DB_ADMIN: undefined }, f.config)
    ).toThrow('log_iceberg_gc_storage_unavailable');
    expect(() =>
      createLogIcebergPhysicalRemovalPorts({ ...env, LOG_ARCHIVE: undefined }, f.config)
    ).toThrow('log_iceberg_gc_storage_unavailable');
    expect(() => createLogIcebergPhysicalRemovalPorts(env, f.config)).not.toThrow();
  });

  it('requires a remote table configuration', () => {
    expect(() =>
      createLogIcebergPhysicalRemovalPorts(env, { ...f.config, localStagingOnly: true } as never)
    ).toThrow('log_iceberg_local_cold_archive_not_connected');
  });

  it('exposes the admin database and a write catalog', () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    expect(ports.admin).toBe(f.adapter);
    expect(ports.catalog).toBe(f.catalog);
    expect(catalogHolder.access).toEqual(['write']);
  });

  it('builds an object store bound to the loaded table location', async () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    const table = await f.catalog.loadTable();
    const store = ports.store(table) as unknown as { objectKey(path: string): string };
    const path = `${base}/data/x.parquet`;
    expect(store.objectKey(path)).toBe(keyOf(path));
    expect(() => store.objectKey('s3://other/data/x.parquet')).toThrow();
  });

  it('reads object heads by key and rejects paths outside the table', async () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    const path = `${base}/data/a.parquet`;
    const head = { size: 3, etag: 'e', customMetadata: { a: 'b' } };
    objects.set(keyOf(path), head);
    expect(await ports.objects.head(path)).toBe(head);
    expect(await ports.objects.head(`${base}/data/missing.parquet`)).toBeNull();
    for (const bad of [
      `${base}/../x`,
      `${base}x/data/a`,
      `s3://other-bucket/${keyOf(path)}`,
      `${base}/data/a?x=1`,
      `${base}/data/a%2e`,
      `${base}/data/a#x`,
      `${base}//a`,
      `${base}/./a`,
      `${base}/data/${'a'.repeat(2048)}`,
      'not a url',
    ])
      await expect(ports.objects.head(bad)).rejects.toThrow();
  });

  it('only accepts paths in the table bucket', async () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    const host = new URL(base).hostname;
    expect(host).toBe(f.config.bucket);
    await expect(
      ports.objects.head(`https://${host}/${new URL(base).pathname.slice(1)}/data/a`)
    ).rejects.toThrow('log_iceberg_gc_path_invalid');
    await expect(ports.objects.head(`${base.replace(host, 'elsewhere')}/data/a`)).rejects.toThrow();
  });

  it('refuses to operate on a table that no longer matches its configuration', async () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    (f.catalog.metadata as Record<string, unknown>)['table-uuid'] = 'someone-else';
    await expect(ports.objects.head(`${base}/data/a`)).rejects.toThrow(
      'log_iceberg_table_identity_changed'
    );
    await expect(ports.objects.delete(`${base}/data/a`)).rejects.toThrow();
    expect(deletes).toEqual([]);
  });

  it('loads the table once and reuses it for later paths', async () => {
    const original = f.catalog.loadTable.bind(f.catalog);
    let loads = 0;
    f.catalog.loadTable = async () => {
      loads++;
      return original();
    };
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    await ports.objects.head(`${base}/data/a`);
    await ports.objects.head(`${base}/data/b`);
    await ports.objects.delete(`${base}/data/c`);
    expect(loads).toBe(1);
  });

  it('deletes by the keyed path', async () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    const path = `${base}/data/gone.parquet`;
    await ports.objects.delete(path);
    expect(deletes).toEqual([keyOf(path)]);
    await expect(ports.objects.delete(`${base}/../escape`)).rejects.toThrow();
    expect(deletes).toHaveLength(1);
  });

  it('writes an empty tombstone only if the object still has the expected etag', async () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    const path = `${base}/data/tomb.parquet`;
    await ports.objects.markErased(path, 'etag-1');
    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(keyOf(path));
    expect(puts[0].body).toEqual(new Uint8Array(0));
    expect(puts[0].body.byteLength).toBe(0);
    expect(puts[0].options.onlyIf).toEqual({ etagMatches: 'etag-1' });
    expect(puts[0].options.customMetadata).toEqual({
      authrim_iceberg_gc_erased: '1',
      authrim_artifact_digest: await logIcebergDigest(path),
    });
  });

  it('writes a tombstone for a missing object only if nothing exists there', async () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    const path = `${base}/data/orphan.parquet`;
    await ports.objects.markErased(path, null);
    expect(puts[0].options.onlyIf).toEqual({ etagDoesNotMatch: '*' });
    await ports.objects.markErased(path, '');
    expect(puts[1].options.onlyIf).toEqual({ etagDoesNotMatch: '*' });
    await expect(ports.objects.markErased(`${base}/data/%2e`, 'e')).rejects.toThrow();
    expect(puts).toHaveLength(2);
  });

  it('lists a prefix in pages of 32 and maps keys back to catalog URIs', async () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    const prefix = `${base}/data/authrim-`;
    listing = {
      objects: [{ key: `${keyOf(prefix)}a.parquet` }, { key: `${keyOf(prefix)}b.parquet` }],
      truncated: false,
    };
    const page = await ports.objects.list(prefix);
    expect(listCalls).toEqual([{ prefix: keyOf(prefix), cursor: undefined, limit: 32 }]);
    const host = new URL(base).hostname;
    expect(page).toEqual({
      paths: [`s3://${host}/${keyOf(prefix)}a.parquet`, `s3://${host}/${keyOf(prefix)}b.parquet`],
    });
    expect(page).not.toHaveProperty('cursor');
  });

  it('passes the cursor through and only reports one when the listing is truncated', async () => {
    const ports = createLogIcebergPhysicalRemovalPorts(env, f.config);
    const prefix = `${base}/metadata/authrim-`;
    listing = {
      objects: [{ key: `${keyOf(prefix)}m.avro` }],
      truncated: true,
      cursor: 'next-page',
    };
    const page = await ports.objects.list(prefix, 'prev-page');
    expect(listCalls[0]).toEqual({ prefix: keyOf(prefix), cursor: 'prev-page', limit: 32 });
    expect(page.cursor).toBe('next-page');
    await expect(ports.objects.list(`${base}/../x`)).rejects.toThrow();
  });

  it('builds subject and retention ports from the same removal ports', async () => {
    const subject = createLogIcebergPhysicalErasurePort(env, f.config);
    const retention = createLogIcebergPhysicalRetentionPort(env, f.config);
    expect(typeof subject.step).toBe('function');
    expect(typeof retention.step).toBe('function');
    await expect(
      subject.step(
        { config: { ...f.config, tableUuid: 'other' }, leaseToken: 'x' } as never,
        async () => undefined
      )
    ).rejects.toThrow('log_iceberg_gc_scope_invalid');
    await expect(async () =>
      retention.step(
        {
          config: f.config,
          leaseToken: 'x',
          retentionId: 'r',
          sourceDataset: 'BAD',
          cutoff: 1,
        } as never,
        async () => undefined
      )
    ).rejects.toThrow('log_iceberg_gc_retention_scope_invalid');
  });
});
