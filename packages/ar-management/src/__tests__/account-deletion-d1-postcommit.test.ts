/**
 * Spec S6 PR 2a §3 under D1's post-commit model: the acceptance batch goes through the real
 * D1Adapter over a binding that commits the batch and then compares row counts. When the account
 * changes between the precondition read and the batch (a legal hold, a creation lease taken, a
 * route generation bump), every statement of the batch is gated, so the committed batch changed
 * nothing: every table of Core is as it was, and the run reports the refusal or the error.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core';
import { runAccountDeletion } from '../account-deletion-runner';
import {
  deletionFixture,
  rowSnapshot,
  TENANT,
  type DeletionFixture,
} from './helpers/account-deletion-fixture';

const USER = 'user-a';
const ACCOUNT = `account:${USER}`;
let fixture: DeletionFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

/** Core whose first batch is preceded by `race` (a concurrent writer between read and batch). */
function racingCore(core: DatabaseAdapter, race: () => void): DatabaseAdapter {
  let raced = false;
  return new Proxy(core, {
    get(target, property, receiver) {
      if (property === 'batch') {
        return async (statements: PreparedStatement[]) => {
          if (!raced) {
            raced = true;
            race();
          }
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

const races = [
  {
    name: 'a legal hold placed after the read',
    published: true,
    race: (f: DeletionFixture) =>
      f.core.db
        .prepare(
          `UPDATE identity_accounts SET legal_hold_state = 'active', legal_hold_active = 1,
                  active_legal_hold_id = 'hold-1' WHERE id = ?`
        )
        .run(ACCOUNT),
  },
  {
    name: 'a route generation bump after the read',
    published: true,
    race: (f: DeletionFixture) =>
      f.core.db
        .prepare(
          'UPDATE identity_accounts SET account_route_generation = account_route_generation + 1 WHERE id = ?'
        )
        .run(ACCOUNT),
  },
  {
    name: 'the creation row leased by the directory after the read (unpublished account)',
    published: false,
    race: (f: DeletionFixture) =>
      f.core.db
        .prepare(
          `UPDATE core_event_outbox SET status = 'leased', lease_owner = 'directory-1',
                  lease_expires_at = ?
            WHERE event_type = 'account_created'`
        )
        .run(Math.floor(f.now.ms / 1000) + 60),
  },
];

describe('account deletion acceptance under the D1 post-commit model', () => {
  for (const testCase of races) {
    it(`commits nothing on ${testCase.name}`, async () => {
      fixture = deletionFixture();
      await fixture.seedAccount(USER, { published: testCase.published });
      fixture.seedPersonalData(USER);
      const f = fixture;
      let afterRace: Record<string, unknown[]> = {};
      const core = racingCore(f.core.adapter, () => {
        testCase.race(f);
        afterRace = rowSnapshot(f.core.db);
      });
      const pii = rowSnapshot(f.pii.db);
      const ports = f.ports();
      const run = runAccountDeletion(
        { ...ports, stores: { ...ports.stores, core } },
        { tenantId: TENANT, userId: USER, request: f.request() }
      );
      const settled = await run.then(
        (result) => ({ result, error: null }),
        (error: unknown) => ({ result: null, error })
      );
      // Refused on the re-read, or the batch's row-count check failed after its commit.
      if (settled.result) {
        expect(['held', 'not_deletable', 'creation_in_flight']).toContain(settled.result.outcome);
      } else {
        expect(String((settled.error as Error).message)).toMatch(
          /database_batch_rows_affected_mismatch|account_deletion|account_directory_removal_route_missing/u
        );
      }
      // Only the lifecycle audit marker may be written, and only as 'rejected' (it records the
      // refused write; it is the one statement of the batch that is not gated by the CAS).
      const { idempotency_records: markers, ...after } = rowSnapshot(f.core.db);
      const { idempotency_records: markersBefore, ...expected } = afterRace;
      expect(after).toEqual(expected);
      expect(markersBefore).toEqual([]);
      expect((markers as Array<{ status: string }>).map((marker) => marker.status)).toEqual(
        markers.length === 0 ? [] : markers.map(() => 'rejected')
      );
      expect(rowSnapshot(f.pii.db)).toEqual(pii);
    });
  }

  it('an unpublished account accepted with its creation row unleased blocks that row in the same batch', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER, { published: false });
    const result = await runAccountDeletion(fixture.ports(), {
      tenantId: TENANT,
      userId: USER,
      request: fixture.request(),
    });
    expect(result.outcome).toBe('accepted');
    expect(
      fixture.core.db
        .prepare(
          `SELECT status, last_error_code FROM core_event_outbox WHERE event_type = 'account_created'`
        )
        .get()
    ).toEqual({ status: 'blocked', last_error_code: 'registration_abandoned' });
  });

  it('refuses an unpublished account whose creation row is leased, changing nothing', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER, { published: false });
    fixture.core.db
      .prepare(
        `UPDATE core_event_outbox SET status = 'leased', lease_owner = 'directory-1', lease_expires_at = ?
          WHERE event_type = 'account_created'`
      )
      .run(Math.floor(fixture.now.ms / 1000) + 60);
    const before = rowSnapshot(fixture.core.db);
    const result = await runAccountDeletion(fixture.ports(), {
      tenantId: TENANT,
      userId: USER,
      request: fixture.request(),
    });
    expect(result.outcome).toBe('creation_in_flight');
    expect(rowSnapshot(fixture.core.db)).toEqual(before);
  });
});
