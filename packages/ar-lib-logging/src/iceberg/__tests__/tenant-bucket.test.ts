import { describe, expect, it } from 'vitest';
import {
  LOG_ARCHIVE_COLD_FIELDS,
  LOG_ARCHIVE_TENANT_BUCKET_COUNT,
  isLogArchiveTenantKey,
  logArchiveTenantBucket,
} from '../tenant-bucket.js';
import { LOG_ARCHIVE_FIELDS } from '../schema.js';

describe('logArchiveTenantBucket', () => {
  it('is deterministic and inside the bucket range', async () => {
    const key = 't_AbCdEfGhIjKlMnOpQrStUvWxYz012345';
    const first = await logArchiveTenantBucket(key);
    expect(await logArchiveTenantBucket(key)).toBe(first);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(LOG_ARCHIVE_TENANT_BUCKET_COUNT);
  });

  it('is frozen to a known vector (changing it orphans cold data)', async () => {
    // Independent check: python hashlib.sha256(b"t_known"), first 4 bytes big-endian, % 32 == 30
    expect(await logArchiveTenantBucket('t_known')).toBe(30);
  });

  it('spreads random keys over all buckets without heavy skew', async () => {
    const counts = new Array<number>(LOG_ARCHIVE_TENANT_BUCKET_COUNT).fill(0);
    for (let i = 0; i < 6400; i += 1) {
      const bucket = await logArchiveTenantBucket(`t_${i.toString(36)}_tenant`);
      counts[bucket] = (counts[bucket] ?? 0) + 1;
    }
    expect(Math.min(...counts)).toBeGreaterThan(100);
    expect(Math.max(...counts)).toBeLessThan(320);
  });

  it('rejects values that are not opaque tenant keys', async () => {
    for (const bad of ['', 'tenant', "t_x'; DROP", 't_', 't_a b', `t_${'a'.repeat(65)}`]) {
      expect(isLogArchiveTenantKey(bad)).toBe(false);
      await expect(logArchiveTenantBucket(bad)).rejects.toThrow('Invalid log archive tenant key');
    }
  });
});

describe('cold schema', () => {
  it('extends the hot columns without renumbering and keeps ids unique', () => {
    const hot = LOG_ARCHIVE_COLD_FIELDS.slice(0, LOG_ARCHIVE_FIELDS.length);
    expect(hot.map(({ id, name, required }) => ({ id, name, required }))).toEqual(
      LOG_ARCHIVE_FIELDS.map(({ id, name, required }) => ({ id, name, required }))
    );
    // Only event_at changes type: Iceberg's day() transform needs a timestamp, not a long.
    const changed = hot.filter((f, i) => f.type !== LOG_ARCHIVE_FIELDS[i]?.type);
    expect(changed.map((f) => [f.name, f.type])).toEqual([['event_at', 'timestamptz']]);
    const ids = LOG_ARCHIVE_COLD_FIELDS.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(LOG_ARCHIVE_COLD_FIELDS.at(-1)).toMatchObject({ id: 21, name: 'tenant_bucket' });
  });
});
