/**
 * Auth State Management Tests
 * Tests atomic state consumption and cleanup
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Storage for tracking SQL calls across all D1Adapter instances
const sqlTracker = {
  calls: [] as { method: string; sql: string; params: unknown[] }[],
  reset() {
    this.calls.length = 0;
  },
};

// Create hoisted mocks that can be configured in tests
const { mockExecute, mockQueryOne, MockD1Adapter } = vi.hoisted(() => {
  // These are the actual mock functions that tests can configure
  const executeMock = vi.fn().mockResolvedValue({ rowsAffected: 1 });
  const queryOneMock = vi.fn().mockResolvedValue(null);

  // Create a class that wraps the mock functions and tracks calls
  class D1AdapterClass {
    execute = (sql: string, params?: unknown[]) => {
      sqlTracker.calls.push({ method: 'execute', sql, params: params || [] });
      return executeMock(sql, params);
    };

    queryOne = (sql: string, params?: unknown[]) => {
      sqlTracker.calls.push({ method: 'queryOne', sql, params: params || [] });
      return queryOneMock(sql, params);
    };

    query = vi.fn().mockResolvedValue([]);
  }

  return {
    mockExecute: executeMock,
    mockQueryOne: queryOneMock,
    MockD1Adapter: D1AdapterClass,
  };
});

// Mock @authrim/ar-lib-core to prevent Cloudflare Workers imports
vi.mock('@authrim/ar-lib-core', () => ({
  D1Adapter: MockD1Adapter,
  resolveAuthCorePersistenceAdapterFromEnv: vi.fn().mockResolvedValue(new MockD1Adapter()),
  createLogger: () => ({
    module: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  }),
}));

import {
  requestScopeOf,
  validRequestScope,
  withClientState,
  clientStateOf,
  storeAuthState,
  consumeAuthState,
  cleanupExpiredStates,
  getStateExpiresAt,
  getAuthStateCookieName,
  matchesAuthStateCookie,
  setAuthStateRequestObject,
  getAuthStateRequestObject,
} from '../utils/state';
import type { Env } from '@authrim/ar-lib-core';

describe('Auth State Management', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sqlTracker.reset();
    // Reset mock implementations to defaults
    mockExecute.mockResolvedValue({ rowsAffected: 1 });
    mockQueryOne.mockResolvedValue(null);
  });

  it('round trips RP state without replacing the random, cookie-bound upstream state', () => {
    const rp = 'state 日本語 +/?=';
    const state = withClientState('random-upstream', rp);
    expect(state.startsWith('random-upstream.')).toBe(true);
    expect(clientStateOf(state)).toBe(rp);
    expect(withClientState('legacy')).toBe('legacy');
    for (const malformed of ['legacy', 'a.***', 'a.b.c', 'a._w'])
      expect(clientStateOf(malformed)).toBeUndefined();
    expect(() => withClientState('random', 'a'.repeat(513))).toThrow();
  });

  it('keeps the Authrim scope distinct from RP state and supports earlier state formats', () => {
    const state = withClientState('upstream', 'rp-state', 'openid api:read offline_access');
    expect(clientStateOf(state)).toBe('rp-state');
    expect(requestScopeOf(state)).toBe('openid api:read offline_access');
    expect(requestScopeOf(withClientState('upstream', 'rp-state'))).toBeUndefined();
    expect(clientStateOf(withClientState('upstream', undefined, 'openid'))).toBeUndefined();
    expect(requestScopeOf(withClientState('upstream', undefined, 'openid'))).toBe('openid');
    for (const invalid of ['', 'openid\nemail', 'openid "email', 'a'.repeat(2049)])
      expect(validRequestScope(invalid)).toBe(false);
  });

  describe('browser binding', () => {
    it('uses a distinct non-plaintext cookie name for each state', async () => {
      const first = await getAuthStateCookieName('state-one');
      const second = await getAuthStateCookieName('state-two');

      expect(first).toMatch(/^authrim_external_state_[a-f0-9]{64}$/);
      expect(first).not.toContain('state-one');
      expect(second).not.toBe(first);
    });

    it('requires the initiating browser cookie to match the callback state', () => {
      expect(matchesAuthStateCookie('expected-state', 'expected-state')).toBe(true);
      expect(matchesAuthStateCookie('expected-state', 'attacker-state')).toBe(false);
      expect(matchesAuthStateCookie('expected-state', undefined)).toBe(false);
    });
  });

  describe('storeAuthState', () => {
    it('should store auth state with all required fields', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      const stateData = {
        tenantId: 'test-tenant',
        clientId: 'authrim-client',
        providerId: 'google-provider',
        state: 'random-state-value',
        nonce: 'random-nonce',
        codeVerifier: 'pkce-verifier',
        codeChallenge: 'pkce-challenge',
        redirectUri: 'https://example.com/callback',
        expiresAt: Date.now() + 600000,
      };

      await storeAuthState(mockEnv, stateData);

      // Verify execute was called
      const executeCalls = sqlTracker.calls.filter((c) => c.method === 'execute');
      expect(executeCalls.length).toBeGreaterThan(0);

      // Verify INSERT SQL was called
      const insertCall = executeCalls.find((c) =>
        c.sql.includes('INSERT INTO external_idp_auth_states')
      );
      expect(insertCall).toBeDefined();

      // Check params contain expected values
      expect(insertCall!.params).toContain('test-tenant');
      expect(insertCall!.params).toContain('authrim-client');
      expect(insertCall!.params).toContain('google-provider');
      expect(insertCall!.params).toContain('random-state-value');
      expect(insertCall!.params).toContain('random-nonce');
      expect(insertCall!.params).toContain('pkce-verifier');
      expect(insertCall!.params).toContain('pkce-challenge');
    });

    it('should store auth state with optional fields as null', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      const stateData = {
        tenantId: 'default',
        providerId: 'github-provider',
        state: 'state-value',
        redirectUri: 'https://example.com/callback',
        expiresAt: Date.now() + 600000,
        // Optional fields not provided
      };

      await storeAuthState(mockEnv, stateData);

      const insertCall = sqlTracker.calls.find((c) =>
        c.sql.includes('INSERT INTO external_idp_auth_states')
      );
      expect(insertCall).toBeDefined();

      // Optional fields should be null (nonce, codeVerifier, userId, sessionId, etc.)
      const nullCount = insertCall!.params.filter((v) => v === null).length;
      expect(nullCount).toBeGreaterThanOrEqual(3);
    });

    it('should store max_age when provided', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      const stateData = {
        tenantId: 'default',
        providerId: 'google-provider',
        state: 'state-value',
        nonce: 'nonce-value',
        codeVerifier: 'verifier',
        redirectUri: 'https://example.com/callback',
        maxAge: 300, // 5 minutes
        expiresAt: Date.now() + 600000,
      };

      await storeAuthState(mockEnv, stateData);

      const insertCall = sqlTracker.calls.find((c) =>
        c.sql.includes('INSERT INTO external_idp_auth_states')
      );
      expect(insertCall).toBeDefined();
      expect(insertCall!.params).toContain(300);
    });

    it('should store prompt when provided', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      const stateData = {
        tenantId: 'default',
        providerId: 'google-provider',
        state: 'state-value',
        nonce: 'nonce-value',
        codeVerifier: 'verifier',
        redirectUri: 'https://example.com/callback',
        prompt: 'none', // Silent Auth
        expiresAt: Date.now() + 600000,
      };

      await storeAuthState(mockEnv, stateData);

      const insertCall = sqlTracker.calls.find((c) =>
        c.sql.includes('INSERT INTO external_idp_auth_states')
      );
      expect(insertCall).toBeDefined();
      expect(insertCall!.params).toContain('none');
    });

    it('should store enableSso as 1 when true', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      const stateData = {
        tenantId: 'default',
        providerId: 'google-provider',
        state: 'state-value',
        redirectUri: 'https://example.com/callback',
        enableSso: true,
        expiresAt: Date.now() + 600000,
      };

      await storeAuthState(mockEnv, stateData);

      const insertCall = sqlTracker.calls.find((c) =>
        c.sql.includes('INSERT INTO external_idp_auth_states')
      );
      expect(insertCall).toBeDefined();
      expect(insertCall!.params).toContain(1);
    });

    it('should store enableSso as 0 when false', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      const stateData = {
        tenantId: 'default',
        providerId: 'google-provider',
        state: 'state-value',
        redirectUri: 'https://example.com/callback',
        enableSso: false, // Direct Auth
        expiresAt: Date.now() + 600000,
      };

      await storeAuthState(mockEnv, stateData);

      const insertCall = sqlTracker.calls.find((c) =>
        c.sql.includes('INSERT INTO external_idp_auth_states')
      );
      expect(insertCall).toBeDefined();
      expect(insertCall!.params).toContain(0);
    });

    it('should store enableSso as 1 when undefined (default)', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      const stateData = {
        tenantId: 'default',
        providerId: 'google-provider',
        state: 'state-value',
        redirectUri: 'https://example.com/callback',
        // enableSso not provided - should default to 1
        expiresAt: Date.now() + 600000,
      };

      await storeAuthState(mockEnv, stateData);

      const insertCall = sqlTracker.calls.find((c) =>
        c.sql.includes('INSERT INTO external_idp_auth_states')
      );
      expect(insertCall).toBeDefined();
      expect(insertCall!.params).toContain(1);
    });
  });

  describe('the invitation a sign-in carries', () => {
    it('is stored with the state and read back when the state is consumed', async () => {
      const mockEnv = { DB: {} } as unknown as Env;
      const now = Date.now();

      await storeAuthState(mockEnv, {
        tenantId: 'default',
        clientId: 'authrim-client',
        providerId: 'google',
        state: 'invited-state',
        redirectUri: 'https://example.com/callback',
        inviteId: 'invite-1',
        inviteReservationId: 'inr-1',
        expiresAt: now + 600000,
      });
      const insert = sqlTracker.calls.find((c) =>
        c.sql.includes('INSERT INTO external_idp_auth_states')
      );
      const columns = insert!.sql
        .slice(insert!.sql.indexOf('(') + 1, insert!.sql.indexOf(')'))
        .split(',')
        .map((column) => column.trim());
      expect(insert!.params[columns.indexOf('invite_id')]).toBe('invite-1');
      expect(insert!.params[columns.indexOf('invite_reservation_id')]).toBe('inr-1');
      expect(columns).toHaveLength(insert!.params.length);

      mockExecute.mockResolvedValueOnce({ rowsAffected: 1 });
      mockQueryOne.mockResolvedValueOnce({
        id: 'state-id',
        tenant_id: 'default',
        client_id: 'authrim-client',
        provider_id: 'google',
        state: 'invited-state',
        redirect_uri: 'https://example.com/callback',
        invite_id: 'invite-1',
        invite_reservation_id: 'inr-1',
        expires_at: now + 300000,
        created_at: now - 60000,
        consumed_at: now,
      });
      const consumed = await consumeAuthState(mockEnv, 'default', 'invited-state');

      expect(consumed).toMatchObject({ inviteId: 'invite-1', inviteReservationId: 'inr-1' });
    });
  });

  describe('consumeAuthState', () => {
    it('should consume valid state atomically', async () => {
      const mockEnv = { DB: {} } as unknown as Env;
      const now = Date.now();

      // First call (execute) succeeds with rowsAffected: 1
      mockExecute.mockResolvedValueOnce({ rowsAffected: 1 });

      // Second call (queryOne) returns the consumed state
      mockQueryOne.mockResolvedValueOnce({
        id: 'state-id',
        tenant_id: 'default',
        client_id: 'authrim-client',
        provider_id: 'google',
        state: 'valid-state',
        nonce: 'nonce',
        code_verifier: 'verifier',
        code_challenge: 'challenge',
        redirect_uri: 'https://example.com/callback',
        user_id: null,
        session_id: null,
        original_auth_request: null,
        max_age: null,
        acr_values: null,
        expires_at: now + 300000,
        created_at: now - 60000,
        consumed_at: now,
      });

      const result = await consumeAuthState(mockEnv, 'default', 'valid-state');

      expect(result).not.toBeNull();
      expect(result?.state).toBe('valid-state');
      expect(result?.clientId).toBe('authrim-client');
      expect(result?.nonce).toBe('nonce');
      expect(result?.codeVerifier).toBe('verifier');
      expect(result?.codeChallenge).toBe('challenge');

      // Verify UPDATE was called with correct conditions
      const updateCall = sqlTracker.calls.find((c) =>
        c.sql.includes('UPDATE external_idp_auth_states')
      );
      expect(updateCall).toBeDefined();
      expect(updateCall!.sql).toContain('tenant_id = ?');
      expect(updateCall!.sql).toContain('consumed_at IS NULL');
    });

    it('should return null for already consumed state', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      // Simulate state already consumed (UPDATE affects 0 rows)
      mockExecute.mockResolvedValueOnce({ rowsAffected: 0 });

      const result = await consumeAuthState(mockEnv, 'default', 'already-consumed-state');

      expect(result).toBeNull();
      // Should not attempt SELECT if UPDATE failed
      const queryOneCalls = sqlTracker.calls.filter((c) => c.method === 'queryOne');
      expect(queryOneCalls.length).toBe(0);
    });

    it('should return null for expired state', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      // Simulate expired state (UPDATE affects 0 rows)
      mockExecute.mockResolvedValueOnce({ rowsAffected: 0 });

      const result = await consumeAuthState(mockEnv, 'default', 'expired-state');

      expect(result).toBeNull();
    });

    it('should return null for non-existent state', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      // Simulate non-existent state (UPDATE affects 0 rows)
      mockExecute.mockResolvedValueOnce({ rowsAffected: 0 });

      const result = await consumeAuthState(mockEnv, 'default', 'nonexistent-state');

      expect(result).toBeNull();
    });

    it('should include max_age in returned state', async () => {
      const mockEnv = { DB: {} } as unknown as Env;
      const now = Date.now();

      mockExecute.mockResolvedValueOnce({ rowsAffected: 1 });
      mockQueryOne.mockResolvedValueOnce({
        id: 'state-id',
        tenant_id: 'default',
        provider_id: 'google',
        state: 'state-with-maxage',
        nonce: 'nonce',
        code_verifier: 'verifier',
        redirect_uri: 'https://example.com/callback',
        user_id: null,
        session_id: null,
        original_auth_request: null,
        max_age: 300, // 5 minutes
        acr_values: null,
        expires_at: now + 300000,
        created_at: now - 60000,
        consumed_at: now,
      });

      const result = await consumeAuthState(mockEnv, 'default', 'state-with-maxage');

      expect(result).not.toBeNull();
      expect(result?.maxAge).toBe(300);
    });

    it('should include prompt in returned state', async () => {
      const mockEnv = { DB: {} } as unknown as Env;
      const now = Date.now();

      mockExecute.mockResolvedValueOnce({ rowsAffected: 1 });
      mockQueryOne.mockResolvedValueOnce({
        id: 'state-id',
        tenant_id: 'default',
        provider_id: 'google',
        state: 'state-with-prompt',
        nonce: 'nonce',
        code_verifier: 'verifier',
        code_challenge: 'challenge',
        redirect_uri: 'https://example.com/callback',
        user_id: null,
        session_id: null,
        original_auth_request: null,
        max_age: null,
        acr_values: null,
        prompt: 'none',
        enable_sso: 1,
        expires_at: now + 300000,
        created_at: now - 60000,
        consumed_at: now,
      });

      const result = await consumeAuthState(mockEnv, 'default', 'state-with-prompt');

      expect(result).not.toBeNull();
      expect(result?.prompt).toBe('none');
    });

    it('should include enableSso in returned state', async () => {
      const mockEnv = { DB: {} } as unknown as Env;
      const now = Date.now();

      mockExecute.mockResolvedValueOnce({ rowsAffected: 1 });
      mockQueryOne.mockResolvedValueOnce({
        id: 'state-id',
        tenant_id: 'default',
        provider_id: 'google',
        state: 'state-with-enable-sso',
        nonce: 'nonce',
        code_verifier: 'verifier',
        redirect_uri: 'https://example.com/callback',
        user_id: null,
        session_id: null,
        original_auth_request: null,
        max_age: null,
        acr_values: null,
        prompt: null,
        enable_sso: 0, // SSO disabled
        expires_at: now + 300000,
        created_at: now - 60000,
        consumed_at: now,
      });

      const result = await consumeAuthState(mockEnv, 'default', 'state-with-enable-sso');

      expect(result).not.toBeNull();
      expect(result?.enableSso).toBe(false);
    });
  });

  describe('atomic consumption guarantees', () => {
    it('should prevent double consumption via UPDATE condition', async () => {
      const mockEnv = { DB: {} } as unknown as Env;
      const now = Date.now();
      let consumptionCount = 0;

      // First call succeeds, second call fails
      mockExecute.mockImplementation(async () => {
        if (consumptionCount === 0) {
          consumptionCount++;
          return { rowsAffected: 1 };
        }
        return { rowsAffected: 0 }; // Already consumed
      });

      mockQueryOne.mockResolvedValue({
        id: 'state-id',
        tenant_id: 'default',
        provider_id: 'google',
        state: 'race-condition-state',
        nonce: 'nonce',
        code_verifier: 'verifier',
        redirect_uri: 'https://example.com/callback',
        user_id: null,
        session_id: null,
        original_auth_request: null,
        max_age: null,
        acr_values: null,
        expires_at: now + 300000,
        created_at: now - 60000,
        consumed_at: now,
      });

      // Simulate concurrent requests
      const [result1, result2] = await Promise.all([
        consumeAuthState(mockEnv, 'default', 'race-condition-state'),
        consumeAuthState(mockEnv, 'default', 'race-condition-state'),
      ]);

      // Only one should succeed
      const successCount = [result1, result2].filter((r) => r !== null).length;
      expect(successCount).toBe(1);
    });
  });

  describe('request object binding', () => {
    it('binds and reads a request object only for a live unconsumed tenant/provider state', async () => {
      const env = { DB: {} } as unknown as Env;
      await setAuthStateRequestObject(
        env,
        'tenant-1',
        'provider-1',
        'state-1',
        'header.payload.signature'
      );
      const update = sqlTracker.calls.find(
        (call) => call.method === 'execute' && call.sql.includes('SET original_auth_request')
      );
      expect(update?.sql).toContain('tenant_id = ?');
      expect(update?.sql).toContain('provider_id = ?');
      expect(update?.sql).toContain('consumed_at IS NULL');
      expect(update?.params.slice(0, 4)).toEqual([
        'header.payload.signature',
        'tenant-1',
        'provider-1',
        'state-1',
      ]);

      mockQueryOne.mockResolvedValueOnce({ original_auth_request: 'header.payload.signature' });
      expect(await getAuthStateRequestObject(env, 'tenant-1', 'provider-1', 'state-1')).toBe(
        'header.payload.signature'
      );
      const select = sqlTracker.calls.find(
        (call) => call.method === 'queryOne' && call.sql.includes('original_auth_request')
      );
      expect(select?.sql).toContain('expires_at > ?');
      expect(select?.sql).toContain('consumed_at IS NULL');
    });

    it('rejects a request object update when the state boundary does not match', async () => {
      mockExecute.mockResolvedValueOnce({ rowsAffected: 0 });
      await expect(
        setAuthStateRequestObject(
          { DB: {} } as unknown as Env,
          'other-tenant',
          'provider-1',
          'state-1',
          'jwt'
        )
      ).rejects.toThrow('Unable to bind request object');
    });
  });

  describe('cleanupExpiredStates', () => {
    it('should delete expired and consumed states', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      mockExecute.mockResolvedValueOnce({ rowsAffected: 5 });

      const deleted = await cleanupExpiredStates(mockEnv);

      expect(deleted).toBe(5);

      // Verify DELETE SQL was called with correct conditions
      const deleteCall = sqlTracker.calls.find((c) =>
        c.sql.includes('DELETE FROM external_idp_auth_states')
      );
      expect(deleteCall).toBeDefined();
      expect(deleteCall!.sql).toContain('expires_at <');
      expect(deleteCall!.sql).toContain('consumed_at IS NOT NULL');
    });

    it('should return 0 when no states to cleanup', async () => {
      const mockEnv = { DB: {} } as unknown as Env;

      mockExecute.mockResolvedValueOnce({ rowsAffected: 0 });

      const deleted = await cleanupExpiredStates(mockEnv);

      expect(deleted).toBe(0);
    });
  });

  describe('getStateExpiresAt', () => {
    it('should return expiration time 10 minutes in the future', () => {
      const before = Date.now();
      const expiresAt = getStateExpiresAt();
      const after = Date.now();

      const expectedMinMs = before + 600 * 1000; // 10 minutes
      const expectedMaxMs = after + 600 * 1000;

      expect(expiresAt).toBeGreaterThanOrEqual(expectedMinMs);
      expect(expiresAt).toBeLessThanOrEqual(expectedMaxMs);
    });
  });
});

describe('Security considerations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sqlTracker.reset();
    mockExecute.mockResolvedValue({ rowsAffected: 0 });
  });

  it('should use UPDATE...WHERE consumed_at IS NULL for atomic consumption', async () => {
    // This test documents the security requirement
    // The SQL must include consumed_at IS NULL to prevent replay attacks
    const mockEnv = { DB: {} } as unknown as Env;

    await consumeAuthState(mockEnv, 'default', 'test-state');

    const updateCall = sqlTracker.calls.find(
      (c) => c.method === 'execute' && c.sql.includes('UPDATE')
    );

    expect(updateCall).toBeDefined();
    expect(updateCall!.sql).toContain('consumed_at IS NULL');
    expect(updateCall!.sql).toContain('SET consumed_at');
    expect(updateCall!.sql).toContain('expires_at >');
  });
});
