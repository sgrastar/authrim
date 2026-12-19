/**
 * A replayed code's access token revocation is settled on the database's clock: the token's expiry
 * and the expiry the revocation store answers are database times, so a process clock running
 * ahead of or behind the database must neither keep the obligation pending nor shorten the
 * revocation below the token's life. And a code whose settlement fails is moved out of the due
 * set for a while, so the codes behind it are reached.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PostgresAuthorizationCodeStore,
  sweepAuthorizationCodes,
} from '../postgres-authorization-code';
import {
  PostgresTokenRevocationStore,
  createTokenRevocationObligationSettler,
} from '../postgres-token-revocation';
import { codeHash, codeRequest, consumeRequest } from './authorization-code-pg-fixture';
import { withFamilyTables, type FamilyTables } from './refresh-family-pg-fixture';

// Named here, not only through the fixture: the CI job selects the PostgreSQL test files by it.
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

const TOKEN_LIFE_MS = 3_600_000;
const SKEW_MS = 10 * 60_000;

async function databaseNow(tables: FamilyTables): Promise<number> {
  const result = await tables.first.query(
    'SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text AS now_ms'
  );
  return Number((result.rows[0] as { now_ms: string }).now_ms);
}

/** A code whose redeemer abandoned the access token it minted, which expires in an hour. */
async function abandonedCode(
  tables: FamilyTables,
  tokenExpiresAtMs: number,
  jti = 'at-skewed'
): Promise<string> {
  const request = codeRequest();
  await new PostgresAuthorizationCodeStore(tables.one).store(request);
  const authority = new PostgresAuthorizationCodeStore(tables.one).authority();
  await authority.consumeCodeRpc(consumeRequest(request.code, 'redeemer'));
  await expect(
    authority.abandonIssuedTokensRpc({
      tenantId: 'tenant-a',
      code: request.code,
      redemptionId: 'redeemer',
      accessTokenJti: jti,
      accessTokenExpiresAtMs: tokenExpiresAtMs,
    })
  ).resolves.toMatchObject({ v: 1, result: 'held', pending: 1 });
  return request.code;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.skipIf(!databaseUrl)('settlement against a skewed process clock', () => {
  it.each([
    ['ahead of', SKEW_MS],
    ['behind', -SKEW_MS],
  ])('settles a revocation with the process clock %s the database', async (_name, skew) => {
    await withFamilyTables(async (tables) => {
      const tokenExpiresAtMs = (await databaseNow(tables)) + TOKEN_LIFE_MS;
      const code = await abandonedCode(tables, tokenExpiresAtMs);
      const realNow = Date.now.bind(Date);
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);

      const settler = createTokenRevocationObligationSettler(
        new PostgresTokenRevocationStore(tables.two)
      );
      await expect(sweepAuthorizationCodes(tables.two, { settler })).resolves.toMatchObject({
        attempted: 1,
        pending: 0,
        failed: 0,
      });
      const obligations = await tables.first.query(
        'SELECT obligations FROM authrim_aws_authorization_codes WHERE code_sha256 = $1',
        [codeHash(code)]
      );
      expect((obligations.rows[0] as { obligations: unknown[] }).obligations).toEqual([
        expect.objectContaining({ kind: 'access', jti: 'at-skewed', state: 'settled' }),
      ]);
      // The revocation outlives the token, whichever way the process clock is off.
      const revoked = await tables.first.query(
        "SELECT expires_at_ms::text AS expires_at_ms FROM authrim_aws_revoked_tokens WHERE jti = 'at-skewed'"
      );
      expect(
        Number((revoked.rows[0] as { expires_at_ms: string }).expires_at_ms)
      ).toBeGreaterThanOrEqual(tokenExpiresAtMs);
    });
  });
});

describe.skipIf(!databaseUrl)('a code whose settlement fails', () => {
  it('is deferred by at least 30 s and the sweep pages on to the code behind it', async () => {
    await withFamilyTables(async (tables) => {
      const tokenExpiresAtMs = (await databaseNow(tables)) + TOKEN_LIFE_MS;
      const codes = [
        await abandonedCode(tables, tokenExpiresAtMs, 'at-one'),
        await abandonedCode(tables, tokenExpiresAtMs, 'at-two'),
      ];
      // Both are due at the same time; the sweep takes them in hash order. One value for the
      // whole statement: clock_timestamp() moves between rows, and a millisecond apart the sweep
      // would take them in that order instead.
      await tables.first.query(
        `UPDATE authrim_aws_authorization_codes
            SET next_attempt_at_ms = floor(extract(epoch from statement_timestamp()) * 1000)::bigint - 1000`
      );
      const [failing, healthy] = codes
        .map((code) => ({ code, hash: codeHash(code) }))
        .sort((a, b) => (a.hash < b.hash ? -1 : 1));
      // The failing code's row cannot be read by the settlement (a lost connection, every time).
      const flaky = {
        query: (sql: string, params?: unknown[]) =>
          sql.includes('LEFT JOIN') && params?.[1] === failing.hash
            ? Promise.reject(Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }))
            : tables.two.query(sql, params ?? []),
      };
      const settler = createTokenRevocationObligationSettler(
        new PostgresTokenRevocationStore(tables.two)
      );
      const before = await databaseNow(tables);
      await expect(
        sweepAuthorizationCodes(flaky as never, { settler, limit: 1 })
      ).resolves.toMatchObject({ attempted: 2, pending: 0, failed: 1 });

      const rows = await tables.first.query(
        `SELECT code_sha256, next_attempt_at_ms::text AS next, obligations
           FROM authrim_aws_authorization_codes`
      );
      const byHash = new Map(
        (
          rows.rows as Array<{ code_sha256: string; next: string | null; obligations: unknown[] }>
        ).map((row) => [row.code_sha256, row])
      );
      // Deferred: due again no sooner than 30 s and no later than 15 min from now.
      const next = Number(byHash.get(failing.hash)?.next);
      expect(next).toBeGreaterThanOrEqual(before + 30_000);
      expect(next).toBeLessThanOrEqual((await databaseNow(tables)) + 900_000);
      // The code behind it was reached on the next page and settled.
      expect(byHash.get(healthy.hash)?.obligations).toEqual([
        expect.objectContaining({ kind: 'access', state: 'settled' }),
      ]);
      // A sweep right after does not pick the deferred code again.
      await expect(
        sweepAuthorizationCodes(flaky as never, { settler, limit: 1 })
      ).resolves.toMatchObject({ attempted: 0, failed: 0 });
    });
  });
});
