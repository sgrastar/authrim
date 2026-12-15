import { testLifecycleAudit } from './helpers/test-lifecycle-audit';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  adoptCoreLifecycle,
  type AccountAuthenticationSnapshot,
  type DatabaseAdapter,
  type Env,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import { getCanonicalAccountStatus, transitionAccountLifecycle } from '../account-status';
import { openCoreStore } from './helpers/core-schema-sqlite';

/** The tenant Core (every D1 migration), one account with its subject; D1's batch semantics. */
function store() {
  const { db, adapter } = openCoreStore('tenant-a');
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, created_at, updated_at)
           VALUES ('subject:user-1', 'tenant-a', 'person', 'active', 0, 0)`);
  db.exec(`INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
             primary_subject_id, directory_publication_state, created_at, updated_at)
           VALUES ('account:user-1', 'tenant-a', 'user', 'active', 'user-1', 'subject:user-1', 'active', 0, 0)`);
  const core: DatabaseAdapter = {
    ...adapter,
    // As D1: the statements ran; a row-count assertion then fails the call.
    async batch(statements: PreparedStatement[]) {
      const results = await adapter.batch(statements);
      statements.forEach((statement, index) => {
        if (
          statement.expectedRowsAffected !== undefined &&
          results[index]?.rowsAffected !== statement.expectedRowsAffected
        )
          throw new Error('database_batch_rows_affected_mismatch');
      });
      return results;
    },
  };
  return Object.assign(core, { db });
}

/** The account's authentication state (one DO), following the shared adopt rule. */
function authenticationState() {
  const log: string[] = [];
  let state: AccountAuthenticationSnapshot = {
    revokedAfterMs: null,
    lastLoginAtMs: 500,
    lifecycle: 'active',
    lifecycleVersionMs: 1,
    lifecycleOperationId: null,
  };
  const stub = {
    async adoptCoreLifecycleRpc(
      _tenantId: string,
      _userId: string,
      _accountId: string,
      lifecycle: AccountAuthenticationSnapshot['lifecycle'] & string,
      versionMs: number,
      operationId: string | null
    ) {
      log.push(`adopt ${lifecycle}@${versionMs}`);
      const previous = state.revokedAfterMs;
      const next = adoptCoreLifecycle(state, { lifecycle, versionMs, operationId });
      if (next) state = next;
      const ended = next && next.revokedAfterMs !== previous ? [{ sessionId: 'session-1' }] : [];
      return { state, endedSessions: ended, changed: next !== null };
    },
  };
  const env = {
    SESSION_REVOCATION_STORE: { idFromName: (name: string) => name, get: () => stub },
  } as unknown as Env;
  return { env, log, current: () => state };
}

describe('account status', () => {
  let core: ReturnType<typeof store>;
  beforeEach(() => {
    core = store();
  });

  const subject = () =>
    (
      core.db
        .prepare("SELECT lifecycle_state FROM identity_subjects WHERE id = 'subject:user-1'")
        .get() as { lifecycle_state: string }
    ).lifecycle_state;
  const transition = (
    env: Env,
    over: Partial<Parameters<typeof transitionAccountLifecycle>[2]> = {}
  ) =>
    transitionAccountLifecycle(env, core, {
      tenantId: 'tenant-a',
      userId: 'user-1',
      lifecycle: 'suspended',
      status: 'suspended',
      versionMs: 1_000,
      operationId: 'op-1',
      revokeSessions: true,
      audit: testLifecycleAudit('user.suspended'),
      ...over,
    });

  it('sets the account and its subject together (Core first), then the state follows', async () => {
    const auth = authenticationState();
    const ended: string[] = [];
    await expect(
      transition(auth.env, {
        metadataPatch: { suspended_at: 1 },
        onSessionsEnded: (ids) => ended.push(...ids),
      })
    ).resolves.toBe('taken');
    const status = await getCanonicalAccountStatus(core, 'tenant-a', 'user-1');
    expect(status).toMatchObject({ lifecycle_state: 'suspended', status: 'suspended' });
    expect(status?.lifecycle_operation_id).toBe('op-1');
    expect(status?.lifecycle_version_ms).toBeGreaterThanOrEqual(1_000);
    expect(subject()).toBe('suspended');
    // The settle of the snapshot read (active: nothing to do), then the follower.
    expect(auth.log).toEqual([`adopt active@1`, `adopt suspended@${status?.lifecycle_version_ms}`]);
    expect(auth.current()).toMatchObject({ lifecycle: 'suspended' });
    expect(ended).toEqual(['session-1']);
  });

  it('takes the same operation again as done (a retry), changing nothing', async () => {
    const auth = authenticationState();
    await transition(auth.env);
    const before = core.db.prepare('SELECT metadata_json FROM identity_accounts').get();
    await expect(transition(auth.env, { versionMs: 9_999_999_999_999 })).resolves.toBe('taken');
    expect(core.db.prepare('SELECT metadata_json FROM identity_accounts').get()).toEqual(before);
  });

  it('is superseded when Core recorded a later transition by another operation', async () => {
    const auth = authenticationState();
    await transition(auth.env, { versionMs: Date.now() + 60_000, operationId: 'op-newer' });
    await expect(
      transition(auth.env, { lifecycle: 'active', status: 'active', operationId: 'op-older' })
    ).resolves.toBe('superseded');
    expect((await getCanonicalAccountStatus(core, 'tenant-a', 'user-1'))?.lifecycle_state).toBe(
      'suspended'
    );
  });

  it('never sets an account being deleted, or deleted, back to another status', async () => {
    const auth = authenticationState();
    for (const state of ['deleting', 'deleted']) {
      core.db.exec(`UPDATE identity_accounts SET lifecycle_state = '${state}'`);
      await expect(
        transition(auth.env, { lifecycle: 'active', status: 'active', operationId: `op-${state}` })
      ).rejects.toThrow();
      expect(
        (
          core.db.prepare('SELECT lifecycle_state FROM identity_accounts').get() as {
            lifecycle_state: string;
          }
        ).lifecycle_state
      ).toBe(state);
    }
  });

  it('refuses a metadata key that is not a plain name, or one the lifecycle owns', async () => {
    const auth = authenticationState();
    await expect(transition(auth.env, { metadataPatch: { 'a.b': 1 } })).rejects.toThrow(
      'account_status_metadata_key_invalid'
    );
    await expect(
      transition(auth.env, { metadataPatch: { lifecycle_version_ms: 1 } })
    ).rejects.toThrow('account_status_metadata_key_invalid');
    expect(subject()).toBe('active');
  });

  it('activates the account, and the state follows only after Core is active', async () => {
    const auth = authenticationState();
    await transition(auth.env);
    auth.log.length = 0;
    await expect(
      transition(auth.env, {
        lifecycle: 'active',
        status: 'active',
        versionMs: Date.now() + 120_000,
        operationId: 'op-2',
        revokeSessions: false,
      })
    ).resolves.toBe('taken');
    expect(subject()).toBe('active');
    expect(auth.current().lifecycle).toBe('active');
    expect(auth.log.at(-1)).toMatch(/^adopt active@/u);
  });
});
