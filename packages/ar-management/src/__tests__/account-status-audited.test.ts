/**
 * Admin suspend/lock/activate: the lifecycle audit co-commits on both runtimes, whatever
 * ADMIN_DIRECTORY_AUDIT_CO_COMMIT says. Intent first (refused: Core unchanged), marker in the
 * Core CAS batch, outcome after; a repeated request converges and a retry repairs the follower.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adoptCoreLifecycle,
  createMemoryAccountLifecycleAuditStore,
  type AccountAuthenticationSnapshot,
  type Env,
} from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';

const audit = vi.hoisted(() => ({
  store: null as null | ReturnType<
    typeof import('@authrim/ar-lib-core').createMemoryAccountLifecycleAuditStore
  >,
}));
vi.mock('../account-lifecycle-audit', async () => {
  const core = await import('@authrim/ar-lib-core');
  return {
    accountLifecycleAuditFromContext: async (
      _c: unknown,
      action: import('@authrim/ar-lib-core').AccountLifecycleAuditAction
    ) => ({ store: audit.store!, action, actor: core.systemLifecycleAuditActor('test') }),
  };
});

import { transitionAccountLifecycleAudited } from '../account-status-audited';

const dispose: Array<() => void> = [];
afterEach(() => {
  for (const close of dispose.splice(0)) close();
});

function fixture() {
  const core = openCoreStore('tenant-a');
  dispose.push(() => core.db.close());
  core.db.exec('PRAGMA foreign_keys = ON');
  audit.store = createMemoryAccountLifecycleAuditStore();
  core.db
    .exec(`INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, created_at, updated_at)
                VALUES ('subject-1', 'tenant-a', 'person', 'active', 1, 1)`);
  core.db
    .exec(`INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
                  primary_subject_id, directory_publication_state, created_at, updated_at)
                VALUES ('account:user-1', 'tenant-a', 'user', 'active', 'user-1', 'subject-1', 'active', 1, 1)`);
  let followerFails = false;
  let state: AccountAuthenticationSnapshot = {
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: 'active',
    lifecycleVersionMs: 1,
    lifecycleOperationId: null,
  };
  const env = {
    SESSION_REVOCATION_STORE: {
      idFromName: (name: string) => name,
      get: () => ({
        adoptCoreLifecycleRpc: async (...args: unknown[]) => {
          // Fails to follow a restriction only (the pre-commit settle of 'active' still works).
          if (followerFails && args[3] !== 'active') throw new Error('do_unavailable');
          const next = adoptCoreLifecycle(state, {
            lifecycle: args[3] as NonNullable<AccountAuthenticationSnapshot['lifecycle']>,
            versionMs: args[4] as number,
            operationId: args[5] as string | null,
          });
          if (next) state = next;
          return { state, endedSessions: [], changed: next !== null };
        },
      }),
    },
  } as unknown as Env;
  const c = { env } as never;
  const lifecycle = () =>
    (
      core.db.prepare('SELECT lifecycle_state FROM identity_accounts').get() as {
        lifecycle_state: string;
      }
    ).lifecycle_state;
  const markers = () =>
    core.db
      .prepare(
        "SELECT status FROM idempotency_records WHERE method = 'INTERNAL_ACCOUNT_LIFECYCLE_WRITE' ORDER BY created_at, id"
      )
      .all()
      .map((row) => (row as { status: string }).status);
  const outcomes = () =>
    [...audit.store!.records.values()]
      .filter((row) => row.id!.startsWith('account-lifecycle-outcome:'))
      .map((row) => `${row.action}:${row.result}`);
  return {
    core,
    c,
    lifecycle,
    markers,
    outcomes,
    state: () => state,
    failFollower: (fail: boolean) => {
      followerFails = fail;
    },
  };
}

const suspend = {
  tenantId: 'tenant-a',
  userId: 'user-1',
  lifecycle: 'suspended' as const,
  status: 'suspended',
  versionMs: 1_000,
  operationId: 'op-suspend',
  revokeSessions: true,
};

describe('audited account lifecycle transitions (both runtimes, no switch)', () => {
  it('commits the audit marker with the Core transition and records the outcome', async () => {
    const f = fixture();
    await expect(
      transitionAccountLifecycleAudited(f.c, 'user.suspended', f.core.adapter, suspend)
    ).resolves.toBe('taken');
    expect(f.lifecycle()).toBe('suspended');
    expect(f.markers()).toEqual(['completed']);
    expect(f.outcomes()).toEqual(['user.suspended:success']);
    expect(f.state().lifecycle).toBe('suspended');
  });

  it("is never superseded by a Core version ahead of the request's clock", async () => {
    const f = fixture();
    // An earlier transition left Core's version past this request's time (version = v + 1).
    f.core.db.exec(
      `UPDATE identity_accounts SET lifecycle_state = 'suspended',
         metadata_json = '{"status":"suspended","lifecycle_version_ms":5000,"lifecycle_operation_id":"op-old"}'`
    );
    await expect(
      transitionAccountLifecycleAudited(f.c, 'user.activated', f.core.adapter, {
        ...suspend,
        lifecycle: 'active',
        status: 'active',
        operationId: 'op-resume',
        revokeSessions: false,
      })
    ).resolves.toBe('taken');
    expect(f.lifecycle()).toBe('active');
  });

  it('is superseded by a change requested after it (the handler answers 409)', async () => {
    const f = fixture();
    // A suspension requested at 5000 committed while this resume (received at 1000) stalled.
    f.core.db.exec(
      `UPDATE identity_accounts SET lifecycle_state = 'suspended',
         metadata_json = '{"status":"suspended","lifecycle_version_ms":6000,"lifecycle_operation_id":"op-s","lifecycle_requested_at_ms":5000}'`
    );
    await expect(
      transitionAccountLifecycleAudited(f.c, 'user.activated', f.core.adapter, {
        ...suspend,
        lifecycle: 'active',
        status: 'active',
        operationId: 'op-resume',
        revokeSessions: false,
      })
    ).resolves.toBe('superseded');
    expect(f.lifecycle()).toBe('suspended');
  });

  it('changes nothing when the intent cannot be recorded (fail closed)', async () => {
    const f = fixture();
    audit.store!.failCommits(true);
    await expect(
      transitionAccountLifecycleAudited(f.c, 'user.suspended', f.core.adapter, suspend)
    ).rejects.toThrow('account_lifecycle_audit_unavailable');
    expect(f.lifecycle()).toBe('active');
    expect(f.markers()).toEqual([]);
    expect(f.state().lifecycle).toBe('active');
  });

  it('commits only the retried attempt when the first compare-and-set missed', async () => {
    const f = fixture();
    const batch = f.core.adapter.batch.bind(f.core.adapter);
    let first = true;
    vi.spyOn(f.core.adapter, 'batch').mockImplementation(async (statements) => {
      if (first) {
        first = false;
        // Another writer changes the account between the read and this batch.
        f.core.db.exec(
          `UPDATE identity_accounts SET metadata_json = '{"lifecycle_version_ms":2,"lifecycle_operation_id":"other"}'`
        );
      }
      const results = await batch(statements);
      if (statements[0]?.expectedRowsAffected !== undefined && results[0]?.rowsAffected !== 1)
        throw new Error('database_batch_rows_affected_mismatch');
      return results;
    });
    await expect(
      transitionAccountLifecycleAudited(f.c, 'user.suspended', f.core.adapter, suspend)
    ).resolves.toBe('taken');
    expect(f.markers()).toEqual(['completed']);
    expect(f.outcomes()).toEqual(['user.suspended:success']);
  });

  it('converges a repeated suspension: success, no second transition', async () => {
    const f = fixture();
    await transitionAccountLifecycleAudited(f.c, 'user.suspended', f.core.adapter, suspend);
    await expect(
      transitionAccountLifecycleAudited(f.c, 'user.suspended', f.core.adapter, {
        ...suspend,
        operationId: 'op-again',
        versionMs: 2_000,
      })
    ).resolves.toBe('taken');
    expect(f.lifecycle()).toBe('suspended');
    expect(f.outcomes()).toEqual(['user.suspended:success', 'user.suspended:success']);
  });

  it('repairs a follower that failed after the Core commit on retry', async () => {
    const f = fixture();
    f.failFollower(true);
    await expect(
      transitionAccountLifecycleAudited(f.c, 'user.suspended', f.core.adapter, suspend)
    ).rejects.toThrow('do_unavailable');
    expect(f.lifecycle()).toBe('suspended');
    expect(f.state().lifecycle).toBe('active');
    // The committed change is recorded as such (the marker decides).
    expect(f.outcomes()).toEqual(['user.suspended:success']);
    f.failFollower(false);
    await expect(
      transitionAccountLifecycleAudited(f.c, 'user.suspended', f.core.adapter, {
        ...suspend,
        operationId: 'op-retry',
        versionMs: 2_000,
      })
    ).resolves.toBe('taken');
    expect(f.state().lifecycle).toBe('suspended');
  });
});
