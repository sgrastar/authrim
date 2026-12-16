/**
 * Abandonment of an issuance the redeeming caller will not return (PR A0): `abandonTransition`
 * and `abandonIssuedTokensRpc`. The presented access JTI and refresh family become pending
 * obligations in the same transaction that arms the alarm; the code keeps its state; another
 * redemption id changes nothing; a repeat writes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuthorizationCodeStore,
  type AuthorizationCode,
  type StoreCodeRequest,
} from '../AuthorizationCodeStore';
import {
  abandonTransition,
  codeAuthorityState,
  type AuthorityRecord,
  type RegistrationMode,
} from '../authorization-code-authority';
import { RefreshTokenRotator } from '../RefreshTokenRotator';
import type { Env } from '../../types/env';
import {
  AccountEpochWorld,
  DoHarness,
  RevocationWorld,
  SimClock,
  fakeNamespace,
} from './do-harness';

vi.mock('../../utils/audit-log', () => ({ createAuditLog: vi.fn(async () => undefined) }));

const NOW = 1_800_000_000_000;
const T = 'tenant-a';
const CLIENT = 'client-1';
const USER = 'user-1';
const FAMILY_JTI = 'v1_0_rt_abandoned';

describe('abandonTransition', () => {
  const mode: Extract<RegistrationMode, { kind: 'v2' }> = {
    kind: 'v2',
    redemptionId: 'r-1',
    accessTokenExpiresAtMs: NOW + 3_600_000,
    refresh: { jti: FAMILY_JTI, owner: USER, clientId: CLIENT },
  };
  const presented = { accessTokenJti: 'at-1', refreshTokenJti: FAMILY_JTI };
  const consumed: AuthorityRecord = { clientId: CLIENT, used: true, redemptionId: 'r-1' };

  it('refuses a missing, unconsumed, pre-A0 or differently redeemed code, changing nothing', () => {
    const invalid = { result: 'invalid', next: null, pending: 0, settled: 0 };
    expect(abandonTransition(undefined, presented, mode, NOW)).toEqual(invalid);
    expect(abandonTransition({ ...consumed, used: false }, presented, mode, NOW)).toEqual(invalid);
    expect(abandonTransition({ clientId: CLIENT, used: true }, presented, mode, NOW)).toEqual(
      invalid
    );
    expect(
      abandonTransition({ ...consumed, redemptionId: 'r-other' }, presented, mode, NOW)
    ).toEqual(invalid);
  });

  it('makes both tokens pending obligations with the real owner; the state is kept', () => {
    const outcome = abandonTransition(consumed, presented, mode, NOW);
    expect(outcome).toMatchObject({ result: 'held', pending: 2, settled: 0 });
    expect(outcome.next!.obligations).toEqual([
      expect.objectContaining({
        kind: 'access',
        jti: 'at-1',
        expiresAtMs: NOW + 3_600_000,
        state: 'pending',
        nextAttemptAtMs: NOW,
      }),
      expect.objectContaining({
        kind: 'family',
        firstJti: FAMILY_JTI,
        owner: USER,
        ownerSource: 'registered',
        state: 'pending',
      }),
    ]);
    expect(codeAuthorityState(outcome.next!)).toBe('consumed');
    expect(outcome.next!.replayDetectedBeforeTokenRegistration).toBeUndefined();
  });

  it('is idempotent: a repeat writes nothing and reports the same obligations', () => {
    const first = abandonTransition(consumed, presented, mode, NOW).next!;
    expect(abandonTransition(first, presented, mode, NOW + 1_000)).toEqual({
      result: 'held',
      next: null,
      pending: 2,
      settled: 0,
    });
  });

  it('reopens a family obligation settled `absent` (the caller confirms the family exists)', () => {
    const record: AuthorityRecord = {
      ...consumed,
      obligations: [
        {
          kind: 'family',
          firstJti: FAMILY_JTI,
          clientId: CLIENT,
          owner: USER,
          ownerSource: 'registered',
          state: 'settled',
          outcome: 'absent',
          settledAtMs: NOW - 1,
          attempts: 1,
          nextAttemptAtMs: NOW - 1,
        },
      ],
    };
    const outcome = abandonTransition(record, presented, mode, NOW);
    expect(outcome).toMatchObject({ result: 'held', pending: 2, settled: 0 });
    expect(outcome.next!.obligations![0]).toMatchObject({ state: 'pending', revision: 1 });
  });

  it('counts an obligation already settled `revoked` as settled, without reopening it', () => {
    const first = abandonTransition(consumed, presented, mode, NOW).next!;
    const settled: AuthorityRecord = {
      ...first,
      obligations: first.obligations!.map((obligation) =>
        obligation.kind === 'family'
          ? { ...obligation, state: 'settled' as const, outcome: 'revoked' as const }
          : obligation
      ),
    };
    expect(abandonTransition(settled, presented, mode, NOW)).toEqual({
      result: 'held',
      next: null,
      pending: 1,
      settled: 1,
    });
  });
});

describe('abandonIssuedTokensRpc', () => {
  let clock: SimClock;
  let revocation: RevocationWorld;
  let epochs: AccountEpochWorld;
  let harness: DoHarness<AuthorizationCodeStore>;
  let store: AuthorizationCodeStore;
  let rotator: RefreshTokenRotator;

  beforeEach(async () => {
    clock = new SimClock(NOW);
    revocation = new RevocationWorld('monotonic');
    epochs = new AccountEpochWorld();
    const rotatorHarness = new DoHarness(
      (state, environment) => new RefreshTokenRotator(state, environment as Env),
      { SESSION_REVOCATION_STORE: epochs.namespace() }
    );
    rotator = await rotatorHarness.ready();
    harness = new DoHarness(
      (state, environment) => new AuthorizationCodeStore(state, environment as Env),
      {
        TOKEN_REVOCATION_STORE: revocation.namespace(),
        SESSION_REVOCATION_STORE: epochs.namespace(),
        REFRESH_TOKEN_ROTATOR: fakeNamespace(() => rotator),
      }
    );
    store = await harness.ready();
  });

  afterEach(() => {
    clock.restore();
  });

  const codeRequest = (code: string): StoreCodeRequest => ({
    code,
    tenantId: T,
    clientId: CLIENT,
    redirectUri: 'https://app.example.com/cb',
    userId: USER,
    scope: 'openid',
    ttlSeconds: 600,
  });
  const record = (code: string) => harness.storage.values.get(`code:${code}`) as AuthorizationCode;
  const abandon = (code: string, extra: Record<string, unknown> = {}) =>
    store.abandonIssuedTokensRpc({
      tenantId: T,
      code,
      redemptionId: 'r-1',
      accessTokenJti: 'at-1',
      accessTokenExpiresAtMs: NOW + 3_600_000,
      refresh: { jti: FAMILY_JTI, owner: USER, clientId: CLIENT },
      ...extra,
    });

  async function consumedWithFamily(code: string): Promise<void> {
    await store.storeCodeRpc(codeRequest(code));
    await store.consumeCodeRpc({ code, tenantId: T, clientId: CLIENT, redemptionId: 'r-1' });
    await rotator.createFamilyRpc({
      jti: FAMILY_JTI,
      userId: USER,
      clientId: CLIENT,
      scope: 'openid',
      ttl: 30 * 86_400,
      tenantId: T,
      generation: 1,
      shardIndex: 0,
    });
  }

  it('pending obligations and an armed alarm in one commit; the alarm revokes the family', async () => {
    await consumedWithFamily('c');
    expect(await abandon('c')).toEqual({ v: 1, result: 'held', pending: 2, settled: 0 });
    expect(record('c').obligations).toEqual([
      expect.objectContaining({ kind: 'access', jti: 'at-1', state: 'pending' }),
      expect.objectContaining({ kind: 'family', firstJti: FAMILY_JTI, owner: USER }),
    ]);
    expect(harness.storage.alarmAt).toBe(NOW);
    expect(record('c').finalizedAtMs).toBeUndefined();

    expect(await harness.deliverDueAlarms()).toBe(1);
    expect(record('c').obligations).toEqual([
      expect.objectContaining({ kind: 'access', state: 'settled' }),
      expect.objectContaining({ kind: 'family', state: 'settled', outcome: 'revoked' }),
    ]);
    expect(revocation.isRevoked('at-1', NOW + 3_599_000)).toBe(true);
    expect(await rotator.getFamilyRpc(USER)).toBeNull();
    expect(harness.storage.alarmAt).toBeNull();
    // After settlement a repeat reports the settled obligations and writes nothing.
    expect(await abandon('c')).toEqual({ v: 1, result: 'held', pending: 0, settled: 2 });
  });

  it('is idempotent before settlement', async () => {
    await consumedWithFamily('c');
    await abandon('c');
    const before = structuredClone(record('c'));
    expect(await abandon('c')).toEqual({ v: 1, result: 'held', pending: 2, settled: 0 });
    expect(record('c')).toEqual(before);
  });

  it('refuses another redemption id, another tenant or an unknown code without a change', async () => {
    await consumedWithFamily('c');
    const invalid = { v: 1, result: 'invalid', pending: 0, settled: 0 };
    expect(await abandon('c', { redemptionId: 'r-other' })).toEqual(invalid);
    expect(await abandon('missing')).toEqual(invalid);
    await expect(abandon('c', { tenantId: '../x' })).rejects.toThrow('Invalid tenant ID');
    expect(record('c').obligations).toBeUndefined();
    expect(harness.storage.alarmAt).toBeNull();
  });

  it('keeps the code consumed: a later presentation is still a replay', async () => {
    await consumedWithFamily('c');
    await abandon('c');
    const replay = await store.consumeCodeRpc({
      code: 'c',
      tenantId: T,
      clientId: CLIENT,
      redemptionId: 'r-2',
    });
    expect(replay.outcome).toBe('replay');
    expect(record('c').replayDetectedBeforeTokenRegistration).toBe(true);
  });
});
