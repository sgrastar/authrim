/**
 * The session bound contract on the AWS sessions port, as the Cloudflare SessionStore: a derived
 * session is registered with its source's bound exactly and answers `boundContract: 'v1'`, so
 * ar-lib-core's createDerivedSession accepts it instead of withdrawing it (503).
 */
import { describe, expect, it, vi } from 'vitest';
import { createDerivedSession } from '@authrim/ar-lib-core/services/account-lifecycle/derived-session';
import { createAuthRuntimePorts } from '../auth-runtime';
import {
  PostgresTransientStateStore,
  type PostgresQueryClient,
  type TransientSession,
} from '../storage/postgres-transient-state';

const NOW = 1_800_000_000_000;
const SESSION_ID = 'g1:apac:0:session_abcdefghijklmnopqrstuv';

function row(overrides: Partial<TransientSession> = {}): TransientSession {
  return {
    tenantId: 'tenant-a',
    sessionId: SESSION_ID,
    userId: 'user-a',
    createdAt: NOW,
    expiresAt: NOW + 60_000,
    revocationBoundAtMs: NOW,
    ...overrides,
  };
}

function ports(state: Record<string, unknown>, revokedAfterMs: () => number | null = () => null) {
  const accountAuthentication = {
    getAccountStateRpc: vi.fn(async () => ({
      lifecycle: 'active',
      revokedAfterMs: revokedAfterMs(),
    })),
    initializeAccountStateRpc: vi.fn(),
    advancePasskeyCounterRpc: vi.fn(),
    adoptCoreLifecycleRpc: vi.fn(),
  };
  const built = createAuthRuntimePorts({
    state: state as never,
    accountAuthentication: accountAuthentication as never,
    authorizationCodes: { store: vi.fn() },
    rateLimit: { check: vi.fn() },
    replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
    lifecycleCore: null,
  });
  return built.sessions.forSession({ tenantId: 'tenant-a', sessionId: SESSION_ID });
}

describe('AWS sessions port: bound contract', () => {
  it('passes a derived bound to the store as exact and answers contract v1', async () => {
    const bound = NOW - 7_000;
    const state = {
      createSession: vi.fn(async (input: { exactBoundAtMs?: number }) =>
        row({ revocationBoundAtMs: input.exactBoundAtMs })
      ),
      deleteSession: vi.fn(),
    };
    const rpc = ports(state);
    const created = await rpc.createSessionRpc(SESSION_ID, 'user-a', 60, undefined, 'tenant-a', {
      kind: 'derived',
      boundAtMs: bound,
      source: 'artifact',
    });
    expect(state.createSession.mock.calls[0][0]).toStrictEqual({
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      userId: 'user-a',
      ttlMs: 60_000,
      exactBoundAtMs: bound,
    });
    expect(created).toMatchObject({ revocationBoundAtMs: bound, boundContract: 'v1' });
    expect(state.deleteSession).not.toHaveBeenCalled();
  });

  it('registers an unchanged bound as before and answers contract v1', async () => {
    const state = {
      createSession: vi.fn(async (_input: unknown) => row()),
      deleteSession: vi.fn(),
    };
    const rpc = ports(state);
    const created = await rpc.createSessionRpc(SESSION_ID, 'user-a', 60, undefined, 'tenant-a', {
      kind: 'unchanged',
      path: 'direct-auth:session',
    });
    expect(state.createSession.mock.calls[0][0]).toStrictEqual({
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      userId: 'user-a',
      ttlMs: 60_000,
    });
    expect(created).toMatchObject({ revocationBoundAtMs: NOW, boundContract: 'v1' });
  });

  it.each([
    null,
    'derived',
    { kind: 'derived', boundAtMs: 0, source: 'artifact' },
    { kind: 'derived', boundAtMs: 1.5, source: 'artifact' },
    { kind: 'derived', boundAtMs: NOW, source: 'other' },
    { kind: 'unchanged', path: 'Not A Path' },
    { kind: 'other' },
  ])('refuses a malformed bound input %j with the SessionStore error', async (bound) => {
    const state = { createSession: vi.fn(), deleteSession: vi.fn() };
    const rpc = ports(state);
    await expect(
      rpc.createSessionRpc(SESSION_ID, 'user-a', 60, undefined, 'tenant-a', bound as never)
    ).rejects.toThrow('session_bound_input_invalid');
    expect(state.createSession).not.toHaveBeenCalled();
  });
});

/** The exact-mode statements of the PostgreSQL session store, applied as their SQL states. */
class FakeSessionDb implements PostgresQueryClient {
  revokedAfterMs: number | null = null;
  lastLoginAtMs: number | null = null;
  readonly sessions = new Map<string, { row: Record<string, unknown>; consumed: boolean }>();

  async query<Row extends Record<string, unknown>>(
    sql: string,
    values: unknown[]
  ): Promise<{ rows: Row[]; rowCount: number | null }> {
    const action = sql.match(/\/\* aws-transient:([\w-]+) \*\//)?.[1];
    const rows: Record<string, unknown>[] = [];
    if (action === 'create-session-exact') {
      const [, id, , payload, ttl, bound] = values as [
        string,
        string,
        string,
        string,
        number,
        number,
      ];
      if (this.revokedAfterMs === null || this.revokedAfterMs < bound) {
        this.lastLoginAtMs = Math.max(this.lastLoginAtMs ?? 0, bound);
        if (!this.sessions.has(id)) {
          const created = {
            payload: JSON.parse(payload) as unknown,
            created_at_ms: String(NOW),
            expires_at_ms: String(NOW + ttl),
            revocation_bound_at_ms: String(bound),
          };
          this.sessions.set(id, { row: created, consumed: false });
          rows.push(created);
        }
      }
    } else if (action === 'session-bound-account') {
      rows.push({ revoked_after_ms: this.revokedAfterMs });
    } else if (action === 'delete-session') {
      const stored = this.sessions.get(values[1] as string);
      if (stored && !stored.consumed) {
        stored.consumed = true;
        rows.push({ id: values[1] });
      }
    } else {
      throw new Error(`unexpected statement ${action}`);
    }
    return { rows: rows as Row[], rowCount: rows.length };
  }
}

describe('createDerivedSession against the AWS sessions port', () => {
  const derivedInput = (boundAtMs: number) => ({
    sessionId: SESSION_ID,
    userId: 'user-a',
    ttlSeconds: 60,
    data: { amr: ['passkey'] },
    tenantId: 'tenant-a',
    boundAtMs,
    source: 'artifact' as const,
  });

  it('creates the session with the exact bound (no 503)', async () => {
    const db = new FakeSessionDb();
    db.revokedAfterMs = NOW - 10_000;
    const store = new PostgresTransientStateStore(db);
    const rpc = ports(store as unknown as Record<string, unknown>, () => db.revokedAfterMs);
    const bound = NOW - 7_000;
    const outcome = await createDerivedSession(rpc, derivedInput(bound));
    expect(outcome).toMatchObject({
      outcome: 'created',
      session: {
        id: SESSION_ID,
        revocationBoundAtMs: bound,
        createdAt: NOW,
        expiresAt: NOW + 60_000,
        boundContract: 'v1',
      },
    });
    expect(db.sessions.get(SESSION_ID)?.consumed).toBe(false);
    expect(db.lastLoginAtMs).toBe(bound);
  });

  it('refuses (grant_revoked) a bound the epoch has reached, leaving nothing behind', async () => {
    const db = new FakeSessionDb();
    db.revokedAfterMs = NOW - 7_000;
    const store = new PostgresTransientStateStore(db);
    const rpc = ports(store as unknown as Record<string, unknown>, () => db.revokedAfterMs);
    expect(await createDerivedSession(rpc, derivedInput(NOW - 7_000))).toStrictEqual({
      outcome: 'refused',
      reason: 'grant_revoked',
    });
    expect(db.sessions.size).toBe(0);
    expect(db.lastLoginAtMs).toBeNull();
  });
});
