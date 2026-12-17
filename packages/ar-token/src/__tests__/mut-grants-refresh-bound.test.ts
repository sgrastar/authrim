/**
 * PR A0 (step 12): the refresh_token grant and its family's grant bound (§3.7): D13 families with
 * floor-marked access tokens, malformed bounds, `store_assigned` / `store_unbounded` families,
 * pre-A0 families clamped at their first admission, the recheck before the response, and
 * non-account (admin agent) families (src/token.ts handleRefreshTokenGrant).
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { mocks, resetHarness } from './helpers/mut-grants-harness';
import {
  presentRefreshToken,
  refresh,
  RT_JTI,
  type PresentedRefreshToken,
} from './helpers/mut-grants-refresh-fixture';
import type { MockEnv } from './helpers/mocks';

const NOT_IMPLEMENTED = (name: string) =>
  new Error(`The RPC receiver does not implement the method "${name}".`);

interface Rotator {
  rotateRpc: Mock;
  revokeFamilyIfCurrentRpc: Mock;
  revokeFamilyIfFirstJtiRpc: Mock;
  revokeFamilyRpc: Mock;
  clampLegacyFamilyBoundRpc: Mock;
}

let env: MockEnv;
let rotator: Rotator;

/** The presented token's family (fields as `getRefreshToken` exposes them) on an A0 rotator. */
function present(
  family: Record<string, unknown>,
  overrides: Partial<Omit<Rotator, 'rotateRpc'>> = {}
): PresentedRefreshToken {
  const presented = presentRefreshToken(env, { family });
  rotator = {
    rotateRpc: presented.rotateRpc,
    revokeFamilyIfCurrentRpc: vi.fn().mockResolvedValue({ v: 1, outcome: 'revoked' }),
    revokeFamilyIfFirstJtiRpc: vi.fn().mockResolvedValue(true),
    revokeFamilyRpc: vi.fn().mockResolvedValue(undefined),
    clampLegacyFamilyBoundRpc: vi.fn(),
    ...overrides,
  };
  env.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue(rotator);
  return presented;
}

function accessOptions(): Record<string, unknown> {
  const call = (mocks.createAccessToken.mock.calls.at(-1) ?? []) as unknown[];
  return call[5] as Record<string, unknown>;
}

const admitted = (epoch: number | null = null) => ({ outcome: 'allow', revokedAfterMs: epoch });

beforeEach(() => {
  env = resetHarness();
  mocks.revokeToken.mockResolvedValue(undefined);
});

describe('D13 (pre-A0 family without created_at)', () => {
  it('is admitted with no epoch; its access token carries the floor bound, never "none"', async () => {
    const presented = present({ family_revocation_bound_at_ms: 'none' });
    const result = await refresh(env, presented);
    expect(result.status).toBe(200);
    expect(mocks.admitGrant.mock.calls[0][1]).toEqual({
      tenantId: 'default',
      userId: 'user-001',
      boundAtMs: 'none',
    });
    expect(accessOptions()).toMatchObject({ grantBoundMs: 1 });
    // The recheck admits 'none' again; rotation stamps nothing.
    expect(mocks.admitGrant.mock.calls[1][1]).toMatchObject({ boundAtMs: 'none' });
    expect(rotator.rotateRpc.mock.calls[0][0]).not.toHaveProperty('bound');
  });

  it('is refused once an epoch exists, and the exact current family is revoked', async () => {
    const presented = present({ family_revocation_bound_at_ms: 'none' });
    mocks.admitGrant.mockResolvedValue({ outcome: 'deny', reason: 'grant_revoked' });
    const result = await refresh(env, presented);
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_grant');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
    expect(rotator.revokeFamilyIfCurrentRpc).toHaveBeenCalledWith(
      'user-001',
      RT_JTI,
      1,
      'grant_revoked'
    );
  });
});

describe('malformed bounds', () => {
  it('refuses with invalid_grant (never 503), revokes the family, admits nothing', async () => {
    const presented = present({ family_revocation_bound_at_ms: 'malformed' });
    const result = await refresh(env, presented);
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_grant');
    expect(mocks.admitGrant).not.toHaveBeenCalled();
    expect(rotator.revokeFamilyIfCurrentRpc).toHaveBeenCalledWith(
      'user-001',
      RT_JTI,
      1,
      'grant_bound_malformed'
    );
  });

  it('stays invalid_grant when the family cannot be revoked', async () => {
    const presented = present(
      { family_revocation_bound_at_ms: 'malformed' },
      { revokeFamilyIfCurrentRpc: vi.fn().mockRejectedValue(new Error('storage down')) }
    );
    expect((await refresh(env, presented)).status).toBe(400);
  });

  it('old rotator: revokes by the family first JTI, never by user', async () => {
    const presented = present(
      { family_revocation_bound_at_ms: 'malformed', family_first_jti: 'rt-first-a' },
      {
        revokeFamilyIfCurrentRpc: vi
          .fn()
          .mockRejectedValue(NOT_IMPLEMENTED('revokeFamilyIfCurrentRpc')),
      }
    );
    expect((await refresh(env, presented)).status).toBe(400);
    expect(rotator.revokeFamilyIfFirstJtiRpc).toHaveBeenCalledWith(
      'user-001',
      'rt-first-a',
      'grant_bound_malformed'
    );
    expect(rotator.revokeFamilyRpc).not.toHaveBeenCalled();
  });

  it('old rotator: a family issued since (B) survives the cleanup of the presented one (A)', async () => {
    // The rotator holds one family per user: B replaced A.
    const families = new Map([['user-001', { firstJti: 'rt-first-b', revoked: false }]]);
    const presented = present(
      { family_revocation_bound_at_ms: 'malformed', family_first_jti: 'rt-first-a' },
      {
        revokeFamilyIfCurrentRpc: vi
          .fn()
          .mockRejectedValue(NOT_IMPLEMENTED('revokeFamilyIfCurrentRpc')),
        revokeFamilyIfFirstJtiRpc: vi.fn((userId: string, firstJti: string) => {
          const family = families.get(userId);
          if (!family || family.firstJti !== firstJti) return Promise.resolve(false);
          family.revoked = true;
          return Promise.resolve(true);
        }),
        revokeFamilyRpc: vi.fn((userId: string) => {
          families.get(userId)!.revoked = true;
          return Promise.resolve();
        }),
      }
    );
    expect((await refresh(env, presented)).status).toBe(400);
    expect(families.get('user-001')).toEqual({ firstJti: 'rt-first-b', revoked: false });
  });

  it('old rotator and no first JTI: nothing is revoked (the admission keeps refusing)', async () => {
    const presented = present(
      { family_revocation_bound_at_ms: 'malformed' },
      {
        revokeFamilyIfCurrentRpc: vi
          .fn()
          .mockRejectedValue(NOT_IMPLEMENTED('revokeFamilyIfCurrentRpc')),
      }
    );
    expect((await refresh(env, presented)).status).toBe(400);
    expect(rotator.revokeFamilyIfFirstJtiRpc).not.toHaveBeenCalled();
    expect(rotator.revokeFamilyRpc).not.toHaveBeenCalled();
  });
});

describe('bounded families', () => {
  it.each([['supplied'], ['store_assigned'], ['legacy_clamped']])(
    '%s: the bound is admitted, minted and rechecked',
    async (source) => {
      const presented = present({
        family_bound_source: source,
        family_revocation_bound_at_ms: 9_001,
      });
      expect((await refresh(env, presented)).status).toBe(200);
      expect(mocks.admitGrant).toHaveBeenCalledTimes(2);
      expect(mocks.admitGrant.mock.calls[0][1]).toMatchObject({ boundAtMs: 9_001 });
      expect(mocks.admitGrant.mock.calls[1][1]).toMatchObject({ boundAtMs: 9_001 });
      expect(accessOptions()).toMatchObject({ grantBoundMs: 9_001 });
      expect(accessOptions().tokenFamily).toBeDefined();
      expect((mocks.createRefreshToken.mock.calls[0] as unknown[])[6]).toEqual({
        tokenFamily: expect.anything() as unknown,
      });
    }
  );

  it('an account id that begins with agf_ is admitted against its epoch, like any account', async () => {
    const ACCOUNT = 'agf_Zx9-QwErTy_12345a';
    const presented = present({
      sub: ACCOUNT,
      family_bound_source: 'supplied',
      family_revocation_bound_at_ms: 9_001,
    });
    mocks.parseToken.mockReturnValue({ ...presented.payload, sub: ACCOUNT });
    mocks.admitGrant.mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    expect((await refresh(env, presented)).status).toBe(400);
    expect(mocks.admitGrant.mock.calls[0][1]).toEqual({
      tenantId: 'default',
      userId: ACCOUNT,
      boundAtMs: 9_001,
    });
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('admission refused: invalid_grant before the mint; undecided: 503, nothing revoked', async () => {
    const family = { family_bound_source: 'supplied', family_revocation_bound_at_ms: 9_001 };
    mocks.admitGrant.mockResolvedValue({ outcome: 'deny', reason: 'account_not_active' });
    expect((await refresh(env, present(family))).status).toBe(400);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();

    mocks.admitGrant.mockResolvedValue({ outcome: 'unavailable', source: 'core' });
    const unavailable = await refresh(env, present(family));
    expect(unavailable.status).toBe(503);
    expect(rotator.revokeFamilyIfCurrentRpc).not.toHaveBeenCalled();
  });

  it('recheck refused with rotation on: nothing rotated, the presented family and the access token revoked', async () => {
    const presented = present({
      family_bound_source: 'store_assigned',
      family_revocation_bound_at_ms: 9_001,
    });
    mocks.admitGrant
      .mockResolvedValueOnce(admitted())
      .mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    const result = await refresh(env, presented);
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_grant');
    expect(rotator.rotateRpc).not.toHaveBeenCalled();
    expect(rotator.revokeFamilyIfCurrentRpc).toHaveBeenCalledWith(
      'user-001',
      RT_JTI,
      1,
      'grant_revoked'
    );
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      expect.anything(),
      'at-jti-001',
      3600,
      'Refresh token grant revoked during token issuance',
      'default'
    );
  });

  it('rotation failure after the recheck: the minted access token is revoked, never returned', async () => {
    const presented = present({
      family_bound_source: 'supplied',
      family_revocation_bound_at_ms: 9_001,
    });
    rotator.rotateRpc.mockRejectedValueOnce(new Error('Token theft detected: version mismatch'));
    const result = await refresh(env, presented);
    expect(result.status).toBe(400);
    expect(result.body).not.toHaveProperty('access_token');
    expect(result.body.error_description).toBe('Refresh token has been revoked');
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      expect.anything(),
      'at-jti-001',
      3600,
      'Refresh token rotation failed',
      'default'
    );
  });

  it('recheck refused with rotation off: revokes the presented (current) family', async () => {
    mocks.settings.oauth['oauth.refresh_token_rotation'] = false;
    const presented = present({
      family_bound_source: 'supplied',
      family_revocation_bound_at_ms: 9_001,
    });
    mocks.admitGrant
      .mockResolvedValueOnce(admitted())
      .mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    expect((await refresh(env, presented)).status).toBe(400);
    expect(rotator.revokeFamilyIfCurrentRpc).toHaveBeenCalledWith(
      'user-001',
      RT_JTI,
      1,
      'grant_revoked'
    );
  });

  it('recheck undecided with rotation on: 503, nothing rotated; the same token works on retry', async () => {
    const presented = present({
      family_bound_source: 'supplied',
      family_revocation_bound_at_ms: 9_001,
    });
    mocks.admitGrant
      .mockResolvedValueOnce(admitted())
      .mockResolvedValueOnce({ outcome: 'unavailable', source: 'authentication_state' });
    const first = await refresh(env, presented);
    expect(first.status).toBe(503);
    expect(first.body).not.toHaveProperty('refresh_token');
    expect(rotator.rotateRpc).not.toHaveBeenCalled();
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      expect.anything(),
      'at-jti-001',
      3600,
      expect.any(String),
      'default'
    );
    expect(rotator.revokeFamilyIfCurrentRpc).not.toHaveBeenCalled();

    const retry = await refresh(env, presented);
    expect(retry.status).toBe(200);
    expect(rotator.rotateRpc).toHaveBeenCalledTimes(1);
    expect(rotator.rotateRpc.mock.calls[0][0]).toMatchObject({ incomingJti: RT_JTI });
    expect(retry.body.refresh_token).toBeDefined();
  });
});

describe('store_unbounded families', () => {
  it('are not admitted: each refresh is a Tier-2 mint (marked, or unmarked on a read failure)', async () => {
    const family = {
      family_bound_source: 'store_unbounded',
      family_revocation_bound_at_ms: 'none',
    };
    mocks.tier2BoundMs.mockResolvedValue({ kind: 'bound', ms: 77 });
    expect((await refresh(env, present(family))).status).toBe(200);
    expect(mocks.admitGrant).not.toHaveBeenCalled();
    expect(accessOptions()).toMatchObject({ grantBoundMs: 77 });

    mocks.tier2BoundMs.mockResolvedValue({ kind: 'unmarked' });
    expect((await refresh(env, present(family))).status).toBe(200);
    expect(accessOptions()).not.toHaveProperty('grantBoundMs');
  });
});

describe('pre-A0 family with created_at', () => {
  const legacy = { family_revocation_bound_at_ms: 'none', family_created_at: 5_000 };

  it('admits created_at, persists the clamp min(created_at, E+1) and mints the clamped bound', async () => {
    const presented = present(legacy, {
      clampLegacyFamilyBoundRpc: vi.fn().mockResolvedValue({
        v: 1,
        outcome: 'clamped',
        bound: { kind: 'bound', ms: 4_001, source: 'legacy_clamped' },
      }),
    });
    mocks.admitGrant.mockResolvedValue(admitted(4_000));
    expect((await refresh(env, presented)).status).toBe(200);
    expect(mocks.admitGrant.mock.calls[0][1]).toMatchObject({ boundAtMs: 5_000 });
    expect(rotator.clampLegacyFamilyBoundRpc).toHaveBeenCalledWith({
      userId: 'user-001',
      lastJti: RT_JTI,
      version: 1,
      boundMs: 4_001,
    });
    expect(accessOptions()).toMatchObject({ grantBoundMs: 4_001 });
    expect(mocks.admitGrant.mock.calls[1][1]).toMatchObject({ boundAtMs: 4_001 });
  });

  it('takes the bound a concurrent first admission already persisted', async () => {
    const presented = present(legacy, {
      clampLegacyFamilyBoundRpc: vi.fn().mockResolvedValue({
        v: 1,
        outcome: 'already',
        bound: { kind: 'bound', ms: 3_500, source: 'legacy_clamped' },
      }),
    });
    expect((await refresh(env, presented)).status).toBe(200);
    expect(accessOptions()).toMatchObject({ grantBoundMs: 3_500 });
  });

  it('answers 503 when the clamp cannot be written', async () => {
    for (const clamp of [
      vi.fn().mockRejectedValue(new Error('storage down')),
      vi.fn().mockResolvedValue({ v: 1, outcome: 'not_clampable' }),
    ]) {
      const presented = present(legacy, { clampLegacyFamilyBoundRpc: clamp });
      expect((await refresh(env, presented)).status).toBe(503);
    }
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('old rotator (no clamp method): mints the locally clamped bound without persisting', async () => {
    const presented = present(legacy, {
      clampLegacyFamilyBoundRpc: vi
        .fn()
        .mockRejectedValue(NOT_IMPLEMENTED('clampLegacyFamilyBoundRpc')),
    });
    mocks.admitGrant.mockResolvedValue(admitted(null));
    expect((await refresh(env, presented)).status).toBe(200);
    // min(5000, 0 + 1)
    expect(accessOptions()).toMatchObject({ grantBoundMs: 1 });
  });

  it('a stale presented token: rotation decides when on; refused when rotation is off', async () => {
    const stale = {
      clampLegacyFamilyBoundRpc: vi.fn().mockResolvedValue({ v: 1, outcome: 'not_current' }),
    };
    expect((await refresh(env, present(legacy, stale))).status).toBe(200);
    expect(rotator.rotateRpc).toHaveBeenCalled();

    mocks.settings.oauth['oauth.refresh_token_rotation'] = false;
    const refused = await refresh(env, present(legacy, stale));
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_grant');
  });
});

describe('non-account (admin agent) families', () => {
  it('mint unmarked with no admission', async () => {
    const presented = present({
      family_bound_source: 'non_account',
      family_revocation_bound_at_ms: 'none',
    });
    expect((await refresh(env, presented)).status).toBe(200);
    expect(mocks.admitGrant).not.toHaveBeenCalled();
    expect(mocks.tier2BoundMs).not.toHaveBeenCalled();
    expect(accessOptions()).not.toHaveProperty('grantBoundMs');
  });
});
