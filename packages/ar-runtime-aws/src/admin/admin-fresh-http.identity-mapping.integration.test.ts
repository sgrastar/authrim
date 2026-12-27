// The admin console's attribute mapping reads, previews, explanations and saves on a fresh environment
// composed with the tenants profile (`m6_tenants`, mode `read_write`), end to end inside this
// runtime over SQLite stand-ins for its five databases and an in-memory KMS: for the platform
// tenant and for a tenant created through the API, each with its own key state. The PostgreSQL privileges are checked in
// admin-fresh-http.settings-profiles.postgres.test.ts.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  adminDirectoryWriterPrivileges,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  runtimeRolePrivileges,
} from '@authrim/ar-lib-core/db/runtime-role-permissions';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import { testIdentityMappingPages } from '../__tests__/identity-mapping-pages';
import { testIdentityMappingWrites } from '../__tests__/identity-mapping-writes';
import {
  ADMIN_ORIGIN,
  enrolAndSignInFirstAdmin,
  ORIGIN_VERIFY,
  sendAdminRequest,
} from '../__tests__/service-flow-screen-pages';
import { fencedCommits } from '../__tests__/settings-profile-pages';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSamlRuntime } from '../http-runtime';
import { createAwsKeyRuntimePorts } from '../keys/key-runtime-ports';
import { createKeyStateStore } from '../keys/key-state-store';
import { initializeSigningKeys } from '../keys/signing-key-seed';
import { initializeTenantSecrets } from '../keys/tenant-secrets';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';

const REPO_ROOT = resolve(__dirname, '../../../..');

// In files, so that a second runtime has connections of its own to them.
const directory = mkdtempSync(join(tmpdir(), 'authrim-identity-mapping-'));

function migrated(family: 'admin' | 'core' | 'pii' | 'control' | 'lookup') {
  const db = openSqlite(join(directory, `${family}.sqlite`));
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  db.exec(`PRAGMA foreign_keys = ${enforced(family) ? 'ON' : 'OFF'}`);
  return sqliteAdapter(db);
}

/** The columns of a SET list, whose expressions may hold commas and conditions of their own. */
function assigned(list: string): string[] {
  let depth = 0;
  let part = '';
  const parts: string[] = [];
  for (const [index, char] of [...list].entries()) {
    if (depth === 0 && list.startsWith(' WHERE ', index)) break;
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(part);
      part = '';
    } else part += char;
  }
  return [...parts, part].map((item) => item.trim().split(/\s*=/u)[0] ?? '');
}

/** The rights a write needs besides those to read. */
function rightsOf(sql: string): string[] {
  const text = sql.replace(/\s+/gu, ' ').trim();
  const [, verb, table] =
    /^(INSERT INTO|DELETE FROM|UPDATE) ([a-z_]+)/u.exec(text) ?? ([] as string[]);
  if (!verb || !table) return [];
  const updates = (list: string | undefined) =>
    assigned(list ?? '').map((column) => `UPDATE ${table}.${column}`);
  if (verb === 'DELETE FROM') return [`DELETE ${table}`];
  if (verb === 'UPDATE') return updates(/ SET (.*)$/u.exec(text)?.[1]);
  const conflict = / DO UPDATE SET (.*)$/u.exec(text)?.[1];
  return [`INSERT ${table}`, ...(conflict === undefined ? [] : updates(conflict))];
}

/** `database`, noting the rights of what is written over it. */
function recording(database: DatabaseAdapter, rights: Set<string>): DatabaseAdapter {
  const note = (sql: string) => rightsOf(sql).forEach((right) => rights.add(right));
  return {
    ...database,
    execute: (sql, params) => {
      note(sql);
      return database.execute(sql, params);
    },
    transaction: (run) =>
      database.transaction((tx) =>
        run({
          ...tx,
          execute: (sql, params) => {
            note(sql);
            return tx.execute(sql, params);
          },
        })
      ),
    batch: (statements, options) => {
      statements.forEach(({ sql }) => note(sql));
      return database.batch(statements, options);
    },
  };
}

const enforced = (family: string) => family === 'core' || family === 'admin';

/** Another connection to a database `migrated` made. */
function connected(family: 'admin' | 'core') {
  const db = openSqlite(join(directory, `${family}.sqlite`));
  db.exec('PRAGMA foreign_keys = ON');
  return sqliteAdapter(db);
}

const kms = memoryKms();
const commits = fencedCommits();
const admin = migrated('admin');
const core = migrated('core');
/** The rights the statements of the served runtime use, by database, as `<right> <table>[.<column>]`. */
const used = { admin: new Set<string>(), core: new Set<string>() };
const pii = migrated('pii');
const adapters: Record<string, DatabaseAdapter> = {
  'postgresql://runtime@db/admin': commits.watch(recording(admin, used.admin)),
  'postgresql://reader@db/core': core,
  'postgresql://writer@db/core': recording(core, used.core),
  'postgresql://reader@db/pii': pii,
  'postgresql://writer@db/pii': pii,
  'postgresql://runtime@db/control': migrated('control'),
  'postgresql://writer@db/lookup': migrated('lookup'),
};
const keys = new Map<string, string>();
const state = {
  putKey: vi.fn(async (input: { key: string; value: string }) => {
    keys.set(input.key, input.value);
  }),
  getKey: vi.fn(async (input: { key: string }) => keys.get(input.key) ?? null),
  deleteKey: vi.fn(async (input: { key: string }) => keys.delete(input.key)),
};
const allow = vi.fn(async () => ({
  allowed: true,
  remaining: 99,
  resetAt: Date.now() / 1000 + 60,
}));
// Holds the step-up requirements a refused save leaves.
const auth = {
  rateLimit: { check: allow },
  challenges: { forIdentity: () => ({ storeChallengeRpc: async () => ({ success: true }) }) },
} as unknown as AuthRuntimePorts;
const audit = createPostgresAuditRuntimePorts(
  {
    query: vi.fn(
      async (_sql: string, values: unknown[]) =>
        ({ rows: [{ id: values[1] }], rowCount: 1 }) as never
    ),
  },
  '*'
);
const store = generateAwsAdminAuditLogStore();

function runtime(profile: 'm0_setup' | 'm6_tenants', databases = adapters) {
  const tenants = profile === 'm6_tenants';
  const served = createAwsFreshAdminRuntime({
    config: { profile, mode: tenants ? 'read_write' : 'read_only', origin: ADMIN_ORIGIN },
    environmentName: 'env-identity-mapping-test',
    state,
    rateLimit: { check: allow },
    auth,
    audit,
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
    adminDatabaseUrl: 'postgresql://runtime@db/admin',
    adminCoreDatabaseUrl: 'postgresql://reader@db/core',
    adminPiiDatabaseUrl: 'postgresql://reader@db/pii',
    ...(tenants
      ? {
          adminCoreWriterDatabaseUrl: 'postgresql://writer@db/core',
          adminLookupWriterDatabaseUrl: 'postgresql://writer@db/lookup',
          adminPiiWriterDatabaseUrl: 'postgresql://writer@db/pii',
          controlDatabaseUrl: 'postgresql://runtime@db/control',
          adminAuditLogStore: store,
          tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } }),
          issuerOrigin: 'https://id.example.test',
          loginUiOrigin: 'https://login.id.example.test',
          tenantProvisioning: {
            tokenFamilyId: 'TokenFamilyIdFixture00',
            dataKeys: kms.port,
          },
        }
      : {}),
    loggingCursorHmacSecret: 'C'.repeat(43),
    assertStateReady: async () => undefined,
    createDatabase: (url: string) => {
      const adapter = databases[url];
      if (!adapter) throw new Error(`unexpected database ${url}`);
      return adapter;
    },
    // SQLite has no privilege catalogue.
    assertAdminGrantsReady: async () => undefined,
    assertCoreWriterGrantsReady: async () => undefined,
    assertLookupWriterGrantsReady: async () => undefined,
    assertPiiWriterGrantsReady: async () => undefined,
  });
  const { app } = createAwsSamlRuntime({
    tenants: [],
    platformAdmin: {
      tenantId: 'default',
      multiTenant: tenants,
      admin: served,
      ingress: { originVerifySecret: ORIGIN_VERIFY },
    },
  });
  return { admin: served, app };
}

/** The same runtime over a second connection to the Admin and the Core database. */
function secondRuntime() {
  const own = fencedCommits();
  const [ownAdmin, ownCore] = [own.watch(connected('admin')), connected('core')];
  const second = runtime('m6_tenants', {
    ...adapters,
    'postgresql://runtime@db/admin': ownAdmin,
    'postgresql://reader@db/core': ownCore,
    'postgresql://writer@db/core': ownCore,
  });
  return { app: second.app, commits: own, close: () => second.admin.close() };
}

describe('attribute mappings of a fresh environment at m6_tenants', () => {
  const served = runtime('m6_tenants');
  const secrets = createAwsKeyRuntimePorts({
    store: createKeyStateStore(core),
    dataKeys: kms.port,
    cacheTtlMs: 0,
  });
  let cookie = '';

  async function createTenant(id: string) {
    const created = await sendAdminRequest(served.app, '/api/admin/tenants', {
      cookie,
      body: { id, name: `Tenant ${id}` },
      headers: { 'idempotency-key': `create-${id}` },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(202);
  }

  beforeAll(async () => {
    const setup = runtime('m0_setup');
    cookie = await enrolAndSignInFirstAdmin({ admin, setup: setup.app, target: served.app });
    await setup.admin.close();
    // The setup runs as a role of its own.
    used.admin.clear();
    used.core.clear();
    await createTenant('acme');
    // As maintenance prepares the platform tenant (the API prepared the other one).
    const owner = { adapter: core, dataKeys: kms.port, tenantId: 'default' };
    await initializeSigningKeys({ ...owner, now: Date.now() });
    await initializeTenantSecrets({ ...owner, now: Date.now() });
  }, 60_000);
  afterAll(async () => {
    await served.admin.close();
    rmSync(directory, { recursive: true, force: true });
  });

  describe.each(['default', 'acme'])('for the tenant %s', (tenantId) => {
    testIdentityMappingPages(tenantId, () => ({
      app: served.app,
      cookie,
      admin,
      core,
      keys: secrets,
    }));
  });

  describe('saves', () => {
    testIdentityMappingWrites(() => ({
      app: served.app,
      cookie,
      admin,
      core,
      commits,
      createTenant,
      keys: secrets,
      second: secondRuntime,
    }));

    // The PostgreSQL suite runs them as the roles themselves.
    it('write only what the roles of the profile may, and use every right to change a mapping', () => {
      const granted = (privileges: ReturnType<typeof runtimeRolePrivileges>) =>
        new Set(
          privileges.map(
            ({ table, privilege, column }) => `${privilege} ${table}${column ? `.${column}` : ''}`
          )
        );
      const missing = (rights: Set<string>, has: Set<string>) =>
        [...rights].filter((right) => !has.has(right) && !has.has(right.replace(/\..*$/u, '')));
      const ofAdmin = granted(runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, 'tenants'));
      expect(missing(used.admin, ofAdmin)).toEqual([]);
      expect(
        missing(
          used.core,
          granted(adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'tenants'))
        )
      ).toEqual([]);
      const mapping = / (field_mapping_|schema_catalog|identity_mapping_reviews)/u;
      expect(
        [...ofAdmin].filter(
          (right) => mapping.test(right) && !right.startsWith('SELECT') && !used.admin.has(right)
        )
      ).toEqual([]);
    });
  });
});
