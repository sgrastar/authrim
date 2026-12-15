/**
 * Spec S6 PR 2a §5, structural: one step table. The runner executes exactly the table's ids for
 * each state (spied on the table's own steps, not on hand-written calls), in table order; the
 * subsets B/C/D/reassert are constants drawn from the table; every step with a store effect has a
 * postcondition or is listed in NO_POSTCONDITION; `verify` evaluates exactly VC.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_DELETION_STEP_IDS,
  ACCOUNT_DELETION_STEPS,
  NO_POSTCONDITION,
  REASSERT_DEFERRED,
  STATE_STEPS,
  accountDeletionContract,
  accountDeletionContractSteps,
  type AccountDeletionContext,
  type AccountDeletionStepId,
} from '@authrim/ar-lib-core';
import { runAccountDeletion } from '../account-deletion-runner';
import { deletionFixture, TENANT, type DeletionFixture } from './helpers/account-deletion-fixture';

const USER = 'user-a';
let fixture: DeletionFixture | undefined;
afterEach(() => {
  fixture?.close();
  vi.restoreAllMocks();
});

function spyOnTable(): AccountDeletionStepId[] {
  const ran: AccountDeletionStepId[] = [];
  for (const step of ACCOUNT_DELETION_STEPS) {
    const original = step.run.bind(step);
    vi.spyOn(step, 'run').mockImplementation(async (ctx) => {
      ran.push(step.id);
      await original(ctx);
    });
  }
  return ran;
}

describe('the account deletion step table', () => {
  it('is the single ordered list, and each state subset is drawn from it in table order', () => {
    expect(ACCOUNT_DELETION_STEPS.map((step) => step.id)).toEqual([...ACCOUNT_DELETION_STEP_IDS]);
    expect(STATE_STEPS.A).toEqual([...ACCOUNT_DELETION_STEP_IDS]);
    expect(STATE_STEPS.C).toEqual([...ACCOUNT_DELETION_STEP_IDS]);
    expect(STATE_STEPS.B).toEqual([
      'identifier_values',
      'anchor_tombstone',
      'subject_delete',
      'authz_rows',
      'metadata_tombstone',
      'end_sessions_deleted',
      'verify',
      'mark_ready',
    ]);
    expect(STATE_STEPS.D).toEqual(ACCOUNT_DELETION_STEP_IDS.filter((id) => id !== 'finalize'));
    expect(REASSERT_DEFERRED).toEqual(['mark_ready']);
    expect(STATE_STEPS.reassert).toEqual(
      ACCOUNT_DELETION_STEP_IDS.filter((id) => !REASSERT_DEFERRED.includes(id))
    );
    for (const subset of Object.values(STATE_STEPS)) {
      const positions = subset.map((id) => ACCOUNT_DELETION_STEP_IDS.indexOf(id));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    }
  });

  it('gives every step a postcondition unless it is listed in NO_POSTCONDITION', () => {
    expect([...NO_POSTCONDITION].sort()).toEqual(
      [
        'ensure_accept',
        'settle',
        'recollect',
        'end_sessions',
        'end_sessions_deleted',
        'persisted',
        'verify',
        'mark_ready',
      ].sort()
    );
    for (const step of ACCOUNT_DELETION_STEPS) {
      expect(step.postcondition === null).toBe(NO_POSTCONDITION.includes(step.id));
    }
    // Only the tombstone may be changed later by a legitimate actor (release, expiry).
    expect(ACCOUNT_DELETION_STEPS.filter((step) => step.sameRun).map((step) => step.id)).toEqual([
      'retention_tombstone',
    ]);
  });

  it('verify evaluates exactly VC(kind, executed) for every state subset and kind', async () => {
    for (const kind of ['delete', 'anonymize'] as const) {
      for (const [state, subset] of Object.entries(STATE_STEPS)) {
        const executed = new Set<AccountDeletionStepId>(subset.slice(0, subset.indexOf('verify')));
        const expected = ACCOUNT_DELETION_STEPS.filter(
          (step) =>
            step.postcondition !== null &&
            step.appliesTo(kind) &&
            (!step.sameRun || executed.has(step.id))
        ).map((step) => step.id);
        expect(
          accountDeletionContractSteps(kind, executed).map((step) => step.id),
          state
        ).toEqual(expected);
        // Every postcondition but the same-run one is checked on every path.
        const always = ACCOUNT_DELETION_STEPS.filter(
          (step) => step.postcondition !== null && step.appliesTo(kind) && !step.sameRun
        ).map((step) => step.id);
        expect(expected).toEqual(expect.arrayContaining(always));
        expect(expected.includes('kind_extras')).toBe(kind === 'anonymize');
        expect(expected.includes('retention_tombstone')).toBe(executed.has('retention_tombstone'));

        // And the evaluation calls exactly those postconditions.
        const called: AccountDeletionStepId[] = [];
        for (const step of ACCOUNT_DELETION_STEPS) {
          if (!step.postcondition) continue;
          const checked = step as {
            postcondition: (ctx: AccountDeletionContext) => Promise<boolean>;
          };
          vi.spyOn(checked, 'postcondition').mockImplementation(async () => {
            called.push(step.id);
            return true;
          });
        }
        await accountDeletionContract({} as AccountDeletionContext, kind, executed);
        expect(called).toEqual(expected);
        vi.restoreAllMocks();
      }
    }
  });

  it('runs exactly the table ids on a new deletion (state A)', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.seedPersonalData(USER);
    const ran = spyOnTable();
    const result = await runAccountDeletion(fixture.ports(), {
      tenantId: TENANT,
      userId: USER,
      request: fixture.request('anonymize'),
    });
    expect(result.state).toBe('A');
    expect(ran).toEqual([...STATE_STEPS.A]);
    expect(result.executed).toEqual([...STATE_STEPS.A]);
  });

  it('runs exactly STATE_STEPS.B on an account finalized under the deletion (resume)', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.seedPersonalData(USER);
    // The first run stops right after finalize.
    const failing = fixture.ports({
      rebacCache: undefined,
    });
    const afterFinalize = ACCOUNT_DELETION_STEPS.find((step) => step.id === 'anchor_tombstone');
    if (!afterFinalize) throw new Error('no anchor_tombstone step');
    const crash = vi
      .spyOn(afterFinalize, 'run')
      .mockRejectedValueOnce(new Error('crash_after_finalize'));
    await expect(
      runAccountDeletion(failing, { tenantId: TENANT, userId: USER, request: fixture.request() })
    ).rejects.toThrow('crash_after_finalize');
    crash.mockRestore();
    const ran = spyOnTable();
    const result = await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
    expect(result.state).toBe('B');
    expect(ran).toEqual([...STATE_STEPS.B]);
  });

  it('runs exactly STATE_STEPS.C and STATE_STEPS.D on legacy deletions', async () => {
    for (const legacyState of ['deleting', 'deleted'] as const) {
      fixture = deletionFixture();
      await fixture.seedAccount(USER);
      fixture.seedPersonalData(USER);
      const { seedLegacyDeletion } = await import('./helpers/legacy-deletion');
      await seedLegacyDeletion(fixture, USER, legacyState);
      const ran = spyOnTable();
      const result = await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
      expect(result.state).toBe(legacyState === 'deleting' ? 'C' : 'D');
      expect(ran).toEqual([...STATE_STEPS[legacyState === 'deleting' ? 'C' : 'D']]);
      fixture.close();
      vi.restoreAllMocks();
    }
  });
});
