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
import type { Env } from '@authrim/ar-lib-core';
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
}));

vi.mock('../account-lifecycle-audit', async () =>
  (await import('./helpers/test-lifecycle-audit')).lifecycleAuditModuleMock()
);
vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: harness.audit }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: () => TENANT,
    invalidateUserCache: vi.fn(async () => {}),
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

import { adminUserUpdateHandler } from '../admin-users';

/** A D1 binding with sessions, as Workers binds one (a session reads the same database). */
function boundD1(db: Parameters<typeof d1OverSqlite>[0]) {
  const binding = d1OverSqlite(db) as unknown as Record<string, unknown>;
  return Object.assign(binding, { withSession: () => binding });
}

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

  // A tripwire, not a wanted behaviour: the update still writes the lifecycle (a suspended or
  // locked account becomes `deprovisioned`, outside AccountLifecycleService). The update's own
  // method (spec S6 PR 3 §2.1, F1) never writes it; this then passes, and `.fails` goes.
  it.fails('keeps a suspended account suspended (F1)', async () => {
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

  it('answers not found for an unknown account', async () => {
    expect((await update('user-missing', { name: 'Renamed' })).status).toBe(404);
  });
});
