import { describe, expect, it, vi } from 'vitest';
import { createAuthRuntimePorts } from '../auth-runtime';
import type {
  PostgresTransientStateStore,
  TransientChallenge,
  TransientSession,
} from '../storage/postgres-transient-state';

const now = Date.now();
const sessionId = 'g1:apac:0:session_abcdefghijklmnopqrstuv';

function stores() {
  const state = {
    storeChallenge: vi.fn().mockResolvedValue(true),
    claimChallenge: vi.fn().mockResolvedValue(true),
    consumeChallenge: vi.fn(),
    getChallenge: vi.fn(),
    getConsumedChallenge: vi.fn().mockResolvedValue(null),
    deleteChallenge: vi.fn().mockResolvedValue(true),
    isChallengeClaimHeld: vi.fn().mockResolvedValue(true),
    createSession: vi.fn(),
    getSession: vi.fn(),
    deleteSession: vi.fn().mockResolvedValue(true),
  };
  const accountAuthentication = {
    getAccountStateRpc: vi.fn().mockResolvedValue({ lifecycle: 'active', revokedAfterMs: null }),
    initializeAccountStateRpc: vi.fn(),
    advancePasskeyCounterRpc: vi.fn(),
    adoptCoreLifecycleRpc: vi
      .fn()
      .mockResolvedValue({ state: {}, endedSessions: [], changed: false }),
  };
  const authorizationCodes = {
    store: vi.fn().mockResolvedValue({ success: true, expiresAt: now + 60_000 }),
  };
  // The Core account read by the session lifecycle gate.
  const core = {
    row: {
      lifecycle_state: 'active',
      directory_publication_state: 'active',
      subject_lifecycle_state: 'active',
    } as Record<string, string> | null,
    fail: false,
    queries: 0,
  };
  const coreAdapter = {
    query: vi.fn(),
    queryOne: vi.fn(async (sql: string) => {
      core.queries += 1;
      if (core.fail) throw new Error('connection refused');
      if (sql.includes('metadata_json'))
        return core.row
          ? {
              id: 'account:user-a',
              user_id: 'user-a',
              metadata_json: null,
              primary_subject_id: 'subject-a',
              ...core.row,
            }
          : null;
      return core.row;
    }),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: () => 'postgres',
    close: vi.fn(),
  };
  const ports = createAuthRuntimePorts({
    state: state as unknown as PostgresTransientStateStore,
    accountAuthentication: accountAuthentication,
    authorizationCodes: authorizationCodes,
    rateLimit: { check: vi.fn() },
    replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
    lifecycleCore: async () => coreAdapter as never,
  });
  return { state, accountAuthentication, authorizationCodes, ports, core };
}

function challenge(): TransientChallenge {
  return {
    tenantId: 'tenant-a',
    id: 'direct_passkey_login:challenge-a',
    type: 'direct_passkey_login',
    userId: 'unknown',
    challenge: 'secret',
    createdAt: now,
    expiresAt: now + 60_000,
    metadata: { client_id: 'browser' },
  };
}

function session(): TransientSession {
  return {
    tenantId: 'tenant-a',
    sessionId,
    userId: 'user-a',
    createdAt: now,
    expiresAt: now + 60_000,
    revocationBoundAtMs: now,
    data: { amr: ['passkey'], proven_at: now },
  };
}

describe('AWS authentication runtime ports', () => {
  it('stores the normal SAML Direct Auth code through the PostgreSQL port', async () => {
    const { ports, authorizationCodes } = stores();
    const request = {
      code: 'c78f3e2a-44f9-499b-8fd4-07105e6e9b60',
      tenantId: 'tenant-a',
      clientId: 'login-ui',
      userId: 'user-a',
      ttlSeconds: 60,
      redirectUri: 'https://authrim.local/direct-auth/callback',
      codeChallenge: 'challenge-a',
      codeChallengeMethod: 'S256' as const,
      scope: 'openid',
      authTime: 1700000000,
    };
    await expect(ports.authorizationCodes?.store(request)).resolves.toEqual({
      success: true,
      expiresAt: now + 60_000,
    });
    expect(authorizationCodes.store).toHaveBeenCalledWith(request);
  });

  it('keeps challenge RPCs tenant-bound and converts their one-use result', async () => {
    const { state, ports } = stores();
    const rpc = ports.challenges.forIdentity({
      tenantId: 'tenant-a',
      kind: 'challenge',
      key: 'challenge-a',
    });

    await expect(
      rpc.storeChallengeRpc({
        id: 'direct_passkey_login:challenge-a',
        tenantId: 'tenant-b',
        type: 'direct_passkey_login',
        userId: 'unknown',
        challenge: 'secret',
        ttl: 60,
      })
    ).rejects.toThrow('auth_runtime_challenge_tenant_mismatch');
    expect(state.storeChallenge).not.toHaveBeenCalled();

    await rpc.storeChallengeRpc({
      id: 'direct_passkey_login:challenge-a',
      tenantId: 'tenant-a',
      type: 'direct_passkey_login',
      userId: 'unknown',
      challenge: 'secret',
      ttl: 60,
    });
    expect(state.storeChallenge).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-a', ttlMs: 60_000 })
    );

    state.consumeChallenge.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(null);
    const request = {
      id: 'direct_passkey_login:challenge-a',
      tenantId: 'tenant-a',
      type: 'direct_passkey_login' as const,
    };
    await expect(rpc.consumeChallengeRpc(request)).resolves.toMatchObject({
      challenge: 'secret',
      metadata: { client_id: 'browser' },
    });
    await expect(rpc.consumeChallengeRpc(request)).rejects.toThrow(
      'Challenge not found or already consumed'
    );
  });

  it('passes the operation id on a consume and reads back only its own consume', async () => {
    const { state, ports } = stores();
    const rpc = ports.challenges.forIdentity({
      tenantId: 'tenant-a',
      kind: 'challenge',
      key: 'challenge-a',
    });
    state.consumeChallenge.mockResolvedValueOnce(challenge());
    await rpc.consumeChallengeRpc({
      id: 'login-a',
      tenantId: 'tenant-a',
      type: 'login',
      challenge: 'login-a',
      operationId: 'op-1',
    });
    expect(state.consumeChallenge).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'op-1' })
    );

    // Live: as before.
    state.getChallenge.mockResolvedValueOnce(challenge());
    await expect(rpc.getChallengeRpc('login-a')).resolves.toMatchObject({ consumed: false });
    expect(state.getConsumedChallenge).not.toHaveBeenCalled();
    // Consumed with an operation id: read back as consumed, with who consumed it.
    state.getChallenge.mockResolvedValueOnce(null);
    state.getConsumedChallenge.mockResolvedValueOnce({ ...challenge(), consumedBy: 'op-1' });
    await expect(rpc.getChallengeRpc('login-a')).resolves.toMatchObject({
      consumed: true,
      consumedBy: 'op-1',
    });
    expect(state.getConsumedChallenge).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      id: 'login-a',
    });
    // Anything else consumed or gone: null, as before.
    state.getChallenge.mockResolvedValueOnce(null);
    await expect(rpc.getChallengeRpc('login-a')).resolves.toBeNull();
  });

  it('fails closed if a live challenge ID was already stored', async () => {
    const { state, ports } = stores();
    state.storeChallenge.mockResolvedValue(false);
    const rpc = ports.challenges.forIdentity({
      tenantId: 'tenant-a',
      kind: 'challenge',
      key: 'challenge-a',
    });

    await expect(
      rpc.storeChallengeRpc({
        id: 'direct_passkey_login:challenge-a',
        tenantId: 'tenant-a',
        type: 'direct_passkey_login',
        userId: 'unknown',
        challenge: 'secret',
        ttl: 60,
      })
    ).rejects.toThrow('Challenge already exists');
  });

  it('binds counter advancement to the selected tenant and account', async () => {
    const { ports, accountAuthentication } = stores();
    const rpc = ports.sessionRevocation.forAccount({ tenantId: 'tenant-a', userId: 'user-a' });
    await expect(
      rpc.advancePasskeyCounterRpc(
        'tenant-b',
        'user-a',
        'account:user-a',
        'credential-a',
        1,
        2,
        now
      )
    ).rejects.toThrow('auth_runtime_account_identity_mismatch');
    expect(accountAuthentication.advancePasskeyCounterRpc).not.toHaveBeenCalled();
  });

  it('creates unguessable session IDs and rejects a suspended account after insert', async () => {
    const { state, accountAuthentication, ports } = stores();
    expect(ports.sessions.newSessionId({ tenantId: 'tenant-a' })).toMatch(
      /^g1:apac:0:session_[A-Za-z0-9_-]{22}$/u
    );
    // Suspended right after the insert (every read before it allows).
    let inserted = false;
    state.createSession.mockImplementation(async () => {
      inserted = true;
      return session();
    });
    accountAuthentication.getAccountStateRpc.mockImplementation(async () => ({
      lifecycle: inserted ? 'suspended' : 'active',
      revokedAfterMs: null,
    }));
    const rpc = ports.sessions.forSession({ tenantId: 'tenant-a', sessionId });

    await expect(
      rpc.createSessionRpc(sessionId, 'user-a', 60, { amr: ['passkey'] }, 'tenant-a')
    ).rejects.toThrow('account_authentication_not_allowed');
    expect(state.deleteSession).toHaveBeenCalledWith({ tenantId: 'tenant-a', sessionId });
  });

  it('returns only sessions whose owning account is still active and unrevoked', async () => {
    const { state, accountAuthentication, ports } = stores();
    state.getSession.mockResolvedValue(session());
    const rpc = ports.sessions.forSession({ tenantId: 'tenant-a', sessionId });

    await expect(rpc.getSessionRpc(sessionId)).resolves.toMatchObject({
      id: sessionId,
      userId: 'user-a',
      revocationAuthority: 'user-session-do-v1',
      data: { amr: ['passkey'], proven_at: now },
    });
    accountAuthentication.getAccountStateRpc.mockResolvedValue({
      lifecycle: 'active',
      revokedAfterMs: now,
    });
    await expect(rpc.getSessionRpc(sessionId)).resolves.toBeNull();
    await expect(rpc.getSessionRpc('other-session')).rejects.toThrow(
      'auth_runtime_session_identity_mismatch'
    );
  });

  describe('the session lifecycle gate (Core decides)', () => {
    it('refuses a session Core denies and keeps it, never settling from the gate', async () => {
      const { state, accountAuthentication, ports, core } = stores();
      state.getSession.mockResolvedValue(session());
      core.row = {
        lifecycle_state: 'suspended',
        directory_publication_state: 'active',
        subject_lifecycle_state: 'suspended',
      };
      const rpc = ports.sessions.forSession({ tenantId: 'tenant-a', sessionId });
      await expect(rpc.getSessionRpc(sessionId)).resolves.toBeNull();
      expect(state.deleteSession).not.toHaveBeenCalled();
      // Decision only: the lifecycle service applies the revocation and reports what it ends.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(accountAuthentication.adoptCoreLifecycleRpc).not.toHaveBeenCalled();
    });

    it('answers account_lifecycle_unavailable when Core cannot be read', async () => {
      const { state, ports, core } = stores();
      state.getSession.mockResolvedValue(session());
      core.fail = true;
      const rpc = ports.sessions.forSession({ tenantId: 'tenant-a', sessionId });
      await expect(rpc.getSessionRpc(sessionId)).rejects.toThrow('account_lifecycle_unavailable');
      expect(state.deleteSession).not.toHaveBeenCalled();
    });

    it('does not read Core when the authentication state already denies', async () => {
      const { state, accountAuthentication, ports, core } = stores();
      state.getSession.mockResolvedValue(session());
      accountAuthentication.getAccountStateRpc.mockResolvedValue({
        lifecycle: 'locked',
        revokedAfterMs: null,
      });
      const rpc = ports.sessions.forSession({ tenantId: 'tenant-a', sessionId });
      await expect(rpc.getSessionRpc(sessionId)).resolves.toBeNull();
      expect(core.queries).toBe(0);
    });

    it('refuses to create a session for an account Core denies or does not publish', async () => {
      const { state, ports, core } = stores();
      core.row = {
        lifecycle_state: 'active',
        directory_publication_state: 'pending',
        subject_lifecycle_state: 'active',
      };
      const rpc = ports.sessions.forSession({ tenantId: 'tenant-a', sessionId });
      await expect(
        rpc.createSessionRpc(sessionId, 'user-a', 60, { amr: ['passkey'] }, 'tenant-a')
      ).rejects.toThrow('account_authentication_not_allowed');
      expect(state.createSession).not.toHaveBeenCalled();
    });

    it('requires an explicit lifecycle gate choice', () => {
      expect(() =>
        createAuthRuntimePorts({
          state: {} as never,
          accountAuthentication: {} as never,
          authorizationCodes: {} as never,
          rateLimit: { check: vi.fn() },
          replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
        } as never)
      ).toThrow('auth_runtime_lifecycle_gate_required');
    });
  });
});
