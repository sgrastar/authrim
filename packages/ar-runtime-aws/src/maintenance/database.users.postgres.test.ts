// The `users` grant profile on real PostgreSQL Admin, Core, Lookup and PII databases, migrated as a
// fresh install: the Admin runtime role and the Core, Lookup and PII writer roles granted exactly
// as the bootstrap grants them at `users`. Checked here: every granted table and column exists (a
// grant on a missing column fails), each role passes its start-up grant check in the real
// catalogue, the rights a role must not hold are refused by the server (TRUNCATE, DDL, the
// password and external id, a session's INSERT and UPDATE, a passkey's public key, the Core audit trail, DELETE of a PII record,
// migration_metadata, the Lookup tables outside the writer's read list), and no trigger exists on
// a table the user writes touch. The Core and PII steps of the admin user create are run as the
// two writer roles through the functions the create handler calls, with no custom claim field
// (the AWS ingress refuses them): a first run, then a resumed run after the publication became
// active but before the operation was marked complete. A passkey enrolment link is issued,
// replaced and revoked as the Core writer, each with its co-committed lifecycle marker. Skipped
// without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  beginAccountLifecycleAudit,
  createLookupBlindIndexes,
  generateEnrolmentToken,
  hashEnrolmentToken,
  issueEnrolmentLink,
  markAccountDirectoryPublicationReady,
  readAccountGateSnapshot,
  readEnrolmentLink,
  revokeEnrolmentLink,
  systemLifecycleAuditActor,
  type AccountLifecycleAuditAction,
  persistCustomClaimWrite,
  syncUserLifecycleState,
  validateAccountDirectoryPublication,
  validateCustomClaimWrite,
  type AccountDirectoryPublication,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
} from '../../../ar-lib-core/src/db/runtime-role-permissions';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import { createAwsAdminDatabaseAdapter } from '../admin/admin-database';
import { createAwsSingleStoreAccountAllocation } from '../control/local-account-allocation';
import {
  assertAwsFreshAdminGrantsReady,
  assertAwsFreshCoreWriterGrantsReady,
  assertAwsFreshLookupWriterGrantsReady,
  assertAwsFreshPiiWriterGrantsReady,
} from '../admin/admin-fresh-env';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import {
  adminCoreWriterGrantStatements,
  adminLookupWriterGrantStatements,
  adminPiiWriterGrantStatements,
  adminRuntimeGrantStatements,
} from './database';

type Family = 'admin' | 'core' | 'lookup' | 'pii';
const FAMILIES: readonly Family[] = ['admin', 'core', 'lookup', 'pii'];
const migrationsOf = (family: Family) =>
  new URL(`../../../../migrations/${family}/postgresql/`, import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const REFUSED = /permission denied/u;
// ar-management's own modules, as the create handler runs them (loaded at run time, like the
// client writes' PostgreSQL test loads the directory module).
const OPERATIONS = new URL(
  '../../../ar-management/src/account-creation-operation.ts',
  import.meta.url
).href;
const AUTHORITATIVE = new URL(
  '../../../ar-management/src/account-authoritative-write.ts',
  import.meta.url
).href;

interface CreationOperation {
  operationId: string;
  userId: string;
  accountId: string;
  status: string;
  allocationIdempotencyKey: string;
}
interface CreationOperationRepository {
  acquire(input: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    requestHash: string;
    candidateOperationId: string;
    candidateUserId: string;
    now: number;
  }): Promise<CreationOperation>;
  touch(operation: CreationOperation, now: number): Promise<CreationOperation>;
  recordPublication(
    operation: CreationOperation,
    publication: AccountDirectoryPublication,
    now: number
  ): Promise<CreationOperation>;
  transition(operation: CreationOperation, status: string, now: number): Promise<CreationOperation>;
  recordDirectoryOutcome(input: {
    publication: AccountDirectoryPublication;
    outcome: 'succeeded';
    now: number;
    lifecycleEventAdapter: DatabaseAdapter;
  }): Promise<CreationOperation>;
}
interface OperationsModule {
  AccountCreationOperationRepository: new (core: DatabaseAdapter) => CreationOperationRepository;
  hashAccountCreationRequest(value: unknown): Promise<string>;
}
interface AuthoritativeModule {
  writeCanonicalAccountAuthoritative(input: {
    publication: AccountDirectoryPublication;
    tenantCoreUsers: DatabaseAdapter;
    tenantPii: DatabaseAdapter;
    runtimeUser: Record<string, unknown>;
    initialAssurance: Record<string, unknown> | null;
  }): Promise<{ userId: string }>;
}

async function migrate(url: string, family: Family) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const filename of freshInstallMigrationFiles(await readdir(migrationsOf(family)))) {
      const sql = await readFile(new URL(filename, migrationsOf(family)), 'utf8');
      await client.query(
        `SET search_path TO public;\n${renderPortableMigrationSql(sql, 'postgres')}`
      );
    }
  } finally {
    await client.end();
  }
}

(databaseUrl ? describe : describe.skip)('the users grant profile on PostgreSQL', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const names = Object.fromEntries(
    FAMILIES.map((family) => [family, `authrim_${family}_m5_${suffix}`])
  ) as Record<Family, string>;
  const roles = {
    admin: `authrim_admin_m5_rt_${suffix}`,
    core: `${names.core}_admin_writer`,
    lookup: `${names.lookup}_admin_writer`,
    pii: `${names.pii}_admin_writer`,
  } as const satisfies Record<Family, string>;
  const grantsOf: Record<Family, readonly string[]> = {
    admin: adminRuntimeGrantStatements(roles.admin, 'users'),
    core: adminCoreWriterGrantStatements(roles.core, 'users'),
    lookup: adminLookupWriterGrantStatements(roles.lookup, 'users'),
    pii: adminPiiWriterGrantStatements(roles.pii, 'users'),
  };
  const password = randomUUID().replaceAll('-', '');
  let master: Pool;
  const owners = {} as Record<Family, Pool>;
  const adapters = {} as Record<Family, DatabaseAdapter & { close(): Promise<void> }>;
  const created: string[] = [];
  const rolesCreated: string[] = [];
  const urlOf = (database: string, user?: string) => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${database}`;
    if (user) {
      url.username = user;
      url.password = password;
    }
    return url.toString();
  };
  const as = async <T>(family: Family, run: (client: Client) => Promise<T>) => {
    const client = new Client({ connectionString: urlOf(names[family], roles[family]) });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    master = new Pool({ connectionString: databaseUrl, max: 1 });
    for (const family of FAMILIES) {
      await master.query(`CREATE DATABASE "${names[family]}"`);
      created.push(names[family]);
      await migrate(urlOf(names[family]), family);
      owners[family] = new Pool({ connectionString: urlOf(names[family]), max: 1 });
      await master.query(`CREATE ROLE "${roles[family]}" LOGIN PASSWORD '${password}'`);
      rolesCreated.push(roles[family]);
      await master.query(`GRANT CONNECT ON DATABASE "${names[family]}" TO "${roles[family]}"`);
      // A grant naming a table or column the migrations do not create fails here.
      for (const sql of grantsOf[family]) await owners[family].query(sql);
      adapters[family] = createAwsAdminDatabaseAdapter(urlOf(names[family], roles[family]));
    }
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled(Object.values(adapters).map((adapter) => adapter.close()));
    await Promise.allSettled(Object.values(owners).map((pool) => pool.end()));
    if (master) {
      for (const name of created) await dropTestDatabase(master, name, { ifExists: true });
      for (const name of rolesCreated) await master.query(`DROP ROLE IF EXISTS "${name}"`);
      await master.end();
    }
  });

  it('passes every start-up grant check in the real catalogue', async () => {
    await expect(assertAwsFreshAdminGrantsReady(adapters.admin, 'users')).resolves.toBeUndefined();
    await expect(
      assertAwsFreshCoreWriterGrantsReady(adapters.core, 'users')
    ).resolves.toBeUndefined();
    await expect(
      assertAwsFreshLookupWriterGrantsReady(adapters.lookup, 'users')
    ).resolves.toBeUndefined();
    await expect(assertAwsFreshPiiWriterGrantsReady(adapters.pii)).resolves.toBeUndefined();
    // The writers are refused at the clients level: they hold more than it uses. (The Admin
    // runtime role's check asks for the profile's grants and no audit-table extras only.)
    await expect(assertAwsFreshCoreWriterGrantsReady(adapters.core, 'clients')).rejects.toThrow(
      'aws_fresh_admin_core_writer_grants_not_ready'
    );
    await expect(assertAwsFreshLookupWriterGrantsReady(adapters.lookup, 'clients')).rejects.toThrow(
      'aws_fresh_admin_lookup_writer_grants_not_ready'
    );
  });

  it('lets the PII writer write the user rows, and nothing else', async () => {
    await as('pii', async (client) => {
      await client.query(
        "UPDATE account_pii_records SET email = email, webhook_snapshot_json = webhook_snapshot_json WHERE account_id = 'none'"
      );
      await client.query("DELETE FROM pii_erasure_tombstones WHERE tenant_id = 'none'");
      await client.query("DELETE FROM linked_identities WHERE tenant_id = 'none'");
      for (const sql of [
        "DELETE FROM account_pii_records WHERE account_id = 'none'",
        "UPDATE account_pii_records SET tenant_id = tenant_id WHERE account_id = 'none'",
        "DELETE FROM pii_identity_operations WHERE tenant_id = 'none'",
        "DELETE FROM pii_event_outbox WHERE tenant_id = 'none'",
        "DELETE FROM pii_audit_events WHERE tenant_id = 'none'",
        'TRUNCATE account_pii_records',
        'TRUNCATE pii_erasure_tombstones',
        'SELECT 1 FROM migration_metadata LIMIT 1',
        'CREATE TABLE writer_probe (id text)',
      ])
        await expect(client.query(sql), sql).rejects.toThrow(REFUSED);
    });
  });

  it('keeps the Core writer off the password, session writes, passkey public keys, role and group names, the kind of a role rule and the Core audit trail', async () => {
    await as('core', async (client) => {
      await client.query(
        "UPDATE identity_accounts SET directory_publication_state = directory_publication_state WHERE id = 'none'"
      );
      await client.query("DELETE FROM passkeys WHERE id = 'none'");
      await client.query("DELETE FROM sessions WHERE tenant_id = 'none' AND user_id = 'none'");
      await client.query("DELETE FROM roles WHERE id = 'none'");
      await client.query("DELETE FROM resource_permissions WHERE id = 'none'");
      await client.query("DELETE FROM role_assignment_rules WHERE id = 'none'");
      await client.query(
        "UPDATE role_assignment_rules SET conditions_json = conditions_json WHERE id = 'none'"
      );
      for (const sql of [
        "UPDATE roles SET name = name WHERE id = 'none'",
        'UPDATE "groups" SET group_key = group_key WHERE id = \'none\'',
        "UPDATE group_role_assignments SET role_id = role_id WHERE id = 'none'",
        "UPDATE resource_permissions SET is_active = is_active WHERE id = 'none'",
        "UPDATE role_assignment_rules SET rule_kind = rule_kind WHERE id = 'none'",
        "UPDATE identity_accounts SET password_hash = password_hash WHERE id = 'none'",
        "UPDATE identity_accounts SET external_id = external_id WHERE id = 'none'",
        "UPDATE passkeys SET public_key = public_key WHERE id = 'none'",
        "DELETE FROM identity_accounts WHERE id = 'none'",
        "UPDATE sessions SET expires_at = expires_at WHERE id = 'none'",
        "INSERT INTO sessions (id) VALUES ('none')",
        'TRUNCATE sessions',
        "DELETE FROM core_audit_events WHERE id = 'none'",
        'TRUNCATE passkeys',
        'TRUNCATE identity_subjects',
        'SELECT 1 FROM migration_metadata LIMIT 1',
        'CREATE TABLE writer_probe (id text)',
      ])
        await expect(client.query(sql), sql).rejects.toThrow(REFUSED);
    });
  });

  it('lets the Lookup writer read exactly its four tables', async () => {
    await as('lookup', async (client) => {
      const readable = await client.query<{ name: string }>(
        `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
            AND (has_table_privilege(current_user, c.oid, 'SELECT')
              OR has_any_column_privilege(current_user, c.oid, 'SELECT'))
          ORDER BY c.relname`
      );
      expect(readable.rows.map((row) => row.name)).toEqual([
        'lookup_bucket_counters',
        'lookup_identifier_claims',
        'lookup_identifiers',
        'lookup_tenant_aliases',
      ]);
      for (const sql of [
        "DELETE FROM lookup_identifiers WHERE tenant_id = 'none'",
        "DELETE FROM lookup_identifier_claims WHERE tenant_id = 'none'",
        'TRUNCATE lookup_identifiers',
        'SELECT 1 FROM lookup_coordination_state LIMIT 1',
        'SELECT 1 FROM migration_metadata LIMIT 1',
      ])
        await expect(client.query(sql), sql).rejects.toThrow(REFUSED);
    });
  });

  it('lets the Admin runtime role raise the identifier-write ban, never remove it', async () => {
    await as('admin', async (client) => {
      await client.query(
        "UPDATE admin_coordination_state SET epoch_or_version = epoch_or_version WHERE scope_id = 'none'"
      );
      for (const sql of [
        "DELETE FROM admin_coordination_state WHERE scope_id = 'none'",
        "DELETE FROM mapped_identifiers WHERE tenant_id = 'none'",
        'TRUNCATE admin_coordination_state',
        'SELECT 1 FROM migration_metadata LIMIT 1',
      ])
        await expect(client.query(sql), sql).rejects.toThrow(REFUSED);
    });
  });

  it('finds no trigger on any table the user writes touch', async () => {
    const manifests = {
      admin: ADMIN_RUNTIME_PERMISSION_MANIFEST.usersWriteExceptions ?? [],
      core: CORE_RUNTIME_PERMISSION_MANIFEST.adminUserWriterExceptions ?? [],
      lookup: LOOKUP_RUNTIME_PERMISSION_MANIFEST.adminUserWriterExceptions ?? [],
      pii: PII_RUNTIME_PERMISSION_MANIFEST.adminUserWriterExceptions ?? [],
    } as const satisfies Record<Family, ReadonlyArray<{ table: string }>>;
    for (const family of FAMILIES) {
      const tables = manifests[family].map((exception) => exception.table);
      expect(tables.length, family).toBeGreaterThan(0);
      const { rows } = await owners[family].query<{ name: string }>(
        `SELECT t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE NOT t.tgisinternal AND c.relname = ANY($1::text[])`,
        [tables]
      );
      expect(rows, family).toEqual([]);
    }
  });

  it('refuses a Core or PII writer that may also read migration_metadata, table-level or by column', async () => {
    for (const [family, check] of [
      ['core', () => assertAwsFreshCoreWriterGrantsReady(adapters.core, 'users')],
      ['pii', () => assertAwsFreshPiiWriterGrantsReady(adapters.pii)],
    ] as const) {
      for (const [grant, revoke] of [
        [
          `GRANT SELECT ON TABLE migration_metadata TO "${roles[family]}"`,
          `REVOKE SELECT ON TABLE migration_metadata FROM "${roles[family]}"`,
        ],
        [
          `GRANT SELECT (current_version) ON TABLE migration_metadata TO "${roles[family]}"`,
          `REVOKE SELECT (current_version) ON TABLE migration_metadata FROM "${roles[family]}"`,
        ],
      ]) {
        await owners[family].query(grant);
        try {
          await expect(check(), `${family}: ${grant}`).rejects.toThrow(/_grants_not_ready$/u);
        } finally {
          await owners[family].query(revoke);
        }
      }
      await expect(check(), family).resolves.toBeUndefined();
    }
  });

  it('runs the Core and PII steps of a user create, first and resumed, as the two writers', async () => {
    const operations = (await import(OPERATIONS)) as OperationsModule;
    const authoritative = (await import(AUTHORITATIVE)) as AuthoritativeModule;
    const tenantId = 'default';
    const now = Math.floor(Date.now() / 1000);
    const email = `person-${suffix}@example.test`;
    const repository = new operations.AccountCreationOperationRepository(adapters.core);
    const acquireInput = {
      tenantId,
      actorId: 'admin-actor',
      idempotencyKey: `idem-${suffix}`,
      requestHash: await operations.hashAccountCreationRequest({ email }),
      candidateOperationId: `account-create-${randomUUID()}`,
      candidateUserId: randomUUID(),
      now,
    };
    const runtimeUser = {
      active: true,
      emailVerified: false,
      phoneNumberVerified: false,
      userType: 'end_user',
      displayName: email,
      sourceRef: 'admin:/users',
      piiFields: {
        email: true,
        phone_number: true,
        name: true,
        given_name: true,
        family_name: true,
        nickname: true,
        preferred_username: true,
        picture: true,
      },
      sensitiveValues: {
        email,
        phone_number: null,
        name: null,
        given_name: null,
        family_name: null,
        nickname: null,
        preferred_username: null,
        picture: null,
      },
    };
    const initialAssurance = {
      level: 'IAL2',
      evidenceType: 'tenant_policy',
      issuerRef: 'tenant_policy',
      verifiedAt: now * 1000,
    };
    const commits: unknown[] = [];
    const lifecycleAudit = {
      store: {
        commit: async (row: unknown) => {
          commits.push(row);
        },
        exists: async () => false,
        pendingIntents: async () => [],
      },
      action: 'user.lifecycle_changed',
      actor: {
        admin_user_id: 'admin-actor',
        admin_actor_type: 'user',
        admin_actor_id: 'admin-actor',
        admin_auth_method: 'passkey',
      },
    } as never;
    // The handler's writeAuthoritative callback, with the custom claim validation of a request
    // that carries no custom claim field.
    const writeAuthoritative = async (publication: AccountDirectoryPublication) => {
      const validation = await validateCustomClaimWrite({
        db: adapters.core,
        dbPii: adapters.core,
        schemaDb: adapters.core,
        tenantId,
        submitted: {},
        requireCompleteRecord: true,
      });
      if (!validation.ok) throw new Error('custom_claim_validation_failed');
      const { userId } = await authoritative.writeCanonicalAccountAuthoritative({
        publication,
        tenantCoreUsers: adapters.core,
        tenantPii: adapters.pii,
        runtimeUser,
        initialAssurance,
      });
      await persistCustomClaimWrite({
        db: adapters.core,
        dbPii: adapters.pii,
        schemaDb: adapters.core,
        tenantId,
        userId,
        validation,
      });
      await syncUserLifecycleState({
        db: adapters.core,
        dbPii: adapters.pii,
        schemaDb: adapters.core,
        stateDb: adapters.core,
        tenantId,
        userId,
        lifecycleAudit,
      });
    };

    // First run: acquire, publication (the AWS single-store allocation), reserved, writing, the
    // authoritative write, the outbox made ready. The Lookup reservation and the allocation commit
    // between them are the C4 wiring's.
    let operation = await repository.acquire(acquireInput);
    operation = await repository.touch(operation, now);
    const keys = [{ generation: 1, secret: 'K'.repeat(43) }];
    const accountIndexes = await createLookupBlindIndexes('account_id', operation.accountId, keys);
    const allocation = await createAwsSingleStoreAccountAllocation({
      tenantId,
    }).allocateAccountRoute({
      tenantId,
      accountIdBlindDigest: accountIndexes[0].digest,
      residencyPolicyId: 'builtin:residency:default',
      residencyPartition: 'default',
      idempotencyKey: operation.allocationIdempotencyKey,
      dataRoles: ['tenant_core/users', 'tenant_pii'],
    });
    const publication = await validateAccountDirectoryPublication({
      operationId: operation.operationId,
      tenantId,
      accountId: operation.accountId,
      idempotencyKey: operation.allocationIdempotencyKey,
      routeProjection: {
        schemaVersion: 1,
        accountRouteGeneration: 1,
        residencyPolicyId: 'builtin:residency:default',
        targets: allocation.targets.map((target) => ({
          dataRole: target.dataRole,
          residencyPartition: target.residencyPartition,
          shardId: target.shardId,
          bindingRef: target.bindingRef,
          requiredBindingRouteGeneration: target.routeGeneration,
        })),
      },
      indexes: [...accountIndexes, ...(await createLookupBlindIndexes('email_exact', email, keys))],
    });
    operation = await repository.recordPublication(operation, publication, now);
    operation = await repository.transition(operation, 'reserved', now);
    operation = await repository.transition(operation, 'writing', now);
    await writeAuthoritative(publication);
    await markAccountDirectoryPublicationReady(adapters.core, publication.operationId, now);

    // The publication became active (as the directory publication does on the Core database),
    // then the request ended before the operation was marked complete.
    await owners.core.query(
      `UPDATE identity_accounts SET directory_publication_state = 'active' WHERE id = $1`,
      [operation.accountId]
    );

    // Resumed: the same request again, the operation still `writing`.
    let resumed = await repository.acquire({
      ...acquireInput,
      candidateOperationId: `account-create-${randomUUID()}`,
      candidateUserId: randomUUID(),
    });
    expect(resumed.operationId).toBe(operation.operationId);
    expect(resumed.status).toBe('writing');
    resumed = await repository.touch(resumed, now + 1);
    await writeAuthoritative(publication);
    await markAccountDirectoryPublicationReady(adapters.core, publication.operationId, now + 1);
    resumed = await repository.recordDirectoryOutcome({
      publication,
      outcome: 'succeeded',
      now: now + 1,
      lifecycleEventAdapter: adapters.core,
    });
    expect(resumed.status).toBe('succeeded');

    // One account, active; one PII record; no custom claim boundary or revision rows; no PII
    // outbox row; no lifecycle transition (so no lifecycle audit).
    const account = await owners.core.query<{
      lifecycle_state: string;
      directory_publication_state: string;
    }>(`SELECT lifecycle_state, directory_publication_state FROM identity_accounts WHERE id = $1`, [
      operation.accountId,
    ]);
    expect(account.rows).toEqual([
      { lifecycle_state: 'active', directory_publication_state: 'active' },
    ]);
    const evaluations = await owners.core.query(
      `SELECT eval_key FROM dynamic_group_evaluations WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, operation.userId]
    );
    expect(evaluations.rows).toEqual([]);
    const pii = await owners.pii.query(
      `SELECT email FROM account_pii_records WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, operation.userId]
    );
    expect(pii.rows).toEqual([{ email }]);
    const outbox = await owners.pii.query('SELECT id FROM pii_event_outbox');
    expect(outbox.rows).toEqual([]);
    const evidence = await owners.core.query(
      `SELECT id FROM subject_verifications WHERE tenant_id = $1`,
      [tenantId]
    );
    expect(evidence.rows).toHaveLength(1);
    expect(commits).toEqual([]);
  });

  it('issues, replaces and revokes a passkey enrolment link as the Core writer, with its marker', async () => {
    const id = randomUUID().replaceAll('-', '').slice(0, 12);
    const tenantId = `enrol-${id}`;
    const userId = `user-${id}`;
    await owners.core.query(
      `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
         metadata_json, created_at, updated_at, directory_publication_state, account_route_generation)
       VALUES ($1, $2, 'user', 'active', $3, '{"status":"active","lifecycle_version":1}', 1, 1, 'active', 3)`,
      [`account-${id}`, tenantId, userId]
    );
    // The Admin audit store stands in memory; the marker goes to Core with the link.
    const audit = (action: AccountLifecycleAuditAction) => ({
      store: {
        commit: async () => undefined,
        exists: async () => false,
        pendingIntents: async () => [],
      },
      action,
      actor: systemLifecycleAuditActor('test'),
    });
    const observe = async () => {
      const account = await readAccountGateSnapshot(adapters.core, tenantId, userId);
      if (!account) throw new Error('test account missing');
      return { account, link: await readEnrolmentLink(adapters.core, tenantId, userId) };
    };
    const issue = async (now: number) => {
      const operationId = randomUUID();
      const run = await beginAccountLifecycleAudit({
        audit: audit('user.passkey_enrolment.issued'),
        core: adapters.core,
        tenantId,
        userId,
        operationId,
      });
      const result = await issueEnrolmentLink(adapters.core, {
        tenantId,
        userId,
        operationId,
        now,
        ttlSeconds: 3600,
        tokenSha256: await hashEnrolmentToken(generateEnrolmentToken()),
        issuedBy: 'admin-1',
        issuerEnvironmentId: 'env-1',
        allowAdditional: false,
        loginOrigin: 'https://login.example.test',
        rpId: 'example.test',
        observed: await observe(),
        coCommit: [(gate) => run.coCommit(gate)],
      });
      await run.finish({ taken: result.ok });
      return result;
    };
    const now = Date.now();
    await expect(issue(now)).resolves.toMatchObject({ ok: true, version: 1 });
    await expect(issue(now + 1000)).resolves.toMatchObject({ ok: true, version: 2 });
    const operationId = randomUUID();
    const run = await beginAccountLifecycleAudit({
      audit: audit('user.passkey_enrolment.revoked'),
      core: adapters.core,
      tenantId,
      userId,
      operationId,
    });
    const revoked = await revokeEnrolmentLink(adapters.core, {
      tenantId,
      userId,
      operationId,
      now: now + 2000,
      expectedVersion: 2,
      coCommit: [(gate) => run.coCommit(gate)],
    });
    expect(revoked).toMatchObject({ ok: true });
    await run.finish({ taken: revoked.ok });
    expect(await readEnrolmentLink(adapters.core, tenantId, userId)).toMatchObject({
      status: 'revoked',
      version: 3,
    });
    // One marker per operation, co-committed with the link.
    const markers = await owners.core.query<{ n: string }>(
      "SELECT CAST(COUNT(*) AS TEXT) AS n FROM idempotency_records WHERE scope = 'custom' AND tenant_id = $1",
      [tenantId]
    );
    expect(markers.rows[0]?.n).toBe('3');
    // Never a removal of a link row, nor replacement of an existing passkey public key.
    await as('core', async (client) => {
      for (const sql of [
        `DELETE FROM core_coordination_state WHERE scope_id = '${tenantId}'`,
        "UPDATE passkeys SET public_key = public_key WHERE id = 'none'",
      ])
        await expect(client.query(sql), sql).rejects.toThrow(REFUSED);
    });
  });
});
