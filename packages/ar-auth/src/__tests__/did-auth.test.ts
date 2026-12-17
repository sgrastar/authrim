/**
 * DID Authentication Handler Tests
 *
 * Comprehensive security tests for DID-based authentication including:
 * - Input validation and sanitization
 * - Challenge generation and consumption
 * - JWS signature verification
 * - Algorithm restriction enforcement
 * - Replay attack prevention
 * - Session creation
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';

// Response type for test assertions - permissive to allow property access without narrowing
type ApiResponse = Record<string, unknown>;

// Mock jose module
vi.mock('jose', () => ({
  jwtVerify: vi.fn(),
  importJWK: vi.fn(),
  decodeProtectedHeader: vi.fn(),
}));

// Mock functions using vi.hoisted
const mockChallengeStoreStub = vi.hoisted(() => ({
  storeChallengeRpc: vi.fn(),
  consumeChallengeRpc: vi.fn(),
}));

const mockSessionStoreStub = vi.hoisted(() => ({
  createSessionRpc: vi.fn(),
}));

const mockLinkedIdentityRepo = vi.hoisted(() => ({
  findByProviderUser: vi.fn(),
}));

const mockResolveDID = vi.hoisted(() => vi.fn());
const mockPublishEvent = vi.hoisted(() => vi.fn());
const mockCreateAuditLog = vi.hoisted(() => vi.fn());
const mockResolveAccountDataContextByIdentifierFromHono = vi.hoisted(() => vi.fn());

// Mock @authrim/ar-lib-core
vi.mock('@authrim/ar-lib-core', async () => {
  const actual = await vi.importActual('@authrim/ar-lib-core');
  return {
    ...actual,
    getChallengeStoreByDID: vi.fn(() => mockChallengeStoreStub),
    getSessionStoreForNewSession: vi.fn(() =>
      Promise.resolve({
        stub: mockSessionStoreStub,
        sessionId: 'mock-session-id',
      })
    ),
    resolveDID: mockResolveDID,
    D1Adapter: class {
      constructor() {}
    },
    LinkedIdentityRepository: class {
      constructor() {}
      findByProviderUser = mockLinkedIdentityRepo.findByProviderUser;
    },
    publishEvent: mockPublishEvent,
    createAuditLog: mockCreateAuditLog,
    resolveAccountDataContextByIdentifierFromHono:
      mockResolveAccountDataContextByIdentifierFromHono,
  };
});

import { didAuthChallengeHandler, didAuthVerifyHandler } from '../did-auth';
import { getChallengeStoreByDID, getSessionStoreForNewSession } from '@authrim/ar-lib-core';
import { jwtVerify, importJWK, decodeProtectedHeader } from 'jose';

// Helper to create mock context
function createMockContext(overrides: {
  body?: Record<string, unknown>;
  env?: Partial<Env>;
}): Context<{ Bindings: Env }> {
  const defaultEnv: Env = {
    DB: {} as D1Database,
    DB_PII: {} as D1Database,
    AUTHRIM_CONFIG: {} as KVNamespace,
    CHALLENGE_STORE: {
      idFromName: vi.fn().mockReturnValue({ toString: () => 'mock-id' }),
      get: vi.fn().mockReturnValue(mockChallengeStoreStub),
    } as unknown as DurableObjectNamespace,
    SESSION_STORE: {
      idFromName: vi.fn().mockReturnValue({ toString: () => 'mock-id' }),
      get: vi.fn().mockReturnValue(mockSessionStoreStub),
    } as unknown as DurableObjectNamespace,
    ISSUER_URL: 'https://issuer.example.com',
    // DID login is off unless the tenant turns it on; the tests of the flow turn it on.
    SETTINGS: {
      get: vi.fn(async (key: string) =>
        key === 'settings:tenant:default:authentication-methods'
          ? JSON.stringify({ 'authentication-methods.did.login_enabled': true })
          : null
      ),
    } as unknown as KVNamespace,
    ...overrides.env,
  } as Env;

  // Store context values (simulating Hono's context store)
  const contextStore = new Map<string, unknown>([['tenantId', 'default']]);

  return {
    req: {
      json: vi.fn().mockResolvedValue(overrides.body ?? {}),
      header: vi.fn((name: string) => {
        // Mock HTTP headers for audit logging
        const headers: Record<string, string> = {
          'CF-Connecting-IP': '192.168.1.1',
          'X-Forwarded-For': '192.168.1.1',
          'X-Real-IP': '192.168.1.1',
          'User-Agent': 'Mozilla/5.0 (Test Agent)',
        };
        return headers[name];
      }),
    },
    env: defaultEnv,
    json: vi.fn((data: unknown, status?: number) => {
      return new Response(JSON.stringify(data), {
        status: status ?? 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
    get: vi.fn((key: string) => contextStore.get(key)),
    set: vi.fn((key: string, value: unknown) => contextStore.set(key, value)),
  } as unknown as Context<{ Bindings: Env }>;
}

// Sample DID document for testing
const sampleDIDDocument = {
  '@context': ['https://www.w3.org/ns/did/v1'],
  id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
  verificationMethod: [
    {
      id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH#z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
      type: 'JsonWebKey2020',
      controller: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
      publicKeyJwk: {
        kty: 'OKP',
        crv: 'Ed25519',
        x: 'base64url-encoded-x',
      },
    },
  ],
  authentication: [
    'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH#z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
  ],
};

describe('DID Authentication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveDID.mockReset();
    mockChallengeStoreStub.storeChallengeRpc.mockReset();
    mockChallengeStoreStub.consumeChallengeRpc.mockReset();
    mockSessionStoreStub.createSessionRpc.mockReset();
    mockLinkedIdentityRepo.findByProviderUser.mockReset();
    mockPublishEvent.mockReset();
    mockCreateAuditLog.mockReset();
    mockResolveAccountDataContextByIdentifierFromHono.mockReset();
    mockPublishEvent.mockResolvedValue(undefined);
    mockCreateAuditLog.mockResolvedValue(undefined);
    mockResolveAccountDataContextByIdentifierFromHono.mockImplementation(async (c) => {
      const account = {
        tenantId: 'default',
        accountId: 'account:linked-user-id',
        legacyUserId: 'linked-user-id',
        coreDb: c.env.DB,
        piiDb: c.env.DB_PII,
        coreBindingRef: 'DB',
        piiBindingRef: 'DB_PII',
        coreResidencyPartition: 'default',
        piiResidencyPartition: 'default',
        accountRouteGeneration: 1,
        userCacheScope: { tenantId: 'default', accountRouteGeneration: 1 },
        piiCacheMode: 'disabled',
      };
      c.set('accountDataContext', account);
      return account;
    });
  });

  describe('didAuthChallengeHandler', () => {
    describe('Input Validation', () => {
      it('should reject missing DID', async () => {
        const c = createMockContext({ body: {} });
        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD returns generic message
        expect(data.error_description).toContain('required field');
      });

      it('should reject null DID', async () => {
        const c = createMockContext({ body: { did: null } });
        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
      });

      it('should reject empty string DID', async () => {
        const c = createMockContext({ body: { did: '' } });
        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
      });

      it('should reject whitespace-only DID', async () => {
        const c = createMockContext({ body: { did: '   ' } });
        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
      });

      it('should reject DID without did: prefix', async () => {
        const c = createMockContext({
          body: { did: 'key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH' },
        });
        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // AR_ERROR_CODES.VALIDATION_INVALID_VALUE returns generic message
        expect(data.error_description).toContain('invalid');
      });

      it('should reject SQL injection in DID', async () => {
        const c = createMockContext({ body: { did: "did:'; DROP TABLE users--" } });
        mockResolveDID.mockRejectedValue(new Error('Invalid DID'));
        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
      });
    });

    describe('DID Resolution', () => {
      it('should return error when DID resolution fails', async () => {
        const c = createMockContext({ body: { did: 'did:web:nonexistent.com' } });
        mockResolveDID.mockRejectedValue(new Error('Failed to resolve DID'));

        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // Security: Generic error message via AR_ERROR_CODES
        expect(data.error_description).toContain('invalid');
      });

      it('should return error when DID document has no authentication methods', async () => {
        const c = createMockContext({
          body: { did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH' },
        });
        mockResolveDID.mockResolvedValue({
          id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
          authentication: [],
          verificationMethod: [],
        });

        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // AR_ERROR_CODES.VALIDATION_INVALID_VALUE returns generic message
        expect(data.error_description).toContain('invalid');
      });

      it('should handle DID document with inline verification methods', async () => {
        const c = createMockContext({
          body: { did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH' },
        });
        mockResolveDID.mockResolvedValue({
          id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
          authentication: [
            {
              id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH#key-1',
              type: 'JsonWebKey2020',
              controller: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
              publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'test' },
            },
          ],
        });
        mockChallengeStoreStub.storeChallengeRpc.mockResolvedValue({ success: true });

        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(200);
        const data = (await response.json()) as ApiResponse;
        expect(data.allowed_verification_methods).toHaveLength(1);
      });
    });

    describe('Challenge Generation', () => {
      it('should generate challenge successfully for valid DID', async () => {
        const c = createMockContext({
          body: { did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH' },
        });
        mockResolveDID.mockResolvedValue(sampleDIDDocument);
        mockChallengeStoreStub.storeChallengeRpc.mockResolvedValue({ success: true });

        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(200);
        const data = (await response.json()) as ApiResponse;
        expect(data.challenge_id).toBeDefined();
        expect(data.challenge).toBeDefined();
        expect(data.nonce).toBeDefined();
        expect(data.expires_in).toBe(300);
        expect(data.allowed_verification_methods).toHaveLength(1);
      });

      it('should store challenge with correct parameters', async () => {
        const c = createMockContext({
          body: { did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH' },
        });
        mockResolveDID.mockResolvedValue(sampleDIDDocument);
        mockChallengeStoreStub.storeChallengeRpc.mockResolvedValue({ success: true });

        await didAuthChallengeHandler(c);

        expect(mockChallengeStoreStub.storeChallengeRpc).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'did_authentication',
            ttl: 300,
            metadata: expect.objectContaining({
              did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
              allowedVerificationMethods: expect.any(Array),
              nonce: expect.any(String),
            }),
          })
        );
      });

      it('should not include private key material in response', async () => {
        const c = createMockContext({
          body: { did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH' },
        });
        mockResolveDID.mockResolvedValue({
          ...sampleDIDDocument,
          verificationMethod: [
            {
              ...sampleDIDDocument.verificationMethod[0],
              publicKeyJwk: {
                kty: 'OKP',
                crv: 'Ed25519',
                x: 'public-x',
                d: 'PRIVATE_KEY_SHOULD_NOT_BE_HERE', // This should be stripped
              },
            },
          ],
        });
        mockChallengeStoreStub.storeChallengeRpc.mockResolvedValue({ success: true });

        const response = await didAuthChallengeHandler(c);

        expect(response.status).toBe(200);
        const data = (await response.json()) as ApiResponse;
        const methods = data.allowed_verification_methods as Array<{
          publicKeyJwk?: { d?: string };
        }>;
        const jwk = methods[0].publicKeyJwk;
        expect(jwk?.d).toBeUndefined();
      });
    });
  });

  describe('didAuthVerifyHandler', () => {
    const validKid =
      'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH#z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH';

    describe('Input Validation', () => {
      it('should reject missing challenge_id', async () => {
        const c = createMockContext({ body: { proof: 'valid.jwt.token' } });
        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
      });

      it('should reject missing proof', async () => {
        const c = createMockContext({ body: { challenge_id: 'test-challenge' } });
        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
      });

      it('should reject empty challenge_id', async () => {
        const c = createMockContext({ body: { challenge_id: '', proof: 'valid.jwt.token' } });
        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
      });

      it('should reject whitespace-only proof', async () => {
        const c = createMockContext({ body: { challenge_id: 'test', proof: '   ' } });
        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
      });
    });

    describe('JWS Format Validation', () => {
      it('should reject invalid JWS format', async () => {
        const c = createMockContext({ body: { challenge_id: 'test', proof: 'not-a-jwt' } });
        vi.mocked(decodeProtectedHeader).mockImplementation(() => {
          throw new Error('Invalid format');
        });

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // AR_ERROR_CODES.VALIDATION_INVALID_VALUE returns generic message
        expect(data.error_description).toContain('invalid');
      });

      it('should reject JWS without kid header', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256' });

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD returns generic message
        expect(data.error_description).toContain('required field');
      });

      it('should reject kid that is not a DID URL', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256', kid: 'not-a-did-url' });

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // AR_ERROR_CODES.VALIDATION_INVALID_VALUE returns generic message
        expect(data.error_description).toContain('invalid');
      });
    });

    describe('Challenge Verification', () => {
      it('should reject expired or non-existent challenge', async () => {
        const c = createMockContext({
          body: { challenge_id: 'expired-challenge', proof: 'header.payload.sig' },
        });
        vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256', kid: validKid });
        mockChallengeStoreStub.consumeChallengeRpc.mockRejectedValue(
          new Error('Challenge not found')
        );

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('interaction_required');
        expect(data.error_description).toBeDefined();
      });

      it('should reject verification method not in allowed list', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        vi.mocked(decodeProtectedHeader).mockReturnValue({
          alg: 'ES256',
          kid: 'did:key:z6MkDifferentKey#key-1',
        });
        mockChallengeStoreStub.consumeChallengeRpc.mockResolvedValue({
          challenge: 'test-challenge',
          metadata: {
            did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            allowedVerificationMethods: [validKid],
            nonce: 'test-nonce',
          },
        });

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // AR_ERROR_CODES.VALIDATION_INVALID_VALUE returns generic message
        expect(data.error_description).toContain('invalid');
      });
    });

    describe('Signature Verification', () => {
      beforeEach(() => {
        vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256', kid: validKid });
        mockChallengeStoreStub.consumeChallengeRpc.mockResolvedValue({
          challenge: 'test-challenge',
          metadata: {
            did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            allowedVerificationMethods: [validKid],
            nonce: 'test-nonce',
          },
        });
        mockResolveDID.mockResolvedValue(sampleDIDDocument);
      });

      it('should return 500 when ISSUER_URL is not configured', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
          env: { ISSUER_URL: undefined },
        });
        vi.mocked(importJWK).mockResolvedValue({} as CryptoKey);

        const response = await didAuthVerifyHandler(c);

        // AR_ERROR_CODES.SERVER_INTERNAL_ERROR returns 500
        expect(response.status).toBe(500);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('server_error');
      });

      it('should reject when signature verification fails', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        vi.mocked(importJWK).mockResolvedValue({} as CryptoKey);
        vi.mocked(jwtVerify).mockRejectedValue(new Error('Signature verification failed'));

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        // Challenge consumption happens before signature verification,
        // so this returns interaction_required when signature fails
        expect(data.error).toBe('interaction_required');
      });

      it('should reject when issuer claim does not match DID', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        vi.mocked(importJWK).mockResolvedValue({} as CryptoKey);
        vi.mocked(jwtVerify).mockResolvedValue({
          payload: {
            iss: 'did:key:z6MkDifferentIssuer', // Wrong issuer
            nonce: 'test-nonce',
            aud: 'https://issuer.example.com',
          },
          protectedHeader: { alg: 'ES256' },
        } as never);

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // AR_ERROR_CODES returns generic message for security
        expect(data.error_description).toContain('invalid');
      });

      it('should reject when nonce does not match', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        vi.mocked(importJWK).mockResolvedValue({} as CryptoKey);
        vi.mocked(jwtVerify).mockResolvedValue({
          payload: {
            iss: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            nonce: 'wrong-nonce',
            aud: 'https://issuer.example.com',
          },
          protectedHeader: { alg: 'ES256' },
        } as never);

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // AR_ERROR_CODES returns generic message for security
        expect(data.error_description).toContain('invalid');
      });
    });

    describe('DID Linking Check', () => {
      beforeEach(() => {
        vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256', kid: validKid });
        mockChallengeStoreStub.consumeChallengeRpc.mockResolvedValue({
          challenge: 'test-challenge',
          metadata: {
            did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            allowedVerificationMethods: [validKid],
            nonce: 'test-nonce',
          },
        });
        mockResolveDID.mockResolvedValue(sampleDIDDocument);
        vi.mocked(importJWK).mockResolvedValue({} as CryptoKey);
        vi.mocked(jwtVerify).mockResolvedValue({
          payload: {
            iss: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            nonce: 'test-nonce',
            aud: 'https://issuer.example.com',
          },
          protectedHeader: { alg: 'ES256' },
        } as never);
      });

      it('should reject when DID is not linked to any account', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        mockLinkedIdentityRepo.findByProviderUser.mockResolvedValue(null);

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('interaction_required');
        expect(data.error_description).toContain('linking');
      });

      it('answers a DID without a lookup-directory route like a missing link row, not with a 500', async () => {
        const body = { challenge_id: 'test', proof: 'header.payload.sig' };
        mockLinkedIdentityRepo.findByProviderUser.mockResolvedValue(null);
        const missingRow = await didAuthVerifyHandler(createMockContext({ body }));

        mockResolveAccountDataContextByIdentifierFromHono.mockRejectedValue(
          new Error('account_data_route_not_found')
        );
        mockLinkedIdentityRepo.findByProviderUser.mockClear();
        mockPublishEvent.mockClear();
        const noRoute = await didAuthVerifyHandler(createMockContext({ body }));

        expect(noRoute.status).toBe(400);
        expect(noRoute.status).toBe(missingRow.status);
        expect(await noRoute.json()).toEqual(await missingRow.json());
        expect(mockResolveAccountDataContextByIdentifierFromHono).toHaveBeenLastCalledWith(
          expect.anything(),
          {
            indexKind: 'external_subject',
            identifier: {
              issuer: 'did',
              subject: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            },
          }
        );
        expect(mockLinkedIdentityRepo.findByProviderUser).not.toHaveBeenCalled();
        expect(mockPublishEvent).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            data: expect.objectContaining({ errorCode: 'identity_not_linked' }),
          })
        );
        expect(mockSessionStoreStub.createSessionRpc).not.toHaveBeenCalled();
      });

      it.each([
        ['1025 bytes', `did:web:${'a'.repeat(1025 - 'did:web:'.length)}`],
        ['1028 bytes in 348 characters', `did:web:${'\u3042'.repeat(340)}`],
        ['a control character', 'did:web:exa\u0007mple.com'],
      ])(
        'refuses a DID of %s, which the lookup directory cannot index, as an invalid DID before the challenge is consumed (not 500)',
        async (_label, bad) => {
          const badKid = `${bad}#key-1`;
          vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256', kid: badKid });
          mockChallengeStoreStub.consumeChallengeRpc.mockResolvedValue({
            challenge: 'test-challenge',
            metadata: { did: bad, allowedVerificationMethods: [badKid], nonce: 'test-nonce' },
          });
          mockResolveDID.mockResolvedValue({
            ...sampleDIDDocument,
            verificationMethod: [{ ...sampleDIDDocument.verificationMethod[0], id: badKid }],
          });
          vi.mocked(jwtVerify).mockResolvedValue({
            payload: { iss: bad, nonce: 'test-nonce', aud: 'https://issuer.example.com' },
            protectedHeader: { alg: 'ES256' },
          } as never);

          const response = await didAuthVerifyHandler(
            createMockContext({ body: { challenge_id: 'test', proof: 'header.payload.sig' } })
          );

          expect(response.status).toBe(400);
          expect(((await response.json()) as ApiResponse).error).toBe('invalid_request');
          expect(mockChallengeStoreStub.consumeChallengeRpc).not.toHaveBeenCalled();
          expect(mockResolveAccountDataContextByIdentifierFromHono).not.toHaveBeenCalled();
          expect(mockSessionStoreStub.createSessionRpc).not.toHaveBeenCalled();
        }
      );

      it('answers lookup_external_subject_value_invalid from the index lookup as not linked', async () => {
        mockResolveAccountDataContextByIdentifierFromHono.mockRejectedValue(
          new Error('lookup_external_subject_value_invalid')
        );

        const response = await didAuthVerifyHandler(
          createMockContext({ body: { challenge_id: 'test', proof: 'header.payload.sig' } })
        );

        expect(response.status).toBe(400);
        expect(((await response.json()) as ApiResponse).error).toBe('interaction_required');
      });

      it('still answers 500 for other lookup failures', async () => {
        mockResolveAccountDataContextByIdentifierFromHono.mockRejectedValue(
          new Error('account_data_lookup_unavailable')
        );

        const response = await didAuthVerifyHandler(
          createMockContext({ body: { challenge_id: 'test', proof: 'header.payload.sig' } })
        );

        expect(response.status).toBe(500);
        expect(mockSessionStoreStub.createSessionRpc).not.toHaveBeenCalled();
      });

      it('still answers 500 when the link row belongs to another account than the route', async () => {
        mockLinkedIdentityRepo.findByProviderUser.mockResolvedValue({
          user_id: 'someone-else',
          provider_id: 'did',
          provider_user_id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
        });

        const response = await didAuthVerifyHandler(
          createMockContext({ body: { challenge_id: 'test', proof: 'header.payload.sig' } })
        );

        expect(response.status).toBe(500);
        expect(mockSessionStoreStub.createSessionRpc).not.toHaveBeenCalled();
      });
    });

    describe('Session Creation', () => {
      beforeEach(() => {
        vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256', kid: validKid });
        mockChallengeStoreStub.consumeChallengeRpc.mockResolvedValue({
          challenge: 'test-challenge',
          metadata: {
            did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            allowedVerificationMethods: [validKid],
            nonce: 'test-nonce',
          },
        });
        mockResolveDID.mockResolvedValue(sampleDIDDocument);
        vi.mocked(importJWK).mockResolvedValue({} as CryptoKey);
        vi.mocked(jwtVerify).mockResolvedValue({
          payload: {
            iss: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            nonce: 'test-nonce',
            aud: 'https://issuer.example.com',
          },
          protectedHeader: { alg: 'ES256' },
        } as never);
        mockLinkedIdentityRepo.findByProviderUser.mockResolvedValue({
          user_id: 'linked-user-id',
          provider_id: 'did',
          provider_user_id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
        });
      });

      it('should create session on successful verification', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        mockSessionStoreStub.createSessionRpc.mockResolvedValue({ success: true });

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(200);
        expect(mockLinkedIdentityRepo.findByProviderUser).toHaveBeenCalledWith(
          'default',
          'did',
          'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH'
        );
        const data = (await response.json()) as ApiResponse;
        expect(data.session_id).toBe('mock-session-id');
        expect(data.user_id).toBe('linked-user-id');
        expect(data.expires_in).toBe(86400);
      });

      it('should include correct session metadata', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        mockSessionStoreStub.createSessionRpc.mockResolvedValue({ success: true });

        await didAuthVerifyHandler(c);

        expect(mockSessionStoreStub.createSessionRpc).toHaveBeenCalledWith(
          'mock-session-id',
          'linked-user-id',
          86400,
          expect.objectContaining({
            amr: ['did'],
            acr: 'urn:authrim:acr:did',
            did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            verification_method: validKid,
          }),
          'default',
          { kind: 'unchanged', path: 'did-auth:login' }
        );
      });
    });

    describe('Security: Replay Attack Prevention', () => {
      it('should reject reuse of consumed challenge', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256', kid: validKid });

        // First call consumes the challenge
        mockChallengeStoreStub.consumeChallengeRpc.mockResolvedValueOnce({
          challenge: 'test-challenge',
          metadata: {
            did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            allowedVerificationMethods: [validKid],
            nonce: 'test-nonce',
          },
        });

        // Second call should fail
        mockChallengeStoreStub.consumeChallengeRpc.mockRejectedValueOnce(
          new Error('Challenge not found')
        );

        // First request succeeds (setup remaining mocks)
        mockResolveDID.mockResolvedValue(sampleDIDDocument);
        vi.mocked(importJWK).mockResolvedValue({} as CryptoKey);
        vi.mocked(jwtVerify).mockResolvedValue({
          payload: {
            iss: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            nonce: 'test-nonce',
            aud: 'https://issuer.example.com',
          },
          protectedHeader: { alg: 'ES256' },
        } as never);
        mockLinkedIdentityRepo.findByProviderUser.mockResolvedValue({
          user_id: 'linked-user-id',
          provider_id: 'did',
          provider_user_id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
        });
        mockSessionStoreStub.createSessionRpc.mockResolvedValue({ success: true });

        const response1 = await didAuthVerifyHandler(c);
        expect(response1.status).toBe(200);

        // Second request with same challenge should fail
        const response2 = await didAuthVerifyHandler(c);
        expect(response2.status).toBe(400);
        const data = (await response2.json()) as ApiResponse;
        expect(data.error).toBe('interaction_required');
      });
    });

    describe('Security: DID Document Verification', () => {
      beforeEach(() => {
        vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256', kid: validKid });
        mockChallengeStoreStub.consumeChallengeRpc.mockResolvedValue({
          challenge: 'test-challenge',
          metadata: {
            did: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
            allowedVerificationMethods: [validKid],
            nonce: 'test-nonce',
          },
        });
      });

      it('should reject when DID resolution fails during verification', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        mockResolveDID.mockRejectedValue(new Error('DID resolution failed'));

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
      });

      it('should reject when verification method not found in DID document', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        mockResolveDID.mockResolvedValue({
          id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
          verificationMethod: [], // No verification methods
        });

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // Security: Generic error message to prevent DID key enumeration
        expect(data.error_description).toContain('invalid');
      });

      it('should reject when verification method has no public key', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        mockResolveDID.mockResolvedValue({
          id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
          verificationMethod: [
            {
              id: validKid,
              type: 'JsonWebKey2020',
              controller: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
              // No publicKeyJwk
            },
          ],
        });

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // Security: Generic error message to prevent DID key enumeration
        expect(data.error_description).toContain('invalid');
      });

      it('should reject when public key import fails', async () => {
        const c = createMockContext({
          body: { challenge_id: 'test', proof: 'header.payload.sig' },
        });
        mockResolveDID.mockResolvedValue(sampleDIDDocument);
        vi.mocked(importJWK).mockRejectedValue(new Error('Invalid key format'));

        const response = await didAuthVerifyHandler(c);

        expect(response.status).toBe(400);
        const data = (await response.json()) as ApiResponse;
        expect(data.error).toBe('invalid_request');
        // Security: Generic error message to prevent information leakage
        expect(data.error_description).toContain('invalid');
      });
    });
  });
  describe('the tenant login setting (authentication-methods.did.login_enabled)', () => {
    const SETTINGS_KEY = 'settings:tenant:default:authentication-methods';
    const did = 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH';
    const kid = `${did}#z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH`;

    function settingsEnv(get: (key: string) => Promise<string | null>): Partial<Env> {
      return { SETTINGS: { get: vi.fn(get) } as unknown as KVNamespace };
    }
    const documentWith = (settings: Record<string, unknown>) =>
      settingsEnv(async (key) => (key === SETTINGS_KEY ? JSON.stringify(settings) : null));

    // Everything the flow could do, so a refusal can be shown to have done none of it.
    function expectNothingDone() {
      expect(mockResolveDID).not.toHaveBeenCalled();
      expect(getChallengeStoreByDID).not.toHaveBeenCalled();
      expect(mockChallengeStoreStub.storeChallengeRpc).not.toHaveBeenCalled();
      expect(mockChallengeStoreStub.consumeChallengeRpc).not.toHaveBeenCalled();
      expect(mockResolveAccountDataContextByIdentifierFromHono).not.toHaveBeenCalled();
      expect(mockLinkedIdentityRepo.findByProviderUser).not.toHaveBeenCalled();
      expect(getSessionStoreForNewSession).not.toHaveBeenCalled();
      expect(mockSessionStoreStub.createSessionRpc).not.toHaveBeenCalled();
      expect(mockPublishEvent).not.toHaveBeenCalled();
      expect(mockCreateAuditLog).not.toHaveBeenCalled();
    }

    function armHappyPath() {
      mockResolveDID.mockResolvedValue(sampleDIDDocument);
      mockChallengeStoreStub.storeChallengeRpc.mockResolvedValue({ success: true });
      mockChallengeStoreStub.consumeChallengeRpc.mockResolvedValue({
        challenge: 'test-challenge',
        metadata: { did, allowedVerificationMethods: [kid], nonce: 'test-nonce' },
      });
      mockLinkedIdentityRepo.findByProviderUser.mockResolvedValue({
        user_id: 'linked-user-id',
        provider_id: 'did',
        provider_user_id: did,
      });
      vi.mocked(decodeProtectedHeader).mockReturnValue({ alg: 'ES256', kid });
      vi.mocked(importJWK).mockResolvedValue({} as CryptoKey);
      vi.mocked(jwtVerify).mockResolvedValue({
        payload: { iss: did, nonce: 'test-nonce', aud: 'https://issuer.example.com' },
        protectedHeader: { alg: 'ES256' },
      } as never);
    }

    const challengeBody = { did };
    const verifyBody = { challenge_id: 'test', proof: 'header.payload.sig' };

    describe.each([
      ['no document', settingsEnv(async () => null)],
      [
        'a document without the key',
        documentWith({ 'authentication-methods.passkey.enabled': true }),
      ],
      [
        'a document with other methods on',
        documentWith({
          'authentication-methods.passkey.login_enabled': true,
          'authentication-methods.email_otp.login_enabled': true,
          'authentication-methods.totp.login_enabled': true,
          'authentication-methods.guest.login_enabled': true,
        }),
      ],
      ['the string "true"', documentWith({ 'authentication-methods.did.login_enabled': 'true' })],
      [
        'the string " TRUE " (a damaged value is not a yes)',
        documentWith({ 'authentication-methods.did.login_enabled': ' TRUE ' }),
      ],
      ['an explicit false', documentWith({ 'authentication-methods.did.login_enabled': false })],
      ['the string "false"', documentWith({ 'authentication-methods.did.login_enabled': 'false' })],
      [
        'a value that is not a boolean',
        documentWith({ 'authentication-methods.did.login_enabled': 1 }),
      ],
      ['no SETTINGS binding', { SETTINGS: undefined } as Partial<Env>],
    ])('with DID login off (%s)', (_label, env) => {
      beforeEach(armHappyPath);

      it('refuses the challenge with 403 and does nothing', async () => {
        const response = await didAuthChallengeHandler(
          createMockContext({ body: challengeBody, env })
        );
        expect(response.status).toBe(403);
        expectNothingDone();
      });

      it('refuses the verification with 403 and does nothing', async () => {
        const response = await didAuthVerifyHandler(createMockContext({ body: verifyBody, env }));
        expect(response.status).toBe(403);
        expectNothingDone();
      });

      it('answers the same whatever the DID or its link to an account', async () => {
        mockLinkedIdentityRepo.findByProviderUser.mockResolvedValue(null);
        mockResolveDID.mockRejectedValue(new Error('unresolvable'));
        const linked = await didAuthChallengeHandler(
          createMockContext({ body: challengeBody, env })
        );
        const other = await didAuthChallengeHandler(
          createMockContext({ body: { did: 'did:web:never-linked.example' }, env })
        );
        const malformed = await didAuthChallengeHandler(
          createMockContext({ body: { did: 'not-a-did' }, env })
        );
        expect([linked.status, other.status, malformed.status]).toEqual([403, 403, 403]);
        expect(await other.json()).toEqual(await linked.json());
        expectNothingDone();
      });
    });

    describe.each([
      ['not JSON', '{not json'],
      ['an empty string', ''],
      ['an array', '[]'],
    ])('with settings that cannot be understood (%s)', (_label, raw) => {
      const env = settingsEnv(async (key) => (key === SETTINGS_KEY ? raw : null));
      beforeEach(armHappyPath);

      it('refuses the challenge with 503 and does nothing', async () => {
        const response = await didAuthChallengeHandler(
          createMockContext({ body: challengeBody, env })
        );
        expect(response.status).toBe(503);
        expectNothingDone();
      });

      it('refuses the verification with 503 and does not consume the challenge', async () => {
        const response = await didAuthVerifyHandler(createMockContext({ body: verifyBody, env }));
        expect(response.status).toBe(503);
        expectNothingDone();
      });
    });

    describe('with settings that cannot be read (KV down)', () => {
      const env = settingsEnv(async () => {
        throw new Error('KV unavailable');
      });
      beforeEach(armHappyPath);

      it('refuses the challenge with 503 and does nothing', async () => {
        const response = await didAuthChallengeHandler(
          createMockContext({ body: challengeBody, env })
        );
        expect(response.status).toBe(503);
        expectNothingDone();
      });

      it('refuses the verification with 503 without burning the challenge', async () => {
        const response = await didAuthVerifyHandler(createMockContext({ body: verifyBody, env }));
        expect(response.status).toBe(503);
        expect(mockChallengeStoreStub.consumeChallengeRpc).not.toHaveBeenCalled();
        expectNothingDone();
      });
    });

    describe.each([['true', documentWith({ 'authentication-methods.did.login_enabled': true })]])(
      'with DID login on (%s)',
      (_label, env) => {
        beforeEach(armHappyPath);

        it('issues a challenge as before', async () => {
          const response = await didAuthChallengeHandler(
            createMockContext({ body: challengeBody, env })
          );
          expect(response.status).toBe(200);
          expect(mockResolveDID).toHaveBeenCalledWith(did);
          expect(mockChallengeStoreStub.storeChallengeRpc).toHaveBeenCalledTimes(1);
        });

        it('opens a session as before', async () => {
          const response = await didAuthVerifyHandler(createMockContext({ body: verifyBody, env }));
          expect(response.status).toBe(200);
          const data: ApiResponse = await response.json();
          expect(data.session_id).toBe('mock-session-id');
          expect(mockChallengeStoreStub.consumeChallengeRpc).toHaveBeenCalledTimes(1);
          expect(mockSessionStoreStub.createSessionRpc).toHaveBeenCalledTimes(1);
        });
      }
    );

    it('does not depend on the other methods being off: only the DID key turns it on', async () => {
      armHappyPath();
      const env = documentWith({
        'authentication-methods.did.login_enabled': true,
        'authentication-methods.passkey.login_enabled': false,
        'authentication-methods.email_otp.login_enabled': false,
      });
      const response = await didAuthChallengeHandler(
        createMockContext({ body: challengeBody, env })
      );
      expect(response.status).toBe(200);
    });
  });
});
