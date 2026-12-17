/**
 * Exact-mode session registration (a Tier-1 derived session) in both AWS session stores, as the
 * Cloudflare revocation store's `{ mode: 'exact' }`: the bound is kept as requested, refused at
 * or below the account's epoch with nothing written, and the watermark is raised to it.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  GetItemCommand,
  TransactWriteItemsCommand,
  type TransactWriteItemsCommandInput,
} from '@aws-sdk/client-dynamodb';
import { createAwsStateStores } from '../create-state-stores';
import { createDynamoStateClient } from '../dynamodb-state';
import { PostgresTransientStateStore, type PostgresQueryClient } from '../postgres-transient-state';

const NOW = 1_800_000_000_000;

/** Applies the two exact-mode statements with the semantics their SQL states. */
class FakeExactDb implements PostgresQueryClient {
  account: { lifecycle: string; revokedAfterMs: number | null; lastLoginAtMs: number | null } = {
    lifecycle: 'active',
    revokedAfterMs: null,
    lastLoginAtMs: null,
  };
  readonly sessions = new Map<string, Record<string, unknown>>();
  readonly calls: { action: string; sql: string; values: unknown[] }[] = [];

  async query<Row extends Record<string, unknown>>(
    sql: string,
    values: unknown[]
  ): Promise<{ rows: Row[]; rowCount: number | null }> {
    const action = sql.match(/\/\* aws-transient:([\w-]+) \*\//)?.[1] ?? '';
    this.calls.push({ action, sql, values });
    const rows: Record<string, unknown>[] = [];
    if (action === 'create-session-exact') {
      const [, id, , payload, ttl, bound] = values as [
        string,
        string,
        string,
        string,
        number,
        number,
      ];
      const a = this.account;
      if (a.lifecycle === 'active' && (a.revokedAfterMs === null || a.revokedAfterMs < bound)) {
        a.lastLoginAtMs = Math.max(a.lastLoginAtMs ?? 0, bound);
        if (!this.sessions.has(id)) {
          const row = {
            payload: JSON.parse(payload) as unknown,
            created_at_ms: String(NOW),
            expires_at_ms: String(NOW + ttl),
            revocation_bound_at_ms: String(bound),
          };
          this.sessions.set(id, row);
          rows.push(row);
        }
      }
    } else if (action === 'session-bound-account') {
      if (this.account.lifecycle === 'active') {
        rows.push({
          revoked_after_ms:
            this.account.revokedAfterMs === null ? null : String(this.account.revokedAfterMs),
        });
      }
    } else {
      throw new Error(`unexpected statement ${action}`);
    }
    return { rows: rows as Row[], rowCount: rows.length };
  }
}

const input = {
  tenantId: 'tenant-a',
  sessionId: 'session-1',
  userId: 'user-a',
  ttlMs: 60_000,
  data: { amr: ['passkey'] },
};

describe('PostgreSQL exact-mode session registration', () => {
  it('registers the bound exactly in one statement and raises the watermark to it', async () => {
    const db = new FakeExactDb();
    db.account.revokedAfterMs = NOW - 10_000;
    db.account.lastLoginAtMs = NOW - 5_000;
    const store = new PostgresTransientStateStore(db);
    // Below the storage instant and above the epoch: kept as requested (no max with now).
    const bound = NOW - 7_000;
    const session = await store.createSession({ ...input, exactBoundAtMs: bound });
    expect(session).toStrictEqual({
      tenantId: 'tenant-a',
      sessionId: 'session-1',
      userId: 'user-a',
      createdAt: NOW,
      expiresAt: NOW + 60_000,
      revocationBoundAtMs: bound,
      data: { amr: ['passkey'] },
    });
    expect(db.account.lastLoginAtMs).toBe(NOW - 5_000);
    expect(db.calls).toHaveLength(1);
    const [call] = db.calls;
    expect(call.action).toBe('create-session-exact');
    expect(call.values).toStrictEqual([
      'tenant-a',
      'session-1',
      'user-a',
      JSON.stringify({ userId: 'user-a', data: { amr: ['passkey'] } }),
      60_000,
      bound,
    ]);
    const sql = call.sql.replace(/\s+/g, ' ');
    expect(sql).toContain(
      'SET last_login_at_ms = GREATEST(COALESCE(state.last_login_at_ms, 0), $6::bigint)'
    );
    expect(sql).toContain("AND state.lifecycle = 'active'");
    expect(sql).toContain(
      'AND (state.revoked_after_ms IS NULL OR state.revoked_after_ms < $6::bigint)'
    );
    expect(sql).toContain('at.now_ms, at.now_ms + $5::bigint, NULL, $6::bigint');
    expect(sql).toContain('ON CONFLICT (tenant_id, kind, id) DO NOTHING');
    expect(sql).not.toMatch(/FOR UPDATE|FOR SHARE|SERIALIZABLE/);
  });

  it('raises a lower watermark to the bound', async () => {
    const db = new FakeExactDb();
    db.account.lastLoginAtMs = NOW - 5_000;
    const store = new PostgresTransientStateStore(db);
    await store.createSession({ ...input, exactBoundAtMs: NOW + 3_000 });
    expect(db.account.lastLoginAtMs).toBe(NOW + 3_000);
  });

  it.each([
    ['at', 0],
    ['below', -1],
  ])('refuses a bound %s the epoch and leaves nothing behind', async (_name, delta) => {
    const db = new FakeExactDb();
    db.account.revokedAfterMs = NOW - 1_000;
    db.account.lastLoginAtMs = NOW - 2_000;
    const store = new PostgresTransientStateStore(db);
    await expect(
      store.createSession({ ...input, exactBoundAtMs: NOW - 1_000 + delta })
    ).rejects.toThrow('session_bound_refused');
    expect(db.sessions.size).toBe(0);
    expect(db.account.lastLoginAtMs).toBe(NOW - 2_000);
    expect(db.calls.map((call) => call.action)).toStrictEqual([
      'create-session-exact',
      'session-bound-account',
    ]);
    expect(db.calls[1].values).toStrictEqual(['tenant-a', 'user-a']);
  });

  it('keeps the usual error for an inactive account or a taken session ID', async () => {
    const db = new FakeExactDb();
    const store = new PostgresTransientStateStore(db);
    db.account.lifecycle = 'suspended';
    await expect(store.createSession({ ...input, exactBoundAtMs: NOW })).rejects.toThrow(
      'Session unavailable or ID already exists'
    );
    db.account.lifecycle = 'active';
    await store.createSession({ ...input, exactBoundAtMs: NOW });
    await expect(store.createSession({ ...input, exactBoundAtMs: NOW + 1 })).rejects.toThrow(
      'Session unavailable or ID already exists'
    );
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'rejects a malformed bound %s before any query',
    async (bound) => {
      const db = new FakeExactDb();
      const store = new PostgresTransientStateStore(db);
      await expect(store.createSession({ ...input, exactBoundAtMs: bound })).rejects.toThrow(
        'Invalid session bound'
      );
      expect(db.calls).toHaveLength(0);
    }
  );

  it('does not use the exact statement without a bound', async () => {
    const db = new FakeExactDb();
    const store = new PostgresTransientStateStore(db);
    await expect(store.createSession(input)).rejects.toThrow('unexpected statement create-session');
    expect(db.calls.map((call) => call.action)).toStrictEqual(['create-session']);
    expect(db.calls[0].values).toHaveLength(5);
  });
});

describe('DynamoDB exact-mode session registration', () => {
  function fixture(account: { revokedAfterMs?: number; lastLoginAtMs?: number }) {
    const client = createDynamoStateClient({
      region: 'ap-northeast-1',
      credentials: { accessKeyId: 'localtest', secretAccessKey: 'localtest' },
    });
    const item = {
      lifecycle: { S: 'active' },
      lifecycleVersionMs: { N: '1' },
      revision: { S: 'revision-1' },
      ...(account.revokedAfterMs !== undefined
        ? { revokedAfterMs: { N: String(account.revokedAfterMs) } }
        : {}),
      ...(account.lastLoginAtMs !== undefined
        ? { lastLoginAtMs: { N: String(account.lastLoginAtMs) } }
        : {}),
    };
    const send = vi
      .spyOn(client, 'send')
      .mockImplementation((async (command: unknown) =>
        command instanceof GetItemCommand ? { Item: item } : {}) as never);
    const stores = createAwsStateStores({
      backend: 'dynamodb',
      client,
      tableName: 'test-state',
      namespace: 'generation-one',
      now: () => NOW,
    });
    const transaction = (): TransactWriteItemsCommandInput => {
      const call = send.mock.calls.find(
        ([command]) => command instanceof TransactWriteItemsCommand
      );
      if (!call) throw new Error('no transaction');
      return (call[0] as TransactWriteItemsCommand).input;
    };
    return { stores, send, transaction };
  }

  it('registers the bound exactly in the conditional transaction and raises the watermark', async () => {
    const f = fixture({ revokedAfterMs: NOW - 10_000, lastLoginAtMs: NOW - 9_000 });
    const bound = NOW - 7_000;
    const session = await f.stores.state.createSession({ ...input, exactBoundAtMs: bound });
    expect(session).toMatchObject({
      createdAt: NOW,
      expiresAt: NOW + 60_000,
      revocationBoundAtMs: bound,
    });
    const [update, put] = f.transaction().TransactItems ?? [];
    expect(update.Update?.ConditionExpression).toBe('lifecycle = :active AND revision = :revision');
    expect(update.Update?.ExpressionAttributeValues?.[':revision']).toEqual({ S: 'revision-1' });
    expect(update.Update?.ExpressionAttributeValues?.[':issued']).toEqual({ N: String(bound) });
    expect(put.Put?.Item?.revocationBoundAtMs).toEqual({ N: String(bound) });
    expect(put.Put?.Item?.createdAtMs).toEqual({ N: String(NOW) });
    expect(put.Put?.ConditionExpression).toBe('attribute_not_exists(pk)');
  });

  it('keeps a higher watermark', async () => {
    const f = fixture({ lastLoginAtMs: NOW + 50 });
    await f.stores.state.createSession({ ...input, exactBoundAtMs: NOW + 10 });
    const [update] = f.transaction().TransactItems ?? [];
    expect(update.Update?.ExpressionAttributeValues?.[':issued']).toEqual({ N: String(NOW + 50) });
  });

  it.each([
    ['at', 0],
    ['below', -1],
  ])('refuses a bound %s the epoch and writes nothing', async (_name, delta) => {
    const f = fixture({ revokedAfterMs: NOW - 1_000 });
    await expect(
      f.stores.state.createSession({ ...input, exactBoundAtMs: NOW - 1_000 + delta })
    ).rejects.toThrow('session_bound_refused');
    expect(f.send.mock.calls.every(([command]) => command instanceof GetItemCommand)).toBe(true);
  });

  it('rejects a malformed bound before any read', async () => {
    const f = fixture({});
    await expect(f.stores.state.createSession({ ...input, exactBoundAtMs: 0 })).rejects.toThrow(
      'Invalid session bound'
    );
    expect(f.send).not.toHaveBeenCalled();
  });

  it('keeps max(now, epoch + 1) without a bound', async () => {
    const f = fixture({ revokedAfterMs: NOW + 5 });
    const session = await f.stores.state.createSession(input);
    expect(session.revocationBoundAtMs).toBe(NOW + 6);
  });
});
