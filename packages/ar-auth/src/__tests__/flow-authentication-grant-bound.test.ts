/**
 * PR A0 step 9, Flow exact mode (§4.8): the proof bound of a passkey artifact is admitted before
 * the Flow session, carried exactly into it and into the final code (no max), and admitted again
 * before publication. A Tier-2 artifact without one keeps today's path, and its final code takes
 * the session's registration bound.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  admitGrant: vi.fn(),
  createDirectManagedSession: vi.fn(),
  invalidateSessionRpc: vi.fn(),
  storeCodeRpc: vi.fn(),
  execute: vi.fn(),
  queryOne: vi.fn(),
  challenges: new Map<string, Record<string, unknown>>(),
  stored: [] as Array<Record<string, unknown>>,
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  admitGrant: m.admitGrant,
  getTenantIdFromContext: () => 'tenant_test',
  createAuthContextFromHono: () => ({
    coreAdapter: { queryOne: m.queryOne, execute: m.execute },
  }),
  getChallengeStoreByChallengeId: async () => ({
    getChallengeRpc: async (id: string) => m.challenges.get(id) ?? null,
    storeChallengeRpc: async (value: Record<string, unknown>) => {
      m.stored.push(value);
    },
  }),
  getSessionStoreBySessionId: () => ({
    stub: { invalidateSessionRpc: m.invalidateSessionRpc },
  }),
}));
vi.mock('../direct-auth', () => ({
  createDirectManagedSession: m.createDirectManagedSession,
  validateDirectAuthClient: async () => ({ valid: true }),
}));

import { loginRuntimeAuthenticateHandler } from '../flow-authentication';

const B = 1_800_000_000_000;
const VERIFIER = 'v'.repeat(43);
const NOW = Date.now();

function artifact(metadata: Record<string, unknown>, bound?: unknown) {
  m.challenges.set('direct_auth:artifact_1', {
    type: 'direct_auth_code',
    consumed: false,
    expiresAt: NOW + 60_000,
    tenantId: 'tenant_test',
    userId: 'user_1',
    challenge: 'pkce',
    metadata: {
      client_id: 'rp',
      runtime_interaction_id: 'int_1',
      code_data: {
        code: 'artifact_1',
        clientId: 'rp',
        userId: 'user_1',
        tenantId: 'tenant_test',
        redirectUri: 'https://authrim.local/direct-auth/callback',
        ...(bound ? { bound } : {}),
      },
      ...metadata,
    },
  });
}

function session(revocationBoundAtMs?: number) {
  m.createDirectManagedSession.mockResolvedValue(
    Response.json({
      session_id: 'sess_flow',
      user_id: 'user_1',
      expires_in: 600,
      ...(revocationBoundAtMs ? { revocation_bound_at_ms: revocationBoundAtMs } : {}),
    })
  );
}

async function authenticate() {
  const headers = new Headers();
  const c = {
    env: {
      FLOW_RUNTIME_HMAC_SECRET: 'secret',
      AUTH_CODE_STORE: {
        idFromName: () => 'auth-code',
        get: () => ({ storeCodeRpc: m.storeCodeRpc }),
      },
    },
    req: {
      param: () => 'int_1',
      json: async () => ({
        client_id: 'rp',
        direct_auth_artifact: 'artifact_1',
        code_verifier: VERIFIER,
        contract_hash: 'hash',
        signature: 'sig',
        channel: 'browser',
      }),
      header: () => undefined,
      raw: new Request('https://op.example.com/x'),
      method: 'POST',
      url: 'https://op.example.com/x',
    },
    header: (name: string, value: string) => headers.set(name, value),
    json: (body: unknown, status?: number) => Response.json(body, { status: status ?? 200 }),
  };
  const response = await loginRuntimeAuthenticateHandler(c as never);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const finalCode = () =>
  m.storeCodeRpc.mock.calls[0]?.[0] as { bound?: unknown; code: string } | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  m.challenges.clear();
  m.stored.length = 0;
  m.queryOne.mockResolvedValue({
    client_id: 'rp',
    user_id: null,
    state: 'active',
    expires_at: NOW / 1000 + 600,
    contract_hash: 'hash',
    signature: 'sig',
    current_step_id: 'step_1',
  });
  m.execute.mockResolvedValue({ rowsAffected: 1 });
  m.admitGrant.mockResolvedValue({ outcome: 'allow', revokedAfterMs: null });
  m.invalidateSessionRpc.mockResolvedValue(true);
});

describe('Flow authentication with a proof bound (A0 exact mode)', () => {
  it('positive control: the session and the final code carry B, never a later bound', async () => {
    artifact({ proof_bound_at_ms: B }, { kind: 'bound', ms: B });
    session(B);
    const { status } = await authenticate();
    expect(status).toBe(200);
    expect(m.createDirectManagedSession).toHaveBeenCalledWith(expect.anything(), {
      interactionId: 'int_1',
      proofBoundAtMs: B,
    });
    expect(m.admitGrant).toHaveBeenCalledTimes(2);
    expect(m.admitGrant).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant_test',
      userId: 'user_1',
      boundAtMs: B,
    });
    expect(finalCode()?.bound).toEqual({ kind: 'bound', ms: B });
    const final = m.stored.find((value) => value.type === 'direct_auth_code') as {
      metadata: { code_data: { bound: unknown } };
    };
    expect(final.metadata.code_data.bound).toEqual({ kind: 'bound', ms: B });
  });

  it('negative: an epoch at or past B (suspend → activate) refuses before any session', async () => {
    artifact({ proof_bound_at_ms: B }, { kind: 'bound', ms: B });
    m.admitGrant.mockResolvedValue({ outcome: 'deny', reason: 'grant_revoked' });
    const { status, body } = await authenticate();
    expect(status).toBe(403);
    expect(body.error).toBe('invalid_grant');
    expect(m.createDirectManagedSession).not.toHaveBeenCalled();
    expect(m.storeCodeRpc).not.toHaveBeenCalled();
    expect(m.stored).toEqual([]);
  });

  it('negative: a transition between the session and publication withdraws the session', async () => {
    artifact({ proof_bound_at_ms: B }, { kind: 'bound', ms: B });
    session(B);
    m.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    const { status } = await authenticate();
    expect(status).toBe(403);
    expect(m.invalidateSessionRpc).toHaveBeenCalledWith('sess_flow');
    expect(m.storeCodeRpc).not.toHaveBeenCalled();
    expect(m.stored).toEqual([]);
  });

  it('answers 503 and publishes nothing when the admission is unavailable', async () => {
    artifact({ proof_bound_at_ms: B }, { kind: 'bound', ms: B });
    m.admitGrant.mockResolvedValue({ outcome: 'unavailable' });
    expect((await authenticate()).status).toBe(503);
    expect(m.createDirectManagedSession).not.toHaveBeenCalled();
  });

  it('M23/M27: a session refused or withdrawn below it publishes nothing', async () => {
    artifact({ proof_bound_at_ms: B }, { kind: 'bound', ms: B });
    m.createDirectManagedSession.mockResolvedValue(
      Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
    );
    expect((await authenticate()).status).toBe(503);
    expect(m.storeCodeRpc).not.toHaveBeenCalled();
    expect(m.stored).toEqual([]);
  });

  it.each([
    ['not an integer', { proof_bound_at_ms: '1800000000000' }, undefined],
    ['different from its code bound', { proof_bound_at_ms: B }, { kind: 'bound', ms: B + 1 }],
  ])('refuses an artifact whose proof bound is %s', async (_label, metadata, bound) => {
    artifact(metadata, bound);
    expect((await authenticate()).status).toBe(403);
    expect(m.createDirectManagedSession).not.toHaveBeenCalled();
  });
});

describe('Flow authentication without a proof bound (Tier 2, unchanged)', () => {
  it('admits nothing extra and gives the final code the session registration bound', async () => {
    artifact({ method: 'email_code' });
    session(B + 5);
    expect((await authenticate()).status).toBe(200);
    expect(m.admitGrant).not.toHaveBeenCalled();
    expect(m.createDirectManagedSession).toHaveBeenCalledWith(expect.anything(), {
      interactionId: 'int_1',
    });
    expect(finalCode()?.bound).toEqual({ kind: 'bound', ms: B + 5 });
  });

  it('leaves the final code bound to the store when the session reports none', async () => {
    artifact({ method: 'email_code' }, { kind: 'tier2_unbounded' });
    session();
    expect((await authenticate()).status).toBe(200);
    expect(finalCode()).not.toHaveProperty('bound');
  });
});
