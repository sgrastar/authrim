import { describe, expect, it } from 'vitest';
import {
  PostgresTokenRevocationStore,
  TOKEN_REVOCATION_LIFETIME_OUT_OF_RANGE,
  createTokenRevocationObligationSettler,
} from '../postgres-token-revocation';
import { TOKEN_REVOCATION_MAX_TTL_SECONDS } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { databaseUrl, openTokenStateTables, type TokenStateTables } from './token-state-pg-fixture';

async function withTables(run: (tables: TokenStateTables) => Promise<void>): Promise<void> {
  const tables = await openTokenStateTables();
  try {
    await run(tables);
  } finally {
    await tables.close();
  }
}

type Row = { reason: string; revoked_at_ms: string; expires_at_ms: string };

async function stored(tables: TokenStateTables, jti: string): Promise<Row | undefined> {
  const result = await tables.first.query(
    `SELECT reason, revoked_at_ms::text AS revoked_at_ms, expires_at_ms::text AS expires_at_ms
       FROM authrim_aws_revoked_tokens WHERE tenant_id = 'tenant-a' AND jti = $1`,
    [jti]
  );
  return result.rows[0] as Row | undefined;
}

const DAY = 24 * 60 * 60;

describe.skipIf(!databaseUrl)('PostgreSQL token revocation (two connections)', () => {
  it('records a revocation that the other connection reads, for its tenant only', async () => {
    await withTables(async (tables) => {
      const one = new PostgresTokenRevocationStore(tables.one);
      const two = new PostgresTokenRevocationStore(tables.two);
      const before = Date.now();
      const { expiresAtMs } = await one.revoke({
        tenantId: 'tenant-a',
        jti: 'at-1',
        ttlSeconds: 3600,
        reason: 'Authorization code replay',
      });
      expect(expiresAtMs).toBeGreaterThanOrEqual(before + 3600 * 1000 - 1000);
      expect(await two.isRevoked({ tenantId: 'tenant-a', jti: 'at-1' })).toBe(true);
      expect(await two.isRevoked({ tenantId: 'tenant-b', jti: 'at-1' })).toBe(false);
      expect(await two.isRevoked({ tenantId: 'tenant-a', jti: 'at-2' })).toBe(false);
    });
  });

  it('keeps the later expiry whichever write comes last, and its reason and first time', async () => {
    await withTables(async (tables) => {
      const one = new PostgresTokenRevocationStore(tables.one);
      const two = new PostgresTokenRevocationStore(tables.two);
      const long = await one.revoke({
        tenantId: 'tenant-a',
        jti: 'j',
        ttlSeconds: 30 * DAY,
        reason: 'long',
      });
      const first = await stored(tables, 'j');
      const short = await two.revoke({
        tenantId: 'tenant-a',
        jti: 'j',
        ttlSeconds: 60,
        reason: 'short',
      });
      // The answer is what the store holds, not what this writer asked for.
      expect(short.expiresAtMs).toBe(long.expiresAtMs);
      expect(await stored(tables, 'j')).toEqual(first);

      const longer = await two.revoke({
        tenantId: 'tenant-a',
        jti: 'j',
        ttlSeconds: 60 * DAY,
        reason: 'longer',
      });
      expect(longer.expiresAtMs).toBeGreaterThan(long.expiresAtMs);
      const extended = await stored(tables, 'j');
      expect(extended?.reason).toBe('longer');
      // Extending a live entry keeps when it was first revoked.
      expect(extended?.revoked_at_ms).toBe(first?.revoked_at_ms);
    });
  });

  it('leaves the longer revocation when a short and a long write race', async () => {
    await withTables(async (tables) => {
      const one = new PostgresTokenRevocationStore(tables.one);
      const two = new PostgresTokenRevocationStore(tables.two);
      for (let round = 0; round < 10; round++) {
        const jti = `race-${round}`;
        const short = () =>
          one.revoke({ tenantId: 'tenant-a', jti, ttlSeconds: 60, reason: 'short' });
        const long = () =>
          two.revoke({ tenantId: 'tenant-a', jti, ttlSeconds: 90 * DAY, reason: 'long' });
        // Either write may be sent first.
        const answers = await Promise.all(round % 2 === 1 ? [long(), short()] : [short(), long()]);
        const row = await stored(tables, jti);
        expect(row?.reason).toBe('long');
        expect(Number(row?.expires_at_ms)).toBe(Math.max(...answers.map((a) => a.expiresAtMs)));
        expect(Number(row?.expires_at_ms)).toBeGreaterThan(Date.now() + 89 * DAY * 1000);
      }
    });
  });

  it('replaces an expired entry as a new revocation, and prunes only expired entries', async () => {
    await withTables(async (tables) => {
      const store = new PostgresTokenRevocationStore(tables.one);
      await store.revoke({ tenantId: 'tenant-a', jti: 'old', ttlSeconds: 3600, reason: 'old' });
      await store.revoke({ tenantId: 'tenant-a', jti: 'live', ttlSeconds: 3600, reason: 'live' });
      await tables.first.query(
        `UPDATE authrim_aws_revoked_tokens
            SET revoked_at_ms = 1000, expires_at_ms = 2000 WHERE jti = 'old'`
      );
      expect(await store.isRevoked({ tenantId: 'tenant-a', jti: 'old' })).toBe(false);
      expect(await store.pruneExpired(10)).toBe(1);
      expect(await stored(tables, 'old')).toBeUndefined();
      expect(await stored(tables, 'live')).toBeDefined();

      await tables.first.query(
        `INSERT INTO authrim_aws_revoked_tokens VALUES ('tenant-a', 'again', 'old', 1000, 2000)`
      );
      await store.revoke({ tenantId: 'tenant-a', jti: 'again', ttlSeconds: 60, reason: 'new' });
      const replaced = await stored(tables, 'again');
      expect(replaced?.reason).toBe('new');
      expect(Number(replaced?.revoked_at_ms)).toBeGreaterThan(2000);
      expect(await store.isRevoked({ tenantId: 'tenant-a', jti: 'again' })).toBe(true);
    });
  });

  it('refuses a lifetime it cannot keep instead of shortening it', async () => {
    await withTables(async (tables) => {
      const store = new PostgresTokenRevocationStore(tables.one);
      for (const ttlSeconds of [0, -1, 1.5, TOKEN_REVOCATION_MAX_TTL_SECONDS + 1]) {
        await expect(
          store.revoke({ tenantId: 'tenant-a', jti: 'x', ttlSeconds, reason: 'r' })
        ).rejects.toThrow(TOKEN_REVOCATION_LIFETIME_OUT_OF_RANGE);
      }
      await expect(
        store.revoke({
          tenantId: 'tenant-a',
          jti: 'x',
          ttlSeconds: TOKEN_REVOCATION_MAX_TTL_SECONDS,
          reason: 'r',
        })
      ).resolves.toBeDefined();
      expect(await stored(tables, 'x')).toBeDefined();
    });
  });

  it('acknowledges a code obligation with the expiry the store holds', async () => {
    await withTables(async (tables) => {
      const store = new PostgresTokenRevocationStore(tables.one);
      const settler = createTokenRevocationObligationSettler(store);
      await store.revoke({ tenantId: 'tenant-a', jti: 'at', ttlSeconds: 10 * DAY, reason: 'r' });
      const answer = await settler.revokeAccessToken({
        tenantId: 'tenant-a',
        jti: 'at',
        ttlSeconds: 60,
        reason: 'Authorization code replay',
      });
      expect(answer.kind).toBe('acknowledged');
      expect(answer.kind === 'acknowledged' && answer.expiresAt).toBeGreaterThan(
        Date.now() + 9 * DAY * 1000
      );
    });
  });
});
