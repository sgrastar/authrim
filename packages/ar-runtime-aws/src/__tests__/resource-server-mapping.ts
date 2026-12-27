// The mapping rows of an app that asks for introspection: its Resource Server profile and the
// introspection mapping releasing an email address into it, written through an Admin adapter of
// either engine; and a mapping an app may choose that needs a salt nobody imported. Not a test file
// itself.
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
  await copyRows(source, admin, mappingRows(id));
}

/**
 * Adds a mapping of the tenant that makes an identifier with an imported salt the tenant does not
 * have: an app may choose it (its set ID is answered), and no sign-in can be served with it.
 */
export function addSaltedMapping(
  admin: DatabaseAdapter,
  mapping: Omit<ResourceServerMapping, 'clientId'>
): Promise<string> {
  return addMappingWithStep(admin, mapping, {
    operation: 'persistent_identifier',
    parameters_json:
      '{"input":"account","format":"plain","algorithm":"authrim_sha256","salt":"imported"}',
    inputs: [],
  });
}

/** Adds a mapping of the tenant that releases a hash of the email address: its set ID. */
export function addHashedMapping(
  admin: DatabaseAdapter,
  mapping: Omit<ResourceServerMapping, 'clientId'>
): Promise<string> {
  return addMappingWithStep(admin, mapping, {
    operation: 'hash',
    parameters_json: '{"encoding":"hex"}',
  });
}

/** Adds a mapping of the tenant and its profile, with `step` in place of the mapping's one step. */
async function addMappingWithStep(
  admin: DatabaseAdapter,
  { id, tenantId }: Omit<ResourceServerMapping, 'clientId'>,
  step: object
): Promise<string> {
  const seeds = await loadMappingSeeds();
  const source = seeds.openAdminDatabase();
  const profileId = `profile-${id}`;
  seeds.seedMapping(source, { owner: tenantId, id, profiles: [profileId] });
  seeds.seedDestinationProfile(source, { owner: tenantId, id: profileId });
  const stored = source
    .prepare('SELECT authoring_graph_json AS graph FROM field_mapping_versions WHERE id = ?')
    .get(`ver-${id}`) as { graph: string };
  const graph = JSON.parse(stored.graph) as { rules: Array<{ steps: object[] }> };
  Object.assign(graph.rules[0]?.steps[0] ?? {}, step);
  source
    .prepare('UPDATE field_mapping_versions SET authoring_graph_json = ? WHERE id = ?')
    .run(JSON.stringify(graph), `ver-${id}`);
  await copyRows(source, admin, [
    ['mapping_profiles', profileId],
    ['mapping_profile_versions', `${profileId}-v1`],
    ...mappingRows(id),
  ]);
  return `set-${id}`;
}

async function copyRows(
  source: SQLiteDatabase,
  admin: DatabaseAdapter,
  rows: ReadonlyArray<readonly [table: string, id: string]>
): Promise<void> {
  for (const [table, rowId] of rows) {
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
