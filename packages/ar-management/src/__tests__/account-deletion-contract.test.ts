/**
 * Spec S6 PR 2a §5, the verification contract (VC) over real schemas: a resume after finalize
 * (state B) re-checks every postcondition, a tombstone with a longer expiry is kept and passes
 * (`>=`), a released tombstone does not fail a later run (same-run), a shared subject is kept, a
 * legacy finalize is ordered by its legacy rows, and leftovers in state B stop the run before
 * `mark_ready` (negative B).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_DELETION_STEPS,
  DAY_MS,
  accountDeletionId,
  type AccountDeletionStepId,
} from '@authrim/ar-lib-core';
import { isAccountDeletionComplete, runAccountDeletion } from '../account-deletion-runner';
import { deletionFixture, TENANT, type DeletionFixture } from './helpers/account-deletion-fixture';
import { seedLegacyDeletion } from './helpers/legacy-deletion';

const USER = 'user-a';
const ACCOUNT = `account:${USER}`;
let fixture: DeletionFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
  vi.restoreAllMocks();
});

function step(id: AccountDeletionStepId) {
  const found = ACCOUNT_DELETION_STEPS.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`no step ${id}`);
  return found;
}

/** A first run that stops right after the given step. */
async function crashAfter(
  f: DeletionFixture,
  id: AccountDeletionStepId,
  kind: 'delete' | 'anonymize' = 'delete'
) {
  const next = ACCOUNT_DELETION_STEPS[ACCOUNT_DELETION_STEPS.findIndex((s) => s.id === id) + 1];
  const crash = vi.spyOn(next, 'run').mockRejectedValueOnce(new Error(`crash_after_${id}`));
  await expect(
    runAccountDeletion(f.ports(), { tenantId: TENANT, userId: USER, request: f.request(kind) })
  ).rejects.toThrow(`crash_after_${id}`);
  crash.mockRestore();
}

const snapshotJson = (f: DeletionFixture) =>
  (
    f.pii.db
      .prepare('SELECT webhook_snapshot_json AS json FROM account_pii_records WHERE account_id = ?')
      .get(ACCOUNT) as { json: string | null }
  ).json;

const removalStatuses = (f: DeletionFixture) =>
  (
    f.core.db
      .prepare(
        `SELECT status FROM core_event_outbox
          WHERE outbox_kind = 'account_routing' AND event_type = 'account_deleted'`
      )
      .all() as Array<{ status: string }>
  ).map((row) => row.status);

const tombstones = (f: DeletionFixture) =>
  f.pii.db
    .prepare(
      `SELECT record_id, email_blind_index, retention_until FROM pii_erasure_tombstones
        WHERE erasure_kind = 'tombstone' ORDER BY record_id`
    )
    .all() as Array<{ record_id: string; email_blind_index: string; retention_until: number }>;

describe('the account deletion verification contract', () => {
  it('A then B: a crash after finalize resumes in B and passes with the snapshot as captured', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.seedPersonalData(USER);
    await crashAfter(fixture, 'finalize');
    const captured = snapshotJson(fixture);
    expect(captured).toContain(`account-deletion:${TENANT}:${USER}`);
    expect(captured).toContain('a@example.com');
    // The finalize webhook was co-committed with the move to deleted, under its deterministic id.
    const webhooks = fixture.core.db
      .prepare(
        `SELECT id, payload_json FROM core_event_outbox
          WHERE outbox_kind = 'account_webhook' AND event_type = 'account.deleted'`
      )
      .all() as Array<{ id: string; payload_json: string }>;
    expect(webhooks).toHaveLength(1);
    expect(JSON.parse(webhooks[0].payload_json)).toMatchObject({
      user_id: USER,
      event_type: 'account.deleted',
      registration_state: 'registered',
    });

    const result = await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
    expect(result.state).toBe('B');
    expect(snapshotJson(fixture)).toBe(captured);
    expect(removalStatuses(fixture).every((status) => status === 'pending')).toBe(true);
    // Delivered: every row succeeded → completed.
    fixture.core.db
      .prepare(
        `UPDATE core_event_outbox SET status = 'succeeded' WHERE event_type = 'account_deleted'`
      )
      .run();
    const deletionId = await accountDeletionId(TENANT, ACCOUNT);
    await expect(
      isAccountDeletionComplete(fixture.core.adapter, {
        tenantId: TENANT,
        userId: USER,
        accountId: ACCOUNT,
        deletionId,
      })
    ).resolves.toBe(true);
    expect(
      (await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER })).outcome
    ).toBe('completed');
  });

  it('B after an administrator released the tombstone still passes (same-run postcondition)', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.seedPersonalData(USER);
    await crashAfter(fixture, 'finalize');
    expect(tombstones(fixture)).toHaveLength(1);
    fixture.pii.db
      .prepare(`DELETE FROM pii_erasure_tombstones WHERE erasure_kind = 'tombstone'`)
      .run();
    const result = await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
    expect(result).toMatchObject({ state: 'B', outcome: 'accepted' });
    expect(removalStatuses(fixture).every((status) => status === 'pending')).toBe(true);
  });

  it('keeps a subject another live account shares, and passes', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER, { subjectId: 'subject-shared' });
    fixture.seedPersonalData(USER);
    fixture.core.db
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
           primary_subject_id, created_at, updated_at)
         VALUES ('account:user-b', ?, 'user', 'active', 'user-b', 'subject-shared', 1, 1)`
      )
      .run(TENANT);
    const result = await runAccountDeletion(fixture.ports(), {
      tenantId: TENANT,
      userId: USER,
      request: fixture.request(),
    });
    expect(result.outcome).toBe('accepted');
    expect(
      fixture.core.db
        .prepare(`SELECT lifecycle_state FROM identity_subjects WHERE id = 'subject-shared'`)
        .get()
    ).toEqual({ lifecycle_state: 'active' });
  });

  for (const legacyState of ['deleting', 'deleted'] as const) {
    it(`legacy ${legacyState}: keeps a longer existing tombstone expiry and passes (>=)`, async () => {
      fixture = deletionFixture();
      await fixture.seedAccount(USER);
      fixture.seedPersonalData(USER);
      const deletedAt = fixture.now.ms - DAY_MS; // t0
      await seedLegacyDeletion(fixture, USER, legacyState, { deletedAtMs: deletedAt });
      // Written at t1 > t0 with the tenant's 30 days: a longer expiry than t0 + 30 d.
      const longer = fixture.now.ms + 30 * DAY_MS;
      fixture.pii.db
        .prepare(
          `INSERT INTO pii_erasure_tombstones (
             tenant_id, erasure_kind, record_id, user_id, email_blind_index, deleted_at, deleted_by,
             deletion_reason, retention_until, deletion_metadata_json, created_at, updated_at
           ) VALUES (?, 'tombstone', ?, ?, 'email-index-legacy', ?, 'admin-1', 'user_request', ?,
                     '{"source":"admin_user_delete"}', 1, 1)`
        )
        .run(TENANT, USER, USER, fixture.now.ms, longer);
      const result = await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
      expect(result.state).toBe(legacyState === 'deleting' ? 'C' : 'D');
      expect(result.executed).toContain('verify');
      expect(tombstones(fixture)).toEqual([
        { record_id: USER, email_blind_index: 'email-index-legacy', retention_until: longer },
      ]);
    });
  }

  it("legacy deleting: finalize is ordered at max(recorded, the legacy rows' earliest time)", async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.seedPersonalData(USER);
    const rowsCreatedAt = 1_700_000_500; // seconds
    await seedLegacyDeletion(fixture, USER, 'deleting', {
      rowsCreatedAt,
      requestedAtMs: 1_700_000_100_000,
    });
    await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
    const metadata = JSON.parse(
      (
        fixture.core.db
          .prepare('SELECT metadata_json FROM identity_accounts WHERE id = ?')
          .get(ACCOUNT) as { metadata_json: string }
      ).metadata_json
    ) as { lifecycle_operation_id?: string; lifecycle_requested_at_ms?: number };
    const deletionId = await accountDeletionId(TENANT, ACCOUNT);
    expect(metadata.lifecycle_operation_id).toBe(`${deletionId}#deleted`);
    expect(metadata.lifecycle_requested_at_ms).toBe(rowsCreatedAt * 1000);
  });

  it('legacy without deleted_at: the retention runs from the earliest legacy row, and a past one writes nothing', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.seedPersonalData(USER);
    // Rows prepared 40 days ago: base + 30 days is already past.
    const rowsCreatedAt = Math.floor((fixture.now.ms - 40 * DAY_MS) / 1000);
    await seedLegacyDeletion(fixture, USER, 'deleting', { deletedAtMs: null, rowsCreatedAt });
    fixture.pii.db
      .prepare(
        `INSERT INTO pii_erasure_tombstones (tenant_id, erasure_kind, record_id, user_id,
           email_blind_index, deleted_at, retention_until, deletion_metadata_json, created_at, updated_at)
         VALUES (?, 'tombstone', ?, ?, 'email-index-legacy', 1, 2, '{}', 1, 1)`
      )
      .run(TENANT, USER, USER);
    fixture.pii.db
      .prepare(`DELETE FROM pii_erasure_tombstones WHERE erasure_kind = 'tombstone'`)
      .run();
    const result = await runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER });
    expect(result.state).toBe('C');
    expect(tombstones(fixture)).toEqual([]);
  });

  describe('negative B: a leftover found by verify stops the run before mark_ready', () => {
    const cases = [
      {
        name: 'a screen response',
        kind: 'delete' as const,
        failure: 'erase_pii',
        leave: (f: DeletionFixture) =>
          f.pii.db
            .prepare(
              `INSERT INTO screen_responses (id, tenant_id, account_id, user_id, screen_id, screen_key,
                 answers_json, created_at, updated_at)
               VALUES ('late-screen', ?, ?, ?, 'screen-2', 'survey', '{}', 1, 1)`
            )
            .run(TENANT, ACCOUNT, USER),
      },
      {
        name: 'an identifier challenge still sent',
        kind: 'delete' as const,
        failure: 'erase_pii',
        leave: (f: DeletionFixture) =>
          f.pii.db
            .prepare(
              `UPDATE pii_identity_operations SET state = 'sent', consumed_at = NULL,
                      challenge_verifier = 'verifier'
                WHERE operation_kind = 'identifier_challenge'`
            )
            .run(),
      },
      {
        name: 'a passkey (anonymize)',
        kind: 'anonymize' as const,
        failure: 'kind_extras',
        leave: (f: DeletionFixture) =>
          f.core.db
            .prepare(
              `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, public_key, rp_id, created_at)
               VALUES ('late-passkey', ?, ?, 'late-credential', 'key', 'login.example.com', 1)`
            )
            .run(TENANT, USER),
      },
    ];
    for (const testCase of cases) {
      it(`with ${testCase.name}: account_deletion_contract_unmet:${testCase.failure}`, async () => {
        fixture = deletionFixture();
        await fixture.seedAccount(USER);
        fixture.seedPersonalData(USER);
        await crashAfter(fixture, 'finalize', testCase.kind);
        testCase.leave(fixture);
        const markReady = vi.spyOn(step('mark_ready'), 'run');
        await expect(
          runAccountDeletion(fixture.ports(), { tenantId: TENANT, userId: USER })
        ).rejects.toThrow(`account_deletion_contract_unmet:${testCase.failure}`);
        expect(markReady).not.toHaveBeenCalled();
        expect(removalStatuses(fixture).every((status) => status === 'prepared')).toBe(true);
        const deletionId = await accountDeletionId(TENANT, ACCOUNT);
        await expect(
          isAccountDeletionComplete(fixture.core.adapter, {
            tenantId: TENANT,
            userId: USER,
            accountId: ACCOUNT,
            deletionId,
          })
        ).resolves.toBe(false);
      });
    }
  });
});
