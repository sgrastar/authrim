/**
 * Spec S6 PR 2a §5, the PII-operation table: for every kind and every state value its writers
 * use, the account erasure makes the row neutralised (`PII_OPERATION_NEUTRALISED_SQL`), and the
 * verification counts nothing left; rows of another account are untouched. On the normal erase
 * path (`eraseAccountPiiAfterDirectoryRemovalPrepared`, still used by the old saga), a challenge
 * that was sent and not consumed cannot be consumed afterwards.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACCOUNT_PII_OPERATIONS_NOT_NEUTRALISED_SQL,
  PII_OPERATION_KINDS,
  PII_OPERATION_NEUTRALISED_SQL,
  accountPiiOperationErasureStatement,
  piiOperationOwnershipParams,
} from '@authrim/ar-lib-core';
import { eraseAccountPiiAfterDirectoryRemovalPrepared } from '../account-directory-removal-producer';
import { deletionFixture, TENANT, type DeletionFixture } from './helpers/account-deletion-fixture';

const USER = 'user-a';
const OTHER = 'user-b';
let fixture: DeletionFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

/** Every state value each kind's writers use (and one unknown value, which must still end terminal). */
const STATES: Record<(typeof PII_OPERATION_KINDS)[number], string[]> = {
  identifier_challenge: [
    'pending',
    'sent',
    'failed',
    'unavailable',
    'consumed',
    'expired',
    'unknown',
  ],
  identifier_replacement: [
    'awaiting_proof',
    'verified',
    'committing',
    'committed',
    'directory_pending',
    'authoritative_switch_pending',
    'authoritative_switched',
    'revocation_pending',
    'completed',
    'canceled',
    'unknown',
  ],
  external_unlink: ['pending', 'directory_pending', 'completed', 'blocked', 'unknown'],
  guest_upgrade: [
    'pending',
    'verified',
    'committing',
    'completed',
    'canceled',
    'expired',
    'unknown',
  ],
};

function insertOperation(
  f: DeletionFixture,
  input: { id: string; kind: string; state: string; userId: string; byAccountId?: boolean }
) {
  f.pii.db
    .prepare(
      `INSERT INTO pii_identity_operations (
         operation_id, tenant_id, operation_kind, account_id, user_id, state, identifier_kind,
         challenge_verifier, raw_payload_json, projections_json, lease_owner, lease_expires_at,
         next_attempt_at, attempt_count, attempt_limit, expires_at, completed_at, created_at,
         updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'verifier', '{"email":"a@example.com"}', '[]', 'worker-1',
                 9999999999, 1, 0, 5, 9999999999, ?, 1, 1)`
    )
    .run(
      input.id,
      TENANT,
      input.kind,
      input.byAccountId ? `account:${input.userId}` : input.userId,
      input.userId,
      input.state,
      input.kind === 'identifier_replacement' ? `email_exact` : null,
      input.state === 'completed' ? 1 : null
    );
}

describe('the PII operation neutralisation table', () => {
  it('neutralises every kind in every state, and only the account’s rows', async () => {
    fixture = deletionFixture();
    let n = 0;
    const ids: string[] = [];
    for (const kind of PII_OPERATION_KINDS) {
      for (const state of STATES[kind]) {
        const id = `op-${kind}-${state}-${(n += 1)}`;
        ids.push(id);
        if (kind === 'identifier_replacement' && !['completed', 'canceled'].includes(state)) {
          // The partial unique index allows one open replacement per account: one test each below.
          continue;
        }
        insertOperation(fixture, { id, kind, state, userId: USER, byAccountId: n % 2 === 0 });
        insertOperation(fixture, { id: `${id}-other`, kind, state, userId: OTHER });
      }
    }
    const before = fixture.pii.db
      .prepare(`SELECT * FROM pii_identity_operations WHERE user_id = ? ORDER BY operation_id`)
      .all(OTHER);
    const erase = accountPiiOperationErasureStatement({ tenantId: TENANT, userId: USER, now: 500 });
    await fixture.pii.adapter.execute(erase.sql, erase.params);
    const leftover = await fixture.pii.adapter.queryOne<{ count: number }>(
      ACCOUNT_PII_OPERATIONS_NOT_NEUTRALISED_SQL,
      piiOperationOwnershipParams(TENANT, USER)
    );
    expect(Number(leftover?.count)).toBe(0);
    const rows = fixture.pii.db
      .prepare(
        `SELECT operation_kind, state, raw_payload_json, challenge_verifier, lease_owner
           FROM pii_identity_operations WHERE user_id = ?`
      )
      .all(USER) as Array<Record<string, string | null>>;
    for (const row of rows) {
      expect(row.raw_payload_json).toBeNull();
      expect(row.lease_owner).toBeNull();
      if (row.operation_kind === 'identifier_challenge') expect(row.state).toBe('consumed');
    }
    expect(
      fixture.pii.db
        .prepare(`SELECT * FROM pii_identity_operations WHERE user_id = ? ORDER BY operation_id`)
        .all(OTHER)
    ).toEqual(before);
  });

  for (const state of STATES.identifier_replacement) {
    it(`neutralises an identifier replacement in state ${state}`, async () => {
      fixture = deletionFixture();
      insertOperation(fixture, {
        id: 'replacement',
        kind: 'identifier_replacement',
        state,
        userId: USER,
      });
      const erase = accountPiiOperationErasureStatement({
        tenantId: TENANT,
        userId: USER,
        now: 500,
      });
      await fixture.pii.adapter.execute(erase.sql, erase.params);
      const row = fixture.pii.db
        .prepare(
          `SELECT state, error_code, (${PII_OPERATION_NEUTRALISED_SQL}) AS neutralised
             FROM pii_identity_operations WHERE operation_id = 'replacement'`
        )
        .get() as { state: string; error_code: string | null; neutralised: number };
      expect(row.neutralised).toBe(1);
      expect(row.state).toBe(state === 'completed' ? 'completed' : 'canceled');
      if (!['completed', 'canceled'].includes(state))
        expect(row.error_code).toBe('account_deleted');
    });
  }

  it('flags a row the erasure has not reached', async () => {
    fixture = deletionFixture();
    insertOperation(fixture, {
      id: 'challenge',
      kind: 'identifier_challenge',
      state: 'sent',
      userId: USER,
    });
    const leftover = await fixture.pii.adapter.queryOne<{ count: number }>(
      ACCOUNT_PII_OPERATIONS_NOT_NEUTRALISED_SQL,
      piiOperationOwnershipParams(TENANT, USER)
    );
    expect(Number(leftover?.count)).toBe(1);
  });

  it('on the normal erase path a sent, unconsumed challenge can no longer be consumed', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.seedPersonalData(USER);
    await eraseAccountPiiAfterDirectoryRemovalPrepared(
      fixture.pii.adapter,
      { tenantId: TENANT, userId: USER, core: fixture.core.adapter },
      1_000
    );
    // The consume statement of the identifier replacement's verify step.
    const consumed = fixture.pii.db
      .prepare(
        `UPDATE pii_identity_operations
            SET attempt_count = attempt_count + 1,
                state = CASE WHEN challenge_verifier = ? THEN 'consumed' ELSE state END,
                consumed_at = CASE WHEN challenge_verifier = ? THEN ? ELSE consumed_at END,
                updated_at = ?
          WHERE operation_id = ? AND operation_kind = 'identifier_challenge'
            AND state = 'sent' AND consumed_at IS NULL
            AND expires_at >= ? AND attempt_count < attempt_limit`
      )
      .run('verifier', 'verifier', 1_001, 1_001, `challenge-${USER}`, 1_001);
    expect(Number(consumed.changes)).toBe(0);
    expect(
      fixture.pii.db
        .prepare(
          `SELECT state, challenge_verifier, raw_payload_json FROM pii_identity_operations
            WHERE operation_id = ?`
        )
        .get(`challenge-${USER}`)
    ).toEqual({ state: 'consumed', challenge_verifier: null, raw_payload_json: null });
  });
});
