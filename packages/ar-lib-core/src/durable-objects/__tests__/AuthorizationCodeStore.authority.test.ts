/**
 * AuthorizationCodeStore as the grant authority (PR A0 step 6): single-source state, the
 * `observed`-preserving consume, the registration table (old RPC, HTTP, V2), attach, info,
 * obligations with their owner, the discriminated store echo, the store-assigned bound, and
 * synchronous settlement at the legacy entrypoints. Mixed old/new code runs on the same storage
 * through the harness (do-harness.ts).
 *
 * Mixed-version rows covered here (store side): M1, M2, M4–M11, M13, M17, M20, M29.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AuthorizationCodeStore,
  parseStoredCodeBound,
  type AuthorizationCode,
  type StoreCodeRequest,
} from '../AuthorizationCodeStore';
import type { Env } from '../../types/env';
import { generateCodeChallenge } from '../../utils/crypto';
import { classifyDoCallFailure } from '../../utils/do-capability';
import {
  AccountEpochWorld,
  DoHarness,
  LegacyCodeStore,
  RevocationWorld,
  SimClock,
  oldAdminAgentWorker,
  oldProducerWorker,
  oldTokenWorker,
} from './do-harness';

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;
const T = 'tenant-a';
const CLIENT = 'client-1';
const USER = 'user-1';
const VERIFIER = 'v'.repeat(43);

let clock: SimClock;
let revocation: RevocationWorld;
let epochs: AccountEpochWorld;
let harness: DoHarness<AuthorizationCodeStore>;
let store: AuthorizationCodeStore;

function newHarness(): DoHarness<AuthorizationCodeStore> {
  const env = {
    TOKEN_REVOCATION_STORE: revocation.namespace(),
    SESSION_REVOCATION_STORE: epochs.namespace(),
  };
  return new DoHarness(
    (state, environment) => new AuthorizationCodeStore(state, environment as Env),
    env
  );
}

beforeEach(async () => {
  clock = new SimClock(NOW);
  revocation = new RevocationWorld('monotonic');
  epochs = new AccountEpochWorld();
  harness = newHarness();
  store = await harness.ready();
});

afterEach(() => {
  clock.restore();
});

function codeRequest(code: string, extra: Partial<StoreCodeRequest> = {}): StoreCodeRequest {
  return {
    code,
    tenantId: T,
    clientId: CLIENT,
    redirectUri: 'https://app.example.com/cb',
    userId: USER,
    scope: 'openid',
    ttlSeconds: 600,
    ...extra,
  };
}

function record(code: string): AuthorizationCode {
  return harness.storage.values.get(`code:${code}`) as AuthorizationCode;
}

/** Writes a record as pre-A0 code left it (no A0 field). */
async function putPreA0Record(code: string, fields: Partial<AuthorizationCode>): Promise<void> {
  await harness.storage.put(`code:${code}`, {
    code,
    tenantId: T,
    clientId: CLIENT,
    redirectUri: 'https://app.example.com/cb',
    userId: USER,
    scope: 'openid',
    authorizationServer: 'default',
    subjectType: 'end_user',
    used: false,
    createdAt: NOW,
    expiresAt: NOW + 600_000,
    ...fields,
  });
  harness.evict();
  store = await harness.ready();
}

const consume = (code: string, extra: Record<string, unknown> = {}) =>
  store.consumeCodeRpc({ code, tenantId: T, clientId: CLIENT, ...extra });

const v2 = (code: string, extra: Record<string, unknown> = {}) =>
  store.registerIssuedTokensV2Rpc({
    tenantId: T,
    code,
    redemptionId: 'r-new',
    accessTokenJti: 'at-new',
    accessTokenExpiresAtMs: NOW + 3_600_000,
    refresh: { jti: 'rt-new', owner: USER, clientId: CLIENT },
    ...extra,
  });

describe('store: bound echo and the store-assigned bound (§4.7)', () => {
  it('records and echoes a supplied bound', async () => {
    const result = await store.storeCodeRpc(
      codeRequest('c', { bound: { kind: 'bound', ms: 1_234 } })
    );
    expect(result.bound).toEqual({ kind: 'bound', ms: 1_234, source: 'supplied' });
    expect(record('c')).toMatchObject({ revocationBoundAtMs: 1_234, boundSource: 'supplied' });
    expect(epochs.reads).toEqual([]);
  });

  it('records a Tier-2 unbounded input without a number', async () => {
    const result = await store.storeCodeRpc(
      codeRequest('c', { bound: { kind: 'tier2_unbounded' } })
    );
    expect(result.bound).toEqual({ kind: 'unbounded', source: 'tier2_unbounded' });
    expect(record('c').boundSource).toBe('tier2_unbounded');
    expect('revocationBoundAtMs' in record('c')).toBe(false);
  });

  it('M29 (store side): an old producer after activation with the epoch ahead of wall time gets E + 1', async () => {
    const epochAhead = NOW + 5_000;
    epochs.setEpoch(T, USER, epochAhead);
    const result = (await oldProducerWorker(store).storeCode({ ...codeRequest('c') })) as {
      bound?: unknown;
    };
    expect(result.bound).toEqual({ kind: 'bound', ms: epochAhead + 1, source: 'store_assigned' });
    expect(record('c')).toMatchObject({
      revocationBoundAtMs: epochAhead + 1,
      boundSource: 'store_assigned',
    });
    // The consumer sees the same bound.
    expect((await consume('c')).bound).toEqual({
      kind: 'bound',
      ms: epochAhead + 1,
      source: 'store_assigned',
    });
  });

  it('assigns 1 when the account has no epoch', async () => {
    const result = await store.storeCodeRpc(codeRequest('c'));
    expect(result.bound).toEqual({ kind: 'bound', ms: 1, source: 'store_assigned' });
  });

  it('M29 (store side): a forced epoch read failure stores the code as store_unbounded', async () => {
    epochs.failReads = true;
    const result = await store.storeCodeRpc(codeRequest('c'));
    expect(result.bound).toEqual({ kind: 'unbounded', source: 'store_unbounded' });
    expect(record('c').boundSource).toBe('store_unbounded');
    expect('revocationBoundAtMs' in record('c')).toBe(false);
    expect((await consume('c')).bound).toEqual({ kind: 'unbounded', source: 'store_unbounded' });
  });

  it.each([
    ['admin user', { subjectType: 'admin_user' as const }],
    [
      'admin agent',
      { subjectType: 'admin_user' as const, authorizationServer: 'admin_agent' as const },
    ],
  ])(
    'non-account %s codes: no epoch read, nothing persisted, echo non_account',
    async (_l, extra) => {
      const result = await store.storeCodeRpc(codeRequest('c', { ...extra, userId: 'admin-1' }));
      expect(result.bound).toEqual({ kind: 'unbounded', source: 'non_account' });
      expect(epochs.reads).toEqual([]);
      const keys = Object.keys(record('c'));
      for (const key of ['revocationBoundAtMs', 'boundSource', 'obligations', 'redemptionId']) {
        expect(keys).not.toContain(key);
      }
      await expect(
        store.storeCodeRpc(
          codeRequest('d', { ...extra, userId: 'admin-1', bound: { kind: 'bound', ms: 5 } })
        )
      ).rejects.toThrow('non-account');
    }
  );

  it('an end-user wallet identity code without a bound gets no assigned bound and no read', async () => {
    const result = await store.storeCodeRpc(
      codeRequest('c', {
        scope: 'authrim_identity_credential',
        purpose: 'end_user_identity_credential',
        dpopJkt: 'D'.repeat(43),
        walletInstanceKeyThumbprint: 'P'.repeat(43),
        claimsDigest: 'ab'.repeat(32),
        claimsDigestKeyGeneration: 1,
        policyRevision: 1,
        consentId: 'consent-1',
      })
    );
    expect(result.bound).toBeUndefined();
    expect(epochs.reads).toEqual([]);
    expect('boundSource' in record('c')).toBe(false);
  });

  it.each([
    [{ kind: 'bound', ms: 0 }],
    [{ kind: 'bound', ms: 1.5 }],
    [{ kind: 'bound' }],
    [{ kind: 'tier2_unbounded', ms: 3 }],
    [{ kind: 'other' }],
    ['bound'],
  ])('refuses a malformed bound input %j', async (bound) => {
    await expect(store.storeCodeRpc(codeRequest('c', { bound: bound as never }))).rejects.toThrow(
      'Invalid grant bound'
    );
    expect(record('c')).toBeUndefined();
  });

  it('M17: an old code DO answers without the echo, which the caller reads as legacy', async () => {
    const legacy = new LegacyCodeStore(harness.storage);
    const oldEcho = (await legacy.storeCodeRpc({
      ...codeRequest('old'),
      bound: { kind: 'bound', ms: 7 },
    })) as { bound?: unknown };
    expect(parseStoredCodeBound(oldEcho.bound)).toBeNull();
    expect('boundSource' in (harness.storage.values.get('code:old') as object)).toBe(false);

    const newEcho = await store.storeCodeRpc(
      codeRequest('new', { bound: { kind: 'bound', ms: 7 } })
    );
    expect(parseStoredCodeBound(newEcho.bound)).toEqual({
      kind: 'bound',
      ms: 7,
      source: 'supplied',
    });
    expect(
      parseStoredCodeBound({ kind: 'unbounded', source: 'store_unbounded', ms: 1 })
    ).toBeNull();
    expect(parseStoredCodeBound({ kind: 'bound', ms: -1, source: 'supplied' })).toBeNull();
  });

  it('M5: a pre-A0 code (no bound, no boundSource) is consumed without a bound', async () => {
    await putPreA0Record('pre', {});
    const consumed = await consume('pre');
    expect(consumed.outcome).toBe('consumed');
    expect(consumed.bound).toBeUndefined();
  });

  it('refuses a persisted malformed bound before spending the code', async () => {
    await putPreA0Record('bad', { boundSource: 'supplied', revocationBoundAtMs: -3 });
    await expect(consume('bad')).rejects.toThrow('grant bound malformed');
    expect(record('bad').used).toBe(false);
  });
});

describe('consume: the attempt keeps its first observation (§3.4)', () => {
  it('M4: old and new Workers concurrently: one consumes, the other gets the same throw, the winner is not revoked', async () => {
    await store.storeCodeRpc(
      codeRequest('c', {
        codeChallenge: await generateCodeChallenge(VERIFIER),
        codeChallengeMethod: 'S256',
      })
    );
    const results = await Promise.allSettled([
      consume('c', { codeVerifier: VERIFIER }),
      consume('c', { codeVerifier: VERIFIER, redemptionId: 'r-new' }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason)).toContain('already being consumed');
    expect((fulfilled[0] as PromiseFulfilledResult<{ outcome?: string }>).value.outcome).toBe(
      'consumed'
    );
    expect(record('c').replayDetectedBeforeTokenRegistration).toBeUndefined();
    expect(record('c').obligations).toBeUndefined();
    // The winner (old Worker, first in the race) registers normally.
    expect(await store.registerIssuedTokensRpc('c', 'at-1', 'rt-1')).toBe(true);
    expect(revocation.writes).toEqual([]);
  });

  it('a replay before finalization sets the flag and has nothing to revoke yet', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-1' });
    const replay = await consume('c', { redemptionId: 'r-2' });
    expect(replay.outcome).toBe('replay');
    expect(replay.replayAttack).toEqual({});
    expect(record('c')).toMatchObject({
      used: true,
      replayDetectedBeforeTokenRegistration: true,
      redemptionId: 'r-1',
    });
    expect(record('c').obligations).toBeUndefined();
    expect(await v2('c', { redemptionId: 'r-1' })).toEqual({ v: 1, result: 'replayed' });
  });

  it('a replay after V2 registration: obligations with the real expiry and owner; a new caller is not settled synchronously', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-new' });
    expect(await v2('c')).toEqual({ v: 1, result: 'registered' });
    expect(record('c')).toMatchObject({
      finalizedAtMs: NOW,
      accessTokenExpiresAtMs: NOW + 3_600_000,
      issuedRefreshFamily: { owner: USER, clientId: CLIENT },
    });

    const replay = await consume('c', { redemptionId: 'r-other' });
    expect(replay).toMatchObject({
      outcome: 'replay',
      replayAttack: { accessTokenJti: 'at-new', refreshTokenJti: 'rt-new' },
    });
    expect(record('c').obligations).toEqual([
      expect.objectContaining({
        kind: 'access',
        jti: 'at-new',
        expiresAtMs: NOW + 3_600_000,
        expirySource: 'registered',
        state: 'pending',
      }),
      expect.objectContaining({
        kind: 'family',
        firstJti: 'rt-new',
        owner: USER,
        ownerSource: 'registered',
        state: 'pending',
      }),
    ]);
    expect(revocation.writes).toEqual([]);
  });

  it('caller-binding, grant and PKCE refusals on a used code create no obligation', async () => {
    await store.storeCodeRpc(
      codeRequest('c', {
        codeChallenge: await generateCodeChallenge(VERIFIER),
        codeChallengeMethod: 'S256',
      })
    );
    await consume('c', { codeVerifier: VERIFIER, accessTokenJti: 'at-1' });
    const before = structuredClone(record('c'));
    await expect(consume('c', { codeVerifier: 'x'.repeat(43) })).rejects.toThrow('PKCE');
    await expect(
      consume('c', { codeVerifier: VERIFIER, expectedSubjectType: 'admin_user' })
    ).rejects.toThrow('subject type mismatch');
    await expect(
      store.consumeCodeRpc({ code: 'c', tenantId: T, clientId: 'other', codeVerifier: VERIFIER })
    ).rejects.toThrow('Client ID mismatch');
    expect(record('c')).toEqual(before);
    expect(revocation.writes).toEqual([]);
  });

  it('refuses a malformed redemption id', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await expect(consume('c', { redemptionId: '' })).rejects.toThrow('Invalid redemption ID');
    await expect(consume('c', { redemptionId: 'x'.repeat(129) })).rejects.toThrow(
      'Invalid redemption ID'
    );
    expect(record('c').used).toBe(false);
  });
});

describe('registration table (§3.4)', () => {
  it('unknown and issued codes: false / invalid, nothing written', async () => {
    expect(await store.registerIssuedTokensRpc('missing', 'at')).toBe(false);
    expect(await v2('missing')).toEqual({ v: 1, result: 'invalid' });
    await store.storeCodeRpc(codeRequest('c'));
    expect(await store.registerIssuedTokensRpc('c', 'at')).toBe(false);
    expect(await v2('c')).toEqual({ v: 1, result: 'invalid' });
    expect(record('c').issuedAccessTokenJti).toBeUndefined();
    expect(record('c').used).toBe(false);
  });

  it('M1: old Worker, new DO, normal: old register → true, finalized with the legacy ceiling', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    const token = oldTokenWorker(store, revocation, { tenantId: T, clientId: CLIENT });
    expect(await token.redeem('c', { accessTokenJti: 'at-1', refreshTokenJti: 'rt-1' })).toEqual({
      kind: 'issued',
      accessTokenJti: 'at-1',
      refreshTokenJti: 'rt-1',
    });
    expect(record('c')).toMatchObject({
      used: true,
      issuedAccessTokenJti: 'at-1',
      issuedRefreshTokenJti: 'rt-1',
      finalizedAtMs: NOW,
      accessTokenExpiresAtMs: NOW + DAY_MS,
    });
    expect(record('c').replayDetectedBeforeTokenRegistration).toBeUndefined();
    // A retry with the same JTIs is idempotent.
    expect(await store.registerIssuedTokensRpc('c', 'at-1', 'rt-1')).toBe(true);
  });

  it('V2 registers only for the consuming redemption id', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-new' });
    expect(await v2('c', { redemptionId: 'r-other' })).toEqual({ v: 1, result: 'invalid' });
    expect(record('c').finalizedAtMs).toBeUndefined();
    expect(await v2('c')).toEqual({ v: 1, result: 'registered' });
    expect(await v2('c')).toEqual({ v: 1, result: 'registered' });
    expect(await v2('c', { accessTokenJti: 'at-other' })).toEqual({ v: 1, result: 'replayed' });
    expect(record('c').replayDetectedBeforeTokenRegistration).toBe(true);
  });

  it('V2 rejects malformed input', async () => {
    await expect(v2('c', { accessTokenExpiresAtMs: 0 })).rejects.toThrow(
      'Invalid token registration'
    );
    await expect(v2('c', { refresh: { jti: 'r', owner: '', clientId: CLIENT } })).rejects.toThrow(
      'Invalid token registration'
    );
    await expect(v2('c', { tenantId: '../x' })).rejects.toThrow('Invalid tenant ID');
  });

  it('M11: admin agent, old Worker, new DO: provisional access JTI finalized; a replay settles the access marker synchronously', async () => {
    await store.storeCodeRpc(
      codeRequest('a', {
        userId: 'admin-1',
        subjectType: 'admin_user',
        authorizationServer: 'admin_agent',
      })
    );
    const agent = oldAdminAgentWorker(store, revocation, {
      tenantId: T,
      clientId: CLIENT,
      currentTtlSeconds: () => 900,
    });
    expect(
      await agent.redeem('a', { accessTokenJti: 'agent-at', refreshTokenJti: 'agent-rt' })
    ).toEqual({ kind: 'issued', accessTokenJti: 'agent-at', refreshTokenJti: 'agent-rt' });
    expect(record('a')).toMatchObject({
      issuedAccessTokenJti: 'agent-at',
      issuedRefreshTokenJti: 'agent-rt',
      finalizedAtMs: NOW,
    });

    const replay = await agent.redeem('a', {
      accessTokenJti: 'agent-at-2',
      refreshTokenJti: 'agent-rt-2',
    });
    expect(replay).toEqual({ kind: 'replay', revoked: ['agent-at'] });
    const [access, family] = record('a').obligations!;
    expect(access).toMatchObject({
      kind: 'access',
      jti: 'agent-at',
      expirySource: 'legacy_ceiling',
      state: 'settled',
      monotonicProven: true,
      confirmingWriteDone: true,
    });
    // The family is resolved by the rotator scan (steps 7–8); here it waits with owner unknown.
    expect(family).toMatchObject({
      kind: 'family',
      firstJti: 'agent-rt',
      ownerSource: 'unknown',
      state: 'pending',
    });
    // Full-duration marker written before the old Worker's own 900 s write; max keeps it.
    expect(revocation.markers.get('agent-at')!.expiresAt).toBe(NOW + DAY_MS);
    expect(revocation.writes.map((write) => write.source)).toEqual([
      'authority',
      'authority',
      'old-agent-replay',
    ]);
  });

  it('M13: a mismatching provisional access JTI → false / replayed, obligations for both JTIs', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { accessTokenJti: 'provisional-at' });
    expect(await store.registerIssuedTokensRpc('c', 'other-at', 'other-rt')).toBe(false);
    expect(record('c').replayDetectedBeforeTokenRegistration).toBe(true);
    const jtis = record('c').obligations!.map((obligation) =>
      obligation.kind === 'access' ? obligation.jti : obligation.firstJti
    );
    expect(jtis).toEqual(['provisional-at', 'other-at', 'other-rt']);
    // Old caller: both access JTIs settled synchronously at the full ceiling.
    expect(revocation.isRevoked('provisional-at', NOW + DAY_MS - 1)).toBe(true);
    expect(revocation.isRevoked('other-at', NOW + DAY_MS - 1)).toBe(true);

    // The V2 path gives the same classification on a fresh code.
    await store.storeCodeRpc(codeRequest('d'));
    await consume('d', { accessTokenJti: 'provisional-d', redemptionId: 'r-new' });
    expect(await v2('d')).toEqual({ v: 1, result: 'replayed' });
    expect(
      record('d').obligations!.map((obligation) =>
        obligation.kind === 'access' ? obligation.jti : obligation.firstJti
      )
    ).toEqual(['provisional-d', 'at-new', 'rt-new']);
  });

  it('M7: a pre-A0 replay flag → old register false, V2 replayed', async () => {
    await putPreA0Record('c', { used: true, replayDetectedBeforeTokenRegistration: true });
    expect(await store.registerIssuedTokensRpc('c', 'late-at')).toBe(false);
    expect(record('c').issuedAccessTokenJti).toBe('late-at');
    expect(record('c').obligations![0]).toMatchObject({ kind: 'access', jti: 'late-at' });
    expect(await v2('c')).toEqual({ v: 1, result: 'replayed' });
    const family = record('c').obligations!.find((obligation) => obligation.kind === 'family');
    // No redemption id on a pre-A0 row: the V2 caller's owner is not trusted.
    expect(family).toMatchObject({ firstJti: 'rt-new', ownerSource: 'unknown' });
  });

  it('registered with different JTIs → false / replayed with obligations for both', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c');
    expect(await store.registerIssuedTokensRpc('c', 'at-1')).toBe(true);
    expect(await store.registerIssuedTokensRpc('c', 'at-2')).toBe(false);
    expect(
      record('c').obligations!.map((obligation) => (obligation as { jti: string }).jti)
    ).toEqual(['at-1', 'at-2']);
  });

  it('a late V2 registration on a replayed code attaches with the owner when the redemption id is equal', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-new' });
    await consume('c', { redemptionId: 'r-attacker' });
    expect(await v2('c')).toEqual({ v: 1, result: 'replayed' });
    expect(record('c').obligations).toEqual([
      expect.objectContaining({ kind: 'access', jti: 'at-new', expiresAtMs: NOW + 3_600_000 }),
      expect.objectContaining({ kind: 'family', firstJti: 'rt-new', owner: USER }),
    ]);
    expect(record('c').issuedAccessTokenJti).toBe('at-new');
  });

  it('attachReplayedIssueRpc: attached, then already; invalid on a code that is not replayed', async () => {
    const attach = (code: string) =>
      store.attachReplayedIssueRpc({
        tenantId: T,
        code,
        redemptionId: 'r-new',
        accessTokenJti: 'at-new',
        accessTokenExpiresAtMs: NOW + 3_600_000,
      });
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-new' });
    expect(await attach('c')).toEqual({ v: 1, result: 'invalid' });
    await consume('c', { redemptionId: 'r-2' });
    expect(await attach('c')).toEqual({ v: 1, result: 'attached' });
    expect(await attach('c')).toEqual({ v: 1, result: 'already' });
    expect(await attach('missing')).toEqual({ v: 1, result: 'invalid' });
  });

  it('authorityInfoRpc proves the version', async () => {
    expect(await store.authorityInfoRpc()).toEqual({ authorityVersion: 1 });
  });

  it('M8: an old code DO lacks authorityInfoRpc (unsupported → legacy mode); a transport error is a failure (503)', async () => {
    const legacy = new LegacyCodeStore(harness.storage);
    const unsupported = await legacy.authorityInfoRpc().catch((error: unknown) => error);
    expect(classifyDoCallFailure(unsupported)).toBe('unsupported');
    expect(classifyDoCallFailure(new Error('Network connection lost.'))).toBe('failure');
  });
});

describe('HTTP legacy surface', () => {
  const post = (path: string, body: unknown) =>
    store.fetch(
      new Request(`https://store.example${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );

  it('POST /code echoes the bound; /code/consume replay and /code/:code/tokens refusal settle synchronously', async () => {
    const stored = await post('/code', codeRequest('h'));
    expect(stored.status).toBe(201);
    expect((await stored.json<{ bound: unknown }>()).bound).toEqual({
      kind: 'bound',
      ms: 1,
      source: 'store_assigned',
    });
    expect((await post('/code/consume', { code: 'h', tenantId: T, clientId: CLIENT })).status).toBe(
      200
    );
    expect((await post('/code/h/tokens', { accessTokenJti: 'at-h' })).status).toBe(200);
    const replay = await post('/code/consume', { code: 'h', tenantId: T, clientId: CLIENT });
    expect(replay.status).toBe(400);
    expect(revocation.markers.get('at-h')!.expiresAt).toBe(NOW + DAY_MS);

    expect((await post('/code/h/tokens', { accessTokenJti: 'at-h2' })).status).toBe(404);
    expect(revocation.markers.get('at-h2')!.expiresAt).toBe(NOW + DAY_MS);
  });
});

describe('synchronous settlement at the legacy entrypoints (§3.5)', () => {
  async function registeredCode(code: string): Promise<void> {
    await store.storeCodeRpc(codeRequest(code));
    await consume(code);
    await store.registerIssuedTokensRpc(code, `${code}-at`, `${code}-rt`);
  }

  it('the old /token replay: the full-duration marker exists before the legacy result returns; the 3,600 s write cannot shorten it', async () => {
    await registeredCode('c');
    const token = oldTokenWorker(store, revocation, { tenantId: T, clientId: CLIENT });
    const result = await token.redeem('c', { accessTokenJti: 'x' });
    expect(result).toEqual({ kind: 'replay', revoked: ['c-at', 'c-rt'] });
    const authorityWrite = revocation.writes.findIndex((write) => write.source === 'authority');
    const ownWrite = revocation.writes.findIndex((write) => write.source === 'old-token-replay');
    expect(authorityWrite).toBeGreaterThanOrEqual(0);
    expect(authorityWrite).toBeLessThan(ownWrite);
    expect(revocation.sample('c-at', NOW, NOW + DAY_MS - 1_000, 3_600_000).every(Boolean)).toBe(
      true
    );
    expect(record('c').obligations![0]).toMatchObject({ state: 'settled' });
  });

  it('an unversioned (legacy) revocation object: the marker is written, the obligation stays pending as unsupported', async () => {
    revocation = new RevocationWorld('legacy');
    harness = newHarness();
    store = await harness.ready();
    await registeredCode('c');
    const replay = await consume('c');
    expect(replay.replayAttack).toEqual({ accessTokenJti: 'c-at', refreshTokenJti: 'c-rt' });
    expect(record('c').obligations![0]).toMatchObject({
      state: 'pending',
      lastFailure: 'unsupported',
      attempts: 1,
      nextAttemptAtMs: NOW + 30_000,
    });
    expect(record('c').obligations![0]).not.toHaveProperty('monotonicProven');
  });

  it('a failed revocation write: pending as failure, the legacy result is still returned', async () => {
    await registeredCode('c');
    revocation.failNext();
    const replay = await consume('c');
    expect(replay.outcome).toBe('replay');
    expect(record('c').obligations![0]).toMatchObject({
      state: 'pending',
      lastFailure: 'failure',
      attempts: 1,
    });
  });

  it('withheld revocation responses: the legacy result is returned after the 2 s budget, the obligation pending', async () => {
    await registeredCode('c');
    revocation.hang();
    let answered = false;
    const replay = consume('c').then((result) => {
      answered = true;
      return result;
    });
    await clock.advance(1_999);
    expect(answered).toBe(false);
    await clock.advance(1);
    expect((await replay).outcome).toBe('replay');
    expect(record('c').obligations![0]).toMatchObject({ state: 'pending' });
  });

  it('a failed write of the settlement outcome still returns the legacy result; the obligation stays pending', async () => {
    await putPreA0Record('c', {
      used: true,
      replayDetectedBeforeTokenRegistration: true,
      issuedAccessTokenJti: 'c-at',
      obligations: [
        {
          kind: 'access',
          jti: 'c-at',
          expiresAtMs: NOW + DAY_MS,
          expirySource: 'legacy_ceiling',
          state: 'pending',
          attempts: 0,
          nextAttemptAtMs: NOW,
        },
      ],
    });
    harness.storage.failNext('put', 'async', { key: 'code:c' });
    const replay = await consume('c');
    expect(replay.replayAttack).toEqual({ accessTokenJti: 'c-at', refreshTokenJti: undefined });
    expect(revocation.markers.get('c-at')!.expiresAt).toBe(NOW + DAY_MS);
    expect(record('c').obligations![0]).toMatchObject({ state: 'pending', attempts: 0 });
  });

  it('an access obligation already past its expiry is settled by expiry, without a write', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-new' });
    await v2('c', { accessTokenExpiresAtMs: NOW + 1_000, refresh: undefined });
    clock.set(NOW + 2_000);
    await consume('c');
    expect(record('c').obligations![0]).toMatchObject({ state: 'settled', attempts: 0 });
    expect(revocation.writes).toEqual([]);
  });

  it('M6: a pre-A0 registered row replayed: the 86,400 s ceiling from the observation; the family waits for the scan', async () => {
    await putPreA0Record('c', {
      used: true,
      issuedAccessTokenJti: 'pre-at',
      issuedRefreshTokenJti: 'pre-rt',
    });
    clock.set(NOW + 10_000);
    const replay = await consume('c');
    expect(replay.replayAttack).toEqual({ accessTokenJti: 'pre-at', refreshTokenJti: 'pre-rt' });
    expect(record('c').obligations).toEqual([
      expect.objectContaining({
        kind: 'access',
        jti: 'pre-at',
        expiresAtMs: NOW + 10_000 + DAY_MS,
        expirySource: 'legacy_ceiling',
        state: 'settled',
      }),
      expect.objectContaining({
        kind: 'family',
        firstJti: 'pre-rt',
        clientId: CLIENT,
        ownerSource: 'unknown',
        state: 'pending',
      }),
    ]);
    expect(revocation.markers.get('pre-at')!.expiresAt).toBe(NOW + 10_000 + DAY_MS);
  });

  it('M2: old consume → new replay → old register: false, attached, access settled; the family waits for the scan', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c'); // old Worker
    const newReplay = await consume('c', { redemptionId: 'r-new' });
    expect(newReplay.outcome).toBe('replay');
    expect(revocation.writes).toEqual([]);
    expect(await store.registerIssuedTokensRpc('c', 'old-at', 'old-rt')).toBe(false);
    expect(record('c')).toMatchObject({
      issuedAccessTokenJti: 'old-at',
      issuedRefreshTokenJti: 'old-rt',
    });
    expect(record('c').obligations).toEqual([
      expect.objectContaining({ kind: 'access', jti: 'old-at', state: 'settled' }),
      expect.objectContaining({
        kind: 'family',
        firstJti: 'old-rt',
        ownerSource: 'unknown',
        state: 'pending',
      }),
    ]);
    expect(revocation.isRevoked('old-at', NOW + DAY_MS - 1)).toBe(true);
  });
});

describe('old and new code on the same object', () => {
  it('M9: new → old → new: no resurrection', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-new' });
    await v2('c');
    harness.evict();

    const oldCode = new LegacyCodeStore(harness.storage);
    expect(
      (await oldCode.consumeCodeRpc({ code: 'c', tenantId: T, clientId: CLIENT })).replayAttack
    ).toEqual({
      accessTokenJti: 'at-new',
      refreshTokenJti: 'rt-new',
    });
    expect(record('c').used).toBe(true);

    store = await harness.ready();
    expect((await consume('c', { redemptionId: 'r-3' })).outcome).toBe('replay');
    expect(record('c')).toMatchObject({ used: true, replayDetectedBeforeTokenRegistration: true });
  });

  it('M10: new consumed → old replay → new reads replayed', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-new' });
    harness.evict();
    const oldCode = new LegacyCodeStore(harness.storage);
    await oldCode.consumeCodeRpc({ code: 'c', tenantId: T, clientId: CLIENT });
    expect(record('c').replayDetectedBeforeTokenRegistration).toBe(true);
    store = await harness.ready();
    expect(await v2('c')).toEqual({ v: 1, result: 'replayed' });
    expect(record('c').obligations).toEqual([
      expect.objectContaining({ kind: 'access', jti: 'at-new' }),
      expect.objectContaining({ kind: 'family', firstJti: 'rt-new', owner: USER }),
    ]);
  });

  it('M20: the object upgrades between consume and register: old register → true', async () => {
    harness.evict();
    const oldCode = new LegacyCodeStore(harness.storage);
    await oldCode.storeCodeRpc({ ...codeRequest('c') });
    await oldCode.consumeCodeRpc({ code: 'c', tenantId: T, clientId: CLIENT });
    store = await harness.ready();
    expect(await store.registerIssuedTokensRpc('c', 'at-1', 'rt-1')).toBe(true);
    expect(record('c')).toMatchObject({ finalizedAtMs: NOW, issuedAccessTokenJti: 'at-1' });
  });

  it('an old-code registration on a new-consumed code reads as consumed with provisional JTIs', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-new' });
    const oldCode = new LegacyCodeStore(harness.storage);
    expect(await oldCode.registerIssuedTokensRpc('c', 'at-new', 'rt-new')).toBe(true);
    harness.evict();
    store = await harness.ready();
    // Same JTIs as the provisional ones: the V2 retry finalizes.
    expect(await v2('c')).toEqual({ v: 1, result: 'registered' });
  });
});
