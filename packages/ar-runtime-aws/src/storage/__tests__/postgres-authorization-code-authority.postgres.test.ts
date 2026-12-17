import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  PostgresAuthorizationCodeStore,
  sweepAuthorizationCodes,
  type AuthorizationCodeObligationSettler,
} from '../postgres-authorization-code';
import type { PostgresQueryClient } from '../postgres-transient-state';
import {
  codeHash,
  codeRequest,
  consumeRequest,
  databaseUrl,
  droppingConnection,
  openCodeTables,
  type CodeTables,
} from './authorization-code-pg-fixture';

async function withTables(run: (tables: CodeTables) => Promise<void>): Promise<void> {
  const tables = await openCodeTables();
  try {
    await run(tables);
  } finally {
    await tables.close();
  }
}

type Row = {
  grant_state: string;
  redemption_id: string | null;
  access_token_jti: string | null;
  obligations: Array<{ kind: string; jti?: string; state: string }>;
  next_attempt_at_ms: string | null;
};

async function row(tables: CodeTables, code: string): Promise<Row | undefined> {
  const result = await tables.first.query(
    `SELECT grant_state, redemption_id, access_token_jti, obligations,
            next_attempt_at_ms::text AS next_attempt_at_ms
       FROM authrim_aws_authorization_codes WHERE code_sha256 = $1`,
    [codeHash(code)]
  );
  return result.rows[0] as Row | undefined;
}

function acknowledgingSettler(): AuthorizationCodeObligationSettler & {
  revokeAccessToken: ReturnType<typeof vi.fn>;
} {
  return {
    revokeAccessToken: vi.fn(async ({ ttlSeconds }: { ttlSeconds: number }) => ({
      kind: 'acknowledged' as const,
      expiresAt: Date.now() + ttlSeconds * 1000,
    })),
  };
}

const isRedeem = (sql: string) => sql.includes("SET grant_state = 'consumed'");

function registration(code: string, redemptionId: string, accessTokenJti = 'at-1') {
  return {
    tenantId: 'tenant-a',
    code,
    redemptionId,
    accessTokenJti,
    accessTokenExpiresAtMs: Date.now() + 3_600_000,
  };
}

async function stored(db: PostgresQueryClient): Promise<string> {
  const request = codeRequest();
  await new PostgresAuthorizationCodeStore(db).store(request);
  return request.code;
}

describe.skipIf(!databaseUrl)('PostgreSQL authorization code authority (two connections)', () => {
  it('redeems a code once when two connections consume it', async () => {
    await withTables(async (tables) => {
      const a = new PostgresAuthorizationCodeStore(tables.one).authority();
      const b = new PostgresAuthorizationCodeStore(tables.two).authority();
      for (let round = 0; round < 10; round++) {
        const code = await stored(tables.one);
        const answers = await Promise.allSettled([
          a.consumeCodeRpc(consumeRequest(code, 'redeem-a')),
          b.consumeCodeRpc(consumeRequest(code, 'redeem-b')),
        ]);
        const outcomes = answers.map((answer) =>
          answer.status === 'fulfilled'
            ? (answer.value as { outcome?: string }).outcome
            : String(answer.reason)
        );
        // Exactly one request redeems the code, whatever the other one saw.
        expect(outcomes.filter((outcome) => outcome === 'consumed')).toHaveLength(1);
        const winner = outcomes[0] === 'consumed' ? 'redeem-a' : 'redeem-b';
        const other = outcomes[outcomes[0] === 'consumed' ? 1 : 0];
        const after = await row(tables, code);
        expect(after?.redemption_id).toBe(winner);
        if (other === 'replay') {
          // It read the code after the redemption committed: a second presentation, as on the
          // serialised store.
          expect(after?.grant_state).toBe('replayed');
        } else {
          // It saw the code still issued and lost the update: concurrent, and nothing is owed.
          expect(other).toContain('Authorization code is already being consumed');
          expect(after?.grant_state).toBe('consumed');
          expect(after?.obligations).toEqual([]);
        }
      }
    });
  });

  it('answers a consume racing the store of the same code with consumed or not found only', async () => {
    await withTables(async (tables) => {
      const store = new PostgresAuthorizationCodeStore(tables.one);
      const authority = new PostgresAuthorizationCodeStore(tables.two).authority();
      for (let round = 0; round < 10; round++) {
        const request = codeRequest();
        const [saved, consumed] = await Promise.allSettled([
          store.store(request),
          authority.consumeCodeRpc(consumeRequest(request.code)),
        ]);
        expect(saved.status).toBe('fulfilled');
        if (consumed.status === 'rejected') {
          expect(String(consumed.reason)).toContain('Authorization code not found or expired');
          expect((await row(tables, request.code))?.grant_state).toBe('issued');
        } else {
          expect(consumed.value.outcome).toBe('consumed');
        }
      }
    });
  });

  it('owes the registered tokens whichever of a registration and a replayed consume lands first', async () => {
    await withTables(async (tables) => {
      const a = new PostgresAuthorizationCodeStore(tables.one).authority();
      const b = new PostgresAuthorizationCodeStore(tables.two).authority();
      const results = new Set<string>();
      for (let round = 0; round < 10; round++) {
        const code = await stored(tables.one);
        await a.consumeCodeRpc(consumeRequest(code, 'redeemer'));
        const [registered, replay] = await Promise.all([
          a.registerIssuedTokensV2Rpc(registration(code, 'redeemer', `at-${round}`)),
          b.consumeCodeRpc(consumeRequest(code, 'attacker')),
        ]);
        expect(replay.outcome).toBe('replay');
        results.add(registered.result);
        if (registered.result === 'replayed') {
          // The replay landed first: the redeemer attaches what it minted before answering.
          await expect(
            a.attachReplayedIssueRpc(registration(code, 'redeemer', `at-${round}`))
          ).resolves.toEqual({ v: 1, result: 'already' });
        } else {
          expect(registered.result).toBe('registered');
          expect(replay.replayAttack?.accessTokenJti).toBe(`at-${round}`);
        }
        const after = await row(tables, code);
        expect(after?.grant_state).toBe('replayed');
        expect(after?.obligations).toEqual([
          expect.objectContaining({ kind: 'access', jti: `at-${round}`, state: 'pending' }),
        ]);
        expect(after?.next_attempt_at_ms).not.toBeNull();
      }
      expect([...results].every((result) => result === 'registered' || result === 'replayed')).toBe(
        true
      );
    });
  });

  it('recovers its own redemption after a lost acknowledgement, on the same answer', async () => {
    await withTables(async (tables) => {
      const code = await stored(tables.one);
      const lost = new PostgresAuthorizationCodeStore(
        droppingConnection(tables.one, { match: isRedeem, executes: true })
      ).authority();
      await expect(lost.consumeCodeRpc(consumeRequest(code, 'mine'))).resolves.toMatchObject({
        outcome: 'consumed',
        userId: 'user-a',
        redirectUri: 'https://rp.example.test/callback',
        nonce: 'nonce-1',
        sid: 'sid-1',
        bound: { kind: 'bound', ms: 1_700_000_000_000, source: 'supplied' },
      });
      // Asking again with the same redemption id gets the same answer; the row is not marked.
      const again = new PostgresAuthorizationCodeStore(tables.two).authority();
      await expect(again.consumeCodeRpc(consumeRequest(code, 'mine'))).resolves.toMatchObject({
        outcome: 'consumed',
      });
      expect((await row(tables, code))?.obligations).toEqual([]);
    });
  });

  it('stays concurrent when its acknowledgement is lost while another connection won (consumed or registered)', async () => {
    await withTables(async (tables) => {
      const winner = new PostgresAuthorizationCodeStore(tables.two).authority();
      for (const winnerRegisters of [false, true]) {
        const code = await stored(tables.one);
        const loser = new PostgresAuthorizationCodeStore(
          droppingConnection(tables.one, {
            match: isRedeem,
            executes: true,
            before: async () => {
              await winner.consumeCodeRpc(consumeRequest(code, 'winner'));
              if (winnerRegisters) {
                await winner.registerIssuedTokensV2Rpc(registration(code, 'winner', 'winner-at'));
              }
            },
          })
        ).authority();
        await expect(loser.consumeCodeRpc(consumeRequest(code, 'loser'))).rejects.toThrow(
          'Authorization code is already being consumed'
        );
        const after = await row(tables, code);
        expect(after?.grant_state).toBe(winnerRegisters ? 'registered' : 'consumed');
        expect(after?.redemption_id).toBe('winner');
        // Nothing of the winner's is owed: no replay was recorded.
        expect(after?.obligations).toEqual([]);
      }
    });
  });

  it('retries once a redemption that never reached the database, then answers unavailable', async () => {
    await withTables(async (tables) => {
      const code = await stored(tables.one);
      const once = new PostgresAuthorizationCodeStore(
        droppingConnection(tables.one, { match: isRedeem, executes: false })
      ).authority();
      await expect(once.consumeCodeRpc(consumeRequest(code))).resolves.toMatchObject({
        outcome: 'consumed',
      });

      const other = await stored(tables.one);
      const always = new PostgresAuthorizationCodeStore(
        droppingConnection(tables.one, { match: isRedeem, executes: false, times: 5 })
      ).authority();
      await expect(always.consumeCodeRpc(consumeRequest(other))).rejects.toThrow(
        'temporarily_unavailable'
      );
      expect((await row(tables, other))?.grant_state).toBe('issued');
    });
  });

  it('treats a later presentation as a replay, owes the issued token and settles it', async () => {
    await withTables(async (tables) => {
      const settler = acknowledgingSettler();
      const redeemer = new PostgresAuthorizationCodeStore(tables.one).authority();
      const code = await stored(tables.one);
      await redeemer.consumeCodeRpc(consumeRequest(code, 'redeemer'));
      await expect(
        redeemer.registerIssuedTokensV2Rpc(registration(code, 'redeemer'))
      ).resolves.toEqual({ v: 1, result: 'registered' });

      // A wrong verifier neither spends nor revokes anything.
      const attacker = new PostgresAuthorizationCodeStore(tables.two).authority({ settler });
      await expect(
        attacker.consumeCodeRpc({ ...consumeRequest(code), codeVerifier: 'w'.repeat(43) })
      ).rejects.toThrow('PKCE validation failed');
      expect((await row(tables, code))?.grant_state).toBe('registered');

      const replay = await attacker.consumeCodeRpc(consumeRequest(code, 'attacker'));
      expect(replay).toMatchObject({ outcome: 'replay', replayAttack: { accessTokenJti: 'at-1' } });
      await expect(attacker.settleRpc({ tenantId: 'tenant-a', code })).resolves.toEqual({
        v: 1,
        result: 'settled',
      });
      // A proof of monotonic expiry, then one confirming write.
      expect(settler.revokeAccessToken).toHaveBeenCalledTimes(2);
      expect((await row(tables, code))?.obligations).toEqual([
        expect.objectContaining({ kind: 'access', jti: 'at-1', state: 'settled' }),
      ]);
    });
  });

  it('keeps obligations pending without a settler, and the sweep settles them and removes spent rows', async () => {
    await withTables(async (tables) => {
      const plain = new PostgresAuthorizationCodeStore(tables.one).authority();
      const code = await stored(tables.one);
      await plain.consumeCodeRpc(consumeRequest(code, 'redeemer'));
      // The redeemer gives up on what it minted (it will not return it).
      await expect(
        plain.abandonIssuedTokensRpc(registration(code, 'redeemer', 'abandoned-at'))
      ).resolves.toEqual({ v: 1, result: 'held', pending: 1, settled: 0 });
      await expect(plain.settleRpc({ tenantId: 'tenant-a', code })).resolves.toEqual({
        v: 1,
        result: 'pending',
      });

      const settler = acknowledgingSettler();
      await expect(sweepAuthorizationCodes(tables.two, { settler })).resolves.toMatchObject({
        attempted: 1,
        pending: 0,
      });
      expect((await row(tables, code))?.obligations).toEqual([
        expect.objectContaining({ jti: 'abandoned-at', state: 'settled' }),
      ]);

      // An expired code that owes nothing is removed, with its user's admission row.
      const shortLived = codeRequest({ userId: 'user-short', ttlSeconds: 1 });
      await new PostgresAuthorizationCodeStore(tables.one).store(shortLived);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const swept = await sweepAuthorizationCodes(tables.two, { settler });
      expect(swept.deletedCodes).toBeGreaterThanOrEqual(1);
      expect(swept.deletedAdmissions).toBeGreaterThanOrEqual(1);
      expect(await row(tables, shortLived.code)).toBeUndefined();
      // The redeemed code has not expired yet: it stays.
      expect(await row(tables, code)).toBeDefined();
    });
  });

  it('keeps a code with a pending obligation after expiry until it is settled', async () => {
    await withTables(async (tables) => {
      const request = codeRequest({ ttlSeconds: 1 });
      await new PostgresAuthorizationCodeStore(tables.one).store(request);
      const authority = new PostgresAuthorizationCodeStore(tables.one).authority();
      await authority.consumeCodeRpc(consumeRequest(request.code, 'redeemer'));
      await authority.abandonIssuedTokensRpc(registration(request.code, 'redeemer'));
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await expect(
        authority.consumeCodeRpc(consumeRequest(request.code, randomUUID()))
      ).rejects.toThrow('Authorization code expired');
      expect((await sweepAuthorizationCodes(tables.two)).deletedCodes).toBe(0);
      expect(await row(tables, request.code)).toBeDefined();
      // Settled first, then removed in the same pass.
      await expect(
        sweepAuthorizationCodes(tables.two, { settler: acknowledgingSettler() })
      ).resolves.toMatchObject({ attempted: 1, pending: 0, deletedCodes: 1 });
      expect(await row(tables, request.code)).toBeUndefined();
    });
  });
});
