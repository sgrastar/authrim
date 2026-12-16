// The AWS single-store account parts on a real PostgreSQL (Core, PII and Lookup databases from
// their migration streams, int8-as-number admin connections as production opens them):
//   - the exact search of a delete (`account_delete`) over the AWS sources, with no registry: the
//     route checks walked with the AWS values, the accept-row fallback, not found, and a route
//     naming another store refused; the `account_lifecycle` purpose reads the PII owner too;
//   - the routing processor and the deletion recovery visiting the one AWS shard and ending;
//   - the live Lookup membership reader: active rows only, the Core route generation check, the
//     tenant filter.
// Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
  accountDeletionAcceptRowId,
  accountDeletionId,
  type AccountDirectoryPublication,
  type Env,
  type PostgresAdapter,
} from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { buildInitialAccountDirectoryPublication } from '../../../ar-management/src/account-directory-producer';
import { acceptPublication } from '../../../ar-management/src/account-deletion-removal-set';
import { runAccountDeletionRecovery } from '../../../ar-management/src/account-deletion-recovery';
import { CrossShardAccountExactSearchService } from '../../../ar-management/src/cross-shard-account-list';
import { createRoutingOutboxProcessor } from '../../../ar-management/src/directory-scheduled';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import { createAwsSingleStoreAccountAllocation } from '../control/local-account-allocation';
import { createAwsLiveLookupMembershipReader, createAwsRuntimeDataPorts } from '../data-runtime';
import { createAwsSingleStoreAccountResolver } from './admin-account-stores';
import { createAwsAdminDatabaseAdapter } from './admin-database';
import { createAwsLookupHmacKeyProvider } from './admin-lookup-keys';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TENANT = 'default';
const KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };
const POLICY = 'builtin:residency:default';
const NOW_MS = 1_800_000_000_000;

(databaseUrl ? describe : describe.skip)('AWS single-store account parts on PostgreSQL', () => {
  const suffix = randomUUID().replaceAll('-', '');
  const names = {
    core: `aws_stores_core_${suffix}`,
    pii: `aws_stores_pii_${suffix}`,
    lookup: `aws_stores_lookup_${suffix}`,
  } as const;
  let admin: Client;
  const created: string[] = [];
  const owners: Partial<Record<keyof typeof names, Client>> = {};
  const adapters: Partial<Record<keyof typeof names, PostgresAdapter>> = {};
  const allocation = createAwsSingleStoreAccountAllocation({ tenantId: TENANT });
  const keys = createAwsLookupHmacKeyProvider({ environmentId: 'aws-test', lookupReadKeys: [KEY] });

  function urlOf(name: string): string {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${name}`;
    return url.toString();
  }
  function owner(family: keyof typeof names): Client {
    const client = owners[family];
    if (!client) throw new Error(`no ${family} connection`);
    return client;
  }
  function db(family: keyof typeof names): PostgresAdapter {
    const adapter = adapters[family];
    if (!adapter) throw new Error(`no ${family} adapter`);
    return adapter;
  }

  const env = () =>
    ({
      AUTHRIM_ENVIRONMENT_NAME: 'aws-test',
      CONTROL: allocation,
      LOOKUP_HMAC_KEYS: keys,
      ACCOUNT_STORES: createAwsSingleStoreAccountResolver({
        core: db('core'),
        pii: db('pii'),
        lookup: db('lookup'),
      }),
    }) as unknown as Env;

  async function publicationOf(userId: string): Promise<AccountDirectoryPublication> {
    return buildInitialAccountDirectoryPublication(env(), {
      tenantId: TENANT,
      accountId: `account:${userId}`,
      email: `${userId}@example.com`,
      residencyPolicyId: POLICY,
      residencyPartition: 'default',
      idempotencyKey: `account-create:${userId}`,
      operationId: `op-${userId}`,
    });
  }

  async function seedAccount(
    userId: string,
    options: {
      lifecycle?: string;
      publication?: AccountDirectoryPublication | null;
      createdStatus?: string;
    } = {}
  ) {
    await owner('core').query(
      `INSERT INTO identity_accounts (id, tenant_id, user_id, account_type, lifecycle_state,
         registration_state, directory_publication_state, account_route_generation,
         custom_fields_json, created_at, updated_at)
       VALUES ($1, $2, $3, 'user', $4, 'registered', 'active', 1, '{}', 1, 1)`,
      [`account:${userId}`, TENANT, userId, options.lifecycle ?? 'active']
    );
    const publication =
      options.publication === undefined ? await publicationOf(userId) : options.publication;
    if (publication)
      await owner('core').query(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES ($1, $2, 'account_routing', 'account.routing', 'account_created', 'account', $3,
                   1, 1, 1, $4, $5, 0, 1, 1)`,
        [
          `account-routing:${userId}`,
          TENANT,
          `account:${userId}`,
          JSON.stringify(publication),
          options.createdStatus ?? 'succeeded',
        ]
      );
    return publication;
  }

  async function seedLookupRows(
    publication: AccountDirectoryPublication,
    overrides: { tenantId?: string; generation?: number; state?: 'active' | 'retired' } = {}
  ) {
    const retired = overrides.state === 'retired';
    for (const index of publication.indexes)
      await owner('lookup').query(
        `INSERT INTO lookup_identifiers (
           virtual_bucket, index_kind, normalization_version, hmac_key_generation,
           identifier_blind_digest, tenant_id, account_id, route_schema_version,
           account_route_generation, required_binding_route_generation, residency_policy_id,
           route_projection_json, tenant_lifecycle_state, runtime_route_status, lifecycle_state,
           created_at, updated_at, disabled_at, retired_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, 1, $9, $10, 'active', $11, $12, 1, 1, $13, $13)`,
        [
          index.virtualBucket,
          index.indexKind,
          index.normalizationVersion,
          index.hmacKeyGeneration,
          index.digest,
          overrides.tenantId ?? TENANT,
          publication.accountId,
          overrides.generation ?? publication.routeProjection.accountRouteGeneration,
          publication.routeProjection.residencyPolicyId,
          JSON.stringify({
            ...publication.routeProjection,
            accountRouteGeneration:
              overrides.generation ?? publication.routeProjection.accountRouteGeneration,
          }),
          retired ? 'disabled' : 'active',
          retired ? 'disabled' : 'active',
          retired ? 2 : null,
        ]
      );
  }

  const search = (identifier: string, purpose: 'account_delete' | 'account_lifecycle') =>
    new CrossShardAccountExactSearchService(env()).find({
      tenantId: TENANT,
      identifier,
      purpose,
    });

  beforeAll(async () => {
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    for (const family of Object.keys(names) as Array<keyof typeof names>) {
      await admin.query(`CREATE DATABASE "${names[family]}"`);
      created.push(names[family]);
      const client = new Client({ connectionString: urlOf(names[family]) });
      await client.connect();
      owners[family] = client;
      const directory = new URL(`../../../../migrations/${family}/postgresql/`, import.meta.url);
      for (const file of freshInstallMigrationFiles(await readdir(directory))) {
        await client.query('SET search_path TO public');
        await client.query(
          renderPortableMigrationSql(await readFile(new URL(file, directory), 'utf8'), 'postgres')
        );
      }
      await client.query('SET search_path TO public');
      adapters[family] = createAwsAdminDatabaseAdapter(urlOf(names[family]));
    }
    await owner('core').query(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
       VALUES ($1, 'code-default', 'key-default', 'Default', 1, 1) ON CONFLICT (id) DO NOTHING`,
      [TENANT]
    );
  });

  beforeEach(async () => {
    await owner('core').query('DELETE FROM core_event_outbox');
    await owner('core').query('DELETE FROM identity_accounts');
    await owner('pii').query('DELETE FROM account_pii_records');
    await owner('lookup').query('DELETE FROM lookup_identifiers');
  });

  afterAll(async () => {
    await Promise.allSettled(Object.values(adapters).map((adapter) => adapter.close()));
    await Promise.allSettled(Object.values(owners).map((client) => client.end()));
    for (const name of created) await dropTestDatabase(admin, name);
    await admin?.end().catch(() => undefined);
  });

  describe('exact search of a delete over the AWS sources (no registry)', () => {
    it('finds a published account and names both stores', async () => {
      await seedAccount('user-1');
      await expect(search('user-1', 'account_delete')).resolves.toEqual([
        {
          id: 'account:user-1',
          legacyUserId: 'user-1',
          tenantId: TENANT,
          accountType: 'user',
          lifecycleState: 'active',
          displayLabel: null,
          createdAt: 1,
          coreBindingRef: 'PLATFORM_TDB_DEFAULT',
          piiBindingRef: 'PLATFORM_TDB_PII_DEFAULT',
        },
      ]);
    });

    it('finds an account whose creation is unpublished (no status filter for a delete)', async () => {
      await seedAccount('user-2', { createdStatus: 'prepared' });
      const [found] = await search('user-2', 'account_delete');
      expect(found?.coreBindingRef).toBe('PLATFORM_TDB_DEFAULT');
    });

    it('reads the PII owner on the PII store for a lifecycle purpose', async () => {
      await seedAccount('user-3');
      await expect(search('user-3', 'account_lifecycle')).rejects.toThrow(
        'cross_shard_account_pii_owner_invalid'
      );
      await owner('pii').query(
        `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id,
           lifecycle_state, created_at, updated_at)
         VALUES ($1, 'account:user-3', 'user-3', 'subject-3', 'active', 1, 1)`,
        [TENANT]
      );
      await expect(search('user-3', 'account_lifecycle')).resolves.toHaveLength(1);
    });

    it('answers not found for an unknown account (no bound-shard fallback)', async () => {
      await expect(search('user-missing', 'account_delete')).resolves.toEqual([]);
    });

    it('takes the accept-row fallback for a deletion without its creation row', async () => {
      const publication = await publicationOf('user-4');
      await seedAccount('user-4', { lifecycle: 'deleting', publication: null });
      const deletionId = await accountDeletionId(TENANT, 'account:user-4');
      const accepted = await acceptPublication(
        { tenantId: TENANT, userId: 'user-4', accountId: 'account:user-4', deletionId },
        publication.routeProjection,
        publication.indexes.filter((index) => index.indexKind === 'account_id')
      );
      await owner('core').query(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id, operation_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES ($1, $2, 'account_routing', 'account.routing', 'account_deleted', 'account', $3,
                   $4, 1, 1, 1, $5, 'prepared', 0, 1, 1)`,
        [
          accountDeletionAcceptRowId(deletionId),
          TENANT,
          'account:user-4',
          accepted.operationId,
          JSON.stringify(accepted),
        ]
      );
      await expect(search('user-4', 'account_delete')).resolves.toEqual([
        expect.objectContaining({
          id: 'account:user-4',
          lifecycleState: 'deleting',
          coreBindingRef: 'PLATFORM_TDB_DEFAULT',
          piiBindingRef: 'PLATFORM_TDB_PII_DEFAULT',
        }) as unknown,
      ]);
    });

    it('refuses a creation route that names another store', async () => {
      const publication = await publicationOf('user-5');
      const moved = {
        ...publication,
        routeProjection: {
          ...publication.routeProjection,
          targets: publication.routeProjection.targets.map((target) =>
            target.dataRole === 'tenant_pii'
              ? { ...target, shardId: 'platform-pii-other', bindingRef: 'PLATFORM_TDB_PII_OTHER' }
              : target
          ),
        },
      };
      await seedAccount('user-5', { publication: moved });
      await expect(search('user-5', 'account_delete')).rejects.toThrow(
        'cross_shard_account_route_invalid'
      );
    });
  });

  it('the routing processor visits the one AWS shard and then ends its pass', async () => {
    await seedAccount('user-6');
    const processor = createRoutingOutboxProcessor(env());
    const input = (cursor: Record<string, unknown>) => ({
      adapter: db('core'),
      jobClass: 'routing_outbox' as const,
      cursor,
      rowLimit: 10,
      deadlineMs: Number.MAX_SAFE_INTEGER,
      ownerId: 'aws-test-owner',
      fencingToken: 1,
      nowMs: () => NOW_MS,
    });
    await expect(processor(input({ after_shard_id: null }))).resolves.toEqual({
      cursor: { after_shard_id: 'platform-core-default' },
      processedRows: 0,
    });
    await expect(processor(input({ after_shard_id: 'platform-core-default' }))).resolves.toEqual({
      cursor: { after_shard_id: null },
      processedRows: 0,
    });
  });

  it('the deletion recovery visits the one AWS shard, runs its item and resets its cursor', async () => {
    const publication = await publicationOf('user-7');
    await seedAccount('user-7', { lifecycle: 'deleting', publication });
    const deletionId = await accountDeletionId(TENANT, 'account:user-7');
    await owner('core').query(
      `INSERT INTO core_event_outbox (
         id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
         payload_json, status, attempt_count, created_at, updated_at
       ) VALUES ($1, $2, 'account_routing', 'account.routing', 'account_deleted', 'account', $3,
                 '{}', 'prepared', 0, 1, 1)`,
      [accountDeletionAcceptRowId(deletionId), TENANT, 'account:user-7']
    );
    const stores = createAwsSingleStoreAccountResolver({
      core: db('core'),
      pii: db('pii'),
      lookup: db('lookup'),
    });
    const kv = new Map<string, string>();
    const items: Array<{ bindingRef: string; tenantId: string; accountId: string }> = [];
    const result = await runAccountDeletionRecovery({
      kv: {
        get: async (key) => kv.get(key) ?? null,
        put: async (key, value) => void kv.set(key, value),
      },
      listShards: (page) => allocation.listAccountDirectorySourceShards(page),
      core: (bindingRef) => stores.byBindingRef(bindingRef) as PostgresAdapter,
      runItem: async (item) =>
        void items.push({
          bindingRef: item.bindingRef,
          tenantId: item.tenantId,
          accountId: item.accountId,
        }),
      nowMs: () => NOW_MS,
      deadlineMs: Number.MAX_SAFE_INTEGER,
    });
    expect(result).toEqual({ attempted: 1, failed: 0 });
    expect(items).toEqual([
      { bindingRef: 'PLATFORM_TDB_DEFAULT', tenantId: TENANT, accountId: 'account:user-7' },
    ]);
    expect(JSON.parse(kv.get('account_deletion_recovery_cursor') ?? 'null')).toEqual({
      shardId: null,
      bindingRef: null,
      tenantId: '',
      subjectId: '',
    });
  });

  describe('live Lookup membership reader', () => {
    const ports = () =>
      createAwsRuntimeDataPorts([
        {
          tenantId: TENANT,
          allocationScope: 'tenant_exclusive',
          metadataCoreDb: db('core'),
          accountCoreByBindingRef: { PLATFORM_TDB_DEFAULT: db('core') },
          accountPiiByBindingRef: { PLATFORM_TDB_PII_DEFAULT: db('pii') },
          lookupRows: [],
          coreAccountRouteGenerations: {},
          lookupReadKeys: [KEY],
          lookupMembershipReader: createAwsLiveLookupMembershipReader({
            lookup: db('lookup'),
            core: db('core'),
          }),
        },
      ]);
    function directory() {
      const port = ports().accountDirectory;
      if (!port) throw new Error('account directory missing');
      return port;
    }

    it('resolves a published account from the live rows, by id and by email', async () => {
      const publication = await publicationOf('user-8');
      await seedAccount('user-8', { publication });
      await seedLookupRows(publication);
      await owner('pii').query(
        `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id,
           lifecycle_state, email, created_at, updated_at)
         VALUES ($1, 'account:user-8', 'user-8', 'subject-8', 'active', 'user-8@example.com', 1, 1)`,
        [TENANT]
      );
      const core = await ports().resolveAccountCore({
        tenantId: TENANT,
        accountId: 'account:user-8',
        nowMs: NOW_MS,
      });
      expect(core).toMatchObject({
        accountId: 'account:user-8',
        legacyUserId: 'user-8',
        coreBindingRef: 'PLATFORM_TDB_DEFAULT',
        accountRouteGeneration: 1,
      });
      await expect(
        directory().findAdminUser({
          tenantId: TENANT,
          identifier: 'user-8@example.com',
        })
      ).resolves.toEqual([
        expect.objectContaining({
          id: 'account:user-8',
          coreBindingRef: 'PLATFORM_TDB_DEFAULT',
          piiBindingRef: 'PLATFORM_TDB_PII_DEFAULT',
        }) as unknown,
      ]);
      await expect(
        directory().listAdminUsers({ tenantId: TENANT, limit: 10, after: null })
      ).resolves.toMatchObject({ entries: [{ id: 'account:user-8' }], hasMore: false });
    });

    it('refuses a row whose route generation is not Core’s', async () => {
      const publication = await publicationOf('user-9');
      await seedAccount('user-9', { publication });
      await seedLookupRows(publication, { generation: 2 });
      await expect(
        ports().resolveAccountCore({ tenantId: TENANT, accountId: 'account:user-9', nowMs: NOW_MS })
      ).rejects.toThrow('aws_data_core_route_generation_mismatch');
    });

    it('reads neither a retired row nor another tenant’s row', async () => {
      const retired = await publicationOf('user-10');
      await seedLookupRows(retired, { state: 'retired' });
      const other = await publicationOf('user-11');
      await seedLookupRows(other, { tenantId: 'other' });
      for (const accountId of ['account:user-10', 'account:user-11'])
        await expect(
          ports().resolveAccountCore({ tenantId: TENANT, accountId, nowMs: NOW_MS })
        ).rejects.toThrow('account_data_route_not_found');
    });

    it('refuses a snapshot and a live reader together', () => {
      expect(() =>
        createAwsRuntimeDataPorts([
          {
            tenantId: TENANT,
            allocationScope: 'tenant_exclusive',
            metadataCoreDb: db('core'),
            accountCoreByBindingRef: { PLATFORM_TDB_DEFAULT: db('core') },
            accountPiiByBindingRef: { PLATFORM_TDB_PII_DEFAULT: db('pii') },
            lookupRows: [],
            coreAccountRouteGenerations: { 'account:user-1': 1 },
            lookupReadKeys: [KEY],
            lookupMembershipReader: createAwsLiveLookupMembershipReader({
              lookup: db('lookup'),
              core: db('core'),
            }),
          },
        ])
      ).toThrow('aws_data_lookup_source_conflict');
    });
  });
});
