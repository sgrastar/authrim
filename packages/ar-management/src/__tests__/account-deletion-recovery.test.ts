/**
 * Spec S6 PR 2a §6, the recovery job over a real Core schema: accounts whose removal rows are
 * still `prepared` and older than five minutes are run again from their stored plan, a page of 5
 * per shard, the cursor saved after each item. Five failing accounts do not starve a sixth healthy
 * one; an exhausted budget stops before the next item and the cursor resumes there; an Admin
 * database outage keeps the account's rows prepared until it ends.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  ACCOUNT_DELETION_RECOVERY_CURSOR_KEY,
  processAccountDeletionRecovery,
  runAccountDeletionRecovery,
  type AccountDeletionRecoveryDeps,
} from '../account-deletion-recovery';
import { runAccountDeletion } from '../account-deletion-runner';
import { deletionFixture, TENANT, type DeletionFixture } from './helpers/account-deletion-fixture';

let fixture: DeletionFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

const USERS = ['user-1', 'user-2', 'user-3', 'user-4', 'user-5', 'user-6'];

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

/** Accepted deletions that stopped with their rows prepared (the Admin database was down). */
async function stalledDeletions(f: DeletionFixture, users: string[]) {
  for (const userId of users) {
    await f.seedAccount(userId);
    const ports = f.ports(
      {
        eraseIdentifierValues: async () => {
          throw new Error('admin_database_unavailable');
        },
      },
      userId
    );
    await expect(
      runAccountDeletion(ports, { tenantId: TENANT, userId, request: f.request() })
    ).rejects.toThrow('admin_database_unavailable');
  }
  f.now.ms += 10 * 60 * 1000;
}

const statuses = (f: DeletionFixture, userId: string) =>
  (
    f.core.db
      .prepare(
        `SELECT DISTINCT status FROM core_event_outbox
          WHERE event_type = 'account_deleted' AND subject_id = ?`
      )
      .all(`account:${userId}`) as Array<{ status: string }>
  ).map((row) => row.status);

function deps(
  f: DeletionFixture,
  kv: ReturnType<typeof memoryKv>,
  input: { failing: Set<string>; deadlineMs?: number; onItem?: () => void }
): AccountDeletionRecoveryDeps & { ran: string[] } {
  const ran: string[] = [];
  return {
    ran,
    kv,
    listShards: async ({ afterShardId }) =>
      afterShardId === null ? [{ shardId: 'users-1', bindingRef: 'TDB_USERS_1' }] : [],
    core: () => f.core.adapter,
    nowMs: () => f.now.ms,
    deadlineMs: input.deadlineMs ?? Number.MAX_SAFE_INTEGER,
    async runItem(item) {
      const userId = item.accountId.slice('account:'.length);
      ran.push(userId);
      input.onItem?.();
      const ports = f.ports(
        input.failing.has(userId)
          ? {
              eraseIdentifierValues: async () => {
                throw new Error('admin_database_unavailable');
              },
            }
          : {},
        userId
      );
      await runAccountDeletion(ports, { tenantId: TENANT, userId });
    },
  };
}

describe('account deletion recovery', () => {
  it('five failing accounts do not starve the sixth', async () => {
    fixture = deletionFixture();
    await stalledDeletions(fixture, USERS);
    const kv = memoryKv();
    const run = deps(fixture, kv, { failing: new Set(USERS.slice(0, 5)) });
    const result = await runAccountDeletionRecovery(run);
    expect(result).toEqual({ attempted: 6, failed: 5 });
    expect(run.ran).toEqual(USERS);
    expect(statuses(fixture, 'user-6')).toEqual(['pending']);
    for (const userId of USERS.slice(0, 5)) expect(statuses(fixture, userId)).toEqual(['prepared']);
    // The pass ended after the last shard: the cursor wrapped.
    expect(JSON.parse(kv.values.get(ACCOUNT_DELETION_RECOVERY_CURSOR_KEY) ?? '{}')).toEqual({
      shardId: null,
      bindingRef: null,
      tenantId: '',
      subjectId: '',
    });
  });

  it('stops before the next item when the budget is spent, and resumes after the last one', async () => {
    fixture = deletionFixture();
    await stalledDeletions(fixture, USERS);
    const kv = memoryKv();
    const f = fixture;
    const deadline = f.now.ms + 2_000;
    // Each item takes a second of the budget.
    const first = deps(f, kv, {
      failing: new Set(),
      deadlineMs: deadline,
      onItem: () => {
        f.now.ms += 1_000;
      },
    });
    expect(await runAccountDeletionRecovery(first)).toEqual({ attempted: 2, failed: 0 });
    expect(first.ran).toEqual(['user-1', 'user-2']);
    expect(JSON.parse(kv.values.get(ACCOUNT_DELETION_RECOVERY_CURSOR_KEY) ?? '{}')).toEqual({
      shardId: 'users-1',
      bindingRef: 'TDB_USERS_1',
      tenantId: TENANT,
      subjectId: 'account:user-2',
    });
    const second = deps(f, kv, { failing: new Set() });
    await runAccountDeletionRecovery(second);
    expect(second.ran).toEqual(['user-3', 'user-4', 'user-5', 'user-6']);
    for (const userId of USERS) expect(statuses(f, userId)).toEqual(['pending']);
  });

  it('keeps an account prepared while the Admin database is down, and finishes it after', async () => {
    fixture = deletionFixture();
    await stalledDeletions(fixture, ['user-1']);
    const kv = memoryKv();
    for (let pass = 0; pass < 3; pass += 1) {
      await runAccountDeletionRecovery(deps(fixture, kv, { failing: new Set(['user-1']) }));
      expect(statuses(fixture, 'user-1')).toEqual(['prepared']);
    }
    await runAccountDeletionRecovery(deps(fixture, kv, { failing: new Set() }));
    expect(statuses(fixture, 'user-1')).toEqual(['pending']);
  });

  it('leaves rows younger than five minutes to the deletion still running', async () => {
    fixture = deletionFixture();
    await stalledDeletions(fixture, ['user-1']);
    fixture.now.ms -= 10 * 60 * 1000 - 60_000; // one minute after the rows were written
    const run = deps(fixture, memoryKv(), { failing: new Set() });
    expect(await runAccountDeletionRecovery(run)).toEqual({ attempted: 0, failed: 0 });
    expect(run.ran).toEqual([]);
  });

  it('an unreadable cursor restarts from the first shard', async () => {
    fixture = deletionFixture();
    await stalledDeletions(fixture, ['user-1']);
    const kv = memoryKv();
    kv.values.set(ACCOUNT_DELETION_RECOVERY_CURSOR_KEY, '{not json');
    const run = deps(fixture, kv, { failing: new Set() });
    const listShards = vi.spyOn(run, 'listShards');
    await runAccountDeletionRecovery(run);
    expect(listShards.mock.calls[0][0]).toEqual({ afterShardId: null, limit: 1 });
    expect(run.ran).toEqual(['user-1']);
  });

  it('keeps its cursor in the store it is given and reads shards through ACCOUNT_STORES', async () => {
    fixture = deletionFixture();
    const cursor = memoryKv();
    const byBindingRef = vi.fn(() => fixture!.core.adapter);
    const listAccountDirectorySourceShards = vi.fn(
      async (input: { afterShardId: string | null }) =>
        input.afterShardId === null ? [{ shardId: 'users-1', bindingRef: 'TDB_USERS_1' }] : []
    );
    const env = {
      CONTROL: { listAccountDirectorySourceShards },
      ACCOUNT_STORES: { byBindingRef },
    } as unknown as Env;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await expect(
      processAccountDeletionRecovery(env, log, {
        cursorStore: cursor,
        now: () => fixture!.now.ms,
      })
    ).resolves.toEqual({ attempted: 0, failed: 0 });
    expect(byBindingRef).toHaveBeenCalledWith('TDB_USERS_1');
    expect(listAccountDirectorySourceShards).toHaveBeenCalled();
    expect(cursor.values.has(ACCOUNT_DELETION_RECOVERY_CURSOR_KEY)).toBe(true);
  });

  it('does nothing without a cursor store (no AUTHRIM_CONFIG and none given)', async () => {
    const listAccountDirectorySourceShards = vi.fn(async () => []);
    const env = { CONTROL: { listAccountDirectorySourceShards } } as unknown as Env;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await expect(processAccountDeletionRecovery(env, log)).resolves.toEqual({
      attempted: 0,
      failed: 0,
    });
    expect(listAccountDirectorySourceShards).not.toHaveBeenCalled();
  });
});
