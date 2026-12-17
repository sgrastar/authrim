/**
 * Internal Token Introspection Tests
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { introspectToken, resolveIntrospectedAccountUserId } from '../token-introspection';
import { createAccessToken } from '../jwt';
import { calculateAccessTokenHash } from '../dpop';
import { SignJWT, generateKeyPair, exportJWK, calculateJwkThumbprint, base64url } from 'jose';
import type { Env } from '../../types/env';

const TEST_TENANT_ID = 'tenant_test';

const securityRegressionIt =
  process.env.AUTHRIM_SECURITY_REGRESSION_SUITE === 'true' ? it : it.skip;

describe('Token Introspection Utility', () => {
  let mockEnv: Env;
  let privateKey: CryptoKey;
  let publicKey: CryptoKey;

  beforeAll(async () => {
    // Generate test key pair
    const keyPair = await generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    publicKey = keyPair.publicKey;

    const publicJWK = await exportJWK(publicKey);

    // Create mock KV namespace with get method
    const mockKV = {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
      list: async () => ({ keys: [], cursor: undefined, list_complete: true }),
    } as unknown as KVNamespace;

    mockEnv = {
      ISSUER_URL: 'https://test.example.com',
      PUBLIC_JWK_JSON: JSON.stringify(publicJWK),
      KEY_ID: 'test-key',
      ACCESS_TOKEN_EXPIRY: '3600',
      AUTH_CODE_EXPIRY: '600',
      STATE_EXPIRY: '600',
      NONCE_EXPIRY: '600',
      REFRESH_TOKEN_EXPIRY: '2592000',
      NONCE_STORE: mockKV,
      REVOKED_TOKENS: mockKV,
    } as Env;
  });

  describe('Valid Bearer Token', () => {
    it('should return valid result for valid Bearer token', async () => {
      // Create test access token
      const claims = {
        iss: mockEnv.ISSUER_URL,
        sub: 'user123',
        aud: mockEnv.ISSUER_URL,
        scope: 'openid profile',
        client_id: 'test-client',
      };

      const tokenResult = await createAccessToken(claims, privateKey, mockEnv.KEY_ID!, 3600);

      const headers = new Headers();
      headers.set('Authorization', `Bearer ${tokenResult.token}`);

      const result = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });

      expect(result.valid).toBe(true);
      expect(result.claims).toBeDefined();
      expect(result.claims?.sub).toBe('user123');
      expect(result.claims?.scope).toBe('openid profile');
      expect(result.error).toBeUndefined();
    });

    it('validates a resource-indicated token against an explicit protected-resource audience', async () => {
      const resourceAudience = 'https://test.example.com/api/protected/fapi-resource';
      const tokenResult = await createAccessToken(
        {
          iss: mockEnv.ISSUER_URL,
          sub: 'client:test-client',
          aud: resourceAudience,
          scope: 'fapi',
          client_id: 'test-client',
        },
        privateKey,
        mockEnv.KEY_ID!,
        3600
      );
      const headers = new Headers({ Authorization: `Bearer ${tokenResult.token}` });

      const accepted = await introspectToken({
        method: 'GET',
        url: resourceAudience,
        headers,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
        audience: resourceAudience,
      });
      expect(accepted.valid).toBe(true);

      const rejectedWithoutResourceAudience = await introspectToken({
        method: 'GET',
        url: resourceAudience,
        headers,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });
      expect(rejectedWithoutResourceAudience.valid).toBe(false);
      expect(rejectedWithoutResourceAudience.error?.error).toBe('invalid_token');
    });

    it('requires the Cloudflare-presented certificate for an mTLS-bound Bearer token', async () => {
      const certificateBytes = new TextEncoder().encode('resource-client-certificate');
      const certificate = btoa(String.fromCharCode(...certificateBytes));
      const thumbprint = base64url.encode(
        new Uint8Array(await crypto.subtle.digest('SHA-256', certificateBytes))
      );
      const tokenResult = await createAccessToken(
        {
          iss: mockEnv.ISSUER_URL,
          sub: 'user123',
          aud: mockEnv.ISSUER_URL,
          scope: 'openid',
          client_id: 'test-client',
          cnf: { 'x5t#S256': thumbprint },
        },
        privateKey,
        mockEnv.KEY_ID!,
        3600
      );
      const rawRequest = new Request('https://test.example.com/userinfo', {
        headers: {
          Authorization: `Bearer ${tokenResult.token}`,
          'Client-Cert': ':c3Bvb2ZlZA==:',
        },
      });
      Object.defineProperty(rawRequest, 'cf', {
        value: {
          tlsClientAuth: {
            certPresented: '1',
            certRFC9440: `:${certificate}:`,
            certRFC9440TooLarge: '0',
          },
        },
      });

      const accepted = await introspectToken({
        method: 'GET',
        url: rawRequest.url,
        headers: rawRequest.headers,
        rawRequest,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });
      expect(accepted.valid).toBe(true);

      const spoofOnlyRequest = new Request(rawRequest.url, { headers: rawRequest.headers });
      const rejected = await introspectToken({
        method: 'GET',
        url: spoofOnlyRequest.url,
        headers: spoofOnlyRequest.headers,
        rawRequest: spoofOnlyRequest,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });
      expect(rejected.valid).toBe(false);
      expect(rejected.error?.error).toBe('invalid_token');
    });

    it('should return error for missing Authorization header', async () => {
      const headers = new Headers();

      const result = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });

      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.error?.error).toBe('invalid_request');
      expect(result.error?.error_description).toContain('Missing Authorization header');
      expect(result.error?.statusCode).toBe(401);
    });

    it('should return error for invalid Authorization header format', async () => {
      const headers = new Headers();
      headers.set('Authorization', 'InvalidFormat');

      const result = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });

      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.error?.error).toBe('invalid_request');
      expect(result.error?.statusCode).toBe(401);
    });

    it('should return error for expired token', async () => {
      // Create expired token
      const expiredToken = await new SignJWT({
        iss: mockEnv.ISSUER_URL,
        sub: 'user123',
        aud: mockEnv.ISSUER_URL,
        scope: 'openid',
        client_id: 'test-client',
        token_use: 'access',
        jti: 'test-jti',
        iat: Math.floor(Date.now() / 1000) - 7200,
        exp: Math.floor(Date.now() / 1000) - 3600, // Expired 1 hour ago
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: mockEnv.KEY_ID })
        .sign(privateKey);

      const headers = new Headers();
      headers.set('Authorization', `Bearer ${expiredToken}`);

      const result = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });

      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.error?.error).toBe('invalid_token');
      expect(result.error?.wwwAuthenticate).toContain('Bearer');
    });
  });

  describe('DPoP Token Validation', () => {
    it('requires both proofs for an access token bound to DPoP and mTLS', async () => {
      const dpopKeys = await generateKeyPair('ES256');
      const publicJwk = await exportJWK(dpopKeys.publicKey);
      const jkt = await calculateJwkThumbprint(publicJwk);
      const certificateBytes = new TextEncoder().encode('dual-bound-certificate');
      const certificate = btoa(String.fromCharCode(...certificateBytes));
      const thumbprint = base64url.encode(
        new Uint8Array(await crypto.subtle.digest('SHA-256', certificateBytes))
      );
      const token = (
        await createAccessToken(
          {
            iss: mockEnv.ISSUER_URL,
            sub: 'user123',
            aud: mockEnv.ISSUER_URL,
            scope: 'openid',
            client_id: 'test-client',
            cnf: { jkt, 'x5t#S256': thumbprint },
          },
          privateKey,
          mockEnv.KEY_ID!,
          3600
        )
      ).token;
      const env = {
        ...mockEnv,
        AUTH_RUNTIME_PORTS: {
          replayGuard: { record: async () => 'recorded' },
          // With ports the revocation state is required; this token is not revoked.
          tokenRevocation: { isRevoked: async () => false },
        },
      } as unknown as Env;
      const makeRequest = async (jti: string, cert: string | undefined) => {
        const proof = await new SignJWT({
          jti,
          htm: 'GET',
          htu: 'https://test.example.com/userinfo',
          iat: Math.floor(Date.now() / 1000),
          ath: await calculateAccessTokenHash(token),
        })
          .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk })
          .sign(dpopKeys.privateKey);
        const rawRequest = new Request('https://test.example.com/userinfo', {
          headers: { Authorization: `DPoP ${token}`, DPoP: proof },
        });
        if (cert)
          Object.defineProperty(rawRequest, 'cf', {
            value: {
              tlsClientAuth: {
                certPresented: '1',
                certRFC9440: `:${cert}:`,
                certRFC9440TooLarge: '0',
              },
            },
          });
        return introspectToken({
          method: 'GET',
          url: rawRequest.url,
          headers: rawRequest.headers,
          rawRequest,
          env,
          tenantId: TEST_TENANT_ID,
        });
      };

      expect((await makeRequest('dual-missing', undefined)).error?.error).toBe('invalid_token');
      expect((await makeRequest('dual-wrong', btoa('wrong-certificate'))).error?.error).toBe(
        'invalid_token'
      );
      expect((await makeRequest('dual-correct', certificate)).valid).toBe(true);
    });
    it('answers 503 when the DPoP replay store is unavailable, 401 for a replayed proof', async () => {
      const dpopKeys = await generateKeyPair('ES256');
      const publicJwk = await exportJWK(dpopKeys.publicKey);
      const jkt = await calculateJwkThumbprint(publicJwk);
      const token = (
        await createAccessToken(
          {
            iss: mockEnv.ISSUER_URL,
            sub: 'user123',
            aud: mockEnv.ISSUER_URL,
            scope: 'openid',
            client_id: 'test-client',
            cnf: { jkt },
          },
          privateKey,
          mockEnv.KEY_ID!,
          3600
        )
      ).token;
      const introspectWith = async (record: () => Promise<string>) => {
        const proof = await new SignJWT({
          jti: `jti-${Math.random()}`,
          htm: 'GET',
          htu: 'https://test.example.com/userinfo',
          iat: Math.floor(Date.now() / 1000),
          ath: await calculateAccessTokenHash(token),
        })
          .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk })
          .sign(dpopKeys.privateKey);
        const rawRequest = new Request('https://test.example.com/userinfo', {
          headers: { Authorization: `DPoP ${token}`, DPoP: proof },
        });
        return introspectToken({
          method: 'GET',
          url: rawRequest.url,
          headers: rawRequest.headers,
          rawRequest,
          env: {
            ...mockEnv,
            AUTH_RUNTIME_PORTS: { replayGuard: { record } },
          } as unknown as Env,
          tenantId: TEST_TENANT_ID,
        });
      };

      const unavailable = await introspectWith(async () => {
        throw new Error('replay store down');
      });
      expect(unavailable.valid).toBe(false);
      expect(unavailable.error?.statusCode).toBe(503);

      const replayed = await introspectWith(async () => 'replayed');
      expect(replayed.valid).toBe(false);
      expect(replayed.error?.statusCode).toBe(401);
    });

    it('should return error when DPoP token is used without DPoP proof', async () => {
      const claims = {
        iss: mockEnv.ISSUER_URL,
        sub: 'user123',
        aud: mockEnv.ISSUER_URL,
        scope: 'openid profile',
        client_id: 'test-client',
      };

      const tokenResult = await createAccessToken(claims, privateKey, mockEnv.KEY_ID!, 3600);

      const headers = new Headers();
      headers.set('Authorization', `DPoP ${tokenResult.token}`);
      // No DPoP header provided

      const result = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });

      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.error?.error).toBe('invalid_dpop_proof');
      expect(result.error?.wwwAuthenticate).toContain('DPoP');
    });

    it('should return error when Bearer token has cnf claim (DPoP-bound)', async () => {
      // Create DPoP-bound token
      const dpopBoundToken = await new SignJWT({
        iss: mockEnv.ISSUER_URL,
        sub: 'user123',
        aud: mockEnv.ISSUER_URL,
        scope: 'openid',
        client_id: 'test-client',
        token_use: 'access',
        jti: 'test-jti',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
        cnf: { jkt: 'test-thumbprint' }, // DPoP binding
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: mockEnv.KEY_ID })
        .sign(privateKey);

      const headers = new Headers();
      headers.set('Authorization', `Bearer ${dpopBoundToken}`);

      const result = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });

      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.error?.error).toBe('invalid_token');
      expect(result.error?.error_description).toContain('DPoP-bound');
    });
  });

  describe('Error Response Building', () => {
    it('should build RFC 6750-compliant error response for Bearer token', async () => {
      const headers = new Headers();
      headers.set('Authorization', 'Bearer invalid_token');

      const result = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });

      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.error?.wwwAuthenticate).toContain('Bearer');
      expect(result.error?.wwwAuthenticate).toContain('error="invalid_token"');
      expect(result.error?.statusCode).toBe(401);
    });

    it('should include appropriate status code for each error type', async () => {
      // Missing header - 401
      const result1 = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers: new Headers(),
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });
      expect(result1.error?.statusCode).toBe(401);

      // Invalid format - 401
      const headers2 = new Headers();
      headers2.set('Authorization', 'Invalid');
      const result2 = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers: headers2,
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });
      expect(result2.error?.statusCode).toBe(401);
    });
  });

  describe('Configuration Validation', () => {
    it('should return server error when PUBLIC_JWK_JSON is missing', async () => {
      const invalidEnv = { ...mockEnv, PUBLIC_JWK_JSON: undefined };

      const headers = new Headers();
      headers.set('Authorization', 'Bearer some_token');

      const result = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers,
        env: invalidEnv,
        tenantId: TEST_TENANT_ID,
      });

      expect(result.valid).toBe(false);
      expect(result.error?.error).toBe('server_error');
      expect(result.error?.statusCode).toBe(500);
    });

    describe('with KEY_RUNTIME_PORTS', () => {
      async function introspectWithPort(getPublicKeys: () => Promise<{ keys: unknown[] }>) {
        const tokenResult = await createAccessToken(
          {
            iss: mockEnv.ISSUER_URL,
            sub: 'user123',
            aud: mockEnv.ISSUER_URL,
            scope: 'openid',
            client_id: 'test-client',
          },
          privateKey,
          mockEnv.KEY_ID!,
          3600
        );
        // PUBLIC_JWK_JSON still holds the key that signed the token
        const env = {
          ...mockEnv,
          KEY_RUNTIME_PORTS: {
            getPublicKeys: async () => ({ ...(await getPublicKeys()), revision: '1', digest: 'd' }),
            getSigningKey: async () => null,
            getSecret: async () => null,
          },
        } as unknown as Env;
        return introspectToken({
          method: 'GET',
          url: 'https://test.example.com/userinfo',
          headers: new Headers({ Authorization: `Bearer ${tokenResult.token}` }),
          env,
          tenantId: TEST_TENANT_ID,
        });
      }

      it('verifies with the key the port holds', async () => {
        const jwk = { ...(await exportJWK(publicKey)), kid: mockEnv.KEY_ID, alg: 'RS256' };
        const result = await introspectWithPort(async () => ({ keys: [jwk] }));
        expect(result.valid).toBe(true);
      });

      it('refuses a token whose key the port no longer holds, although PUBLIC_JWK_JSON has it', async () => {
        const other = await generateKeyPair('RS256', { extractable: true });
        const otherJwk = { ...(await exportJWK(other.publicKey)), kid: 'other', alg: 'RS256' };
        for (const keys of [[otherJwk], []]) {
          const result = await introspectWithPort(async () => ({ keys }));
          expect(result.valid).toBe(false);
          expect(result.error?.error).toBe('invalid_token');
          expect(result.error?.statusCode).toBe(401);
        }
      });

      it('answers a server error when the port fails, without using PUBLIC_JWK_JSON', async () => {
        const result = await introspectWithPort(async () => Promise.reject(new Error('down')));
        expect(result.valid).toBe(false);
        expect(result.error?.error).toBe('server_error');
        expect(result.error?.statusCode).toBe(500);
      });
    });

    it('should return server error when ISSUER_URL is missing', async () => {
      const invalidEnv = { ...mockEnv, ISSUER_URL: undefined };

      const headers = new Headers();
      headers.set('Authorization', 'Bearer some_token');

      const result = await introspectToken({
        method: 'GET',
        url: 'https://test.example.com/userinfo',
        headers,
        env: invalidEnv as Env,
        tenantId: TEST_TENANT_ID,
      });

      expect(result.valid).toBe(false);
      expect(result.error?.error).toBe('server_error');
      expect(result.error?.statusCode).toBe(500);
    });

    it('should validate the default tenant with the naked-domain issuer when enabled', async () => {
      const multiTenantEnv = {
        ...mockEnv,
        BASE_DOMAIN: 'oidc.example.com',
        NAKED_DOMAIN_AS_ISSUER: 'true',
        PRIMARY_TENANT_ID: 'default',
      } as Env;

      const token = await new SignJWT({
        iss: 'https://oidc.example.com',
        sub: 'user123',
        aud: 'https://oidc.example.com',
        scope: 'openid',
        client_id: 'test-client',
        token_use: 'access',
        jti: 'test-jti',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: multiTenantEnv.KEY_ID })
        .sign(privateKey);

      const headers = new Headers();
      headers.set('Authorization', `Bearer ${token}`);
      headers.set('Host', 'oidc.example.com');

      const result = await introspectToken({
        method: 'GET',
        url: 'https://oidc.example.com/userinfo',
        headers,
        env: multiTenantEnv,
        tenantId: 'default',
      });

      expect(result.valid).toBe(true);
      expect(result.claims?.iss).toBe('https://oidc.example.com');
    });

    it('should validate non-primary tenants against their subdomain issuer', async () => {
      const multiTenantEnv = {
        ...mockEnv,
        BASE_DOMAIN: 'oidc.example.com',
        NAKED_DOMAIN_AS_ISSUER: 'true',
        PRIMARY_TENANT_ID: 'default',
      } as Env;

      const token = await new SignJWT({
        iss: 'https://acme.oidc.example.com',
        sub: 'user123',
        aud: 'https://acme.oidc.example.com',
        scope: 'openid',
        client_id: 'test-client',
        token_use: 'access',
        jti: 'test-jti',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: multiTenantEnv.KEY_ID })
        .sign(privateKey);

      const headers = new Headers();
      headers.set('Authorization', `Bearer ${token}`);
      headers.set('Host', 'acme.oidc.example.com');

      const result = await introspectToken({
        method: 'GET',
        url: 'https://acme.oidc.example.com/userinfo',
        headers,
        env: multiTenantEnv,
        tenantId: 'acme',
      });

      expect(result.valid).toBe(true);
      expect(result.claims?.iss).toBe('https://acme.oidc.example.com');
    });

    it('should validate issuer from request tenant instead of defaulting from an unresolved host', async () => {
      const multiTenantEnv = {
        ...mockEnv,
        BASE_DOMAIN: 'oidc.example.com',
        NAKED_DOMAIN_AS_ISSUER: 'true',
        PRIMARY_TENANT_ID: 'default',
      } as Env;

      const token = await new SignJWT({
        iss: 'https://acme.oidc.example.com',
        sub: 'user123',
        aud: 'https://acme.oidc.example.com',
        scope: 'openid',
        client_id: 'test-client',
        token_use: 'access',
        jti: 'test-jti',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: multiTenantEnv.KEY_ID })
        .sign(privateKey);

      const headers = new Headers();
      headers.set('Authorization', `Bearer ${token}`);
      headers.set('Host', 'api.internal.example.com');

      const result = await introspectToken({
        method: 'GET',
        url: 'https://api.internal.example.com/userinfo',
        headers,
        env: multiTenantEnv,
        tenantId: 'acme',
      });

      expect(result.valid).toBe(true);
      expect(result.claims?.iss).toBe('https://acme.oidc.example.com');
    });
  });

  describe('Subject that is not an account id', () => {
    async function introspect(token: string) {
      return introspectToken({
        method: 'GET',
        url: 'https://test.example.com/api/me',
        headers: new Headers({ Authorization: `Bearer ${token}` }),
        env: mockEnv,
        tenantId: TEST_TENANT_ID,
      });
    }

    async function signWithoutJti(claims: Record<string, unknown>) {
      return new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: mockEnv.KEY_ID! })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(privateKey);
    }

    securityRegressionIt(
      'rejects an exchanged token whose mapped sub carries a sealed reference',
      async () => {
        // The mapped sub equals another user's id; only the authorization server can open the
        // reference to the user the token is for.
        const { token } = await createAccessToken(
          {
            iss: mockEnv.ISSUER_URL,
            sub: 'user-2',
            aud: mockEnv.ISSUER_URL,
            scope: 'openid',
            client_id: 'test-client',
            authrim_subject_ref: 'sr1.iv.ciphertext',
          },
          privateKey,
          mockEnv.KEY_ID!,
          3600
        );

        const result = await introspect(token);
        expect(result.valid).toBe(false);
        expect(result.error?.error).toBe('invalid_token');
        expect(result.error?.statusCode).toBe(401);
      }
    );

    securityRegressionIt(
      'rejects an ID token that does not mark its sub as the user id',
      async () => {
        const token = await signWithoutJti({
          iss: mockEnv.ISSUER_URL,
          sub: 'user-2',
          aud: mockEnv.ISSUER_URL,
          authrim_consent_generation: 1,
        });

        const result = await introspect(token);
        expect(result.valid).toBe(false);
        expect(result.error?.error).toBe('invalid_token');
      }
    );

    it('keeps accepting an ID token that marks its sub as the user id', async () => {
      const token = await signWithoutJti({
        iss: mockEnv.ISSUER_URL,
        sub: 'user-1',
        aud: mockEnv.ISSUER_URL,
        authrim_subject_account: true,
      });

      const result = await introspect(token);
      expect(result.valid).toBe(true);
      expect(result.claims?.sub).toBe('user-1');
    });
  });
});

describe('resolveIntrospectedAccountUserId', () => {
  const valid = (claims: Record<string, unknown>, accountUserId?: string) => ({
    valid: true,
    claims,
    ...(accountUserId ? { accountUserId } : {}),
  });
  const token = { sub: 'user-1', token_use: 'access', jti: 'jti-1', client_id: 'app' };

  it('is the account the sealed reference opened, never the sub the app was given', () => {
    expect(
      resolveIntrospectedAccountUserId(
        valid({ ...token, sub: 'given-sub', authrim_subject_ref: 'sr1.a.b' }, 'user-real'),
        { subject_type: 'pairwise' }
      )
    ).toBe('user-real');
  });

  it('is the sub of a token without a reference (the user’s id)', () => {
    expect(resolveIntrospectedAccountUserId(valid(token), { subject_type: 'public' })).toBe(
      'user-1'
    );
  });

  it('refuses a token with no reference whose client could not be read (never trusted as the user’s id)', () => {
    expect(resolveIntrospectedAccountUserId(valid(token), null)).toBeNull();
    expect(resolveIntrospectedAccountUserId(valid(token))).toBeNull();
  });

  it.each([
    ['access', 'access'],
    ['refresh', 'refresh'],
    ['no token_use (an older token)', undefined],
  ])('refuses a pairwise app’s %s token with no reference', (_name, tokenUse) => {
    expect(
      resolveIntrospectedAccountUserId(valid({ ...token, token_use: tokenUse }), {
        subject_type: 'pairwise',
      })
    ).toBeNull();
  });

  it('is none for a token that is not valid or has no sub', () => {
    expect(resolveIntrospectedAccountUserId({ valid: false }, null)).toBeNull();
    expect(resolveIntrospectedAccountUserId(valid({ ...token, sub: '' }), null)).toBeNull();
  });
});
