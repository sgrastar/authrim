// The admin write route of PUT /api/admin/users/:id (ar-management admin-account-write-sources.ts)
// through the REAL AWS routing of a fresh environment that writes users: the data ports over the
// live Lookup membership reader (the ordinary route, active accounts only) and the single-store
// account resolver (ACCOUNT_STORES) the admin view searches through, over SQLite stand-ins for the
// Core, PII and Lookup connections migrated from their current streams. Nothing is injected
// between the route and the stores: each account is seeded as its creation leaves it (Core row,
// signed creation outbox row, Lookup rows, PII record).
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  resolveCustomClaimRuntimeSourcesFromEnv,
  type AccountDirectoryPublication,
  type Env,
} from '@authrim/ar-lib-core';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { buildInitialAccountDirectoryPublication } from '../../../ar-management/src/account-directory-producer';
import { resolveAdminAccountWriteSources } from '../../../ar-management/src/admin-account-write-sources';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSingleStoreAccountAllocation } from '../control/local-account-allocation';
import { createAwsLiveLookupMembershipReader, createAwsRuntimeDataPorts } from '../data-runtime';
import {
  AWS_ACCOUNT_CORE_STORE,
  AWS_ACCOUNT_PII_STORE,
  createAwsSingleStoreAccountResolver,
} from './admin-account-stores';
import { createAwsLookupHmacKeyProvider } from './admin-lookup-keys';

const REPO_ROOT = resolve(__dirname, '../../../..');
const TENANT = 'default';
const KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };

function migrated(family: 'core' | 'pii' | 'lookup') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  // The D1 streams' triggers are not part of what is checked here; the PostgreSQL streams have none.
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  return db;
}

function environment() {
  const dbs = { core: migrated('core'), pii: migrated('pii'), lookup: migrated('lookup') };
  dbs.core
    .prepare(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
       VALUES (?, 'code-default', 'key-default', 'Default', 1, 1) ON CONFLICT (id) DO NOTHING`
    )
    .run(TENANT);
  const core = sqliteAdapter(dbs.core);
  const pii = sqliteAdapter(dbs.pii);
  const lookup = sqliteAdapter(dbs.lookup);
  const env = {
    AUTHRIM_ENVIRONMENT_NAME: 'aws-test',
    CONTROL: createAwsSingleStoreAccountAllocation({ tenantId: TENANT }),
    LOOKUP_HMAC_KEYS: createAwsLookupHmacKeyProvider({
      environmentId: 'aws-test',
      lookupReadKeys: [KEY],
    }),
    // As createAwsFreshAdminEnv composes `m5_users`.
    ACCOUNT_STORES: createAwsSingleStoreAccountResolver({ core, pii, lookup }),
    RUNTIME_DATA_PORTS: createAwsRuntimeDataPorts([
      {
        tenantId: TENANT,
        allocationScope: 'tenant_exclusive',
        metadataCoreDb: core,
        accountCoreByBindingRef: { [AWS_ACCOUNT_CORE_STORE.bindingRef]: core },
        accountPiiByBindingRef: { [AWS_ACCOUNT_PII_STORE.bindingRef]: pii },
        lookupRows: [],
        coreAccountRouteGenerations: {},
        lookupReadKeys: [KEY],
        lookupMembershipReader: createAwsLiveLookupMembershipReader({ lookup, core }),
      },
    ]),
  } as unknown as Env;

  /** An account as its creation leaves it, then moved to `lifecycle`. */
  async function seed(userId: string, lifecycle = 'active') {
    const publication: AccountDirectoryPublication = await buildInitialAccountDirectoryPublication(
      env,
      {
        tenantId: TENANT,
        accountId: `account:${userId}`,
        email: `${userId}@example.com`,
        residencyPolicyId: 'builtin:residency:default',
        residencyPartition: 'default',
        idempotencyKey: `account-create:${userId}`,
        operationId: `op-${userId}`,
      }
    );
    dbs.core
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, user_id, account_type, lifecycle_state,
           registration_state, directory_publication_state, account_route_generation,
           custom_fields_json, created_at, updated_at)
         VALUES (?, ?, ?, 'user', ?, 'registered', 'active', 1, '{}', 1, 1)`
      )
      .run(`account:${userId}`, TENANT, userId, lifecycle);
    dbs.core
      .prepare(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES (?, ?, 'account_routing', 'account.routing', 'account_created', 'account', ?,
                   1, 1, 1, ?, 'succeeded', 0, 1, 1)`
      )
      .run(`account-routing:${userId}`, TENANT, `account:${userId}`, JSON.stringify(publication));
    for (const index of publication.indexes)
      dbs.lookup
        .prepare(
          `INSERT INTO lookup_identifiers (
             virtual_bucket, index_kind, normalization_version, hmac_key_generation,
             identifier_blind_digest, tenant_id, account_id, route_schema_version,
             account_route_generation, required_binding_route_generation, residency_policy_id,
             route_projection_json, tenant_lifecycle_state, runtime_route_status, lifecycle_state,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?, 'active', 'active', 'active', 1, 1)`
        )
        .run(
          index.virtualBucket,
          index.indexKind,
          index.normalizationVersion,
          index.hmacKeyGeneration,
          index.digest,
          TENANT,
          publication.accountId,
          publication.routeProjection.accountRouteGeneration,
          publication.routeProjection.residencyPolicyId,
          JSON.stringify(publication.routeProjection)
        );
    dbs.pii
      .prepare(
        `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id,
           lifecycle_state, email, display_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, 'Person', 1, 1)`
      )
      .run(TENANT, `account:${userId}`, userId, `subject:${userId}`, `${userId}@example.com`);
  }

  return { env, core, pii, seed };
}

describe('the admin write route of a user update on AWS (real routing)', () => {
  it('resolves an active account through the ordinary route, to its Core and PII stores', async () => {
    const { env, core, pii, seed } = environment();
    await seed('user-active');
    const sources = await resolveAdminAccountWriteSources(env, TENANT, 'user-active');
    expect(sources.nonPiiDb).toBe(core);
    expect(sources.piiDb).toBe(pii);
    expect(sources.schemaDb).toBe(core);
  });

  it.each(['suspended', 'locked', 'deprovisioned'])(
    'resolves a %s account, which the ordinary route refuses',
    async (lifecycle) => {
      const { env, core, pii, seed } = environment();
      await seed('user-a', lifecycle);
      // What the update resolved before: refused at Core, so the account could not be updated.
      await expect(
        resolveCustomClaimRuntimeSourcesFromEnv(env, TENANT, { accountId: 'user-a' })
      ).rejects.toThrow('account_data_destination_account_inactive');
      const sources = await resolveAdminAccountWriteSources(env, TENANT, 'user-a');
      expect(sources.nonPiiDb).toBe(core);
      expect(sources.piiDb).toBe(pii);
      expect(sources.schemaDb).toBe(core);
    }
  );

  it.each(['deleting', 'deleted'])('never resolves a %s account (not found)', async (lifecycle) => {
    const { env, seed } = environment();
    await seed('user-a', lifecycle);
    await expect(resolveAdminAccountWriteSources(env, TENANT, 'user-a')).rejects.toThrow(
      'account_data_route_not_found'
    );
  });

  it('answers not found for an unknown account, and only for the tenant it is in', async () => {
    const { env, seed } = environment();
    await seed('user-a', 'suspended');
    await expect(resolveAdminAccountWriteSources(env, TENANT, 'user-missing')).rejects.toThrow(
      'account_data_route_not_found'
    );
    await expect(resolveAdminAccountWriteSources(env, 'other', 'user-a')).rejects.toThrow();
  });
});
