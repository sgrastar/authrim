/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- fake Postgres statement inputs are intentionally untyped */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AUTHORIZATION_CODE_PROFILE_UNSUPPORTED,
  PostgresAuthorizationCodeStore,
  offersAuthorizationCodeAuthority,
} from './postgres-authorization-code';
import type { PostgresQueryClient } from './postgres-transient-state';

const CODE = '123e4567-e89b-42d3-a456-426614174000';
const NOW = 1_800_000_000_000;

type Answer = { rows: unknown[] } | Error;

/**
 * A database answering the admission read with an empty row at revision 0 and the admitting
 * statement with the scripted answers in order (a code row by default).
 */
function makeDb(inserts: Answer[] = []) {
  const query = vi.fn(async (sql: string, values: unknown[]) => {
    if (sql.includes('LEFT JOIN authrim_aws_authorization_code_admissions')) {
      return { rows: [{ now_ms: String(NOW), document: { v: 1, live: [] }, revision: '0' }] };
    }
    if (sql.includes('WITH admitted')) {
      const next = inserts.shift() ?? { rows: [{ expires_at_ms: String(values[9]) }] };
      if (next instanceof Error) throw next;
      return next;
    }
    if (sql.includes('SELECT expires_at_ms, last_write_id')) return { rows: [] };
    return { rows: [] };
  });
  return { db: { query } as unknown as PostgresQueryClient, query };
}

function admitting(query: ReturnType<typeof makeDb>['query']): unknown[][] {
  return query.mock.calls
    .filter(([sql]) => String(sql).includes('WITH admitted'))
    .map(([, values]) => values);
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    code: CODE,
    tenantId: 'tenant-a',
    userId: 'user-1',
    clientId: 'client-1',
    redirectUri: 'https://authrim.local/direct-auth/callback',
    codeChallenge: 'challenge',
    codeChallengeMethod: 'S256',
    scope: 'openid',
    ...overrides,
  } as never;
}

function serverError(code: string): Error {
  return Object.assign(new Error('server'), { code, severity: 'ERROR' });
}

describe('PostgresAuthorizationCodeStore (mutation hardening)', () => {
  it('admits with the hashed code, a payload without the code, and default lifetime and limit', async () => {
    const { db, query } = makeDb();
    const result = await new PostgresAuthorizationCodeStore(db).store(request());
    expect(result).toEqual({
      success: true,
      expiresAt: NOW + 60_000,
      bound: { kind: 'unbounded', source: 'store_unbounded' },
    });
    const [values] = admitting(query);
    expect(values[0]).toBe('tenant-a');
    expect(values[1]).toBe('user-1');
    expect(values[2]).toBe(createHash('sha256').update(CODE).digest('hex'));
    expect(values[3]).toBe('client-1');
    expect(JSON.parse(values[4] as string)).toEqual({
      v: 1,
      live: [{ h: (values[2] as string).slice(0, 16), exp: NOW + 60_000 }],
    });
    expect(values[6]).toBe(0);
    const payload = JSON.parse(values[7] as string);
    expect(payload.code).toBeUndefined();
    expect(payload.ttlSeconds).toBeUndefined();
    expect(payload).toMatchObject({ scope: 'openid', subjectType: 'end_user' });
    expect(values[8]).toBe(NOW);
  });

  it('falls back to the defaults for zero, negative, fractional and non-number lifetime and limit', async () => {
    for (const bad of [0, -5, 1.5, Number.NaN, '10']) {
      const { db, query } = makeDb();
      await new PostgresAuthorizationCodeStore(db).store(
        request({ ttlSeconds: bad, maxCodesPerUser: bad })
      );
      expect(admitting(query)[0][9]).toBe(NOW + 60_000);
    }
  });

  it('refuses at the limit from the admission row, with the inclusive upper bounds of the profile', async () => {
    const { db, query } = makeDb();
    const store = new PostgresAuthorizationCodeStore(db);
    await store.store(request({ ttlSeconds: 3600, maxCodesPerUser: 10_000 }));
    expect(admitting(query)[0][9]).toBe(NOW + 3_600_000);
    await expect(store.store(request({ ttlSeconds: 3601 }))).rejects.toThrow(
      AUTHORIZATION_CODE_PROFILE_UNSUPPORTED
    );
    await expect(store.store(request({ maxCodesPerUser: 10_001 }))).rejects.toThrow(
      AUTHORIZATION_CODE_PROFILE_UNSUPPORTED
    );
    const full = vi.fn(async () => ({
      rows: [{ now_ms: NOW, document: { v: 1, live: [{ h: 'x', exp: NOW + 1 }] }, revision: 3 }],
    }));
    await expect(
      new PostgresAuthorizationCodeStore({ query: full } as never).store(
        request({ maxCodesPerUser: 1 })
      )
    ).rejects.toThrow('Too many authorization codes for this user');
    // An expired entry does not count.
    const expired = vi.fn(async (sql: string) =>
      sql.includes('WITH admitted')
        ? { rows: [{ expires_at_ms: NOW + 60_000 }] }
        : { rows: [{ now_ms: NOW, document: { v: 1, live: [{ h: 'x', exp: NOW }] }, revision: 3 }] }
    );
    await expect(
      new PostgresAuthorizationCodeStore({ query: expired } as never).store(
        request({ maxCodesPerUser: 1 })
      )
    ).resolves.toMatchObject({ success: true });
  });

  it('refuses the wallet grant fields and administrator or agent codes, and persists nothing', async () => {
    const { db, query } = makeDb();
    const store = new PostgresAuthorizationCodeStore(db);
    for (const fields of [
      { purpose: 'admin_credential' },
      { purpose: 'end_user_identity_credential' },
      { walletInstanceKeyThumbprint: 'T'.repeat(43) },
      { claimsDigest: 'ab'.repeat(32) },
      { claimsDigestKeyGeneration: 1 },
      { policyRevision: 1 },
      { consentId: 'consent-1' },
      { authorizationServer: 'admin_agent' },
      { authorizationServer: '' },
      { subjectType: 'admin_user' },
      { subjectType: '' },
    ]) {
      await expect(store.store(request(fields))).rejects.toThrow(
        AUTHORIZATION_CODE_PROFILE_UNSUPPORTED
      );
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('accepts any redirect URI and codes without PKCE, and refuses other profile violations', async () => {
    const { db, query } = makeDb();
    const store = new PostgresAuthorizationCodeStore(db);
    await store.store(request({ redirectUri: 'https://rp.example.test/cb' }));
    await store.store(
      request({ code: 'A'.repeat(128), codeChallenge: undefined, codeChallengeMethod: undefined })
    );
    expect(admitting(query)).toHaveLength(2);
    query.mockClear();
    for (const o of [
      { tenantId: 'Bad' },
      { code: 'short' },
      { code: 'has space'.padEnd(40, 'x') },
      { userId: '' },
      { userId: 'u'.repeat(257) },
      { clientId: '' },
      { clientId: 'c'.repeat(257) },
      { redirectUri: '' },
      { redirectUri: 'x'.repeat(2049) },
      { codeChallengeMethod: 'plain' },
      { codeChallenge: '' },
      { codeChallenge: 'x'.repeat(257) },
      { codeChallenge: undefined },
      { nonce: 1 },
      { authTime: 1.5 },
      { amr: ['ok', 1] },
      { claimsRequestProtected: 'yes' },
    ]) {
      await expect(store.store(request(o))).rejects.toThrow(AUTHORIZATION_CODE_PROFILE_UNSUPPORTED);
    }
    await expect(store.store(request({ consentGeneration: -1 }))).rejects.toThrow(
      'Invalid consent generation'
    );
    await expect(store.store(request({ releaseApproval: 'email' }))).rejects.toThrow(
      'Invalid release approval'
    );
    await expect(store.store(request({ bound: { kind: 'bound', ms: 0 } }))).rejects.toThrow(
      'Invalid grant bound'
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses payloads over 64 KiB and accepts ones under', async () => {
    const { db, query } = makeDb();
    const store = new PostgresAuthorizationCodeStore(db);
    await expect(store.store(request({ scope: 'a'.repeat(64 * 1024) }))).rejects.toThrow(
      'aws_authorization_code_too_large'
    );
    expect(query).not.toHaveBeenCalled();
    await store.store(request({ scope: 'a'.repeat(60 * 1024) }));
    expect(admitting(query)).toHaveLength(1);
  });

  it('retries a lost compare-and-swap three times, then answers that admission is contended', async () => {
    const { db, query } = makeDb([{ rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }]);
    await expect(new PostgresAuthorizationCodeStore(db).store(request())).rejects.toThrow(
      'temporarily_unavailable: authorization_code_admission_contended'
    );
    expect(admitting(query)).toHaveLength(4);

    const recovered = makeDb([{ rows: [] }, serverError('40001')]);
    await expect(
      new PostgresAuthorizationCodeStore(recovered.db).store(request())
    ).resolves.toMatchObject({ success: true });
    expect(admitting(recovered.query)).toHaveLength(3);
  });

  it('refuses a duplicate code at once and recovers nothing it did not write', async () => {
    const duplicate = makeDb([serverError('23505')]);
    await expect(new PostgresAuthorizationCodeStore(duplicate.db).store(request())).rejects.toThrow(
      'aws_authorization_code_duplicate'
    );
    expect(admitting(duplicate.query)).toHaveLength(1);

    // A dropped connection with no row behind it: the statement did not land; the next round runs.
    const dropped = makeDb([new Error('Connection terminated unexpectedly')]);
    await expect(
      new PostgresAuthorizationCodeStore(dropped.db).store(request())
    ).resolves.toMatchObject({ success: true });
    expect(admitting(dropped.query)).toHaveLength(2);
  });

  it('answers unavailable when the database cannot be read', async () => {
    const query = vi.fn(async () => {
      throw new Error('Connection terminated unexpectedly');
    });
    await expect(
      new PostgresAuthorizationCodeStore({ query } as never).store(request())
    ).rejects.toThrow('temporarily_unavailable: authorization_code_store_unavailable');
  });

  it('records a supplied bound, and the epoch-relative one for a code stored without', async () => {
    const { db, query } = makeDb();
    const store = new PostgresAuthorizationCodeStore(db);
    await expect(store.store(request({ bound: { kind: 'bound', ms: 7 } }))).resolves.toMatchObject({
      bound: { kind: 'bound', ms: 7, source: 'supplied' },
    });
    await expect(
      store.store(request({ bound: { kind: 'tier2_unbounded' } }))
    ).resolves.toMatchObject({ bound: { kind: 'unbounded', source: 'tier2_unbounded' } });
    await expect(store.store(request(), async () => null)).resolves.toMatchObject({
      bound: { kind: 'bound', ms: 1, source: 'store_assigned' },
    });
    const values = admitting(query);
    expect(values.map((value) => [value[10], value[11]])).toEqual([
      [7, 'supplied'],
      [null, 'tier2_unbounded'],
      [1, 'store_assigned'],
    ]);
  });

  it('offers the redemption side only from the PostgreSQL store', () => {
    expect(offersAuthorizationCodeAuthority(new PostgresAuthorizationCodeStore(makeDb().db))).toBe(
      true
    );
    expect(offersAuthorizationCodeAuthority({ store: vi.fn() })).toBe(false);
  });
});
