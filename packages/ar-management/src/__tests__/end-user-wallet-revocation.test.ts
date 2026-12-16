import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { processEndUserCredentialRevocation } from '../end-user-credential-revocation-outbox';
import {
  eligible,
  CLAIMS,
  keys,
  openRevocationStore,
  stubDeps,
  TENANT,
  type RevocationStore,
} from './helpers/end-user-revocation-fixture';

const env = {} as Env;
const NOW = 10_000;
const BASE = 5_000;
const keep = stubDeps(() => eligible(CLAIMS), keys);
const payload = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    tenant_id: TENANT,
    client_id: 'w-a',
    base_time_ms: BASE,
    requested_by: 'admin-1',
    ...extra,
  });

describe('wallet.revoke', () => {
  let store: RevocationStore;
  beforeEach(async () => {
    store = openRevocationStore();
    // No issuance setting row at all: the request is the decision.
    await store.seedCredential({
      id: 'c1',
      wallet: 'w-a',
      status: 'active',
      index: 1,
      createdAt: 100,
    });
    await store.seedCredential({
      id: 'c2',
      wallet: 'w-a',
      status: 'suspended',
      index: 2,
      createdAt: 5_000,
    });
    await store.seedCredential({
      id: 'c3',
      wallet: 'w-a',
      status: 'pending',
      index: 3,
      createdAt: 200,
    });
    await store.seedCredential({
      id: 'c4',
      wallet: 'w-a',
      status: 'revoked',
      index: 4,
      createdAt: 100,
    });
    await store.seedCredential({
      id: 'late',
      wallet: 'w-a',
      status: 'active',
      index: 5,
      createdAt: 5_001,
    });
    await store.seedCredential({
      id: 'other',
      wallet: 'w-b',
      status: 'active',
      index: 6,
      createdAt: 100,
    });
    await store.seedCredential({
      id: 'a1',
      status: 'active',
      index: 7,
      mode: 'admin_haip',
      createdAt: 100,
    });
    await store.seedCredential({
      id: 'p1',
      status: 'active',
      index: 8,
      mode: 'pre_authorized',
      createdAt: 100,
    });
    store.seedEvent({ id: 'evt-w', type: 'wallet.revoke', payload: payload() });
  });
  const run = (extra: Record<string, unknown> = {}) =>
    processEndUserCredentialRevocation(env, {
      tenantId: TENANT,
      metadataAdapter: store.adapter,
      now: NOW,
      deps: keep,
      ...extra,
    });

  it('revokes the wallet credentials created up to the base time and nothing else', async () => {
    expect(await run()).toMatchObject({ eventsCompleted: 1, revoked: 3 });
    for (const id of ['c1', 'c2', 'c3']) expect(store.credential(id).status).toBe('revoked');
    // Created after the base time, another wallet, other issuance modes: untouched.
    for (const id of ['late', 'other', 'a1', 'p1'])
      expect(store.credential(id).status).toBe('active');
    expect(store.auditIds()).toEqual(['evt-w:c1', 'evt-w:c2', 'evt-w:c3']);
    for (const index of [1, 2, 3]) expect(await store.listBit(index)).toBe(1);
    for (const index of [4, 5, 6, 7, 8]) expect(await store.listBit(index)).toBe(0);
    const types = store.db
      .prepare(
        "SELECT DISTINCT event_type FROM core_audit_events WHERE event_category = 'credential_status'"
      )
      .all();
    expect(types).toEqual([{ event_type: 'credential.revoked.wallet' }]);
    expect(store.event('evt-w')).toMatchObject({ status: 'succeeded', lease_owner: null });
  });

  it('resumes after the budget split without a duplicate or missing audit row', async () => {
    const first = await run({ budget: { maxCredentials: 2 } });
    expect(first).toMatchObject({ eventsContinued: 1, revoked: 2 });
    expect(store.event('evt-w')).toMatchObject({ status: 'pending', attempt_count: 0 });
    const second = await run({ budget: { maxCredentials: 2 } });
    expect(second).toMatchObject({ eventsCompleted: 1, revoked: 1 });
    expect(store.auditIds()).toEqual(['evt-w:c1', 'evt-w:c2', 'evt-w:c3']);
    expect(store.credential('late').status).toBe('active');
  });

  it('writes nothing more when re-run after completion', async () => {
    await run();
    store.db.prepare("UPDATE core_event_outbox SET status = 'pending', next_attempt_at = 1").run();
    expect(await run()).toMatchObject({ eventsCompleted: 1, revoked: 0 });
    expect(store.auditIds()).toHaveLength(3);
  });

  it('a credential issued after the request survives even when the event runs later', async () => {
    await store.seedCredential({ id: 'new', wallet: 'w-a', index: 9, createdAt: NOW * 1000 });
    await run();
    expect(store.credential('new').status).toBe('active');
  });

  it('retries an event whose payload is damaged, revoking nothing', async () => {
    store.seedEvent({
      id: 'evt-bad',
      type: 'wallet.revoke',
      payload: payload({ base_time_ms: 'x' }),
      createdAt: 1,
    });
    store.seedEvent({
      id: 'evt-other-tenant',
      type: 'wallet.revoke',
      payload: payload({ tenant_id: 'tenant-z' }),
      createdAt: 2,
    });
    const result = await run({ budget: { maxEvents: 2 } });
    expect(result).toMatchObject({ eventsRetried: 2, revoked: 0 });
    expect(store.event('evt-bad').last_error_code).toBe('event_payload_invalid');
    expect(store.credential('c1').status).toBe('active');
  });
});
