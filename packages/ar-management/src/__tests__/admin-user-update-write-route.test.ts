/**
 * PUT /api/admin/users/:id on Cloudflare finds a non-active account (suspended, locked) through
 * the admin write route (admin-account-write-sources.ts), over the real Core and PII schemas
 * (account-deletion-fixture, D1 over SQLite): the ordinary route refuses the account as Lookup's
 * destination check does (`account_inactive`), then the real cross-shard admin view reads the
 * tenant's stores (the registry's assignment) and the account's signed creation row, and the
 * handler writes to the stores that route names. An account being deleted or deleted is never
 * written: not found. The AWS side of the same route is covered through the real AWS routing in
 * ar-runtime-aws (admin-account-write-sources.integration.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { encodeCanonicalSensitiveValueRef, type Env } from '@authrim/ar-lib-core';
import {
  deletionFixture,
  ROUTE,
  TENANT,
  type DeletionFixture,
} from './helpers/account-deletion-fixture';
import { d1OverSqlite } from './helpers/d1-over-sqlite';

const harness = vi.hoisted(() => ({
  fixture: null as unknown as DeletionFixture,
  /** The ordinary route's resolutions, by account. */
  routed: [] as string[],
  audit: vi.fn(),
  /** Runs when an intent (`<action>.requested`) is committed; a throw fails that commit. */
  onIntent: null as null | ((action: string) => void),
  /** Fails the lifecycle follow-up after the update (syncUserLifecycleState). */
  lifecycleSyncFails: false,
}));

vi.mock('../account-lifecycle-audit', async () => {
  const { testLifecycleAudit } = await import('./helpers/test-lifecycle-audit');
  const withIntentHook = (action: Parameters<typeof testLifecycleAudit>[0]) => {
    const audit = testLifecycleAudit(action);
    const commit = audit.store.commit.bind(audit.store);
    audit.store.commit = async (row) => {
      if (String(row.action).endsWith('.requested')) harness.onIntent?.(String(row.action));
      return commit(row);
    };
    return audit;
  };
  return {
    accountLifecycleAuditFromContext: async (
      _c: unknown,
      action: Parameters<typeof testLifecycleAudit>[0]
    ) => withIntentHook(action),
    accountLifecycleAuditFromJob: (
      _env: unknown,
      action: Parameters<typeof testLifecycleAudit>[0]
    ) => withIntentHook(action),
  };
});
vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: harness.audit }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: () => TENANT,
    invalidateUserCache: vi.fn(async () => {}),
    syncUserLifecycleState: async (
      ...args: Parameters<typeof actual.syncUserLifecycleState>
    ): ReturnType<typeof actual.syncUserLifecycleState> => {
      if (harness.lifecycleSyncFails) throw new Error('account_lifecycle_audit_unavailable');
      return actual.syncUserLifecycleState(...args);
    },
    publishEvent: vi.fn(async () => {}),
    // The ordinary route (Lookup, then Core's destination check): active accounts only, refusing
    // any other with the error the destination check raises.
    resolveCustomClaimRuntimeSourcesFromEnv: async (
      _env: unknown,
      _tenantId: string,
      options: { accountId?: string } = {}
    ) => {
      const { core, pii, metadata } = harness.fixture;
      if (!options.accountId) return { schemaDb: metadata.adapter, nonPiiDb: null, piiDb: null };
      harness.routed.push(options.accountId);
      const row = core.db
        .prepare('SELECT lifecycle_state FROM identity_accounts WHERE user_id = ?')
        .get(options.accountId) as { lifecycle_state: string } | undefined;
      if (!row) throw new Error('account_data_route_not_found');
      if (row.lifecycle_state !== 'active')
        throw new Error('lookup_destination_revalidation_failed', { cause: 'account_inactive' });
      return { schemaDb: metadata.adapter, nonPiiDb: core.adapter, piiDb: pii.adapter };
    },
    // The tenant's account stores as the registry assigns them (the route's shards).
    resolveTenantAssignedDatabaseSourcesFromRegistry: async (
      env: Record<string, unknown>,
      input: { dataRole: string }
    ) =>
      ROUTE.targets
        .filter((target) => target.dataRole === input.dataRole)
        .map((target) => ({
          tenantId: TENANT,
          dataRole: target.dataRole,
          shardId: target.shardId,
          bindingRef: target.bindingRef,
          residencyPartition: target.residencyPartition,
          bindingRouteGeneration: target.requiredBindingRouteGeneration,
          source: env[target.bindingRef],
        })),
  };
});

import { adminUserUpdateHandler, copiedCanonicalProfile } from '../admin-users';
import { canonicalProfileValues, PROFILE_STRING_FIELDS } from '../admin-user-profile';

/**
 * A hook on the next batch through a route's binding whose statements match: `before` runs first;
 * `lose_ack` commits the batch, then throws (the acknowledgement lost).
 */
const batchHooks: Array<{
  match: RegExp;
  before?: () => void;
  /** Runs after the batch committed (before its acknowledgement). */
  after?: () => void;
  mode?: 'lose_ack' | 'fail';
}> = [];

/** A D1 binding with sessions, as Workers binds one (a session reads the same database). */
function boundD1(db: Parameters<typeof d1OverSqlite>[0]) {
  const binding = d1OverSqlite(db) as unknown as Record<string, unknown>;
  const batch = binding.batch as (statements: unknown[]) => Promise<unknown>;
  binding.batch = async (statements: Array<{ sql?: string }>) => {
    const index = batchHooks.findIndex((hook) =>
      statements.some((statement) => hook.match.test(String(Reflect.get(statement, 'sql'))))
    );
    if (index < 0) return batch(statements);
    const [hook] = batchHooks.splice(index, 1);
    hook.before?.();
    if (hook.mode === 'fail') throw new Error('network_error');
    const result = await batch(statements);
    hook.after?.();
    if (hook.mode === 'lose_ack') throw new Error('network_error');
    return result;
  };
  // A single statement run outside a batch (`execute`) meets the same hooks.
  const prepare = binding.prepare as (sql: string) => object;
  const hooked = (statement: object, sql: string): object =>
    new Proxy(statement, {
      get(target, property) {
        if (property === 'bind')
          return (...values: unknown[]) =>
            hooked(
              (Reflect.get(target, 'bind') as (...v: unknown[]) => object).apply(target, values),
              sql
            );
        if (property === 'run')
          return async () => {
            const run = () => (Reflect.get(target, 'run') as () => Promise<unknown>).call(target);
            const index = batchHooks.findIndex((hook) => hook.match.test(sql));
            if (index < 0) return run();
            const [hook] = batchHooks.splice(index, 1);
            hook.before?.();
            if (hook.mode === 'fail') throw new Error('network_error');
            const result = await run();
            if (hook.mode === 'lose_ack') throw new Error('network_error');
            return result;
          };
        const value = Reflect.get(target, property) as unknown;
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
  binding.prepare = (sql: string) => hooked(prepare(sql), sql);
  return Object.assign(binding, { withSession: () => binding });
}

const PII_WRITE = /UPDATE account_pii_records\s+SET email = \?/;

let fixture: DeletionFixture;
let app: Hono<{ Bindings: Env }>;
let env: Env;

function pii(userId: string) {
  return fixture.pii.db
    .prepare('SELECT display_name FROM account_pii_records WHERE user_id = ?')
    .get(userId) as { display_name: string } | undefined;
}

async function update(userId: string, body: Record<string, unknown>) {
  const response = await app.request(
    `https://admin.example.test/api/admin/users/${userId}`,
    { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    env
  );
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

async function seed(userId: string, lifecycle: string) {
  await fixture.seedAccount(userId);
  fixture.seedPersonalData(userId, { email: `${userId}@example.com` });
  fixture.core.db
    .prepare('UPDATE identity_accounts SET lifecycle_state = ? WHERE user_id = ?')
    .run(lifecycle, userId);
}

beforeEach(() => {
  fixture = deletionFixture();
  harness.fixture = fixture;
  harness.routed = [];
  harness.audit.mockReset();
  harness.onIntent = null;
  harness.lifecycleSyncFails = false;
  batchHooks.length = 0;
  env = {
    // Present as on Workers (the search checks them first); an account id search reads the
    // tenant's shards, not the signed Lookup registry.
    AUTHRIM_ENVIRONMENT_NAME: 'test',
    TENANT_RUNTIME_REGISTRY: {},
    TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
    // The bindings the route names, as Workers has them (the Workers account store resolver).
    [ROUTE.targets[0].bindingRef]: boundD1(fixture.core.db),
    [ROUTE.targets[1].bindingRef]: boundD1(fixture.pii.db),
    SESSION_REVOCATION_STORE: {
      idFromName: (name: string) => name,
      get: () => ({
        getAccountStateRpc: async () => ({ lifecycle: 'active' }),
        setAccountLifecycleRpc: async () => ({ lifecycle: 'active' }),
        adoptCoreLifecycleRpc: async (...args: unknown[]) => ({
          state: { lifecycle: args[3], revokedAfterMs: args[3] === 'active' ? null : args[4] },
          endedSessions: [],
          changed: false,
        }),
      }),
    },
  } as unknown as Env;
  app = new Hono<{ Bindings: Env }>();
  app.put('/api/admin/users/:id', adminUserUpdateHandler);
});
afterEach(() => fixture.close());

describe('PUT /api/admin/users/:id through the admin write route', () => {
  it.each(['suspended', 'locked'])(
    'updates a %s account in the stores its route names',
    async (lifecycle) => {
      await seed('user-a', lifecycle);
      const { status } = await update('user-a', { name: 'Renamed' });
      expect(status).toBe(200);
      expect(harness.routed).toEqual(['user-a']);
      expect(pii('user-a')?.display_name).toBe('Renamed');
    }
  );

  // F1: the update's own method (spec S6 PR 3 §2.1) never writes the lifecycle (it used to turn
  // a suspended or locked account `deprovisioned`, outside AccountLifecycleService).
  it('keeps a suspended account suspended (F1)', async () => {
    await seed('user-a', 'suspended');
    expect((await update('user-a', { name: 'Renamed' })).status).toBe(200);
    expect(fixture.core.db.prepare('SELECT lifecycle_state FROM identity_accounts').get()).toEqual({
      lifecycle_state: 'suspended',
    });
  });

  it('updates an active account through the ordinary route, as before', async () => {
    await seed('user-a', 'active');
    expect((await update('user-a', { name: 'Renamed' })).status).toBe(200);
    expect(pii('user-a')?.display_name).toBe('Renamed');
  });

  it.each(['deleting', 'deleted'])(
    'answers not found for a %s account and writes nothing',
    async (lifecycle) => {
      await seed('user-a', lifecycle);
      const { status, body } = await update('user-a', { name: 'Renamed' });
      expect(status).toBe(404);
      expect(body.error).toBe('not_found');
      expect(pii('user-a')?.display_name).toBe('Person A');
      expect(harness.audit).not.toHaveBeenCalled();
    }
  );

  describe('answers by the data (spec S6 PR 3 §2.3)', () => {
    const lease = () =>
      (
        JSON.parse(
          (
            fixture.core.db.prepare('SELECT metadata_json FROM identity_accounts').get() as {
              metadata_json: string | null;
            }
          ).metadata_json ?? '{}'
        ) as { profile_update_lease?: unknown }
      ).profile_update_lease;

    it('refuses an update while another holds the lease, writing nothing', async () => {
      await seed('user-a', 'suspended');
      fixture.core.db.prepare('UPDATE identity_accounts SET metadata_json = ?').run(
        JSON.stringify({
          profile_update_lease: { operation_id: 'other', until_ms: Date.now() + 30_000 },
        })
      );
      const response = await app.request(
        'https://admin.example.test/api/admin/users/user-a',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Renamed' }),
        },
        env
      );
      expect(response.status).toBe(409);
      expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
      expect(await response.json()).toMatchObject({
        error: 'user_update_in_progress',
        retry_after: expect.any(Number) as unknown,
      });
      expect(pii('user-a')?.display_name).toBe('Person A');
      expect(harness.audit).not.toHaveBeenCalled();
    });

    it('answers 503 pending, lease kept, when the PII write is unknown', async () => {
      await seed('user-a', 'suspended');
      batchHooks.push({ match: PII_WRITE, mode: 'lose_ack' });
      const { status, body } = await update('user-a', { name: 'Renamed' });
      expect(status).toBe(503);
      expect(body).toMatchObject({
        error: 'user_update_outcome_pending',
        operation_id: expect.any(String) as unknown,
        phases: { core: 'applied', pii: 'unknown' },
        group_boundary: 'failed',
      });
      expect(lease()).toBeDefined();
    });

    it('answers 500 partial with the fields to re-send when the PII write missed', async () => {
      await seed('user-a', 'suspended');
      batchHooks.push({
        match: PII_WRITE,
        before: () =>
          fixture.pii.db.prepare('UPDATE account_pii_records SET version = version + 1').run(),
      });
      const { status, body } = await update('user-a', { name: 'Renamed', nickname: 'Nick' });
      expect(status).toBe(500);
      expect(body).toMatchObject({
        error: 'user_update_partial',
        phases: { core: 'applied', pii: 'failed' },
        resend_fields: ['name', 'nickname'],
      });
      expect(pii('user-a')?.display_name).toBe('Person A');
      expect(lease()).toBeUndefined();
      // The user's history says it failed; names only.
      expect(harness.audit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.updated', result: 'failure' })
      );
      expect(JSON.stringify(harness.audit.mock.calls)).not.toContain('Renamed');
    });

    it('answers 500 when the references unit of a verification-only update is not confirmed', async () => {
      await seed('user-a', 'suspended');
      // U3's batch (the lease removed with the references) never commits.
      batchHooks.push({ match: /metadata_json = \?, updated_at = CASE/, mode: 'fail' });
      const { status, body } = await update('user-a', { email_verified: false });
      expect(status).toBe(500);
      expect(body).toMatchObject({
        error: 'user_update_references_unconfirmed',
        phases: { core: 'applied', pii: 'not_needed', references: 'unconfirmed' },
        group_boundary: 'failed',
      });
      expect(harness.audit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.updated', result: 'failure' })
      );
    });

    it('answers 200 by the data when the steps after the commit fail', async () => {
      await seed('user-a', 'suspended');
      harness.audit.mockRejectedValue(new Error('history_unavailable'));
      const core = await import('@authrim/ar-lib-core');
      vi.mocked(core.invalidateUserCache).mockRejectedValueOnce(new Error('kv_unavailable'));
      vi.mocked(core.publishEvent).mockRejectedValueOnce(new Error('queue_unavailable'));
      const { status } = await update('user-a', { name: 'Renamed' });
      expect(status).toBe(200);
      expect(pii('user-a')?.display_name).toBe('Renamed');
      expect(harness.audit).toHaveBeenCalled();
    });
  });

  // F-A: the schema-managed copies of the built-in values (seeded for every tenant) are written
  // by the update itself, after its intent and under its lease, never before.
  describe('the schema-managed copies (the copy step)', () => {
    /** The tenant's built-in schema rows, as every tenant starts with them. */
    function seedBuiltInSchemas() {
      fixture.metadata.db
        .prepare("UPDATE custom_claim_schemas SET tenant_id = ? WHERE tenant_id = 'default'")
        .run(TENANT);
    }
    const copies = () => ({
      core: (
        fixture.core.db.prepare('SELECT custom_fields_json FROM identity_accounts').get() as {
          custom_fields_json: string | null;
        }
      ).custom_fields_json,
      pii: (
        fixture.pii.db.prepare('SELECT custom_attributes_json FROM account_pii_records').get() as {
          custom_attributes_json: string | null;
        }
      ).custom_attributes_json,
    });
    const lease = () =>
      (
        JSON.parse(
          (
            fixture.core.db.prepare('SELECT metadata_json FROM identity_accounts').get() as {
              metadata_json: string | null;
            }
          ).metadata_json ?? '{}'
        ) as { profile_update_lease?: unknown }
      ).profile_update_lease;
    /** The copy step's PII write (mutateAccountPiiRecord's compare-and-set). */
    const COPY_PII_WRITE = /UPDATE account_pii_records\s+SET subject_id = \?/;

    beforeEach(async () => {
      seedBuiltInSchemas();
      // Through the write route, whose bindings carry the statement hooks.
      await seed('user-a', 'suspended');
    });

    it('writes them after the intent, under the lease: phases.copies applied', async () => {
      const { status } = await update('user-a', { name: 'Renamed', email_verified: false });
      expect(status).toBe(200);
      expect(JSON.parse(copies().pii ?? '{}')).toMatchObject({ display_name: 'Renamed' });
      expect(JSON.parse(copies().core ?? '{}')).toMatchObject({
        email_verified: { value: 'false' },
      });
      expect(lease()).toBeUndefined();
      expect(harness.audit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.updated',
          result: 'success',
          metadata: expect.objectContaining({
            phases: expect.objectContaining({ copies: 'applied' }) as unknown,
          }) as unknown,
        })
      );
    });

    it('copies the stored profile, not the read before the lease: another update meanwhile (G1)', async () => {
      // B reads the profile (name "Person A") and builds its request; then A changes the name
      // (record and copies) and completes, on its own connection, before B takes the lease.
      harness.onIntent = () => {
        fixture.pii.db
          .prepare(
            `UPDATE account_pii_records SET display_name = 'New', custom_attributes_json = ?,
                    version = version + 1`
          )
          .run(JSON.stringify({ x: 1, display_name: 'New' }));
      };
      const { status } = await update('user-a', { nickname: 'nick' });
      expect(status).toBe(200);
      // B's copy is the stored name (A's), never the one B read before its lease.
      expect(pii('user-a')?.display_name).toBe('New');
      expect(JSON.parse(copies().pii ?? '{}')).toMatchObject({ display_name: 'New' });
    });

    it('writes no copy from a record another writer changed after U2: copies failed', async () => {
      const before = copies();
      batchHooks.push({
        match: PII_WRITE,
        // A writer outside the lease (a sign-in sync) changes the record right after U2.
        after: () =>
          fixture.pii.db
            .prepare(
              "UPDATE account_pii_records SET preferred_username = 'synced', version = version + 1"
            )
            .run(),
      });
      const { status, body } = await update('user-a', { name: 'Renamed', email_verified: false });
      expect(status).toBe(500);
      expect(body).toMatchObject({ error: 'user_update_partial', phases: { copies: 'failed' } });
      // Neither copy written (the Core one included): they would mix two versions of the record.
      expect(copies()).toEqual(before);
    });

    it('answers the lifecycle follow-up apart: the update stays applied and recorded (G2)', async () => {
      const core = await import('@authrim/ar-lib-core');
      vi.mocked(core.invalidateUserCache).mockClear();
      harness.lifecycleSyncFails = true;
      const { status, body } = await update('user-a', { name: 'Renamed' });
      expect(status).toBe(500);
      expect(body).toMatchObject({
        error: 'user_update_lifecycle_unconfirmed',
        operation_id: expect.any(String) as unknown,
        phases: { core: 'applied', pii: 'applied', references: 'confirmed', copies: 'applied' },
        lifecycle_follow_up: 'unconfirmed',
      });
      // The update applied: its value stored, its lease released, its caches dropped, its
      // history recorded as a success.
      expect(pii('user-a')?.display_name).toBe('Renamed');
      expect(lease()).toBeUndefined();
      expect(vi.mocked(core.invalidateUserCache)).toHaveBeenCalled();
      expect(harness.audit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.updated', result: 'success' })
      );
    });

    /** A tenant schema row for a canonical key (cloned from a seeded built-in of its kind). */
    function addSchema(fieldKey: string, like: 'email_verified' | 'display_name') {
      const row = fixture.metadata.db
        .prepare('SELECT * FROM custom_claim_schemas WHERE tenant_id = ? AND field_key = ?')
        .get(TENANT, like) as Record<string, unknown>;
      const next = {
        ...row,
        id: `test:${fieldKey}`,
        field_key: fieldKey,
        active_field_key: fieldKey,
      };
      const columns = Object.keys(next);
      fixture.metadata.db
        .prepare(
          `INSERT INTO custom_claim_schemas (${columns.join(', ')})
           VALUES (${columns.map(() => '?').join(', ')})`
        )
        .run(...(Object.values(next) as never[]));
    }
    const flags = () =>
      fixture.core.db
        .prepare('SELECT email_verified, phone_number_verified FROM identity_accounts')
        .get() as { email_verified: number; phone_number_verified: number };
    const copiedFlags = () => {
      const core = JSON.parse(copies().core ?? '{}') as Record<string, { value?: string }>;
      return {
        email_verified: core.email_verified?.value,
        phone_number_verified: core.phone_number_verified?.value,
      };
    };

    it.each([
      [
        'a changed phone, verified',
        { phone_number: '+810000000011', phone_number_verified: true },
        1,
        'true',
      ],
      ['the phone verified only', { phone_number_verified: true }, 1, 'true'],
      ['a changed phone, not verified', { phone_number: '+810000000012' }, 0, 'false'],
      ['the phone unverified only', { phone_number_verified: false }, 0, 'false'],
    ] as const)('copies the final phone flag (H1): %s', async (_name, body, canonical, copied) => {
      addSchema('phone_number_verified', 'email_verified');
      // Start verified, on a stored phone.
      fixture.pii.db.prepare("UPDATE account_pii_records SET phone_number = '+810000000010'").run();
      fixture.core.db.prepare('UPDATE identity_accounts SET phone_number_verified = 1').run();
      const { status } = await update('user-a', body);
      expect(status).toBe(200);
      expect(flags().phone_number_verified).toBe(canonical);
      expect(copiedFlags().phone_number_verified).toBe(copied);
    });

    it.each([
      ['verified', true, 1, 'true'],
      ['unverified', false, 0, 'false'],
    ] as const)('copies the final email flag (H1): %s', async (_name, value, canonical, copied) => {
      addEmailContact(value ? 'unverified' : 'verified');
      const { status } = await update('user-a', { email_verified: value });
      expect(status).toBe(200);
      expect(flags().email_verified).toBe(canonical);
      expect(copiedFlags().email_verified).toBe(copied);
    });

    it('reports the copies failed when U3 does not verify the phone the copy said verified (H1)', async () => {
      addSchema('phone_number_verified', 'email_verified');
      batchHooks.push({
        // The copy's last write (its PII compare-and-set, after its Core write).
        match: COPY_PII_WRITE,
        // Another writer moves the record after the copy, before U3.
        after: () =>
          fixture.pii.db.prepare('UPDATE account_pii_records SET version = version + 1').run(),
      });
      const { status, body } = await update('user-a', {
        phone_number: '+810000000013',
        phone_number_verified: true,
      });
      expect(status).toBe(500);
      expect(body).toMatchObject({
        error: 'user_update_partial',
        phases: { core: 'applied', references: 'confirmed', copies: 'failed' },
      });
      expect(flags().phone_number_verified).toBe(0);
    });

    /** The account's email contact (the projection's source of the email and its flag). */
    function addEmailContact(state: 'verified' | 'unverified') {
      const subject = fixture.core.db.prepare('SELECT id FROM identity_subjects').get() as {
        id: string;
      };
      fixture.core.db
        .prepare(
          `INSERT INTO contact_points (
             id, tenant_id, subject_id, account_id, contact_type, purpose, normalized_hash,
             value_storage_ref, display_label, is_primary, verification_state, lifecycle_state,
             created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, 'account:user-a', 'email', 'primary', 'email-hash', ?, NULL, 1, ?,
                   'active', 1, 1, NULL)`
        )
        .run(
          'contact:user-a:email',
          TENANT,
          subject.id,
          encodeCanonicalSensitiveValueRef({ tenantId: TENANT, userId: 'user-a', field: 'email' }),
          state
        );
    }

    /** The subject's address entry: a reference to the record's address document. */
    function referenceAddress() {
      const subject = fixture.core.db
        .prepare('SELECT id, profile_json FROM identity_subjects')
        .get() as { id: string; profile_json: string | null };
      fixture.core.db.prepare('UPDATE identity_subjects SET profile_json = ? WHERE id = ?').run(
        JSON.stringify({
          ...(JSON.parse(subject.profile_json ?? '{}') as object),
          'field.canonical.address': {
            $ref: encodeCanonicalSensitiveValueRef({
              tenantId: TENANT,
              userId: 'user-a',
              field: 'address_json',
            }),
          },
        }),
        subject.id
      );
    }

    describe('address copies (H2)', () => {
      beforeEach(() => {
        addSchema('address_country', 'display_name');
        addSchema('address_formatted', 'display_name');
      });
      const storeAddress = (address: Record<string, string>) => {
        referenceAddress();
        const row = fixture.pii.db.prepare('SELECT claims_json FROM account_pii_records').get() as {
          claims_json: string | null;
        };
        fixture.pii.db
          .prepare(
            'UPDATE account_pii_records SET claims_json = ?, custom_attributes_json = ?, version = version + 1'
          )
          .run(
            JSON.stringify({
              ...(JSON.parse(row.claims_json ?? '{}') as object),
              address_json: JSON.stringify(address),
            }),
            JSON.stringify({ x: 1, address_country: 'JP', address_formatted: 'Old street' })
          );
      };

      it('keeps the address copies on an unrelated update', async () => {
        storeAddress({ country: 'JP', formatted: 'Old street' });
        const { status } = await update('user-a', { name: 'Renamed' });
        expect(status).toBe(200);
        expect(JSON.parse(copies().pii ?? '{}')).toMatchObject({
          address_country: 'JP',
          address_formatted: 'Old street',
          display_name: 'Renamed',
        });
      });

      it('follows a changed stored address', async () => {
        // The address changed in the record (its copies still the old ones).
        storeAddress({ country: 'US', formatted: 'New street' });
        const { status } = await update('user-a', { name: 'Renamed' });
        expect(status).toBe(200);
        expect(JSON.parse(copies().pii ?? '{}')).toMatchObject({
          address_country: 'US',
          address_formatted: 'New street',
        });
      });
    });

    it("derives every built-in key as develop's handler did for the same stored state (H2)", async () => {
      // A fully populated record and flags.
      fixture.pii.db
        .prepare(
          `UPDATE account_pii_records SET phone_number = '+810000000020',
                  preferred_username = 'full', display_name = 'Full Name', claims_json = ?,
                  version = version + 1`
        )
        .run(
          JSON.stringify({
            given_name: 'Given',
            family_name: 'Family',
            middle_name: 'Middle',
            nickname: 'Nick',
            profile: 'https://example.test/p',
            picture: 'https://example.test/pic.png',
            website: 'https://example.test',
            gender: 'other',
            birthdate: '2000-01-02',
            zoneinfo: 'Asia/Tokyo',
            locale: 'ja-JP',
            address_json: JSON.stringify({
              formatted: 'F',
              street_address: 'S',
              locality: 'L',
              region: 'R',
              postal_code: 'P',
              country: 'C',
            }),
          })
        );
      fixture.core.db
        .prepare('UPDATE identity_accounts SET email_verified = 1, phone_number_verified = 1')
        .run();
      referenceAddress();
      // A first update publishes the references (the phone contact among them).
      expect((await update('user-a', { email_verified: true })).status).toBe(200);
      addEmailContact('verified');
      // Its answer is develop's formatCanonicalAdminUser of the stored state.
      const { status, body } = await update('user-a', { email_verified: true });
      expect(status).toBe(200);
      const developUser = body.user as Record<string, unknown>;
      const record = fixture.pii.db.prepare('SELECT version FROM account_pii_records').get() as {
        version: number;
      };
      const keys = [
        ...PROFILE_STRING_FIELDS,
        'email_verified',
        'phone_number_verified',
        'display_name',
        'picture_url',
      ];
      const schemas = keys.map((field_key) => ({ field_key })) as unknown as Parameters<
        typeof canonicalProfileValues
      >[0];
      const stored = await copiedCanonicalProfile(fixture.core.adapter, fixture.pii.adapter, {
        tenantId: TENANT,
        userId: 'user-a',
        piiVersion: Number(record.version),
        verifyPhone: null,
      });
      const ours = canonicalProfileValues(schemas, stored ?? {}, {});
      const develop = canonicalProfileValues(schemas, developUser, {});
      for (const key of keys) expect([key, ours[key]]).toEqual([key, develop[key]]);
      // Populated: not a comparison of nulls.
      expect(develop).toMatchObject({
        address_country: 'C',
        address_formatted: 'F',
        email: 'user-a@example.com',
        email_verified: true,
        phone_number: '+810000000020',
        phone_number_verified: true,
        locale: 'ja-JP',
        name: 'Full Name',
      });
    });

    it('writes no copy when the intent cannot be recorded (503, nothing changed)', async () => {
      const before = copies();
      harness.onIntent = () => {
        throw new Error('account_lifecycle_audit_unavailable');
      };
      const { status, body } = await update('user-a', { name: 'Renamed', email_verified: false });
      expect(status).toBe(503);
      expect(body.error).toBe('account_lifecycle_audit_unavailable');
      expect(copies()).toEqual(before);
      expect(pii('user-a')?.display_name).toBe('Person A');
    });

    it('writes no copy when another update takes the lease after the check (409)', async () => {
      const before = copies();
      // Another operation's lease lands between the handler's check and this update's lease.
      harness.onIntent = () =>
        fixture.core.db.prepare('UPDATE identity_accounts SET metadata_json = ?').run(
          JSON.stringify({
            profile_update_lease: { operation_id: 'other', until_ms: Date.now() + 30_000 },
          })
        );
      const { status, body } = await update('user-a', { name: 'Renamed', email_verified: false });
      expect(status).toBe(409);
      expect(body.error).toBe('user_update_in_progress');
      expect(copies()).toEqual(before);
      expect(pii('user-a')?.display_name).toBe('Person A');
    });

    it('answers 500 partial with truthful phases when the copy misses after U1 and U2', async () => {
      // Another write of the PII record lands just before the copy's compare-and-set.
      batchHooks.push({
        match: COPY_PII_WRITE,
        before: () =>
          fixture.pii.db.prepare('UPDATE account_pii_records SET version = version + 1').run(),
      });
      const { status, body } = await update('user-a', { name: 'Renamed' });
      expect(status).toBe(500);
      expect(body).toMatchObject({
        error: 'user_update_partial',
        phases: { core: 'applied', pii: 'applied', references: 'confirmed', copies: 'failed' },
      });
      // The update's own value is stored; its copy is not; the lease is released.
      expect(pii('user-a')?.display_name).toBe('Renamed');
      expect(JSON.parse(copies().pii ?? '{}')).not.toMatchObject({ display_name: 'Renamed' });
      expect(lease()).toBeUndefined();
      expect(harness.audit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.updated', result: 'failure' })
      );
    });

    it('answers 503 pending, lease kept, when the copy write is not acknowledged', async () => {
      batchHooks.push({ match: COPY_PII_WRITE, mode: 'lose_ack' });
      const { status, body } = await update('user-a', { name: 'Renamed' });
      expect(status).toBe(503);
      expect(body).toMatchObject({
        error: 'user_update_outcome_pending',
        phases: { core: 'applied', copies: 'unknown', references: 'not_attempted' },
      });
      expect(lease()).toBeDefined();
      // It did commit: a lost acknowledgement is never replayed into a reported miss (G3).
      expect(JSON.parse(copies().pii ?? '{}')).toMatchObject({ display_name: 'Renamed' });
    });

    it("answers 503 pending when the Core copy's acknowledgement is lost, never a miss", async () => {
      batchHooks.push({
        match: /UPDATE identity_accounts\s+SET custom_fields_json = \?/,
        mode: 'lose_ack',
      });
      const { status, body } = await update('user-a', { email_verified: false });
      expect(status).toBe(503);
      expect(body).toMatchObject({
        error: 'user_update_outcome_pending',
        phases: { core: 'applied', copies: 'unknown' },
      });
      expect(JSON.parse(copies().core ?? '{}')).toMatchObject({
        email_verified: { value: 'false' },
      });
      expect(lease()).toBeDefined();
    });
  });

  it('answers not found for an unknown account', async () => {
    expect((await update('user-missing', { name: 'Renamed' })).status).toBe(404);
  });
});
