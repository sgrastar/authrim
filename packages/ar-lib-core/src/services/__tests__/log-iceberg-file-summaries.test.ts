import { describe, expect, it } from 'vitest';
import {
  createLogIcebergFileSummaryStore,
  LOG_ICEBERG_FILE_SUMMARY_TTL_SECONDS,
} from '../log-iceberg-file-summaries';

const KEY = '33'.repeat(32);

function fakeKv() {
  const data = new Map<string, string>();
  const puts: { key: string; ttl?: number }[] = [];
  const kv = {
    async get(key: string) {
      const v = data.get(key);
      return v === undefined ? null : (JSON.parse(v) as unknown);
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      data.set(key, value);
      puts.push({ key, ttl: opts?.expirationTtl });
    },
  };
  return { kv: kv as unknown as KVNamespace, data, puts };
}

describe('createLogIcebergFileSummaryStore', () => {
  it('stores only the summary under a hashed key with a short TTL and reads it back', async () => {
    const { kv, data, puts } = fakeKv();
    const store = createLogIcebergFileSummaryStore(kv, KEY);
    const key = JSON.stringify([
      's3://bucket/data/file-1.parquet',
      10,
      5,
      'tenant-key',
      'core.event_log',
    ]);
    await store.put(new Map([[key, { minEventAt: 1000, rows: 5 }]]));
    expect(puts[0].ttl).toBe(LOG_ICEBERG_FILE_SUMMARY_TTL_SECONDS);
    expect(puts[0].key).toMatch(/^log-archive:file-summary:v1:[0-9a-f]{64}$/);
    expect(puts[0].key).not.toContain('file-1');
    const saved = JSON.parse([...data.values()][0]) as Record<string, unknown>;
    expect(saved).toMatchObject({ minEventAt: 1000, rows: 5 });
    expect(Object.keys(saved).sort()).toEqual(['mac', 'minEventAt', 'rows']);
    expect((await store.get([key])).get(key)).toEqual({ minEventAt: 1000, rows: 5 });
    expect((await store.get(['other'])).size).toBe(0);
  });

  it('drops entries that were edited, moved to another key, or never signed', async () => {
    const { kv, data, puts } = fakeKv();
    const store = createLogIcebergFileSummaryStore(kv, KEY);
    const a = JSON.stringify(['a', 1, 1, 't', 'd']);
    const b = JSON.stringify(['b', 1, 1, 't', 'd']);
    await store.put(
      new Map([
        [a, { minEventAt: 100, rows: 1 }],
        [b, { minEventAt: 200, rows: 1 }],
      ])
    );
    // put() writes the entries concurrently, so the order of `puts` is not a's then b's: find
    // each key by the value stored under it.
    const keyOf = (minEventAt: number) =>
      puts
        .map((p) => p.key)
        .find(
          (k) =>
            (JSON.parse(data.get(k) ?? '{}') as { minEventAt?: number }).minEventAt === minEventAt
        ) ?? '';
    const kA = keyOf(100);
    const kB = keyOf(200);
    // Edited value (a later minimum would hide rows), same MAC.
    data.set(kA, JSON.stringify({ ...JSON.parse(data.get(kA) ?? '{}'), minEventAt: 300 }));
    expect((await store.get([a])).size).toBe(0);
    // Another key's signed entry copied under this key.
    data.set(kA, data.get(kB) ?? '');
    expect((await store.get([a])).size).toBe(0);
    // Unsigned or a different signing key.
    data.set(kA, JSON.stringify({ minEventAt: 100, rows: 1 }));
    expect((await store.get([a])).size).toBe(0);
    const other = createLogIcebergFileSummaryStore(kv, '44'.repeat(32));
    expect((await other.get([b])).size).toBe(0);
    expect((await store.get([b])).get(b)).toEqual({ minEventAt: 200, rows: 1 });
  });
});
