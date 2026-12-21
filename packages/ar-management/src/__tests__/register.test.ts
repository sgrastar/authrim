/**
 * Tests for Dynamic Client Registration Handler
 * https://openid.net/specs/openid-connect-registration-1_0.html
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CanonicalRuntimeUserStore } from '@authrim/ar-lib-core';
import type { Env } from '@authrim/ar-lib-core/types/env';
import { DatabaseSync, type SQLInputValue } from './test-sqlite';

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    buildIssuerUrl: (env: Partial<Env>, tenantId?: string) => {
      if (env.BASE_DOMAIN) {
        const resolvedTenantId = tenantId || env.DEFAULT_TENANT_ID || 'default';
        const primaryTenantId = env.PRIMARY_TENANT_ID || env.DEFAULT_TENANT_ID || 'default';
        if (env.NAKED_DOMAIN_AS_ISSUER === 'true' && resolvedTenantId === primaryTenantId) {
          return `https://${env.BASE_DOMAIN}`;
        }
        return `https://${resolvedTenantId}.${env.BASE_DOMAIN}`;
      }
      return env.ISSUER_URL || '';
    },
  };
});

// Mock crypto utils to handle ESM barrel export resolution issues in Vitest
vi.mock('@authrim/ar-lib-core/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core/utils/crypto')>();
  return {
    ...actual,
    hashClientSecret: vi.fn(async (secret: string) => {
      const encoder = new TextEncoder();
      const data = encoder.encode(secret);
      const hashBuffer = await (globalThis as unknown as { crypto: Crypto }).crypto.subtle.digest(
        'SHA-256',
        data
      );
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
    }),
  };
});

vi.mock('../tenant-alias-directory', () => ({
  resolveTenantDiscoveryAliasDirectoryInput: vi.fn(async (_env, input) => ({
    ...input,
    routeProjection: {},
  })),
  prepareTenantDiscoveryAliasDirectory: vi.fn(async () => undefined),
  activateTenantDiscoveryAliasDirectory: vi.fn(async () => undefined),
  ensureActiveTenantDiscoveryAliasDirectory: vi.fn(async () => undefined),
}));

import { adminAgentRegisterHandler, registerHandler } from '../register';

// Helper to create mock D1Database
function createMockDB() {
  const mockStatement = {
    bind: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue(null),
    all: vi.fn().mockResolvedValue({ results: [] }),
    run: vi.fn().mockResolvedValue({ success: true }),
  };

  return {
    prepare: vi.fn().mockReturnValue(mockStatement),
    batch: vi.fn(async (statements: D1PreparedStatement[]) =>
      statements.map(() => ({
        success: true,
        meta: { changes: 1 },
      }))
    ),
    _mockStatement: mockStatement,
  } as unknown as D1Database & { _mockStatement: typeof mockStatement };
}

// Type for dynamic client registration response
type RegistrationResponse = Record<string, unknown>;

// Mock environment factory (partial - only what's needed for these tests)
function createMockEnv(options?: { db?: D1Database }): Env {
  return {
    ISSUER_URL: 'https://id.example.com',
    ACCESS_TOKEN_EXPIRY: '3600',
    AUTH_CODE_EXPIRY: '120',
    STATE_EXPIRY: '300',
    NONCE_EXPIRY: '300',
    REFRESH_TOKEN_EXPIRY: '2592000',
    HTTPS_REDIRECT_ONLY: 'false',
    PRIVATE_KEY_PEM: 'mock-private-key',
    PUBLIC_JWK_JSON: '{"kty":"RSA"}',
    KEY_ID: 'test-key-id',
    DCR_ENABLED: 'true', // Enable DCR for tests
    STATE_STORE: {} as KVNamespace,
    NONCE_STORE: {} as KVNamespace,
    CLIENTS_CACHE: {} as KVNamespace,
    DB: options?.db ?? createMockDB(),
    PUBLIC_ASSETS: {} as R2Bucket,
    KEY_MANAGER: {} as unknown as Env['KEY_MANAGER'],
    SESSION_STORE: {} as unknown as Env['SESSION_STORE'],
    AUTH_CODE_STORE: {} as unknown as Env['AUTH_CODE_STORE'],
    REFRESH_TOKEN_ROTATOR: {} as unknown as Env['REFRESH_TOKEN_ROTATOR'],
    CHALLENGE_STORE: {} as DurableObjectNamespace,
    RATE_LIMITER: {} as unknown as Env['RATE_LIMITER'],
    USER_CODE_RATE_LIMITER: {} as DurableObjectNamespace,
    PAR_REQUEST_STORE: {} as unknown as Env['PAR_REQUEST_STORE'],
    DPOP_JTI_STORE: {} as DurableObjectNamespace,
    TOKEN_REVOCATION_STORE: {} as DurableObjectNamespace,
    DEVICE_CODE_STORE: {} as DurableObjectNamespace,
    CIBA_REQUEST_STORE: {} as DurableObjectNamespace,
  } as unknown as Env;
}

// Default mock environment (re-created in beforeEach)
let mockEnv: Env;

// Mock KV storage
const mockKVStore = new Map<string, string>();

// Mock KV namespace with get, put, delete
const createMockKV = (): KVNamespace => {
  return {
    get: async (key: string) => mockKVStore.get(key) || null,
    put: async (key: string, value: string) => {
      mockKVStore.set(key, value);
    },
    delete: async (key: string) => {
      mockKVStore.delete(key);
    },
  } as unknown as KVNamespace;
};

function getLastBindArgs(env: Env): unknown[] {
  const db = env.DB as unknown as ReturnType<typeof createMockDB>;
  const calls = db._mockStatement.bind.mock.calls;
  return calls[calls.length - 1] ?? [];
}

function getOauthClientInsertPlaceholderCount(env: Env): number {
  const db = env.DB as unknown as ReturnType<typeof createMockDB>;
  const call = vi
    .mocked(db.prepare)
    .mock.calls.find(([sql]) => String(sql).includes('INSERT INTO oauth_clients'));
  return (String(call?.[0] ?? '').match(/\?/g) ?? []).length;
}

function attachTenantContexts(
  c: { env: Env; set(key: string, value: unknown): void },
  tenantId: string
) {
  c.set('tenantId', tenantId);
  c.set('tenantMetadataContext', {
    tenantId,
    coreDb: c.env.DB,
  });
  c.set('accountDataContext', {
    tenantId,
    accountId: 'test-account',
    coreDb: c.env.DB,
    piiDb: c.env.DB,
  });
}

describe('Dynamic Client Registration Handler', () => {
  let app: Hono<{ Bindings: Env }>;

  beforeEach(() => {
    // Reset mocks
    vi.clearAllMocks();
    mockKVStore.clear();

    // Create fresh mock environment with working DB
    mockEnv = createMockEnv();

    // Create fresh app instance
    app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      attachTenantContexts(c as never, 'default');
      await next();
    });
    app.post('/register', registerHandler);
    app.post('/oauth/admin-agent/register', adminAgentRegisterHandler);

    // Setup mock KV namespaces
    mockEnv.CLIENTS_CACHE = createMockKV();
  });

  describe('pairwise subject type (OIDC Core 8.1)', () => {
    const register = (body: Record<string, unknown>) =>
      app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        mockEnv
      );

    it.each([
      [
        'redirect URIs on several hosts without a sector_identifier_uri',
        {
          redirect_uris: ['https://a.example/cb', 'https://b.example/cb'],
          subject_type: 'pairwise',
        },
      ],
      [
        'a sector_identifier_uri that is not HTTPS',
        {
          redirect_uris: ['https://a.example/cb'],
          subject_type: 'pairwise',
          sector_identifier_uri: 'http://a.example/sector.json',
        },
      ],
    ])('rejects %s', async (_name, body) => {
      const res = await register(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' });
    });

    it('does not count the port as another host', async () => {
      const res = await register({
        redirect_uris: ['https://a.example/cb', 'https://a.example:8443/cb'],
        subject_type: 'pairwise',
      });
      expect(res.status).toBe(201);
    });

    it('rejects privileged customer_profile:write scope in open dynamic client registration', async () => {
      const res = await register({
        redirect_uris: ['https://a.example/cb'],
        scope: 'openid profile customer_profile:write',
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' });
    });
  });

  describe('Successful Registration', () => {
    it('does not create a browser test user for certification client credentials registration', async () => {
      const syncUser = vi.spyOn(CanonicalRuntimeUserStore.prototype, 'syncUser');
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['https://www.certification.openid.net/test/a/client/callback'],
            grant_types: ['client_credentials'],
            response_types: ['code'],
            token_endpoint_auth_method: 'private_key_jwt',
            client_credentials_allowed: true,
            scope: 'fapi',
            jwks: {
              keys: [
                {
                  kty: 'EC',
                  crv: 'P-256',
                  x: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  y: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                  use: 'sig',
                  alg: 'ES256',
                  kid: 'test',
                },
              ],
            },
          }),
        },
        mockEnv
      );

      const responseBody = await res.json();
      expect(res.status, JSON.stringify(responseBody)).toBe(201);
      expect(syncUser).not.toHaveBeenCalled();
    });

    it('registers a certification authorization code client without creating a user', async () => {
      // The Login UI signs the Suite's tester in as a normal user; registration must not need the
      // account data context that writing a user requires.
      const syncUser = vi.spyOn(CanonicalRuntimeUserStore.prototype, 'syncUser');
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_name: 'OIDF Conformance Test',
            redirect_uris: [
              'https://www.certification.openid.net/test/a/authrim-basic-op/callback',
            ],
            grant_types: ['authorization_code'],
            response_types: ['code'],
            token_endpoint_auth_method: 'client_secret_basic',
            contacts: ['certification@oidf.org'],
          }),
        },
        mockEnv
      );

      const responseBody = await res.json();
      expect(res.status, JSON.stringify(responseBody)).toBe(201);
      expect(syncUser).not.toHaveBeenCalled();
    });

    describe('certification client registered without scope', () => {
      const registerCertificationClient = () =>
        app.request(
          '/register',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              redirect_uris: [
                'https://www.certification.openid.net/test/a/authrim-basic-op/callback',
              ],
              grant_types: ['authorization_code'],
              response_types: ['code'],
              token_endpoint_auth_method: 'client_secret_basic',
            }),
          },
          mockEnv
        );

      it('gets the standard scopes in conformance mode', async () => {
        mockEnv.ENABLE_CONFORMANCE_MODE = 'true';
        const res = await registerCertificationClient();
        const body = (await res.json()) as { scope?: string };
        expect(res.status, JSON.stringify(body)).toBe(201);
        expect(body.scope).toBe('openid profile email address phone offline_access');
      });

      it('gets no scope implicitly outside conformance mode', async () => {
        mockEnv.ENABLE_CONFORMANCE_MODE = 'false';
        const res = await registerCertificationClient();
        const body = (await res.json()) as { scope?: string };
        expect(res.status, JSON.stringify(body)).toBe(201);
        expect(body.scope).toBeUndefined();
      });
    });

    it('registers a restricted Agent client under a tenant that signs ID tokens with PS256', async () => {
      mockEnv.SETTINGS = createMockKV();
      await mockEnv.SETTINGS.put(
        'settings:tenant:default:oauth',
        JSON.stringify({ 'oauth.id_token_signing_alg': 'PS256' })
      );

      const res = await app.request(
        '/oauth/admin-agent/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['http://127.0.0.1:57939/callback/session'],
            client_name: 'Codex',
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
          }),
        },
        { ...mockEnv, ENABLE_AGENT_MCP: 'true' } as Env
      );

      expect(res.status).toBe(201);
      await expect(res.json()).resolves.toMatchObject({ id_token_signed_response_alg: 'PS256' });
    });

    it('registers a restricted Agent public client without an initial access token', async () => {
      const res = await app.request(
        '/oauth/admin-agent/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['http://127.0.0.1:57939/callback/session'],
            client_name: 'Codex',
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
          }),
        },
        { ...mockEnv, ENABLE_AGENT_MCP: 'true' } as Env
      );

      expect(res.status).toBe(201);
      const json = (await res.json()) as RegistrationResponse;
      expect(json.token_endpoint_auth_method).toBe('none');
      expect(json.require_pkce).toBe(true);
      expect(json.scope).toBe('agent:read agent:user-data:read agent:write');
      expect(json.client_secret).toBeUndefined();
      expect(json.client_secret_expires_at).toBeUndefined();
      expect(json.registration_access_token).toBeUndefined();
      expect(json.registration_client_uri).toBeUndefined();
      expect(json.redirect_uris).toEqual(['http://127.0.0.1:57939/callback/session']);
      const stored = getLastBindArgs({ ...mockEnv, ENABLE_AGENT_MCP: 'true' } as Env);
      expect(stored).toHaveLength(72);
      expect(getOauthClientInsertPlaceholderCount(mockEnv)).toBe(stored.length);
      expect(stored[55]).toBeNull();
      expect(stored[65]).toBe('restricted_dcr');
      expect(stored[66]).toEqual(expect.any(Number));
      // Provisional unauthenticated TTL is 15 minutes (<= 16 minutes from now), not 30 days.
      expect(Number(stored[66]) - Date.now()).toBeLessThanOrEqual(16 * 60 * 1000);
      expect(Number(stored[66]) - Date.now()).toBeGreaterThan(10 * 60 * 1000);
      expect(stored[67]).toBeNull();
      expect(stored[68]).toBe(0);
      expect(stored[69]).toBe('default');
    });

    it('expires old restricted_dcr slots using enabled = 0 and registers against the real oauth_clients SQLite DDL', async () => {
      const migrationSql = readFileSync(
        resolve(__dirname, '../../../../migrations/core/d1/008_consolidate_core_schema.sql'),
        'utf8'
      );
      const createTableSql = /CREATE TABLE oauth_clients \([\s\S]*?\n\);/u.exec(migrationSql)?.[0];
      const slotIndexSql =
        /CREATE UNIQUE INDEX idx_oauth_clients_agent_access_registration_slot[\s\S]*?;/u.exec(
          migrationSql
        )?.[0];
      if (!createTableSql || !slotIndexSql) {
        throw new Error('Missing oauth_clients DDL in consolidated core schema');
      }

      const sqlite = new DatabaseSync(':memory:');
      sqlite.exec('PRAGMA foreign_keys = ON;');
      sqlite.exec(createTableSql);
      sqlite.exec(slotIndexSql);

      // Seed an expired restricted_dcr client occupying slot 0 so the expiry UPDATE actually mutates a row.
      const now = Date.now();
      sqlite
        .prepare(
          `INSERT INTO oauth_clients (
            client_id, client_name, redirect_uris, grant_types, response_types,
            token_endpoint_auth_method, created_at, updated_at, tenant_id,
            agent_access_registration_mode, agent_access_expires_at, agent_access_registration_slot, enabled
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'restricted_dcr', ?, 0, 1)`
        )
        .run(
          'expired-agent-client',
          'Expired Agent',
          JSON.stringify(['http://127.0.0.1:41111/callback']),
          JSON.stringify(['authorization_code', 'refresh_token']),
          JSON.stringify(['code']),
          'none',
          now - 3_600_000,
          now - 3_600_000,
          'default',
          now - 1_000
        );

      const normalizeParam = (value: unknown): SQLInputValue => {
        if (
          value === null ||
          typeof value === 'number' ||
          typeof value === 'bigint' ||
          typeof value === 'string' ||
          value instanceof Uint8Array
        ) {
          return value;
        }
        if (value === undefined) return null;
        if (typeof value === 'boolean') return value ? 1 : 0;
        return JSON.stringify(value);
      };

      const realD1 = {
        prepare: (sql: string) => {
          let bound: SQLInputValue[] = [];
          const stmt = {
            bind: (...args: unknown[]) => {
              bound = args.map(normalizeParam);
              return stmt;
            },
            first: async <T>() => (sqlite.prepare(sql).get(...bound) as T | undefined) ?? null,
            all: async <T>() => ({ results: sqlite.prepare(sql).all(...bound) as T[] }),
            run: async () => {
              const res = sqlite.prepare(sql).run(...bound);
              return {
                success: true,
                meta: {
                  changes: Number(res.changes),
                  last_row_id: Number(res.lastInsertRowid ?? 0),
                },
              };
            },
          };
          return stmt;
        },
      } as unknown as D1Database;

      try {
        const res = await app.request(
          '/oauth/admin-agent/register',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              client_name: 'Real Schema Agent',
              redirect_uris: ['http://127.0.0.1:57939/callback'],
              token_endpoint_auth_method: 'none',
            }),
          },
          { ...createMockEnv({ db: realD1 }), ENABLE_AGENT_MCP: 'true' }
        );

        expect(res.status).toBe(201);
        const body = await res.json<{ client_id: string }>();
        const expiredRow = sqlite
          .prepare(
            'SELECT enabled, agent_access_registration_slot FROM oauth_clients WHERE client_id = ?'
          )
          .get('expired-agent-client') as {
          enabled: number;
          agent_access_registration_slot: number | null;
        };
        expect(expiredRow).toEqual({ enabled: 0, agent_access_registration_slot: null });

        const createdRow = sqlite
          .prepare(
            'SELECT enabled, agent_access_registration_mode, agent_access_registration_slot FROM oauth_clients WHERE client_id = ?'
          )
          .get(body.client_id) as {
          enabled: number;
          agent_access_registration_mode: string;
          agent_access_registration_slot: number;
        };
        expect(createdRow).toEqual({
          enabled: 1,
          agent_access_registration_mode: 'restricted_dcr',
          agent_access_registration_slot: 0,
        });
      } finally {
        sqlite.close();
      }
    });

    it('does not expand an explicitly requested restricted Agent scope subset', async () => {
      const res = await app.request(
        '/oauth/admin-agent/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['http://127.0.0.1:57939/callback'],
            token_endpoint_auth_method: 'none',
            scope: 'agent:read',
          }),
        },
        { ...mockEnv, ENABLE_AGENT_MCP: 'true' } as Env
      );

      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ scope: 'agent:read' });
      const stored = getLastBindArgs({ ...mockEnv, ENABLE_AGENT_MCP: 'true' } as Env);
      expect(stored).toContain('["agent:read"]');
    });

    it('fails closed when restricted Agent registration is disabled', async () => {
      const res = await app.request(
        '/oauth/admin-agent/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['http://127.0.0.1:57939/callback'],
            token_endpoint_auth_method: 'none',
          }),
        },
        { ...mockEnv, ENABLE_AGENT_MCP: 'false' } as Env
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'access_denied' });
    });

    it('rejects confidential metadata in the restricted Agent profile', async () => {
      const res = await app.request(
        '/oauth/admin-agent/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['http://127.0.0.1:57939/callback'],
            token_endpoint_auth_method: 'client_secret_basic',
          }),
        },
        { ...mockEnv, ENABLE_AGENT_MCP: 'true' } as Env
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' });
    });

    it('rejects a non-loopback HTTP redirect in the restricted Agent profile', async () => {
      const res = await app.request(
        '/oauth/admin-agent/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['http://client.example.com/callback'],
            token_endpoint_auth_method: 'none',
          }),
        },
        { ...mockEnv, ENABLE_AGENT_MCP: 'true' } as Env
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_redirect_uri' });
    });

    it('enforces the per-tenant active restricted registration limit', async () => {
      const database = mockEnv.DB as unknown as ReturnType<typeof createMockDB>;
      database._mockStatement.first.mockResolvedValueOnce({ total: 20 });
      const res = await app.request(
        '/oauth/admin-agent/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['http://127.0.0.1:57939/callback'],
            token_endpoint_auth_method: 'none',
          }),
        },
        { ...mockEnv, ENABLE_AGENT_MCP: 'true' } as Env
      );

      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({
        error: 'access_denied',
        error_description: 'Agent self-service client registration limit reached',
      });
    });

    it('fails closed on a concurrent restricted registration slot collision', async () => {
      const database = mockEnv.DB as unknown as ReturnType<typeof createMockDB>;
      database._mockStatement.first
        .mockResolvedValueOnce({ total: 0 })
        .mockResolvedValueOnce({ total: 1 });
      database._mockStatement.run
        .mockResolvedValueOnce({ success: true })
        .mockRejectedValue(
          new Error(
            'UNIQUE constraint failed: oauth_clients.tenant_id, oauth_clients.agent_access_registration_slot'
          )
        );
      const res = await app.request(
        '/oauth/admin-agent/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['http://127.0.0.1:57939/callback'],
            token_endpoint_auth_method: 'none',
          }),
        },
        { ...mockEnv, ENABLE_AGENT_MCP: 'true' } as Env
      );

      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({
        error: 'access_denied',
        error_description: expect.stringContaining('retry registration'),
      });
    });

    it('should register a client with minimal required fields', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json).toHaveProperty('client_id');
      expect(json).toHaveProperty('client_secret');
      expect(json).toHaveProperty('client_id_issued_at');
      expect(json).toHaveProperty('client_secret_expires_at');
      expect(json.client_secret_expires_at).toBe(0); // Never expires
      expect(json.redirect_uris).toEqual(['https://example.com/callback']);
      expect(json.token_endpoint_auth_method).toBe('client_secret_basic'); // Default
      expect(json.grant_types).toEqual(['authorization_code']); // Default
      expect(json.response_types).toEqual(['code']); // Default
      expect(json.application_type).toBe('web'); // Default

      // Verify client_id format (base64url with prefix, ~135 characters total)
      expect(json.client_id).toMatch(/^client_[A-Za-z0-9_-]+$/);
      expect((json.client_id as string).length).toBeGreaterThanOrEqual(135); // 'client_' (7 chars) + ~128 chars

      // Verify client_secret is base64url encoded
      expect(json.client_secret).toMatch(/^[A-Za-z0-9_-]+$/);

      // Verify Cache-Control headers
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('Pragma')).toBe('no-cache');
    });

    it('registers a CIBA-only private_key_jwt client without redirect URIs', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_types: ['urn:openid:params:grant-type:ciba'],
            response_types: [],
            token_endpoint_auth_method: 'private_key_jwt',
            token_endpoint_auth_signing_alg: 'PS256',
            jwks: {
              keys: [
                {
                  kty: 'RSA',
                  use: 'sig',
                  alg: 'PS256',
                  kid: 'client-key',
                  n: 'n',
                  e: 'AQAB',
                  x5c: [btoa('leaf-certificate')],
                },
              ],
            },
            backchannel_token_delivery_mode: 'ping',
            backchannel_client_notification_endpoint:
              'https://certification.openid.net/ciba-notification-endpoint',
            backchannel_authentication_request_signing_alg: 'PS256',
            backchannel_user_code_parameter: false,
            id_token_signed_response_alg: 'PS256',
            tls_client_certificate_bound_access_tokens: true,
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(201);
      await expect(res.json()).resolves.toMatchObject({
        redirect_uris: [],
        grant_types: ['urn:openid:params:grant-type:ciba'],
        response_types: [],
        token_endpoint_auth_method: 'private_key_jwt',
        token_endpoint_auth_signing_alg: 'PS256',
        backchannel_token_delivery_mode: 'ping',
        backchannel_authentication_request_signing_alg: 'PS256',
        id_token_signed_response_alg: 'PS256',
        tls_client_certificate_bound_access_tokens: true,
      });
      const bindCalls = (mockEnv.DB as unknown as ReturnType<typeof createMockDB>)._mockStatement
        .bind.mock.calls;
      expect(
        bindCalls.some((args) =>
          args.some(
            (value) => value === 'https://certification.openid.net/ciba-notification-endpoint'
          )
        )
      ).toBe(true);
    });

    it('registers a CIBA client with refresh-token grant without redirect URIs', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_types: ['urn:openid:params:grant-type:ciba', 'refresh_token'],
            response_types: [],
            token_endpoint_auth_method: 'private_key_jwt',
            token_endpoint_auth_signing_alg: 'PS256',
            jwks: {
              keys: [
                {
                  kty: 'RSA',
                  use: 'sig',
                  alg: 'PS256',
                  kid: 'client-key',
                  n: 'n',
                  e: 'AQAB',
                  x5c: [btoa('leaf-certificate')],
                },
              ],
            },
            backchannel_token_delivery_mode: 'poll',
            backchannel_authentication_request_signing_alg: 'PS256',
            id_token_signed_response_alg: 'PS256',
            tls_client_certificate_bound_access_tokens: true,
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(201);
      await expect(res.json()).resolves.toMatchObject({
        redirect_uris: [],
        grant_types: ['urn:openid:params:grant-type:ciba', 'refresh_token'],
        response_types: [],
        backchannel_token_delivery_mode: 'poll',
      });
    });

    it('stores issuer URL as the default access-token resource for authorization-code clients', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const args = getLastBindArgs(mockEnv);
      expect(args).toHaveLength(72);
      expect(args).toContain('https://id.example.com');
    });

    describe('default access token target of the new app', () => {
      const ISSUER = 'https://id.example.com';
      const TENANT_DEFAULT = {
        'dcr.default_audience': 'urn:example:api',
        'dcr.default_resource': 'https://api.example.com/v1',
      };
      const AUTH_CODE = { redirect_uris: ['https://example.com/callback'] };
      const CLIENT_CREDENTIALS = {
        grant_types: ['client_credentials'],
        client_credentials_allowed: true,
        token_endpoint_auth_method: 'client_secret_basic',
      };
      const CIBA = {
        grant_types: ['urn:openid:params:grant-type:ciba'],
        response_types: [],
        token_endpoint_auth_method: 'client_secret_basic',
      };

      /** The target columns of the last client the handler inserted, by column name. */
      function insertedTarget(env: Env): { default_audience: unknown; default_resource: unknown } {
        const db = env.DB as unknown as ReturnType<typeof createMockDB>;
        const sql = String(
          vi
            .mocked(db.prepare)
            .mock.calls.map(([text]) => String(text))
            .filter((text) => text.includes('INSERT INTO oauth_clients'))
            .pop() ?? ''
        );
        const columns = (/INSERT INTO oauth_clients \(([\s\S]*?)\) VALUES/.exec(sql)?.[1] ?? '')
          .split(',')
          .map((column) => column.trim())
          .filter(Boolean);
        const args = db._mockStatement.bind.mock.calls
          .filter((call) => call.length === columns.length)
          .pop();
        if (!args) throw new Error('no client was inserted');
        return {
          default_audience: args[columns.indexOf('default_audience')],
          default_resource: args[columns.indexOf('default_resource')],
        };
      }

      function inserted(env: Env): boolean {
        const db = env.DB as unknown as ReturnType<typeof createMockDB>;
        return vi
          .mocked(db.prepare)
          .mock.calls.some(([text]) => String(text).includes('INSERT INTO oauth_clients'));
      }

      /** The tenant's DCR settings document, as the Settings API stores it. */
      function withTenantDcrSettings(document: Record<string, unknown> | string) {
        mockEnv.SETTINGS = createMockKV();
        void mockEnv.SETTINGS.put(
          'settings:tenant:default:dcr',
          typeof document === 'string' ? document : JSON.stringify(document)
        );
      }

      function register(body: Record<string, unknown>) {
        return app.request(
          '/register',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
          mockEnv
        );
      }

      describe('without a tenant default', () => {
        it('gives an authorization code app the issuer URL, as before', async () => {
          const res = await register(AUTH_CODE);

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: ISSUER,
          });
        });

        it.each([
          ['client credentials', CLIENT_CREDENTIALS],
          ['CIBA', CIBA],
        ])('gives a %s app no target', async (_name, body) => {
          const res = await register(body);

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: null,
          });
          const json = (await res.json()) as RegistrationResponse;
          expect(json).not.toHaveProperty('default_audience');
          expect(json).not.toHaveProperty('default_resource');
        });
      });

      describe('with a tenant default', () => {
        beforeEach(() => withTenantDcrSettings(TENANT_DEFAULT));

        it('leaves the issuer URL of an authorization code app alone', async () => {
          const res = await register(AUTH_CODE);

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: ISSUER,
          });
          const json = (await res.json()) as RegistrationResponse;
          expect(json).not.toHaveProperty('default_audience');
          expect(json).not.toHaveProperty('default_resource');
        });

        it('leaves the issuer URL when the app has the authorization code grant among others', async () => {
          const res = await register({
            ...CLIENT_CREDENTIALS,
            grant_types: ['authorization_code', 'client_credentials', 'refresh_token'],
            redirect_uris: ['https://example.com/callback'],
          });

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: ISSUER,
          });
        });

        it.each([
          ['client credentials', CLIENT_CREDENTIALS],
          ['CIBA', CIBA],
          [
            'implicit and client credentials',
            {
              ...CLIENT_CREDENTIALS,
              grant_types: ['implicit', 'client_credentials'],
              response_types: ['token'],
              redirect_uris: ['https://example.com/callback'],
            },
          ],
          [
            'CIBA and refresh token',
            { ...CIBA, grant_types: [...CIBA.grant_types, 'refresh_token'] },
          ],
        ])('copies the default into a %s app, and tells the app', async (_name, body) => {
          const res = await register(body);

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: 'urn:example:api',
            default_resource: 'https://api.example.com/v1',
          });
          await expect(res.json()).resolves.toMatchObject({
            default_audience: 'urn:example:api',
            default_resource: 'https://api.example.com/v1',
          });
        });

        it.each([
          [
            'implicit',
            {
              grant_types: ['implicit'],
              response_types: ['token'],
              redirect_uris: ['https://example.com/callback'],
            },
          ],
          ['refresh token', { ...CIBA, grant_types: ['refresh_token'] }],
        ])(
          'gives an %s only app no target: no token path of it uses one, and the response does not advertise one',
          async (_name, body) => {
            const res = await register(body);

            expect(res.status).toBe(201);
            expect(insertedTarget(mockEnv)).toEqual({
              default_audience: null,
              default_resource: null,
            });
            const json = (await res.json()) as RegistrationResponse;
            expect(json).not.toHaveProperty('default_audience');
            expect(json).not.toHaveProperty('default_resource');
          }
        );

        it('copies only the half the tenant set', async () => {
          withTenantDcrSettings({ 'dcr.default_audience': 'urn:example:api' });
          const res = await register(CLIENT_CREDENTIALS);

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: 'urn:example:api',
            default_resource: null,
          });
        });

        it.each([
          [{ default_audience: 'urn:own:audience' }, 'urn:own:audience', null],
          [{ default_resource: 'https://own.example.com/' }, null, 'https://own.example.com/'],
          [
            { default_audience: 'urn:own:audience', default_resource: 'https://own.example.com/' },
            'urn:own:audience',
            'https://own.example.com/',
          ],
        ])('keeps what the app asked for: %j', async (own, audience, resource) => {
          const res = await register({ ...CLIENT_CREDENTIALS, ...own });

          expect(res.status).toBe(201);
          // The two halves are not mixed: the app named its target, the tenant's default is not
          // added to it.
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: audience,
            default_resource: resource,
          });
        });

        it('keeps what an authorization code app asked for', async () => {
          const res = await register({
            ...AUTH_CODE,
            default_resource: 'https://own.example.com/',
          });

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: 'https://own.example.com/',
          });
        });

        it('is copied: a later change does not reach the app already registered', async () => {
          expect((await register(CLIENT_CREDENTIALS)).status).toBe(201);
          const first = insertedTarget(mockEnv);
          expect(first.default_audience).toBe('urn:example:api');

          // Another isolate, a minute later, sees the tenant's new default.
          withTenantDcrSettings({ 'dcr.default_audience': 'urn:example:other' });
          expect((await register(CLIENT_CREDENTIALS)).status).toBe(201);

          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: 'urn:example:other',
            default_resource: null,
          });
          // What the first app stored is a plain value of its own row.
          expect(first).toEqual({
            default_audience: 'urn:example:api',
            default_resource: 'https://api.example.com/v1',
          });
        });
      });

      describe('with the tenant default changed within the cache lifetime of a settings document', () => {
        it('copies what the document holds now, not what an earlier registration read', async () => {
          withTenantDcrSettings({ 'dcr.default_audience': 'urn:example:first' });
          const kv = mockEnv.SETTINGS as KVNamespace;
          await register(CLIENT_CREDENTIALS);
          expect(insertedTarget(mockEnv).default_audience).toBe('urn:example:first');

          // The same binding, a moment later: an admin changes the default ...
          await kv.put(
            'settings:tenant:default:dcr',
            JSON.stringify({ 'dcr.default_audience': 'urn:example:second' })
          );
          await register(CLIENT_CREDENTIALS);
          expect(insertedTarget(mockEnv).default_audience).toBe('urn:example:second');

          // ... and then clears it.
          await kv.delete('settings:tenant:default:dcr');
          await register(CLIENT_CREDENTIALS);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: null,
          });
        });
      });

      describe('with the tenant reachable on more than one issuer', () => {
        // The primary tenant answers on the naked domain and on its own subdomain, both allowed.
        const NAKED = 'https://example.com';
        const SUBDOMAIN = 'https://default.example.com';
        function nakedDomainTenant(identifiers: string) {
          mockEnv = {
            ...mockEnv,
            ISSUER_URL: undefined,
            BASE_DOMAIN: 'example.com',
            NAKED_DOMAIN_AS_ISSUER: 'true',
            PRIMARY_TENANT_ID: 'default',
          } as unknown as Env;
          mockEnv.SETTINGS = createMockKV();
          void mockEnv.SETTINGS.put(
            'settings:tenant:default:tenant',
            JSON.stringify({
              'tenant.allowed_domains': 'example.com, default.example.com',
              'tenant.allowed_identifiers': identifiers,
            })
          );
        }

        it.each([
          ['the naked domain', NAKED],
          ['the subdomain', SUBDOMAIN],
          ['the subdomain userinfo URL', `${SUBDOMAIN}/userinfo`],
          ['the naked domain userinfo URL', `${NAKED}/userinfo/`],
        ])('ignores %s as the default audience', async (_name, audience) => {
          nakedDomainTenant(`${NAKED}, ${SUBDOMAIN}`);
          void mockEnv.SETTINGS!.put(
            'settings:tenant:default:dcr',
            JSON.stringify({ 'dcr.default_audience': audience })
          );

          const res = await register(CLIENT_CREDENTIALS);

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv).default_audience).toBeNull();
        });

        it('still copies an audience that is on neither issuer', async () => {
          nakedDomainTenant(`${NAKED}, ${SUBDOMAIN}`);
          void mockEnv.SETTINGS!.put(
            'settings:tenant:default:dcr',
            JSON.stringify({ 'dcr.default_audience': 'https://api.example.com' })
          );

          await register(CLIENT_CREDENTIALS);

          expect(insertedTarget(mockEnv).default_audience).toBe('https://api.example.com');
        });
      });

      describe('with a stored default that is not valid', () => {
        it.each([
          ['an http resource', { 'dcr.default_resource': 'http://api.example.com/v1' }],
          ['a resource with a fragment', { 'dcr.default_resource': 'https://api.example.com/#x' }],
          ['a relative resource', { 'dcr.default_resource': 'api.example.com/v1' }],
          [
            'a resource that is too long',
            { 'dcr.default_resource': `https://a.example/${'a'.repeat(2048)}` },
          ],
          ['an audience with a space', { 'dcr.default_audience': 'two words' }],
          ['an audience that is too long', { 'dcr.default_audience': 'a'.repeat(2049) }],
          ['the issuer as the audience', { 'dcr.default_audience': ISSUER }],
          ['the issuer with a slash as the resource', { 'dcr.default_resource': `${ISSUER}/` }],
          ['the userinfo URL as the audience', { 'dcr.default_audience': `${ISSUER}/userinfo` }],
          ['an audience that is not text', { 'dcr.default_audience': 123 }],
        ])('ignores %s, as if unset', async (_name, document) => {
          withTenantDcrSettings(document);
          const res = await register(CLIENT_CREDENTIALS);

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: null,
          });
        });

        it('ignores only the invalid half', async () => {
          withTenantDcrSettings({
            'dcr.default_audience': 'urn:example:api',
            'dcr.default_resource': 'http://api.example.com/v1',
          });
          const res = await register(CLIENT_CREDENTIALS);

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: 'urn:example:api',
            default_resource: null,
          });
        });
      });

      describe('when the tenant DCR settings cannot be read', () => {
        function unreadableDcrSettings() {
          mockEnv.SETTINGS = {
            get: async (key: string) => {
              if (key.endsWith(':dcr')) throw new Error('KV unavailable');
              return null;
            },
            put: async () => undefined,
            delete: async () => undefined,
          } as unknown as KVNamespace;
        }

        it('refuses the registration of an app that would get a tenant default, and registers nothing', async () => {
          unreadableDcrSettings();
          const res = await register(CLIENT_CREDENTIALS);

          expect(res.status).toBe(503);
          await expect(res.json()).resolves.toMatchObject({ error: 'temporarily_unavailable' });
          expect(inserted(mockEnv)).toBe(false);
        });

        it('refuses it when the document is not valid JSON', async () => {
          withTenantDcrSettings('{not json');
          const res = await register(CLIENT_CREDENTIALS);

          expect(res.status).toBe(503);
          expect(inserted(mockEnv)).toBe(false);
        });

        it('does not silently register an app without a default', async () => {
          unreadableDcrSettings();
          expect((await register(CIBA)).status).toBe(503);
          expect(inserted(mockEnv)).toBe(false);
        });

        it('does not affect an authorization code app: the settings cannot change its target', async () => {
          unreadableDcrSettings();
          const res = await register(AUTH_CODE);

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv).default_resource).toBe(ISSUER);
        });

        it('does not affect an app that names its own target', async () => {
          unreadableDcrSettings();
          const res = await register({ ...CLIENT_CREDENTIALS, default_audience: 'urn:own' });

          expect(res.status).toBe(201);
          expect(insertedTarget(mockEnv).default_audience).toBe('urn:own');
        });
      });

      describe('when the primary custom domain of the tenant cannot be looked up', () => {
        function failingVanityLookup() {
          const db = mockEnv.DB as unknown as ReturnType<typeof createMockDB>;
          const original = db.prepare;
          db.prepare = vi.fn((sql: string) =>
            String(sql).includes('tenant_domains')
              ? {
                  bind: vi.fn().mockReturnThis(),
                  first: vi.fn().mockRejectedValue(new Error('D1 unavailable')),
                }
              : original(sql)
          ) as never;
        }

        it('refuses to register an app that would get the tenant default, and registers nothing', async () => {
          withTenantDcrSettings(TENANT_DEFAULT);
          failingVanityLookup();

          const res = await register(CLIENT_CREDENTIALS);

          expect(res.status).toBe(503);
          await expect(res.json()).resolves.toMatchObject({ error: 'temporarily_unavailable' });
          expect(inserted(mockEnv)).toBe(false);
        });

        it('does not touch an app that never gets the tenant default', async () => {
          withTenantDcrSettings(TENANT_DEFAULT);
          failingVanityLookup();

          expect((await register(AUTH_CODE)).status).toBe(201);
          expect(insertedTarget(mockEnv).default_resource).toBe(ISSUER);
        });
      });

      describe('a grant that dynamic registration does not accept', () => {
        // The default is for apps that register with a grant that uses a default target. DCR
        // registers client credentials and CIBA apps from that set; device and token exchange
        // apps are created through the admin API, which does not copy the default.
        it.each([
          ['device', 'urn:ietf:params:oauth:grant-type:device_code'],
          ['token exchange', 'urn:ietf:params:oauth:grant-type:token-exchange'],
        ])('refuses a %s app: unsupported grant_type', async (_name, grant) => {
          withTenantDcrSettings(TENANT_DEFAULT);

          const res = await register({ ...CLIENT_CREDENTIALS, grant_types: [grant] });

          expect(res.status).toBe(400);
          await expect(res.json()).resolves.toMatchObject({
            error: 'invalid_client_metadata',
            error_description: `Unsupported grant_type: ${grant}`,
          });
          expect(inserted(mockEnv)).toBe(false);
        });
      });

      describe('the settings that no longer give an app a target', () => {
        it('ignores client.default_resource / client.default_audience in the tenant documents', async () => {
          mockEnv.SETTINGS = createMockKV();
          const retired = JSON.stringify({
            'client.default_resource': 'https://api.example.com/',
            'client.default_audience': 'urn:example:api',
          });
          await mockEnv.SETTINGS.put('settings:tenant:default:client', retired);
          await mockEnv.SETTINGS.put('settings:tenant:default:dcr', retired);

          await register(AUTH_CODE);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: ISSUER,
          });
          await register(CLIENT_CREDENTIALS);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: null,
          });
        });

        it('ignores the CLIENT_DEFAULT_AUDIENCE / CLIENT_DEFAULT_RESOURCE variables', async () => {
          const env = {
            ...mockEnv,
            CLIENT_DEFAULT_AUDIENCE: 'urn:example:api',
            CLIENT_DEFAULT_RESOURCE: 'https://api.example.com/',
          } as unknown as Env;
          mockEnv = env;

          await register(AUTH_CODE);
          expect(insertedTarget(mockEnv).default_resource).toBe(ISSUER);
          await register(CLIENT_CREDENTIALS);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: null,
            default_resource: null,
          });
        });

        it('applies the DCR_DEFAULT_AUDIENCE / DCR_DEFAULT_RESOURCE variables, under the tenant document', async () => {
          mockEnv = {
            ...mockEnv,
            DCR_DEFAULT_AUDIENCE: 'urn:from:env',
            DCR_DEFAULT_RESOURCE: 'https://env.example.com/',
          } as unknown as Env;
          await register(CLIENT_CREDENTIALS);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: 'urn:from:env',
            default_resource: 'https://env.example.com/',
          });

          withTenantDcrSettings({ 'dcr.default_audience': 'urn:from:document' });
          await register(CLIENT_CREDENTIALS);
          expect(insertedTarget(mockEnv)).toEqual({
            default_audience: 'urn:from:document',
            default_resource: 'https://env.example.com/',
          });
        });
      });
    });

    it('should register a client with all optional fields', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback', 'https://example.com/callback2'],
        client_name: 'Test Application',
        client_uri: 'https://example.com',
        logo_uri: 'https://example.com/logo.png',
        contacts: ['admin@example.com', 'support@example.com'],
        tos_uri: 'https://example.com/tos',
        policy_uri: 'https://example.com/privacy',
        jwks_uri: 'https://example.com/.well-known/jwks.json',
        software_id: 'test-software-123',
        software_version: '1.0.0',
        token_endpoint_auth_method: 'client_secret_post',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        application_type: 'native',
        scope: 'openid profile email',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.client_name).toBe('Test Application');
      expect(json.client_uri).toBe('https://example.com');
      expect(json.logo_uri).toBe('https://example.com/logo.png');
      expect(json.contacts).toEqual(['admin@example.com', 'support@example.com']);
      expect(json.tos_uri).toBe('https://example.com/tos');
      expect(json.policy_uri).toBe('https://example.com/privacy');
      expect(json.jwks_uri).toBe('https://example.com/.well-known/jwks.json');
      expect(json.software_id).toBe('test-software-123');
      expect(json.software_version).toBe('1.0.0');
      expect(json.token_endpoint_auth_method).toBe('client_secret_post');
      expect(json.grant_types).toEqual(['authorization_code', 'refresh_token']);
      expect(json.response_types).toEqual(['code']);
      expect(json.application_type).toBe('native');
      expect(json.scope).toBe('openid profile email');
    });

    it('should default require_pkce to true for public authorization code clients', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.require_pkce).toBe(true);
    });

    it('uses the request host for registration_client_uri in multi-tenant mode', async () => {
      const localApp = new Hono<{ Bindings: Env }>();
      localApp.use('*', async (c, next) => {
        attachTenantContexts(c as never, 'tenant1');
        await next();
      });
      localApp.post('/register', registerHandler);

      const response = await localApp.fetch(
        new Request('https://tenant1.example.com/register', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
          }),
        }),
        {
          ...mockEnv,
          BASE_DOMAIN: 'example.com',
          DEFAULT_TENANT_ID: 'tenant1',
        } as Env
      );

      const json = (await response.json()) as RegistrationResponse;
      expect(json.registration_client_uri).toMatch(/^https:\/\/tenant1\.example\.com\/clients\//);
    });

    it('should store client metadata in D1 database', async () => {
      const mockDB = createMockDB();
      const localMockEnv = createMockEnv({ db: mockDB });
      localMockEnv.CLIENTS_CACHE = createMockKV();

      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        client_name: 'Test Client',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        localMockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.client_id).toBeDefined();
      expect(json.client_name).toBe('Test Client');

      // Verify client was stored in the core relational source of truth.
      expect(mockDB.prepare).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO oauth_clients')
      );

      const insertSql = vi
        .mocked(mockDB.prepare)
        .mock.calls.map(([sql]) => String(sql))
        .find((sql) => sql.includes('INSERT INTO oauth_clients'));
      expect(insertSql).toBeDefined();
      const insertMatch = insertSql?.match(
        /INSERT INTO oauth_clients\s*\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*?)\)/
      );
      expect(insertMatch).toBeTruthy();
      const columnCount = insertMatch?.[1]
        .split(',')
        .filter((column: string) => column.trim()).length;
      const placeholderCount = insertMatch?.[2].match(/\?/g)?.length;
      const bindCount = getLastBindArgs(localMockEnv).length;
      expect(placeholderCount).toBe(columnCount);
      expect(bindCount).toBe(columnCount);

      // Verify the run method was called (client was actually inserted)
      expect(mockDB._mockStatement.run).toHaveBeenCalled();
    });

    it('should accept http://localhost redirect_uri for development', async () => {
      const requestBody = {
        redirect_uris: ['http://localhost:3000/callback'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.redirect_uris).toEqual(['http://localhost:3000/callback']);
    });

    it('refuses a web app’s http loopback redirect_uri while security.https_redirect_only is on', async () => {
      delete (mockEnv as { HTTPS_REDIRECT_ONLY?: string }).HTTPS_REDIRECT_ONLY;
      const register = (body: Record<string, unknown>) =>
        app.request(
          '/register',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
          mockEnv
        );

      const web = await register({ redirect_uris: ['http://localhost:3000/callback'] });
      expect(web.status).toBe(400);
      expect(((await web.json()) as { error: string }).error).toBe('invalid_redirect_uri');

      // A native app's loopback (RFC 8252) stays allowed.
      const native = await register({
        redirect_uris: ['http://localhost:3000/callback'],
        application_type: 'native',
      });
      expect(native.status).toBe(201);

      // Its loopback IP literals too (RFC 8252 7.3), IPv6 included.
      const nativeIp = await register({
        redirect_uris: ['http://127.0.0.1:49152/callback', 'http://[::1]:49152/callback'],
        application_type: 'native',
      });
      expect(nativeIp.status).toBe(201);
    });

    it('should build registration_client_uri with default tenant subdomain when naked domain is disabled', async () => {
      const localApp = new Hono<{ Bindings: Env }>();
      localApp.use('*', async (c, next) => {
        attachTenantContexts(c as never, 'default');
        await next();
      });
      localApp.post('/register', registerHandler);

      const localMockEnv = createMockEnv();
      localMockEnv.CLIENTS_CACHE = createMockKV();
      localMockEnv.BASE_DOMAIN = 'oidc.example.com';

      const res = await localApp.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
          }),
        },
        localMockEnv
      );

      expect(res.status).toBe(201);
      const json = (await res.json()) as RegistrationResponse;
      expect(json.registration_client_uri).toMatch(
        /^https:\/\/default\.oidc\.example\.com\/clients\//
      );
    });

    it('should build registration_client_uri with naked domain for the default tenant when enabled', async () => {
      const localApp = new Hono<{ Bindings: Env }>();
      localApp.use('*', async (c, next) => {
        attachTenantContexts(c as never, 'default');
        await next();
      });
      localApp.post('/register', registerHandler);

      const localMockEnv = createMockEnv();
      localMockEnv.CLIENTS_CACHE = createMockKV();
      localMockEnv.BASE_DOMAIN = 'oidc.example.com';
      localMockEnv.NAKED_DOMAIN_AS_ISSUER = 'true';

      const res = await localApp.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
          }),
        },
        localMockEnv
      );

      expect(res.status).toBe(201);
      const json = (await res.json()) as RegistrationResponse;
      expect(json.registration_client_uri).toMatch(/^https:\/\/oidc\.example\.com\/clients\//);
    });

    it('should keep tenant subdomains for non-primary tenants when naked domain is enabled', async () => {
      const localApp = new Hono<{ Bindings: Env }>();
      localApp.use('*', async (c, next) => {
        attachTenantContexts(c as never, 'acme');
        await next();
      });
      localApp.post('/register', registerHandler);

      const localMockEnv = createMockEnv();
      localMockEnv.CLIENTS_CACHE = createMockKV();
      localMockEnv.BASE_DOMAIN = 'oidc.example.com';
      localMockEnv.NAKED_DOMAIN_AS_ISSUER = 'true';

      const res = await localApp.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
          }),
        },
        localMockEnv
      );

      expect(res.status).toBe(201);
      const json = (await res.json()) as RegistrationResponse;
      expect(json.registration_client_uri).toMatch(
        /^https:\/\/acme\.oidc\.example\.com\/clients\//
      );
    });
  });

  describe('Validation - OIDC response signing algorithms', () => {
    it('rejects ambiguous client key sources', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
            jwks: { keys: [] },
            jwks_uri: 'https://client.example.com/jwks.json',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: 'invalid_client_metadata',
        error_description: 'jwks and jwks_uri must not both be provided',
      });
    });

    it.each([
      ['token_endpoint_auth_signing_alg', 'HS256'],
      ['id_token_signed_response_alg', 'RS512'],
      ['userinfo_signed_response_alg', 'RS512'],
      ['request_object_signing_alg', 'HS256'],
      ['authorization_signed_response_alg', 'RS512'],
      ['authorization_encrypted_response_alg', 'dir'],
      ['authorization_encrypted_response_enc', 'A128CBC-HS256'],
    ])('rejects unsupported %s values', async (field, value) => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
            [field]: value,
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({ error: 'invalid_client_metadata' });
    });

    it('refuses another ID token algorithm while the tenant signs every ID token with its own', async () => {
      mockEnv.SETTINGS = createMockKV();
      await mockEnv.SETTINGS.put(
        'settings:tenant:default:oauth',
        JSON.stringify({
          'oauth.id_token_signing_alg': 'ES256',
          'oauth.id_token_signing_alg_client_override': false,
        })
      );
      const register = (algorithm: string) =>
        app.request(
          '/register',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              redirect_uris: ['https://example.com/callback'],
              id_token_signed_response_alg: algorithm,
            }),
          },
          mockEnv
        );

      const refused = await register('PS256');
      expect(refused.status).toBe(400);
      await expect(refused.json()).resolves.toMatchObject({
        error: 'invalid_client_metadata',
        error_description: expect.stringContaining('must be ES256'),
      });
      expect((await register('ES256')).status).toBe(201);
    });

    it("names the tenant's ID token algorithm when an app registers none", async () => {
      mockEnv.SETTINGS = createMockKV();
      await mockEnv.SETTINGS.put(
        'settings:tenant:default:oauth',
        JSON.stringify({ 'oauth.id_token_signing_alg': 'PS256' })
      );

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ redirect_uris: ['https://example.com/callback'] }),
        },
        mockEnv
      );

      expect(res.status).toBe(201);
      await expect(res.json()).resolves.toMatchObject({ id_token_signed_response_alg: 'PS256' });
    });

    it('leaves the algorithm unnamed when the tenant signs with RS256, as omitted means', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ redirect_uris: ['https://example.com/callback'] }),
        },
        mockEnv
      );

      expect(res.status).toBe(201);
      expect(await res.json()).not.toHaveProperty('id_token_signed_response_alg');
    });

    it('accepts ES256 for ID Token and signed UserInfo responses', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
            id_token_signed_response_alg: 'ES256',
            userinfo_signed_response_alg: 'ES256',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(201);
      await expect(res.json()).resolves.toMatchObject({
        id_token_signed_response_alg: 'ES256',
        userinfo_signed_response_alg: 'ES256',
      });
    });

    it.each(['RS256', 'ES256', 'PS256', 'EdDSA'])(
      'accepts and returns %s for private_key_jwt client authentication',
      async (algorithm) => {
        const res = await app.request(
          '/register',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              redirect_uris: ['https://example.com/callback'],
              token_endpoint_auth_method: 'private_key_jwt',
              token_endpoint_auth_signing_alg: algorithm,
            }),
          },
          mockEnv
        );

        expect(res.status).toBe(201);
        await expect(res.json()).resolves.toMatchObject({
          token_endpoint_auth_signing_alg: algorithm,
        });
      }
    );

    it('stores and returns FAPI Message Signing and JARM client metadata', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
            token_endpoint_auth_signing_alg: 'ES256',
            request_object_signing_alg: 'ES256',
            authorization_signed_response_alg: 'ES256',
            authorization_encrypted_response_alg: 'RSA-OAEP',
            authorization_encrypted_response_enc: 'A256GCM',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(201);
      await expect(res.json()).resolves.toMatchObject({
        token_endpoint_auth_signing_alg: 'ES256',
        request_object_signing_alg: 'ES256',
        authorization_signed_response_alg: 'ES256',
        authorization_encrypted_response_alg: 'RSA-OAEP',
        authorization_encrypted_response_enc: 'A256GCM',
      });
      expect(getLastBindArgs(mockEnv)).toEqual(
        expect.arrayContaining(['ES256', 'RSA-OAEP', 'A256GCM'])
      );
    });

    it('rejects a JARM signing algorithm excluded by the active Message Signing profile', async () => {
      mockEnv.SETTINGS = createMockKV();
      await mockEnv.SETTINGS.put(
        'settings:tenant:default:security',
        JSON.stringify({
          'security.fapi_enabled': true,
          'security.fapi_message_signing_enabled': true,
          'security.authorization_signing_algs': 'ES256',
        })
      );

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
            token_endpoint_auth_method: 'private_key_jwt',
            authorization_signed_response_alg: 'RS256',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: 'invalid_client_metadata',
        error_description: expect.stringContaining('authorization_signed_response_alg'),
      });
    });

    it('rejects secret-based client authentication in an active FAPI profile', async () => {
      mockEnv.SETTINGS = createMockKV();
      await mockEnv.SETTINGS.put(
        'settings:tenant:default:security',
        JSON.stringify({ 'security.fapi_enabled': true })
      );

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
            token_endpoint_auth_method: 'client_secret_basic',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: 'invalid_client_metadata',
        error_description: expect.stringContaining('private_key_jwt'),
      });
    });
  });

  describe('Validation - redirect_uris', () => {
    it('should reject request without redirect_uris', async () => {
      const requestBody = {
        client_name: 'Test Client',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_redirect_uri');
      expect(json.error_description).toContain('redirect_uris is required');
    });

    it('should reject empty redirect_uris array', async () => {
      const requestBody = {
        redirect_uris: [],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_redirect_uri');
      expect(json.error_description).toContain('non-empty array');
    });

    it('should reject non-array redirect_uris', async () => {
      const requestBody = {
        redirect_uris: 'https://example.com/callback',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_redirect_uri');
    });

    it('should reject HTTP redirect_uri (except localhost)', async () => {
      const requestBody = {
        redirect_uris: ['http://example.com/callback'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_redirect_uri');
      expect(json.error_description).toContain('HTTPS');
    });

    it('should reject redirect_uri with fragment identifier', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback#fragment'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_redirect_uri');
      expect(json.error_description).toContain('fragment');
    });

    it('should reject invalid URI format', async () => {
      const requestBody = {
        redirect_uris: ['not-a-valid-uri'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_redirect_uri');
      expect(json.error_description).toContain('Invalid URI');
    });
  });

  describe('Validation - Optional URI Fields', () => {
    it('should reject invalid client_uri', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        client_uri: 'not-a-uri',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('client_uri');
    });

    it('should reject invalid logo_uri', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        logo_uri: 'invalid-logo-uri',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('logo_uri');
    });

    it('should reject invalid jwks_uri', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        jwks_uri: 'not-valid',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
    });
  });

  describe('Validation - contacts', () => {
    it('should reject non-array contacts', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        contacts: 'admin@example.com',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('contacts must be an array');
    });

    it('should reject contacts with non-string values', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        contacts: ['admin@example.com', 123],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('All contacts must be strings');
    });
  });

  describe('Validation - token_endpoint_auth_method', () => {
    it('should accept valid token_endpoint_auth_method', async () => {
      const validMethods = ['client_secret_basic', 'client_secret_post', 'none'];

      for (const method of validMethods) {
        const requestBody = {
          redirect_uris: ['https://example.com/callback'],
          token_endpoint_auth_method: method,
        };

        const res = await app.request(
          '/register',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(requestBody),
          },
          mockEnv
        );

        expect(res.status).toBe(201);

        const json = (await res.json()) as RegistrationResponse;
        expect(json.token_endpoint_auth_method).toBe(method);
      }
    });

    it('should reject invalid token_endpoint_auth_method', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        token_endpoint_auth_method: 'invalid_method',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('token_endpoint_auth_method');
    });

    it('should reject client_secret_jwt because no reversible HMAC secret is stored', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
            token_endpoint_auth_method: 'client_secret_jwt',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('token_endpoint_auth_method');
    });
  });

  describe('Validation - application_type', () => {
    it('should accept valid application_type', async () => {
      const validTypes = ['web', 'native'];

      for (const type of validTypes) {
        const requestBody = {
          redirect_uris: ['https://example.com/callback'],
          application_type: type,
        };

        const res = await app.request(
          '/register',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(requestBody),
          },
          mockEnv
        );

        expect(res.status).toBe(201);

        const json = (await res.json()) as RegistrationResponse;
        expect(json.application_type).toBe(type);
      }
    });

    it('should reject invalid application_type', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        application_type: 'invalid',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('application_type');
    });

    it('should reject legacy app_suite in public registration', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        app_suite: 'wallet-suite',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json).toMatchObject({
        error: 'legacy_app_suite_not_supported',
        error_uri: 'https://docs.authrim.com/errors/error-codes#legacy-app-suite-not-supported',
        error_details: expect.objectContaining({
          code: 'legacy_app_suite_not_supported',
          severity: 'fatal',
        }),
      });
    });

    it('should reject managed trust group fields in public registration', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        trust_group_id: 'wallet-suite',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('trust_group_id is not supported');
    });
  });

  describe('Validation - grant_types', () => {
    it('should accept valid grant_types', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.grant_types).toEqual(['authorization_code', 'refresh_token']);
    });

    it('should reject non-array grant_types', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        grant_types: 'authorization_code',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('grant_types must be an array');
    });

    it('should register a private_key_jwt client for client_credentials', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        grant_types: ['client_credentials'],
        token_endpoint_auth_method: 'private_key_jwt',
        client_credentials_allowed: true,
        allowed_scopes: ['fapi'],
        default_scope: 'fapi',
        default_resource: 'https://api.example.com/resource',
        jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'sig-1' }] },
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.grant_types).toEqual(['client_credentials']);
      expect(json.client_credentials_allowed).toBe(true);
      expect(json.allowed_scopes).toEqual(['fapi']);
    });

    it('rejects client_credentials without its explicit safety opt-in', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
            grant_types: ['client_credentials'],
            token_endpoint_auth_method: 'private_key_jwt',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: 'invalid_client_metadata',
        error_description: expect.stringContaining('client_credentials_allowed'),
      });
    });
  });

  describe('Validation - require_pkce', () => {
    it('should reject non-boolean require_pkce', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        require_pkce: 'true',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('require_pkce must be a boolean');
    });

    it('should reject require_pkce false for public authorization code clients', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        require_pkce: false,
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('require_pkce must be true');
    });
  });

  describe('identity assurance is set by an administrator, never at registration', () => {
    it('does not store or return a minimum_ial sent in the registration request', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: ['https://example.com/callback'],
            minimum_ial: 'IAL3',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(201);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json).not.toHaveProperty('minimum_ial');
      const db = mockEnv.DB as unknown as ReturnType<typeof createMockDB>;
      const insertSql = vi
        .mocked(db.prepare)
        .mock.calls.map(([sql]) => String(sql))
        .find((sql) => sql.includes('INSERT INTO oauth_clients'));
      expect(insertSql).not.toContain('minimum_ial');
      expect(getLastBindArgs(mockEnv)).not.toContain('IAL3');
    });
  });

  describe('Validation - response_types', () => {
    it('should accept valid response_types', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        response_types: ['code'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.response_types).toEqual(['code']);
    });

    it('should reject non-array response_types', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        response_types: 'code',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('response_types must be an array');
    });

    it('should reject unsupported response_type', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        response_types: ['code', 'unsupported'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('Unsupported response_type');
    });
  });

  describe('the platform dynamic_client_registration capability', () => {
    const capabilityKv = (state: boolean | 'down') =>
      ({
        get: vi.fn(async (key: string) => {
          // Only the switch is unreadable: the rest of the settings are as before.
          if (state === 'down' && key === 'settings:platform:tenant-capabilities')
            throw new Error('kv down');
          return key === 'settings:platform:tenant-capabilities' && state !== 'down'
            ? JSON.stringify({ 'tenant_capabilities.dynamic_client_registration': state })
            : null;
        }),
        put: vi.fn(),
        delete: vi.fn(),
        list: vi.fn(),
        getWithMetadata: vi.fn(),
      }) as unknown as KVNamespace;
    const register = () =>
      app.request(
        '/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ redirect_uris: ['https://example.com/callback'] }),
        },
        mockEnv
      );

    it('refuses with access_denied and creates nothing while it is off', async () => {
      mockEnv.SETTINGS = capabilityKv(false);
      const res = await register();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: 'access_denied',
        error_description: 'Dynamic Client Registration is disabled for this tenant',
      });
      expect(getOauthClientInsertPlaceholderCount(mockEnv)).toBe(0);
    });

    it('registers while it is on, and when the switch cannot be read (the earlier behaviour)', async () => {
      for (const state of [true, 'down'] as const) {
        mockEnv.SETTINGS = capabilityKv(state);
        expect((await register()).status).toBe(201);
      }
    });
  });

  describe('Error Handling', () => {
    it('should reject non-JSON request body', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: 'not-json',
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_request');
      expect(json.error_description).toContain('JSON object');
    });

    it('should reject null request body', async () => {
      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(null),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_request');
    });

    it('should handle missing Content-Type gracefully', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      // Should still work without Content-Type header
      expect(res.status).toBe(201);
    });
  });

  describe('Security', () => {
    it('should generate unique client_id for each registration', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
      };

      const res1 = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      const res2 = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      const json1 = (await res1.json()) as RegistrationResponse;
      const json2 = (await res2.json()) as RegistrationResponse;

      expect(json1.client_id).not.toBe(json2.client_id);
    });

    it('should generate unique client_secret for each registration', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
      };

      const res1 = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      const res2 = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      const json1 = (await res1.json()) as RegistrationResponse;
      const json2 = (await res2.json()) as RegistrationResponse;

      expect(json1.client_secret).not.toBe(json2.client_secret);
    });

    it('should generate client_secret with sufficient length', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      const json = (await res.json()) as RegistrationResponse;

      // 32 bytes base64url encoded should be at least 40 characters
      expect((json.client_secret as string).length).toBeGreaterThanOrEqual(40);
    });
  });

  describe('Validation - post_logout_redirect_uris (OIDC RP-Initiated Logout 1.0)', () => {
    it('should accept valid post_logout_redirect_uris', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        post_logout_redirect_uris: ['https://example.com/logout', 'https://example.com/signout'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.post_logout_redirect_uris).toEqual([
        'https://example.com/logout',
        'https://example.com/signout',
      ]);
    });

    it('should accept http://localhost for post_logout_redirect_uris', async () => {
      const requestBody = {
        redirect_uris: ['http://localhost:3000/callback'],
        post_logout_redirect_uris: ['http://localhost:3000/logout'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(201);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.post_logout_redirect_uris).toEqual(['http://localhost:3000/logout']);
    });

    it('should reject non-array post_logout_redirect_uris', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        post_logout_redirect_uris: 'https://example.com/logout',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('post_logout_redirect_uris must be an array');
    });

    it('should reject post_logout_redirect_uris with non-string values', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        post_logout_redirect_uris: ['https://example.com/logout', 123],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('All post_logout_redirect_uris must be strings');
    });

    it('should reject HTTP post_logout_redirect_uri (except localhost)', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        post_logout_redirect_uris: ['http://example.com/logout'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('HTTPS');
    });

    it('should reject post_logout_redirect_uri with fragment identifier', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        post_logout_redirect_uris: ['https://example.com/logout#fragment'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('fragment');
    });

    it('should reject invalid post_logout_redirect_uri format', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        post_logout_redirect_uris: ['not-a-valid-uri'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('Invalid post_logout_redirect_uri');
    });

    it('should store post_logout_redirect_uris in database', async () => {
      const mockDB = createMockDB();
      const localMockEnv = createMockEnv({ db: mockDB });
      localMockEnv.CLIENTS_CACHE = createMockKV();

      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        post_logout_redirect_uris: ['https://example.com/logout'],
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        localMockEnv
      );

      expect(res.status).toBe(201);

      // Verify the INSERT statement includes post_logout_redirect_uris column
      expect(mockDB.prepare).toHaveBeenCalledWith(
        expect.stringContaining('post_logout_redirect_uris')
      );
    });
  });

  describe('Validation - backchannel_logout_uri', () => {
    it('should reject backchannel_logout_uri that targets internal addresses', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        backchannel_logout_uri: 'https://169.254.169.254/latest/meta-data',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('internal addresses');
    });
  });

  describe('Validation - jwks_uri', () => {
    it('should reject jwks_uri that targets internal addresses', async () => {
      const requestBody = {
        redirect_uris: ['https://example.com/callback'],
        jwks_uri: 'https://169.254.169.254/latest/meta-data',
      };

      const res = await app.request(
        '/register',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        },
        mockEnv
      );

      expect(res.status).toBe(400);

      const json = (await res.json()) as RegistrationResponse;
      expect(json.error).toBe('invalid_client_metadata');
      expect(json.error_description).toContain('internal addresses');
    });
  });
});
