import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import {
  countActiveRefreshTokenFamiliesByGeneration,
  deleteRefreshTokenFamiliesByGeneration,
  expireRefreshTokenFamiliesByUser,
  getRefreshTokenFamilyGenerationStats,
  listRefreshTokenFamiliesByUser,
  markRefreshTokenFamiliesRevoked,
  recordRefreshTokenFamilyIndex,
  revokeRefreshTokenFamiliesByUser,
  updateRefreshTokenFamilyIndexExpiry,
} from '../refresh-token-family-index';

const NOW = 1_800_000_000_000;

let db: DatabaseSync;
let adapter: DatabaseAdapter;

type Row = {
  jti: string;
  tenant_id: string;
  user_id: string;
  client_id: string;
  generation: number;
  expires_at: number;
  is_revoked: number;
};

function seed(rows: Array<Partial<Row> & { jti: string }>) {
  for (const row of rows) {
    db.prepare(
      `INSERT INTO user_token_families (jti, tenant_id, user_id, client_id, generation, expires_at, is_revoked)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.jti,
      row.tenant_id ?? 't1',
      row.user_id ?? 'u1',
      row.client_id ?? 'c1',
      row.generation ?? 1,
      row.expires_at ?? NOW + 1000,
      row.is_revoked ?? 0
    );
  }
}
const all = () =>
  db.prepare('SELECT * FROM user_token_families ORDER BY jti').all() as unknown as Row[];
const row = (jti: string) =>
  db.prepare('SELECT * FROM user_token_families WHERE jti = ?').get(jti) as unknown as Row;
const jtis = (rows: Array<{ jti: string }>) => rows.map((r) => r.jti).sort();

beforeEach(() => {
  const made = sqliteAdapter('core');
  db = made.db;
  adapter = made.adapter;
});

const rec = (over: Record<string, unknown> = {}) => ({
  jti: 'j1',
  tenantId: 't1',
  userId: 'u1',
  clientId: 'c1',
  generation: 2,
  expiresAt: NOW + 5000,
  ...over,
});

describe('recordRefreshTokenFamilyIndex', () => {
  it('inserts a row with every field', async () => {
    await recordRefreshTokenFamilyIndex(adapter, rec());
    expect(all()).toEqual([
      {
        jti: 'j1',
        tenant_id: 't1',
        user_id: 'u1',
        client_id: 'c1',
        generation: 2,
        expires_at: NOW + 5000,
        is_revoked: 0,
      },
    ]);
  });

  it('keeps an existing row untouched, even one a rotation moved later', async () => {
    seed([{ jti: 'j1', tenant_id: 'other', user_id: 'x', expires_at: NOW + 99_000 }]);
    await recordRefreshTokenFamilyIndex(adapter, rec());
    expect(row('j1')).toMatchObject({ tenant_id: 'other', user_id: 'x', expires_at: NOW + 99_000 });
    expect(all()).toHaveLength(1);
  });

  it('does not insert when the row appears between the check and the insert', async () => {
    const racing = {
      ...adapter,
      queryOne: async () => null,
    } as DatabaseAdapter;
    seed([{ jti: 'j1', expires_at: NOW + 99_000 }]);
    await recordRefreshTokenFamilyIndex(racing, rec());
    expect(row('j1').expires_at).toBe(NOW + 99_000);
  });
});

describe('adapter plumbing', () => {
  it('enforces the is_revoked check constraint without requiring a legacy users_core foreign key', async () => {
    await recordRefreshTokenFamilyIndex(adapter, rec({ jti: 'j-any', userId: 'any-user' }));
    expect(row('j-any')).toMatchObject({ jti: 'j-any', user_id: 'any-user', is_revoked: 0 });
    expect(() =>
      db
        .prepare(
          `INSERT INTO user_token_families (jti, tenant_id, user_id, client_id, generation, expires_at, is_revoked)
           VALUES ('bad', 't1', 'u1', 'c1', 1, 1, 2)`
        )
        .run()
    ).toThrow(/CHECK constraint failed/);
  });

  it('looks up the existing row by jti', async () => {
    const queryOne = vi.spyOn(adapter, 'queryOne');
    await recordRefreshTokenFamilyIndex(adapter, rec({ jti: 'lookup-me' }));
    expect(queryOne).toHaveBeenCalledWith('SELECT jti FROM user_token_families WHERE jti = ?', [
      'lookup-me',
    ]);
  });

  it('names its partition when it has to wrap a raw database', async () => {
    const failing = {
      prepare: () => {
        const fail = async () => {
          throw new Error('d1 down');
        };
        const statement = { bind: () => statement, first: fail, all: fail, run: fail, raw: fail };
        return statement;
      },
    };
    await expect(
      listRefreshTokenFamiliesByUser(failing as never, { tenantId: 't1', userId: 'u1' })
    ).rejects.toThrow(/\[refresh-token-family-index\]/);
  });

  it('waits for the insert of a new row and of an expiry update', async () => {
    for (const run of [
      (db: DatabaseAdapter) => recordRefreshTokenFamilyIndex(db, rec()),
      (db: DatabaseAdapter) => updateRefreshTokenFamilyIndexExpiry(db, rec()),
    ]) {
      let finish: (() => void) | undefined;
      const slow = {
        ...adapter,
        queryOne: async () => null,
        execute: () =>
          new Promise((resolve) => {
            finish = () => resolve({ success: true, rowsAffected: 1 });
          }),
      } as unknown as DatabaseAdapter;
      let done = false;
      const pending = run(slow).then(() => {
        done = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(done).toBe(false);
      finish?.();
      await pending;
      expect(done).toBe(true);
    }
  });
});

describe('updateRefreshTokenFamilyIndexExpiry', () => {
  const upd = (expiresAt: number, over: Record<string, unknown> = {}) =>
    updateRefreshTokenFamilyIndexExpiry(adapter, { ...rec({ expiresAt }), ...over });

  it('creates the row when the update lands before the issuance record', async () => {
    await upd(NOW + 7000);
    expect(row('j1')).toEqual({
      jti: 'j1',
      tenant_id: 't1',
      user_id: 'u1',
      client_id: 'c1',
      generation: 2,
      expires_at: NOW + 7000,
      is_revoked: 0,
    });
  });

  it('moves the expiry later only', async () => {
    seed([{ jti: 'j1', expires_at: NOW + 1000 }]);
    await upd(NOW + 2000);
    expect(row('j1').expires_at).toBe(NOW + 2000);
    await upd(NOW + 1500);
    expect(row('j1').expires_at).toBe(NOW + 2000);
    await upd(NOW + 2000);
    expect(row('j1').expires_at).toBe(NOW + 2000);
  });

  it('never revives a revoked or expired (0) row', async () => {
    seed([
      { jti: 'revoked', expires_at: NOW + 1000, is_revoked: 1 },
      { jti: 'expired', expires_at: 0 },
    ]);
    await upd(NOW + 9000, { jti: 'revoked' });
    await upd(NOW + 9000, { jti: 'expired' });
    expect(row('revoked').expires_at).toBe(NOW + 1000);
    expect(row('expired').expires_at).toBe(0);
  });

  it('does not touch a row of another tenant', async () => {
    seed([{ jti: 'j1', tenant_id: 'other', expires_at: NOW + 1000 }]);
    await upd(NOW + 9000, { tenantId: 't1' });
    expect(row('j1')).toMatchObject({ tenant_id: 'other', expires_at: NOW + 1000 });
  });
});

describe('listRefreshTokenFamiliesByUser', () => {
  beforeEach(() => {
    seed([
      { jti: 'active-c1', client_id: 'c1', generation: 1 },
      { jti: 'active-c2', client_id: 'c2', generation: 2 },
      { jti: 'expired', client_id: 'c1', expires_at: NOW - 1 },
      { jti: 'boundary', client_id: 'c1', expires_at: NOW },
      { jti: 'revoked', client_id: 'c1', is_revoked: 1 },
      { jti: 'revoked-expired', client_id: 'c1', is_revoked: 1, expires_at: 0 },
      { jti: 'other-user', user_id: 'u2' },
      { jti: 'other-tenant', tenant_id: 't2' },
    ]);
  });
  const list = (over: Record<string, unknown> = {}) =>
    listRefreshTokenFamiliesByUser(adapter, { tenantId: 't1', userId: 'u1', ...over });

  it('lists every family of the tenant and user by default, with only jti, client and generation', async () => {
    const rows = await list();
    expect(jtis(rows)).toEqual([
      'active-c1',
      'active-c2',
      'boundary',
      'expired',
      'revoked',
      'revoked-expired',
    ]);
    expect(rows.find((r) => r.jti === 'active-c2')).toEqual({
      jti: 'active-c2',
      client_id: 'c2',
      generation: 2,
    });
  });

  it('filters by client, and ignores an empty client id', async () => {
    expect(jtis(await list({ clientId: 'c2' }))).toEqual(['active-c2']);
    expect(await list({ clientId: '' })).toHaveLength(6);
    expect(await list({ clientId: null })).toHaveLength(6);
  });

  it('activeOnly keeps unrevoked families that expire after now, strictly', async () => {
    expect(jtis(await list({ activeOnly: true, nowMs: NOW }))).toEqual(['active-c1', 'active-c2']);
    expect(jtis(await list({ activeOnly: true, nowMs: NOW - 1 }))).toEqual([
      'active-c1',
      'active-c2',
      'boundary',
    ]);
  });

  it('activeOnly defaults to the current time', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      expect(jtis(await list({ activeOnly: true }))).toEqual(['active-c1', 'active-c2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unrevokedOnly keeps unrevoked families whatever their expiry', async () => {
    expect(jtis(await list({ unrevokedOnly: true }))).toEqual([
      'active-c1',
      'active-c2',
      'boundary',
      'expired',
    ]);
  });

  it('activeOnly wins over unrevokedOnly', async () => {
    expect(jtis(await list({ activeOnly: true, unrevokedOnly: true, nowMs: NOW }))).toEqual([
      'active-c1',
      'active-c2',
    ]);
  });
});

describe('bulk user updates', () => {
  beforeEach(() => {
    seed([
      { jti: 'a', client_id: 'c1' },
      { jti: 'b', client_id: 'c2' },
      { jti: 'other-user', user_id: 'u2' },
      { jti: 'other-tenant', tenant_id: 't2' },
    ]);
  });

  it('expires every family of the user, or one client, and reports the count', async () => {
    expect(
      await expireRefreshTokenFamiliesByUser(adapter, {
        tenantId: 't1',
        userId: 'u1',
        clientId: 'c2',
      })
    ).toBe(1);
    expect(row('b').expires_at).toBe(0);
    expect(row('a').expires_at).toBe(NOW + 1000);
    expect(await expireRefreshTokenFamiliesByUser(adapter, { tenantId: 't1', userId: 'u1' })).toBe(
      2
    );
    expect(row('a').expires_at).toBe(0);
    expect(row('other-user').expires_at).toBe(NOW + 1000);
    expect(row('other-tenant').expires_at).toBe(NOW + 1000);
  });

  it('treats an empty client id as no filter when expiring', async () => {
    expect(
      await expireRefreshTokenFamiliesByUser(adapter, {
        tenantId: 't1',
        userId: 'u1',
        clientId: '',
      })
    ).toBe(2);
  });

  it('revokes every family of the user, or one client, and reports the count', async () => {
    expect(
      await revokeRefreshTokenFamiliesByUser(adapter, {
        tenantId: 't1',
        userId: 'u1',
        clientId: 'c1',
      })
    ).toBe(1);
    expect(row('a').is_revoked).toBe(1);
    expect(row('b').is_revoked).toBe(0);
    expect(await revokeRefreshTokenFamiliesByUser(adapter, { tenantId: 't1', userId: 'u1' })).toBe(
      2
    );
    expect(row('b').is_revoked).toBe(1);
    expect(row('a').expires_at).toBe(NOW + 1000);
    expect(row('other-user').is_revoked).toBe(0);
    expect(row('other-tenant').is_revoked).toBe(0);
  });

  it('treats an empty client id as no filter when revoking', async () => {
    expect(
      await revokeRefreshTokenFamiliesByUser(adapter, {
        tenantId: 't1',
        userId: 'u1',
        clientId: null,
      })
    ).toBe(2);
  });
});

describe('markRefreshTokenFamiliesRevoked', () => {
  it('marks exactly the given jtis of the tenant and sums the affected rows', async () => {
    seed([{ jti: 'a' }, { jti: 'b' }, { jti: 'c' }, { jti: 'other-tenant', tenant_id: 't2' }]);
    expect(
      await markRefreshTokenFamiliesRevoked(adapter, {
        tenantId: 't1',
        jtis: ['a', 'b', 'other-tenant', 'missing'],
      })
    ).toBe(2);
    expect(row('a').is_revoked).toBe(1);
    expect(row('b').is_revoked).toBe(1);
    expect(row('c').is_revoked).toBe(0);
    expect(row('other-tenant').is_revoked).toBe(0);
  });

  it('does nothing for an empty list', async () => {
    const execute = vi.spyOn(adapter, 'execute');
    expect(await markRefreshTokenFamiliesRevoked(adapter, { tenantId: 't1', jtis: [] })).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('chunks 90 parameters per statement and still marks every row', async () => {
    const ids = Array.from({ length: 181 }, (_, i) => `j${String(i).padStart(3, '0')}`);
    seed(ids.map((jti) => ({ jti })));
    const execute = vi.spyOn(adapter, 'execute');
    expect(await markRefreshTokenFamiliesRevoked(adapter, { tenantId: 't1', jtis: ids })).toBe(181);
    expect(execute.mock.calls.map(([, params]) => (params as unknown[]).length - 1)).toEqual([
      90, 90, 1,
    ]);
    expect(all().every((r) => r.is_revoked === 1)).toBe(true);
    execute.mockClear();
    await markRefreshTokenFamiliesRevoked(adapter, { tenantId: 't1', jtis: ids.slice(0, 90) });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('getRefreshTokenFamilyGenerationStats', () => {
  beforeEach(() => {
    seed([
      { jti: 'g1-active', generation: 1, expires_at: NOW + 1 },
      { jti: 'g1-expired', generation: 1, expires_at: NOW },
      { jti: 'g1-revoked', generation: 1, is_revoked: 1, expires_at: NOW + 1 },
      { jti: 'g2-active-c2', generation: 2, client_id: 'c2', expires_at: NOW + 1 },
      { jti: 'g2-revoked-expired', generation: 2, is_revoked: 1, expires_at: 0 },
      { jti: 'other-tenant', tenant_id: 't2', generation: 3 },
    ]);
  });

  it('counts total, active, revoked and expired per generation, newest first', async () => {
    const stats = await getRefreshTokenFamilyGenerationStats(adapter, {
      tenantId: 't1',
      nowMs: NOW,
    });
    expect(stats.map((s) => ({ ...s }))).toEqual([
      { generation: 2, total: 2, active: 1, revoked: 1, expired: 1 },
      { generation: 1, total: 3, active: 1, revoked: 1, expired: 1 },
    ]);
  });

  it('narrows to one client', async () => {
    const stats = await getRefreshTokenFamilyGenerationStats(adapter, {
      tenantId: 't1',
      clientId: 'c2',
      nowMs: NOW,
    });
    expect(stats.map((s) => ({ ...s }))).toEqual([
      { generation: 2, total: 1, active: 1, revoked: 0, expired: 0 },
    ]);
  });

  it('uses the given clock for active and expired', async () => {
    const stats = await getRefreshTokenFamilyGenerationStats(adapter, {
      tenantId: 't1',
      nowMs: NOW + 1,
    });
    expect(stats.find((s) => s.generation === 1)).toMatchObject({ active: 0, expired: 3 });
  });
});

describe('countActiveRefreshTokenFamiliesByGeneration', () => {
  beforeEach(() => {
    seed([
      { jti: 'a', generation: 3, client_id: 'c1', expires_at: NOW + 1 },
      { jti: 'b', generation: 3, client_id: 'c2', expires_at: NOW + 1 },
      { jti: 'expired', generation: 3, expires_at: NOW },
      { jti: 'revoked', generation: 3, is_revoked: 1, expires_at: NOW + 1 },
      { jti: 'other-gen', generation: 4, expires_at: NOW + 1 },
      { jti: 'other-tenant', generation: 3, tenant_id: 't2', expires_at: NOW + 1 },
    ]);
  });

  it('counts unrevoked, unexpired families of one generation', async () => {
    expect(
      await countActiveRefreshTokenFamiliesByGeneration(adapter, {
        tenantId: 't1',
        generation: 3,
        nowMs: NOW,
      })
    ).toBe(2);
    expect(
      await countActiveRefreshTokenFamiliesByGeneration(adapter, {
        tenantId: 't1',
        generation: 9,
        nowMs: NOW,
      })
    ).toBe(0);
  });

  it('narrows to a client, ignoring an empty client id', async () => {
    expect(
      await countActiveRefreshTokenFamiliesByGeneration(adapter, {
        tenantId: 't1',
        generation: 3,
        nowMs: NOW,
        clientId: 'c2',
      })
    ).toBe(1);
    expect(
      await countActiveRefreshTokenFamiliesByGeneration(adapter, {
        tenantId: 't1',
        generation: 3,
        nowMs: NOW,
        clientId: '',
      })
    ).toBe(2);
  });

  it('returns 0 when the query has no row', async () => {
    const empty = { ...adapter, queryOne: async () => null } as DatabaseAdapter;
    expect(
      await countActiveRefreshTokenFamiliesByGeneration(empty, {
        tenantId: 't1',
        generation: 3,
        nowMs: NOW,
      })
    ).toBe(0);
  });
});

describe('deleteRefreshTokenFamiliesByGeneration', () => {
  beforeEach(() => {
    seed([
      { jti: 'a', generation: 1, client_id: 'c1' },
      { jti: 'b', generation: 1, client_id: 'c2' },
      { jti: 'c', generation: 2 },
      { jti: 'other-tenant', generation: 1, tenant_id: 't2' },
    ]);
  });

  it('deletes a generation of the tenant, optionally one client, and reports the count', async () => {
    expect(
      await deleteRefreshTokenFamiliesByGeneration(adapter, {
        tenantId: 't1',
        generation: 1,
        clientId: 'c2',
      })
    ).toBe(1);
    expect(all().map((r) => r.jti)).toEqual(['a', 'c', 'other-tenant']);
    expect(
      await deleteRefreshTokenFamiliesByGeneration(adapter, {
        tenantId: 't1',
        generation: 1,
        clientId: '',
      })
    ).toBe(1);
    expect(all().map((r) => r.jti)).toEqual(['c', 'other-tenant']);
  });
});
