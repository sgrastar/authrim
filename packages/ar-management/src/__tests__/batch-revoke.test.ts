import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { Hono } from 'hono';
import { batchRevokeHandler } from '../revoke';
import type { Env } from '@authrim/ar-lib-core';

// Type for batch revoke response
interface BatchRevokeResponse {
  error?: string;
  error_description?: string;
  summary?: {
    total: number;
    revoked: number;
    invalid: number;
    failed: number;
  };
  results?: Array<{
    token_hint: string;
    status: 'revoked' | 'invalid' | 'failed';
  }>;
}

// Mock jose functions
vi.mock('jose', () => ({
  importJWK: vi.fn().mockResolvedValue({}),
  decodeProtectedHeader: vi.fn().mockReturnValue({ kid: 'test-kid' }),
}));

// Mock ar-lib-core functions
vi.mock('@authrim/ar-lib-core', async () => {
  const actual =
    await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
  // The caller is authenticated as the token endpoint authenticates it: a registered method, and
  // a secret that matches its stored hash (a record without a secret no longer passes with any
  // Basic password).
  const secretHash = await actual.hashClientSecret('test-secret');
  return {
    ...actual,
    validateClientId: vi.fn().mockReturnValue({ valid: true }),
    timingSafeEqual: vi.fn().mockReturnValue(true),
    createAuthContextFromHono: vi.fn().mockReturnValue({
      repositories: {
        client: {
          findByClientId: vi.fn().mockResolvedValue({
            client_id: 'test-client-id',
            token_endpoint_auth_method: 'client_secret_basic',
            client_secret_hash: secretHash,
          }),
        },
      },
    }),
    getTenantIdFromContext: vi.fn().mockReturnValue('default'),
    parseToken: vi.fn().mockReturnValue({
      jti: 'test-jti',
      client_id: 'test-client-id',
      sub: 'test-user-id',
      aud: 'test-audience',
      rtv: 1,
    }),
    verifyToken: vi.fn().mockResolvedValue(undefined),
    revokeToken: vi.fn().mockResolvedValue(undefined),
    deleteRefreshToken: vi.fn().mockResolvedValue(undefined),
    getRefreshToken: vi.fn().mockResolvedValue(null),
    publishEvent: vi.fn().mockResolvedValue(undefined),
    getKeyByKid: vi.fn().mockResolvedValue({
      kty: 'RSA',
      kid: 'test-kid',
      n: 'test',
      e: 'AQAB',
    }),
    TOKEN_EVENTS: {
      BATCH_REVOKED: 'token.batch.revoked',
      ACCESS_REVOKED: 'token.access.revoked',
      REFRESH_REVOKED: 'token.refresh.revoked',
    },
    createRFCErrorResponse: vi.fn().mockImplementation((_c, _code, status, message) => {
      return new Response(
        JSON.stringify({ error: 'invalid_request', error_description: message }),
        {
          status,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }),
    createErrorResponse: vi.fn().mockImplementation((_c, code) => {
      // Validation errors (AR13xxxx) return 400, auth errors return 401
      const status = typeof code === 'string' && code.startsWith('AR13') ? 400 : 401;
      return new Response(JSON.stringify({ error: code }), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  };
});

describe('Batch Revocation Handler', () => {
  let app: Hono<{ Bindings: Env }>;
  let mockEnv: Partial<Env>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockEnv = {
      ISSUER_URL: 'https://auth.example.com',
      PUBLIC_JWK_JSON: JSON.stringify({ kty: 'RSA', n: 'test', e: 'AQAB' }),
      KV: {
        get: vi.fn().mockResolvedValue(null),
      } as unknown as KVNamespace,
      KEY_MANAGER: {
        idFromName: vi.fn().mockReturnValue({ toString: () => 'test-id' }),
        get: vi.fn().mockReturnValue({
          getAllPublicKeysRpc: vi
            .fn()
            .mockResolvedValue([{ kid: 'test-kid', kty: 'RSA', n: 'test', e: 'AQAB' }]),
        }),
      } as unknown as Env['KEY_MANAGER'],
      DB: {} as D1Database,
    };

    app = new Hono<{ Bindings: Env }>();
    app.post('/revoke/batch', batchRevokeHandler);
  });

  it('should return 400 for invalid Content-Type', async () => {
    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: 'tokens=test',
      },
      mockEnv
    );

    // Validation error after authentication passes
    expect(res.status).toBe(400);
    const json = (await res.json()) as BatchRevokeResponse;
    // AR130003 = VALIDATION_INVALID_VALUE (Content-Type must be application/json)
    expect(json.error).toBe('AR130003');
  });

  it('should return 400 for empty tokens array', async () => {
    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens: [] }),
      },
      mockEnv
    );

    // Validation error after authentication passes
    expect(res.status).toBe(400);
    const json = (await res.json()) as BatchRevokeResponse;
    // AR130001 = VALIDATION_REQUIRED_FIELD (tokens array is empty)
    expect(json.error).toBe('AR130001');
  });

  it('should return 400 when tokens exceed max limit', async () => {
    // Set max tokens to 2 via KV
    (mockEnv.KV!.get as Mock).mockResolvedValue('2');

    const tokens = [{ token: 'token1' }, { token: 'token2' }, { token: 'token3' }];

    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens }),
      },
      mockEnv
    );

    // Validation error after authentication passes
    expect(res.status).toBe(400);
    const json = (await res.json()) as BatchRevokeResponse;
    // AR130003 = VALIDATION_INVALID_VALUE (tokens exceed max limit)
    expect(json.error).toBe('AR130003');
  });

  it('should return 401 for missing client credentials', async () => {
    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tokens: [{ token: 'test-token' }] }),
      },
      mockEnv
    );

    expect(res.status).toBe(401);
  });

  it('should successfully revoke multiple tokens', async () => {
    const { revokeToken, publishEvent } = await import('@authrim/ar-lib-core');

    const tokens = [
      { token: 'eyJhbGciOiJSUzI1NiJ9.test1', token_type_hint: 'access_token' as const },
      { token: 'eyJhbGciOiJSUzI1NiJ9.test2', token_type_hint: 'access_token' as const },
    ];

    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens }),
      },
      mockEnv
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as BatchRevokeResponse;

    expect(json.summary!.total).toBe(2);
    expect(json.results).toHaveLength(2);

    // Verify revokeToken was called
    expect(revokeToken).toHaveBeenCalled();

    // Verify event was published
    expect(publishEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'token.batch.revoked',
        data: expect.objectContaining({
          clientId: 'test-client-id',
          total: 2,
        }),
      })
    );
  });

  it('should handle mixed valid and invalid tokens', async () => {
    const { parseToken } = await import('@authrim/ar-lib-core');

    // First token valid, second token throws
    (parseToken as Mock)
      .mockReturnValueOnce({
        jti: 'valid-jti',
        client_id: 'test-client-id',
        sub: 'test-user-id',
        aud: 'test-audience',
      })
      .mockImplementationOnce(() => {
        throw new Error('Invalid token');
      });

    const tokens = [{ token: 'valid-token' }, { token: 'invalid-token' }];

    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens }),
      },
      mockEnv
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as BatchRevokeResponse;

    expect(json.summary!.total).toBe(2);
    // At least one should be invalid due to the mocked error
    expect(json.summary!.invalid).toBeGreaterThanOrEqual(1);
  });

  it('should reject tokens belonging to different clients', async () => {
    const { parseToken } = await import('@authrim/ar-lib-core');

    // Token belongs to different client
    (parseToken as Mock).mockReturnValue({
      jti: 'test-jti',
      client_id: 'other-client-id', // Different from requesting client
      sub: 'test-user-id',
      aud: 'test-audience',
    });

    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens: [{ token: 'other-client-token' }] }),
      },
      mockEnv
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as BatchRevokeResponse;

    // Token should be marked as invalid (not owned by requesting client)
    expect(json.summary!.invalid).toBe(1);
    expect(json.summary!.revoked).toBe(0);
  });

  it('finds the family of a refresh token without a hint by the account its sealed reference opens', async () => {
    const { deleteRefreshToken, getRefreshToken, parseToken, sealSubjectReference } =
      await import('@authrim/ar-lib-core');
    const rootKey = 'ab'.repeat(32);
    const reference = await sealSubjectReference(
      { OBJECT_ENCRYPTION_ROOT_KEY: rootKey },
      { tenantId: 'default', clientId: 'test-client-id' },
      'real-account-id'
    );
    (parseToken as Mock).mockReturnValue({
      jti: 'refresh-jti',
      client_id: 'test-client-id',
      sub: 'sub-the-app-was-given',
      authrim_subject_ref: reference,
      token_use: 'refresh',
      aud: 'test-audience',
      rtv: 1,
    });
    (getRefreshToken as Mock).mockClear();
    (deleteRefreshToken as Mock).mockClear();
    (getRefreshToken as Mock).mockResolvedValue({ familyId: 'test-family' });

    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens: [{ token: 'eyJhbGciOiJSUzI1NiJ9.refresh-token' }] }),
      },
      { ...mockEnv, OBJECT_ENCRYPTION_ROOT_KEY: rootKey }
    );

    expect(res.status).toBe(200);
    expect((getRefreshToken as Mock).mock.calls[0]?.[1]).toBe('real-account-id');
    expect(deleteRefreshToken).toHaveBeenCalled();
  });

  it('reports a no-hint token as failed with 503 when its refresh family cannot be read', async () => {
    const { deleteRefreshToken, revokeToken, getRefreshToken, parseToken } =
      await import('@authrim/ar-lib-core');
    (parseToken as Mock).mockReturnValue({
      jti: 'refresh-jti',
      client_id: 'test-client-id',
      sub: 'test-user-id',
      aud: 'test-audience',
      rtv: 1,
    });
    (getRefreshToken as Mock).mockRejectedValue(new Error('rotator down'));
    (deleteRefreshToken as Mock).mockClear();
    (revokeToken as Mock).mockClear();

    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens: [{ token: 'eyJhbGciOiJSUzI1NiJ9.refresh-token' }] }),
      },
      mockEnv
    );

    expect(res.status).toBe(503);
    const json = await res.json<BatchRevokeResponse>();
    expect(json.summary).toMatchObject({ revoked: 0, failed: 1 });
    expect(deleteRefreshToken).not.toHaveBeenCalled();
    expect(revokeToken).not.toHaveBeenCalled();
    (getRefreshToken as Mock).mockResolvedValue(null);
  });

  it('reports a token as failed with 503, not invalid, when the signing keys cannot be read', async () => {
    const { getKeyByKid, deleteRefreshToken, revokeToken } = await import('@authrim/ar-lib-core');
    (getKeyByKid as Mock).mockRejectedValueOnce(new Error('keys down'));
    (deleteRefreshToken as Mock).mockClear();
    (revokeToken as Mock).mockClear();

    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens: [{ token: 'eyJhbGciOiJSUzI1NiJ9.refresh-token' }] }),
      },
      mockEnv
    );

    expect(res.status).toBe(503);
    const json = await res.json<BatchRevokeResponse>();
    expect(json.summary).toMatchObject({ invalid: 0, failed: 1, revoked: 0 });
    expect(deleteRefreshToken).not.toHaveBeenCalled();
    expect(revokeToken).not.toHaveBeenCalled();
  });

  it('should handle refresh token with cascade revocation', async () => {
    const { deleteRefreshToken, revokeToken, getRefreshToken, parseToken } =
      await import('@authrim/ar-lib-core');

    // Reset parseToken to return correct client_id
    (parseToken as Mock).mockReturnValue({
      jti: 'refresh-jti',
      client_id: 'test-client-id',
      sub: 'test-user-id',
      aud: 'test-audience',
      rtv: 1,
    });

    // Mock refresh token exists
    (getRefreshToken as Mock).mockResolvedValue({ familyId: 'test-family' });

    const tokens = [
      { token: 'eyJhbGciOiJSUzI1NiJ9.refresh-token', token_type_hint: 'refresh_token' as const },
    ];

    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens }),
      },
      mockEnv
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as BatchRevokeResponse;

    // Should be marked as revoked
    expect(json.summary!.revoked).toBe(1);

    // Verify both deleteRefreshToken and revokeToken (cascade) were called
    expect(deleteRefreshToken).toHaveBeenCalled();
    expect(revokeToken).toHaveBeenCalled(); // Cascade revocation
  });

  it('reports an operational revoke failure as failed with 503, not as invalid', async () => {
    const { deleteRefreshToken, getRefreshToken, parseToken } =
      await import('@authrim/ar-lib-core');
    (parseToken as Mock).mockReturnValue({
      jti: 'refresh-jti',
      client_id: 'test-client-id',
      sub: 'test-user-id',
      aud: 'test-audience',
      rtv: 1,
    });
    (getRefreshToken as Mock).mockResolvedValue({ familyId: 'test-family' });
    (deleteRefreshToken as Mock).mockRejectedValueOnce(new Error('DO unavailable'));

    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({
          tokens: [
            {
              token: 'eyJhbGciOiJSUzI1NiJ9.refresh-token',
              token_type_hint: 'refresh_token' as const,
            },
          ],
        }),
      },
      mockEnv
    );

    expect(res.status).toBe(503);
    const json = await res.json<BatchRevokeResponse>();
    expect(json.results?.[0].status).toBe('failed');
    expect(json.summary).toMatchObject({ total: 1, revoked: 0, invalid: 0, failed: 1 });
  });

  it('treats a payload that parses to JSON null as an invalid token, not a failure', async () => {
    const { parseToken } = await import('@authrim/ar-lib-core');
    (parseToken as Mock).mockReturnValueOnce(null);
    const res = await app.request(
      '/revoke/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + btoa('test-client-id:test-secret'),
        },
        body: JSON.stringify({ tokens: [{ token: 'eyJhbGciOiJSUzI1NiJ9.bnVsbA.x' }] }),
      },
      mockEnv
    );
    expect(res.status).toBe(200);
    const json = await res.json<BatchRevokeResponse>();
    expect(json.results?.[0].status).toBe('invalid');
    expect(json.summary).toMatchObject({ invalid: 1, failed: 0 });
  });
});
