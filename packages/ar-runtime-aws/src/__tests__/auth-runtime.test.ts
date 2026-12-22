import { describe, expect, it, vi } from 'vitest';
import { createAuthRuntimePorts } from '../auth-runtime';
import {
  PostgresTransientStateStore,
  type TransientChallenge,
  type TransientSession,
} from '../storage/postgres-transient-state';
import { PostgresAccountAuthStateStore } from '../storage/postgres-account-auth-state';
import {
  createDynamoStateClient,
  DynamoStateTable,
  DynamoTransientStateStore,
} from '../storage/dynamodb-state';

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
    updateSessionData: vi.fn(),
    listActiveSessions: vi.fn().mockResolvedValue([]),
  };
  const accountAuthentication = {
    getAccountStateRpc: vi.fn().mockResolvedValue({ lifecycle: 'active', revokedAfterMs: null }),
    initializeAccountStateRpc: vi.fn(),
    advancePasskeyCounterRpc: vi.fn(),
    deleteCredentialStateRpc: vi.fn().mockResolvedValue(true),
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

describe('token revocation and session-client ports', () => {
  function withPorts() {
    const tokenRevocation = {
      revoke: vi.fn().mockResolvedValue({ expiresAtMs: 1 }),
      isRevoked: vi.fn().mockResolvedValue(false),
    };
    const sessionClients = {
      register: vi.fn().mockResolvedValue({}),
      list: vi.fn().mockResolvedValue([]),
      resolveOidcSid: vi.fn().mockResolvedValue(null),
      purgeEndedSessions: vi.fn().mockResolvedValue(undefined),
    };
    const ports = createAuthRuntimePorts({
      state: {} as PostgresTransientStateStore,
      accountAuthentication: {} as never,
      authorizationCodes: {} as never,
      rateLimit: { check: vi.fn() },
      replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
      lifecycleCore: async () => ({}) as never,
      tokenRevocation,
      sessionClients,
    });
    if (!ports.tokenRevocation || !ports.sessionClients) throw new Error('ports_not_offered');
    return {
      revocation: ports.tokenRevocation,
      clients: ports.sessionClients,
      tokenRevocation,
      sessionClients,
    };
  }

  it('offers neither port unless given', () => {
    expect(stores().ports.tokenRevocation).toBeUndefined();
    expect(stores().ports.sessionClients).toBeUndefined();
  });

  it('passes requests for a tenant through unchanged', async () => {
    const { revocation, clients, tokenRevocation, sessionClients } = withPorts();
    const revoke = { tenantId: 'tenant-a', jti: 'j', ttlSeconds: 60, reason: 'r' };
    await revocation.revoke(revoke);
    await revocation.isRevoked({ tenantId: 'tenant-a', jti: 'j' });
    await clients.register({ tenantId: 'tenant-a', sessionId: 's', clientId: 'c' });
    await clients.list({ tenantId: 'tenant-a', sessionId: 's' });
    await clients.resolveOidcSid({ tenantId: 'tenant-a', oidcSid: 'x' });
    await clients.purgeEndedSessions({ tenantId: 'tenant-a', sessionIds: ['s'] });
    expect(tokenRevocation.revoke).toHaveBeenCalledWith(revoke);
    expect(tokenRevocation.isRevoked).toHaveBeenCalledTimes(1);
    expect(sessionClients.register).toHaveBeenCalledTimes(1);
    expect(sessionClients.list).toHaveBeenCalledTimes(1);
    expect(sessionClients.resolveOidcSid).toHaveBeenCalledTimes(1);
    expect(sessionClients.purgeEndedSessions).toHaveBeenCalledTimes(1);
  });

  it('refuses a tenant that is not a tenant identifier before the store is asked', async () => {
    const { revocation, clients, tokenRevocation, sessionClients } = withPorts();
    const tenantId = 'Tenant A';
    const refusal = 'auth_runtime_tenant_invalid';
    await expect(
      revocation.revoke({ tenantId, jti: 'j', ttlSeconds: 60, reason: 'r' })
    ).rejects.toThrow(refusal);
    await expect(revocation.isRevoked({ tenantId, jti: 'j' })).rejects.toThrow(refusal);
    await expect(clients.register({ tenantId, sessionId: 's', clientId: 'c' })).rejects.toThrow(
      refusal
    );
    await expect(clients.list({ tenantId, sessionId: 's' })).rejects.toThrow(refusal);
    await expect(clients.resolveOidcSid({ tenantId, oidcSid: 'x' })).rejects.toThrow(refusal);
    await expect(
      clients.purgeEndedSessions({ tenantId, sessionIds: ['s'] })
    ).resolves.toBeUndefined();
    expect(tokenRevocation.revoke).not.toHaveBeenCalled();
    expect(tokenRevocation.isRevoked).not.toHaveBeenCalled();
    expect(sessionClients.register).not.toHaveBeenCalled();
    expect(sessionClients.list).not.toHaveBeenCalled();
    expect(sessionClients.resolveOidcSid).not.toHaveBeenCalled();
    expect(sessionClients.purgeEndedSessions).not.toHaveBeenCalled();
  });
});

describe('the refresh family port', () => {
  function withFamilies() {
    const family = { getFamilyRpc: vi.fn() };
    const refreshTokens = {
      forFamily: vi.fn(() => family),
      revokeUserFamilies: vi.fn().mockResolvedValue({ revoked: 2 }),
      pruneExpired: vi.fn().mockResolvedValue(3),
    };
    const ports = createAuthRuntimePorts({
      state: {} as PostgresTransientStateStore,
      accountAuthentication: {} as never,
      authorizationCodes: {} as never,
      rateLimit: { check: vi.fn() },
      replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
      lifecycleCore: async () => ({}) as never,
      refreshTokens: refreshTokens as never,
    });
    if (!ports.refreshTokens) throw new Error('port_not_offered');
    return { port: ports.refreshTokens, refreshTokens, family };
  }

  it('is not offered unless given', () => {
    expect(stores().ports.refreshTokens).toBeUndefined();
  });

  it('passes requests for a tenant through unchanged', async () => {
    const { port, refreshTokens, family } = withFamilies();
    const selector = { tenantId: 'tenant-a', clientId: 'rp', jti: 'rt-1' };
    expect(port.forFamily(selector)).toBe(family);
    expect(refreshTokens.forFamily).toHaveBeenCalledWith(selector);
    const revoke = { tenantId: 'tenant-a', userId: 'user-a', reason: 'logout' };
    await expect(port.revokeUserFamilies(revoke)).resolves.toEqual({ revoked: 2 });
    expect(refreshTokens.revokeUserFamilies).toHaveBeenCalledWith(revoke);
    await expect(port.pruneExpired({ limit: 10 })).resolves.toBe(3);
    expect(refreshTokens.pruneExpired).toHaveBeenCalledWith({ limit: 10 });
  });

  it('refuses a tenant that is not a tenant identifier before the store is asked', async () => {
    const { port, refreshTokens } = withFamilies();
    const tenantId = 'Tenant A';
    expect(() => port.forFamily({ tenantId, clientId: 'rp', jti: 'rt-1' })).toThrow(
      'auth_runtime_tenant_invalid'
    );
    await expect(
      port.revokeUserFamilies({ tenantId, userId: 'user-a', reason: 'logout' })
    ).rejects.toThrow('auth_runtime_tenant_invalid');
    expect(refreshTokens.forFamily).not.toHaveBeenCalled();
    expect(refreshTokens.revokeUserFamilies).not.toHaveBeenCalled();
  });
});

describe('self-service and step-up runtime ports', () => {
  it('merges session data updates via updateSessionDataRpc while enforcing tenant/session identity and lifecycle', async () => {
    const { state, accountAuthentication, ports } = stores();
    const base = session();
    state.getSession.mockResolvedValue(base);
    state.updateSessionData.mockResolvedValue({
      ...base,
      data: { amr: ['hwk'], reauth_proven_amr: ['hwk'], reauth_proven_at: now },
    });

    const rpc = ports.sessions.forSession({ tenantId: 'tenant-a', sessionId });
    await expect(rpc.updateSessionDataRpc?.('other-session', { amr: ['hwk'] })).rejects.toThrow(
      'auth_runtime_session_identity_mismatch'
    );

    const updated = await rpc.updateSessionDataRpc?.(
      sessionId,
      { reauth_proven_amr: ['hwk'], reauth_proven_at: now },
      { onlyIfGuestSession: false }
    );
    expect(updated?.data).toMatchObject({
      reauth_proven_amr: ['hwk'],
      reauth_proven_at: now,
    });

    accountAuthentication.getAccountStateRpc.mockResolvedValueOnce({
      lifecycle: 'suspended',
      revokedAfterMs: now + 1,
    });
    await expect(rpc.updateSessionDataRpc?.(sessionId, { acr: 'aal2' })).resolves.toBeNull();
  });

  it('lists active sessions and deletes credential state scoped to the account', async () => {
    const { state, accountAuthentication, ports } = stores();
    state.listActiveSessions.mockResolvedValue([
      {
        ...session(),
        data: { ipAddress: '192.0.2.10', userAgent: 'Mozilla/5.0' },
      },
    ]);

    const rev = ports.sessionRevocation.forAccount({ tenantId: 'tenant-a', userId: 'user-a' });
    await expect(
      rev.listActiveSessionsRpc?.('tenant-b', 'user-a', 'account:user-a', now)
    ).rejects.toThrow('auth_runtime_account_identity_mismatch');

    const listed = await rev.listActiveSessionsRpc?.('tenant-a', 'user-a', 'account:user-a', now);
    expect(listed).toEqual([
      {
        sessionId,
        tenantId: 'tenant-a',
        userId: 'user-a',
        accountId: 'account:user-a',
        createdAtMs: now,
        expiresAtMs: now + 60_000,
        revocationBoundAtMs: now,
        ipAddress: '192.0.2.10',
        userAgent: 'Mozilla/5.0',
      },
    ]);

    await expect(
      rev.deleteCredentialStateRpc?.('tenant-a', 'user-a', 'account:user-a', 'passkey', 'pk_1')
    ).resolves.toBe(true);
    expect(accountAuthentication.deleteCredentialStateRpc).toHaveBeenCalledWith(
      'tenant-a',
      'user-a',
      'account:user-a',
      'passkey',
      'pk_1'
    );
  });

  it('allows step_up_action challenge updates on Postgres while keeping claimChallenge and normal challenges fail-closed', async () => {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    const pgState = new PostgresTransientStateStore({
      query: vi.fn(async (sql: string, values: unknown[]) => {
        queries.push({ sql, values });
        return { rows: [{ id: 'sua_action_1' }] as never[], rowCount: 1 };
      }),
    });
    await expect(
      pgState.storeChallenge({
        tenantId: 'tenant-a',
        id: 'sua_action_1234567890123456',
        type: 'step_up_action',
        userId: 'user-a',
        challenge: '123456',
        ttlMs: 300_000,
        metadata: { status: 'completed', attempts_used: 0, resend_count: 0 },
      })
    ).resolves.toBe(true);
    expect(queries[0]?.sql).toContain("current.payload->>'type' = 'step_up_action'");
    expect(queries[0]?.sql).toContain("current.payload->'metadata'->>'attempts_used'");

    await expect(
      pgState.claimChallenge({
        tenantId: 'tenant-a',
        id: 'sua_action_1234567890123456',
        type: 'step_up_action',
        userId: 'user-a',
        challenge: '123456',
        ttlMs: 300_000,
      })
    ).resolves.toBe(true);
    expect(queries[1]?.sql).not.toContain("current.payload->>'type' = 'step_up_action'");

    const contendedPgState = new PostgresTransientStateStore({
      query: vi.fn(async (sql: string) => {
        if (sql.includes('update-session-data')) {
          return { rows: [] as never[], rowCount: 0 };
        }
        return {
          rows: [
            {
              payload: { userId: 'user-a', data: { authTime: 1 } },
              created_at_ms: 1,
              expires_at_ms: now + 60_000,
              revocation_bound_at_ms: 2,
            },
          ] as never[],
          rowCount: 1,
        };
      }),
    });
    await expect(
      contendedPgState.updateSessionData({
        tenantId: 'tenant-a',
        sessionId,
        dataUpdates: { authTime: 99 },
      })
    ).rejects.toThrow('aws_state_contention');

    const authQueries: Array<{ sql: string; values: unknown[] }> = [];
    const pgAccountAuth = new PostgresAccountAuthStateStore({
      query: vi.fn(async (sql: string, values: unknown[]) => {
        authQueries.push({ sql, values });
        return { rows: [{ credential_id: 'pk_1' }] as never[], rowCount: 1 };
      }),
    });
    await expect(
      pgAccountAuth.deleteCredentialStateRpc(
        'tenant-a',
        'user-a',
        'account:user-a',
        'passkey',
        'pk_1'
      )
    ).resolves.toBe(true);
    expect(authQueries[0]?.sql).toContain('DELETE FROM authrim_aws_passkey_counters');
    await expect(
      pgAccountAuth.deleteCredentialStateRpc(
        'tenant-a',
        'user-a',
        'account:user-a',
        'totp',
        'totp_1'
      )
    ).resolves.toBe(false);

    const dynamoClient = createDynamoStateClient({
      region: 'ap-northeast-1',
      credentials: { accessKeyId: 'localtest', secretAccessKey: 'localtest' },
    });
    const putInputs: Array<{
      ConditionExpression?: string;
      ExpressionAttributeValues?: Record<string, unknown>;
    }> = [];
    vi.spyOn(dynamoClient, 'send').mockImplementation((async (command: { input: unknown }) => {
      putInputs.push(
        command.input as {
          ConditionExpression?: string;
          ExpressionAttributeValues?: Record<string, unknown>;
        }
      );
      return {};
    }) as never);
    const dynamoStore = new DynamoTransientStateStore(
      new DynamoStateTable({
        client: dynamoClient,
        tableName: 'test-state',
        namespace: 'generation-one',
        now: () => now,
      })
    );
    for (const metadata of [
      { status: 'pending', attempts_used: 0, resend_count: 0 },
      { status: 'pending', attempts_used: 1, resend_count: 0 },
      { status: 'pending', attempts_used: 0, resend_count: 1 },
      { status: 'pending', attempts_used: 1, resend_count: 1 },
      { status: 'failed', attempts_used: 5, resend_count: 0 },
      { status: 'completed', attempts_used: 0, resend_count: 0 },
      { status: 'canceled', attempts_used: 0, resend_count: 0 },
      { status: 'expired', attempts_used: 0, resend_count: 0 },
    ]) {
      await expect(
        dynamoStore.storeChallenge({
          tenantId: 'tenant-a',
          id: 'sua_action_1234567890123456',
          type: 'step_up_action',
          userId: 'user-a',
          challenge: '123456',
          ttlMs: 300_000,
          metadata,
        })
      ).resolves.toBe(true);
    }
    expect(putInputs).toHaveLength(8);
    for (const put of putInputs) {
      const referenced = Array.from(
        new Set(put.ConditionExpression?.match(/:[A-Za-z][A-Za-z0-9]*/gu) ?? [])
      ).sort();
      const provided = Object.keys(put.ExpressionAttributeValues ?? {}).sort();
      expect(provided).toEqual(referenced);
    }
  });
});
