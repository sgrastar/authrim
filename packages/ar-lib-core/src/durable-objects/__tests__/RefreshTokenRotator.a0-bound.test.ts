/**
 * RefreshTokenRotator under PR A0 (step 7, §3.5 and §3.7): the discriminated echo of the stored
 * bound, `bound_source` and the store-assigned bound, malformed bounds (a value, never a throw),
 * the legacy-family fixtures as the refresh store reads them, `settleFamilyObligationRpc`,
 * `revokeFamilyIfCurrentRpc` (and its fallback on an old rotator), `clampLegacyFamilyBoundRpc`,
 * and the refresh-store forwarding. Real class over the harness storage. Covers M18.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RefreshTokenRotator, type TokenFamilyV2 } from '../RefreshTokenRotator';
import {
  classifyFamilyBound,
  familyBoundForRefresh,
  isNonAccountFamilyOwner,
  parseStoredFamilyBound,
  type StoredFamilyBound,
} from '../refresh-family-bound';
import type { Env } from '../../types/env';
import { getRefreshToken, storeRefreshToken } from '../../utils/refresh-token-store';
import {
  createRefreshTokenFamily,
  revokeRefreshTokenFamilyIfCurrent,
  settleFamilyObligation,
} from '../../services/refresh-token-family-store';
import { AccountEpochWorld, DoHarness, SimClock, fakeNamespace, rotatorStub } from './do-harness';

/** A real admin-agent family key (`agf_` + crypto.randomUUID()). */
const AGENT_FAMILY = 'agf_3f2b8c1e-9d4a-4b6e-8a1f-2c3d4e5f6a7b';

vi.mock('../../utils/audit-log', () => ({ createAuditLog: vi.fn(async () => undefined) }));
vi.mock('../../services/effective-settings', () => ({
  resolveEffectiveSettings: vi.fn(async () => ({})),
}));

const NOW = 1_800_000_000_000;
const T = 'tenant-a';
const CLIENT = 'client-1';
const USER = 'user-1';
const DAY_S = 86_400;

let clock: SimClock;
let epochs: AccountEpochWorld;
let harness: DoHarness<RefreshTokenRotator>;
let rotator: RefreshTokenRotator;

function env(): Env {
  return {
    SESSION_REVOCATION_STORE: epochs.namespace(),
    REFRESH_TOKEN_ROTATOR: fakeNamespace(() => rotator),
  } as unknown as Env;
}

beforeEach(async () => {
  clock = new SimClock(NOW);
  epochs = new AccountEpochWorld();
  harness = new DoHarness(
    (state, environment) => new RefreshTokenRotator(state, environment as Env),
    undefined
  );
  // The env refers to the harness's own rotator, so it is built lazily.
  (harness as unknown as { env: unknown }).env = env();
  rotator = await harness.ready();
});

afterEach(() => {
  clock.restore();
});

const create = (jti: string, extra: Record<string, unknown> = {}) =>
  rotator.createFamilyRpc({
    jti,
    userId: USER,
    clientId: CLIENT,
    scope: 'openid',
    ttl: 30 * DAY_S,
    tenantId: T,
    generation: 1,
    shardIndex: 0,
    ...extra,
  });

const stored = (userId = USER) => harness.storage.values.get(`f:${userId}`) as TokenFamilyV2;

/** Writes a family as pre-A0 code (or an old rotator) left it. */
async function putLegacyFamily(userId: string, fields: Partial<TokenFamilyV2>): Promise<void> {
  await harness.storage.put('m:tenantId', T);
  await harness.storage.put(`f:${userId}`, {
    tenant_id: T,
    version: 1,
    last_jti: 'legacy-jti',
    last_used_at: NOW - 1_000,
    expires_at: NOW + 30 * DAY_S * 1000,
    user_id: userId,
    client_id: CLIENT,
    allowed_scope: 'openid',
    ...fields,
  });
  harness.evict();
  rotator = await harness.ready();
}

describe('createFamilyRpc: bound echo and the store-assigned bound (§3.7)', () => {
  it('records and echoes a supplied bound', async () => {
    const result = await create('v1_0_rt_a', { bound: { kind: 'bound', ms: 1_234 } });
    expect(result.bound).toEqual({ kind: 'bound', ms: 1_234, source: 'supplied' });
    expect(stored()).toMatchObject({ revocation_bound_at_ms: 1_234, bound_source: 'supplied' });
    expect(epochs.reads).toEqual([]);
  });

  it('M21 (v) rotator side: an old Worker without a bound, epoch ahead of wall time → store_assigned E + 1', async () => {
    epochs.setEpoch(T, USER, NOW + 5_000);
    const result = await create('v1_0_rt_a');
    expect(result.bound).toEqual({ kind: 'bound', ms: NOW + 5_001, source: 'store_assigned' });
    expect(stored()).toMatchObject({
      revocation_bound_at_ms: NOW + 5_001,
      bound_source: 'store_assigned',
    });
    expect(parseStoredFamilyBound(result.bound)).toEqual(result.bound);
  });

  it('no epoch → bound 1', async () => {
    expect((await create('v1_0_rt_a')).bound).toEqual({
      kind: 'bound',
      ms: 1,
      source: 'store_assigned',
    });
  });

  it('an admin-agent family (agf_…) without a bound: no authentication-state read, no bound stored, echoed non_account', async () => {
    epochs.setEpoch(T, AGENT_FAMILY, NOW + 5_000);
    const result = await create('v1_0_rt_agent', { userId: AGENT_FAMILY });
    expect(epochs.reads).toEqual([]);
    expect(result.bound).toEqual({ kind: 'unbounded', source: 'non_account' });
    expect(parseStoredFamilyBound(result.bound)).toEqual(result.bound);
    expect('revocation_bound_at_ms' in stored(AGENT_FAMILY)).toBe(false);
    expect('bound_source' in stored(AGENT_FAMILY)).toBe(false);
    expect(familyBoundForRefresh(stored(AGENT_FAMILY))).toEqual({
      boundSource: 'non_account',
      revocationBoundAtMs: 'none',
    });
    // No epoch applies, so the legacy clamp never stamps one either.
    expect(
      await rotator.clampLegacyFamilyBoundRpc({
        userId: AGENT_FAMILY,
        lastJti: 'v1_0_rt_agent',
        version: 1,
        boundMs: NOW,
      })
    ).toEqual({ v: 1, outcome: 'not_clampable' });
    expect('revocation_bound_at_ms' in stored(AGENT_FAMILY)).toBe(false);
    // A bound persisted on an admin-agent family is malformed, never a numeric bound.
    expect(
      classifyFamilyBound({
        user_id: AGENT_FAMILY,
        revocation_bound_at_ms: 1,
        bound_source: 'store_assigned',
      })
    ).toBe('malformed');
  });

  it('a supplied bound on an admin-agent family is refused, nothing written, nothing read', async () => {
    await expect(
      create('v1_0_rt_agent', { userId: AGENT_FAMILY, bound: { kind: 'bound', ms: 1_234 } })
    ).rejects.toThrow('Grant bound on a non-account family');
    expect(stored(AGENT_FAMILY)).toBeUndefined();
    expect(epochs.reads).toEqual([]);
  });

  describe('an account id that begins with agf_ (a 21-character NanoID can)', () => {
    const ACCOUNT = 'agf_Zx9-QwErTy_12345a';

    it('is an account owner: a supplied bound is accepted and recorded', async () => {
      expect(ACCOUNT).toHaveLength(21);
      const result = await create('v1_0_rt_a', {
        userId: ACCOUNT,
        bound: { kind: 'bound', ms: 1_234 },
      });
      expect(result.bound).toEqual({ kind: 'bound', ms: 1_234, source: 'supplied' });
      expect(familyBoundForRefresh(stored(ACCOUNT))).toMatchObject({
        boundSource: 'supplied',
        revocationBoundAtMs: 1_234,
      });
    });

    it('is an account owner: without a bound the rotator reads its epoch (store_assigned)', async () => {
      epochs.setEpoch(T, ACCOUNT, NOW + 7_000);
      const result = await create('v1_0_rt_a', { userId: ACCOUNT });
      expect(epochs.reads).toHaveLength(1);
      expect(result.bound).toEqual({ kind: 'bound', ms: NOW + 7_001, source: 'store_assigned' });
    });

    it('the prefix or a malformed key alone is not an agent family', () => {
      expect(isNonAccountFamilyOwner(ACCOUNT)).toBe(false);
      expect(isNonAccountFamilyOwner('agf_1')).toBe(false);
      expect(isNonAccountFamilyOwner(AGENT_FAMILY.toUpperCase())).toBe(false);
      expect(isNonAccountFamilyOwner(`${AGENT_FAMILY}x`)).toBe(false);
      expect(isNonAccountFamilyOwner(AGENT_FAMILY)).toBe(true);
      expect(isNonAccountFamilyOwner(`agf_${crypto.randomUUID()}`)).toBe(true);
    });
  });

  it('an end-user family without a bound still reads the epoch and gets store_assigned', async () => {
    epochs.setEpoch(T, USER, NOW + 9_000);
    const result = await create('v1_0_rt_a');
    expect(epochs.reads).toHaveLength(1);
    expect(result.bound).toEqual({ kind: 'bound', ms: NOW + 9_001, source: 'store_assigned' });
  });

  it('an epoch read failure → store_unbounded, no number, and the creation still succeeds', async () => {
    epochs.failReads = true;
    const result = await create('v1_0_rt_a');
    expect(result).toMatchObject({ version: 1, newJti: 'v1_0_rt_a' });
    expect(result.bound).toEqual({ kind: 'unbounded', source: 'store_unbounded' });
    expect(stored().bound_source).toBe('store_unbounded');
    expect('revocation_bound_at_ms' in stored()).toBe(false);
  });

  it.each([
    [{ kind: 'bound', ms: 0 }],
    [{ kind: 'bound', ms: 1.5 }],
    [{ kind: 'bound' }],
    [{ kind: 'tier2_unbounded' }],
    [null],
    ['bound'],
  ])('refuses a malformed bound input %j, nothing written', async (bound) => {
    await expect(create('v1_0_rt_a', { bound })).rejects.toThrow(
      'Invalid refresh token family bound'
    );
    expect(stored()).toBeUndefined();
  });

  it('rotation keeps the bound and never stamps one on an unbounded family', async () => {
    await create('v1_0_rt_a', { bound: { kind: 'bound', ms: 77 } });
    const rotated = await rotator.rotateRpc({
      incomingVersion: 1,
      incomingJti: 'v1_0_rt_a',
      userId: USER,
      clientId: CLIENT,
      tenantId: T,
    });
    expect(stored()).toMatchObject({
      version: 2,
      last_jti: rotated.newJti,
      revocation_bound_at_ms: 77,
      bound_source: 'supplied',
    });

    await putLegacyFamily('legacy-user', { created_at: NOW - 10_000, first_jti: 'legacy-jti' });
    await rotator.rotateRpc({
      incomingVersion: 1,
      incomingJti: 'legacy-jti',
      userId: 'legacy-user',
      clientId: CLIENT,
      tenantId: T,
    });
    expect(stored('legacy-user').version).toBe(2);
    expect('revocation_bound_at_ms' in stored('legacy-user')).toBe(false);
    expect('bound_source' in stored('legacy-user')).toBe(false);
  });

  it('HTTP POST /family forwards the bound and answers the echo', async () => {
    const response = await rotator.fetch(
      new Request('https://rotator.example/family', {
        method: 'POST',
        body: JSON.stringify({
          jti: 'v1_0_rt_h',
          userId: USER,
          clientId: CLIENT,
          scope: 'openid',
          tenantId: T,
          generation: 1,
          shardIndex: 0,
          bound: { kind: 'bound', ms: 9 },
        }),
      })
    );
    expect(response.status).toBe(201);
    expect((await response.json<{ bound: StoredFamilyBound }>()).bound).toEqual({
      kind: 'bound',
      ms: 9,
      source: 'supplied',
    });
  });

  it('M18: an old rotator answers without the echo, which the caller reads as legacy (the created_at row)', async () => {
    const oldRotator = rotatorStub('old');
    const oldEcho = (await oldRotator.createFamilyRpc({
      userId: USER,
      jti: 'f',
      bound: { kind: 'bound', ms: 5 },
    })) as { bound?: unknown };
    expect(parseStoredFamilyBound(oldEcho.bound)).toBeNull();
    // Such a family carries wall-clock created_at and no bound; with an epoch ahead of wall time
    // its created_at is at or below the epoch, so the refresh can be refused (§17.6 limitation).
    const epochAhead = NOW + 60_000;
    await putLegacyFamily(USER, { created_at: NOW, first_jti: 'legacy-jti' });
    expect(classifyFamilyBound(stored())).toEqual({ kind: 'legacy' });
    const data = await getRefreshToken(env(), USER, 1, CLIENT, 'legacy-jti', T);
    expect(data).toMatchObject({
      family_created_at: NOW,
      family_revocation_bound_at_ms: 'none',
      family_first_jti: 'legacy-jti',
      family_version: 1,
    });
    expect(data!.family_bound_source).toBeUndefined();
    expect(data!.family_created_at! <= epochAhead).toBe(true);
  });
});

describe('legacy-family fixtures as the refresh store reads them (§3.7)', () => {
  const read = (jti = 'legacy-jti') => getRefreshToken(env(), USER, 1, CLIENT, jti, T);

  it.each([
    ['supplied', { revocation_bound_at_ms: 10, bound_source: 'supplied' }, 10, 'supplied'],
    [
      'store_assigned',
      { revocation_bound_at_ms: 11, bound_source: 'store_assigned' },
      11,
      'store_assigned',
    ],
    [
      'legacy_clamped',
      { revocation_bound_at_ms: 12, bound_source: 'legacy_clamped' },
      12,
      'legacy_clamped',
    ],
    ['store_unbounded', { bound_source: 'store_unbounded' }, 'none', 'store_unbounded'],
    ['pre-A0 with created_at', { created_at: NOW - 1 }, 'none', undefined],
    ['pre-A0 without created_at (D13)', {}, 'none', undefined],
    ['pre-A0 without first_jti', { first_jti: undefined }, 'none', undefined],
  ] as const)('%s', async (_label, fields, bound, source) => {
    await putLegacyFamily(USER, { first_jti: 'legacy-jti', ...fields });
    const data = await read();
    expect(data!.family_revocation_bound_at_ms).toBe(bound);
    expect(data!.family_bound_source).toBe(source);
  });

  it.each([
    ['a bound without a source', { revocation_bound_at_ms: 5 }],
    ['a bounded source without a number', { bound_source: 'supplied' }],
    ['a non-integer bound', { revocation_bound_at_ms: 1.5, bound_source: 'supplied' }],
    ['a string bound', { revocation_bound_at_ms: '5', bound_source: 'store_assigned' }],
    [
      'an unbounded source with a number',
      { revocation_bound_at_ms: 5, bound_source: 'store_unbounded' },
    ],
    ['an unknown source', { revocation_bound_at_ms: 5, bound_source: 'other' }],
  ])('malformed: %s → "malformed", read without throwing', async (_label, fields) => {
    await putLegacyFamily(USER, fields as Partial<TokenFamilyV2>);
    const data = await read();
    expect(data!.family_revocation_bound_at_ms).toBe('malformed');
    expect(data!.family_bound_source).toBeUndefined();
  });
});

describe('settleFamilyObligationRpc (§3.5)', () => {
  it('owner hint: the family issued with firstJti is revoked, even after it rotated (M12 rotator half)', async () => {
    await rotator.createFamilyRpc({
      jti: 'v1_0_rt_agent',
      userId: AGENT_FAMILY,
      clientId: CLIENT,
      scope: 'openid',
      ttl: DAY_S,
      tenantId: T,
      generation: 1,
      shardIndex: 0,
    });
    await rotator.rotateRpc({
      incomingVersion: 1,
      incomingJti: 'v1_0_rt_agent',
      userId: AGENT_FAMILY,
      clientId: CLIENT,
      tenantId: T,
    });
    // The pre-A0 path matches only the last JWT ID and misses the rotated family.
    expect(await rotator.revokeByJtiRpc('v1_0_rt_agent')).toBe(false);
    const scan = vi.spyOn(harness.storage, 'list');
    expect(
      await rotator.settleFamilyObligationRpc({
        firstJti: 'v1_0_rt_agent',
        ownerHint: AGENT_FAMILY,
      })
    ).toEqual({ v: 1, outcome: 'revoked', owner: AGENT_FAMILY });
    expect(stored(AGENT_FAMILY)).toBeUndefined();
    // Found by the hint, without a scan.
    expect(scan).not.toHaveBeenCalled();
  });

  it('owner unknown: a scan finds the live family (M2/M6/M11 rotator half)', async () => {
    await create('v1_0_rt_a');
    expect(await rotator.settleFamilyObligationRpc({ firstJti: 'v1_0_rt_a' })).toEqual({
      v: 1,
      outcome: 'revoked',
      owner: USER,
    });
    expect(stored()).toBeUndefined();
    // Retried after the revocation: every family records first_jti → absent (proof).
    expect(await rotator.settleFamilyObligationRpc({ firstJti: 'v1_0_rt_a' })).toEqual({
      v: 1,
      outcome: 'absent',
    });
  });

  it('a wrong owner hint falls back to the scan', async () => {
    await create('v1_0_rt_a');
    expect(
      await rotator.settleFamilyObligationRpc({ firstJti: 'v1_0_rt_a', ownerHint: 'someone' })
    ).toMatchObject({ outcome: 'revoked', owner: USER });
  });

  it('an expired match → replaced, nothing revoked', async () => {
    await create('v1_0_rt_a', { ttl: 1 });
    clock.set(NOW + 2_000);
    expect(await rotator.settleFamilyObligationRpc({ firstJti: 'v1_0_rt_a' })).toEqual({
      v: 1,
      outcome: 'replaced',
      owner: USER,
    });
  });

  it('a family re-issued for the same user (another first_jti) is left alone; the old one is absent', async () => {
    await create('v1_0_rt_a');
    await create('v1_0_rt_b');
    expect(
      await rotator.settleFamilyObligationRpc({ firstJti: 'v1_0_rt_a', ownerHint: USER })
    ).toEqual({ v: 1, outcome: 'absent' });
    expect(stored().first_jti).toBe('v1_0_rt_b');
  });

  it('a legacy family without first_jti, never rotated, whose last JWT ID matches → revoked', async () => {
    await putLegacyFamily(USER, { last_jti: 'old-rt', version: 1 });
    expect(await rotator.settleFamilyObligationRpc({ firstJti: 'old-rt' })).toEqual({
      v: 1,
      outcome: 'revoked',
      owner: USER,
    });
  });

  it('a legacy family without first_jti that rotated → unresolved (pending)', async () => {
    await putLegacyFamily(USER, { last_jti: 'old-rt-2', version: 2 });
    expect(await rotator.settleFamilyObligationRpc({ firstJti: 'old-rt' })).toEqual({
      v: 1,
      outcome: 'unresolved',
    });
    expect(stored()).toBeDefined();
  });

  it('an empty rotator → absent', async () => {
    expect(await rotator.settleFamilyObligationRpc({ firstJti: 'x' })).toEqual({
      v: 1,
      outcome: 'absent',
    });
  });

  it('refuses a malformed request', async () => {
    await expect(rotator.settleFamilyObligationRpc({ firstJti: '' })).rejects.toThrow(
      'Invalid family obligation'
    );
    await expect(
      rotator.settleFamilyObligationRpc({ firstJti: 'x', ownerHint: '' })
    ).rejects.toThrow('Invalid family obligation');
  });

  it('settleFamilyObligation (store): proof only from v:1 revoked/absent/replaced', async () => {
    await create('v1_0_rt_a');
    const input = { tenantId: T, clientId: CLIENT, firstJti: 'v1_0_rt_a' };
    expect(await settleFamilyObligation(env(), input)).toEqual({
      kind: 'proven',
      outcome: 'revoked',
      owner: USER,
    });
    await putLegacyFamily('other', { last_jti: 'z', version: 3 });
    expect(await settleFamilyObligation(env(), { ...input, firstJti: 'q' })).toEqual({
      kind: 'pending',
      reason: 'unresolved',
    });
    const old = {
      REFRESH_TOKEN_ROTATOR: fakeNamespace(() => rotatorStub('old')),
    } as unknown as Env;
    expect(await settleFamilyObligation(old, input)).toEqual({
      kind: 'pending',
      reason: 'unsupported',
    });
    const unversioned = {
      REFRESH_TOKEN_ROTATOR: fakeNamespace(() => ({
        settleFamilyObligationRpc: async () => ({ outcome: 'revoked' }),
      })),
    } as unknown as Env;
    expect(await settleFamilyObligation(unversioned, input)).toEqual({
      kind: 'pending',
      reason: 'unsupported',
    });
    const failing = {
      REFRESH_TOKEN_ROTATOR: fakeNamespace(() => ({
        settleFamilyObligationRpc: async () => {
          throw new Error('Network connection lost.');
        },
      })),
    } as unknown as Env;
    expect(await settleFamilyObligation(failing, input)).toEqual({
      kind: 'pending',
      reason: 'failure',
    });
    expect(await settleFamilyObligation({} as Env, input)).toEqual({
      kind: 'pending',
      reason: 'failure',
    });
  });
});

describe('revokeFamilyIfCurrentRpc (§3.7)', () => {
  it('revokes only the current token’s family', async () => {
    await create('v1_0_rt_a');
    expect(await rotator.revokeFamilyIfCurrentRpc(USER, 'v1_0_rt_a', 2)).toEqual({
      v: 1,
      outcome: 'not_current',
    });
    expect(await rotator.revokeFamilyIfCurrentRpc(USER, 'other', 1)).toEqual({
      v: 1,
      outcome: 'not_current',
    });
    expect(stored()).toBeDefined();
    expect(await rotator.revokeFamilyIfCurrentRpc(USER, 'v1_0_rt_a', 1)).toEqual({
      v: 1,
      outcome: 'revoked',
    });
    expect(stored()).toBeUndefined();
    expect(await rotator.revokeFamilyIfCurrentRpc(USER, 'v1_0_rt_a', 1)).toEqual({
      v: 1,
      outcome: 'absent',
    });
  });

  it('the store helper falls back to revokeFamilyRpc on an old rotator and throws on a failure', async () => {
    const revokeFamilyRpc = vi.fn(async () => undefined);
    const old = {
      REFRESH_TOKEN_ROTATOR: fakeNamespace(() => ({
        revokeFamilyIfCurrentRpc: async () => {
          throw new Error(
            'The RPC receiver does not implement the method "revokeFamilyIfCurrentRpc".'
          );
        },
        revokeFamilyRpc,
      })),
    } as unknown as Env;
    const input = {
      tenantId: T,
      clientId: CLIENT,
      userId: USER,
      lastJti: 'v1_0_rt_a',
      version: 1,
      reason: 'grant_revoked',
    };
    expect(await revokeRefreshTokenFamilyIfCurrent(old, input)).toBe('revoked_by_user_fallback');
    expect(revokeFamilyRpc).toHaveBeenCalledWith(USER, 'grant_revoked');

    const failing = {
      REFRESH_TOKEN_ROTATOR: fakeNamespace(() => ({
        revokeFamilyIfCurrentRpc: async () => {
          throw new Error('Network connection lost.');
        },
        revokeFamilyRpc,
      })),
    } as unknown as Env;
    await expect(revokeRefreshTokenFamilyIfCurrent(failing, input)).rejects.toThrow(
      'Network connection lost.'
    );
    expect(revokeFamilyRpc).toHaveBeenCalledTimes(1);

    await create('v1_0_rt_a');
    expect(await revokeRefreshTokenFamilyIfCurrent(env(), input)).toBe('revoked');
  });
});

describe('clampLegacyFamilyBoundRpc (§3.7)', () => {
  const clamp = (boundMs: number, extra: Record<string, unknown> = {}) =>
    rotator.clampLegacyFamilyBoundRpc({
      userId: USER,
      lastJti: 'legacy-jti',
      version: 1,
      boundMs,
      ...extra,
    });

  it('a pre-A0 family with created_at takes min(created_at, E_admit + 1), lowering only', async () => {
    await putLegacyFamily(USER, { created_at: NOW - 10_000 });
    // E_admit + 1 above created_at: the bound is created_at (never raised).
    expect(await clamp(NOW + 5_000)).toEqual({
      v: 1,
      outcome: 'clamped',
      bound: { kind: 'bound', ms: NOW - 10_000, source: 'legacy_clamped' },
    });
    expect(stored()).toMatchObject({
      revocation_bound_at_ms: NOW - 10_000,
      bound_source: 'legacy_clamped',
    });
    // Already clamped: the stored bound is answered and nothing changes.
    expect(await clamp(3)).toEqual({
      v: 1,
      outcome: 'already',
      bound: { kind: 'bound', ms: NOW - 10_000, source: 'legacy_clamped' },
    });
    expect(stored().revocation_bound_at_ms).toBe(NOW - 10_000);
  });

  it('E_admit + 1 below created_at lowers the bound to it', async () => {
    await putLegacyFamily(USER, { created_at: NOW });
    expect((await clamp(42)).bound).toEqual({ kind: 'bound', ms: 42, source: 'legacy_clamped' });
  });

  it('not the current token, or an expired family → not_current, nothing written', async () => {
    await putLegacyFamily(USER, { created_at: NOW });
    expect((await clamp(5, { version: 2 })).outcome).toBe('not_current');
    expect((await clamp(5, { lastJti: 'other' })).outcome).toBe('not_current');
    expect((await clamp(5, { userId: 'nobody' })).outcome).toBe('not_current');
    clock.set(NOW + 31 * DAY_S * 1000);
    expect((await clamp(5)).outcome).toBe('not_current');
    expect('bound_source' in stored()).toBe(false);
  });

  it.each([
    ['D13 (no created_at)', {}],
    ['a supplied bound', { revocation_bound_at_ms: 9, bound_source: 'supplied' }],
    ['store_unbounded', { bound_source: 'store_unbounded' }],
    ['a malformed bound', { revocation_bound_at_ms: 9 }],
  ])('%s → not_clampable', async (_label, fields) => {
    await putLegacyFamily(USER, fields as Partial<TokenFamilyV2>);
    const before = structuredClone(stored());
    expect((await clamp(5)).outcome).toBe('not_clampable');
    expect(stored()).toEqual(before);
  });

  it('refuses a malformed request', async () => {
    await expect(clamp(0)).rejects.toThrow('Invalid legacy family bound clamp');
    await expect(clamp(1.5)).rejects.toThrow('Invalid legacy family bound clamp');
  });
});

describe('refresh-store forwarding', () => {
  it('createRefreshTokenFamily forwards the bound and returns the echo', async () => {
    const result = await createRefreshTokenFamily(env(), {
      userId: USER,
      clientId: CLIENT,
      scope: 'openid',
      ttl: DAY_S,
      tenantId: T,
      bound: { kind: 'bound', ms: 31 },
    });
    expect(result.family.bound).toEqual({ kind: 'bound', ms: 31, source: 'supplied' });
    expect(stored()).toMatchObject({ revocation_bound_at_ms: 31, bound_source: 'supplied' });
  });

  it('storeRefreshToken forwards the bound; without it the rotator assigns one', async () => {
    await storeRefreshToken(
      env(),
      'v1_0_rt_s',
      { jti: 'v1_0_rt_s', client_id: CLIENT, sub: USER, scope: 'openid', iat: 0, exp: 0 },
      T,
      { bound: { kind: 'bound', ms: 8 } }
    );
    expect(stored()).toMatchObject({ revocation_bound_at_ms: 8, bound_source: 'supplied' });
    await storeRefreshToken(
      env(),
      'v1_0_rt_t',
      { jti: 'v1_0_rt_t', client_id: CLIENT, sub: 'user-2', scope: 'openid', iat: 0, exp: 0 },
      T
    );
    expect(stored('user-2')).toMatchObject({
      revocation_bound_at_ms: 1,
      bound_source: 'store_assigned',
    });
  });
});
