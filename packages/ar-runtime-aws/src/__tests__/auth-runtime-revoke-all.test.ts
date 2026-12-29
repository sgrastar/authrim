/**
 * Ending every session of an account through the AWS session revocation port, as the Admin API
 * does it (recordUserSessionRevocationEndingSessions): the sessions there are refused at their next
 * use, one started afterwards is not, and none is reported as ended.
 */
import { describe, expect, it, vi } from 'vitest';
import { tier2CodeBound, type Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { recordUserSessionRevocationEndingSessions } from '@authrim/ar-lib-core/services/session-revocation-store';
import { admitCodeBound, codeBoundPlan } from '../../../ar-token/src/grant-bound';
import { createAuthRuntimePorts } from '../auth-runtime';
import { openSqlite, sqliteAdapter } from './sqlite-adapter';

const TENANT = 'tenant-a';
const USER = 'user-a';

/** One account row and its sessions, with the bounds and the epoch of the PostgreSQL stores. */
function build(options: { revokes?: boolean } = {}) {
  const account = { lifecycle: 'active', revokedAfterMs: null as number | null, lastLoginAtMs: 0 };
  const rows = new Map<string, Record<string, unknown>>();
  const revokeAllRpc = vi.fn(async (_t: string, _u: string, _a: string, at: number) => {
    account.revokedAfterMs = Math.max(
      (account.revokedAfterMs ?? 0) + 2,
      account.lastLoginAtMs + 1,
      at
    );
    return { revokedAfterMs: account.revokedAfterMs };
  });
  const ports = createAuthRuntimePorts({
    state: {
      async createSession(input: { sessionId: string; ttlMs: number }) {
        const now = Date.now();
        const bound = Math.max(now, (account.revokedAfterMs ?? 0) + 1);
        account.lastLoginAtMs = Math.max(account.lastLoginAtMs, bound);
        const row = {
          ...input,
          createdAt: now,
          expiresAt: now + input.ttlMs,
          revocationBoundAtMs: bound,
        };
        rows.set(input.sessionId, row);
        return row;
      },
      getSession: async (input: { sessionId: string }) => rows.get(input.sessionId) ?? null,
      deleteSession: async (input: { sessionId: string }) => rows.delete(input.sessionId),
    } as never,
    accountAuthentication: {
      getAccountStateRpc: async () => ({ ...account }),
      initializeAccountStateRpc: vi.fn(),
      advancePasskeyCounterRpc: vi.fn(),
      adoptCoreLifecycleRpc: vi.fn(),
      ...(options.revokes === false ? {} : { revokeAllRpc }),
    } as never,
    authorizationCodes: { store: vi.fn() },
    rateLimit: { check: vi.fn() },
    replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
    lifecycleCore: null,
  });
  async function signIn() {
    const sessionId = await ports.sessions.newSessionId({ tenantId: TENANT });
    const rpc = ports.sessions.forSession({ tenantId: TENANT, sessionId });
    await rpc.createSessionRpc(sessionId, USER, 60, undefined, TENANT);
    return () => rpc.getSessionRpc(sessionId);
  }
  return { ports, env: { AUTH_RUNTIME_PORTS: ports } as unknown as Env, signIn, revokeAllRpc };
}

describe('AWS session revocation port: ending every session', () => {
  it('refuses the sessions there are and accepts one started afterwards', async () => {
    const { env, signIn } = build();
    const [first, second] = [await signIn(), await signIn()];
    expect(await first()).toMatchObject({ userId: USER });

    const revoked = await recordUserSessionRevocationEndingSessions(env, TENANT, USER);
    expect(revoked).toEqual({ revokedAfterMs: expect.any(Number) as number, endedSessionIds: [] });
    expect(await first()).toBeNull();
    expect(await second()).toBeNull();

    const after = await signIn();
    expect(await after()).toMatchObject({ userId: USER });
    // Also with an instant behind the sign-ins (a caller whose clock runs late).
    await recordUserSessionRevocationEndingSessions(env, TENANT, USER, 1);
    expect(await after()).toBeNull();
  });

  it('refuses another account than the port was opened for, and an invalid instant', async () => {
    const { ports, revokeAllRpc } = build();
    const rpc = ports.sessionRevocation.forAccount({
      tenantId: TENANT,
      userId: USER,
    }) as unknown as {
      revokeAllEndingSessionsRpc(...args: [string, string, string, number, number]): Promise<never>;
    };
    await expect(
      rpc.revokeAllEndingSessionsRpc('tenant-b', USER, `account:${USER}`, 1, 1)
    ).rejects.toThrow('auth_runtime_account_identity_mismatch');
    await expect(
      rpc.revokeAllEndingSessionsRpc(TENANT, 'user-b', 'account:user-b', 1, 1)
    ).rejects.toThrow('auth_runtime_account_identity_mismatch');
    await expect(
      rpc.revokeAllEndingSessionsRpc(TENANT, USER, `account:${USER}`, 1, 0)
    ).rejects.toThrow('session_list_timestamp_invalid');
    expect(revokeAllRpc).not.toHaveBeenCalled();
  });

  it('is not offered by a state store that cannot move the epoch on request', () => {
    const { ports } = build({ revokes: false });
    expect(
      'revokeAllEndingSessionsRpc' in
        ports.sessionRevocation.forAccount({ tenantId: TENANT, userId: USER })
    ).toBe(false);
  });

  describe('of an account without a state', () => {
    type Row = { lifecycle: string | null; revokedAfterMs: number | null };
    const none: Row = { lifecycle: null, revokedAfterMs: null };

    function buildAbsent(
      options: {
        /** The Core row's lifecycle; null: no such account. */
        core?: string | null;
        /** Another writer's row, created while Core is read. */
        meanwhile?: Row;
        adopt?: () => Promise<never>;
        source?: 'revocationCore' | 'lifecycleCore' | 'none';
      } = {}
    ) {
      const { core = 'active', meanwhile, source = 'revocationCore' } = options;
      const stored: { row: Row | null } = { row: null };
      const adoptCoreLifecycleRpc = vi.fn(
        async (_t: string, _u: string, _a: string, lifecycle: string) => {
          if (options.adopt) return options.adopt();
          stored.row ??= { lifecycle, revokedAfterMs: null };
          return { state: stored.row, endedSessions: [], changed: true };
        }
      );
      const queryOne = vi.fn(async () => {
        if (meanwhile) stored.row = { ...meanwhile };
        return core === null
          ? null
          : {
              user_id: USER,
              account_type: 'user',
              account_lifecycle_state: core,
              subject_lifecycle_state: 'active',
              directory_publication_state: 'active',
              account_updated_at: 1_700_000_000_000,
              subject_updated_at: 1_700_000_000_000,
              account_metadata_json:
                '{"lifecycle_version_ms":1234,"lifecycle_operation_id":"op-1"}',
            };
      });
      const readCore = async () =>
        ({ ...sqliteAdapter(openSqlite()), queryOne }) as unknown as DatabaseAdapter;
      const ports = createAuthRuntimePorts({
        state: {} as never,
        accountAuthentication: {
          getAccountStateRpc: async () => stored.row ?? none,
          adoptCoreLifecycleRpc,
          revokeAllRpc: async (_t: string, _u: string, _a: string, at: number) => {
            if (!stored.row) return null;
            const revokedAfterMs = Math.max((stored.row.revokedAfterMs ?? 0) + 2, at);
            stored.row = { ...stored.row, revokedAfterMs };
            return { revokedAfterMs };
          },
        } as never,
        authorizationCodes: { store: vi.fn() },
        rateLimit: { check: vi.fn() },
        replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
        lifecycleCore: source === 'lifecycleCore' ? readCore : null,
        ...(source === 'revocationCore' ? { revocationCore: readCore } : {}),
      });
      const env = {
        AUTH_RUNTIME_PORTS: ports,
        RUNTIME_DATA_PORTS: { resolveAccountCoreForLifecycleGate: readCore },
      } as unknown as Env;
      return { env, stored, adoptCoreLifecycleRpc };
    }
    const end = (env: Env, at = 5_000) =>
      recordUserSessionRevocationEndingSessions(env, TENANT, USER, at);

    it.each(['revocationCore', 'lifecycleCore'] as const)(
      'creates it from Core (%s) and keeps the epoch, so a code issued before is refused',
      async (source) => {
        const { env, stored, adoptCoreLifecycleRpc } = buildAbsent({ source });
        const code = await tier2CodeBound(env, { tenantId: TENANT, userId: USER });
        expect(code).toEqual({ kind: 'bound', ms: 1 });

        expect((await end(env)).revokedAfterMs).toBe(5_000);
        expect(stored.row).toEqual({ lifecycle: 'active', revokedAfterMs: 5_000 });
        expect(adoptCoreLifecycleRpc).toHaveBeenCalledExactlyOnceWith(
          TENANT,
          USER,
          `account:${USER}`,
          'active',
          1234,
          'op-1',
          expect.any(Number)
        );
        expect(
          await admitCodeBound(
            env,
            { tenantId: TENANT, userId: USER },
            codeBoundPlan({ bound: { ...code, source: 'supplied' } })
          )
        ).toEqual({ outcome: 'deny', reason: 'grant_revoked' });
      }
    );

    it("records Core's lifecycle, not an active one", async () => {
      const { env, stored } = buildAbsent({ core: 'suspended' });
      await end(env);
      expect(stored.row).toEqual({ lifecycle: 'suspended', revokedAfterMs: 5_000 });
    });

    it('moves the epoch of a row another writer created meanwhile', async () => {
      const { env, stored } = buildAbsent({
        meanwhile: { lifecycle: 'active', revokedAfterMs: null },
      });
      await end(env);
      expect(stored.row?.revokedAfterMs).toBe(5_000);
    });

    it("moves it also when that row refuses Core's snapshot", async () => {
      const { env, stored } = buildAbsent({
        meanwhile: { lifecycle: 'deleting', revokedAfterMs: 9_000 },
        adopt: () => Promise.reject(new Error('lifecycle_divergence_terminal')),
      });
      expect((await end(env)).revokedAfterMs).toBe(9_002);
      expect(stored.row?.lifecycle).toBe('deleting');
    });

    it('writes nothing for an account Core does not have', async () => {
      const { env, stored, adoptCoreLifecycleRpc } = buildAbsent({ core: null });
      expect((await end(env)).revokedAfterMs).toBe(5_000);
      expect(adoptCoreLifecycleRpc).not.toHaveBeenCalled();
      expect(stored.row).toBeNull();
    });

    it('fails rather than answering success with no epoch stored', async () => {
      await expect(end(buildAbsent({ source: 'none' }).env)).rejects.toThrow(
        'auth_runtime_revocation_core_required'
      );
      const { env } = buildAbsent({
        adopt: () => Promise.reject(new Error('state_unavailable')),
      });
      await expect(end(env)).rejects.toMatchObject({
        message: 'account_auth_state_uninitialized',
        cause: { message: 'state_unavailable' },
      });
    });
  });
});
