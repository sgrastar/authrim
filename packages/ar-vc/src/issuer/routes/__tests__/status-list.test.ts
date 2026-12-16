/**
 * Status List Route Tests
 */

import { buildCertificate, bytesToBase64 } from '@authrim/ar-lib-core';
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import { Hono } from 'hono';
import { statusListRoute, statusListJsonRoute } from '../status-list';
import type { Env } from '../../../types';
import {
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  importJWK,
  SignJWT,
} from 'jose';
import type { JWK } from 'jose';

const runtimeMocks = vi.hoisted(() => ({
  resolveTenantMetadataContext: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    resolveTenantMetadataContext: runtimeMocks.resolveTenantMetadataContext,
  };
});

// Mock database result
const mockListData = {
  id: 'sl_r_tenant1_abc123',
  tenant_id: 'tenant1',
  purpose: 'revocation' as const,
  encoded_list: 'H4sIAAAAAAAAA2NgGAUjHQAAAfQB9A',
  updated_at: '2024-01-01T00:00:00.000Z',
  format: 'w3c_bitstring_v1',
  bits: 1,
  version: 0,
};

const mockTslListData = {
  ...mockListData,
  id: 'sl_r_tenant1_tsl',
  encoded_list: 'eJzTBwAAAQAB',
  format: 'ietf_tsl_v1',
  bits: 2,
  version: 7,
};

// Will be populated in beforeAll
let mockKeyData: {
  kid: string;
  privateKeyJwk: JWK;
  publicKeyJwk: JWK;
  algorithm: string;
};

// Create mock environment - creates fresh Response each time
function createMockEnv(listData: typeof mockListData | null = mockListData): Env {
  return {
    DB: {
      prepare: vi.fn().mockImplementation((sql: string) => ({
        bind: vi.fn().mockImplementation((tenantId?: string) => ({
          first: vi
            .fn()
            .mockResolvedValue(
              sql.includes('FROM status_lists') && listData?.tenant_id === tenantId
                ? listData
                : null
            ),
        })),
      })),
      batch: vi.fn().mockResolvedValue([]),
    } as unknown as D1Database,
    AUTHRIM_CONFIG: {
      get: vi
        .fn()
        .mockImplementation((key: string) =>
          Promise.resolve(key === 'v1:tenant-exists:tenant1' ? 'true' : null)
        ),
    } as unknown as KVNamespace,
    VP_REQUEST_STORE: {} as DurableObjectNamespace,
    CREDENTIAL_OFFER_STORE: {} as DurableObjectNamespace,
    KEY_MANAGER: {
      idFromName: vi.fn().mockReturnValue({ toString: () => 'key-manager-id' }),
      get: vi.fn().mockReturnValue({
        signStatusListCredentialRpc: vi.fn(async (payload: Record<string, unknown>) => {
          const privateKey = await importJWK(mockKeyData.privateKeyJwk, 'ES256');
          const token = await new SignJWT(payload)
            .setProtectedHeader({ alg: 'ES256', typ: 'statuslist+jwt', kid: mockKeyData.kid })
            .sign(privateKey);
          return { token, kid: mockKeyData.kid };
        }),
        // Create fresh Response for each fetch call
        fetch: vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve(new Response(JSON.stringify(mockKeyData), { status: 200 }))
          ),
      }),
    } as unknown as DurableObjectNamespace,
    POLICY_SERVICE: {} as Fetcher,
    VERIFIER_IDENTIFIER: 'https://verifier.example.com',
    HAIP_POLICY_VERSION: 'final-1.0',
    VP_REQUEST_EXPIRY_SECONDS: '300',
    NONCE_EXPIRY_SECONDS: '300',
    ISSUER_IDENTIFIER: 'https://tenant1.issuer.example.com',
    CREDENTIAL_OFFER_EXPIRY_SECONDS: '300',
    C_NONCE_EXPIRY_SECONDS: '300',
    BASE_DOMAIN: 'issuer.example.com',
    DEFAULT_TENANT_ID: 'tenant1',
    PRIMARY_TENANT_ID: 'tenant1',
    NAKED_DOMAIN_AS_ISSUER: 'false',
  } as unknown as Env;
}

describe('Status List Routes', () => {
  let app: Hono<{ Bindings: Env }>;
  let mockEnv: Env;

  // Generate real EC keys for testing
  beforeAll(async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const privateJwk = await exportJWK(privateKey);
    const publicJwk = await exportJWK(publicKey);

    mockKeyData = {
      kid: 'key-1',
      privateKeyJwk: privateJwk,
      publicKeyJwk: publicJwk,
      algorithm: 'ES256',
    };
  });

  beforeEach(() => {
    mockEnv = createMockEnv();
    runtimeMocks.resolveTenantMetadataContext.mockImplementation(
      async (env: Env, tenantId: string) => ({
        tenantId,
        coreDb: env.DB,
      })
    );
    app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      const tenantId = c.req.header('Host')?.split('.')[0] ?? 'tenant1';
      c.set('tenantId' as never, tenantId as never);
      c.set('tenantMetadataContext' as never, { tenantId, coreDb: c.env.DB } as never);
      await next();
    });
    app.get('/vci/status-lists/:listId', statusListRoute);
    app.get('/vci/status-lists/:listId/json', statusListJsonRoute);
    vi.clearAllMocks();
  });

  describe('GET /vci/status-lists/:listId', () => {
    it('should return status list credential JWT', async () => {
      const res = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        {
          headers: { host: 'tenant1.issuer.example.com' },
        },
        mockEnv
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('application/statuslist+jwt');
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=300');
      expect(res.headers.get('ETag')).toBeTruthy();

      const jwt = await res.text();
      expect(jwt).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

      // Decode and verify JWT payload
      const header = decodeProtectedHeader(jwt);
      const payload = decodeJwt(jwt) as {
        iss: string;
        vc: {
          type: string[];
          credentialSubject: {
            type: string;
            statusPurpose: string;
            encodedList: string;
          };
        };
      };

      expect(header.typ).toBe('statuslist+jwt');
      expect(header.alg).toBe('ES256');
      expect(header.kid).toBe('key-1');

      expect(payload.iss).toBe('did:web:tenant1.issuer.example.com');
      expect(payload.vc.type).toContain('BitstringStatusListCredential');
      expect(payload.vc.credentialSubject.type).toBe('BitstringStatusList');
      expect(payload.vc.credentialSubject.statusPurpose).toBe('revocation');
      expect(payload.vc.credentialSubject.encodedList).toBe(mockListData.encoded_list);
    });

    it('should return 304 Not Modified when ETag matches', async () => {
      // First request to get ETag
      const res1 = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        {
          headers: { host: 'tenant1.issuer.example.com' },
        },
        mockEnv
      );

      const etag = res1.headers.get('ETag');
      expect(etag).toBeTruthy();
      if (!etag) throw new Error('Expected ETag');

      // Second request with If-None-Match
      const res2 = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        {
          headers: {
            host: 'tenant1.issuer.example.com',
            'If-None-Match': etag,
          },
        },
        mockEnv
      );

      expect(res2.status).toBe(304);
      expect(res2.headers.get('ETag')).toBe(etag);
      expect(res2.headers.get('Cache-Control')).toBe('public, max-age=300');
    });

    it('should return 404 for non-existent list', async () => {
      const mockEnvNotFound = createMockEnv(null);

      const res = await app.request(
        '/vci/status-lists/non-existent',
        {
          headers: { host: 'tenant1.issuer.example.com' },
        },
        mockEnvNotFound
      );

      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('not_found');
    });

    it('should return 404 for a status list owned by another tenant', async () => {
      const res = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        {
          headers: { host: 'other.issuer.example.com' },
        },
        mockEnv
      );

      expect(res.status).toBe(404);
    });

    it('should include correct cache headers', async () => {
      const res = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        {
          headers: { host: 'tenant1.issuer.example.com' },
        },
        mockEnv
      );

      expect(res.headers.get('Cache-Control')).toBe('public, max-age=300');
    });
  });

  describe('Token Status List (ietf_tsl_v1)', () => {
    const T0 = Date.UTC(2026, 10, 3, 12, 2, 30); // inside the 12:00 window
    const WINDOW_START = Math.floor(T0 / 1000 / 300) * 300;
    const request = (env: Env, headers: Record<string, string> = {}) =>
      app.request(
        '/vci/status-lists/sl_r_tenant1_tsl',
        { headers: { host: 'tenant1.issuer.example.com', ...headers } },
        env
      );

    beforeEach(() => {
      vi.useFakeTimers({ now: T0, toFake: ['Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('publishes a statuslist+jwt with the draft-14 payload', async () => {
      const res = await request(createMockEnv(mockTslListData));

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('application/statuslist+jwt');
      expect(res.headers.get('Cache-Control')).toBe('no-cache');
      const jwt = await res.text();
      expect(decodeProtectedHeader(jwt)).toMatchObject({ typ: 'statuslist+jwt', alg: 'ES256' });
      expect(decodeJwt(jwt)).toEqual({
        iss: 'https://tenant1.issuer.example.com',
        sub: 'https://tenant1.issuer.example.com/vci/status-lists/sl_r_tenant1_tsl',
        iat: WINDOW_START,
        exp: WINDOW_START + 86400,
        ttl: 300,
        status_list: { bits: 2, lst: mockTslListData.encoded_list },
      });
    });

    it('requires an x5c chain for a tenant that serves HAIP wallets, and only then', async () => {
      const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
      const jwk = await exportJWK(publicKey);
      const publicJwk = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
      const name = { commonName: 'Wallet Root', organization: 'Wallet Co' };
      const der = await buildCertificate(
        {
          subject: name,
          issuer: name,
          subjectPublicKey: publicJwk,
          issuerPublicKey: publicJwk,
          notBefore: new Date(Date.now() - 3600_000),
          notAfter: new Date(Date.now() + 365 * 24 * 3600_000),
          isCA: true,
          pathLength: 1,
        },
        async (tbs) =>
          new Uint8Array(
            await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, tbs)
          )
      );
      const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', der))]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      const root = { certificate: bytesToBase64(der), sha256 };
      const withWallet = (env: Env, keyRoots: unknown[]): Env => {
        (env as unknown as { SETTINGS: KVNamespace }).SETTINGS = {
          get: vi.fn(async (key: string) =>
            key.endsWith(':wallet-attestation-allowlist')
              ? JSON.stringify({
                  version: 1,
                  updatedAt: 1,
                  revision: 1,
                  entries: [
                    {
                      clientId: 'keyring-wallet',
                      label: 'Keyring',
                      enabled: true,
                      attestationRoots: [root],
                      keyAttestationRoots: keyRoots,
                      redirectUris: ['https://wallet.example.com/cb'],
                    },
                  ],
                })
              : null
          ),
        } as unknown as KVNamespace;
        return env;
      };
      const signRpc = (env: Env) =>
        (
          env.KEY_MANAGER as unknown as {
            get: () => { signStatusListCredentialRpc: ReturnType<typeof vi.fn> };
          }
        ).get().signStatusListCredentialRpc;

      // No HAIP wallet: signed as before, without the option.
      const plain = createMockEnv(mockTslListData);
      expect((await request(plain)).status).toBe(200);
      expect(signRpc(plain).mock.calls[0]).toHaveLength(1);
      // A wallet without key attestation roots cannot obtain HAIP credentials: the same.
      const noRoots = withWallet(createMockEnv(mockTslListData), []);
      expect((await request(noRoots)).status).toBe(200);
      expect(signRpc(noRoots).mock.calls[0]).toHaveLength(1);
      // A HAIP tenant: the chain is required, and without it the list is not served below the
      // standard (retry later, answered below 500 as nothing was signed).
      const haip = withWallet(createMockEnv(mockTslListData), [root]);
      expect((await request(haip)).status).toBe(200);
      expect(signRpc(haip).mock.calls[0][1]).toEqual({ requireX5c: true });
      const refused = withWallet(createMockEnv(mockTslListData), [root]);
      signRpc(refused).mockRejectedValue(new Error('x5c_required'));
      const response = await request(refused);
      expect(response.status).toBe(424);
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    });

    it('keeps x5c for a list that has held a HAIP credential, also without a HAIP wallet now', async () => {
      const signRpc = (env: Env) =>
        (
          env.KEY_MANAGER as unknown as {
            get: () => { signStatusListCredentialRpc: ReturnType<typeof vi.fn> };
          }
        ).get().signStatusListCredentialRpc;
      for (const flag of [1, '1']) {
        const env = createMockEnv({ ...mockTslListData, haip_signing_required: flag } as never);
        expect((await request(env)).status).toBe(200);
        expect(signRpc(env).mock.calls[0][1]).toEqual({ requireX5c: true });
      }
      const unmarked = createMockEnv({ ...mockTslListData, haip_signing_required: 0 } as never);
      expect((await request(unmarked)).status).toBe(200);
      expect(signRpc(unmarked).mock.calls[0]).toHaveLength(1);
    });

    it('serves HAIP wallets when ANY enabled entry has key attestation roots, and an enabled flag is needed', async () => {
      const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
      const jwk = await exportJWK(publicKey);
      const publicJwk = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
      const name = { commonName: 'Wallet Root', organization: 'Wallet Co' };
      const der = await buildCertificate(
        {
          subject: name,
          issuer: name,
          subjectPublicKey: publicJwk,
          issuerPublicKey: publicJwk,
          notBefore: new Date(Date.now() - 3600_000),
          notAfter: new Date(Date.now() + 365 * 24 * 3600_000),
          isCA: true,
          pathLength: 1,
        },
        async (tbs) =>
          new Uint8Array(
            await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, tbs)
          )
      );
      const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', der))]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      const root = { certificate: bytesToBase64(der), sha256 };
      const entry = (clientId: string, enabled: boolean, keyAttestationRoots: unknown[]) => ({
        clientId,
        label: clientId,
        enabled,
        attestationRoots: [root],
        keyAttestationRoots,
        redirectUris: ['https://wallet.example.com/cb'],
      });
      const optionFor = async (entries: unknown[]) => {
        const env = createMockEnv(mockTslListData);
        (env as unknown as { SETTINGS: unknown }).SETTINGS = {
          get: vi.fn(async (key: string) =>
            // Only the tenant of the list has an allowlist: another tenant's key would find none.
            key === 'settings:tenant:tenant1:wallet-attestation-allowlist'
              ? JSON.stringify({ version: 1, updatedAt: 1, revision: 1, entries })
              : null
          ),
        };
        expect((await request(env)).status).toBe(200);
        const rpc = (
          env.KEY_MANAGER as unknown as {
            get: () => { signStatusListCredentialRpc: ReturnType<typeof vi.fn> };
          }
        ).get().signStatusListCredentialRpc;
        return (rpc.mock.calls[0] as unknown[]).slice(1);
      };

      // Disabled, although it has roots: not a HAIP wallet.
      expect(await optionFor([entry('disabled', false, [root])])).toEqual([]);
      // Enabled but without roots, and disabled with roots, in the same list: neither is a HAIP wallet.
      expect(
        await optionFor([
          entry('enabled-no-roots', true, []),
          entry('disabled-roots', false, [root]),
        ])
      ).toEqual([]);
      // The first entry does not count, the second one does.
      expect(await optionFor([entry('first', true, []), entry('second', true, [root])])).toEqual([
        { requireX5c: true },
      ]);
    });

    // An unreadable allowlist leaves it unknown whether HAIP applies: it used to sign without the
    // x5c requirement (a chain-less list for a HAIP credential); it now refuses with 503.
    it('answers 503 and signs nothing when the allowlist cannot be read', async () => {
      const signRpc = (env: Env) =>
        (
          env.KEY_MANAGER as unknown as {
            get: () => { signStatusListCredentialRpc: ReturnType<typeof vi.fn> };
          }
        ).get().signStatusListCredentialRpc;
      for (const settings of [
        {
          get: vi.fn(async () => {
            throw new Error('kv down');
          }),
        },
        { get: vi.fn(async () => '{"version":9}') },
        { get: vi.fn(async () => 'not json') },
      ]) {
        const env = createMockEnv(mockTslListData);
        (env as unknown as { SETTINGS: unknown }).SETTINGS = settings;
        const res = await request(env);
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: 'temporarily_unavailable' });
        expect(signRpc(env)).not.toHaveBeenCalled();
      }
    });

    it('answers 304 within a window and a fresh token once the window and ETag change', async () => {
      const first = await request(createMockEnv(mockTslListData));
      const etag = first.headers.get('ETag');
      if (!etag) throw new Error('Expected ETag');

      vi.setSystemTime(T0 + 60_000); // same window
      const same = await request(createMockEnv(mockTslListData), { 'If-None-Match': etag });
      expect(same.status).toBe(304);
      expect(same.headers.get('Cache-Control')).toBe('no-cache');

      vi.setSystemTime(WINDOW_START * 1000 + 300_000 + 1000); // next window
      const next = await request(createMockEnv(mockTslListData), { 'If-None-Match': etag });
      expect(next.status).toBe(200);
      expect(next.headers.get('ETag')).not.toBe(etag);
      expect(decodeJwt(await next.text()).iat).toBe(WINDOW_START + 300);
    });

    it('never answers 304 to a token without x5c once the list needs x5c, within the same window', async () => {
      const plain = createMockEnv({ ...mockTslListData, haip_signing_required: 0 } as never);
      const first = await request(plain);
      const etag = first.headers.get('ETag');
      if (!etag) throw new Error('Expected ETag');
      const marked = createMockEnv({ ...mockTslListData, haip_signing_required: 1 } as never);
      // The plain token is never served from a cache without asking again.
      expect(first.headers.get('Cache-Control')).toBe('no-cache');
      const after = await request(marked, { 'If-None-Match': etag });
      expect(after.headers.get('Cache-Control')).toBe('public, max-age=300');
      expect(after.status).toBe(200);
      expect(after.headers.get('ETag')).not.toBe(etag);
      // The x5c token itself is still cached within its window.
      const again = await request(marked, { 'If-None-Match': after.headers.get('ETag') ?? '' });
      expect(again.status).toBe(304);
    });

    it('changes the ETag when the list version changes', async () => {
      const a = await request(createMockEnv(mockTslListData));
      const b = await request(createMockEnv({ ...mockTslListData, version: 8 }));
      expect(a.headers.get('ETag')).not.toBe(b.headers.get('ETag'));
    });

    it('keeps serving legacy lists as Bitstring Status List credentials', async () => {
      const res = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        { headers: { host: 'tenant1.issuer.example.com' } },
        createMockEnv(mockListData)
      );
      expect(decodeJwt(await res.text())).toHaveProperty('vc');
    });

    it('exposes format, bits and version on the debug route', async () => {
      const res = await app.request(
        '/vci/status-lists/sl_r_tenant1_tsl/json',
        { headers: { host: 'tenant1.issuer.example.com' } },
        createMockEnv(mockTslListData)
      );
      expect(await res.json()).toMatchObject({ format: 'ietf_tsl_v1', bits: 2, version: 7 });
    });
  });

  describe('GET /vci/status-lists/:listId/json', () => {
    it('should return status list data as JSON', async () => {
      const res = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123/json',
        { headers: { host: 'tenant1.issuer.example.com' } },
        mockEnv
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('application/json');

      const body = (await res.json()) as typeof mockListData;
      expect(body.id).toBe(mockListData.id);
      expect(body.tenant_id).toBe(mockListData.tenant_id);
      expect(body.purpose).toBe(mockListData.purpose);
      expect(body.encoded_list).toBe(mockListData.encoded_list);
    });

    it('should return 404 for non-existent list', async () => {
      const mockEnvNotFound = createMockEnv(null);

      const res = await app.request(
        '/vci/status-lists/non-existent/json',
        { headers: { host: 'tenant1.issuer.example.com' } },
        mockEnvNotFound
      );

      expect(res.status).toBe(404);
    });

    it('should return 404 for a status list owned by another tenant', async () => {
      const res = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123/json',
        { headers: { host: 'other.issuer.example.com' } },
        mockEnv
      );

      expect(res.status).toBe(404);
    });
  });

  describe('ETag Calculation', () => {
    it('should generate consistent ETag for same data', async () => {
      // Create fresh envs for each request
      const mockEnv1 = createMockEnv();
      const mockEnv2 = createMockEnv();

      const res1 = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        {
          headers: { host: 'tenant1.issuer.example.com' },
        },
        mockEnv1
      );

      const res2 = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        {
          headers: { host: 'tenant1.issuer.example.com' },
        },
        mockEnv2
      );

      expect(res1.headers.get('ETag')).toBe(res2.headers.get('ETag'));
    });

    it('should generate different ETag for different data', async () => {
      const mockEnv1 = createMockEnv();
      const res1 = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        {
          headers: { host: 'tenant1.issuer.example.com' },
        },
        mockEnv1
      );

      // Modify mock data
      const modifiedListData = {
        ...mockListData,
        encoded_list: 'H4sIAAAAAAAAA2NgGAUjHQAAAfQB9B',
        updated_at: '2024-01-02T00:00:00.000Z',
      };

      const mockEnvModified = createMockEnv(modifiedListData);

      const res2 = await app.request(
        '/vci/status-lists/sl_r_tenant1_abc123',
        {
          headers: { host: 'tenant1.issuer.example.com' },
        },
        mockEnvModified
      );

      expect(res1.headers.get('ETag')).not.toBe(res2.headers.get('ETag'));
    });
  });
});
