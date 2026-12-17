import { describe, expect, it } from 'vitest';
import {
  OIDC_SID_ALIAS_MISMATCH,
  PostgresSessionClientStore,
  SESSION_CLIENT_RETENTION_MS,
  oidcSidAliasId,
} from '../postgres-session-clients';
import { databaseUrl, openTokenStateTables, type TokenStateTables } from './token-state-pg-fixture';

async function withTables(run: (tables: TokenStateTables) => Promise<void>): Promise<void> {
  const tables = await openTokenStateTables();
  try {
    await run(tables);
  } finally {
    await tables.close();
  }
}

async function count(tables: TokenStateTables, sql: string, values: unknown[] = []) {
  const result = await tables.first.query(`SELECT count(*)::int AS n FROM ${sql}`, values);
  return (result.rows[0] as { n: number }).n;
}

async function expiries(tables: TokenStateTables, sessionId: string) {
  const result = await tables.first.query(
    `SELECT client_id, expires_at_ms::text AS expires_at_ms FROM authrim_aws_session_clients
      WHERE session_id = $1 ORDER BY client_id`,
    [sessionId]
  );
  return Object.fromEntries(
    (result.rows as Array<{ client_id: string; expires_at_ms: string }>).map((row) => [
      row.client_id,
      Number(row.expires_at_ms),
    ])
  );
}

const T = 'tenant-a';

describe.skipIf(!databaseUrl)('PostgreSQL session clients (two connections)', () => {
  it('registers a client with its sid alias, and the other connection reads both', async () => {
    await withTables(async (tables) => {
      const one = new PostgresSessionClientStore(tables.one);
      const two = new PostgresSessionClientStore(tables.two);
      const record = await one.register({
        tenantId: T,
        sessionId: 'session-1',
        clientId: 'rp-a',
        oidcSid: 'sid-a',
        oidcSub: 'pairwise-a',
      });
      expect(record).toMatchObject({
        tenant_id: T,
        session_id: 'session-1',
        client_id: 'rp-a',
        oidc_sid: 'sid-a',
        oidc_sub: 'pairwise-a',
        last_seen_at: null,
      });
      expect(record.first_token_at).toBe(record.last_token_at);
      expect(await two.list({ tenantId: T, sessionId: 'session-1' })).toEqual([record]);
      expect(await two.resolveOidcSid({ tenantId: T, oidcSid: 'sid-a' })).toBe('session-1');
      expect(await two.resolveOidcSid({ tenantId: 'tenant-b', oidcSid: 'sid-a' })).toBeNull();
      expect(await two.list({ tenantId: 'tenant-b', sessionId: 'session-1' })).toEqual([]);
      const alias = await tables.first.query(
        `SELECT id, payload FROM authrim_aws_transient_state WHERE kind = 'oidc_sid_alias'`
      );
      expect(alias.rows).toEqual([
        { id: oidcSidAliasId(T, 'sid-a'), payload: { sessionId: 'session-1' } },
      ]);
    });
  });

  it('keeps a record identity and its sid on a repeated registration, and moves every expiry on', async () => {
    await withTables(async (tables) => {
      const store = new PostgresSessionClientStore(tables.one);
      const first = await store.register({
        tenantId: T,
        sessionId: 's',
        clientId: 'rp-a',
        oidcSid: 'sid-a',
      });
      await store.register({ tenantId: T, sessionId: 's', clientId: 'rp-b' });
      // Pull the expiries back so a later registration visibly moves them.
      await tables.first.query(
        `UPDATE authrim_aws_session_clients SET expires_at_ms = expires_at_ms - 100000`
      );
      const before = await expiries(tables, 's');
      const again = await store.register({ tenantId: T, sessionId: 's', clientId: 'rp-a' });
      expect(again.id).toBe(first.id);
      expect(again.oidc_sid).toBe('sid-a');
      expect(again.first_token_at).toBe(first.first_token_at);
      const after = await expiries(tables, 's');
      expect(after['rp-a']).toBeGreaterThan(before['rp-a']);
      expect(after['rp-b']).toBeGreaterThan(before['rp-b']);
      expect(after['rp-b']).toBeLessThanOrEqual(Date.now() + SESSION_CLIENT_RETENTION_MS + 1000);
    });
  });

  it('refuses a sid that names another live session, writing nothing', async () => {
    await withTables(async (tables) => {
      const store = new PostgresSessionClientStore(tables.one);
      await store.register({ tenantId: T, sessionId: 's1', clientId: 'rp', oidcSid: 'sid' });
      await expect(
        store.register({ tenantId: T, sessionId: 's2', clientId: 'rp', oidcSid: 'sid' })
      ).rejects.toThrow(OIDC_SID_ALIAS_MISMATCH);
      // The client record of the refused registration was rolled back with the alias.
      expect(await count(tables, `authrim_aws_session_clients WHERE session_id = 's2'`)).toBe(0);
      expect(await store.resolveOidcSid({ tenantId: T, oidcSid: 'sid' })).toBe('s1');
    });
  });

  it('lets an expired alias and an expired record be taken over as new', async () => {
    await withTables(async (tables) => {
      const store = new PostgresSessionClientStore(tables.one);
      const old = await store.register({
        tenantId: T,
        sessionId: 's1',
        clientId: 'rp',
        oidcSid: 'sid',
      });
      await tables.first.query(
        `UPDATE authrim_aws_transient_state SET created_at_ms = 1000, expires_at_ms = 2000`
      );
      await tables.first.query(
        `UPDATE authrim_aws_session_clients SET expires_at_ms = 2000, last_seen_at = 5`
      );
      expect(await store.list({ tenantId: T, sessionId: 's1' })).toEqual([]);
      expect(await store.resolveOidcSid({ tenantId: T, oidcSid: 'sid' })).toBeNull();
      await store.register({ tenantId: T, sessionId: 's2', clientId: 'rp', oidcSid: 'sid' });
      expect(await store.resolveOidcSid({ tenantId: T, oidcSid: 'sid' })).toBe('s2');
      const renewed = await store.register({ tenantId: T, sessionId: 's1', clientId: 'rp' });
      expect(renewed.id).not.toBe(old.id);
      expect(renewed.oidc_sid).toBeUndefined();
      expect(renewed.last_seen_at).toBeNull();
    });
  });

  it('lets exactly one of two sessions racing for the same sid have it', async () => {
    await withTables(async (tables) => {
      const one = new PostgresSessionClientStore(tables.one);
      const two = new PostgresSessionClientStore(tables.two);
      for (let round = 0; round < 10; round++) {
        const sid = `sid-${round}`;
        const results = await Promise.allSettled([
          one.register({ tenantId: T, sessionId: `a-${round}`, clientId: 'rp', oidcSid: sid }),
          two.register({ tenantId: T, sessionId: `b-${round}`, clientId: 'rp', oidcSid: sid }),
        ]);
        const won = results.filter((r) => r.status === 'fulfilled');
        expect(won).toHaveLength(1);
        const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect(String(lost.reason)).toContain(OIDC_SID_ALIAS_MISMATCH);
        const owner = (won[0] as PromiseFulfilledResult<{ session_id: string }>).value.session_id;
        expect(await one.resolveOidcSid({ tenantId: T, oidcSid: sid })).toBe(owner);
        expect(
          await count(tables, `authrim_aws_session_clients WHERE session_id IN ($1, $2)`, [
            `a-${round}`,
            `b-${round}`,
          ])
        ).toBe(1);
      }
    });
  });

  it('keeps one record when the same client registers twice at once', async () => {
    await withTables(async (tables) => {
      const one = new PostgresSessionClientStore(tables.one);
      const two = new PostgresSessionClientStore(tables.two);
      const [a, b] = await Promise.all([
        one.register({ tenantId: T, sessionId: 's', clientId: 'rp', oidcSid: 'sid' }),
        two.register({ tenantId: T, sessionId: 's', clientId: 'rp', oidcSid: 'sid' }),
      ]);
      expect(a.id).toBe(b.id);
      expect(await one.list({ tenantId: T, sessionId: 's' })).toHaveLength(1);
      expect(await count(tables, `authrim_aws_transient_state WHERE kind = 'oidc_sid_alias'`)).toBe(
        1
      );
    });
  });

  it('purges ended sessions and only the aliases still naming them; never throws', async () => {
    await withTables(async (tables) => {
      const store = new PostgresSessionClientStore(tables.one);
      await store.register({ tenantId: T, sessionId: 'ended', clientId: 'rp-a', oidcSid: 'sid-1' });
      await store.register({ tenantId: T, sessionId: 'ended', clientId: 'rp-b', oidcSid: 'sid-2' });
      await store.register({ tenantId: T, sessionId: 'live', clientId: 'rp-a', oidcSid: 'sid-3' });
      // sid-2's alias was since taken over by another session: it is left alone.
      await tables.first.query(
        `UPDATE authrim_aws_transient_state SET payload = '{"sessionId":"other"}'::jsonb
          WHERE id = $1`,
        [oidcSidAliasId(T, 'sid-2')]
      );
      await store.purgeEndedSessions({ tenantId: T, sessionIds: ['ended', 'ended'] });
      expect(await store.list({ tenantId: T, sessionId: 'ended' })).toEqual([]);
      expect(await store.list({ tenantId: T, sessionId: 'live' })).toHaveLength(1);
      expect(await store.resolveOidcSid({ tenantId: T, oidcSid: 'sid-1' })).toBeNull();
      expect(await store.resolveOidcSid({ tenantId: T, oidcSid: 'sid-2' })).toBe('other');
      expect(await store.resolveOidcSid({ tenantId: T, oidcSid: 'sid-3' })).toBe('live');

      await expect(
        store.purgeEndedSessions({ tenantId: 'Not A Tenant', sessionIds: ['live'] })
      ).resolves.toBeUndefined();
      await tables.first.query('DROP TABLE authrim_aws_session_clients');
      await expect(
        store.purgeEndedSessions({ tenantId: T, sessionIds: ['live'] })
      ).resolves.toBeUndefined();
    });
  });

  it('prunes only expired records', async () => {
    await withTables(async (tables) => {
      const store = new PostgresSessionClientStore(tables.one);
      await store.register({ tenantId: T, sessionId: 's', clientId: 'old' });
      await store.register({ tenantId: T, sessionId: 's', clientId: 'live' });
      await tables.first.query(
        `UPDATE authrim_aws_session_clients SET expires_at_ms = 2000 WHERE client_id = 'old'`
      );
      expect(await store.pruneExpired(10)).toBe(1);
      expect((await store.list({ tenantId: T, sessionId: 's' })).map((r) => r.client_id)).toEqual([
        'live',
      ]);
      await expect(store.pruneExpired(0)).rejects.toThrow();
    });
  });
});
