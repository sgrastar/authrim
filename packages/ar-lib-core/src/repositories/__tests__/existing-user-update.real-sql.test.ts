/**
 * The admin update of an existing user (existing-user-update.ts, spec S6 PR 3 §2.1–2.2) on every
 * current Core and PII migration, each request on its OWN connections (`PRAGMA foreign_keys = ON`),
 * through the real D1Adapter: the lease, the units' compare-and-set, the phase states and what
 * reconciliation records for them.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  d1Binding,
  hooked,
  pause,
  prepareTwoConnectionStores,
  twoConnectionStores,
  unit,
  type Connection,
  type TwoConnectionStores,
} from './helpers/two-connection-stores';
import {
  CanonicalAccountRemovedError,
  CanonicalIdentityRepository,
  CanonicalRuntimeUserWriter,
  PROFILE_UPDATE_LEASE_MS,
  type ExistingUserProfileChanges,
} from '../identity';
import { ensureDatabaseAdapter } from '../../db/adapter-source';
import {
  updateExistingUserProfile,
  type ExistingUserUpdateCopyStep,
} from '../identity/existing-user-update';
import {
  AccountPiiRecordVersionMissError,
  mutateAccountPiiRecord,
} from '../pii/account-pii-record';
import {
  CustomFieldWriteFencedError,
  mutateUserCustomFields,
} from '../../services/custom-claims/non-pii-storage';
import {
  createMemoryAccountLifecycleAuditStore,
  type MemoryAccountLifecycleAuditStore,
} from '../../services/account-lifecycle/audit-memory';
import {
  reconcileAccountLifecycleIntents,
  systemLifecycleAuditActor,
  type AccountLifecycleAudit,
} from '../../services/account-lifecycle/audit';
import { transitionAccountLifecycleOnCore } from '../../services/account-lifecycle/service';

const TENANT = 'tenant-a';
const USER = 'user-1';

let stores: TwoConnectionStores;
let seedCore: Connection;
let seedPii: Connection;
let store: MemoryAccountLifecycleAuditStore;

// Every Core and PII migration runs here, once for the file: about a second on an idle machine,
// but more than the default 10 s hook timeout on a loaded CI runner, hence the explicit timeout.
// Each test then starts from a copy of the migrated files.
beforeAll(() => prepareTwoConnectionStores(TENANT), 120_000);

beforeEach(async () => {
  stores = twoConnectionStores(TENANT);
  seedCore = stores.core();
  seedPii = stores.pii();
  store = createMemoryAccountLifecycleAuditStore();
  await new CanonicalRuntimeUserWriter(
    new CanonicalIdentityRepository(seedCore.adapter, TENANT),
    seedPii.adapter
  ).createFromRuntimeUser({
    userId: USER,
    tenantId: TENANT,
    active: true,
    emailVerified: true,
    phoneNumberVerified: true,
    userType: 'end_user',
    piiFields: { email: true, phone_number: true, name: true },
    sensitiveValues: { email: 'one@example.test', phone_number: '+810000000001', name: 'Old' },
  });
  // Published in the directory: its updates emit account.updated.
  seedCore.db
    .prepare(
      `UPDATE identity_accounts SET directory_publication_state = 'active' WHERE user_id = ?`
    )
    .run(USER);
});
afterEach(() => stores.close());

function audit(): AccountLifecycleAudit {
  return {
    store,
    action: 'user.updated',
    actor: systemLifecycleAuditActor('test'),
    metadata: { changed_fields: ['name'] },
  };
}

/** One request: its own Core and PII connections, with hooks. */
function request() {
  const core = hooked(stores.core().adapter);
  const pii = hooked(stores.pii().adapter);
  return {
    core,
    pii,
    update: (
      changes: ExistingUserProfileChanges,
      now?: () => number,
      copies?: ExistingUserUpdateCopyStep
    ) =>
      updateExistingUserProfile(
        { core: core.adapter, pii: pii.adapter },
        {
          userId: USER,
          tenantId: TENANT,
          changes,
          audit: audit(),
          ...(now ? { now } : {}),
          ...(copies ? { copies } : {}),
        }
      ),
  };
}

const account = () =>
  seedCore.db
    .prepare(
      `SELECT lifecycle_state, metadata_json, email_verified, phone_number_verified,
              pii_field_keys_json FROM identity_accounts WHERE id = 'account:user-1'`
    )
    .get() as {
    lifecycle_state: string;
    metadata_json: string | null;
    email_verified: number;
    phone_number_verified: number;
    pii_field_keys_json: string;
  };
type Metadata = { profile_update_lease?: { operation_id: string; until_ms: number } };
const lease = () => (JSON.parse(account().metadata_json ?? '{}') as Metadata).profile_update_lease;
const piiKeys = () => JSON.parse(account().pii_field_keys_json) as string[];
const record = () =>
  seedPii.db.prepare('SELECT * FROM account_pii_records WHERE user_id = ?').get(USER) as {
    phone_number: string | null;
    display_name: string | null;
    preferred_username: string | null;
    claims_json: string;
    version: number;
  };
const profile = (): Record<string, unknown> =>
  JSON.parse(
    (
      seedCore.db
        .prepare(`SELECT profile_json FROM identity_subjects WHERE id = 'subject:user-1'`)
        .get() as { profile_json: string }
    ).profile_json
  ) as Record<string, unknown>;
const contact = (kind: 'email' | 'phone') =>
  seedCore.db
    .prepare('SELECT verification_state, lifecycle_state FROM contact_points WHERE id = ?')
    .get(`contact:user-1:${kind}`) as { verification_state: string; lifecycle_state: string };
const count = (sql: string) => Number((seedCore.db.prepare(sql).get() as { n: number }).n);
const markers = () =>
  count(`SELECT COUNT(*) AS n FROM idempotency_records WHERE tenant_id = '${TENANT}'`);
const outbox = () =>
  count(`SELECT COUNT(*) AS n FROM core_event_outbox WHERE event_type = 'account.updated'`);
const outcomes = () =>
  [...store.records.values()].filter((row) => row.id!.startsWith('account-lifecycle-outcome:'));
const intents = () =>
  [...store.records.values()].filter((row) => row.id!.startsWith('account-lifecycle-intent:'));

async function settle(result: Awaited<ReturnType<ReturnType<typeof request>['update']>>) {
  if (result.status === 'ran') await result.recordOutcome();
  return result;
}

describe('updateExistingUserProfile on two connections', () => {
  it('writes only the submitted fields and never the lifecycle (F1)', async () => {
    seedCore.db
      .prepare(`UPDATE identity_accounts SET lifecycle_state = 'suspended' WHERE user_id = ?`)
      .run(USER);
    const result = await settle(await request().update({ fields: { name: 'New' } }));
    expect(result).toMatchObject({ status: 'ran', phases: { core: 'applied', pii: 'applied' } });
    expect(account().lifecycle_state).toBe('suspended');
    expect(record()).toMatchObject({ display_name: 'New', phone_number: '+810000000001' });
    expect(lease()).toBeUndefined();
    expect(account().metadata_json).toBe('{}');
    // The outcome names fields only, never their values.
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toMatchObject({ action: 'user.updated', result: 'success' });
    expect(JSON.stringify(outcomes()[0].metadata)).not.toContain('New');
    expect(outcomes()[0].metadata).toMatchObject({ pii_fields_changed: ['name'] });
  });

  it('commits the Core unit whole: flags, contacts, event and marker together', async () => {
    const r = request();
    const result = await r.update({ emailVerified: false, phoneNumberVerified: false });
    expect(result).toMatchObject({ phases: { core: 'applied', pii: 'not_needed' } });
    // The marker, committed with the unit, is acknowledged (given an expiry) by the outcome.
    expect(markers()).toBe(1);
    const expiry = () =>
      count(`SELECT MIN(expires_at) AS n FROM idempotency_records WHERE tenant_id = '${TENANT}'`);
    const unsettled = expiry();
    await settle(result);
    expect(expiry()).toBeLessThan(unsettled);
    expect(account()).toMatchObject({ email_verified: 0, phone_number_verified: 0 });
    expect(contact('email').verification_state).toBe('unverified');
    expect(contact('phone').verification_state).toBe('unverified');
    expect(outbox()).toBe(1);
  });

  it('writes nothing of the Core unit when its lease-bearing text changed hands', async () => {
    const r = request();
    r.core.on({
      when: unit.core,
      // Another operation took the lease over (this one ran past it).
      before: async () => {
        seedCore.db.prepare(`UPDATE identity_accounts SET metadata_json = ? WHERE user_id = ?`).run(
          JSON.stringify({
            profile_update_lease: { operation_id: 'other', until_ms: Date.now() + 60_000 },
          }),
          USER
        );
      },
    });
    const result = await settle(await r.update({ emailVerified: false, fields: { name: 'New' } }));
    expect(result).toMatchObject({
      phases: { core: 'not_applied', pii: 'not_attempted' },
      stopped: { reason: 'lease_lost' },
    });
    expect(account().email_verified).toBe(1);
    expect(contact('email').verification_state).toBe('verified');
    expect(outbox()).toBe(0);
    expect(markers()).toBe(0);
    expect(record().display_name).toBe('Old');
    expect(outcomes()[0]).toMatchObject({ result: 'failure' });
  });

  describe('phase states', () => {
    it('resolves a lost Core acknowledgement from the marker and goes on', async () => {
      const r = request();
      r.core.on({ when: unit.core, mode: 'lose_ack' });
      const result = await settle(await r.update({ fields: { name: 'New' } }));
      expect(result).toMatchObject({ phases: { core: 'applied', pii: 'applied' } });
      expect(record().display_name).toBe('New');
      expect(lease()).toBeUndefined();
    });

    it('reports Core unknown (no PII write, lease kept) when Core cannot answer', async () => {
      const r = request();
      r.core.on({
        when: unit.core,
        mode: 'lose_ack',
        after: () => void (r.core.down.value = true),
      });
      const result = await r.update({ fields: { name: 'New' } });
      expect(result).toMatchObject({ phases: { core: 'unknown', pii: 'not_attempted' } });
      expect(result.status === 'ran' && (await result.recordOutcome())).toBe(false);
      expect(record().display_name).toBe('Old');
      expect(lease()).toBeDefined();
      expect(outcomes()).toHaveLength(0);
    });

    it('settles a Core unit that never committed as not applied and releases the lease', async () => {
      const r = request();
      r.core.on({ when: unit.core, mode: 'fail' });
      const result = await settle(await r.update({ fields: { name: 'New' } }));
      expect(result).toMatchObject({
        phases: { core: 'not_applied', pii: 'not_attempted' },
        stopped: { reason: 'core_not_committed' },
      });
      expect(record().display_name).toBe('Old');
      expect(lease()).toBeUndefined();
      expect(outbox()).toBe(0);
    });

    it('keeps the lease when the PII write is unknown (lost acknowledgement)', async () => {
      const r = request();
      r.pii.on({ when: unit.piiWrite, mode: 'lose_ack' });
      const result = await settle(await r.update({ fields: { name: 'New' } }));
      expect(result).toMatchObject({ phases: { core: 'applied', pii: 'unknown' } });
      expect(record().display_name).toBe('New');
      expect(lease()).toBeDefined();
      expect(outcomes()[0]).toMatchObject({
        result: 'failure',
        metadata: expect.objectContaining({ error_code: 'user_update_partial' }) as unknown,
      });
    });

    it('reports PII failed and releases when the record changed under the lease', async () => {
      const r = request();
      r.pii.on({
        when: unit.piiWrite,
        before: async () => {
          seedPii.db
            .prepare('UPDATE account_pii_records SET version = version + 1 WHERE user_id = ?')
            .run(USER);
        },
      });
      const result = await settle(await r.update({ fields: { name: 'New' } }));
      expect(result).toMatchObject({ phases: { core: 'applied', pii: 'failed' } });
      expect(record().display_name).toBe('Old');
      expect(lease()).toBeUndefined();
    });

    it('reports PII partially applied when the references unit cannot commit', async () => {
      const r = request();
      r.core.on({ when: unit.references, mode: 'fail' });
      const result = await settle(await r.update({ fields: { nickname: 'Nick' } }));
      expect(result).toMatchObject({ phases: { core: 'applied', pii: 'partially_applied' } });
      expect(profile()['field.canonical.nickname']).toBeUndefined();
      // The next update repairs the references from the PII record.
      const next = await settle(await request().update({ emailVerified: true }, later));
      expect(next).toMatchObject({ phases: { core: 'applied', pii: 'not_needed' } });
      expect(profile()['field.canonical.nickname']).toEqual({
        $ref: `canonical-sensitive://${TENANT}/${USER}/nickname`,
      });
      expect(piiKeys()).toContain('nickname');
    });
  });

  it('records what reconciliation finds for an update without an outcome', async () => {
    // Core applied, then the request died before its outcome.
    const withMarker = await request().update({ fields: { name: 'New' } });
    expect(withMarker.status).toBe('ran');
    const now = Date.now() + 10 * 60_000;
    await reconcileAccountLifecycleIntents({
      store,
      core: seedCore.adapter,
      tenantId: TENANT,
      userId: USER,
      now,
      olderThanMs: 60_000,
    });
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toMatchObject({
      action: 'user.updated',
      result: 'failure',
      metadata: expect.objectContaining({
        error_code: 'outcome_unrecorded',
        phases: { core: 'applied', pii: 'unknown', references: 'unconfirmed', copies: 'unknown' },
      }) as unknown,
    });
  });

  it('settles an update intent whose Core unit never committed as not applied', async () => {
    const r = request();
    // The Core unit is never sent and Core cannot be asked: the request ends with Core unknown.
    r.core.on({ when: unit.core, mode: 'fail', after: () => void (r.core.down.value = true) });
    const result = await r.update({ fields: { name: 'New' } });
    expect(result).toMatchObject({ phases: { core: 'unknown' } });
    await reconcileAccountLifecycleIntents({
      store,
      core: seedCore.adapter,
      tenantId: TENANT,
      userId: USER,
      now: Date.now() + 10 * 60_000,
      olderThanMs: 60_000,
    });
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toMatchObject({
      action: 'user.updated',
      result: 'failure',
      metadata: expect.objectContaining({
        reason: 'not_applied',
        phases: {
          core: 'not_applied',
          pii: 'not_attempted',
          references: 'not_attempted',
          copies: 'not_attempted',
        },
      }) as unknown,
    });
    // The fenced marker can no longer commit.
    expect(record().display_name).toBe('Old');
  });

  it('refuses a second update while the lease is held, writing nothing', async () => {
    const first = request();
    const gate = pause();
    first.pii.on({ when: unit.piiWrite, before: gate.wait });
    const running = first.update({ fields: { phone_number: '+810000000002' } });
    await gate.arrived;
    const before = { account: account(), record: record(), intents: intents().length };
    // A verification-only update during the phone change is refused too.
    const second = await request().update({ phoneNumberVerified: true });
    expect(second).toEqual({
      status: 'in_progress',
      retryAfterSeconds: expect.any(Number) as unknown,
    });
    const third = await request().update({ fields: { name: 'Other' } });
    expect(third.status).toBe('in_progress');
    expect({ account: account(), record: record(), intents: intents().length }).toEqual(before);
    gate.open();
    await settle(await running);
    expect(record().phone_number).toBe('+810000000002');
    expect(account().phone_number_verified).toBe(0);
    expect(contact('phone').verification_state).toBe('unverified');
  });

  it('lets one of two requests racing past the first read take the lease', async () => {
    const a = request();
    const aAtLease = pause();
    a.core.on({ when: unit.leaseAcquire, before: aAtLease.wait });
    const aRun = a.update({ fields: { name: 'A' } });
    await aAtLease.arrived;
    const b = request();
    const bAtCore = pause();
    b.core.on({ when: unit.core, before: bAtCore.wait });
    const bRun = b.update({ fields: { nickname: 'B' } });
    await bAtCore.arrived;
    // A's compare-and-set is on the text it read before B's lease: it misses, re-reads, stops.
    aAtLease.open();
    expect(await settle(await aRun)).toMatchObject({
      phases: { core: 'not_applied', pii: 'not_attempted' },
      stopped: { reason: 'update_in_progress' },
    });
    bAtCore.open();
    expect(await settle(await bRun)).toMatchObject({ phases: { core: 'applied', pii: 'applied' } });
    expect(record().display_name).toBe('Old');
    expect(profile()['field.canonical.nickname']).toBeDefined();
  });

  it('ends verified when the request changing the phone asks it to be', async () => {
    const result = await settle(
      await request().update({
        phoneNumberVerified: true,
        fields: { phone_number: '+810000000002' },
      })
    );
    expect(result).toMatchObject({ phases: { core: 'applied', pii: 'applied' } });
    expect(account().phone_number_verified).toBe(1);
    expect(contact('phone').verification_state).toBe('verified');
  });

  describe('a phone change that dies after its PII write', () => {
    async function dieAfterPii() {
      const r = request();
      // The references unit never runs (the request's process ended).
      r.core.on({ when: unit.references, mode: 'fail' });
      await r.update({ phoneNumberVerified: true, fields: { phone_number: null } });
      seedCore.db.prepare(`UPDATE identity_accounts SET metadata_json = ? WHERE user_id = ?`).run(
        JSON.stringify({
          profile_update_lease: { operation_id: 'dead', until_ms: Date.now() - 1 },
        }),
        USER
      );
      expect(record().phone_number).toBeNull();
      expect(account().phone_number_verified).toBe(0);
      expect(contact('phone').lifecycle_state).toBe('active');
    }

    it('leaves the phone unverified; the next update repairs the references', async () => {
      await dieAfterPii();
      await settle(await request().update({ fields: { name: 'New' } }));
      expect(contact('phone').lifecycle_state).toBe('deleted');
      expect(piiKeys()).not.toContain('phone_number');
      expect(lease()).toBeUndefined();
    });

    it('repairs them on a verification-only update too', async () => {
      await dieAfterPii();
      await settle(await request().update({ emailVerified: true }));
      expect(contact('phone').lifecycle_state).toBe('deleted');
      expect(piiKeys()).not.toContain('phone_number');
    });
  });

  describe('an expired lease taken over', () => {
    it("fences the old owner's late Core unit and its PII write (bump first)", async () => {
      const old = request();
      const atCore = pause();
      old.core.on({ when: unit.core, before: atCore.wait });
      const oldRun = old.update({ fields: { name: 'Stale' } });
      await atCore.arrived;
      const taker = await settle(await request().update({ fields: { nickname: 'Nick' } }, later));
      expect(taker).toMatchObject({ phases: { core: 'applied', pii: 'applied' } });
      atCore.open();
      const oldResult = await settle(await oldRun);
      expect(oldResult).toMatchObject({
        phases: { core: 'not_applied' },
        stopped: { reason: 'lease_lost' },
      });
      expect(record()).toMatchObject({ display_name: 'Old' });
      expect(lease()).toBeUndefined();
    });

    it("refuses the old owner's late PII write after the bump", async () => {
      const old = request();
      const atPii = pause();
      old.pii.on({ when: unit.piiWrite, before: atPii.wait });
      const oldRun = old.update({ fields: { name: 'Stale' } });
      await atPii.arrived;
      const taker = request();
      const takerAtCore = pause();
      taker.core.on({ when: unit.core, before: takerAtCore.wait });
      const takerRun = taker.update({ fields: { nickname: 'Nick' } }, later);
      await takerAtCore.arrived;
      // The taker bumped the version before reading: the old write misses.
      atPii.open();
      const oldResult = await settle(await oldRun);
      expect(oldResult).toMatchObject({ phases: { core: 'applied', pii: 'failed' } });
      takerAtCore.open();
      expect(await settle(await takerRun)).toMatchObject({
        phases: { core: 'applied', pii: 'applied' },
      });
      expect(record()).toMatchObject({
        display_name: 'Old',
        claims_json: expect.any(String) as unknown,
      });
      expect(profile()['field.canonical.nickname']).toBeDefined();
      expect(lease()).toBeUndefined();
    });

    it("reads the old owner's PII write that committed before the bump; its late U3 misses", async () => {
      const old = request();
      const atRefs = pause();
      old.core.on({ when: unit.references, before: atRefs.wait });
      const oldRun = old.update({ fields: { name: 'Earlier' } });
      await atRefs.arrived;
      const taker = await settle(await request().update({ fields: { nickname: 'Nick' } }, later));
      expect(taker).toMatchObject({ phases: { core: 'applied', pii: 'applied' } });
      atRefs.open();
      expect(await settle(await oldRun)).toMatchObject({
        phases: { core: 'applied', pii: 'partially_applied' },
      });
      // The old value stays (committed first); the references are the taker's, from the record.
      expect(record().display_name).toBe('Earlier');
      expect(profile()['field.canonical.name']).toBeDefined();
      expect(lease()).toBeUndefined();
    });

    it('keeps the lease when the bump cannot be made', async () => {
      seedCore.db
        .prepare(`UPDATE identity_accounts SET metadata_json = ? WHERE user_id = ?`)
        .run(JSON.stringify({ profile_update_lease: { operation_id: 'dead', until_ms: 1 } }), USER);
      const r = request();
      r.pii.on({ when: unit.piiBump, mode: 'fail' });
      const result = await settle(await r.update({ fields: { name: 'New' } }));
      expect(result).toMatchObject({
        phases: { core: 'not_applied' },
        stopped: { reason: 'update_in_progress' },
      });
      expect(lease().operation_id).not.toBe('dead');
      expect(record().display_name).toBe('Old');
    });
  });

  it('creates the PII record when there is none', async () => {
    seedPii.db.prepare('DELETE FROM account_pii_records WHERE user_id = ?').run(USER);
    expect(await settle(await request().update({ fields: { name: 'New' } }))).toMatchObject({
      phases: { core: 'applied', pii: 'applied' },
    });
    expect(record()).toMatchObject({ display_name: 'New', version: 1 });
    // An expired lease over an absent record: the empty record written is the fence.
    seedPii.db.prepare('DELETE FROM account_pii_records WHERE user_id = ?').run(USER);
    seedCore.db
      .prepare(`UPDATE identity_accounts SET metadata_json = ? WHERE user_id = ?`)
      .run(JSON.stringify({ profile_update_lease: { operation_id: 'dead', until_ms: 1 } }), USER);
    expect(await settle(await request().update({ fields: { nickname: 'Nick' } }))).toMatchObject({
      phases: { core: 'applied', pii: 'applied' },
    });
    expect(record()).toMatchObject({ display_name: null, version: 2 });
  });

  it('does not undo an update completed between its first read and its lease', async () => {
    const a = request();
    const atLease = pause();
    a.core.on({ when: unit.leaseAcquire, before: atLease.wait });
    const aRun = a.update({ fields: { nickname: 'A' } });
    await atLease.arrived;
    await settle(await request().update({ fields: { name: 'B' } }));
    atLease.open();
    expect(await settle(await aRun)).toMatchObject({ phases: { core: 'applied', pii: 'applied' } });
    expect(record().display_name).toBe('B');
    expect(profile()['field.canonical.nickname']).toBeDefined();
    expect(profile()['field.canonical.name']).toBeDefined();
  });

  it('lets a suspension commit during the lease; the update goes on and keeps it', async () => {
    const r = request();
    const atCore = pause();
    r.core.on({ when: unit.core, before: atCore.wait });
    const running = r.update({ fields: { name: 'New' } });
    await atCore.arrived;
    const suspended = await transitionAccountLifecycleOnCore(
      { core: stores.core().adapter, authState: suspendFollower },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'suspended',
        status: 'suspended',
        operationId: 'op-suspend',
        requestedVersionMs: Date.now(),
        audit: { ...audit(), action: 'user.suspended' },
      }
    );
    expect(suspended.outcome).toBe('taken');
    // The suspension kept the lease in the text it wrote.
    expect(lease()).toBeDefined();
    atCore.open();
    expect(await settle(await running)).toMatchObject({
      phases: { core: 'applied', pii: 'applied' },
    });
    expect(account().lifecycle_state).toBe('suspended');
    expect(record().display_name).toBe('New');
    expect(lease()).toBeUndefined();
  });

  it('stops cleanly when the account is being deleted during the lease', async () => {
    const r = request();
    const atCore = pause();
    r.core.on({ when: unit.core, before: atCore.wait });
    const running = r.update({ fields: { name: 'New' } });
    await atCore.arrived;
    seedCore.db
      .prepare(`UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE user_id = ?`)
      .run(USER);
    atCore.open();
    expect(await settle(await running)).toMatchObject({
      phases: { core: 'not_applied', pii: 'not_attempted' },
      stopped: { reason: 'account_removed' },
    });
    expect(record().display_name).toBe('Old');
    expect(markers()).toBe(0);
    await expect(request().update({ fields: { name: 'New' } })).rejects.toBeInstanceOf(
      CanonicalAccountRemovedError
    );
  });

  describe('a runtime sync (SCIM, import, sign-in: never takes or reads the lease)', () => {
    it('keeps the lease through a writer that replaces the metadata (runtime sync)', async () => {
      const r = request();
      const atCore = pause();
      r.core.on({ when: unit.core, before: atCore.wait });
      const running = r.update({ fields: { name: 'New' } });
      await atCore.arrived;
      await runtimeSync().sync();
      expect(lease()).toBeDefined();
      atCore.open();
      expect(await settle(await running)).toMatchObject({
        phases: { core: 'applied', pii: 'applied', references: 'confirmed' },
      });
      expect(lease()).toBeUndefined();
    });

    it('never takes or reads the lease: not refused during an admin lease, the lease untouched', async () => {
      const r = request();
      const atRefs = pause();
      r.core.on({ when: unit.references, before: atRefs.wait });
      const running = r.update({ fields: { name: 'New' } });
      await atRefs.arrived;
      const held = lease();
      const s = runtimeSync();
      const leaseWrites: string[] = [];
      s.core.on({
        when: (statements) => {
          if (unit.leaseAcquire(statements)) leaseWrites.push('acquire');
          return false;
        },
      });
      await expect(s.sync()).resolves.toBeTruthy();
      expect(leaseWrites).toEqual([]);
      expect(lease()).toEqual(held);
      atRefs.open();
      // The admin update's references unit re-reads after the sync's reference write.
      expect(await settle(await running)).toMatchObject({
        phases: { core: 'applied', references: 'confirmed' },
      });
      expect(lease()).toBeUndefined();
    });

    it('lets two concurrent syncs of one account both succeed', async () => {
      const a = runtimeSync();
      const atSubject = pause();
      a.core.on({
        when: (statements) =>
          statements.some((statement) => /UPDATE identity_subjects/.test(statement.sql)),
        before: atSubject.wait,
      });
      const first = a.sync();
      await atSubject.arrived;
      expect(lease()).toBeUndefined();
      await expect(runtimeSync().sync()).resolves.toBeTruthy();
      atSubject.open();
      await expect(first).resolves.toBeTruthy();
      expect(lease()).toBeUndefined();
    });
  });

  it('re-reads when the reference keys change between its read and its unit (R2)', async () => {
    const r = request();
    r.core.on({
      when: unit.references,
      // Another writer's reference write (a key this update does not manage).
      before: async () => {
        seedCore.db
          .prepare(`UPDATE identity_accounts SET pii_field_keys_json = ? WHERE user_id = ?`)
          .run(JSON.stringify([...piiKeys(), 'address']), USER);
      },
    });
    expect(await settle(await r.update({ fields: { nickname: 'Nick' } }))).toMatchObject({
      phases: { core: 'applied', pii: 'applied', references: 'confirmed' },
    });
    expect(piiKeys()).toEqual(expect.arrayContaining(['address', 'nickname']));
  });

  describe('the copy step (F-A): after U2, under the lease', () => {
    const customFields = () =>
      (
        seedCore.db
          .prepare("SELECT custom_fields_json FROM identity_accounts WHERE id = 'account:user-1'")
          .get() as { custom_fields_json: string | null }
      ).custom_fields_json;
    const customAttributes = () =>
      (
        seedPii.db
          .prepare('SELECT custom_attributes_json FROM account_pii_records WHERE user_id = ?')
          .get(USER) as { custom_attributes_json: string | null }
      ).custom_attributes_json;
    /** The copies' two writes, fenced as customClaimCopyStep fences them. */
    const write = async (fence: Parameters<ExistingUserUpdateCopyStep>[0]) => {
      await mutateUserCustomFields({
        adapter: stores.core().adapter,
        tenantId: TENANT,
        userId: USER,
        set: { phone_copy: { value: 'copied', type: 'string' } },
        leaseFence: fence.ownsLease,
      });
      await mutateAccountPiiRecord(stores.pii().adapter, {
        tenantId: TENANT,
        userId: USER,
        setCustomAttributes: { phone_copy: 'copied' },
        expectedVersion: fence.piiVersion,
      });
    };

    it('runs once U2 applied, at the version U2 left; a verified phone stays verified', async () => {
      const order: string[] = [];
      const r = request();
      r.pii.on({ when: unit.piiWrite, after: () => void order.push('u2') });
      const result = await settle(
        await r.update(
          { phoneNumberVerified: true, fields: { phone_number: '+810000000002' } },
          undefined,
          async (fence) => {
            order.push('copies');
            expect(lease()).toBeDefined();
            expect(fence.ownsLease(account().metadata_json)).toBe(true);
            expect(fence.piiVersion).toBe(Number(record().version));
            await write(fence);
            return { status: 'applied', piiWritten: true };
          }
        )
      );
      expect(order).toEqual(['u2', 'copies']);
      expect(result).toMatchObject({
        phases: { core: 'applied', pii: 'applied', references: 'confirmed', copies: 'applied' },
      });
      expect(JSON.parse(customFields() ?? '{}')).toMatchObject({ phone_copy: { value: 'copied' } });
      expect(JSON.parse(customAttributes() ?? '{}')).toMatchObject({ phone_copy: 'copied' });
      // The verification is bound to the version the copy's write left (U2's plus one).
      expect(account().phone_number_verified).toBe(1);
      expect(contact('phone').verification_state).toBe('verified');
      expect(lease()).toBeUndefined();
    });

    it('writes nothing for an owner whose lease was taken over: copies failed', async () => {
      const before = { core: customFields(), pii: customAttributes() };
      const r = request();
      let refused: unknown[] = [];
      const result = await settle(
        await r.update({ fields: { name: 'New' } }, undefined, async (fence) => {
          // Another operation takes the lease over (its PII version bump first).
          seedPii.db
            .prepare('UPDATE account_pii_records SET version = version + 1 WHERE user_id = ?')
            .run(USER);
          seedCore.db
            .prepare("UPDATE identity_accounts SET metadata_json = ? WHERE id = 'account:user-1'")
            .run(
              JSON.stringify({
                profile_update_lease: { operation_id: 'taker', until_ms: Date.now() + 60_000 },
              })
            );
          refused = await Promise.all([
            mutateUserCustomFields({
              adapter: stores.core().adapter,
              tenantId: TENANT,
              userId: USER,
              set: { phone_copy: { value: 'copied', type: 'string' } },
              leaseFence: fence.ownsLease,
            }).catch((error: unknown) => error),
            mutateAccountPiiRecord(stores.pii().adapter, {
              tenantId: TENANT,
              userId: USER,
              setCustomAttributes: { phone_copy: 'copied' },
              expectedVersion: fence.piiVersion,
            }).catch((error: unknown) => error),
          ]);
          return { status: 'failed' };
        })
      );
      expect(refused[0]).toBeInstanceOf(CustomFieldWriteFencedError);
      expect(refused[1]).toBeInstanceOf(AccountPiiRecordVersionMissError);
      expect({ core: customFields(), pii: customAttributes() }).toEqual(before);
      expect(result).toMatchObject({ phases: { core: 'applied', copies: 'failed' } });
      expect(outcomes()[0]).toMatchObject({
        result: 'failure',
        metadata: expect.objectContaining({ error_code: 'user_update_partial' }) as unknown,
      });
    });

    it('records a failure when the step did not complete, though the rest did', async () => {
      const r = request();
      const result = await settle(
        await r.update({ fields: { name: 'New' } }, undefined, async () => ({ status: 'failed' }))
      );
      expect(result).toMatchObject({
        phases: { core: 'applied', pii: 'applied', references: 'confirmed', copies: 'failed' },
      });
      expect(outcomes()[0]).toMatchObject({
        result: 'failure',
        metadata: expect.objectContaining({ error_code: 'user_update_partial' }) as unknown,
      });
      expect(lease()).toBeUndefined();
    });

    /**
     * The real D1 adapter over a binding whose next statement (or batch) matching `match`
     * commits, then loses its acknowledgement (the adapter's own retry would re-run a single
     * statement it sent outside a no-retry batch).
     */
    const lossyAdapter = (connection: { db: unknown }, match: RegExp) => {
      const raw = d1Binding(connection.db as never) as {
        prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown> } };
      };
      let armed = true;
      const prepare = raw.prepare.bind(raw);
      raw.prepare = (sql: string) => {
        const statement = prepare(sql);
        const bind = statement.bind.bind(statement);
        statement.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          const run = bound.run.bind(bound);
          bound.run = async () => {
            const result = await run();
            if (armed && match.test(sql)) {
              armed = false;
              throw new Error('network_error');
            }
            return result;
          };
          return bound;
        };
        return statement;
      };
      // A batch through the binding loses it the same way.
      const rawBatch = (raw as unknown as { batch(statements: unknown[]): Promise<unknown> }).batch;
      (raw as unknown as { batch(statements: unknown[]): Promise<unknown> }).batch = async (
        statements: unknown[]
      ) => {
        const result = await rawBatch(statements);
        if (
          armed &&
          statements.some((statement) =>
            match.test(String(Reflect.get(statement as object, 'sql')))
          )
        ) {
          armed = false;
          throw new Error('network_error');
        }
        return result;
      };
      return ensureDatabaseAdapter(raw as never, 'test-lossy');
    };

    it('reports a lost acknowledgement of the fenced PII write as unknown, never a miss (G3)', async () => {
      const version = Number(record().version);
      const adapter = lossyAdapter(stores.pii(), /UPDATE account_pii_records/);
      await expect(
        mutateAccountPiiRecord(adapter, {
          tenantId: TENANT,
          userId: USER,
          setCustomAttributes: { phone_copy: 'copied' },
          expectedVersion: version,
        })
      ).rejects.not.toBeInstanceOf(AccountPiiRecordVersionMissError);
      // It did commit, once.
      expect(JSON.parse(customAttributes() ?? '{}')).toMatchObject({ phone_copy: 'copied' });
      expect(Number(record().version)).toBe(version + 1);
    });

    it('reports a lost acknowledgement of the fenced PII insert as unknown, never a miss (G3)', async () => {
      seedPii.db.prepare('DELETE FROM account_pii_records WHERE user_id = ?').run(USER);
      const adapter = lossyAdapter(stores.pii(), /INSERT INTO account_pii_records/);
      await expect(
        mutateAccountPiiRecord(adapter, {
          tenantId: TENANT,
          userId: USER,
          setCustomAttributes: { phone_copy: 'copied' },
          expectedVersion: 0,
        })
      ).rejects.not.toBeInstanceOf(AccountPiiRecordVersionMissError);
      expect(JSON.parse(customAttributes() ?? '{}')).toMatchObject({ phone_copy: 'copied' });
    });

    it('reports a lost acknowledgement of the fenced Core write as unknown, never re-written (G3)', async () => {
      // This request's lease (the fence reads it); an unpublished account (no webhook statement,
      // so the write is a lone statement).
      seedCore.db
        .prepare(
          `UPDATE identity_accounts SET metadata_json = ?, directory_publication_state = 'pending'
            WHERE id = 'account:user-1'`
        )
        .run(
          JSON.stringify({
            profile_update_lease: { operation_id: 'mine', until_ms: Date.now() + 60_000 },
          })
        );
      const adapter = lossyAdapter(
        stores.core(),
        /UPDATE identity_accounts\s+SET custom_fields_json/
      );
      await expect(
        mutateUserCustomFields({
          adapter,
          tenantId: TENANT,
          userId: USER,
          set: { phone_copy: { value: 'copied', type: 'string' } },
          leaseFence: (text) => text.includes('"mine"'),
        })
      ).rejects.toThrow('network_error');
      expect(JSON.parse(customFields() ?? '{}')).toMatchObject({ phone_copy: { value: 'copied' } });
    });

    it('keeps the lease when the step throws (not known): copies unknown', async () => {
      const r = request();
      const result = await settle(
        await r.update({ fields: { name: 'New' } }, undefined, async () => {
          throw new Error('network_error');
        })
      );
      expect(result).toMatchObject({
        phases: { core: 'applied', references: 'not_attempted', copies: 'unknown' },
      });
      expect(lease()).toBeDefined();
    });

    it('is not run when U2 missed: copies not_attempted', async () => {
      const r = request();
      r.pii.on({
        when: unit.piiWrite,
        before: () =>
          void seedPii.db
            .prepare('UPDATE account_pii_records SET version = version + 1 WHERE user_id = ?')
            .run(USER),
      });
      let ran = false;
      const result = await settle(
        await r.update({ fields: { name: 'New' } }, undefined, async () => {
          ran = true;
          return { status: 'applied', piiWritten: false };
        })
      );
      expect(ran).toBe(false);
      expect(result).toMatchObject({ phases: { pii: 'failed', copies: 'not_attempted' } });
    });
  });

  it('verifies only the phone its own write stored (R1)', async () => {
    const r = request();
    r.pii.on({
      when: unit.piiWrite,
      // Right after this request's write, another writer replaces the phone.
      after: () => {
        seedPii.db
          .prepare(
            'UPDATE account_pii_records SET phone_number = ?, version = version + 1 WHERE user_id = ?'
          )
          .run('+810000000003', USER);
      },
    });
    expect(
      await settle(
        await r.update({ phoneNumberVerified: true, fields: { phone_number: '+810000000002' } })
      )
    ).toMatchObject({ phases: { core: 'applied', pii: 'applied', references: 'confirmed' } });
    expect(record().phone_number).toBe('+810000000003');
    // The verification state found (unverified since U1) is left as it is.
    expect(account().phone_number_verified).toBe(0);
    expect(contact('phone').verification_state).toBe('unverified');
  });

  it('reports an unconfirmed references unit on a verification-only update (R3)', async () => {
    const r = request();
    r.core.on({ when: unit.references, mode: 'fail' });
    const result = await settle(await r.update({ emailVerified: false }));
    expect(result).toMatchObject({
      phases: { core: 'applied', pii: 'not_needed', references: 'unconfirmed' },
    });
    expect(outcomes()[0]).toMatchObject({
      result: 'failure',
      metadata: expect.objectContaining({
        error_code: 'user_update_references_unconfirmed',
      }) as unknown,
    });
  });

  it('finalises after a read error under the lease: U3 runs, the outcome is recorded (R4)', async () => {
    const r = request();
    r.core.on({
      when: unit.leaseAcquire,
      // The PII read under the lease fails once.
      after: () => void (r.pii.failReads.value = 1),
    });
    await expect(r.update({ fields: { name: 'New' } })).rejects.toThrow('read_failed');
    expect(lease()).toBeUndefined();
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toMatchObject({
      result: 'failure',
      metadata: expect.objectContaining({
        stop_reason: 'read_failed',
        phases: {
          core: 'not_applied',
          pii: 'not_attempted',
          references: 'confirmed',
          copies: 'not_needed',
        },
      }) as unknown,
    });
    expect(record().display_name).toBe('Old');
    // A later update is not refused.
    expect((await request().update({ fields: { name: 'New' } })).status).toBe('ran');
  });
});

/** A runtime sync (SCIM, import, sign-in) of the existing account, on its own connections. */
function runtimeSync() {
  const core = hooked(stores.core().adapter);
  const pii = hooked(stores.pii().adapter);
  return {
    core,
    pii,
    sync: (extra: Partial<Parameters<CanonicalRuntimeUserWriter['syncFromRuntimeUser']>[0]> = {}) =>
      new CanonicalRuntimeUserWriter(
        new CanonicalIdentityRepository(core.adapter, TENANT),
        pii.adapter
      ).syncFromRuntimeUser({
        userId: USER,
        tenantId: TENANT,
        active: true,
        keepExistingLifecycle: true,
        emailVerified: true,
        phoneNumberVerified: true,
        userType: 'end_user',
        externalId: 'ext-1',
        ...extra,
      }),
  };
}

/** A clock past every lease taken now. */
function later() {
  return Date.now() + PROFILE_UPDATE_LEASE_MS + 1_000;
}

const suspendFollower = {
  async adopt(input: { lifecycle: string; versionMs: number; operationId: string | null }) {
    return {
      state: {
        revokedAfterMs: input.versionMs,
        lastLoginAtMs: null,
        lifecycle: input.lifecycle,
        lifecycleVersionMs: input.versionMs,
        lifecycleOperationId: input.operationId,
      },
      endedSessionIds: [],
    };
  },
} as unknown as Parameters<typeof transitionAccountLifecycleOnCore>[0]['authState'];
