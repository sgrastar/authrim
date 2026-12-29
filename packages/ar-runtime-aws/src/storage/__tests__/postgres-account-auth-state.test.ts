import { describe, expect, it } from 'vitest';
import { PostgresAccountAuthStateStore } from '../postgres-account-auth-state';
import type { PostgresQueryClient } from '../postgres-transient-state';

type State = {
  lifecycle: string;
  lifecycle_version_ms: string;
  lifecycle_operation_id: string | null;
  revoked_after_ms: string | null;
  last_login_at_ms: string | null;
};

class FakePostgres implements PostgresQueryClient {
  readonly accountStates = new Map<string, State>();
  readonly counters = new Map<string, number>();
  readonly statements: string[] = [];
  readonly values: unknown[][] = [];
  /** The rows each adopt upsert returns (none: the conditional upsert changed nothing). */
  adoptRows: Array<Record<string, unknown>[]> = [];

  async query<Row extends Record<string, unknown>>(
    sql: string,
    values: unknown[]
  ): Promise<{ rows: Row[]; rowCount: number | null }> {
    this.statements.push(sql);
    this.values.push(values);
    const action = sql.match(/\/\* aws-account-auth:([\w-]+) \*\//)?.[1];
    const key = `${String(values[0])}\u0000${String(values[1])}`;
    const existing = this.accountStates.get(key);
    let rows: Record<string, unknown>[] = [];
    if (action === 'get-state') {
      if (existing) rows = [existing];
    } else if (action === 'initialize-state') {
      const state = existing ?? {
        lifecycle: values[3] as string,
        lifecycle_version_ms: String(values[4]),
        lifecycle_operation_id: null,
        revoked_after_ms: null,
        last_login_at_ms: null,
      };
      this.accountStates.set(key, state);
      rows = [state];
    } else if (action === 'advance-passkey-counter') {
      const counterKey = `${key}\u0000${String(values[3])}`;
      const sourceCounter = values[4] as number;
      const newCounter = values[5] as number;
      const stored = this.counters.get(counterKey);
      let counter: string | null = null;
      if (existing?.lifecycle === 'active') {
        const current = Math.max(stored ?? sourceCounter, sourceCounter);
        if ((current === 0 && newCounter === 0) || newCounter > current) {
          this.counters.set(counterKey, newCounter);
          counter = String(newCounter);
        }
      }
      rows = [{ lifecycle: existing?.lifecycle ?? null, counter }];
    } else if (action === 'adopt-core-lifecycle') {
      rows = this.adoptRows.shift() ?? [];
    } else if (action === 'revoke-all') {
      if (existing) {
        existing.revoked_after_ms = String(
          Math.max(
            Number(existing.revoked_after_ms ?? 0) + 2,
            Number(existing.last_login_at_ms ?? 0) + 1,
            values[3] as number
          )
        );
        rows = [{ revoked_after_ms: existing.revoked_after_ms }];
      }
    } else {
      throw new Error(`Unexpected SQL action: ${action}`);
    }
    return { rows: rows as Row[], rowCount: rows.length };
  }
}

describe('PostgresAccountAuthStateStore', () => {
  const tenantId = 'tenant-a';
  const userId = 'user-a';
  const accountId = 'account:user-a';

  it('does not infer active from an absent restored account', async () => {
    const db = new FakePostgres();
    const store = new PostgresAccountAuthStateStore(db);
    expect(await store.getAccountStateRpc(tenantId, userId, accountId)).toEqual({
      revokedAfterMs: null,
      lastLoginAtMs: null,
      lifecycle: null,
      lifecycleVersionMs: null,
      lifecycleOperationId: null,
    });
    await expect(
      store.advancePasskeyCounterRpc(tenantId, userId, accountId, 'passkey-1', 0, 1, 1000)
    ).rejects.toThrow('account_auth_state_uninitialized');
    expect(db.counters.size).toBe(0);
  });

  it('rejects mismatched tenant/user/account and inactive lifecycle', async () => {
    const db = new FakePostgres();
    const store = new PostgresAccountAuthStateStore(db);
    await expect(store.getAccountStateRpc(tenantId, userId, 'account:other')).rejects.toThrow(
      'session_revocation_identity_invalid'
    );
    await store.initializeAccountStateRpc(tenantId, userId, accountId, 'suspended', 1000);
    expect((await store.getAccountStateRpc('tenant-b', userId, accountId)).lifecycle).toBeNull();
    await expect(
      store.advancePasskeyCounterRpc(tenantId, userId, accountId, 'passkey-1', 0, 1, 1001)
    ).rejects.toThrow('account_authentication_not_allowed');
    expect(db.counters.size).toBe(0);
    // The first trusted lifecycle cannot be overwritten by a later casual initializer.
    expect(
      (await store.initializeAccountStateRpc(tenantId, userId, accountId, 'active', 2000)).lifecycle
    ).toBe('suspended');
  });

  it('advances monotonically and accepts WebAuthn zero-counter semantics', async () => {
    const db = new FakePostgres();
    const store = new PostgresAccountAuthStateStore(db);
    await store.initializeAccountStateRpc(tenantId, userId, accountId, 'active', 1000);
    expect(
      await store.advancePasskeyCounterRpc(tenantId, userId, accountId, 'passkey-1', 0, 0, 1001)
    ).toEqual({ counter: 0, advanced: false });
    expect(
      await store.advancePasskeyCounterRpc(tenantId, userId, accountId, 'passkey-1', 0, 5, 1002)
    ).toEqual({ counter: 5, advanced: true });
    await expect(
      store.advancePasskeyCounterRpc(tenantId, userId, accountId, 'passkey-1', 0, 5, 1003)
    ).rejects.toThrow('passkey_counter_replay');
    await expect(
      store.advancePasskeyCounterRpc(tenantId, userId, accountId, 'passkey-1', 10, 8, 1004)
    ).rejects.toThrow('passkey_counter_replay');
    expect(db.counters.get(`${tenantId}\u0000${userId}\u0000passkey-1`)).toBe(5);
  });

  it('allows only one concurrent advance for a repeated counter', async () => {
    const db = new FakePostgres();
    const first = new PostgresAccountAuthStateStore(db);
    const second = new PostgresAccountAuthStateStore(db);
    await first.initializeAccountStateRpc(tenantId, userId, accountId, 'active', 1000);
    const results = await Promise.allSettled([
      first.advancePasskeyCounterRpc(tenantId, userId, accountId, 'passkey-1', 0, 9, 1001),
      second.advancePasskeyCounterRpc(tenantId, userId, accountId, 'passkey-1', 0, 9, 1001),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const sql = db.statements.find((statement) => statement.includes(':advance-passkey-counter'));
    expect(sql).toMatch(/SELECT lifecycle[\s\S]*FOR UPDATE/);
    expect(sql).toMatch(/ON CONFLICT[\s\S]*EXCLUDED.counter > GREATEST/);
  });

  describe('ending every sign-in', () => {
    const ids = [tenantId, userId, accountId] as const;
    const key = `${tenantId}\u0000${userId}`;
    const seeded = (state: Partial<State> = {}) => {
      const db = new FakePostgres();
      db.accountStates.set(key, {
        lifecycle: 'active',
        lifecycle_version_ms: '1000',
        lifecycle_operation_id: 'op',
        revoked_after_ms: null,
        last_login_at_ms: null,
        ...state,
      });
      return { db, store: new PostgresAccountAuthStateStore(db) };
    };

    it.each([
      ['the instant asked for', null, '4000', 5_000],
      ['one past the highest bound handed out', null, '9000', 9_001],
      ['two past the previous epoch', '9000', '8000', 9_002],
    ])('moves the epoch to %s', async (_rule, revoked, lastLogin, expected) => {
      const { db, store } = seeded({ revoked_after_ms: revoked, last_login_at_ms: lastLogin });
      expect(await store.revokeAllRpc(...ids, 5_000)).toEqual({ revokedAfterMs: expected });
      expect((await store.getAccountStateRpc(...ids)).revokedAfterMs).toBe(expected);
      expect(db.values[0]).toEqual([...ids, 5_000]);
    });

    it('states the rule in one conditional UPDATE, whatever the lifecycle and without a lock', async () => {
      const { db, store } = seeded({ lifecycle: 'suspended' });
      await store.revokeAllRpc(...ids, 5_000);
      expect(db.statements).toHaveLength(1);
      const sql = db.statements[0];
      expect(sql).toContain('COALESCE(current.revoked_after_ms, 0) + 2,');
      expect(sql).toContain('COALESCE(current.last_login_at_ms, 0) + 1,');
      expect(sql).not.toMatch(/lifecycle|INSERT|FOR UPDATE|SERIALIZABLE/u);
      expect((await store.getAccountStateRpc(...ids)).lifecycle).toBe('suspended');
    });

    it('gives two revocations of one instant two epochs', async () => {
      const { store } = seeded();
      const epochs = await Promise.all([
        store.revokeAllRpc(...ids, 5_000),
        store.revokeAllRpc(...ids, 5_000),
      ]);
      expect(new Set(epochs.map((epoch) => epoch?.revokedAfterMs)).size).toBe(2);
    });

    it('writes nothing for an account without a row, and says so', async () => {
      const db = new FakePostgres();
      const store = new PostgresAccountAuthStateStore(db);
      expect(await store.revokeAllRpc(...ids, 5_000)).toBeNull();
      expect(db.accountStates.size).toBe(0);
    });

    it('refuses an answer below the instant asked for, another account and an invalid instant', async () => {
      const store = new PostgresAccountAuthStateStore({
        query: async () => ({ rows: [{ revoked_after_ms: '4999' }] as never[], rowCount: 1 }),
      });
      await expect(store.revokeAllRpc(...ids, 5_000)).rejects.toThrow('session_revocation_invalid');
      await expect(store.revokeAllRpc(tenantId, userId, 'account:other', 5_000)).rejects.toThrow(
        'session_revocation_identity_invalid'
      );
      await expect(store.revokeAllRpc(...ids, 0)).rejects.toThrow(
        'session_revocation_timestamp_invalid'
      );
    });
  });

  describe('adopting Core', () => {
    const ids = [tenantId, userId, accountId] as const;
    const row = (lifecycle: string, version: number, revoked: number | null) => ({
      lifecycle,
      lifecycle_version_ms: String(version),
      lifecycle_operation_id: 'op',
      revoked_after_ms: revoked === null ? null : String(revoked),
      last_login_at_ms: null,
    });

    it('answers the row the conditional upsert wrote', async () => {
      const db = new FakePostgres();
      db.adoptRows = [[row('suspended', 2_000, 2_000)]];
      const result = await new PostgresAccountAuthStateStore(db).adoptCoreLifecycleRpc(
        ...ids,
        'suspended',
        2_000,
        'op',
        2_000
      );
      expect(result).toMatchObject({
        changed: true,
        state: { lifecycle: 'suspended', revokedAfterMs: 2_000 },
      });
      const sql = db.statements.find((statement) => statement.includes('adopt-core-lifecycle'))!;
      // One portable conditional upsert: no lock, no SERIALIZABLE.
      expect(sql).not.toMatch(/FOR UPDATE|SERIALIZABLE/u);
    });

    it('is settled when nothing changed and the state already matches Core', async () => {
      const db = new FakePostgres();
      db.accountStates.set(`${tenantId}\u0000${userId}`, row('suspended', 2_000, 2_000));
      const result = await new PostgresAccountAuthStateStore(db).adoptCoreLifecycleRpc(
        ...ids,
        'suspended',
        2_000,
        'op',
        2_000
      );
      expect(result).toMatchObject({ changed: false });
    });

    it('refuses to leave deletion, and gives up when a concurrent writer keeps winning', async () => {
      const db = new FakePostgres();
      db.accountStates.set(`${tenantId}\u0000${userId}`, row('deleting', 2_000, 2_000));
      await expect(
        new PostgresAccountAuthStateStore(db).adoptCoreLifecycleRpc(
          ...ids,
          'active',
          3_000,
          'op',
          3_000
        )
      ).rejects.toThrow('lifecycle_divergence_terminal');
      const racing = new FakePostgres();
      racing.accountStates.set(`${tenantId}\u0000${userId}`, row('active', 1_000, null));
      await expect(
        new PostgresAccountAuthStateStore(racing).adoptCoreLifecycleRpc(
          ...ids,
          'locked',
          3_000,
          'op',
          3_000
        )
      ).rejects.toThrow('account_auth_state_contended');
    });

    it('moves the epoch by the shared revoking-epoch rule, with no caller-sampled now', async () => {
      const db = new FakePostgres();
      db.adoptRows = [[row('suspended', 2_000, 2_000)]];
      await new PostgresAccountAuthStateStore(db).adoptCoreLifecycleRpc(
        ...ids,
        'suspended',
        2_000,
        'op',
        9_999
      );
      const index = db.statements.findIndex((statement) =>
        statement.includes('adopt-core-lifecycle')
      );
      const sql = db.statements[index];
      expect(db.values[index]).toEqual([...ids, 'suspended', 2_000, 'op']);
      expect(sql).not.toContain('$7');
      expect(sql).toContain('GREATEST(COALESCE(current.revoked_after_ms, 0) + 2,');
      expect(sql).toContain('COALESCE(current.last_login_at_ms, 0) + 1,');
      expect(sql).not.toMatch(/CREATE TRIGGER|FOR UPDATE|SERIALIZABLE/u);
    });

    it('refuses an operation ID of another shape', async () => {
      await expect(
        new PostgresAccountAuthStateStore(new FakePostgres()).adoptCoreLifecycleRpc(
          ...ids,
          'active',
          1_000,
          'bad id with spaces',
          1_000
        )
      ).rejects.toThrow('account_authentication_operation_id_invalid');
    });
  });
});
