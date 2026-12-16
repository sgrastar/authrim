/**
 * Spec S6 PR 2a §7 (snapshot prune): the prune selects only anchors that still hold an email value
 * and walks them with a KV cursor. With 250 anchors holding expired values and 120 holding
 * unexpired ones (all past the 100-row page), ⌈370/100⌉ + 1 runs null every expired value; the next
 * pass selects only the unexpired anchors; a lost cursor restarts the pass from the beginning.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACCOUNT_WEBHOOK_SNAPSHOT_PRUNE_PAGE,
  accountWebhookSnapshotPruneCursorKey,
  pruneExpiredAccountWebhookSnapshots,
} from '@authrim/ar-lib-core';
import { deletionFixture, TENANT, type DeletionFixture } from './helpers/account-deletion-fixture';

const NOW = 1_800_000_000_000;
const BINDING = 'TDB_PII_1';
let fixture: DeletionFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

function memoryKv() {
  const values = new Map<string, string>();
  return {
    values,
    get: async (key: string) => values.get(key) ?? null,
    put: async (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

function snapshot(expiresAt: number) {
  return JSON.stringify({
    evt_1: {
      account_id: 'x',
      event_type: 'account.updated',
      registration_state: 'registered',
      email_before_json: '"before@example.com"',
      email_after_json: '"after@example.com"',
      created_at: expiresAt - 1,
      expires_at: expiresAt,
    },
  });
}

function seed(f: DeletionFixture) {
  const insert = f.pii.db.prepare(
    `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id, lifecycle_state,
       webhook_snapshot_json, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, 1, 1, 1)`
  );
  // Interleaved, so the expired ones are spread over every page.
  for (let i = 0; i < 370; i += 1) {
    const id = `account:${String(i).padStart(4, '0')}`;
    insert.run(TENANT, id, id, `subject-${i}`, snapshot(i % 37 < 25 ? NOW - 1 : NOW + 86_400_000));
  }
}

const withValue = (f: DeletionFixture) =>
  (
    f.pii.db
      .prepare(
        `SELECT account_id, webhook_snapshot_json FROM account_pii_records
          WHERE webhook_snapshot_json LIKE '%"email_before_json":"%' ORDER BY account_id`
      )
      .all() as Array<{ account_id: string; webhook_snapshot_json: string }>
  ).map((row) => ({
    id: row.account_id,
    expired:
      (JSON.parse(row.webhook_snapshot_json) as { evt_1: { expires_at: number } }).evt_1
        .expires_at <= NOW,
  }));

describe('the account webhook snapshot prune', () => {
  it('nulls every expired value in ⌈370/100⌉ + 1 runs, then selects only unexpired anchors', async () => {
    fixture = deletionFixture();
    seed(fixture);
    const all = withValue(fixture);
    const expired = all.filter((row) => row.expired).length;
    expect({ total: all.length, expired }).toEqual({ total: 370, expired: 250 });
    const kv = memoryKv();
    const runs = Math.ceil(370 / ACCOUNT_WEBHOOK_SNAPSHOT_PRUNE_PAGE) + 1;
    for (let run = 0; run < runs; run += 1) {
      await pruneExpiredAccountWebhookSnapshots(fixture.pii.adapter, TENANT, NOW, {
        kv,
        bindingRef: BINDING,
      });
    }
    const left = withValue(fixture);
    expect(left.every((row) => !row.expired)).toBe(true);
    expect(left).toHaveLength(120);

    // The next pass selects only the 120 unexpired anchors: two pages, the second short.
    const selected: string[] = [];
    const pii = fixture.pii.adapter;
    const spy = new Proxy(pii, {
      get(target, property, receiver) {
        if (property !== 'query') {
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        }
        return async <T>(sql: string, params?: unknown[]) => {
          const rows = (await pii.query<T>(sql, params)) as Array<{
            account_id: string;
          }>;
          selected.push(...rows.map((row) => row.account_id));
          return rows as T[];
        };
      },
    });
    kv.values.set(accountWebhookSnapshotPruneCursorKey(TENANT, BINDING), '');
    await pruneExpiredAccountWebhookSnapshots(spy, TENANT, NOW, { kv, bindingRef: BINDING });
    await pruneExpiredAccountWebhookSnapshots(spy, TENANT, NOW, { kv, bindingRef: BINDING });
    expect(selected).toEqual(left.map((row) => row.id));
    expect(kv.values.get(accountWebhookSnapshotPruneCursorKey(TENANT, BINDING))).toBe('');
  });

  it('a lost cursor restarts the pass from the beginning', async () => {
    fixture = deletionFixture();
    seed(fixture);
    const kv = memoryKv();
    await pruneExpiredAccountWebhookSnapshots(fixture.pii.adapter, TENANT, NOW, {
      kv,
      bindingRef: BINDING,
    });
    const key = accountWebhookSnapshotPruneCursorKey(TENANT, BINDING);
    expect(kv.values.get(key)).toBe('account:0099');
    kv.values.delete(key);
    const beforeRestart = withValue(fixture);
    const failing = {
      get: async (): Promise<string | null> => {
        throw new Error('kv_unavailable');
      },
      put: kv.put,
    };
    await pruneExpiredAccountWebhookSnapshots(fixture.pii.adapter, TENANT, NOW, {
      kv: failing,
      bindingRef: BINDING,
    });
    // From the start: the first page is the first 100 anchors still holding a value.
    const page = beforeRestart.slice(0, ACCOUNT_WEBHOOK_SNAPSHOT_PRUNE_PAGE);
    expect(kv.values.get(key)).toBe(page[page.length - 1].id);
    expect(withValue(fixture).filter((row) => row.expired)).toEqual(
      beforeRestart.slice(ACCOUNT_WEBHOOK_SNAPSHOT_PRUNE_PAGE).filter((row) => row.expired)
    );
  });

  it('stops before a row at its deadline and the next run resumes from the row it did not reach', async () => {
    fixture = deletionFixture();
    seed(fixture);
    const kv = memoryKv();
    const key = accountWebhookSnapshotPruneCursorKey(TENANT, BINDING);
    const before = withValue(fixture).slice(0, ACCOUNT_WEBHOOK_SNAPSHOT_PRUNE_PAGE);
    // A clock that advances one second per check: rows 0..29 start before the deadline.
    let clock = 0;
    const first = await pruneExpiredAccountWebhookSnapshots(
      fixture.pii.adapter,
      TENANT,
      NOW,
      { kv, bindingRef: BINDING },
      { deadlineMs: 30_000, clock: () => (clock += 1_000) - 1_000 }
    );
    expect(first).toMatchObject({ visited: 30, stoppedForTime: true, passComplete: false });
    expect(first.pruned).toBe(before.slice(0, 30).filter((row) => row.expired).length);
    expect(kv.values.get(key)).toBe(before[29]?.id);
    // Rows past the stop keep their values.
    const after = withValue(fixture);
    for (const row of before.slice(30)) if (row.expired) expect(after).toContainEqual(row);
    // The next run, unbounded, takes the page that starts right after the saved row.
    const selected: string[] = [];
    const pii = fixture.pii.adapter;
    const spy = new Proxy(pii, {
      get(target, property, receiver) {
        if (property !== 'query') {
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        }
        return async <T>(sql: string, params?: unknown[]) => {
          const rows = (await pii.query<T>(sql, params)) as Array<{ account_id: string }>;
          selected.push(...rows.map((row) => row.account_id));
          return rows as T[];
        };
      },
    });
    const second = await pruneExpiredAccountWebhookSnapshots(spy, TENANT, NOW, {
      kv,
      bindingRef: BINDING,
    });
    expect(second.stoppedForTime).toBe(false);
    expect(selected[0]).toBe(after.find((row) => row.id > (before[29]?.id ?? ''))?.id);
    expect(
      withValue(fixture).filter((row) => row.id <= (selected.at(-1) ?? '') && row.expired)
    ).toEqual([]);
  });

  it('stopped before its first row, keeps the cursor where it was', async () => {
    fixture = deletionFixture();
    seed(fixture);
    const kv = memoryKv();
    const key = accountWebhookSnapshotPruneCursorKey(TENANT, BINDING);
    kv.values.set(key, 'account:0050');
    const result = await pruneExpiredAccountWebhookSnapshots(
      fixture.pii.adapter,
      TENANT,
      NOW,
      { kv, bindingRef: BINDING },
      { deadlineMs: 10, clock: () => 10 }
    );
    expect(result).toEqual({ visited: 0, pruned: 0, stoppedForTime: true, passComplete: false });
    expect(kv.values.get(key)).toBe('account:0050');
  });
});
