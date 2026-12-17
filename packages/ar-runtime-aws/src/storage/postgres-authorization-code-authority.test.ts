import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PostgresAuthorizationCodeAuthority } from './postgres-authorization-code-authority';
import type { PostgresQueryClient } from './postgres-transient-state';

const NOW = 1_800_000_000_000;
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

function storedRow(overrides: Record<string, unknown> = {}) {
  return {
    now_ms: String(NOW),
    tenant_id: 'tenant-a',
    user_id: 'user-a',
    client_id: 'rp-client',
    payload: {
      redirectUri: 'https://rp.example.test/cb',
      scope: 'openid',
      codeChallenge: CHALLENGE,
      codeChallengeMethod: 'S256',
      authorizationServer: 'default',
      subjectType: 'end_user',
      resource: 'https://api.example.test',
      dpopJkt: 'jkt-1',
    },
    created_at_ms: String(NOW - 1000),
    expires_at_ms: String(NOW + 60_000),
    revocation_bound_at_ms: '5',
    bound_source: 'supplied',
    grant_state: 'issued',
    redemption_id: null,
    access_token_jti: null,
    refresh_token_jti: null,
    access_token_expires_at_ms: null,
    finalized_at_ms: null,
    issued_refresh_family: null,
    obligations: [],
    revision: '1',
    last_write_id: null,
    ...overrides,
  };
}

/** Reads answer `row` (or an unknown code); every write is recorded and answers no row. */
function makeDb(row: Record<string, unknown> | null) {
  const writes: string[] = [];
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('LEFT JOIN authrim_aws_authorization_codes')) {
      return { rows: [row ?? { now_ms: String(NOW), tenant_id: null }] };
    }
    writes.push(sql);
    return { rows: [] };
  });
  return { db: { query } as unknown as PostgresQueryClient, writes };
}

function consume(overrides: Record<string, unknown> = {}) {
  return {
    code: 'code-value-'.padEnd(43, 'x'),
    tenantId: 'tenant-a',
    clientId: 'rp-client',
    codeVerifier: VERIFIER,
    expectedRedirectUri: 'https://rp.example.test/cb',
    expectedResource: 'https://api.example.test',
    enforceDpopBinding: true,
    expectedDpopJkt: 'jkt-1',
    redemptionId: 'redemption-1',
    ...overrides,
  } as never;
}

describe('PostgresAuthorizationCodeAuthority (refusals before any write)', () => {
  it('refuses a presenter on every binding and on PKCE without marking the code, even a used one', async () => {
    for (const grantState of ['issued', 'registered']) {
      const { db, writes } = makeDb(
        storedRow(
          grantState === 'issued'
            ? {}
            : { grant_state: 'registered', redemption_id: 'r', finalized_at_ms: String(NOW) }
        )
      );
      const authority = new PostgresAuthorizationCodeAuthority(db);
      for (const [overrides, message] of [
        [{ clientId: 'other' }, 'Client ID mismatch'],
        [{ expectedAuthorizationServer: 'admin_agent' }, 'Authorization server mismatch'],
        [{ expectedSubjectType: 'admin_user' }, 'subject type mismatch'],
        [
          {
            expectedGrants: [
              { scope: 'openid', subjectType: 'end_user', purpose: 'admin_credential' },
            ],
          },
          'grant mismatch',
        ],
        [{ expectedResource: 'https://other.example.test' }, 'Resource mismatch'],
        [{ expectedRedirectUri: 'https://rp.example.test/other' }, 'Redirect URI mismatch'],
        [{ expectedDpopJkt: 'jkt-2' }, 'DPoP key mismatch'],
        [{ expectedDpopJkt: undefined }, 'DPoP proof required'],
        [{ codeVerifier: undefined }, 'code_verifier required'],
        [{ codeVerifier: 'short' }, 'Invalid code_verifier format'],
        [{ codeVerifier: 'w'.repeat(43) }, 'PKCE validation failed'],
      ] as const) {
        await expect(authority.consumeCodeRpc(consume(overrides))).rejects.toThrow(message);
      }
      expect(writes).toEqual([]);
    }
  });

  it('refuses an unknown, expired or malformed request without writing', async () => {
    const unknown = makeDb(null);
    await expect(
      new PostgresAuthorizationCodeAuthority(unknown.db).consumeCodeRpc(consume())
    ).rejects.toThrow('Authorization code not found or expired');
    const expired = makeDb(storedRow({ expires_at_ms: String(NOW) }));
    await expect(
      new PostgresAuthorizationCodeAuthority(expired.db).consumeCodeRpc(consume())
    ).rejects.toThrow('Authorization code expired');
    const authority = new PostgresAuthorizationCodeAuthority(makeDb(storedRow()).db);
    await expect(authority.consumeCodeRpc(consume({ redemptionId: undefined }))).rejects.toThrow(
      'Invalid redemption ID'
    );
    await expect(authority.consumeCodeRpc(consume({ tenantId: 'Bad' }))).rejects.toThrow(
      'Invalid tenant ID'
    );
    const malformed = makeDb(storedRow({ revocation_bound_at_ms: null, bound_source: 'supplied' }));
    await expect(
      new PostgresAuthorizationCodeAuthority(malformed.db).consumeCodeRpc(consume())
    ).rejects.toThrow('Authorization code grant bound malformed');
    expect([...unknown.writes, ...expired.writes, ...malformed.writes]).toEqual([]);
  });

  it('answers a registration of an unknown code as invalid and validates its shape', async () => {
    const authority = new PostgresAuthorizationCodeAuthority(makeDb(null).db);
    const request = {
      tenantId: 'tenant-a',
      code: 'unknown',
      redemptionId: 'r',
      accessTokenJti: 'at',
      accessTokenExpiresAtMs: NOW,
    };
    await expect(authority.registerIssuedTokensV2Rpc(request)).resolves.toEqual({
      v: 1,
      result: 'invalid',
    });
    await expect(authority.attachReplayedIssueRpc(request)).resolves.toEqual({
      v: 1,
      result: 'invalid',
    });
    await expect(authority.abandonIssuedTokensRpc(request)).resolves.toEqual({
      v: 1,
      result: 'invalid',
      pending: 0,
      settled: 0,
    });
    for (const bad of [
      { redemptionId: '' },
      { redemptionId: 'r'.repeat(129) },
      { accessTokenJti: '' },
      { accessTokenExpiresAtMs: 0 },
      { refresh: { jti: 'rt', owner: '', clientId: 'c' } },
    ]) {
      await expect(authority.registerIssuedTokensV2Rpc({ ...request, ...bad })).rejects.toThrow(
        'Invalid token registration'
      );
    }
    await expect(authority.settleRpc({ tenantId: 'tenant-a', code: 'unknown' })).resolves.toEqual({
      v: 1,
      result: 'settled',
    });
    await expect(authority.authorityInfoRpc()).resolves.toEqual({ authorityVersion: 1 });
  });

  it('answers unavailable, not a grant decision, when the code cannot be read', async () => {
    const query = vi.fn(async () => {
      throw new Error('Connection terminated unexpectedly');
    });
    const authority = new PostgresAuthorizationCodeAuthority({ query } as never);
    await expect(authority.consumeCodeRpc(consume())).rejects.toThrow(
      'temporarily_unavailable: authorization_code_store_unavailable'
    );
    await expect(
      authority.registerIssuedTokensV2Rpc({
        tenantId: 'tenant-a',
        code: 'c',
        redemptionId: 'r',
        accessTokenJti: 'at',
        accessTokenExpiresAtMs: NOW,
      })
    ).rejects.toThrow('temporarily_unavailable');
  });

  it('reads its redemption back again when the read after the update fails once', async () => {
    let reads = 0;
    const query = vi.fn(async (sql: string) => {
      if (!sql.includes('LEFT JOIN authrim_aws_authorization_codes')) return { rows: [] };
      reads += 1;
      // The first read sees the code issued; the read after the update is lost once.
      if (reads === 1) return { rows: [storedRow()] };
      if (reads === 2) throw new Error('Connection terminated unexpectedly');
      return {
        rows: [
          storedRow({ grant_state: 'consumed', redemption_id: 'redemption-1', revision: '2' }),
        ],
      };
    });
    const authority = new PostgresAuthorizationCodeAuthority({ query } as never);
    await expect(authority.consumeCodeRpc(consume())).resolves.toMatchObject({
      outcome: 'consumed',
    });
    expect(reads).toBe(3);
  });
});
