/**
 * Spec S6 PR 2a §6, legacy adoption: a deletion the old saga left (`deleting` or `deleted` under
 * its own operation, rows `…:X:<n>` prepared, no accept row, no plan) is adopted by the runner:
 * the accept row is rebuilt on the legacy rows' route, the plan derived from the tombstone, the
 * legacy rows are kept and made ready with the new ones, and a second run adds nothing. An account
 * with no legacy rows and no accept row is not adopted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { accountDeletionId } from '@authrim/ar-lib-core';
import { runAccountDeletion } from '../account-deletion-runner';
import {
  deletionFixture,
  ROUTE,
  TENANT,
  type DeletionFixture,
} from './helpers/account-deletion-fixture';
import { seedLegacyDeletion } from './helpers/legacy-deletion';

const USER = 'user-a';
const ACCOUNT = `account:${USER}`;
let fixture: DeletionFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

const removalRows = (f: DeletionFixture) =>
  f.core.db
    .prepare(
      `SELECT id, status, payload_json FROM core_event_outbox
        WHERE outbox_kind = 'account_routing' AND event_type = 'account_deleted' ORDER BY id`
    )
    .all() as Array<{ id: string; status: string; payload_json: string }>;

describe('legacy deletion adoption', () => {
  for (const legacyState of ['deleting', 'deleted'] as const) {
    it(`adopts a legacy ${legacyState} deletion, keeping its rows`, async () => {
      fixture = deletionFixture();
      await fixture.seedAccount(USER);
      fixture.seedPersonalData(USER);
      const { deletionId, rowIds } = await seedLegacyDeletion(fixture, USER, legacyState);
      const legacyPayloads = removalRows(fixture).map((row) => row.payload_json);

      const result = await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
      expect(result.state).toBe(legacyState === 'deleting' ? 'C' : 'D');

      const rows = removalRows(fixture);
      const accept = rows.find((row) => row.id === `account-routing-removal:${deletionId}:accept`);
      expect(JSON.parse(accept?.payload_json ?? '{}')).toMatchObject({
        operationId: `${deletionId}:accept`,
        routeProjection: ROUTE,
        scope: 'account',
      });
      // The legacy rows are kept as they were, and made ready with the others.
      expect(rows.filter((row) => rowIds.includes(row.id)).map((row) => row.payload_json)).toEqual(
        legacyPayloads
      );
      expect(rows.every((row) => row.status === 'pending')).toBe(true);
      const account = fixture.core.db
        .prepare('SELECT lifecycle_state, metadata_json FROM identity_accounts WHERE id = ?')
        .get(ACCOUNT) as { lifecycle_state: string; metadata_json: string };
      expect(account.lifecycle_state).toBe('deleted');
      if (legacyState === 'deleting') {
        const metadata = JSON.parse(account.metadata_json) as { lifecycle_operation_id?: string };
        expect(metadata.lifecycle_operation_id).toBe(`${deletionId}#deleted`);
      }

      // A second run adds nothing.
      const before = removalRows(fixture);
      await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
      expect(removalRows(fixture)).toEqual(before);
    });
  }

  it('does not adopt a deleted account with neither legacy rows nor an accept row', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.core.db
      .prepare(`UPDATE identity_accounts SET lifecycle_state = 'deleted' WHERE id = ?`)
      .run(ACCOUNT);
    const result = await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
    expect(result).toEqual({
      outcome: 'not_deletable',
      deletionId: await accountDeletionId(TENANT, ACCOUNT),
    });
    expect(removalRows(fixture)).toEqual([]);
  });
});
