// (xviii) CSV create under K3 against PostgreSQL: the account's Core store is a real PostgreSQL
// database (core migration stream); PII and the tenant metadata stay SQLite. The same cases as the
// D1 regression `account-creation-k3-order` (ar-management): new user, crash right after the Core
// account write and the retried row, and a replay after a deletion accepted in between.
// Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PostgresAdapter,
  type AccountDirectoryPublication,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { openCoreStore } from '../../../ar-management/src/__tests__/helpers/core-schema-sqlite';
import { openGuestStore } from '../../../ar-management/src/__tests__/helpers/guest-erasure-fixture';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

const TENANT = 'tenant-a';
const USER = 'csv-user';
const ACCOUNT = `account:${USER}`;

const state = vi.hoisted(() => ({
  /** The creation operation of the row exists (a retried row resumes it). */
  prior: false,
  /** Fail the first group-input boundary begin: a crash right after the Core account write. */
  crashAtBoundary: false,
  core: null as unknown as DatabaseAdapter,
  pii: null as unknown as DatabaseAdapter,
  events: [] as string[],
}));

vi.mock('../../../ar-management/src/account-lifecycle-audit', async () =>
  (
    await import('../../../ar-management/src/__tests__/helpers/test-lifecycle-audit')
  ).lifecycleAuditModuleMock()
);
vi.mock('../../../ar-management/src/account-creation-operation', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../ar-management/src/account-creation-operation')
  >()),
  AccountCreationOperationRepository: class {
    async findForActor() {
      return state.prior ? { status: 'writing' } : null;
    }
  },
}));
vi.mock('../../../ar-management/src/cross-shard-account-list', () => ({
  CrossShardAccountExactSearchService: class {
    find() {
      return Promise.resolve([]);
    }
  },
}));
// The durable directory write: the authoritative write on the account's stores, then the
// publication (only after `writeAuthoritative` returns). A failed write leaves the operation for
// the job's retry of the row.
vi.mock('../../../ar-management/src/account-directory-producer', () => ({
  executeDurableInitialAccountDirectoryWrite: async (
    _env: unknown,
    input: { tenantId: string; candidateOperationId: string; idempotencyKey: string },
    dependencies: {
      writeAuthoritative(context: {
        publication: AccountDirectoryPublication;
        tenantCoreUsers: DatabaseAdapter;
        tenantPii: DatabaseAdapter;
      }): Promise<void>;
    }
  ) => {
    state.prior = true;
    const { createLookupBlindIndex } = await import('@authrim/ar-lib-core');
    const publication: AccountDirectoryPublication = {
      operationId: input.candidateOperationId,
      tenantId: input.tenantId,
      accountId: ACCOUNT,
      idempotencyKey: input.idempotencyKey,
      routeProjection: {
        schemaVersion: 1,
        accountRouteGeneration: 1,
        residencyPolicyId: 'builtin:residency:default',
        targets: [
          {
            dataRole: 'tenant_core/users',
            residencyPartition: 'default',
            shardId: 'users-a',
            bindingRef: 'TENANT_CORE_USERS_A',
            requiredBindingRouteGeneration: 1,
          },
          {
            dataRole: 'tenant_pii',
            residencyPartition: 'default',
            shardId: 'pii-a',
            bindingRef: 'TENANT_PII_A',
            requiredBindingRouteGeneration: 1,
          },
        ],
      },
      indexes: [
        await createLookupBlindIndex('account_id', ACCOUNT, {
          generation: 1,
          secret: '0123456789abcdef0123456789abcdef',
        }),
      ],
    };
    await dependencies.writeAuthoritative({
      publication,
      tenantCoreUsers: state.core,
      tenantPii: state.pii,
    });
    state.events.push('publish');
    return { delivery: { status: 201 }, operation: { userId: USER } };
  },
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  generateUserIdFromSettings: async () => USER,
  resolveTenantPolicyInitialAssurance: async () => null,
  invalidateUserCache: async () => {},
  // The lifecycle settles through the account authentication state service; here only its place
  // in the order is observed.
  syncUserLifecycleState: async () => {
    state.events.push('lifecycle');
    return { lifecycleState: 'active', missingRequiredFields: [] };
  },
}));

import { processImportedRow } from '../../../ar-management/src/user-import-jobs';

(databaseUrl ? describe : describe.skip)('(xviii) CSV create under K3 on PostgreSQL', () => {
  const name = `aws_csv_k3_${randomUUID().replaceAll('-', '')}`;
  let admin: Client;
  let created = false;
  let holder: Client;
  let pg: PostgresAdapter;
  let metadata: ReturnType<typeof openCoreStore>;
  let pii: ReturnType<typeof openGuestStore>;

  function dbUrl(): string {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${name}`;
    return url.toString();
  }

  /** The account's Core store, observing every group-input boundary begin. */
  function observedCore(adapter: DatabaseAdapter): DatabaseAdapter {
    return new Proxy(adapter, {
      get(target, property, receiver) {
        if (property !== 'batch') {
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === 'function'
            ? ((value as (...args: unknown[]) => unknown).bind(target) as unknown)
            : value;
        }
        return async (statements: Array<{ sql: string }>, options?: unknown) => {
          const begin = statements.some(
            ({ sql }) =>
              sql.startsWith('INSERT INTO dynamic_group_evaluations') && sql.includes("'writing'")
          );
          if (begin) {
            const { rows } = await holder.query<{ publication: string }>(
              `SELECT directory_publication_state AS publication FROM identity_accounts
                WHERE tenant_id = $1 AND user_id = $2`,
              [TENANT, USER]
            );
            state.events.push(`boundary-begin:account=${rows[0]?.publication ?? 'absent'}`);
            if (state.crashAtBoundary) {
              state.crashAtBoundary = false;
              throw new Error('injected crash after the Core account write');
            }
          }
          return target.batch(statements, options as Parameters<DatabaseAdapter['batch']>[1]);
        };
      },
    });
  }

  const runtime = () => ({
    tenantId: TENANT,
    jobId: 'job-a',
    importedAt: 1_800_000_000,
    env: {
      SESSION_REVOCATION_STORE: {
        idFromName: (id: string) => id,
        get: () => ({
          getAccountStateRpc: async () => ({ lifecycle: 'active' }),
          adoptCoreLifecycleRpc: async (...args: unknown[]) => ({
            state: { lifecycle: args[3], revokedAfterMs: null },
            endedSessions: [],
            changed: false,
          }),
        }),
      },
    } as unknown as Env,
    metadata: metadata.adapter,
  });
  const options = { skip_header: true, on_duplicate: 'error' as const, validate_only: false };
  const record = { email: 'person@example.com', employee_code: 'E1' };

  const account = async () =>
    (
      await holder.query<{ n: string; custom: string | null }>(
        `SELECT CAST(COUNT(*) AS TEXT) AS n, MAX(custom_fields_json) AS custom
           FROM identity_accounts WHERE tenant_id = $1 AND user_id = $2`,
        [TENANT, USER]
      )
    ).rows[0];
  const boundaries = async () =>
    (
      await holder.query<{ status: string }>(
        `SELECT status FROM dynamic_group_evaluations
          WHERE tenant_id = $1 AND user_id = $2 AND eval_key LIKE 'boundary:%'`,
        [TENANT, USER]
      )
    ).rows;
  const inputRevision = async () =>
    Number(
      (
        await holder.query<{ revision: string }>(
          `SELECT CAST(input_revision AS TEXT) AS revision FROM dynamic_group_evaluations
            WHERE tenant_id = $1 AND eval_kind = 'user_evaluation' AND eval_key = $2`,
          [TENANT, USER]
        )
      ).rows[0]?.revision ?? 0
    );

  beforeAll(async () => {
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    holder = new Client({ connectionString: dbUrl() });
    await holder.connect();
    const directory = new URL('../../../../migrations/core/postgresql/', import.meta.url);
    for (const file of freshInstallMigrationFiles(await readdir(directory))) {
      await holder.query('SET search_path TO public');
      await holder.query(
        renderPortableMigrationSql(await readFile(new URL(file, directory), 'utf8'), 'postgres')
      );
    }
    await holder.query('SET search_path TO public');
    await holder.query(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
       VALUES ($1, 'code-a', 'key-a', 'Tenant A', 1, 1)`,
      [TENANT]
    );
    pg = new PostgresAdapter({ connectionString: dbUrl(), partition: 'core' });
  });

  afterAll(async () => {
    await pg?.close();
    await holder?.end();
    if (created) await dropTestDatabase(admin, name);
    await admin?.end();
  });

  beforeEach(async () => {
    state.prior = false;
    state.crashAtBoundary = false;
    state.events = [];
    for (const table of ['dynamic_group_evaluations', 'core_event_outbox', 'identity_accounts']) {
      await holder.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [TENANT]);
    }
    await holder.query(`DELETE FROM identity_subjects WHERE tenant_id = $1`, [TENANT]);
    metadata = openCoreStore(TENANT);
    pii = openGuestStore('pii');
    state.core = observedCore(pg);
    state.pii = pii.adapter;
    metadata.db
      .prepare(
        `INSERT INTO custom_claim_schemas (
           id, tenant_id, field_key, display_label, field_type, cardinality, is_pii, is_required,
           is_active, operation_status, validation_rules, created_at, updated_at
         ) VALUES ('schema-employee_code', ?, 'employee_code', 'Employee code', 'string',
           'single', 0, 0, 1, 'active', NULL, 1, 1)`
      )
      .run(TENANT);
  });

  const created1 = [
    'boundary-begin:account=pending',
    'boundary-begin:account=pending',
    'lifecycle',
    'publish',
  ];

  it('new user: the account exists before every boundary; custom fields written', async () => {
    await expect(processImportedRow(runtime(), record, 2, options)).resolves.toMatchObject({
      outcome: 'created',
      userId: USER,
    });
    expect(state.events).toEqual(created1);
    expect((await account()).n).toBe('1');
    expect(JSON.parse((await account()).custom ?? '{}')).toMatchObject({
      employee_code: expect.objectContaining({ value: 'E1' }) as unknown,
    });
    expect(await boundaries()).toEqual([]);
    expect(await inputRevision()).toBeGreaterThan(0);
  });

  it('crash right after the Core account write: the retried row completes the account', async () => {
    state.crashAtBoundary = true;
    await expect(processImportedRow(runtime(), record, 2, options)).rejects.toThrow(
      'injected crash after the Core account write'
    );
    expect(state.events).toEqual(['boundary-begin:account=pending']);
    expect(await boundaries()).toEqual([]);
    const revisionBefore = await inputRevision();

    state.events = [];
    await expect(processImportedRow(runtime(), record, 2, options)).resolves.toMatchObject({
      outcome: 'created',
    });
    expect(state.events).toEqual(created1);
    expect((await account()).n).toBe('1');
    expect(JSON.parse((await account()).custom ?? '{}')).toMatchObject({
      employee_code: expect.objectContaining({ value: 'E1' }) as unknown,
    });
    expect(await boundaries()).toEqual([]);
    expect(await inputRevision()).toBeGreaterThan(revisionBefore);
  });

  it('replay after a deletion accepted in between: refused, nothing written', async () => {
    state.crashAtBoundary = true;
    await expect(processImportedRow(runtime(), record, 2, options)).rejects.toThrow(
      'injected crash after the Core account write'
    );
    const revisionBefore = await inputRevision();
    await holder.query(
      `UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE tenant_id = $1 AND user_id = $2`,
      [TENANT, USER]
    );
    state.events = [];
    await expect(processImportedRow(runtime(), record, 2, options)).rejects.toThrow(
      'canonical_account_removed'
    );
    expect(state.events).toEqual([]);
    expect(await boundaries()).toEqual([]);
    expect(await inputRevision()).toBe(revisionBefore);
  });
});
