import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import type { LogArchiveRecord } from '@authrim/ar-lib-logging/iceberg';
import {
  createDeletedTenantCheck,
  excludeDeletedTenants,
} from '../log-archive-cold-transfer-deleted-tenants';

function coreWith(states: Record<string, string>) {
  const asked: string[] = [];
  const queries: number[] = [];
  const state = { ...states };
  const adapter = {
    async query(_sql: string, params: unknown[]) {
      asked.push(...params.map(String));
      queries.push(params.length);
      return params.filter((id) => state[String(id)] === 'deleted').map((id) => ({ id }));
    },
  } as unknown as DatabaseAdapter;
  return { adapter, asked, state, queries };
}

describe('createDeletedTenantCheck', () => {
  it('is true only for a row in the deleted state; platform and unknown tenants are not', async () => {
    const { adapter, asked } = coreWith({ gone: 'deleted', live: 'active', susp: 'suspended' });
    const check = createDeletedTenantCheck(adapter);
    expect(await check('gone')).toBe(true);
    expect(await check('live')).toBe(false);
    expect(await check('susp')).toBe(false);
    expect(await check('unknown')).toBe(false);
    expect(await check('platform')).toBe(false);
    expect(asked).not.toContain('platform');
  });

  it('looks a whole page of tenants up with one query', async () => {
    const { adapter, queries } = coreWith({ gone: 'deleted' });
    const check = createDeletedTenantCheck(adapter);
    await check.prefetch(['gone', 'a', 'b', 'a', 'platform']);
    expect(queries).toEqual([3]);
    expect(await check('gone')).toBe(true);
    expect(await check('a')).toBe(false);
    expect(queries).toEqual([3]);
  });

  it('remembers a deleted tenant and asks again about a live one only after a minute', async () => {
    const { adapter, asked, state } = coreWith({ a: 'active', gone: 'deleted' });
    let clock = 1_000;
    const check = createDeletedTenantCheck(adapter, () => clock);
    expect(await check('gone')).toBe(true);
    expect(await check('gone')).toBe(true);
    expect(asked.filter((id) => id === 'gone')).toHaveLength(1);
    expect(await check('a')).toBe(false);
    expect(await check('a')).toBe(false);
    expect(asked.filter((id) => id === 'a')).toHaveLength(1);
    state.a = 'deleted';
    expect(await check('a')).toBe(false);
    clock += 61_000;
    expect(await check('a')).toBe(true);
  });
});

describe('excludeDeletedTenants', () => {
  const row = { event_id: 'e' } as unknown as LogArchiveRecord;
  const scope = (tenantId: string) => ({ tenantId });
  const make = (deleted: Set<string>) => {
    const calls = { read: 0, recheck: 0 };
    const ports = excludeDeletedTenants(
      async (id) => deleted.has(id),
      (s: { tenantId: string }) => s.tenantId,
      {
        readHotDay: async function* () {
          calls.read++;
          yield [row];
        },
        recheck: async (_s, rows) => {
          calls.recheck++;
          return [...rows];
        },
      }
    );
    return { ports, calls };
  };

  it('reads and rechecks a live tenant as before', async () => {
    const { ports, calls } = make(new Set());
    const batches: LogArchiveRecord[][] = [];
    for await (const b of ports.readHotDay(scope('t'), 0, 1)) batches.push(b);
    expect(batches).toEqual([[row]]);
    expect(await ports.recheck(scope('t'), [row])).toEqual([row]);
    expect(calls).toEqual({ read: 1, recheck: 1 });
  });

  it('reads nothing of a deleted tenant and refuses its rows at the recheck', async () => {
    const { ports, calls } = make(new Set(['gone']));
    const batches: LogArchiveRecord[][] = [];
    for await (const b of ports.readHotDay(scope('gone'), 0, 1)) batches.push(b);
    expect(batches).toEqual([]);
    expect(await ports.recheck(scope('gone'), [row])).toEqual([]);
    expect(calls).toEqual({ read: 0, recheck: 0 });
  });

  it('stops a tenant deleted while its chunk waited', async () => {
    const deleted = new Set<string>();
    const { ports } = make(deleted);
    expect(await ports.recheck(scope('t'), [row])).toEqual([row]);
    deleted.add('t');
    expect(await ports.recheck(scope('t'), [row])).toEqual([]);
  });
});
