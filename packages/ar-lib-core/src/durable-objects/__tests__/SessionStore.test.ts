/**
 * SessionStore Durable Object Unit Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SESSION_CLIENT_NAMESPACE_VERSION, SessionStore, type Session } from '../SessionStore.ts';
import type { Env } from '../../types/env';

const securityRegressionIt =
  process.env.AUTHRIM_SECURITY_REGRESSION_SUITE === 'true' ? it : it.skip;

const runtimeDataContextMocks = vi.hoisted(() => ({
  resolveAccountCoreDataContext: vi.fn(),
}));

const sessionRevocationStub = {
  registerSessionRpc: vi.fn(),
  unregisterSessionRpc: vi.fn(),
  updateSessionExpirationRpc: vi.fn(),
  getRevokedAfterRpc: vi.fn(),
  getSessionValidationStateRpc: vi.fn(),
  revokeAllRpc: vi.fn(),
  getLastLoginAtRpc: vi.fn(),
};

const lifecycleGate = vi.hoisted(() => ({
  read: vi.fn(),
  settle: vi.fn(),
}));
vi.mock('../../services/account-lifecycle/gate-reader', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCoreAccountLifecycleGateReader: () => lifecycleGate,
}));

vi.mock('../../services/runtime-data-context', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveAccountCoreDataContext: runtimeDataContextMocks.resolveAccountCoreDataContext,
}));

// Mock DurableObjectState
class MockDurableObjectState implements Partial<DurableObjectState> {
  private _storage = new Map<string, unknown>();
  private failSessionWrite = false;
  id!: DurableObjectId;
  storage: DurableObjectStorage;

  constructor() {
    this.storage = {
      get: <T>(key: string): Promise<T | undefined> => {
        return Promise.resolve(this._storage.get(key) as T | undefined);
      },
      put: (keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void> => {
        if (typeof keyOrEntries === 'string') {
          if (this.failSessionWrite && keyOrEntries.startsWith('session:')) {
            this.failSessionWrite = false;
            return Promise.reject(new Error('simulated_session_storage_failure'));
          }
          this._storage.set(keyOrEntries, value);
        } else {
          Object.entries(keyOrEntries).forEach(([k, v]) => this._storage.set(k, v));
        }
        return Promise.resolve();
      },
      delete: (keyOrKeys: string | string[]): Promise<boolean | number> => {
        if (typeof keyOrKeys === 'string') {
          const existed = this._storage.has(keyOrKeys);
          this._storage.delete(keyOrKeys);
          return Promise.resolve(existed);
        } else {
          let count = 0;
          keyOrKeys.forEach((key) => {
            if (this._storage.delete(key)) count++;
          });
          return Promise.resolve(count);
        }
      },
      deleteAll: (): Promise<void> => {
        this._storage.clear();
        return Promise.resolve();
      },
      list: <T>(options?: { prefix?: string }): Promise<Map<string, T>> => {
        return Promise.resolve(
          new Map(
            [...this._storage.entries()].filter(([key]) =>
              options?.prefix ? key.startsWith(options.prefix) : true
            ) as [string, T][]
          )
        );
      },
      transaction: <T>(closure: (txn: DurableObjectStorage) => Promise<T>): Promise<T> => {
        return closure(this.storage);
      },
      getAlarm: (): Promise<number | null> => {
        return Promise.resolve(null);
      },
      setAlarm: (): Promise<void> => {
        return Promise.resolve();
      },
      deleteAlarm: (): Promise<void> => {
        return Promise.resolve();
      },
      sync: (): Promise<void> => {
        return Promise.resolve();
      },
      transactionSync: <T>(closure: () => T): T => {
        return closure();
      },
      sql: {} as SqlStorage,
      kv: {} as KVNamespace,
      getCurrentBookmark: (): string => '',
      getBookmarkForTime: (): string => '',
      onNextSessionRestoreBookmark: (): void => {},
    } as unknown as DurableObjectStorage;
  }

  rejectNextSessionWrite(): void {
    this.failSessionWrite = true;
  }

  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }

  waitUntil(): void {
    // No-op for testing
  }
}

// Mock Env
const createMockD1 = (overrides: Partial<D1Database> = {}): D1Database =>
  ({
    prepare: vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnThis(),
      first: vi.fn().mockResolvedValue(null),
      all: vi.fn().mockResolvedValue({ results: [] }),
      run: vi.fn().mockResolvedValue({}),
    }),
    batch: vi.fn().mockResolvedValue([]),
    ...overrides,
  }) as unknown as D1Database;

const createMockEnv = (): Env =>
  ({
    DB: createMockD1(),
    SESSION_REVOCATION_STORE: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => sessionRevocationStub),
    },
    // Add other required Env properties as needed
  }) as Env;

describe('SessionStore', () => {
  let sessionStore: SessionStore;
  let mockState: MockDurableObjectState;
  let mockEnv: Env;

  beforeEach(() => {
    runtimeDataContextMocks.resolveAccountCoreDataContext.mockReset();
    lifecycleGate.read.mockReset();
    lifecycleGate.settle.mockReset();
    lifecycleGate.read.mockResolvedValue({
      lifecycleState: 'active',
      subjectLifecycleState: 'active',
      directoryPublicationState: 'active',
    });
    lifecycleGate.settle.mockResolvedValue(undefined);
    for (const mock of Object.values(sessionRevocationStub)) mock.mockReset();
    sessionRevocationStub.registerSessionRpc.mockResolvedValue({
      revokedAfterMs: null,
      revocationBoundAtMs: Date.now(),
    });
    sessionRevocationStub.unregisterSessionRpc.mockResolvedValue(true);
    sessionRevocationStub.updateSessionExpirationRpc.mockResolvedValue(true);
    sessionRevocationStub.getRevokedAfterRpc.mockResolvedValue(null);
    sessionRevocationStub.getSessionValidationStateRpc.mockResolvedValue({
      revokedAfterMs: null,
      lifecycle: 'active',
    });
    sessionRevocationStub.revokeAllRpc.mockResolvedValue(Date.now());
    sessionRevocationStub.getLastLoginAtRpc.mockResolvedValue(null);
    mockState = new MockDurableObjectState();
    mockEnv = createMockEnv();
    sessionStore = new SessionStore(mockState as unknown as DurableObjectState, mockEnv);
  });

  describe('updates conditional on the data read', () => {
    const id = '0_evidence_update';
    it('writes while the fields still hold what was read, and only then', async () => {
      await sessionStore.createSessionRpc(id, 'user', 3600, { amr: ['totp'] }, 'tenant');

      const written = await sessionStore.updateSessionDataRpc(
        id,
        { amr: ['pwd', 'totp'], proven_at: 5 },
        { ifDataMatches: { amr: ['totp'], proven_at: undefined } }
      );
      expect(written?.data).toMatchObject({ amr: ['pwd', 'totp'], proven_at: 5 });

      const stale = await sessionStore.updateSessionDataRpc(
        id,
        { amr: ['otp', 'totp'], proven_at: 7 },
        { ifDataMatches: { amr: ['totp'], proven_at: undefined } }
      );
      expect(stale?.data).toMatchObject({ amr: ['pwd', 'totp'], proven_at: 5 });
      expect((await mockState.storage.get<Session>(`session:${id}`))?.data).toMatchObject({
        amr: ['pwd', 'totp'],
        proven_at: 5,
      });
    });
  });

  describe('conditional guest upgrade session repair', () => {
    const id = '0_guest_repair';
    const repair = { is_guest_session: false, authTime: 100, amr: ['otp'] };
    it('repairs a guest once while preserving unrelated metadata', async () => {
      await sessionStore.createSessionRpc(
        id,
        'guest',
        3600,
        { is_guest_session: true, client_id: 'client' },
        'tenant'
      );
      const result = await sessionStore.updateSessionDataRpc(id, repair, {
        onlyIfGuestSession: true,
      });
      expect(result?.data).toMatchObject({ ...repair, client_id: 'client' });
      const retry = await sessionStore.updateSessionDataRpc(
        id,
        { ...repair, authTime: 999 },
        { onlyIfGuestSession: true }
      );
      expect(retry?.data?.authTime).toBe(100);
    });
    it('merges an unrelated delayed update into the latest session instead of restoring guest data', async () => {
      const stale = await sessionStore.createSessionRpc(
        id,
        'guest',
        3600,
        { is_guest_session: true },
        'tenant'
      );
      await sessionStore.updateSessionDataRpc(id, repair, { onlyIfGuestSession: true });
      vi.spyOn(sessionStore, 'getSession').mockResolvedValueOnce(stale);
      const result = await sessionStore.updateSessionDataRpc(id, { client_id: 'client' });
      expect(result?.data).toMatchObject({ ...repair, client_id: 'client' });
    });
    it('preserves newer authentication written after the initiating read', async () => {
      const stale = await sessionStore.createSessionRpc(
        id,
        'guest',
        3600,
        { is_guest_session: true },
        'tenant'
      );
      await sessionStore.updateSessionDataRpc(id, {
        is_guest_session: false,
        authTime: 500,
        amr: ['webauthn'],
      });
      vi.spyOn(sessionStore, 'getSession').mockResolvedValueOnce(stale);
      const result = await sessionStore.updateSessionDataRpc(id, repair, {
        onlyIfGuestSession: true,
      });
      expect(result?.data).toMatchObject({ authTime: 500, amr: ['webauthn'] });
      expect((await mockState.storage.get<Session>(`session:${id}`))?.data?.authTime).toBe(500);
    });
    it.each(['deleted', 'expired'])(
      'does not recreate a session that became %s after validation',
      async (state) => {
        const stale = await sessionStore.createSessionRpc(
          id,
          'guest',
          3600,
          { is_guest_session: true },
          'tenant'
        );
        if (state === 'deleted') await mockState.storage.delete(`session:${id}`);
        else await mockState.storage.put(`session:${id}`, { ...stale, expiresAt: Date.now() });
        vi.spyOn(sessionStore, 'getSession').mockResolvedValueOnce(stale);
        expect(
          await sessionStore.updateSessionDataRpc(id, repair, { onlyIfGuestSession: true })
        ).toBeNull();
        const persisted = await mockState.storage.get<Session>(`session:${id}`);
        expect(persisted?.data?.is_guest_session).not.toBe(false);
      }
    );
  });

  describe('Session Creation', () => {
    it('should create a new session with valid data', async () => {
      const sessionId = '0_session_test_123';
      const request = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          userId: 'user_123',
          ttl: 3600,
          tenantId: 'default',
          data: { amr: ['pwd'] },
        }),
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(201);

      const body = (await response.json()) as any;
      expect(body).toHaveProperty('id', sessionId);
      expect(body).toHaveProperty('userId', 'user_123');
      expect(body).toHaveProperty('accountId', 'account:user_123');
      expect(body).toHaveProperty('expiresAt');
      expect(body).toHaveProperty('createdAt');
    });

    securityRegressionIt(
      '[security regression][AO-19] revokes a stored session that predates the RP-specific SID namespace',
      async () => {
        const sessionId = '0_session_legacy_sid_namespace';
        const current = await sessionStore.createSessionRpc(
          sessionId,
          'user_legacy',
          3600,
          undefined,
          'default'
        );
        expect(current.sessionClientNamespaceVersion).toBe(SESSION_CLIENT_NAMESPACE_VERSION);
        const { sessionClientNamespaceVersion: _version, ...legacySession } = current;
        await mockState.storage.put(`session:${sessionId}`, legacySession);

        // Reconstruct the actor so the persisted predeployment shape, rather than
        // the in-memory current record, is authoritative.
        sessionStore = new SessionStore(mockState as unknown as DurableObjectState, mockEnv);

        await expect(sessionStore.getSessionRpc(sessionId)).resolves.toBeNull();
        await expect(mockState.storage.get(`session:${sessionId}`)).resolves.toBeUndefined();
        expect(sessionRevocationStub.unregisterSessionRpc).toHaveBeenCalledWith(
          'default',
          'user_legacy',
          'account:user_legacy',
          sessionId
        );
      }
    );

    it('compensates the revocation index when authoritative session storage fails', async () => {
      mockState.rejectNextSessionWrite();

      await expect(
        sessionStore.createSessionRpc(
          '0_session_storage_failure',
          'user_123',
          3600,
          undefined,
          'tenant-a'
        )
      ).rejects.toThrow('session_storage_write_failed');
      expect(sessionRevocationStub.unregisterSessionRpc).toHaveBeenCalledWith(
        'tenant-a',
        'user_123',
        'account:user_123',
        '0_session_storage_failure'
      );
      await expect(
        mockState.storage.get('session:0_session_storage_failure')
      ).resolves.toBeUndefined();
    });

    it('should reject creation without required fields', async () => {
      const request = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: '0_session_missing_ttl',
          userId: 'user_123',
          // Missing ttl
        }),
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(400);

      const body = (await response.json()) as any;
      expect(body).toHaveProperty('error');
    });

    it('should reject creation without tenantId', async () => {
      const request = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: '0_session_missing_tenant',
          userId: 'user_123',
          ttl: 3600,
        }),
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(400);

      const body = (await response.json()) as any;
      expect(body.error).toContain('tenantId');
    });

    it('should reject a mismatched tenant after the DO context is established', async () => {
      await sessionStore.createSessionRpc(
        '0_session_tenant_context',
        'user_123',
        3600,
        undefined,
        'tenant-a'
      );

      await expect(
        sessionStore.createSessionRpc(
          '0_session_wrong_tenant',
          'user_456',
          3600,
          undefined,
          'tenant-b'
        )
      ).rejects.toThrow('SessionStore tenant context mismatch');
    });

    it('updates the trusted account route when an anonymous session subject changes', async () => {
      const created = await sessionStore.createSessionRpc(
        '0_session_upgrade',
        'anonymous-user',
        3600,
        { is_guest_session: true },
        'tenant-a'
      );
      expect(created.accountId).toBe('account:anonymous-user');

      const updated = await sessionStore.updateSessionUserIdRpc(
        '0_session_upgrade',
        'registered-user'
      );

      expect(updated).toMatchObject({
        userId: 'registered-user',
        accountId: 'account:registered-user',
      });
    });

    it('should use provided sessionId (sharding support)', async () => {
      const createSession = async (sessionId: string) => {
        const request = new Request('http://localhost/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, userId: 'user_123', ttl: 3600, tenantId: 'default' }),
        });
        const response = await sessionStore.fetch(request);
        const body = (await response.json()) as any;
        return body.id;
      };

      const id1 = await createSession('0_session_first');
      const id2 = await createSession('1_session_second');
      expect(id1).toBe('0_session_first');
      expect(id2).toBe('1_session_second');
      expect(id1).not.toBe(id2);
    });

    it('keeps sessions DO-authoritative without writing a D1 mirror', async () => {
      const metadataD1 = createMockD1();
      const usersD1 = createMockD1();
      runtimeDataContextMocks.resolveAccountCoreDataContext.mockResolvedValue({
        tenantId: 'tenant-a',
        accountId: 'account:user_123',
        coreDb: usersD1,
      });
      mockEnv = {
        ...createMockEnv(),
        DB: metadataD1,
      };
      sessionStore = new SessionStore(mockState as unknown as DurableObjectState, mockEnv);

      await sessionStore.createSessionRpc(
        '0_session_do_authoritative',
        'user_123',
        3600,
        undefined,
        'tenant-a'
      );

      expect(runtimeDataContextMocks.resolveAccountCoreDataContext).not.toHaveBeenCalled();
      expect(sessionRevocationStub.registerSessionRpc).toHaveBeenCalledWith(
        'tenant-a',
        'user_123',
        'account:user_123',
        expect.any(Number),
        '0_session_do_authoritative',
        expect.any(Number),
        { ipAddress: undefined, userAgent: undefined }
      );
      expect(usersD1.prepare).not.toHaveBeenCalled();
      expect(metadataD1.prepare).not.toHaveBeenCalled();
    });
  });

  describe('Session Retrieval', () => {
    it('rejects sessions that lack the Durable Object revocation binding', async () => {
      const usersD1 = createMockD1();
      runtimeDataContextMocks.resolveAccountCoreDataContext.mockResolvedValue({
        tenantId: 'tenant-a',
        accountId: 'account:user_123',
        coreDb: usersD1,
      });
      sessionStore = new SessionStore(mockState as unknown as DurableObjectState, createMockEnv());
      await sessionStore.createSessionRpc(
        '0_session_route_failure',
        'user_123',
        3600,
        undefined,
        'tenant-a'
      );
      const stored = await mockState.storage.get<Record<string, unknown>>(
        'session:0_session_route_failure'
      );
      await mockState.storage.put('session:0_session_route_failure', {
        ...stored,
        revocationAuthority: undefined,
        revocationBoundAtMs: undefined,
      });
      (sessionStore as unknown as { sessionCache: Map<string, unknown> }).sessionCache.clear();
      await expect(sessionStore.getSessionRpc('0_session_route_failure')).rejects.toThrow(
        'session_revocation_binding_invalid'
      );
    });

    it('rejects a newly routed session at the user-wide revocation epoch from its user DO', async () => {
      const usersD1 = createMockD1();
      runtimeDataContextMocks.resolveAccountCoreDataContext.mockResolvedValue({
        tenantId: 'tenant-a',
        accountId: 'account:user_123',
        coreDb: usersD1,
      });
      sessionRevocationStub.getSessionValidationStateRpc.mockResolvedValue({
        revokedAfterMs: Date.now() + 10_000,
        lifecycle: 'active',
      });
      sessionStore = new SessionStore(mockState as unknown as DurableObjectState, createMockEnv());
      await sessionStore.createSessionRpc(
        '0_session_revoked_at_epoch',
        'user_123',
        3600,
        undefined,
        'tenant-a'
      );

      await expect(sessionStore.getSessionRpc('0_session_revoked_at_epoch')).resolves.toBeNull();
      expect(sessionRevocationStub.getSessionValidationStateRpc).toHaveBeenCalledWith(
        'tenant-a',
        'user_123',
        'account:user_123'
      );
    });

    it('rejects an otherwise-current session when the account lifecycle is restricted', async () => {
      sessionStore = new SessionStore(mockState as unknown as DurableObjectState, createMockEnv());
      await sessionStore.createSessionRpc(
        '0_session_restricted_account',
        'user_123',
        3600,
        undefined,
        'tenant-a'
      );
      sessionRevocationStub.getSessionValidationStateRpc.mockResolvedValue({
        revokedAfterMs: null,
        lifecycle: 'suspended',
      });

      await expect(sessionStore.getSessionRpc('0_session_restricted_account')).resolves.toBeNull();
    });

    it('does not consult the identity Core route for an invalid revocation binding', async () => {
      const usersD1 = createMockD1();
      runtimeDataContextMocks.resolveAccountCoreDataContext.mockResolvedValue({
        tenantId: 'tenant-a',
        accountId: 'account:user_123',
        coreDb: usersD1,
      });
      sessionStore = new SessionStore(mockState as unknown as DurableObjectState, createMockEnv());
      await sessionStore.createSessionRpc(
        '0_session_cross_tenant_core',
        'user_123',
        3600,
        undefined,
        'tenant-a'
      );
      const stored = await mockState.storage.get<Record<string, unknown>>(
        'session:0_session_cross_tenant_core'
      );
      await mockState.storage.put('session:0_session_cross_tenant_core', {
        ...stored,
        revocationAuthority: undefined,
        revocationBoundAtMs: undefined,
      });
      (sessionStore as unknown as { sessionCache: Map<string, unknown> }).sessionCache.clear();
      runtimeDataContextMocks.resolveAccountCoreDataContext.mockClear();

      await expect(sessionStore.getSessionRpc('0_session_cross_tenant_core')).rejects.toThrow(
        'session_revocation_binding_invalid'
      );
      expect(runtimeDataContextMocks.resolveAccountCoreDataContext).not.toHaveBeenCalled();
    });

    it('fails closed when the user-wide revocation DO cannot be read', async () => {
      await sessionStore.createSessionRpc(
        '0_session_revocation_epoch_failure',
        'user_123',
        3600,
        undefined,
        'tenant-a'
      );
      sessionRevocationStub.getSessionValidationStateRpc.mockRejectedValueOnce(
        new Error('DO unavailable')
      );

      await expect(
        sessionStore.getSessionRpc('0_session_revocation_epoch_failure')
      ).rejects.toThrow('session_revocation_store_unavailable');
    });

    it('fails closed before revocation lookup when stored tenant binding is corrupted', async () => {
      const sessionId = '0_session_corrupt_tenant';
      await sessionStore.createSessionRpc(sessionId, 'user_123', 3600, undefined, 'tenant-a');
      const stored = await mockState.storage.get<Session>(`session:${sessionId}`);
      await mockState.storage.put(`session:${sessionId}`, { ...stored, tenantId: 'tenant-b' });
      (sessionStore as unknown as { sessionCache: Map<string, unknown> }).sessionCache.clear();
      sessionRevocationStub.getSessionValidationStateRpc.mockClear();

      await expect(sessionStore.getSessionRpc(sessionId)).rejects.toThrow(
        'session_storage_binding_invalid'
      );
      expect(sessionRevocationStub.getSessionValidationStateRpc).not.toHaveBeenCalled();
    });

    it('rejects a cold session whose account does not match the durable route hint', async () => {
      const sessionId = '0_session_tampered_account_route';
      const expiresAt = Date.now() + 60_000;
      const statement = {
        bind: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue({
          id: sessionId,
          tenant_id: 'tenant-a',
          user_id: 'different-user',
          expires_at: Math.floor(expiresAt / 1000),
          created_at: Math.floor(Date.now() / 1000),
        }),
        all: vi.fn().mockResolvedValue({ results: [] }),
        run: vi.fn().mockResolvedValue({}),
      };
      const usersD1 = createMockD1({
        prepare: vi.fn().mockReturnValue(statement),
      });
      runtimeDataContextMocks.resolveAccountCoreDataContext.mockResolvedValue({
        tenantId: 'tenant-a',
        accountId: 'account:expected-user',
        coreDb: usersD1,
      });
      await mockState.storage.put('meta:tenant-context', 'tenant-a');
      await mockState.storage.put(`session-route:${sessionId}`, {
        tenantId: 'tenant-a',
        accountId: 'account:expected-user',
        expiresAt,
      });
      sessionStore = new SessionStore(mockState as unknown as DurableObjectState, createMockEnv());

      await expect(sessionStore.getSessionRpc(sessionId)).resolves.toBeNull();
    });

    it('should retrieve an existing session', async () => {
      // Create session
      const sessionId = '0_session_retrieval_test';
      const createRequest = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, userId: 'user_123', ttl: 3600, tenantId: 'default' }),
      });
      const createResponse = await sessionStore.fetch(createRequest);
      expect(createResponse.status).toBe(201);

      // Retrieve session
      const getRequest = new Request(`http://localhost/session/${sessionId}`, {
        method: 'GET',
      });
      const getResponse = await sessionStore.fetch(getRequest);
      expect(getResponse.status).toBe(200);

      const body = (await getResponse.json()) as any;
      expect(body.id).toBe(sessionId);
      expect(body.userId).toBe('user_123');
    });

    it('should return 404 for non-existent session', async () => {
      const request = new Request('http://localhost/session/session_nonexistent', {
        method: 'GET',
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(404);

      const body = (await response.json()) as any;
      expect(body).toHaveProperty('error');
    });

    it('should not return expired sessions', async () => {
      // Create session with very short TTL
      const sessionId = '0_session_expired_test';
      const createRequest = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, userId: 'user_123', ttl: -1, tenantId: 'default' }), // Already expired
      });
      const createResponse = await sessionStore.fetch(createRequest);
      expect(createResponse.status).toBe(201);

      // Try to retrieve expired session
      const getRequest = new Request(`http://localhost/session/${sessionId}`, {
        method: 'GET',
      });
      const getResponse = await sessionStore.fetch(getRequest);
      expect(getResponse.status).toBe(404);
    });
  });

  // scripts/asvs-check.mjs runs this block as the V7.4.1 evidence: keep its name.
  describe('ASVS V7.4.1: a terminated session is not used again', () => {
    const clearCache = () =>
      (sessionStore as unknown as { sessionCache: Map<string, unknown> }).sessionCache.clear();
    const create = (id: string) =>
      sessionStore.createSessionRpc(id, 'user_123', 3600, undefined, 'tenant-a');
    const expire = async (id: string) => {
      const stored = await mockState.storage.get<Session>(`session:${id}`);
      const expired = { ...stored!, expiresAt: Date.now() - 1 };
      await mockState.storage.put(`session:${id}`, expired);
      return expired;
    };

    for (const where of ['cache', 'storage'] as const) {
      it(`after logout, from ${where}`, async () => {
        const id = `0_session_terminated_logout_${where}`;
        await create(id);
        if (where === 'storage') clearCache();
        await expect(sessionStore.invalidateSessionRpc(id)).resolves.toBe(true);
        await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
        await expect(mockState.storage.get(`session:${id}`)).resolves.toBeUndefined();
      });

      it(`after it expires, from ${where}`, async () => {
        const id = `0_session_terminated_expiry_${where}`;
        await create(id);
        const expired = await expire(id);
        const cache = (sessionStore as unknown as { sessionCache: Map<string, unknown> })
          .sessionCache;
        if (where === 'cache') cache.set(id, expired);
        else clearCache();
        await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
        await expect(mockState.storage.get(`session:${id}`)).resolves.toBeUndefined();
      });

      it(`after all the user's sessions are revoked, from ${where}`, async () => {
        const id = `0_session_terminated_revoked_${where}`;
        await create(id);
        if (where === 'storage') clearCache();
        sessionRevocationStub.getSessionValidationStateRpc.mockResolvedValue({
          revokedAfterMs: Date.now() + 1000,
          lifecycle: 'active',
        });
        await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
        await expect(mockState.storage.get(`session:${id}`)).resolves.toBeUndefined();
      });
    }
  });

  // scripts/asvs-check.mjs runs this block as V7.4.1 evidence too: keep its name.
  describe('an invalidation while another actor is awaited', () => {
    const active = { revokedAfterMs: null, lifecycle: 'active' };
    const create = (id: string) =>
      sessionStore.createSessionRpc(id, 'user_123', 3600, undefined, 'tenant-a');
    const clearCache = () =>
      (sessionStore as unknown as { sessionCache: Map<string, unknown> }).sessionCache.clear();

    it('does not bring a session read from storage back into the cache', async () => {
      const id = '0_session_race_cold';
      await create(id);
      clearCache();
      sessionRevocationStub.getSessionValidationStateRpc.mockImplementationOnce(async () => {
        await sessionStore.invalidateSessionRpc(id);
        return active;
      });

      await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
      await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
      await expect(mockState.storage.get(`session:${id}`)).resolves.toBeUndefined();
    });

    it('does not return a cached session invalidated meanwhile', async () => {
      const id = '0_session_race_hot';
      await create(id);
      await expect(sessionStore.getSessionRpc(id)).resolves.not.toBeNull();
      sessionRevocationStub.getSessionValidationStateRpc.mockImplementationOnce(async () => {
        await sessionStore.invalidateSessionRpc(id);
        return active;
      });

      await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
      await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
    });

    it('does not write an extended session back', async () => {
      const id = '0_session_race_extend';
      await create(id);
      sessionRevocationStub.updateSessionExpirationRpc.mockImplementationOnce(async () => {
        await sessionStore.invalidateSessionRpc(id);
        return true;
      });

      await expect(sessionStore.extendSessionRpc(id, 7200)).resolves.toBeNull();
      await expect(mockState.storage.get(`session:${id}`)).resolves.toBeUndefined();
      await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
    });

    it('does not write a rebound session back, and withdraws its new registration', async () => {
      const id = '0_session_race_rebind';
      await create(id);
      sessionRevocationStub.registerSessionRpc.mockImplementationOnce(
        async (...args: unknown[]) => {
          await sessionStore.invalidateSessionRpc(id);
          return { revokedAfterMs: null, revocationBoundAtMs: args[3] as number };
        }
      );
      sessionRevocationStub.unregisterSessionRpc.mockClear();

      await expect(sessionStore.updateSessionUserIdRpc(id, 'user_456')).resolves.toBeNull();
      await expect(mockState.storage.get(`session:${id}`)).resolves.toBeUndefined();
      expect(sessionRevocationStub.unregisterSessionRpc).toHaveBeenCalledWith(
        'tenant-a',
        'user_456',
        'account:user_456',
        id
      );
    });

    it('keeps the index entry of concurrent rebinds to the same user', async () => {
      const id = '0_session_race_rebind_twice';
      await create(id);
      // A rebind registers in exact mode: the store answers the requested bound.
      sessionRevocationStub.registerSessionRpc.mockImplementation(async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { revokedAfterMs: null, revocationBoundAtMs: args[3] as number };
      });
      sessionRevocationStub.registerSessionRpc.mockClear();
      sessionRevocationStub.unregisterSessionRpc.mockClear();

      const [first, second] = await Promise.all([
        sessionStore.updateSessionUserIdRpc(id, 'user_456'),
        sessionStore.updateSessionUserIdRpc(id, 'user_456'),
      ]);

      expect(first).toMatchObject({ userId: 'user_456' });
      expect(second).toEqual(first);
      // The second finds the session already bound to the user and registers nothing.
      expect(sessionRevocationStub.registerSessionRpc).toHaveBeenCalledTimes(1);
      expect(sessionRevocationStub.unregisterSessionRpc).not.toHaveBeenCalledWith(
        'tenant-a',
        'user_456',
        'account:user_456',
        id
      );
      await expect(mockState.storage.get(`session:${id}`)).resolves.toMatchObject({
        userId: 'user_456',
      });
    });

    it('keeps a session that was only updated meanwhile', async () => {
      const id = '0_session_race_updated';
      await create(id);
      clearCache();
      sessionRevocationStub.getSessionValidationStateRpc.mockImplementationOnce(async () => {
        const stored = await mockState.storage.get<Session>(`session:${id}`);
        await mockState.storage.put(`session:${id}`, { ...stored, data: { amr: ['pwd'] } });
        return active;
      });

      await expect(sessionStore.getSessionRpc(id)).resolves.toMatchObject({
        id,
        data: { amr: ['pwd'] },
      });
    });
  });

  describe('Session Invalidation', () => {
    it('should invalidate an existing session', async () => {
      // Create session
      const sessionId = '0_session_invalidate_test';
      const createRequest = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, userId: 'user_123', ttl: 3600, tenantId: 'default' }),
      });
      const createResponse = await sessionStore.fetch(createRequest);
      expect(createResponse.status).toBe(201);

      // Invalidate session
      const deleteRequest = new Request(`http://localhost/session/${sessionId}`, {
        method: 'DELETE',
      });
      const deleteResponse = await sessionStore.fetch(deleteRequest);
      expect(deleteResponse.status).toBe(200);

      const body = (await deleteResponse.json()) as any;
      expect(body.success).toBe(true);
      expect(body.deleted).toBe(sessionId);

      // Verify session is gone
      const getRequest = new Request(`http://localhost/session/${sessionId}`, {
        method: 'GET',
      });
      const getResponse = await sessionStore.fetch(getRequest);
      expect(getResponse.status).toBe(404);
    });

    it('should handle invalidation of non-existent session', async () => {
      const request = new Request('http://localhost/session/session_nonexistent', {
        method: 'DELETE',
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(200);

      const body = (await response.json()) as any;
      expect(body.success).toBe(true);
      expect(body.deleted).toBeNull();
    });
  });

  describe('Multi-Device Session Listing', () => {
    it('should list all sessions for a user', async () => {
      const userId = 'user_multi';

      // Create multiple sessions
      for (let i = 0; i < 3; i++) {
        const sessionId = `${i}_session_multi_${i}`;
        const request = new Request('http://localhost/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, userId, ttl: 3600, tenantId: 'default' }),
        });
        await sessionStore.fetch(request);
      }

      // List sessions
      const listRequest = new Request(`http://localhost/sessions/user/${userId}`, {
        method: 'GET',
      });
      const listResponse = await sessionStore.fetch(listRequest);
      expect(listResponse.status).toBe(200);

      const body = (await listResponse.json()) as any;
      expect(body.sessions).toHaveLength(3);
      expect(body.sessions.every((s: { userId: string }) => s.userId === userId)).toBe(true);
    });

    it('should return empty array for user with no sessions', async () => {
      await sessionStore.fetch(
        new Request('http://localhost/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: '0_session_context_for_empty_list',
            userId: 'other_user',
            ttl: 3600,
            tenantId: 'default',
          }),
        })
      );

      const request = new Request('http://localhost/sessions/user/user_nosessions', {
        method: 'GET',
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(200);

      const body = (await response.json()) as any;
      expect(body.sessions).toEqual([]);
    });

    it('should not include expired sessions in listing', async () => {
      const userId = 'user_expired';

      // Create active session
      const activeRequest = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: '0_session_active_expired',
          userId,
          ttl: 3600,
          tenantId: 'default',
        }),
      });
      await sessionStore.fetch(activeRequest);

      // Create expired session
      const expiredRequest = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: '1_session_expired_expired',
          userId,
          ttl: -1,
          tenantId: 'default',
        }),
      });
      await sessionStore.fetch(expiredRequest);

      // List sessions
      const listRequest = new Request(`http://localhost/sessions/user/${userId}`, {
        method: 'GET',
      });
      const listResponse = await sessionStore.fetch(listRequest);
      const body = (await listResponse.json()) as any;

      // Should only have 1 active session
      expect(body.sessions).toHaveLength(1);
    });
  });

  describe('Session Extension (Active TTL)', () => {
    it('should extend session expiration', async () => {
      // Create session
      const sessionId = '0_session_extend_test';
      const createRequest = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, userId: 'user_123', ttl: 3600, tenantId: 'default' }),
      });
      const createResponse = await sessionStore.fetch(createRequest);
      const { id, expiresAt: originalExpiry } = (await createResponse.json()) as any;

      // Wait a bit
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Extend session
      const extendRequest = new Request(`http://localhost/session/${id}/extend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seconds: 3600 }),
      });
      const extendResponse = await sessionStore.fetch(extendRequest);
      expect(extendResponse.status).toBe(200);

      const body = (await extendResponse.json()) as any;
      expect(body.expiresAt).toBeGreaterThan(originalExpiry);
      expect(sessionRevocationStub.updateSessionExpirationRpc).toHaveBeenCalledWith(
        'default',
        'user_123',
        'account:user_123',
        sessionId,
        body.expiresAt
      );
    });

    it('does not extend the authoritative session when its user index is unavailable', async () => {
      const sessionId = '0_session_extend_index_failure';
      const created = await sessionStore.createSessionRpc(
        sessionId,
        'user_123',
        60,
        undefined,
        'default'
      );
      sessionRevocationStub.updateSessionExpirationRpc.mockRejectedValueOnce(
        new Error('DO unavailable')
      );

      await expect(sessionStore.extendSessionRpc(sessionId, 3600)).rejects.toThrow(
        'session_revocation_store_unavailable'
      );
      await expect(mockState.storage.get<Session>(`session:${sessionId}`)).resolves.toMatchObject({
        expiresAt: created.expiresAt,
      });
    });

    it('extends to the time from now, not by adding to the current expiry', async () => {
      const sessionId = '0_session_extend_from_now';
      const created = await sessionStore.createSessionRpc(
        sessionId,
        'user_123',
        3600,
        undefined,
        'default'
      );
      // A shorter extension than the time left changes nothing.
      const extended = await sessionStore.extendSessionRpc(sessionId, 60);
      expect(extended?.expiresAt).toBe(created.expiresAt);
    });

    it('never extends past its creation plus the maximum lifetime', async () => {
      const sessionId = '0_session_extend_capped';
      const created = await sessionStore.createSessionRpc(
        sessionId,
        'user_123',
        60,
        undefined,
        'default'
      );
      const extended = await sessionStore.extendSessionRpc(sessionId, 7200, 1800 * 1000);
      expect(extended?.expiresAt).toBe(created.createdAt + 1800 * 1000);
    });

    it('does not shorten a session made under a longer limit, nor extend it', async () => {
      const sessionId = '0_session_extend_past_cap';
      const created = await sessionStore.createSessionRpc(
        sessionId,
        'user_123',
        3600,
        undefined,
        'default'
      );
      const extended = await sessionStore.extendSessionRpc(sessionId, 7200, 1800 * 1000);
      expect(extended?.expiresAt).toBe(created.expiresAt);
      await expect(mockState.storage.get<Session>(`session:${sessionId}`)).resolves.toMatchObject({
        expiresAt: created.expiresAt,
      });
    });

    it('runs concurrent extensions one at a time, so a shorter one cannot undo a longer one', async () => {
      const sessionId = '0_session_extend_concurrent';
      await sessionStore.createSessionRpc(sessionId, 'user_123', 60, undefined, 'default');
      const [longer, shorter] = await Promise.all([
        sessionStore.extendSessionRpc(sessionId, 3600),
        sessionStore.extendSessionRpc(sessionId, 120),
      ]);
      expect(shorter?.expiresAt).toBe(longer?.expiresAt);
      await expect(mockState.storage.get<Session>(`session:${sessionId}`)).resolves.toMatchObject({
        expiresAt: longer?.expiresAt,
      });
      const indexed = sessionRevocationStub.updateSessionExpirationRpc.mock.calls.filter(
        (call: unknown[]) => call[3] === sessionId
      );
      expect(indexed.at(-1)?.[4]).toBe(longer?.expiresAt);
    });

    it('should reject extension with invalid seconds', async () => {
      const request = new Request('http://localhost/session/0_session_invalid_extend/extend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seconds: -100 }),
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(400);
    });

    it('should return 404 for extending non-existent session', async () => {
      const request = new Request('http://localhost/session/0_session_nonexistent_ext/extend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seconds: 3600 }),
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(404);
    });
  });

  describe('Health Check', () => {
    it('should return status endpoint', async () => {
      const request = new Request('http://localhost/status', {
        method: 'GET',
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(200);

      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toHaveProperty('status', 'ok');
      expect(body).toHaveProperty('sessions');
      expect(body).toHaveProperty('timestamp');
    });
  });

  describe('Error Handling', () => {
    it('should return 404 for unknown routes', async () => {
      const request = new Request('http://localhost/unknown', {
        method: 'GET',
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(404);
    });

    it('should handle malformed JSON', async () => {
      const request = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'invalid json',
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(500);
    });
  });

  describe('Batch Session Invalidation', () => {
    it('should batch delete multiple sessions', async () => {
      // Create multiple sessions
      const sessionIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const sessionId = `${i}_session_batch_${i}`;
        const request = new Request('http://localhost/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId,
            userId: `user_batch_${i}`,
            ttl: 3600,
            tenantId: 'default',
          }),
        });
        const response = await sessionStore.fetch(request);
        const { id } = (await response.json()) as any;
        sessionIds.push(id);
      }

      // Batch delete
      const batchRequest = new Request('http://localhost/sessions/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionIds }),
      });
      const batchResponse = await sessionStore.fetch(batchRequest);
      expect(batchResponse.status).toBe(200);

      const body = (await batchResponse.json()) as any;
      expect(body.success).toBe(true);
      expect(body.deleted).toBe(3);
      expect(body.failed).toBe(0);
      expect(body.failedIds).toEqual([]);

      // Verify sessions are deleted
      for (const id of sessionIds) {
        const getRequest = new Request(`http://localhost/session/${id}`, {
          method: 'GET',
        });
        const getResponse = await sessionStore.fetch(getRequest);
        expect(getResponse.status).toBe(404);
      }
    });

    it('should report failed deletions for non-existent sessions', async () => {
      // Create one session
      const sessionId = '0_session_batch_fail_test';
      const createRequest = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          userId: 'user_batch_fail',
          ttl: 3600,
          tenantId: 'default',
        }),
      });
      const createResponse = await sessionStore.fetch(createRequest);
      const { id: existingId } = (await createResponse.json()) as any;

      // Try to delete existing + non-existent sessions
      const sessionIdsToDelete = [existingId, '0_session_nonexistent_1', '0_session_nonexistent_2'];
      const batchRequest = new Request('http://localhost/sessions/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionIds: sessionIdsToDelete }),
      });
      const batchResponse = await sessionStore.fetch(batchRequest);
      expect(batchResponse.status).toBe(200);

      const body = (await batchResponse.json()) as any;
      expect(body.success).toBe(true);
      // With optimized idempotent delete, all sessions are reported as deleted
      // (no read-before-delete pattern)
      expect(body.deleted).toBe(3);
      expect(body.failed).toBe(0);
      expect(body.failedIds).toEqual([]);
    });

    it('should reject batch delete with missing sessionIds', async () => {
      const request = new Request('http://localhost/sessions/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(400);

      const body = (await response.json()) as any;
      expect(body.error).toContain('sessionIds');
    });

    it('should reject batch delete with invalid sessionIds type', async () => {
      const request = new Request('http://localhost/sessions/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionIds: 'not-an-array' }),
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(400);

      const body = (await response.json()) as any;
      expect(body.error).toContain('sessionIds');
    });

    it('should handle batch delete with empty array', async () => {
      const request = new Request('http://localhost/sessions/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionIds: [] }),
      });

      const response = await sessionStore.fetch(request);
      expect(response.status).toBe(200);

      const body = (await response.json()) as any;
      expect(body.success).toBe(true);
      expect(body.deleted).toBe(0);
      expect(body.failed).toBe(0);
    });
  });

  describe('D1 Integration', () => {
    it('should handle D1 errors gracefully during session creation', async () => {
      // Mock D1 to throw error
      const errorEnv = {
        ...mockEnv,
        DB: createMockD1({
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnThis(),
            run: vi.fn().mockRejectedValue(new Error('D1 connection failed')),
            first: vi.fn().mockResolvedValue(null),
            all: vi.fn().mockResolvedValue({ results: [] }),
          }),
        }),
      };

      const errorSessionStore = new SessionStore(
        mockState as unknown as DurableObjectState,
        errorEnv
      );

      // Session creation should succeed even if D1 fails
      const sessionId = '0_session_d1_error';
      const request = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          userId: 'user_d1_error',
          ttl: 3600,
          tenantId: 'default',
        }),
      });

      const response = await errorSessionStore.fetch(request);
      expect(response.status).toBe(201);

      const body = (await response.json()) as any;
      expect(body).toHaveProperty('id', sessionId);
      expect(body.userId).toBe('user_d1_error');
    });

    it('should handle D1 errors during session extension', async () => {
      // Create session first
      const sessionId = '0_session_extend_d1_error';
      const createRequest = new Request('http://localhost/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          userId: 'user_extend_error',
          ttl: 3600,
          tenantId: 'default',
        }),
      });
      const createResponse = await sessionStore.fetch(createRequest);
      const { id } = (await createResponse.json()) as any;

      // Mock D1 to throw error for extension
      const errorEnv = {
        ...mockEnv,
        DB: createMockD1({
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnThis(),
            run: vi.fn().mockRejectedValue(new Error('D1 update failed')),
            first: vi.fn().mockResolvedValue(null),
            all: vi.fn().mockResolvedValue({ results: [] }),
          }),
        }),
      };

      const errorSessionStore = new SessionStore(
        mockState as unknown as DurableObjectState,
        errorEnv
      );

      // Extension should succeed in memory even if D1 fails
      const extendRequest = new Request(`http://localhost/session/${id}/extend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seconds: 3600 }),
      });

      const extendResponse = await errorSessionStore.fetch(extendRequest);
      expect(extendResponse.status).toBe(200);

      const body = (await extendResponse.json()) as any;
      expect(body).toHaveProperty('expiresAt');
    });

    it('does not load sessions from D1 when listing user sessions', async () => {
      const userId = 'user_cold_storage';
      const now = Date.now();
      const coldSessionId = 'session_cold_123';

      // Mock D1 to return a session not in memory (cold storage)
      const d1Env = {
        ...mockEnv,
        DB: createMockD1({
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnThis(),
            run: vi.fn().mockResolvedValue({}),
            first: vi.fn().mockResolvedValue(null),
            all: vi.fn().mockResolvedValue({
              results: [
                {
                  id: coldSessionId,
                  user_id: userId,
                  expires_at: Math.floor((now + 3600000) / 1000), // expires in 1 hour
                  created_at: Math.floor((now - 1000) / 1000),
                },
              ],
            }),
          }),
        }),
      };

      const d1SessionStore = new SessionStore(mockState as unknown as DurableObjectState, d1Env);

      await d1SessionStore.createSessionRpc(
        '0_session_context_for_d1_list',
        'other_user',
        3600,
        undefined,
        'default'
      );

      // D1 rows are not an authority and must not be loaded.
      const listRequest = new Request(`http://localhost/sessions/user/${userId}`, {
        method: 'GET',
      });
      const listResponse = await d1SessionStore.fetch(listRequest);
      expect(listResponse.status).toBe(200);

      const body = (await listResponse.json()) as any;
      expect(body.sessions).toEqual([]);
    });

    it('should handle D1 errors during session listing', async () => {
      // Mock D1 to throw error
      const errorEnv = {
        ...mockEnv,
        DB: createMockD1({
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnThis(),
            run: vi.fn().mockResolvedValue({}),
            first: vi.fn().mockResolvedValue(null),
            all: vi.fn().mockRejectedValue(new Error('D1 list error')),
          }),
        }),
      };

      const errorSessionStore = new SessionStore(
        mockState as unknown as DurableObjectState,
        errorEnv
      );

      await errorSessionStore.createSessionRpc(
        '0_session_context_for_d1_error_list',
        'other_user',
        3600,
        undefined,
        'default'
      );

      // Listing should still work with in-memory sessions only
      const listRequest = new Request('http://localhost/sessions/user/user_list_error', {
        method: 'GET',
      });
      const listResponse = await errorSessionStore.fetch(listRequest);
      expect(listResponse.status).toBe(200);

      const body = (await listResponse.json()) as any;
      expect(body.sessions).toEqual([]);
    });
  });

  describe('the account lifecycle gate (Core decides)', () => {
    const id = '0_lifecycle_gate';
    const denied = {
      lifecycleState: 'suspended',
      subjectLifecycleState: 'suspended',
      directoryPublicationState: 'active',
    };
    const stored = () => mockState.storage.get(`session:${id}`);

    it('refuses a session Core denies without deleting it, and never settles from the gate', async () => {
      await sessionStore.createSessionRpc(id, 'user_123', 3600, undefined, 'tenant-a');
      lifecycleGate.read.mockResolvedValue(denied);
      await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
      expect(await stored()).toBeTruthy();
      // Decision only: the lifecycle service applies the revocation and reports what it ends.
      expect(lifecycleGate.settle).not.toHaveBeenCalled();
      // extend and update read through the same gate.
      await expect(sessionStore.extendSessionRpc(id, 60)).resolves.toBeNull();
      await expect(sessionStore.updateSessionDataRpc(id, { acr: 'x' })).resolves.toBeNull();
      expect(await sessionStore.listUserSessionsRpc('user_123')).toEqual([]);
      // Core allows again: the kept session is usable.
      lifecycleGate.read.mockResolvedValue({
        ...denied,
        lifecycleState: 'active',
        subjectLifecycleState: 'active',
      });
      await expect(sessionStore.getSessionRpc(id)).resolves.toMatchObject({ id });
    });

    it('answers account_lifecycle_unavailable when Core cannot be read, keeping the session', async () => {
      await sessionStore.createSessionRpc(id, 'user_123', 3600, undefined, 'tenant-a');
      lifecycleGate.read.mockRejectedValue(new Error('account_lifecycle_unavailable'));
      await expect(sessionStore.getSessionRpc(id)).rejects.toThrow('account_lifecycle_unavailable');
      expect(await stored()).toBeTruthy();
    });

    it('does not read Core when the authentication state already denies', async () => {
      await sessionStore.createSessionRpc(id, 'user_123', 3600, undefined, 'tenant-a');
      lifecycleGate.read.mockClear();
      sessionRevocationStub.getSessionValidationStateRpc.mockResolvedValue({
        revokedAfterMs: null,
        lifecycle: 'locked',
      });
      await expect(sessionStore.getSessionRpc(id)).resolves.toBeNull();
      expect(lifecycleGate.read).not.toHaveBeenCalled();
    });

    it('refuses to create a session, before registering it, when Core denies', async () => {
      lifecycleGate.read.mockResolvedValue(denied);
      await expect(
        sessionStore.createSessionRpc(id, 'user_123', 3600, undefined, 'tenant-a')
      ).rejects.toThrow('account_authentication_not_allowed');
      expect(sessionRevocationStub.registerSessionRpc).not.toHaveBeenCalled();
    });

    it('refuses to rebind a session to a user Core denies', async () => {
      await sessionStore.createSessionRpc(id, 'user_123', 3600, undefined, 'tenant-a');
      sessionRevocationStub.registerSessionRpc.mockClear();
      lifecycleGate.read.mockImplementation(async ({ userId }: { userId: string }) =>
        userId === 'user_456'
          ? denied
          : {
              lifecycleState: 'active',
              subjectLifecycleState: 'active',
              directoryPublicationState: 'active',
            }
      );
      await expect(sessionStore.updateSessionUserIdRpc(id, 'user_456')).rejects.toThrow(
        'account_authentication_not_allowed'
      );
      expect(sessionRevocationStub.registerSessionRpc).not.toHaveBeenCalled();
      await expect(sessionStore.getSessionRpc(id)).resolves.toMatchObject({ userId: 'user_123' });
    });
  });

  describe('the session bound contract (A0)', () => {
    const tenantId = 'tenant-a';
    const echoRequested = () =>
      sessionRevocationStub.registerSessionRpc.mockImplementation(async (...args: unknown[]) => ({
        revokedAfterMs: null,
        revocationBoundAtMs: args[3] as number,
      }));

    it("keeps today's registration without a bound input or with unchanged, and proves the contract", async () => {
      echoRequested();
      for (const [id, bound] of [
        ['0_bound_absent', undefined],
        ['0_bound_unchanged', { kind: 'unchanged', path: 'email-code' } as const],
      ] as const) {
        sessionRevocationStub.registerSessionRpc.mockClear();
        const before = Date.now();
        const session = await sessionStore.createSessionRpc(
          id,
          'user_123',
          3600,
          undefined,
          tenantId,
          bound
        );
        expect(session.boundContract).toBe('v1');
        const call = sessionRevocationStub.registerSessionRpc.mock.calls[0];
        // Today's call: requested = the storage instant, no mode argument.
        expect(call).toHaveLength(7);
        expect(call[3]).toBe(session.createdAt);
        expect(session.createdAt).toBeGreaterThanOrEqual(before);
        expect(session.revocationBoundAtMs).toBe(session.createdAt);
        // The contract is in the RPC answer only, never persisted.
        expect(await mockState.storage.get(`session:${id}`)).not.toHaveProperty('boundContract');
      }
    });

    it('registers a derived bound in exact mode and never raises it', async () => {
      echoRequested();
      const boundAtMs = Date.now() + 86_400_000;
      const session = await sessionStore.createSessionRpc(
        '0_bound_derived',
        'user_123',
        3600,
        undefined,
        tenantId,
        { kind: 'derived', boundAtMs, source: 'artifact' }
      );
      const call = sessionRevocationStub.registerSessionRpc.mock.calls[0];
      expect(call[3]).toBe(boundAtMs);
      expect(call[7]).toEqual({ mode: 'exact' });
      expect(session).toMatchObject({ revocationBoundAtMs: boundAtMs, boundContract: 'v1' });
      // createdAt and expiresAt stay the storage instant.
      expect(session.expiresAt - session.createdAt).toBe(3600 * 1000);
      expect(session.createdAt).toBeLessThan(boundAtMs);
    });

    it('withdraws and refuses when the revocation store answers another bound (old store, epoch)', async () => {
      const boundAtMs = Date.now() - 1_000;
      sessionRevocationStub.registerSessionRpc.mockResolvedValue({
        revokedAfterMs: boundAtMs + 10,
        revocationBoundAtMs: boundAtMs + 11,
      });
      await expect(
        sessionStore.createSessionRpc('0_bound_moved', 'user_123', 3600, undefined, tenantId, {
          kind: 'derived',
          boundAtMs,
          source: 'session',
        })
      ).rejects.toThrow('session_bound_refused');
      expect(sessionRevocationStub.unregisterSessionRpc).toHaveBeenCalledWith(
        tenantId,
        'user_123',
        'account:user_123',
        '0_bound_moved'
      );
      await expect(mockState.storage.get('session:0_bound_moved')).resolves.toBeUndefined();
    });

    it('passes a store refusal through and stores nothing', async () => {
      sessionRevocationStub.registerSessionRpc.mockRejectedValue(
        new Error('session_bound_refused')
      );
      await expect(
        sessionStore.createSessionRpc('0_bound_refused', 'user_123', 3600, undefined, tenantId, {
          kind: 'derived',
          boundAtMs: 5,
          source: 'session',
        })
      ).rejects.toThrow('session_bound_refused');
      await expect(mockState.storage.get('session:0_bound_refused')).resolves.toBeUndefined();
    });

    it.each([
      [
        'a derived bound that is not a positive safe integer',
        { kind: 'derived', boundAtMs: 1.5, source: 'artifact' },
      ],
      ['a derived bound of 0', { kind: 'derived', boundAtMs: 0, source: 'artifact' }],
      ['an unknown source', { kind: 'derived', boundAtMs: 5, source: 'clock' }],
      ['an unchanged input without a path', { kind: 'unchanged' }],
      ['an unknown kind', { kind: 'max', boundAtMs: 5 }],
      ['null', null],
    ])('refuses %s before registering', async (_label, bound) => {
      await expect(
        sessionStore.createSessionRpc(
          '0_bound_invalid',
          'user_123',
          3600,
          undefined,
          tenantId,
          bound as never
        )
      ).rejects.toThrow('session_bound_input_invalid');
      expect(sessionRevocationStub.registerSessionRpc).not.toHaveBeenCalled();
    });

    it('keeps HTTP POST /session as today and refuses a derived input there', async () => {
      const post = (body: Record<string, unknown>) =>
        sessionStore.fetch(
          new Request('http://localhost/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: 'user_123', ttl: 3600, tenantId, ...body }),
          })
        );
      const derived = await post({
        sessionId: '0_http_derived',
        bound: { kind: 'derived', boundAtMs: 5, source: 'artifact' },
      });
      expect(derived.status).toBe(400);
      expect(sessionRevocationStub.registerSessionRpc).not.toHaveBeenCalled();
      const unchanged = await post({
        sessionId: '0_http_unchanged',
        bound: { kind: 'unchanged', path: 'saml-acs' },
      });
      expect(unchanged.status).toBe(201);
      const body = await unchanged.json<Record<string, unknown>>();
      expect(body).not.toHaveProperty('boundContract');
      expect(body).not.toHaveProperty('revocationBoundAtMs');
    });

    it('rebinds in exact mode with the existing bound, and refuses when it moved', async () => {
      echoRequested();
      const created = await sessionStore.createSessionRpc(
        '0_rebind_exact',
        'user_123',
        3600,
        undefined,
        tenantId
      );
      sessionRevocationStub.registerSessionRpc.mockClear();
      const rebound = await sessionStore.updateSessionUserIdRpc('0_rebind_exact', 'user_456');
      const call = sessionRevocationStub.registerSessionRpc.mock.calls[0];
      expect(call[3]).toBe(created.revocationBoundAtMs);
      expect(call[7]).toEqual({ mode: 'exact' });
      expect(rebound).toMatchObject({
        userId: 'user_456',
        revocationBoundAtMs: created.revocationBoundAtMs,
      });

      await sessionStore.createSessionRpc('0_rebind_moved', 'user_123', 3600, undefined, tenantId);
      sessionRevocationStub.registerSessionRpc.mockImplementation(async (...args: unknown[]) => ({
        revokedAfterMs: (args[3] as number) + 5,
        revocationBoundAtMs: (args[3] as number) + 6,
      }));
      sessionRevocationStub.unregisterSessionRpc.mockClear();
      await expect(
        sessionStore.updateSessionUserIdRpc('0_rebind_moved', 'user_456')
      ).rejects.toThrow('session_bound_refused');
      expect(sessionRevocationStub.unregisterSessionRpc).toHaveBeenCalledWith(
        tenantId,
        'user_456',
        'account:user_456',
        '0_rebind_moved'
      );
      await expect(sessionStore.getSessionRpc('0_rebind_moved')).resolves.toMatchObject({
        userId: 'user_123',
      });
    });

    it('never changes the bound on extension', async () => {
      echoRequested();
      const created = await sessionStore.createSessionRpc(
        '0_extend_bound',
        'user_123',
        3600,
        undefined,
        tenantId,
        { kind: 'derived', boundAtMs: Date.now() + 1_000, source: 'session' }
      );
      const extended = await sessionStore.extendSessionRpc('0_extend_bound', 600);
      expect(extended?.revocationBoundAtMs).toBe(created.revocationBoundAtMs);
    });
  });
});
