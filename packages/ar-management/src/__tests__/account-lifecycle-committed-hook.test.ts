/**
 * The follower's `onLifecycleCommitted` hook (what queues end-user credential revocation): it runs
 * after the account change committed, for a taken or an already-applied transition, and its error
 * reaches the caller of the transition so the caller retries (owner decision O2).
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  adoptCoreLifecycle,
  transitionAccountLifecycleOnCore,
  type AccountAuthenticationSnapshot,
  type AccountAuthStateFollower,
  type AccountLifecycleCommittedEvent,
} from '@authrim/ar-lib-core';
import { openTemplatedCoreStore } from './helpers/core-schema-sqlite';
import { testLifecycleAudit } from './helpers/test-lifecycle-audit';

const TENANT = 'tenant-a';
const USER = 'user-a';
const dispose: Array<() => void> = [];
afterEach(() => {
  for (const close of dispose.splice(0)) close();
});

function seededStore() {
  const core = openTemplatedCoreStore(TENANT);
  dispose.push(() => core.db.close());
  core.db
    .prepare(
      "INSERT INTO identity_subjects(id,tenant_id,subject_type,lifecycle_state,created_at,updated_at) VALUES('subject-a',?,'person','active',1,1)"
    )
    .run(TENANT);
  core.db
    .prepare(
      "INSERT INTO identity_accounts(id,tenant_id,account_type,lifecycle_state,user_id,primary_subject_id,created_at,updated_at) VALUES(?,?,'user','active',?,?,1,1)"
    )
    .run(`account:${USER}`, TENANT, USER, 'subject-a');
  core.db
    .prepare("UPDATE identity_accounts SET directory_publication_state = 'active' WHERE id = ?")
    .run(`account:${USER}`);
  return core;
}

function follower(hook?: (event: AccountLifecycleCommittedEvent) => Promise<void>) {
  let state: AccountAuthenticationSnapshot = {
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: null,
    lifecycleVersionMs: null,
    lifecycleOperationId: null,
  };
  const result: AccountAuthStateFollower = {
    async adopt(input) {
      const next = adoptCoreLifecycle(state, input);
      if (next) state = next;
      return { state, endedSessionIds: [] };
    },
    ...(hook ? { onLifecycleCommitted: hook } : {}),
  };
  return result;
}

const transition = (
  core: ReturnType<typeof seededStore>,
  authState: AccountAuthStateFollower,
  lifecycleState: 'suspended' | 'active',
  operationId: string,
  versionMs: number,
  extra: { onSessionsEnded?: (ids: string[]) => void } = {}
) =>
  transitionAccountLifecycleOnCore(
    { core: core.adapter, authState, now: () => versionMs },
    {
      tenantId: TENANT,
      userId: USER,
      lifecycleState,
      status: lifecycleState,
      operationId,
      requestedVersionMs: versionMs,
      newRequest: true,
      audit: testLifecycleAudit(),
      convergeOnTarget: true,
      ...extra,
    }
  );

describe('AccountAuthStateFollower.onLifecycleCommitted', () => {
  it('is called once with the committed lifecycle and version for a taken transition', async () => {
    const core = seededStore();
    const events: AccountLifecycleCommittedEvent[] = [];
    const result = await transition(
      core,
      follower(async (event) => void events.push(event)),
      'suspended',
      'op-1',
      1_000
    );
    expect(result.outcome).toBe('taken');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tenantId: TENANT,
      userId: USER,
      lifecycleState: 'suspended',
      operationId: 'op-1',
      outcome: 'taken',
    });
  });

  it('is still called through the session-ending wrapper', async () => {
    const core = seededStore();
    const events: AccountLifecycleCommittedEvent[] = [];
    await transition(
      core,
      follower(async (event) => void events.push(event)),
      'suspended',
      'op-1',
      1_000,
      {
        onSessionsEnded: () => undefined,
      }
    );
    expect(events).toHaveLength(1);
  });

  it('propagates its failure to the caller, whose retry (already applied) calls it again', async () => {
    const core = seededStore();
    let calls = 0;
    const flaky = follower(async () => {
      calls += 1;
      if (calls === 1) throw new Error('enqueue_failed');
    });
    await expect(transition(core, flaky, 'suspended', 'op-1', 1_000)).rejects.toThrow(
      'enqueue_failed'
    );
    // The account change had committed; the retry converges on it and queues the event again.
    const retry = await transition(core, flaky, 'suspended', 'op-1', 1_000);
    expect(retry.outcome).toBe('already_applied');
    expect(calls).toBe(2);
  });

  it('a follower without the hook changes nothing', async () => {
    const core = seededStore();
    const result = await transition(core, follower(), 'suspended', 'op-1', 1_000);
    expect(result.outcome).toBe('taken');
  });
});
