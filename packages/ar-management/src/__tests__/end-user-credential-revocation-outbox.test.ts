import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  END_USER_REVOCATION_LEASE_SECONDS,
  processEndUserCredentialRevocation,
  processScheduledEndUserCredentialRevocation,
  pruneEndUserCredentialRevocationEvents,
  requeueEndUserCredentialRevocationEvent,
} from '../end-user-credential-revocation-outbox';
import {
  CLAIMS,
  eligible,
  keys,
  matchingDigest,
  openRevocationStore,
  stubDeps,
  TENANT,
  type RevocationStore,
} from './helpers/end-user-revocation-fixture';

const env = {} as Env;
const NOW = 10_000;
const keep = stubDeps(() => eligible(CLAIMS), keys);

describe('policy.revoke', () => {
  let store: RevocationStore;
  beforeEach(async () => {
    store = openRevocationStore();
    store.setSetting(false, 2);
    const digest = await matchingDigest();
    await store.seedCredential({ id: 'c1', status: 'active', index: 1, digest });
    await store.seedCredential({ id: 'c2', status: 'suspended', index: 2, digest });
    await store.seedCredential({ id: 'c3', status: 'pending', index: 3, digest });
    await store.seedCredential({ id: 'c4', status: 'revoked', index: 4 });
    await store.seedCredential({ id: 'a1', status: 'active', index: 5, mode: 'admin_haip' });
    await store.seedCredential({ id: 'p1', status: 'active', index: 6, mode: 'pre_authorized' });
    store.seedEvent({ id: 'evt-1' });
  });
  const run = (extra: Record<string, unknown> = {}) =>
    processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps: keep,
      ...extra,
    });

  it('revokes every live end-user credential once, with one audit row and the list bit each', async () => {
    const result = await run();
    expect(result).toMatchObject({ eventsCompleted: 1, revoked: 3 });
    for (const id of ['c1', 'c2', 'c3']) expect(store.credential(id).status).toBe('revoked');
    expect(store.auditIds()).toEqual(['evt-1:c1', 'evt-1:c2', 'evt-1:c3']);
    for (const index of [1, 2, 3]) expect(await store.listBit(index)).toBe(1);
    expect(await store.listBit(4)).toBe(0); // already revoked before: not touched
    expect(store.credential('a1').status).toBe('active');
    expect(store.credential('p1').status).toBe('active');
    expect(await store.listBit(5)).toBe(0);
    expect(store.event('evt-1')).toMatchObject({ status: 'succeeded', lease_owner: null });
  });

  it('resumes after a crash without a missing or duplicate audit row', async () => {
    // The third transition dies like a crashed worker (its unit rolls back).
    let transitions = 0;
    const flaky = {
      ...store.adapter,
      batch: async (...args: Parameters<typeof store.adapter.batch>) => {
        transitions += 1;
        if (transitions === 3) throw new Error('simulated_crash');
        return store.adapter.batch(...args);
      },
    };
    const first = await run({ metadataAdapter: flaky });
    expect(first).toMatchObject({ eventsRetried: 1, revoked: 2 });
    expect(store.auditIds()).toHaveLength(2);
    expect(store.event('evt-1')).toMatchObject({
      status: 'retry',
      last_error_code: 'event_processing_failed',
    });

    const second = await run({ now: NOW + 3600 });
    expect(second).toMatchObject({ eventsCompleted: 1, revoked: 1 });
    expect(store.auditIds()).toEqual(['evt-1:c1', 'evt-1:c2', 'evt-1:c3']);
    expect(store.event('evt-1').status).toBe('succeeded');
  });

  it('keeps a long event going across runs within the credential budget', async () => {
    const first = await run({ budget: { maxCredentials: 2 } });
    expect(first).toMatchObject({ eventsContinued: 1, revoked: 2 });
    expect(store.event('evt-1')).toMatchObject({ status: 'pending', attempt_count: 0 });
    const second = await run({ budget: { maxCredentials: 2 } });
    expect(second).toMatchObject({ eventsCompleted: 1, revoked: 1 });
    expect(store.auditIds()).toHaveLength(3);
  });

  it('revokes nothing and retries when the setting cannot be read or is unset', async () => {
    store.setSetting(false, 2, '{"enabled":"yes"}');
    expect(await run()).toMatchObject({ eventsRetried: 1, revoked: 0 });
    expect(store.event('evt-1').last_error_code).toBe('setting_unavailable');
    store.db.prepare('DELETE FROM credential_issuance_settings').run();
    expect(await run({ now: NOW + 3600 })).toMatchObject({ eventsRetried: 1, revoked: 0 });
    expect(store.event('evt-1').last_error_code).toBe('setting_unset');
    expect(store.auditIds()).toEqual([]);
    expect(store.credential('c1').status).toBe('active');
  });

  it('retries when the readable setting is older than the event', async () => {
    store.setSetting(false, 1);
    expect(await run()).toMatchObject({ eventsRetried: 1, revoked: 0 });
    expect(store.event('evt-1').last_error_code).toBe('setting_revision_stale');
  });

  it('stops a blanket revoke when the setting is enabled again mid-event, keeping later credentials', async () => {
    const digest = await matchingDigest();
    const ids = Array.from({ length: 26 }, (_, i) => `c${String(i + 10)}`);
    for (const [i, id] of ids.entries()) await store.seedCredential({ id, index: 10 + i, digest });
    // Wake-up between pages: re-enable and issue a new credential (revision 3) that sorts last.
    let batches = 0;
    const racing = {
      ...store.adapter,
      batch: async (...args: Parameters<typeof store.adapter.batch>) => {
        const out = await store.adapter.batch(...args);
        batches += 1;
        if (batches === 25) {
          store.setSetting(true, 3);
          await store.seedCredential({ id: 'zz', index: 41, digest, revision: 3 });
        }
        return out;
      },
    };
    const result = await run({ metadataAdapter: racing });
    expect(result).toMatchObject({ eventsContinued: 1, revoked: 25 });
    expect(store.credential('zz').status).toBe('active');
    expect(store.auditIds().some((id) => id.endsWith(':zz'))).toBe(false);
    // Released at once and picked up again in the same run, now as a re-evaluation.
    expect(result.eventsCompleted).toBe(1);
    expect(store.event('evt-1').status).toBe('succeeded');
    expect(store.credential('zz').status).toBe('active');
  });

  it('is not a blanket revoke when the setting was enabled again before it ran', async () => {
    store.setSetting(true, 3);
    const result = await run();
    expect(result).toMatchObject({ eventsCompleted: 1, revoked: 0, kept: 3 });
    expect(store.credential('c1').status).toBe('active');
    expect(store.auditIds()).toEqual([]);
  });
});

describe('event handling and leases', () => {
  let store: RevocationStore;
  beforeEach(async () => {
    store = openRevocationStore();
    store.setSetting(true, 2);
    await store.seedCredential({
      id: 'c1',
      status: 'active',
      index: 1,
      digest: await matchingDigest(),
    });
  });
  const run = (extra: Record<string, unknown> = {}) =>
    processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps: keep,
      ...extra,
    });

  it('dead-letters an unknown event type and an invalid payload', async () => {
    store.seedEvent({ id: 'evt-u', type: 'user.suspended', createdAt: 1 });
    expect(await run()).toMatchObject({ eventsDeadLettered: 1 });
    expect(store.event('evt-u')).toMatchObject({
      status: 'dead_letter',
      last_error_code: 'unknown_event_type',
    });
    store.seedEvent({ id: 'evt-p', type: 'policy.reevaluate', payload: '{}', createdAt: 2 });
    await run({ now: NOW + 3600 });
    expect(store.event('evt-p')).toMatchObject({
      status: 'retry',
      last_error_code: 'event_payload_invalid',
    });
  });

  it('does not let a second worker take a live lease, and reclaims an expired one', async () => {
    store.seedEvent({ id: 'evt-1', type: 'policy.reevaluate' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const blocked = stubDeps(async () => {
      await gate;
      return eligible(CLAIMS);
    }, keys);
    const workerA = run({ deps: blocked, ownerId: 'worker-a' });
    await vi.waitFor(() => expect(store.event('evt-1').lease_owner).toBe('worker-a'));

    // Live lease: nothing to claim.
    const early = await run({ ownerId: 'worker-b', now: NOW + 10 });
    expect(early).toMatchObject({ eventsCompleted: 0, staleLeases: 0 });
    expect(store.event('evt-1').lease_owner).toBe('worker-a');

    // Expired lease: worker B takes over and finishes.
    const late = await run({
      ownerId: 'worker-b',
      now: NOW + END_USER_REVOCATION_LEASE_SECONDS + 1,
    });
    expect(late).toMatchObject({ eventsCompleted: 1 });
    expect(store.event('evt-1')).toMatchObject({ status: 'succeeded', attempt_count: 2 });

    // The stale owner wakes up: its writes are refused and nothing is undone.
    release();
    expect(await workerA).toMatchObject({ staleLeases: 1, eventsCompleted: 0 });
    expect(store.event('evt-1')).toMatchObject({ status: 'succeeded', lease_owner: null });
  });

  it('refuses a stale owner completion even when it was not extended again', async () => {
    store.seedEvent({
      id: 'evt-1',
      type: 'policy.reevaluate',
      status: 'leased',
      attempts: 1,
      leaseOwner: 'dead-worker',
      leaseExpiresAt: NOW - 1,
    });
    const result = await run({ ownerId: 'worker-b' });
    expect(result).toMatchObject({ eventsCompleted: 1 });
    // The dead worker's completion (guarded by owner and attempt) matches no row.
    const stale = await store.adapter.execute(
      `UPDATE core_event_outbox SET status = 'succeeded'
        WHERE id = 'evt-1' AND status = 'leased' AND lease_owner = ? AND attempt_count = ?`,
      ['dead-worker', 1]
    );
    expect(stale.rowsAffected).toBe(0);
  });

  it('dead-letters when the attempts are used up, then runs again after a requeue', async () => {
    store.setSetting(true, 2, '{"enabled":"yes"}');
    store.seedEvent({ id: 'evt-1', type: 'policy.reevaluate', attempts: 9, maxAttempts: 10 });
    expect(await run()).toMatchObject({ eventsDeadLettered: 1 });
    expect(store.event('evt-1')).toMatchObject({
      status: 'dead_letter',
      last_error_code: 'setting_unavailable',
    });
    expect(store.event('evt-1').dead_lettered_at).toBe(NOW);

    expect(await requeueEndUserCredentialRevocationEvent(store.adapter, TENANT, 'evt-1', NOW)).toBe(
      true
    );
    expect(await requeueEndUserCredentialRevocationEvent(store.adapter, TENANT, 'evt-1', NOW)).toBe(
      false
    );
    store.setSetting(true, 2);
    expect(await run({ now: NOW + 1 })).toMatchObject({ eventsCompleted: 1 });
    expect(store.event('evt-1')).toMatchObject({ status: 'succeeded', attempt_count: 1 });
  });

  it('dead-letters an event whose attempts were burned by dead workers', async () => {
    store.seedEvent({
      id: 'evt-1',
      type: 'policy.reevaluate',
      status: 'leased',
      attempts: 10,
      maxAttempts: 10,
      leaseOwner: 'dead',
      leaseExpiresAt: NOW - 1,
    });
    expect(await run()).toMatchObject({ eventsDeadLettered: 1 });
    expect(store.event('evt-1').last_error_code).toBe('attempts_exhausted');
  });

  it('only touches the tenant it was asked for', async () => {
    store.seedEvent({ id: 'evt-1', type: 'policy.reevaluate' });
    const result = await processEndUserCredentialRevocation(env, {
      tenantId: 'tenant-b',
      metadataAdapter: store.adapter,
      now: NOW,
      deps: keep,
    });
    expect(result.eventsCompleted).toBe(0);
    expect(store.event('evt-1').status).toBe('pending');
  });

  it('prunes only completed events past 30 days', async () => {
    const day = 86_400;
    store.seedEvent({ id: 'old', status: 'succeeded', completedAt: NOW - 31 * day });
    store.seedEvent({ id: 'recent', status: 'succeeded', completedAt: NOW - 5 * day });
    store.seedEvent({ id: 'dead', status: 'dead_letter', completedAt: null });
    expect(await pruneEndUserCredentialRevocationEvents(store.adapter, TENANT, NOW)).toBe(1);
    const ids = (
      store.db
        .prepare(
          "SELECT id FROM core_event_outbox WHERE outbox_kind = 'credential_revocation' ORDER BY id"
        )
        .all() as {
        id: string;
      }[]
    ).map((row) => row.id);
    expect(ids).toEqual(['dead', 'recent']);
  });

  it('isolates one tenant failure from the others in the scheduled job', async () => {
    store.seedEvent({ id: 'evt-1', type: 'policy.reevaluate' });
    const warn = vi.fn();
    await processScheduledEndUserCredentialRevocation(
      env,
      ['broken', TENANT],
      async (tenantId) => {
        if (tenantId === 'broken') throw new Error('route_unavailable');
        return store.adapter;
      },
      { info: vi.fn(), warn, error: vi.fn() },
      { now: NOW, deps: keep }
    );
    expect(warn).toHaveBeenCalledWith(
      'End-user credential revocation deferred',
      expect.objectContaining({ tenantId: 'broken' })
    );
    expect(store.event('evt-1').status).toBe('succeeded');
  });
});
