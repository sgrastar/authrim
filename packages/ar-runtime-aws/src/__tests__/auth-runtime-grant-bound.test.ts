/**
 * The grant bound reservation on the AWS session revocation port: offered when the state store
 * reserves bounds, so a passkey proof gets a reserved bound (not the clamped proof instant), and
 * scoped to the account the port was opened for.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { reserveGrantBound } from '@authrim/ar-lib-core/services/account-lifecycle/producer-bound';
import { createAuthRuntimePorts } from '../auth-runtime';

function build(accountAuthentication: Record<string, unknown>) {
  return createAuthRuntimePorts({
    state: {} as never,
    accountAuthentication: {
      getAccountStateRpc: vi.fn(async () => ({ lifecycle: 'active', revokedAfterMs: 900 })),
      initializeAccountStateRpc: vi.fn(),
      advancePasskeyCounterRpc: vi.fn(),
      adoptCoreLifecycleRpc: vi.fn(),
      ...accountAuthentication,
    } as never,
    authorizationCodes: { store: vi.fn() },
    rateLimit: { check: vi.fn() },
    replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
    lifecycleCore: null,
  });
}

describe('AWS session revocation port: grant bound reservation', () => {
  it('reserves through the store and the sign-in carries the reserved bound', async () => {
    const reserve = vi.fn(async () => ({ v: 1 as const, boundAtMs: 1_234 }));
    const ports = build({ reserveGrantBoundRpc: reserve });
    const env = { AUTH_RUNTIME_PORTS: ports } as unknown as Env;
    const result = await reserveGrantBound(env, {
      tenantId: 'tenant-a',
      userId: 'user-a',
      provenAtMs: 1_000,
    });
    expect(result).toEqual({ outcome: 'bound', boundAtMs: 1_234, source: 'reserved' });
    expect(reserve).toHaveBeenCalledWith('tenant-a', 'user-a', 'account:user-a', 1_000);
  });

  it('maps a refusal of the account to a denial and a store failure to unavailable', async () => {
    const denied = build({
      reserveGrantBoundRpc: vi.fn(async () => {
        throw new Error('account_authentication_not_allowed');
      }),
    });
    expect(
      await reserveGrantBound({ AUTH_RUNTIME_PORTS: denied } as unknown as Env, {
        tenantId: 'tenant-a',
        userId: 'user-a',
        provenAtMs: 1_000,
      })
    ).toEqual({ outcome: 'deny', reason: 'account_not_active' });
    const failing = build({
      reserveGrantBoundRpc: vi.fn(async () => {
        throw new Error('connection reset');
      }),
    });
    expect(
      await reserveGrantBound({ AUTH_RUNTIME_PORTS: failing } as unknown as Env, {
        tenantId: 'tenant-a',
        userId: 'user-a',
        provenAtMs: 1_000,
      })
    ).toEqual({ outcome: 'unavailable' });
  });

  it('refuses a request naming another account than the port was opened for', async () => {
    const reserve = vi.fn();
    const rpc = build({ reserveGrantBoundRpc: reserve }).sessionRevocation.forAccount({
      tenantId: 'tenant-a',
      userId: 'user-a',
    }) as unknown as {
      reserveGrantBoundRpc(t: string, u: string, a: string, p: number): Promise<unknown>;
    };
    await expect(
      rpc.reserveGrantBoundRpc('tenant-b', 'user-a', 'account:user-a', 1)
    ).rejects.toThrow('auth_runtime_account_identity_mismatch');
    await expect(
      rpc.reserveGrantBoundRpc('tenant-a', 'user-b', 'account:user-b', 1)
    ).rejects.toThrow('auth_runtime_account_identity_mismatch');
    expect(reserve).not.toHaveBeenCalled();
  });

  it('offers no reservation when the store has none', () => {
    const rpc = build({}).sessionRevocation.forAccount({ tenantId: 'tenant-a', userId: 'user-a' });
    expect('reserveGrantBoundRpc' in rpc).toBe(false);
  });
});
