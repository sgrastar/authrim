// The mapping rows of an app that asks for introspection: its Resource Server profile and the
// introspection mapping releasing an email address into it, written through an Admin adapter of
// either engine. Not a test file itself.
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { SQLiteDatabase } from './sqlite-adapter';

/** The Admin seeding helpers the shared mapping tests use (loaded at run time, untyped here). */
interface MappingSeeds {
  openAdminDatabase(): SQLiteDatabase;
  seedMapping(
    db: SQLiteDatabase,
    input: { owner: string; id: string; scope?: unknown; profiles?: string[] }
  ): void;
  seedDestinationProfile(db: SQLiteDatabase, input: { owner: string; id: string }): void;
}
const FIXTURE = '../../../ar-lib-core/src/services/__tests__/identity-mapping-sqlite-fixture';
export const loadMappingSeeds = (): Promise<MappingSeeds> =>
  import(/* @vite-ignore */ new URL(`${FIXTURE}.ts`, import.meta.url).href);

/** The rows `seedMapping` writes for one id, in foreign key order. */
const mappingRows = (id: string) =>
  [
    ['schema_catalogs', `catalog-def-${id}`],
    ['schema_catalog_versions', `catalog-${id}`],
    ['field_mapping_sets', `set-${id}`],
    ['field_mapping_versions', `ver-${id}`],
  ] as const;

/** A profile that allows the email address: sensitive, and only with a scope. Else it does not. */
const profileSchema = (allowsEmail: boolean) =>
  JSON.stringify({
    destinationType: 'resource_server',
    claims: [
      { claimName: 'active', required: true },
      {
        claimName: 'email',
        ...(allowsEmail ? { classification: 'pii', requiredScopes: ['email'] } : {}),
      },
    ],
  });

export interface ResourceServerMapping {
  id: string;
  tenantId: string;
  clientId: string;
}

/** Whether the app's profile allows what its mapping releases. */
export async function allowMappedEmail(
  admin: DatabaseAdapter,
  { id, tenantId }: ResourceServerMapping,
  allowed: boolean
): Promise<void> {
  await admin.execute(
    'UPDATE mapping_profile_versions SET schema_json = ? WHERE tenant_id = ? AND id = ?',
    [profileSchema(allowed), tenantId, `rs-${id}-v1`]
  );
}

/** Adds the profile, which allows the email address, and the mapping of `clientId`. */
export async function addResourceServerMapping(
  admin: DatabaseAdapter,
  mapping: ResourceServerMapping
): Promise<void> {
  const { id, tenantId, clientId } = mapping;
  const profileId = `rs-${id}`;
  await admin.execute(
    `INSERT INTO mapping_profiles (
       id, tenant_id, profile_kind, profile_type, profile_key, display_name, owner_scope_type,
       owner_scope_id, lifecycle_state, active_version_id, created_at, updated_at
     ) VALUES (?, ?, 'destination', 'resource_server', ?, ?, 'client', ?, 'active', ?, 1, 1)`,
    [profileId, tenantId, `key-${id}`, `Profile ${id}`, clientId, `${profileId}-v1`]
  );
  await admin.execute(
    `INSERT INTO mapping_profile_versions (
       id, tenant_id, version_kind, profile_id, version_label, lifecycle_state, schema_hash,
       schema_json, details_json, created_at, updated_at
     ) VALUES (?, ?, 'destination_version', ?, 'v1', 'active', 'hash', ?, '{}', 1, 1)`,
    [`${profileId}-v1`, tenantId, profileId, profileSchema(true)]
  );
  const seeds = await loadMappingSeeds();
  const source = seeds.openAdminDatabase();
  seeds.seedMapping(source, {
    owner: tenantId,
    id,
    scope: { protocol: 'introspection', role: 'authorization_server', clientId },
    profiles: [profileId],
  });
  for (const [table, rowId] of mappingRows(id)) {
    const row = source.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(rowId) as Record<
      string,
      unknown
    >;
    const columns = Object.keys(row);
    await admin.execute(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      columns.map((column) => row[column])
    );
  }
}
