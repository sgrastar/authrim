import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  processDueEndUserCredentialReevaluations,
  processEndUserCredentialRevocation,
} from '../end-user-credential-revocation-outbox';
import type { EndUserReviewDependencies } from '../end-user-credential-review';
import {
  CLAIMS,
  digestOf,
  eligible,
  keys,
  matchingDigest,
  openRevocationStore,
  refused,
  stubDeps,
  TENANT,
  type RevocationStore,
} from './helpers/end-user-revocation-fixture';

const env = {} as Env;
const NOW = 10_000;

describe('policy.reevaluate', () => {
  let store: RevocationStore;
  let digest: string;
  beforeEach(async () => {
    store = openRevocationStore();
    store.setSetting(true, 3);
    digest = await matchingDigest();
    store.seedEvent({ id: 'evt-1', type: 'policy.reevaluate', revision: 3 });
  });
  const run = (
    deps: EndUserReviewDependencies,
    log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  ) =>
    processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps,
      log,
    });

  it('revokes a user who is no longer in an allowed role, with the reason in the audit row', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest, user: 'out' });
    await store.seedCredential({ id: 'c2', index: 2, digest, user: 'in' });
    const result = await run(
      stubDeps((user) => (user === 'out' ? refused('role_not_allowed') : eligible(CLAIMS)), keys)
    );
    expect(result).toMatchObject({ eventsCompleted: 1, revoked: 1, kept: 1 });
    expect(store.credential('c1').status).toBe('revoked');
    expect(store.credential('c2').status).toBe('active');
    expect(await store.listBit(1)).toBe(1);
    const audit = store.db
      .prepare(
        "SELECT event_type, reason_code, actor_type FROM core_audit_events WHERE id = 'evt-1:c1'"
      )
      .get();
    expect(audit).toMatchObject({
      event_type: 'credential.revoked.ineligible',
      reason_code: 'role_not_allowed',
      actor_type: 'system',
    });
  });

  it.each(['account_not_found', 'account_not_active'] as const)(
    'revokes the credential of an account that is gone (%s), even while suspended',
    async (reason) => {
      await store.seedCredential({ id: 'c1', index: 1, digest, user: 'gone', status: 'suspended' });
      const result = await run(stubDeps(() => eligible(CLAIMS), keys, { gone: reason }));
      expect(result.revoked).toBe(1);
      expect(store.credential('c1').status).toBe('revoked');
      expect(
        store.db.prepare("SELECT reason_code FROM core_audit_events WHERE id = 'evt-1:c1'").get()
      ).toMatchObject({ reason_code: reason });
    }
  );

  it.each([
    'roles_incomplete',
    'roles_unavailable',
    'account_unavailable',
    'claims_unavailable',
  ] as const)(
    'keeps the credential and retries the event on %s, after finishing the others',
    async (reason) => {
      await store.seedCredential({ id: 'c1', index: 1, digest, user: 'flaky' });
      await store.seedCredential({ id: 'c2', index: 2, digest, user: 'out' });
      const result = await run(
        stubDeps(
          (user) => (user === 'flaky' ? refused(reason, true) : refused('role_not_allowed')),
          keys
        )
      );
      expect(result).toMatchObject({ eventsRetried: 1, revoked: 1 });
      expect(store.credential('c1').status).toBe('active');
      expect(store.credential('c2').status).toBe('revoked');
      expect(store.event('evt-1')).toMatchObject({ status: 'retry', last_error_code: reason });
    }
  );

  it('never revokes on an unset setting or a pending registration', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest });
    for (const reason of ['setting_unset', 'registration_pending'] as const) {
      await run(stubDeps(() => refused(reason), keys));
      expect(store.credential('c1').status).toBe('active');
      store.db
        .prepare("UPDATE core_event_outbox SET status = 'pending', next_attempt_at = 0")
        .run();
    }
  });

  it('revokes when a claim the credential carries changed', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest });
    const result = await run(stubDeps(() => eligible({ given_name: 'Grace' }), keys));
    expect(result.revoked).toBe(1);
    expect(
      store.db.prepare("SELECT event_type FROM core_audit_events WHERE id = 'evt-1:c1'").get()
    ).toMatchObject({ event_type: 'credential.revoked.claims_changed' });
  });

  it('keeps the credential when a claim was added after issuance', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest });
    const result = await run(
      stubDeps(() => eligible({ given_name: 'Ada', family_name: 'Lovelace', email: 'a@b.c' }), keys)
    );
    expect(result).toMatchObject({ kept: 1, revoked: 0, eventsCompleted: 1 });
  });

  it('judges a credential by its own generation after a key rotation', async () => {
    const old = await digestOf(keys, CLAIMS, ['given_name'], 1);
    await store.seedCredential({ id: 'c1', index: 1, digest: old, generation: 1 });
    expect(await run(stubDeps(() => eligible(CLAIMS), keys))).toMatchObject({
      kept: 1,
      revoked: 0,
    });
  });

  it('keeps the credential, retries and alerts when its digest key generation is missing', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest, generation: 7 });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = await run(
      stubDeps(() => eligible(CLAIMS), keys),
      log
    );
    expect(result).toMatchObject({ eventsRetried: 1, revoked: 0 });
    expect(store.credential('c1').status).toBe('active');
    expect(store.event('evt-1').last_error_code).toBe('digest_generation_missing');
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('key generation is missing'),
      expect.objectContaining({ credentialId: 'c1', generation: 7 })
    );
  });

  it('keeps the credential when no keyring is configured or its record is damaged', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await run(
      stubDeps(() => eligible(CLAIMS), null),
      log
    );
    expect(store.event('evt-1').last_error_code).toBe('digest_keyring_unavailable');
    expect(store.credential('c1').status).toBe('active');
    expect(log.error).toHaveBeenCalled();

    store.db
      .prepare("UPDATE issued_credentials SET included_claims = '[1]' WHERE public_id = 'c1'")
      .run();
    store.db.prepare("UPDATE core_event_outbox SET status = 'pending', next_attempt_at = 0").run();
    await run(
      stubDeps(() => eligible(CLAIMS), keys),
      log
    );
    expect(store.event('evt-1').last_error_code).toBe('credential_record_invalid');
    expect(store.credential('c1').status).toBe('active');
  });

  it('sets reevaluate_at to roleDueAt for a credential that stays', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest });
    await run(stubDeps(() => eligible(CLAIMS, NOW + 500), keys));
    expect(store.credential('c1').reevaluate_at).toBe(NOW + 500);
  });

  it('caps the next look at 24 hours, and keeps an earlier role end', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest });
    await store.seedCredential({ id: 'c2', index: 2, digest });
    await store.seedCredential({ id: 'c3', index: 3, digest });
    const dueAt: Record<string, number | null> = {
      'user-c1': null,
      'user-c2': NOW + 200_000,
      'user-c3': NOW + 500,
    };
    await run(stubDeps((user) => eligible(CLAIMS, dueAt[user]), keys));
    expect(store.credential('c1').reevaluate_at).toBe(NOW + 86_400);
    expect(store.credential('c2').reevaluate_at).toBe(NOW + 86_400);
    expect(store.credential('c3').reevaluate_at).toBe(NOW + 500);
  });

  it('retries the credential when its due time was changed by someone else meanwhile', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest });
    const result = await run(
      stubDeps(() => {
        store.db
          .prepare("UPDATE issued_credentials SET reevaluate_at = 5 WHERE public_id = 'c1'")
          .run();
        return eligible(CLAIMS, null);
      }, keys)
    );
    expect(result).toMatchObject({ eventsRetried: 1 });
    expect(store.event('evt-1').last_error_code).toBe('reevaluate_at_conflict');
    expect(store.credential('c1').reevaluate_at).toBe(5);
  });

  it('does not succeed over, or skip past, a credential that could not be decided', async () => {
    for (const n of [1, 2, 3]) await store.seedCredential({ id: `c${n}`, index: n, digest });
    const flaky = stubDeps(
      (user) => (user === 'user-c1' ? refused('roles_incomplete', true) : eligible(CLAIMS)),
      keys
    );
    const first = await processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps: flaky,
      budget: { maxCredentials: 2 },
    });
    expect(first).toMatchObject({ eventsRetried: 1, eventsContinued: 0, eventsCompleted: 0 });
    expect(store.event('evt-1')).toMatchObject({ status: 'retry', metadata_json: null });
    const evaluate = vi.fn(() => eligible(CLAIMS));
    const second = await processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW + 3600,
      deps: stubDeps(evaluate, keys),
    });
    expect(second.eventsCompleted).toBe(1);
    expect(evaluate).toHaveBeenCalledTimes(3); // c1 was looked at again
  });

  it('stops at once when the lease is lost, with no further credential write', async () => {
    for (const n of [1, 2, 3]) await store.seedCredential({ id: `c${n}`, index: n, digest });
    const evaluate = vi.fn(() => {
      store.db.prepare("UPDATE core_event_outbox SET lease_owner = 'someone-else'").run();
      return eligible(CLAIMS);
    });
    const result = await run(stubDeps(evaluate, keys));
    expect(result).toMatchObject({ staleLeases: 1, eventsCompleted: 0 });
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(store.credential('c1').reevaluate_at).toBeNull(); // not even the first write landed
    expect(store.event('evt-1').lease_owner).toBe('someone-else');
  });

  it('extends the lease on the real clock, not the run start', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest });
    let time = NOW;
    const evaluate = vi.fn(() => {
      time = NOW + 90;
      return eligible(CLAIMS);
    });
    await processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      clock: () => time,
      deps: stubDeps(evaluate, keys),
    });
    // The pre-write check extended from NOW + 90 (the event is complete, but it ran on that time).
    expect(store.event('evt-1')).toMatchObject({ status: 'succeeded', completed_at: NOW + 90 });
  });

  it('resumes a long re-evaluation from its cursor', async () => {
    for (const n of [1, 2, 3]) await store.seedCredential({ id: `c${n}`, index: n, digest });
    const evaluate = vi.fn(() => eligible(CLAIMS));
    const deps = stubDeps(evaluate, keys);
    const first = await processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps,
      budget: { maxCredentials: 2 },
    });
    expect(first.eventsContinued).toBe(1);
    expect(JSON.parse(store.event('evt-1').metadata_json as string)).toEqual({ cursor: 'c2' });
    evaluate.mockClear();
    await processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps,
      budget: { maxCredentials: 2 },
    });
    expect(evaluate).toHaveBeenCalledTimes(1); // only c3
    expect(store.event('evt-1').status).toBe('succeeded');
  });
});

describe('due-time re-evaluation', () => {
  let store: RevocationStore;
  let digest: string;
  beforeEach(async () => {
    store = openRevocationStore();
    store.setSetting(true, 3);
    digest = await matchingDigest();
  });
  const run = (deps: EndUserReviewDependencies, budget?: { maxCredentials: number }) =>
    processDueEndUserCredentialReevaluations(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps,
      budget,
    });

  it('revokes a credential whose role expired, with a due-time audit id', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest, reevaluateAt: NOW - 5 });
    const result = await run(stubDeps(() => refused('role_not_allowed'), keys));
    expect(result.revoked).toBe(1);
    expect(store.credential('c1').status).toBe('revoked');
    expect(store.auditIds()).toEqual([`due:${NOW - 5}:c1`]);
  });

  it('moves reevaluate_at for a credential that is still eligible, and ignores future ones', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest, reevaluateAt: NOW - 5 });
    await store.seedCredential({ id: 'c2', index: 2, digest, reevaluateAt: NOW + 100 });
    const evaluate = vi.fn(() => eligible(CLAIMS, NOW + 900));
    const result = await run(stubDeps(evaluate, keys));
    expect(result.kept).toBe(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(store.credential('c1')).toMatchObject({ status: 'active', reevaluate_at: NOW + 900 });
    expect(store.credential('c2').reevaluate_at).toBe(NOW + 100);
  });

  it('leaves an undecidable credential due and clears the due time of a revoked one', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest, reevaluateAt: NOW - 5 });
    await store.seedCredential({
      id: 'c2',
      index: 2,
      digest,
      reevaluateAt: NOW - 5,
      status: 'revoked',
    });
    const result = await run(stubDeps(() => refused('roles_incomplete', true), keys));
    expect(result).toMatchObject({ retry: 1, cleared: 1, revoked: 0 });
    expect(store.credential('c1')).toMatchObject({ status: 'active', reevaluate_at: NOW + 900 });
    expect(store.credential('c2').reevaluate_at).toBeNull();
  });

  it('moves an undecidable row forward so later rows are reached, never revoking it', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest, reevaluateAt: NOW - 5 });
    await run(stubDeps(() => refused('claims_unavailable', true), keys));
    expect(store.credential('c1')).toMatchObject({ status: 'active', reevaluate_at: NOW + 900 });
  });

  it('leaves a row alone when its due time changed under the evaluation', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest, reevaluateAt: NOW - 5 });
    const result = await run(
      stubDeps(() => {
        store.db
          .prepare("UPDATE issued_credentials SET reevaluate_at = 7 WHERE public_id = 'c1'")
          .run();
        return eligible(CLAIMS, null);
      }, keys)
    );
    expect(result.retry).toBe(1);
    expect(store.credential('c1').reevaluate_at).toBe(7);
  });

  it('applies the daily cap to a still-eligible due row', async () => {
    await store.seedCredential({ id: 'c1', index: 1, digest, reevaluateAt: NOW - 5 });
    await run(stubDeps(() => eligible(CLAIMS, null), keys));
    expect(store.credential('c1').reevaluate_at).toBe(NOW + 86_400);
  });

  it('bounds the clearing of revoked rows by the budget too', async () => {
    for (const n of [1, 2, 3]) {
      await store.seedCredential({
        id: `c${n}`,
        index: n,
        digest,
        reevaluateAt: NOW - 5,
        status: 'revoked',
      });
    }
    const result = await run(
      stubDeps(() => eligible(CLAIMS), keys),
      { maxCredentials: 2 }
    );
    expect(result.cleared).toBe(2);
  });

  it('stays within the per-run budget', async () => {
    for (const n of [1, 2, 3]) {
      await store.seedCredential({ id: `c${n}`, index: n, digest, reevaluateAt: NOW - 5 });
    }
    const evaluate = vi.fn(() => eligible(CLAIMS, null));
    await run(stubDeps(evaluate, keys), { maxCredentials: 2 });
    expect(evaluate).toHaveBeenCalledTimes(2);
  });
});
