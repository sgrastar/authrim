import { describe, expect, it } from 'vitest';
import { readSnapshotRecords, readSnapshotPage } from '../reader.js';
import { WHOLE_OBJECT_READ_BYTES } from '../read-buffer.js';
import { readerFixture, NOW_MS } from './reader-mutation-harness.js';
import { record } from './fixtures.js';

const T = 1793000000000;
const ACTIONS = ['signin', 'signout', 'consent', 'revoke'];
const body = (i: number) =>
  Array.from({ length: 700 }, (_, j) => ((i * 2654435761 + j * 40503) >>> 0).toString(36)).join('');

async function populated(rows = 400) {
  const f = readerFixture();
  await f.append(
    'main',
    Array.from({ length: rows }, (_, i) =>
      record({
        event_id: `e${String(i).padStart(4, '0')}`,
        event_at: T + i,
        subject_id: i < 3 ? 'rare' : `s${i % 20}`,
        action: ACTIONS[i % 4],
        result: i % 7 === 0 ? 'failure' : 'success',
        detail_ciphertext: body(i),
      })
    )
  );
  return f;
}

/** Reads through ranges so the bytes a read asks the store for can be counted. */
function metered(f: Awaited<ReturnType<typeof populated>>) {
  const stats = { bytes: 0, requests: 0 };
  const store = {
    read: async (path: string, max: number) => {
      const bytes = await f.store.read(path, max);
      if (path.endsWith('.parquet')) {
        stats.requests++;
        stats.bytes += bytes.byteLength;
      }
      return bytes;
    },
    putImmutable: f.store.putImmutable.bind(f.store),
    size: async (path: string) => f.store.objects.get(path)?.bytes.byteLength ?? 0,
    readRange: async (path: string, offset: number, length: number) => {
      stats.requests++;
      stats.bytes += length;
      const bytes = f.store.objects.get(path)?.bytes;
      if (!bytes) throw new Error('missing');
      return bytes.slice(offset, offset + length);
    },
  };
  return { store, stats };
}

const ids = (rows: Array<{ event_id: string }>) => rows.map((row) => row.event_id).sort();

describe('equality filters on plaintext columns', () => {
  it('returns exactly the rows a full read plus the same filter returns', async () => {
    const f = await populated();
    const all = (await f.read()).records;
    const cases: Record<string, string[]>[] = [
      { action: ['signin'] },
      { subject_id: ['s3', 's4'] },
      { result: ['failure'] },
      { subject_id: ['s3'], action: ['revoke'] },
      { action: ['signin', 'revoke'], result: ['failure'], subject_id: ['s0', 's8', 's9'] },
      { severity: ['never'] },
    ];
    for (const equals of cases) {
      const filters = Object.entries(equals);
      const expected = all.filter((row) =>
        filters.every(([key, values]) =>
          values.includes((row as unknown as Record<string, string>)[key])
        )
      );
      const found = (await f.read({ equals })).records;
      expect(ids(found), JSON.stringify(equals)).toEqual(ids(expected));
    }
  });

  it('pages through a filtered scan to the same rows', async () => {
    const f = await populated();
    const equals = { subject_id: ['s3', 's4'], result: ['success'] };
    const expected = (await f.read({ equals })).records;
    const seen: string[] = [];
    let cursor;
    for (let i = 0; i < 60; i++) {
      const page = await readSnapshotPage(await f.scope({ equals, pageSize: 7, cursor }));
      seen.push(...page.records.map((row) => row.event_id));
      if (page.complete) break;
      cursor = page.nextCursor;
    }
    expect(seen.sort()).toEqual(ids(expected));
    expect(seen.length).toBeGreaterThan(7);
  }, 30_000);

  it('reads clearly fewer bytes than an unfiltered read when few rows match', async () => {
    const f = await populated();
    // Above the whole-object threshold a file is read by column ranges, which is what lets the
    // two-stage read save bytes; the fixture must stay above it for this test to mean anything.
    const sizes = [...f.store.objects]
      .filter(([path]) => path.endsWith('.parquet'))
      .map(([, object]) => object.bytes.byteLength);
    expect(Math.min(...sizes)).toBeGreaterThan(WHOLE_OBJECT_READ_BYTES);
    const unfiltered = metered(f);
    await readSnapshotRecords({ ...(await f.scope()), store: unfiltered.store });
    const filtered = metered(f);
    const result = await readSnapshotRecords({
      ...(await f.scope({ equals: { subject_id: ['rare'], action: ['signout'] } })),
      store: filtered.store,
    });
    expect(result.records.length).toBeGreaterThan(0);
    expect(filtered.stats.bytes).toBeLessThan(unfiltered.stats.bytes * 0.8);
  });

  it('reads a file under the whole-object threshold in one request whatever the filters', async () => {
    const f = await populated(20);
    const sizes = [...f.store.objects]
      .filter(([path]) => path.endsWith('.parquet'))
      .map(([, object]) => object.bytes.byteLength);
    expect(Math.max(...sizes)).toBeLessThan(WHOLE_OBJECT_READ_BYTES);
    const a = metered(f);
    await readSnapshotRecords({ ...(await f.scope()), store: a.store });
    const b = metered(f);
    await readSnapshotRecords({
      ...(await f.scope({ equals: { subject_id: ['s3'] } })),
      store: b.store,
    });
    expect(b.stats).toEqual(a.stats);
  });

  it('does not decrypt-read a run when another filter column rejects every row', async () => {
    const f = await populated();
    // s3 rows are i = 3, 23, 43, ...: i % 4 === 3 always, so 'signin' (i % 4 === 0) never matches.
    const baseline = metered(f);
    await readSnapshotRecords({
      ...(await f.scope({ equals: { subject_id: ['s3'] } })),
      store: baseline.store,
    });
    const none = metered(f);
    const result = await readSnapshotRecords({
      ...(await f.scope({ equals: { subject_id: ['s3'], action: ['signin'] } })),
      store: none.store,
    });
    expect(result.records).toEqual([]);
    expect(none.stats.bytes).toBeLessThan(baseline.stats.bytes);
  });

  it('does not exhaust the page budget when matches are scattered across many files', async () => {
    const f = readerFixture();
    for (let file = 0; file < 3; file++)
      await f.append(
        `batch-${file}`,
        Array.from({ length: 1000 }, (_, i) =>
          record({
            event_id: `f${file}-${String(i).padStart(4, '0')}`,
            event_at: T + file * 10_000 + i,
            action: i % 2 ? 'a' : 'b',
          })
        )
      );
    expect((await f.read()).records).toHaveLength(3000);
    expect((await f.read({ equals: { action: ['a'] } })).records).toHaveLength(1500);
    expect((await f.read({ equals: { action: ['a'], result: ['success'] } })).records).toHaveLength(
      1500
    );
  });

  it('does not decode other tenants rows that match the filter', async () => {
    // The writer keeps one tenant per file, so the other tenant's rows sit in their own files;
    // the tenant check still has to come before any ciphertext is decoded.
    const f = readerFixture();
    const big = 'y'.repeat(3000);
    for (let file = 0; file < 2; file++)
      await f.append(
        `other-${file}`,
        Array.from({ length: 1000 }, (_, i) =>
          record({
            event_id: `o${file}-${i}`,
            event_at: T + file * 10_000 + i,
            tenant_key: 'other-tenant',
            detail_ciphertext: big,
          })
        )
      );
    await f.append('mine', [record({ event_id: 'mine-1', event_at: T })]);
    expect(ids((await f.read({ equals: { action: ['signin'] } })).records)).toEqual(['mine-1']);
  });

  it('does not charge the filter probe against the retained value budget', async () => {
    const f = readerFixture();
    for (let file = 0; file < 8; file++)
      await f.append(
        `many-${file}`,
        Array.from({ length: 940 }, (_, i) =>
          record({
            event_id: `p${file}-${String(i).padStart(3, '0')}`,
            event_at: T + file * 10_000 + i,
          })
        )
      );
    const all = (await f.read()).records;
    expect(all).toHaveLength(7520);
    const filtered = (await f.read({ equals: { action: ['signin'], result: ['success'] } }))
      .records;
    expect(filtered).toHaveLength(7520);
  });

  it('reads a run with any passing row as a whole, and reads many scattered passing rows', async () => {
    const f = readerFixture();
    await f.append(
      'dense',
      Array.from({ length: 1000 }, (_, i) =>
        record({
          event_id: `s${String(i).padStart(4, '0')}`,
          event_at: T + i,
          subject_id: `u${i % 250}`,
          client_id: `c${i % 250}`,
          resource_id: `r${i % 250}`,
          request_id: `q${i % 250}`,
          action: i % 16 === 0 ? 'hit' : 'miss',
        })
      )
    );
    expect(ids((await f.read({ equals: { action: ['hit'] } })).records)).toHaveLength(63);
  });

  it('finds a value stored up to the archive column limit', async () => {
    const f = readerFixture();
    const long = 'x'.repeat(300);
    await f.append('long', [record({ event_id: 'e1', action: long }), record({ event_id: 'e2' })]);
    expect(ids((await f.read({ equals: { action: [long] } })).records)).toEqual(['e1']);
  });

  it('rejects malformed filters', async () => {
    const f = await populated(5);
    for (const equals of [
      { action: [] },
      { action: [''] },
      { action: ['x'.repeat(513)] },
      { action: Array.from({ length: 101 }, (_, i) => `a${i}`) },
      { detail_ciphertext: ['x'] },
      { event_id: ['x'] },
    ])
      await expect(f.read({ equals }), JSON.stringify(equals).slice(0, 40)).rejects.toThrow(
        'Invalid archive read scope'
      );
  });

  it('does not let a cursor issued under other filters continue', async () => {
    const f = await populated();
    const first = await readSnapshotPage(
      await f.scope({ equals: { action: ['signin'] }, pageSize: 5 })
    );
    expect(first.nextCursor).toBeDefined();
    await expect(
      readSnapshotPage(
        await f.scope({ equals: { action: ['signout'] }, pageSize: 5, cursor: first.nextCursor })
      )
    ).rejects.toThrow();
    await expect(
      readSnapshotPage(await f.scope({ pageSize: 5, cursor: first.nextCursor }))
    ).rejects.toThrow();
  });

  it('keeps cursors issued without filters valid', async () => {
    const f = await populated(20);
    const first = await f.page({ pageSize: 5 });
    const next = await f.page({ pageSize: 5, cursor: first.nextCursor });
    expect(next.records).toHaveLength(5);
    expect(NOW_MS).toBeGreaterThan(0);
  });
});
