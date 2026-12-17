/**
 * A0 (§4.3): the customer-profile verifier admits a marked account token with the header and
 * payload verifyToken parsed, also for masked and summary grants that may be verified offline.
 * An unmarked token takes no admission step.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const VERIFIED_HEADER = Symbol.for('authrim.verifiedProtectedHeader');

const mocks = vi.hoisted(() => ({
  getClientCached: vi.fn(),
  getPublicKeyByKid: vi.fn(),
  verifyToken: vi.fn(),
  findById: vi.fn(),
  admitPresentedAccessToken: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async () => {
  const actual =
    await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
  return {
    ...actual,
    getClientCached: mocks.getClientCached,
    getPublicKeyByKid: mocks.getPublicKeyByKid,
    verifyToken: mocks.verifyToken,
    admitPresentedAccessToken: mocks.admitPresentedAccessToken,
    resolveAccountDataContextFromHono: async () => ({ tenantId: 'tenant-a' }),
    createAccountAuthContextFromHono: () => ({ coreAdapter: {} }),
    createPIIContextFromHono: () => ({ defaultPiiAdapter: {} }),
    CanonicalRuntimeUserStore: class {
      findById = mocks.findById;
    },
  };
});

import {
  grantPayload,
  grantToken,
  profilesApp,
  profilesEnv,
  projection,
} from './helpers/customer-profile-grants';

/** A payload as verifyToken returns it, with the protected header it parsed. */
function verified(payload: Record<string, unknown>, header: Record<string, unknown>) {
  Object.defineProperty(payload, VERIFIED_HEADER, { value: Object.freeze({ ...header }) });
  return payload;
}

const MARKED = { alg: 'RS256', kid: 'key-1', authrim_gb: 1, authrim_own: 'f' };

async function read(redaction: 'masked' | 'summary_only' = 'masked'): Promise<Response> {
  return profilesApp().request(
    'http://localhost/profiles/user-1',
    { headers: { Authorization: `Bearer ${grantToken(grantPayload({ redaction }))}` } },
    profilesEnv(false)
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getClientCached.mockResolvedValue({ client_id: 'service-client', enabled: true });
  mocks.getPublicKeyByKid.mockResolvedValue({ type: 'public' });
  mocks.findById.mockResolvedValue(projection());
});

describe('customer profile verifier grant admission (A0)', () => {
  it.each(['masked', 'summary_only'] as const)(
    'refuses a marked %s grant revoked after its bound, although it may be verified offline',
    async (redaction) => {
      const payload = verified(
        { ...grantPayload({ redaction }), authrim_grant_bound_ms: 5_000 },
        MARKED
      );
      mocks.verifyToken.mockResolvedValue(payload);
      mocks.admitPresentedAccessToken.mockResolvedValue({
        outcome: 'deny',
        reason: 'grant_revoked',
      });

      const response = await read(redaction);

      expect(response.status).toBe(403);
      expect(mocks.findById).not.toHaveBeenCalled();
      const [, input] = mocks.admitPresentedAccessToken.mock.calls[0] as [
        unknown,
        { header: unknown; payload: unknown; account: unknown; tenantId: unknown },
      ];
      // The same parse: the header verifyToken attached and its payload.
      expect(input.header).toBe((payload as Record<symbol, unknown>)[VERIFIED_HEADER]);
      expect(input.payload).toBe(payload);
      expect(input.account).toEqual({ kind: 'user', userId: 'user-1' });
      expect(input.tenantId).toBe('tenant-a');
    }
  );

  it('fails closed when the account state cannot be read', async () => {
    mocks.verifyToken.mockResolvedValue(
      verified({ ...grantPayload(), authrim_grant_bound_ms: 5_000 }, MARKED)
    );
    mocks.admitPresentedAccessToken.mockResolvedValue({
      outcome: 'unavailable',
      cause: 'read_failed',
    });
    expect((await read()).status).toBe(403);
    expect(mocks.findById).not.toHaveBeenCalled();
  });

  it('serves a marked grant that is admitted', async () => {
    mocks.verifyToken.mockResolvedValue(
      verified({ ...grantPayload(), authrim_grant_bound_ms: 5_000 }, MARKED)
    );
    mocks.admitPresentedAccessToken.mockResolvedValue({ outcome: 'allow', admitted: true });
    expect((await read()).status).toBe(200);
  });

  it('takes no admission step for an unmarked token, whatever its claims', async () => {
    mocks.verifyToken.mockResolvedValue(
      verified({ ...grantPayload(), authrim_grant_bound_ms: 5_000 }, { alg: 'RS256', kid: 'k' })
    );
    expect((await read()).status).toBe(200);
    expect(mocks.admitPresentedAccessToken).not.toHaveBeenCalled();
  });
});
