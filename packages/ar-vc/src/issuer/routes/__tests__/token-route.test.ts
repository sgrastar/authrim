import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import type { Env } from '../../../types';
import { resolveAccessTokenTtlSeconds, vciTokenRoute } from '../token';
import { isConfiguredShard, ShardConfigUnavailableError } from '../../../utils/configured-shard';

vi.mock('../../pre-authorized-gate', async () =>
  (await import('../../__tests__/pre-authorized-gate-mock')).preAuthorizedGateModule()
);

// Shard configuration lives in KV; these tests use IDs of configured shards.
vi.mock('../../../utils/configured-shard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/configured-shard')>()),
  isConfiguredShard: vi.fn(async () => true),
}));

const mocks = vi.hoisted(() => ({
  parsePreAuthorizedCode: vi.fn(),
  getCredentialOfferStoreById: vi.fn(),
  hashTransactionCode: vi.fn(),
  sha256Base64url: vi.fn(),
}));

vi.mock('../../../utils/credential-offer-sharding', () => ({
  parsePreAuthorizedCode: mocks.parsePreAuthorizedCode,
  getCredentialOfferStoreById: mocks.getCredentialOfferStoreById,
}));

vi.mock('../../../utils/crypto', () => ({
  hashTransactionCode: mocks.hashTransactionCode,
  sha256Base64url: mocks.sha256Base64url,
}));

vi.mock('../../../request-identifiers', () => ({
  getRequestIssuerUrl: vi.fn().mockReturnValue('https://issuer.example.com'),
}));

const PRE_AUTHORIZED_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:pre-authorized_code';
const OFFER_ID = 'g1:apac:3:co_550e8400-e29b-41d4-a716-446655440000';

type OfferStub = { fetch: ReturnType<typeof vi.fn<(request: Request) => Promise<Response>>> };

function createOfferStub(handler?: (request: Request) => Promise<Response> | Response): OfferStub {
  return {
    fetch: vi.fn(async (request: Request) => {
      if (handler) return await handler(request);
      const path = new URL(request.url).pathname;
      if (path === '/reserve') {
        return Response.json({
          reserved: true,
          reservationId: 'reservation-1',
          offer: {
            userId: 'user-1',
            tenantId: 'tenant-1',
            credentialConfigurationId: 'IdentityCredential',
            claims: { given_name: 'Alice' },
            expiresAt: Date.now() + 10 * 60 * 1000,
          },
        });
      }
      if (path === '/complete') return Response.json({ completed: true });
      if (path === '/release') return Response.json({ released: true });
      return new Response(null, { status: 404 });
    }),
  };
}

function createContext(
  options: {
    contentType?: string;
    form?: Record<string, string>;
    offerStub?: OfferStub;
    sign?: ReturnType<typeof vi.fn>;
    /** The tenant's assurance settings document, or a failure to read it. */
    assurance?: Record<string, unknown> | Error;
  } = {}
): Context<{ Bindings: Env }> {
  const offerStub = options.offerStub ?? createOfferStub();
  const sign = options.sign ?? vi.fn().mockResolvedValue({ token: 'signed-access-token' });
  mocks.getCredentialOfferStoreById.mockReturnValue({ stub: offerStub });

  const assurance = options.assurance;
  const env = {
    ...(assurance
      ? {
          SETTINGS: {
            get: vi.fn(async (key: string) => {
              if (key !== 'settings:tenant:tenant-1:assurance') return null;
              if (assurance instanceof Error) throw assurance;
              return JSON.stringify(assurance);
            }),
          },
        }
      : {}),
    VC_TRANSACTION_CODE_HMAC_SECRET: '0123456789abcdef0123456789abcdef',
    KEY_MANAGER: {
      idFromName: vi.fn().mockReturnValue({ toString: () => 'key-manager-id' }),
      get: vi.fn().mockReturnValue({ signVCIAccessTokenRpc: sign }),
    },
  } as unknown as Env;
  const contentType = options.contentType ?? 'application/x-www-form-urlencoded';
  const form = options.form ?? {
    grant_type: PRE_AUTHORIZED_CODE_GRANT,
    'pre-authorized_code': 'pre-authorized-code',
  };

  return {
    env,
    req: {
      raw: new Request('https://issuer.example.com/vci/token', { method: 'POST' }),
      header: vi.fn((name: string) =>
        name.toLowerCase() === 'content-type' ? contentType : undefined
      ),
      parseBody: vi.fn().mockResolvedValue(form),
    },
    json: vi.fn((data: unknown, status?: number) => Response.json(data, { status: status ?? 200 })),
    header: vi.fn(),
    get: vi.fn((key: string) => (key === 'tenantId' ? 'tenant-1' : undefined)),
  } as unknown as Context<{ Bindings: Env }>;
}

async function requestPaths(stub: OfferStub): Promise<string[]> {
  return stub.fetch.mock.calls.map(([request]) => new URL(request.url).pathname);
}

describe('VCI token route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.parsePreAuthorizedCode.mockReturnValue({ offerId: OFFER_ID });
    mocks.hashTransactionCode.mockResolvedValue('tx-code-hash');
    mocks.sha256Base64url.mockResolvedValue('pre-authorized-code-hash');
  });

  it('requires a form-urlencoded request before parsing credentials', async () => {
    const c = createContext({ contentType: 'application/json' });
    const response = await vciTokenRoute(c);
    expect(response.status).toBe(400);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(c.req.parseBody).not.toHaveBeenCalled();
  });

  it.each([
    [{ 'pre-authorized_code': 'code' }, 'invalid_request'],
    [{ grant_type: 'authorization_code', 'pre-authorized_code': 'code' }, 'unsupported_grant_type'],
    [
      {
        grant_type: PRE_AUTHORIZED_CODE_GRANT,
        'pre-authorized_code': 'code',
        authorization_details: '[{"type":"openid_credential"}]',
      },
      'invalid_authorization_details',
    ],
    [{ grant_type: PRE_AUTHORIZED_CODE_GRANT }, 'invalid_request'],
  ])('rejects an invalid grant request %#', async (form, expectedError) => {
    const response = await vciTokenRoute(createContext({ form }));
    expect(response.status).toBe(400);
    expect((await response.json()) as { error: string }).toMatchObject({ error: expectedError });
  });

  it.each([
    ['FAL2 with DPoP', { 'assurance.enabled': true, 'assurance.default_fal': 'FAL2' }, 400],
    ['FAL3', { 'assurance.enabled': true, 'assurance.default_fal': 'FAL3' }, 400],
    ['unreadable assurance settings', new Error('KV unavailable'), 503],
  ])(
    'refuses a pre-authorized code at %s before the offer is reserved',
    async (_label, assurance, status) => {
      const offerStub = createOfferStub();
      const response = await vciTokenRoute(createContext({ assurance, offerStub }));

      expect(response.status).toBe(status);
      if (status === 400) {
        expect((await response.json()) as { error: string }).toMatchObject({
          error: 'unauthorized_client',
        });
      }
      expect(offerStub.fetch).not.toHaveBeenCalled();
    }
  );

  it('rejects malformed and unknown single-use codes without touching a shard', async () => {
    mocks.parsePreAuthorizedCode.mockReturnValue(null);
    const response = await vciTokenRoute(createContext());
    expect(response.status).toBe(400);
    expect((await response.json()) as { error: string }).toMatchObject({ error: 'invalid_grant' });
    expect(mocks.getCredentialOfferStoreById).not.toHaveBeenCalled();
  });

  it.each([
    [new Response(null, { status: 409 })],
    [Response.json({ reserved: false })],
    [Response.json({ reserved: true, offer: { userId: 'user-1' } })],
  ])('rejects an offer that cannot be atomically reserved %#', async (reserveResponse) => {
    const stub = createOfferStub(async () => reserveResponse);
    const response = await vciTokenRoute(createContext({ offerStub: stub }));
    expect(response.status).toBe(400);
  });

  it('binds the optional transaction code and offer identity into the reservation', async () => {
    const stub = createOfferStub();
    const sign = vi.fn().mockResolvedValue({ token: 'signed-access-token' });
    const c = createContext({
      offerStub: stub,
      sign,
      form: {
        grant_type: PRE_AUTHORIZED_CODE_GRANT,
        'pre-authorized_code': 'pre-authorized-code',
        tx_code: '123456',
      },
    });

    const response = await vciTokenRoute(c);
    const data = (await response.json()) as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(data).toEqual({
      access_token: 'signed-access-token',
      token_type: 'Bearer',
      expires_in: 300,
    });
    expect(mocks.hashTransactionCode).toHaveBeenCalledWith(
      c.env.VC_TRANSACTION_CODE_HMAC_SECRET,
      'tenant-1',
      OFFER_ID,
      '123456'
    );
    const reserveRequest = stub.fetch.mock.calls[0]?.[0];
    expect(await reserveRequest?.clone().json()).toMatchObject({
      id: OFFER_ID,
      tenantId: 'tenant-1',
      preAuthorizedCodeHash: 'pre-authorized-code-hash',
      txCodeHash: 'tx-code-hash',
    });
    expect(sign).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: 'user-1',
      offerId: OFFER_ID,
      credentialConfigurationId: 'IdentityCredential',
      issuer: 'https://issuer.example.com/vci',
      audience: 'https://issuer.example.com',
      expiresInSeconds: 300,
    });
    expect(await requestPaths(stub)).toEqual(['/reserve', '/complete']);
    const completeRequest = stub.fetch.mock.calls[1]?.[0];
    const { claimsExpiresAt } = (await completeRequest?.clone().json()) as {
      claimsExpiresAt: number;
    };
    expect(claimsExpiresAt).toBeGreaterThan(Date.now() + 290_000);
    expect(claimsExpiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(c.header).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(c.header).toHaveBeenCalledWith('Pragma', 'no-cache');
  });

  it.each([
    ['far from offer expiry', 10 * 60_000, 300],
    ['close to offer expiry', 30_000, 90],
    ['past offer expiry', -120_000, 60],
    ['unknown offer expiry', Number.NaN, 60],
  ])('bounds the access token lifetime %s', (_label, offset, expected) => {
    const now = 1_700_000_000_000;
    expect(resolveAccessTokenTtlSeconds(now + offset, now)).toBe(expected);
  });

  it.each(['tx_code_required', 'tx_code_not_expected'])(
    'answers %s from the offer store with invalid_request',
    async (reason) => {
      const stub = createOfferStub(() => Response.json({ reserved: false, reason }));
      const response = await vciTokenRoute(createContext({ offerStub: stub }));

      expect(response.status).toBe(400);
      expect((await response.json()) as { error: string }).toMatchObject({
        error: 'invalid_request',
      });
    }
  );

  it('answers a wrong tx_code with invalid_grant', async () => {
    const stub = createOfferStub(() =>
      Response.json({ reserved: false, reason: 'invalid_tx_code' })
    );
    const response = await vciTokenRoute(createContext({ offerStub: stub }));

    expect(response.status).toBe(400);
    expect((await response.json()) as { error: string }).toMatchObject({ error: 'invalid_grant' });
  });

  it('answers a code naming an unconfigured shard with invalid_grant before calling a store', async () => {
    vi.mocked(isConfiguredShard).mockResolvedValueOnce(false);
    const stub = createOfferStub();
    const response = await vciTokenRoute(createContext({ offerStub: stub }));

    expect(response.status).toBe(400);
    expect((await response.json()) as { error: string }).toMatchObject({ error: 'invalid_grant' });
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it('answers an unreadable shard configuration as temporarily unavailable, not invalid_grant', async () => {
    vi.mocked(isConfiguredShard).mockRejectedValueOnce(new ShardConfigUnavailableError('kv down'));
    const stub = createOfferStub();
    const response = await vciTokenRoute(createContext({ offerStub: stub }));

    expect(response.status).toBe(503);
    expect((await response.json()) as { error: string }).toMatchObject({
      error: 'temporarily_unavailable',
    });
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it('does not derive a transaction-code hash for an unprotected offer', async () => {
    const response = await vciTokenRoute(createContext());
    expect(response.status).toBe(200);
    expect(mocks.hashTransactionCode).not.toHaveBeenCalled();
  });

  it('releases the reservation when signing fails', async () => {
    const stub = createOfferStub();
    const response = await vciTokenRoute(
      createContext({
        offerStub: stub,
        sign: vi.fn().mockRejectedValue(new Error('key manager unavailable')),
      })
    );
    expect(response.status).toBe(500);
    expect(await requestPaths(stub)).toEqual(['/reserve', '/release']);
  });

  it('releases the reservation when the atomic completion transition fails', async () => {
    const stub = createOfferStub(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/reserve') {
        return Response.json({
          reserved: true,
          reservationId: 'reservation-1',
          offer: {
            userId: 'user-1',
            tenantId: 'tenant-1',
            credentialConfigurationId: 'IdentityCredential',
            claims: {},
          },
        });
      }
      if (path === '/complete') return Response.json({ completed: false });
      return Response.json({ released: true });
    });
    const response = await vciTokenRoute(createContext({ offerStub: stub }));
    expect(response.status).toBe(500);
    expect(await requestPaths(stub)).toEqual(['/reserve', '/complete', '/release']);
  });

  it('fails closed when shard routing throws', async () => {
    const c = createContext();
    mocks.getCredentialOfferStoreById.mockImplementation(() => {
      throw new Error('invalid shard');
    });
    const response = await vciTokenRoute(c);
    expect(response.status).toBe(400);
  });

  it('keeps the original server error when reservation cleanup also fails', async () => {
    const stub = createOfferStub(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/reserve') {
        return Response.json({
          reserved: true,
          reservationId: 'reservation-1',
          offer: {
            userId: 'user-1',
            tenantId: 'tenant-1',
            credentialConfigurationId: 'IdentityCredential',
            claims: {},
          },
        });
      }
      throw new Error('release unavailable');
    });
    const response = await vciTokenRoute(
      createContext({
        offerStub: stub,
        sign: vi.fn().mockRejectedValue(new Error('signing unavailable')),
      })
    );
    expect(response.status).toBe(500);
    expect(await requestPaths(stub)).toEqual(['/reserve', '/release']);
  });
});
