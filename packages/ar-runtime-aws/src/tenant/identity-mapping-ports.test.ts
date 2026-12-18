// The AWS identity mapping ports over a SQLite stand-in of the Admin database (the real Admin
// migration stream): they answer as the DB_ADMIN readers do for the same rows, serve their own
// tenant only, and count a mapping failure as the DB_ADMIN writer does.
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createIdentifierExceptionReader,
  loadDestinationProfileConsentDescriptor,
  loadIntrospectionMappingBinding,
  loadMappingBindingBySetId,
  loadResourceServerDestinationProfileDescriptor,
  NamedProfileRepository,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import {
  createAwsIdentityMappingReadPorts,
  createAwsIdentityMappingReviewWritePorts,
  createAwsNamedProfileReadPorts,
  IDENTITY_MAPPING_PORT_TENANT_REFUSED,
} from './identity-mapping-ports';
import {
  IDENTITY_MAPPING_READER_SELECT_COLUMNS,
  IDENTITY_MAPPING_REVIEW_WRITER_COLUMNS,
} from './identity-mapping-grant-columns';

type SQLInputValue = null | number | bigint | string | Uint8Array;
interface SQLiteDatabase {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    run(...params: SQLInputValue[]): { changes: number | bigint };
    get(...params: SQLInputValue[]): unknown;
    all(...params: SQLInputValue[]): unknown[];
  };
}
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (
    filename: string,
    options?: { enableForeignKeyConstraints?: boolean }
  ) => SQLiteDatabase;
};
type DatabaseSync = SQLiteDatabase;
/** The Admin seeding helpers the shared mapping tests use (loaded at run time, untyped here). */
interface MappingSeeds {
  seedMapping(
    db: SQLiteDatabase,
    input: { owner: string; id: string; scope?: unknown; profiles?: string[] }
  ): void;
  seedDestinationProfile(db: SQLiteDatabase, input: { owner: string; id: string }): void;
}
const FIXTURE = '../../../ar-lib-core/src/services/__tests__/identity-mapping-sqlite-fixture';
const loadSeeds = (): Promise<MappingSeeds> =>
  import(/* @vite-ignore */ new URL(`${FIXTURE}.ts`, import.meta.url).href);

const REPO_ROOT = resolve(__dirname, '../../../..');
const TENANT = 'default';

let db: DatabaseSync;
let admin: DatabaseAdapter;

function adapterOf(database: DatabaseSync): DatabaseAdapter {
  const bind = (params: unknown[] = []) => params.map((value) => value ?? null) as SQLInputValue[];
  return {
    query: async (sql: string, params?: unknown[]) => database.prepare(sql).all(...bind(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      database.prepare(sql).get(...bind(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => {
      const result = database.prepare(sql).run(...bind(params));
      return { success: true, rowsAffected: Number(result.changes) };
    },
  } as unknown as DatabaseAdapter;
}

function identifier(row: {
  id: string;
  tenant?: string;
  kind: 'stored_value' | 'source_value' | 'exception';
  scope: string;
  audience?: string;
  account: string;
  value?: string;
  action?: 'salt' | 'block';
  salt?: string;
}) {
  db.prepare(
    `INSERT INTO mapped_identifiers
       (id, tenant_id, record_kind, scope_name, audience, account_id, identifier_value,
        exception_action, salt_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`
  ).run(
    row.id,
    row.tenant ?? TENANT,
    row.kind,
    row.scope,
    row.audience ?? null,
    row.account,
    row.value ?? null,
    row.action ?? null,
    row.salt ?? null
  );
}

/** A Resource Server profile owned by the client `owner`, with one active version. */
function resourceServerProfile(input: {
  id: string;
  owner: string;
  tenant?: string;
  updatedAt?: number;
  state?: string;
}) {
  db.prepare(
    `INSERT INTO mapping_profiles (
       id, tenant_id, profile_kind, profile_type, profile_key, display_name, owner_scope_type,
       owner_scope_id, lifecycle_state, active_version_id, created_at, updated_at
     ) VALUES (?, ?, 'destination', 'resource_server', ?, ?, 'client', ?, ?, ?, 1, ?)`
  ).run(
    input.id,
    input.tenant ?? TENANT,
    `key-${input.id}`,
    `Profile ${input.id}`,
    input.owner,
    input.state ?? 'active',
    `${input.id}-v1`,
    input.updatedAt ?? 1
  );
  db.prepare(
    `INSERT INTO mapping_profile_versions (
       id, tenant_id, version_kind, profile_id, version_label, lifecycle_state, schema_hash,
       schema_json, details_json, created_at, updated_at
     ) VALUES (?, ?, 'destination_version', ?, 'v1', 'active', 'hash', ?, '{}', 1, 1)`
  ).run(
    `${input.id}-v1`,
    input.tenant ?? TENANT,
    input.id,
    JSON.stringify({
      destinationType: 'resource_server',
      claims: [{ claimName: 'active', required: true }, { claimName: 'email' }],
    })
  );
}

beforeEach(async () => {
  const { seedMapping, seedDestinationProfile } = await loadSeeds();
  db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/admin/d1/'))) db.exec(sql);
  admin = adapterOf(db);
  seedMapping(db, { owner: TENANT, id: 'own' });
  seedDestinationProfile(db, { owner: TENANT, id: 'profile-own' });
  seedMapping(db, { owner: 'platform', id: 'plat' });
  seedDestinationProfile(db, { owner: 'platform', id: 'profile-plat' });
  seedMapping(db, { owner: 'other', id: 'other' });
  seedDestinationProfile(db, { owner: 'other', id: 'profile-other' });
  // A Resource Server `rs-1` with its profile, and an introspection mapping that releases into it.
  resourceServerProfile({ id: 'rs-profile', owner: 'rs-1' });
  seedMapping(db, {
    owner: TENANT,
    id: 'introspection',
    scope: { protocol: 'introspection', role: 'authorization_server', clientId: 'rs-1' },
    profiles: ['rs-profile'],
  });
  identifier({
    id: 'a',
    kind: 'stored_value',
    scope: 'kept',
    audience: 'client-a',
    account: 'acct-1',
    value: 'KEPT',
  });
  identifier({ id: 'b', kind: 'source_value', scope: 'staff', account: 'acct-1', value: 'E-1' });
  identifier({
    id: 'c',
    kind: 'exception',
    scope: 'list',
    audience: '*',
    account: 'acct-1',
    action: 'salt',
    salt: 'old-idp',
  });
  identifier({
    id: 'd',
    tenant: 'other',
    kind: 'stored_value',
    scope: 'kept',
    audience: 'client-a',
    account: 'acct-1',
    value: 'OTHER',
  });
});

describe('createAwsIdentityMappingReadPorts', () => {
  const ports = () => createAwsIdentityMappingReadPorts({ tenantId: TENANT, reader: admin });

  it.each([
    ['the tenant', 'set-own', 'tenant_default' as const],
    ['the platform', 'set-plat', 'platform_default' as const],
  ])("reads a set %s owns as DB_ADMIN's reader does", async (_name, setId, tier) => {
    const expected = await loadMappingBindingBySetId({
      adapter: admin,
      tenantId: TENANT,
      setId,
      tier,
      protocol: 'oidc',
      role: 'op',
      clientId: 'client-a',
    });
    await expect(
      ports().loadBinding({ tenantId: TENANT, setId, tier, clientId: 'client-a' })
    ).resolves.toEqual(expected);
  });

  it("refuses another tenant's set as missing, as the reader does", async () => {
    await expect(
      ports().loadBinding({ tenantId: TENANT, setId: 'set-other', tier: 'tenant_default' })
    ).rejects.toMatchObject({ code: 'set_missing' });
  });

  it('reads Destination Profiles under the tenant or the platform, never another tenant', async () => {
    for (const [owner, profileId] of [
      [TENANT, 'profile-own'],
      ['platform', 'profile-plat'],
    ]) {
      await expect(ports().loadDestinationProfile({ tenantId: owner, profileId })).resolves.toEqual(
        await loadDestinationProfileConsentDescriptor(admin, owner, profileId)
      );
    }
    await expect(
      ports().loadDestinationProfile({ tenantId: TENANT, profileId: 'profile-other' })
    ).resolves.toBeNull();
    await expect(
      ports().loadDestinationProfile({ tenantId: 'other', profileId: 'profile-other' })
    ).rejects.toThrow(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
  });

  it('reads stored identifiers, source values and exceptions of the tenant only', async () => {
    const p = ports();
    await expect(
      p.lookupStoredIdentifier({
        tenantId: TENANT,
        store: 'kept',
        audience: 'client-a',
        accountId: 'acct-1',
      })
    ).resolves.toBe('KEPT');
    await expect(
      p.lookupSourceValue({ tenantId: TENANT, source: 'staff', accountId: 'acct-1' })
    ).resolves.toBe('E-1');
    await expect(
      p.lookupException({ tenantId: TENANT, list: 'list', accountId: 'acct-1', audience: 'x' })
    ).resolves.toEqual(await createIdentifierExceptionReader(admin, TENANT)('list', 'acct-1', 'x'));
    await expect(
      p.lookupStoredIdentifier({
        tenantId: 'other',
        store: 'kept',
        audience: 'client-a',
        accountId: 'acct-1',
      })
    ).rejects.toThrow(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
    await expect(
      p.lookupSourceValue({ tenantId: 'other', source: 'staff', accountId: 'acct-1' })
    ).rejects.toThrow(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
    await expect(
      p.lookupException({ tenantId: 'other', list: 'list', accountId: 'acct-1', audience: 'x' })
    ).rejects.toThrow(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
    await expect(
      p.loadBinding({ tenantId: 'other', setId: 'set-other', tier: 'tenant_default' })
    ).rejects.toThrow(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
  });

  it("reads a Resource Server's profile and introspection mapping as DB_ADMIN's readers do", async () => {
    const profile = await ports().loadResourceServerProfile!({
      tenantId: TENANT,
      resourceServerId: 'rs-1',
    });
    expect(profile).toEqual(
      await loadResourceServerDestinationProfileDescriptor(admin, TENANT, 'rs-1')
    );
    expect(profile).toMatchObject({ profileId: 'rs-profile', destinationType: 'resource_server' });
    const binding = await ports().loadIntrospectionBinding!({
      tenantId: TENANT,
      resourceServerId: 'rs-1',
      destinationProfileId: 'rs-profile',
    });
    expect(binding).toEqual(
      await loadIntrospectionMappingBinding(admin, TENANT, 'rs-1', 'rs-profile')
    );
    expect(binding).toMatchObject({ fieldMappingSetId: 'set-introspection' });
  });

  it('answers none for a client that owns no profile, or a mapping of another client', async () => {
    await expect(
      ports().loadResourceServerProfile!({ tenantId: TENANT, resourceServerId: 'rs-2' })
    ).resolves.toBeNull();
    await expect(
      ports().loadIntrospectionBinding!({
        tenantId: TENANT,
        resourceServerId: 'rs-2',
        destinationProfileId: 'rs-profile',
      })
    ).resolves.toBeNull();
  });

  it('reads the one active profile of a client; an inactive one is not read', async () => {
    // A second active profile of the same client is refused by the Admin schema itself, so the
    // reader's ambiguity refusal can only be met by rows written around it.
    expect(() => resourceServerProfile({ id: 'rs-profile-2', owner: 'rs-1' })).toThrow(/UNIQUE/u);
    resourceServerProfile({ id: 'rs-profile-draft', owner: 'rs-1', state: 'draft' });
    await expect(
      ports().loadResourceServerProfile!({ tenantId: TENANT, resourceServerId: 'rs-1' })
    ).resolves.toMatchObject({ profileId: 'rs-profile' });
    await expect(
      ports().loadResourceServerProfile!({
        tenantId: TENANT,
        resourceServerId: 'rs-1',
        profileId: 'rs-profile-draft',
      })
    ).resolves.toBeNull();
  });

  it("never reads another tenant's Resource Server profile or mapping", async () => {
    resourceServerProfile({ id: 'rs-profile-other', owner: 'rs-1', tenant: 'other' });
    await expect(
      ports().loadResourceServerProfile!({ tenantId: 'other', resourceServerId: 'rs-1' })
    ).rejects.toThrow(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
    await expect(
      ports().loadIntrospectionBinding!({
        tenantId: 'other',
        resourceServerId: 'rs-1',
        destinationProfileId: 'rs-profile-other',
      })
    ).rejects.toThrow(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
    // The tenant's own read does not see it either.
    await expect(
      ports().loadResourceServerProfile!({
        tenantId: TENANT,
        resourceServerId: 'rs-1',
        profileId: 'rs-profile-other',
      })
    ).resolves.toBeNull();
  });

  it('cannot be made without a tenant', () => {
    expect(() => createAwsIdentityMappingReadPorts({ tenantId: '', reader: admin })).toThrow(
      IDENTITY_MAPPING_PORT_TENANT_REFUSED
    );
  });

  it('reads only the columns its grants name', async () => {
    const seen: string[] = [];
    const recording = {
      query: async (sql: string, params?: unknown[]) => {
        seen.push(sql);
        return admin.query(sql, params);
      },
      queryOne: async (sql: string, params?: unknown[]) => {
        seen.push(sql);
        return admin.queryOne(sql, params);
      },
    } as unknown as DatabaseAdapter;
    const p = createAwsIdentityMappingReadPorts({ tenantId: TENANT, reader: recording });
    await p.loadBinding({ tenantId: TENANT, setId: 'set-own', tier: 'tenant_default' });
    await p.loadDestinationProfile({ tenantId: 'platform', profileId: 'profile-plat' });
    await p.lookupStoredIdentifier({ tenantId: TENANT, store: 'k', audience: 'a', accountId: 'x' });
    await p.lookupSourceValue({ tenantId: TENANT, source: 's', accountId: 'x' });
    await p.lookupException({ tenantId: TENANT, list: 'l', accountId: 'x', audience: 'a' });
    await p.loadResourceServerProfile!({ tenantId: TENANT, resourceServerId: 'rs-1' });
    await p.loadIntrospectionBinding!({
      tenantId: TENANT,
      resourceServerId: 'rs-1',
      destinationProfileId: 'rs-profile',
    });
    const tables = new Set(Object.keys(IDENTITY_MAPPING_READER_SELECT_COLUMNS));
    for (const sql of seen) {
      expect(sql).not.toMatch(/SELECT\s+\*/iu);
      for (const [, table] of sql.matchAll(/(?:FROM|JOIN)\s+([a-z_]+)/giu))
        expect(tables.has(table)).toBe(true);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/iu);
    }
  });
});

describe('createAwsIdentityMappingReviewWritePorts', () => {
  const failure = {
    tenantId: TENANT,
    clientId: 'client-a',
    code: 'set_missing',
    tier: 'client' as const,
    setId: 'set-1',
  };

  it('counts each failure on one row, as the DB_ADMIN writer does', async () => {
    const ports = createAwsIdentityMappingReviewWritePorts({ tenantId: TENANT, writer: admin });
    await ports.recordFailure({ ...failure, now: 1_000 });
    await ports.recordFailure({ ...failure, now: 2_000 });
    expect(
      db
        .prepare(
          `SELECT item_kind, status, client_id, failure_code, mapping_tier, mapping_set_id,
                  occurrence_count, first_at, last_at FROM identity_mapping_reviews`
        )
        .all()
    ).toEqual([
      {
        item_kind: 'failure_aggregate',
        status: 'open',
        client_id: 'client-a',
        failure_code: 'set_missing',
        mapping_tier: 'client',
        mapping_set_id: 'set-1',
        occurrence_count: 2,
        first_at: 1_000,
        last_at: 2_000,
      },
    ]);
  });

  it("refuses another tenant's failure before writing", async () => {
    const ports = createAwsIdentityMappingReviewWritePorts({ tenantId: TENANT, writer: admin });
    await expect(ports.recordFailure({ ...failure, tenantId: 'other' })).rejects.toThrow(
      IDENTITY_MAPPING_PORT_TENANT_REFUSED
    );
    expect(db.prepare('SELECT COUNT(*) AS n FROM identity_mapping_reviews').get()).toEqual({
      n: 0,
    });
  });

  it('names exactly the columns the statement inserts and updates', async () => {
    const statements: string[] = [];
    const ports = createAwsIdentityMappingReviewWritePorts({
      tenantId: TENANT,
      writer: {
        execute: async (sql: string, params?: unknown[]) => {
          statements.push(sql);
          return admin.execute(sql, params);
        },
      },
    });
    await ports.recordFailure(failure);
    const [sql] = statements;
    const inserted = /\(([^)]*)\)\s*VALUES/u
      .exec(sql)?.[1]
      .split(',')
      .map((column) => column.trim())
      .sort();
    expect(inserted).toEqual([
      ...IDENTITY_MAPPING_REVIEW_WRITER_COLUMNS.identity_mapping_reviews.insert,
    ]);
    const updated = [...sql.matchAll(/^\s*([a-z_]+)=/gmu)].map((match) => match[1]).sort();
    expect(updated).toEqual([
      ...IDENTITY_MAPPING_REVIEW_WRITER_COLUMNS.identity_mapping_reviews.update,
    ]);
  });
});

describe('createAwsNamedProfileReadPorts', () => {
  it("reads the tenant's own profile and refuses another tenant", async () => {
    const created = await new NamedProfileRepository(admin, 'session_profile').create(
      TENANT,
      { name: 'Short sessions', values: { session_ttl: 600 } },
      null
    );
    if (created.status !== 'created') throw new Error(created.status);
    const id = created.profile.id;
    const ports = createAwsNamedProfileReadPorts({ tenantId: TENANT, settingsReader: admin });
    await expect(
      ports.findTenantProfile({ kind: 'session', tenantId: TENANT, id })
    ).resolves.toMatchObject({ values: { session_ttl: 600 } });
    await expect(
      ports.findTenantProfile({ kind: 'session', tenantId: 'other', id })
    ).rejects.toThrow(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
    await expect(
      ports.findTenantOverride({ kind: 'session', tenantId: 'other', platformProfileId: 'psp_x' })
    ).rejects.toThrow(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
    await expect(
      ports.findPlatformProfile({ kind: 'session', id: 'not-a-platform-id' })
    ).resolves.toBeNull();
  });
});
