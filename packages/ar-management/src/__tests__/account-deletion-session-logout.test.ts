/**
 * A signed-in account's deletion ends its sessions when the authentication state follows the
 * acceptance; those sessions must still reach the relying-party logout, also when the run stops
 * right after acceptance and recovery finishes it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountAuthStateFollower } from '@authrim/ar-lib-core';
import { runAccountDeletion } from '../account-deletion-runner';
import { accountDeletionId } from '@authrim/ar-lib-core/services/account-lifecycle/deletion-plan';
import {
  deletionFixture,
  followerFake,
  TENANT,
  type DeletionFixture,
} from './helpers/account-deletion-fixture';

let fixture: DeletionFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

/** Two live sessions, ended once by the first epoch move to a deletion lifecycle. */
function signedInFollower(): AccountAuthStateFollower {
  const base = followerFake();
  let live = ['session-1', 'session-2'];
  return {
    async adopt(input) {
      const result = await base.adopt(input);
      if (input.lifecycle !== 'deleting' && input.lifecycle !== 'deleted') return result;
      const ended = live;
      live = [];
      return { ...result, endedSessionIds: ended };
    },
  };
}

const reported = (spy: ReturnType<typeof vi.fn>) =>
  spy.mock.calls.flatMap(([input]) => (input as { sessionIds: string[] }).sessionIds).sort();

describe('account deletion: sessions ended by the lifecycle transitions', () => {
  it('hands the sessions acceptance ended to the logout, under the deletion id', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount('user-a');
    const result = await runAccountDeletion(fixture.ports({ authState: signedInFollower() }), {
      tenantId: TENANT,
      userId: 'user-a',
      request: fixture.request(),
    });
    // Erased and finalized; the Lookup removal is the directory worker's (accepted).
    expect(result.outcome).toBe('accepted');
    expect(reported(fixture.sessionsEnded)).toEqual(['session-1', 'session-2']);
    const deletionId = await accountDeletionId(TENANT, 'account:user-a');
    for (const [input] of fixture.sessionsEnded.mock.calls)
      expect((input as { operationId: string }).operationId).toBe(deletionId);
  });

  it('keeps them when the run stops right after acceptance and recovery finishes it', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount('user-a');
    const follower = signedInFollower();
    await expect(
      runAccountDeletion(
        fixture.ports({
          authState: follower,
          eraseIdentifierValues: async () => {
            throw new Error('admin_database_unavailable');
          },
        }),
        { tenantId: TENANT, userId: 'user-a', request: fixture.request() }
      )
    ).rejects.toThrow('admin_database_unavailable');
    // Reported before the run went on, so the crash did not lose them.
    expect(reported(fixture.sessionsEnded)).toEqual(['session-1', 'session-2']);

    // Recovery: the state already moved, so the follower ends nothing more.
    const recovered = await runAccountDeletion(fixture.ports({ authState: follower }), {
      tenantId: TENANT,
      userId: 'user-a',
    });
    expect(recovered.outcome).toBe('accepted');
    expect(
      fixture.core.db
        .prepare('SELECT lifecycle_state FROM identity_accounts WHERE id = ?')
        .get('account:user-a')
    ).toEqual({ lifecycle_state: 'deleted' });
    expect(reported(fixture.sessionsEnded)).toEqual(['session-1', 'session-2']);
  });

  it('retries a failed report when the run ends, also when the run throws', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount('user-a');
    const delivered: string[] = [];
    let failures = 1;
    const sessionsEnded = vi.fn(async (input: { sessionIds: string[] }) => {
      if (failures-- > 0) throw new Error('logout_jobs_unavailable');
      delivered.push(...input.sessionIds);
    });
    await expect(
      runAccountDeletion(
        fixture.ports({
          authState: signedInFollower(),
          sessionsEnded,
          eraseIdentifierValues: async () => {
            throw new Error('admin_database_unavailable');
          },
        }),
        { tenantId: TENANT, userId: 'user-a', request: fixture.request() }
      )
    ).rejects.toThrow('admin_database_unavailable');
    expect(sessionsEnded).toHaveBeenCalledTimes(2);
    expect(delivered.sort()).toEqual(['session-1', 'session-2']);
  });
});
