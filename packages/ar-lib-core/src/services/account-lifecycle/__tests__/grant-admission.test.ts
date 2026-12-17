import { describe, expect, it, vi } from 'vitest';
import { admitGrant } from '../grant-admission';
import { classifyGrantSubject, openGrantSubjectAccount } from '../grant-subject';
import {
  AccountLifecycleUnavailableError,
  type AccountLifecycleGateReader,
  type CoreLifecycleGateState,
} from '../gate-reader';
import type { Env } from '../../../types/env';

const env = {} as Env;
const ACTIVE_CORE: CoreLifecycleGateState = {
  lifecycleState: 'active',
  subjectLifecycleState: 'active',
  directoryPublicationState: 'active',
};

type AuthRead = { revokedAfterMs: number | null; lifecycle: 'active' | 'suspended' | null };

function harness(reads: AuthRead[], core: CoreLifecycleGateState | null | Error = ACTIVE_CORE) {
  const order: string[] = [];
  const queue = [...reads];
  const readAuthenticationState = vi.fn(async () => {
    order.push('auth');
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (!next) throw new Error('no_state');
    return next;
  });
  const gate: AccountLifecycleGateReader = {
    read: vi.fn(async () => {
      order.push('core');
      if (core instanceof Error) throw core;
      return core;
    }),
  };
  return { order, deps: { readAuthenticationState, gate } };
}

const who = { tenantId: 'tenant-a', userId: 'user-1' };

describe('admitGrant', () => {
  it('reads auth, then Core, then auth again, and admits a bound above the epoch', async () => {
    const { order, deps } = harness([{ revokedAfterMs: 1_000, lifecycle: 'active' }]);
    await expect(admitGrant(env, { ...who, boundAtMs: 1_001 }, deps)).resolves.toEqual({
      outcome: 'allow',
      revokedAfterMs: 1_000,
    });
    expect(order).toEqual(['auth', 'core', 'auth']);
  });

  it('refuses a bound at or below the epoch without reading Core', async () => {
    const { order, deps } = harness([{ revokedAfterMs: 1_000, lifecycle: 'active' }]);
    await expect(admitGrant(env, { ...who, boundAtMs: 1_000 }, deps)).resolves.toEqual({
      outcome: 'deny',
      reason: 'grant_revoked',
    });
    expect(order).toEqual(['auth']);
  });

  it('accepts small epoch-relative bounds: 1 with no epoch, E + 1 with an epoch ahead of the clock', async () => {
    const ahead = Date.now() + 60_000;
    await expect(
      admitGrant(
        env,
        { ...who, boundAtMs: 1 },
        harness([{ revokedAfterMs: null, lifecycle: 'active' }]).deps
      )
    ).resolves.toMatchObject({ outcome: 'allow' });
    await expect(
      admitGrant(
        env,
        { ...who, boundAtMs: ahead + 1 },
        harness([{ revokedAfterMs: ahead, lifecycle: 'active' }]).deps
      )
    ).resolves.toMatchObject({ outcome: 'allow' });
  });

  it("D13: admits 'none' while no epoch exists and refuses it once one does", async () => {
    await expect(
      admitGrant(
        env,
        { ...who, boundAtMs: 'none' },
        harness([{ revokedAfterMs: null, lifecycle: 'active' }]).deps
      )
    ).resolves.toMatchObject({ outcome: 'allow' });
    await expect(
      admitGrant(
        env,
        { ...who, boundAtMs: 'none' },
        harness([{ revokedAfterMs: 5, lifecycle: 'active' }]).deps
      )
    ).resolves.toEqual({ outcome: 'deny', reason: 'grant_revoked' });
  });

  it('refuses a lifecycle that is not active, on the auth state or on Core', async () => {
    await expect(
      admitGrant(
        env,
        { ...who, boundAtMs: 10 },
        harness([{ revokedAfterMs: null, lifecycle: 'suspended' }]).deps
      )
    ).resolves.toEqual({ outcome: 'deny', reason: 'account_not_active' });
    await expect(
      admitGrant(
        env,
        { ...who, boundAtMs: 10 },
        harness([{ revokedAfterMs: null, lifecycle: 'active' }], {
          ...ACTIVE_CORE,
          lifecycleState: 'suspended',
        }).deps
      )
    ).resolves.toEqual({ outcome: 'deny', reason: 'account_not_active' });
    await expect(
      admitGrant(
        env,
        { ...who, boundAtMs: 10 },
        harness([{ revokedAfterMs: null, lifecycle: 'active' }], null).deps
      )
    ).resolves.toEqual({ outcome: 'deny', reason: 'account_not_active' });
  });

  it('refuses when a suspension lands between the Core read and the second auth read', async () => {
    const { order, deps } = harness([
      { revokedAfterMs: 100, lifecycle: 'active' },
      { revokedAfterMs: 500, lifecycle: 'active' },
    ]);
    await expect(admitGrant(env, { ...who, boundAtMs: 200 }, deps)).resolves.toEqual({
      outcome: 'deny',
      reason: 'grant_revoked',
    });
    expect(order).toEqual(['auth', 'core', 'auth']);
  });

  it('leaves an uninitialized state (no lifecycle, no epoch) to Core, as the session gate does', async () => {
    await expect(
      admitGrant(
        env,
        { ...who, boundAtMs: 1 },
        harness([{ revokedAfterMs: null, lifecycle: null }]).deps
      )
    ).resolves.toMatchObject({ outcome: 'allow', revokedAfterMs: null });
  });

  it('answers unavailable when the auth state or Core cannot be read', async () => {
    const failing = harness([]);
    await expect(admitGrant(env, { ...who, boundAtMs: 10 }, failing.deps)).resolves.toEqual({
      outcome: 'unavailable',
      source: 'authentication_state',
    });
    await expect(
      admitGrant(
        env,
        { ...who, boundAtMs: 10 },
        harness(
          [{ revokedAfterMs: null, lifecycle: 'active' }],
          new AccountLifecycleUnavailableError()
        ).deps
      )
    ).resolves.toEqual({ outcome: 'unavailable', source: 'core' });
  });

  it('refuses a malformed bound without reading anything', async () => {
    for (const bound of [0, -1, 1.5, Number.NaN, '5' as never]) {
      const { order, deps } = harness([{ revokedAfterMs: null, lifecycle: 'active' }]);
      await expect(admitGrant(env, { ...who, boundAtMs: bound }, deps)).resolves.toEqual({
        outcome: 'deny',
        reason: 'grant_bound_malformed',
      });
      expect(order).toEqual([]);
    }
  });

  it('only decides: it never hydrates or settles the authentication state', async () => {
    const adoptCoreLifecycleRpc = vi.fn();
    const getAccountStateRpc = vi.fn(async () => ({
      revokedAfterMs: null,
      lastLoginAtMs: null,
      lifecycle: null,
      lifecycleVersionMs: null,
      lifecycleOperationId: null,
    }));
    const doEnv = {
      SESSION_REVOCATION_STORE: {
        idFromName: (name: string) => name,
        get: () => ({ getAccountStateRpc, adoptCoreLifecycleRpc }),
      },
    } as unknown as Env;
    const gate: AccountLifecycleGateReader = { read: async () => ACTIVE_CORE };
    await expect(admitGrant(doEnv, { ...who, boundAtMs: 5 }, { gate })).resolves.toMatchObject({
      outcome: 'allow',
    });
    expect(getAccountStateRpc).toHaveBeenCalledTimes(2);
    expect(adoptCoreLifecycleRpc).not.toHaveBeenCalled();
  });
});

describe('classifyGrantSubject', () => {
  const access = { token_use: 'access', jti: 'jti-1' };

  it('classifies client, machine and admin-agent principals as non-account', () => {
    expect(classifyGrantSubject({ ...access, sub: 'client:c1', client_id: 'c1' })).toEqual({
      class: 'non_account_principal',
      kind: 'client',
    });
    expect(
      classifyGrantSubject({
        ...access,
        sub: 'machine:m1',
        actor_type: 'machine',
        actor_id: 'm1',
      })
    ).toEqual({ class: 'non_account_principal', kind: 'machine' });
    expect(
      classifyGrantSubject({
        ...access,
        sub: 'admin_user:a1',
        grant_id: 'agf_1',
        actor_mode: 'mode_a',
      })
    ).toEqual({ class: 'non_account_principal', kind: 'admin_agent' });
  });

  it('classifies an elevation whose target is not a user as non-user', () => {
    expect(
      classifyGrantSubject({
        ...access,
        sub: 'artifact-1',
        authrim_elevation: { target_subject_type: 'artifact' },
      })
    ).toEqual({ class: 'non_user_elevation' });
    expect(
      classifyGrantSubject({
        ...access,
        sub: 'user-1',
        authrim_elevation: { target_subject_type: 'user' },
      })
    ).toEqual({ class: 'account' });
  });

  it('classifies an external subject without a sealed reference as external', () => {
    expect(
      classifyGrantSubject({
        ...access,
        sub: 'ext-1',
        authrim_subject_issuer: 'https://idp.example',
      })
    ).toEqual({ class: 'external_subject', issuer: 'https://idp.example' });
    expect(
      classifyGrantSubject({
        ...access,
        sub: 'ext-1',
        authrim_subject_issuer: 'https://idp.example',
        authrim_subject_ref: 'sr1.x',
      })
    ).toEqual({ class: 'account' });
  });

  it('treats a token recording a user grant as an account, whatever its sub looks like', () => {
    expect(
      classifyGrantSubject({
        ...access,
        sub: 'client:c1',
        client_id: 'c1',
        authrim_consent_generation: 3,
      })
    ).toEqual({ class: 'account' });
    expect(classifyGrantSubject({ ...access, sub: 'user-1' })).toEqual({ class: 'account' });
  });
});

describe('openGrantSubjectAccount', () => {
  it('names the account by sub for an access token, and refuses an unproven sub', async () => {
    await expect(
      openGrantSubjectAccount({}, 'tenant-a', { sub: 'user-1', token_use: 'access', jti: 'j' })
    ).resolves.toEqual({ kind: 'account', userId: 'user-1' });
    await expect(openGrantSubjectAccount({}, 'tenant-a', { sub: 'mapped-1' })).resolves.toEqual({
      kind: 'deny',
      reason: 'subject_reference_invalid',
    });
  });

  it('answers unavailable when a sealed reference cannot be opened for lack of the key', async () => {
    await expect(
      openGrantSubjectAccount({}, 'tenant-a', {
        sub: 'pairwise-1',
        client_id: 'c1',
        authrim_consent_generation: 1,
        authrim_subject_ref: 'sr1.AAAA',
      })
    ).resolves.toEqual({ kind: 'unavailable' });
  });
});
