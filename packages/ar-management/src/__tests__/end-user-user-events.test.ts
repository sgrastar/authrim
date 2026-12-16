/**
 * `user.force_revoke` and `user.reevaluate` in the end-user credential revocation worker, over
 * the real Core schema. The migrated database is built once for the file and copied per test.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { processEndUserCredentialRevocation } from '../end-user-credential-revocation-outbox';
import { openTemplatedCoreStore } from './helpers/core-schema-sqlite';
import {
  CLAIMS,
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
const keep = stubDeps(() => eligible(CLAIMS), keys);
const payload = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    tenant_id: TENANT,
    user_id: 'u1',
    cause: 'lifecycle',
    lifecycle: 'suspended',
    version_ms: 5_000,
    ...extra,
  });

describe('user.force_revoke', () => {
  let store: RevocationStore;
  beforeEach(async () => {
    store = openRevocationStore(openTemplatedCoreStore);
    store.setSetting(true, 2);
    const digest = await matchingDigest();
    // Issued before the lifecycle version, or recording none: revoked.
    await store.seedCredential({
      id: 'c1',
      user: 'u1',
      status: 'active',
      index: 1,
      lifecycleVersion: 4_000,
    });
    await store.seedCredential({
      id: 'c2',
      user: 'u1',
      status: 'suspended',
      index: 2,
      lifecycleVersion: 5_000,
    });
    await store.seedCredential({
      id: 'c3',
      user: 'u1',
      status: 'pending',
      index: 3,
      lifecycleVersion: null,
    });
    // Issued after the account came back (a later lifecycle version): kept.
    await store.seedCredential({
      id: 'new',
      user: 'u1',
      status: 'active',
      index: 4,
      lifecycleVersion: 5_001,
      digest,
    });
    await store.seedCredential({ id: 'gone', user: 'u1', status: 'revoked', index: 5 });
    // Not this user, not an end-user credential.
    await store.seedCredential({ id: 'other', user: 'u2', status: 'active', index: 6 });
    await store.seedCredential({
      id: 'adm',
      user: 'u1',
      status: 'active',
      index: 7,
      mode: 'admin_haip',
    });
    await store.seedCredential({
      id: 'pre',
      user: 'u1',
      status: 'active',
      index: 8,
      mode: 'pre_authorized',
    });
    store.seedEvent({ id: 'evt-f', type: 'user.force_revoke', payload: payload() });
  });
  afterEach(() => store.db.close());
  const run = (extra: Record<string, unknown> = {}) =>
    processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps: keep,
      ...extra,
    });

  it('revokes this user credentials at or before the version, with audit and the list bit, and keeps the rest', async () => {
    expect(await run()).toMatchObject({ eventsCompleted: 1, revoked: 3 });
    for (const id of ['c1', 'c2', 'c3']) expect(store.credential(id).status).toBe('revoked');
    for (const id of ['new', 'other', 'adm', 'pre'])
      expect(store.credential(id).status).toBe('active');
    expect(store.auditIds()).toEqual(['evt-f:c1', 'evt-f:c2', 'evt-f:c3']);
    for (const index of [1, 2, 3]) expect(await store.listBit(index)).toBe(1);
    for (const index of [4, 5, 6, 7, 8]) expect(await store.listBit(index)).toBe(0);
    const row = store.db
      .prepare(
        "SELECT DISTINCT event_type FROM core_audit_events WHERE event_category = 'credential_status'"
      )
      .all();
    expect(row).toEqual([{ event_type: 'credential.revoked.ineligible' }]);
    expect(store.event('evt-f')).toMatchObject({ status: 'succeeded', lease_owner: null });
  });

  it('is not undone by a later re-evaluation or a resumed account: revoked stays revoked', async () => {
    await run();
    store.seedEvent({
      id: 'evt-r',
      type: 'user.reevaluate',
      payload: JSON.stringify({ tenant_id: TENANT, user_id: 'u1', cause: 'role' }),
      createdAt: 2_000,
    });
    expect(await run({ now: NOW + 1 })).toMatchObject({ eventsCompleted: 1 });
    for (const id of ['c1', 'c2', 'c3']) expect(store.credential(id).status).toBe('revoked');
    // The later event looked at the kept credential only; nothing re-opened.
    expect(store.credential('new').status).toBe('active');
  });

  it('a stale event never touches a credential issued under a later lifecycle version', async () => {
    store.db.prepare("DELETE FROM core_event_outbox WHERE id = 'evt-f'").run();
    store.seedEvent({
      id: 'evt-old',
      type: 'user.force_revoke',
      payload: payload({ version_ms: 1_000 }),
    });
    expect(await run()).toMatchObject({ eventsCompleted: 1, revoked: 1 });
    // c1 (4000), c2 (5000) and `new` are newer than 1000; only the one recording none is revoked.
    expect(store.credential('c3').status).toBe('revoked');
    for (const id of ['c1', 'c2', 'new']) expect(store.credential(id).status).not.toBe('revoked');
  });

  it('maps the lifecycle to the audit reason', async () => {
    store.db.prepare("DELETE FROM core_event_outbox WHERE id = 'evt-f'").run();
    store.seedEvent({
      id: 'evt-d',
      type: 'user.force_revoke',
      payload: payload({ lifecycle: 'deleting' }),
    });
    await run();
    const reasons = store.db
      .prepare(
        "SELECT DISTINCT revoked_reason FROM issued_credentials WHERE status = 'revoked' AND revoked_reason IS NOT NULL"
      )
      .all();
    expect(reasons).toEqual([{ revoked_reason: 'account_deleted' }]);
  });

  it('revokes while the setting is disabled, but retries (no revocation) when it is unset or unreadable', async () => {
    store.setSetting(false, 3);
    expect(await run()).toMatchObject({ eventsCompleted: 1, revoked: 3 });

    const unset = openRevocationStore(openTemplatedCoreStore);
    await unset.seedCredential({
      id: 'c1',
      user: 'u1',
      status: 'active',
      index: 1,
      lifecycleVersion: 1,
    });
    unset.seedEvent({ id: 'evt-u', type: 'user.force_revoke', payload: payload() });
    const result = await processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: unset.adapter,
      now: NOW,
      deps: keep,
    });
    expect(result).toMatchObject({ eventsCompleted: 0, revoked: 0 });
    expect(unset.credential('c1').status).toBe('active');
    expect(unset.event('evt-u')).toMatchObject({
      status: 'retry',
      last_error_code: 'setting_unset',
    });
    unset.db.close();

    store.setSetting(true, 4, '{"enabled":"yes"}');
    store.db
      .prepare("UPDATE issued_credentials SET status = 'active' WHERE public_id = 'c1'")
      .run();
    store.db.prepare('DELETE FROM core_event_outbox').run();
    store.seedEvent({ id: 'evt-x', type: 'user.force_revoke', payload: payload() });
    await run();
    expect(store.credential('c1').status).toBe('active');
    expect(store.event('evt-x')).toMatchObject({ last_error_code: 'setting_unavailable' });
  });

  it('finishes with nothing to do for a user without credentials', async () => {
    store.db.prepare('DELETE FROM core_event_outbox').run();
    store.seedEvent({
      id: 'evt-n',
      type: 'user.force_revoke',
      payload: payload({ user_id: 'nobody' }),
    });
    expect(await run()).toMatchObject({ eventsCompleted: 1, revoked: 0 });
  });

  it('resumes after the budget split without a duplicate or missing audit row', async () => {
    const first = await run({ budget: { maxCredentials: 2 } });
    expect(first).toMatchObject({ eventsContinued: 1, revoked: 2 });
    expect(store.event('evt-f')).toMatchObject({ status: 'pending', attempt_count: 0 });
    const second = await run({ now: NOW + 1 });
    expect(second).toMatchObject({ eventsCompleted: 1 });
    expect(store.auditIds()).toEqual(['evt-f:c1', 'evt-f:c2', 'evt-f:c3']);
  });

  it.each([
    ['another tenant', { tenant_id: 'tenant-z' }],
    ['no user', { user_id: '' }],
    ['the active lifecycle', { lifecycle: 'active' }],
    ['no version', { version_ms: 'x' }],
  ])('retries and revokes nothing for a payload with %s', async (_name, bad) => {
    store.db.prepare('DELETE FROM core_event_outbox').run();
    store.seedEvent({ id: 'evt-b', type: 'user.force_revoke', payload: payload(bad) });
    await run();
    expect(store.event('evt-b')).toMatchObject({ last_error_code: 'event_payload_invalid' });
    for (const id of ['c1', 'c2', 'c3']) expect(store.credential(id).status).not.toBe('revoked');
  });

  it('still dead-letters an event type the worker does not know', async () => {
    store.seedEvent({ id: 'evt-q', type: 'user.something_else', payload: payload() });
    expect(await run()).toMatchObject({ eventsDeadLettered: 1 });
    expect(store.event('evt-q')).toMatchObject({
      status: 'dead_letter',
      last_error_code: 'unknown_event_type',
    });
  });
});

describe('user.reevaluate', () => {
  let store: RevocationStore;
  beforeEach(async () => {
    store = openRevocationStore(openTemplatedCoreStore);
    store.setSetting(true, 2);
    const digest = await matchingDigest();
    await store.seedCredential({ id: 'c1', user: 'u1', status: 'active', index: 1, digest });
    await store.seedCredential({ id: 'c2', user: 'u2', status: 'active', index: 2, digest });
    store.seedEvent({
      id: 'evt-r',
      type: 'user.reevaluate',
      payload: JSON.stringify({ tenant_id: TENANT, user_id: 'u1', cause: 'role' }),
    });
  });
  afterEach(() => store.db.close());
  const run = (deps = keep) =>
    processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps,
    });

  it('reviews only this user, revoking on a decision', async () => {
    const result = await run(stubDeps(() => refused('role_not_allowed'), keys));
    expect(result).toMatchObject({ eventsCompleted: 1, revoked: 1 });
    expect(store.credential('c1').status).toBe('revoked');
    expect(store.credential('c2').status).toBe('active');
    expect(store.auditIds()).toEqual(['evt-r:c1']);
  });

  it('keeps a credential that is still eligible, and never revokes on "cannot tell"', async () => {
    expect(await run()).toMatchObject({ eventsCompleted: 1, revoked: 0 });
    expect(store.credential('c1').status).toBe('active');
    const unsure = openRevocationStore(openTemplatedCoreStore);
    unsure.setSetting(true, 2);
    await unsure.seedCredential({
      id: 'c1',
      user: 'u1',
      status: 'active',
      index: 1,
      digest: await matchingDigest(),
    });
    unsure.seedEvent({
      id: 'evt-r',
      type: 'user.reevaluate',
      payload: JSON.stringify({ tenant_id: TENANT, user_id: 'u1', cause: 'role' }),
    });
    await processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: unsure.adapter,
      now: NOW,
      deps: stubDeps(() => refused('claims_unavailable', true), keys),
    });
    expect(unsure.credential('c1').status).toBe('active');
    expect(unsure.event('evt-r').status).toBe('retry');
    unsure.db.close();
  });
});

describe('claim order', () => {
  it('a backlog of re-evaluations does not delay a force revoke or a wallet revoke', async () => {
    const store = openRevocationStore(openTemplatedCoreStore);
    store.setSetting(true, 2);
    const digest = await matchingDigest();
    await store.seedCredential({
      id: 'c1',
      user: 'u1',
      status: 'active',
      index: 1,
      lifecycleVersion: 1,
      digest,
    });
    await store.seedCredential({
      id: 'w1',
      user: 'u9',
      status: 'active',
      index: 2,
      wallet: 'w-a',
      createdAt: 100,
      digest,
    });
    for (let i = 0; i < 6; i += 1) {
      store.seedEvent({
        id: `evt-r${i}`,
        type: 'user.reevaluate',
        createdAt: 100 + i,
        payload: JSON.stringify({ tenant_id: TENANT, user_id: `x${i}`, cause: 'attribute' }),
      });
    }
    store.seedEvent({
      id: 'evt-f',
      type: 'user.force_revoke',
      createdAt: 5_000,
      payload: payload(),
    });
    store.seedEvent({
      id: 'evt-w',
      type: 'wallet.revoke',
      createdAt: 5_001,
      payload: JSON.stringify({
        tenant_id: TENANT,
        client_id: 'w-a',
        base_time_ms: 9_000,
        requested_by: 'a',
      }),
    });
    const result = await processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps: keep,
    });
    // One run handles three events: both late-created revocations come first.
    expect(result).toMatchObject({ eventsCompleted: 3, revoked: 2 });
    expect(store.credential('c1').status).toBe('revoked');
    expect(store.credential('w1').status).toBe('revoked');
    expect(store.event('evt-f').status).toBe('succeeded');
    expect(store.event('evt-w').status).toBe('succeeded');
    expect(store.event('evt-r0').status).toBe('succeeded');
    expect(store.event('evt-r3').status).toBe('pending');
    store.db.close();
  });
});
