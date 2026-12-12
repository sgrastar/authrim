/** Connection instances are tenant-owned, even when their copied flow definition is protected. */
import {
  captureRpPolicy,
  installRpPolicy,
  type RpPolicySnapshot,
} from './tenant-service-flow-rp-settings';
import type { TenantRpCopies } from './tenant-service-flow-presets';
import {
  ClientRepository,
  PLATFORM_MAPPING_TENANT_ID,
  loadMappingBindingBySetId,
  type CreateClientInput,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import {
  hashStableJson,
  IdentityMappingControlPlaneRepository,
} from './identity-mapping-control-plane';
import {
  contentFromStoredVersion,
  toVersionInput,
  type MappingSetContent,
} from './identity-mapping-set-facade-content';
import { validateContent } from './identity-mapping-set-facade';
import {
  mappingSetActivationScope,
  mappingSetDestination,
} from './identity-mapping-set-destination';
import { validateRedirectUriList } from './admin-clients';

type Row = Record<string, unknown>;
type ProfileTable =
  | 'mapping_profiles'
  | 'mapping_profile_versions'
  | 'schema_catalogs'
  | 'schema_catalog_versions';
export interface TenantRpSnapshot {
  ids: Record<string, string>;
  clients: Array<{
    sourceId: string;
    clientId: string;
    input: CreateClientInput;
    advanced: Row;
    policy?: RpPolicySnapshot;
  }>;
  mappings: Array<{
    row: Row;
    versionId: string;
    content: MappingSetContent;
    ids: Record<string, string>;
    profiles: Partial<Record<ProfileTable, Row[]>>;
    clientId: string;
    activationScope: Row;
  }>;
}
const object = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const decode = (value: unknown): unknown => (typeof value === 'string' ? JSON.parse(value) : value);
const strings = (value: unknown): string[] => {
  const decoded = decode(value);
  return Array.isArray(decoded)
    ? decoded.filter((item): item is string => typeof item === 'string')
    : [];
};
function walk(value: unknown, visit: (key: string, value: unknown) => void) {
  if (Array.isArray(value)) for (const item of value) walk(item, visit);
  else
    for (const [key, item] of Object.entries(object(value))) {
      visit(key, item);
      walk(item, visit);
    }
}

function replaceIds(value: unknown, ids: Record<string, string>): unknown {
  if (typeof value === 'string') return Object.hasOwn(ids, value) ? ids[value] : value;
  if (Array.isArray(value)) return value.map((item) => replaceIds(item, ids));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceIds(item, ids)])
    );
  return value;
}

export async function captureTenantRps(
  db: DatabaseAdapter,
  admin: DatabaseAdapter,
  sourceTenant: string,
  clientIds: Set<string>,
  choices: TenantRpCopies,
  references: (value: unknown) => void,
  env?: Env
): Promise<TenantRpSnapshot> {
  const result: TenantRpSnapshot = {
    ids: Object.create(null) as Record<string, string>,
    clients: [],
    mappings: [],
  };
  const mapId = (id: string) => (result.ids[id] ??= crypto.randomUUID());
  if (
    choices.length !== clientIds.size ||
    new Set(choices.map((item) => item.source_client_id)).size !== choices.length ||
    choices.some((item) => !clientIds.has(item.source_client_id))
  )
    throw new Error('Configure each selected RP once, using its own name and redirect URIs');
  const repository = new IdentityMappingControlPlaneRepository(admin, () => Date.now(), db);
  for (const id of clientIds) mapId(id);
  for (const choice of choices) {
    const validation = validateRedirectUriList(choice.redirect_uris, 'redirect_uris', false);
    if (!validation.ok) throw new Error(validation.error);
    // Explicit public settings only. No source credentials, keys, callback/origin registry or trust grant.
    const source = await db.queryOne<Row>(
      `SELECT client_id,client_name,application_type,enabled,
      token_endpoint_auth_method,grant_types,response_types,scope,require_pkce,identity_mapping,
      browser_public_client_mode,browser_refresh_token_policy,information_release_consent,
      id_token_signed_response_alg,request_object_signing_alg,token_endpoint_auth_signing_alg,
      authorization_signed_response_alg,authorization_encrypted_response_alg,authorization_encrypted_response_enc,
      userinfo_signed_response_alg,tls_client_certificate_bound_access_tokens,minimum_ial,subject_type FROM oauth_clients WHERE tenant_id=? AND client_id=?
      AND agent_access_registration_mode IS NULL`,
      [sourceTenant, choice.source_client_id]
    );
    if (!source) throw new Error('The selected RP is unavailable');
    const method =
      typeof source.token_endpoint_auth_method === 'string'
        ? source.token_endpoint_auth_method
        : 'client_secret_basic';
    const input: CreateClientInput = {
      client_id: mapId(choice.source_client_id),
      client_name: choice.name,
      application_type: source.application_type as CreateClientInput['application_type'],
      redirect_uris: [...choice.redirect_uris],
      grant_types: strings(source.grant_types),
      response_types: strings(source.response_types),
      scope: typeof source.scope === 'string' ? source.scope : null,
      token_endpoint_auth_method: method as CreateClientInput['token_endpoint_auth_method'],
      require_pkce: Number(source.require_pkce) === 1,
      subject_type: source.subject_type as CreateClientInput['subject_type'],
      minimum_ial: source.minimum_ial as CreateClientInput['minimum_ial'],
      tls_client_certificate_bound_access_tokens:
        Number(source.tls_client_certificate_bound_access_tokens) === 1,
      browser_public_client_mode:
        source.browser_public_client_mode as CreateClientInput['browser_public_client_mode'],
      browser_refresh_token_policy:
        source.browser_refresh_token_policy as CreateClientInput['browser_refresh_token_policy'],
      information_release_consent: decode(
        source.information_release_consent
      ) as CreateClientInput['information_release_consent'],
      identity_mapping: decode(source.identity_mapping) as CreateClientInput['identity_mapping'],
      // Activation is a separate, existing administrative operation with its own readiness/L2 gates.
      enabled: false,
    };
    for (const key of [
      'id_token_signed_response_alg',
      'token_endpoint_auth_signing_alg',
      'authorization_signed_response_alg',
      'authorization_encrypted_response_alg',
      'authorization_encrypted_response_enc',
      'userinfo_signed_response_alg',
    ] as const) {
      if (typeof source[key] === 'string') input[key] = source[key];
    }
    result.clients.push({
      sourceId: choice.source_client_id,
      clientId: String(input.client_id),
      input,
      advanced: { request_object_signing_alg: source.request_object_signing_alg ?? null },
    });
    const selector = object(input.identity_mapping);
    const setId = selector.fieldMappingSetId;
    if (typeof setId !== 'string') continue;
    const row = await admin.queryOne<Row>(
      'SELECT * FROM field_mapping_sets WHERE id=? AND is_template=0',
      [setId]
    );
    if (!row || ![sourceTenant, PLATFORM_MAPPING_TENANT_ID].includes(String(row.tenant_id)))
      throw new Error('The RP mapping is unavailable');
    const binding = await loadMappingBindingBySetId({
      adapter: admin,
      tenantId: sourceTenant,
      setId,
      tier: 'client',
      protocol: 'oidc',
      role: 'op',
      clientId: choice.source_client_id,
      ...(typeof selector.fieldMappingVersionId === 'string'
        ? { versionId: selector.fieldMappingVersionId }
        : {}),
    });
    // A platform-shared mapping remains subject to platform policy; it is not turned into a tenant-owned override.
    if (row.tenant_id === PLATFORM_MAPPING_TENANT_ID) continue;
    const [version] = await repository.listFieldMappingVersions(sourceTenant, setId, {
      versionId: binding.fieldMappingVersionId,
    });
    if (!version) throw new Error('The RP mapping version is unavailable');
    const profileIds = new Set<string>();
    const ids: Record<string, string> = Object.create(null) as Record<string, string>;
    const localId = (id: string) => (ids[id] ??= crypto.randomUUID());
    const profiles: Partial<Record<ProfileTable, Row[]>> = {};
    for (const key of ['sourceProfileId', 'destinationProfileId']) {
      if (typeof selector[key] === 'string') profileIds.add(selector[key]);
    }
    const content = contentFromStoredVersion(version);
    const catalogVersion = await admin.queryOne<Row>(
      "SELECT * FROM schema_catalog_versions WHERE tenant_id=? AND id=? AND version_kind='catalog_version'",
      [sourceTenant, content.catalogVersionId]
    );
    if (catalogVersion) {
      const catalog = await admin.queryOne<Row>(
        "SELECT * FROM schema_catalogs WHERE tenant_id=? AND id=? AND catalog_kind='field_catalog'",
        [sourceTenant, catalogVersion.catalog_id]
      );
      if (!catalog) throw new Error('The RP mapping catalog is unavailable');
      const entries = (decode(catalogVersion.entries_json ?? '[]') as Row[]) ?? [];
      profiles.schema_catalogs = [catalog];
      profiles.schema_catalog_versions = [catalogVersion];
      for (const entryRow of [catalog, catalogVersion, ...entries]) {
        if (entryRow && typeof entryRow.id === 'string') localId(entryRow.id);
      }
      references(entries);
    } else if (!(await repository.getCatalogVersion(sourceTenant, content.catalogVersionId))) {
      throw new Error('The RP mapping catalog is unavailable');
    }

    references(content);
    walk(content, (key, value) => {
      if (
        ['profileId', 'sourceProfileId', 'destinationProfileId'].includes(key) &&
        typeof value === 'string'
      )
        profileIds.add(value);
    });
    for (const id of content.sourceProfileIds ?? []) profileIds.add(id);
    localId(setId);
    localId(version.id);
    for (const id of profileIds) {
      let found = false;
      for (const profileKind of ['source', 'destination'] as const) {
        const profileRow = await admin.queryOne<Row>(
          "SELECT * FROM mapping_profiles WHERE tenant_id=? AND id=? AND profile_kind=? AND lifecycle_state='active'",
          [sourceTenant, id, profileKind]
        );
        if (!profileRow) continue;
        if (
          profileRow.owner_scope_type === 'client' &&
          profileRow.owner_scope_id !== choice.source_client_id
        )
          throw new Error('The RP output profile belongs to another connection');
        found = true;
        const versionKind =
          profileKind === 'source' ? 'source_version' : 'destination_version';
        const profileVersion = await admin.queryOne<Row>(
          "SELECT * FROM mapping_profile_versions WHERE tenant_id=? AND profile_id=? AND id=? AND version_kind=? AND lifecycle_state='active'",
          [sourceTenant, id, profileRow.active_version_id, versionKind]
        );
        if (!profileVersion) throw new Error('The RP attribute profile has no active version');
        localId(id);
        localId(String(profileVersion.id));
        references(decode(profileVersion.schema_json));
        (profiles.mapping_profiles ??= []).push(profileRow);
        const existingDetails = object(decode(profileVersion.details_json ?? '{}'));
        const { source_metadata: _sourceMeta, ...portableDetails } = existingDetails;
        (profiles.mapping_profile_versions ??= []).push({
          ...profileVersion,
          details_json: JSON.stringify(portableDetails),
        });
      }
      if (!found) throw new Error(`The RP attribute profile is unavailable: ${id}`);
    }
    input.identity_mapping = replaceIds(
      input.identity_mapping,
      ids
    ) as CreateClientInput['identity_mapping'];
    result.mappings.push({
      row,
      versionId: version.id,
      content,
      ids,
      profiles,
      clientId: String(input.client_id),
      activationScope: binding.activationScope,
    });
  }
  if (env)
    for (const client of result.clients) {
      const mapping = result.mappings.find((item) => item.clientId === client.clientId);
      const ids = new Set(mapping ? Object.keys(mapping.ids) : []);
      const selector = object(client.input.identity_mapping);
      if (typeof selector.fieldMappingSetId === 'string') ids.add(selector.fieldMappingSetId);
      client.policy = await captureRpPolicy(
        env,
        admin,
        sourceTenant,
        client.sourceId,
        client.input,
        ids
      );
      references(client.policy);
    }
  return result;
}

export async function installTenantRpMappings(
  admin: DatabaseAdapter,
  core: DatabaseAdapter,
  tenantId: string,
  snapshot: TenantRpSnapshot,
  rewrite: (value: unknown) => unknown,
  actor: string,
  now: number,
  env?: Env
): Promise<void> {
  const repository = new IdentityMappingControlPlaneRepository(
    admin,
    () => now * 1000,
    core,
    undefined,
    env
  );
  for (const item of snapshot.mappings) {
    const localRewrite = (value: unknown) => rewrite(replaceIds(value, item.ids));
    const maps = (row: Row): Row => {
      const result = { ...row };
      for (const [key, value] of Object.entries(result)) {
        if (key.endsWith('_json') && value !== null)
          result[key] = JSON.stringify(localRewrite(decode(value)));
        else result[key] = localRewrite(value);
      }
      result.tenant_id = tenantId;
      result.created_at = now * 1000;
      result.updated_at = now * 1000;
      return result;
    };
    const statements = [];
    for (const table of [
      'schema_catalogs',
      'schema_catalog_versions',
      'mapping_profiles',
      'mapping_profile_versions',
    ] as const) {
      for (const source of item.profiles[table] ?? []) {
        const row = maps(source);
        // The new profile is owned by the destination tenant, without a source-tenant owner identity.
        if ('owner_scope_type' in row) {
          if (row.owner_scope_type === 'tenant')
            row.owner_scope_id = row.owner_scope_id === null ? null : tenantId;
          if (row.owner_scope_type === 'client' && row.owner_scope_id !== item.clientId)
            throw new Error('RP profile belongs to another connection');
        }
        if ('catalog_key' in row)
          row.catalog_key = `${String(row.catalog_key).slice(0, 120)}-${item.clientId}`;
        if ('schema_hash' in row && row.schema_json)
          row.schema_hash = await hashStableJson(decode(row.schema_json));
        if ('profile_key' in row)
          row.profile_key = `${String(row.profile_key).slice(0, 120)}-${item.clientId}`;
        if ('base_profile_id' in row) row.base_profile_id = null;
        const keys = Object.keys(row);
        if (!keys.every((key) => /^[a-z_]+$/.test(key))) throw new Error('Invalid profile column');
        statements.push({
          sql: `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) ON CONFLICT(id) DO NOTHING`,
          params: keys.map((key) => row[key]),
        });
      }
    }
    if (statements.length) await admin.batch(statements);

    const catalog = item.profiles.schema_catalogs?.[0];
    const catalogVersion = item.profiles.schema_catalog_versions?.[0];
    if (catalog && catalogVersion) {
      const rawEntries = (decode(maps(catalogVersion).entries_json ?? '[]') as Row[]) ?? [];
      const entries = rawEntries.map((row) => ({
        id: row.stable_field_id,
        namespace: row.namespace,
        path: row.path,
        targetType: row.target_taxonomy,
        valueType: row.value_type,
        cardinality: row.cardinality,
        classification: row.classification,
        aliases: decode(row.aliases_json ?? '[]'),
        ...object(decode(row.validation_json ?? '{}')),
        ...(row.ui_group_key ? { uiGroupKey: row.ui_group_key } : {}),
        ...(row.ui_group_label ? { uiGroupLabel: row.ui_group_label } : {}),
        uiGroupOrder: row.ui_group_order ?? 0,
        uiFieldOrder: row.ui_field_order ?? 0,
        ...(row.examples_json ? { examples: decode(row.examples_json) } : {}),
        ...(row.note ? { note: row.note } : {}),
      }));
      const bundleHash = await hashStableJson({
        catalogKey: `${String(catalog.catalog_key).slice(0, 120)}-${item.clientId}`,
        versionLabel: catalogVersion.version_label,
        entries,
      });
      await admin.execute(
        "UPDATE schema_catalog_versions SET bundle_hash=? WHERE tenant_id=? AND id=? AND version_kind='catalog_version'",
        [bundleHash, tenantId, localRewrite(catalogVersion.id)]
      );
    }
    const setId = String(localRewrite(item.row.id)),
      versionId = String(localRewrite(item.versionId));
    const active = await repository.findFieldMappingSetState(tenantId, setId);
    if (active?.current_version_id === versionId) continue;
    const content = localRewrite(item.content) as MappingSetContent;
    const { catalogVersionId } = await validateContent(repository, tenantId, content, actor);
    await admin.execute(
      `INSERT INTO field_mapping_sets (id,tenant_id,field_mapping_key,display_name,description,owner_scope_type,owner_scope_id,is_template,lifecycle_state,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,0,'draft',?,?) ON CONFLICT(id) DO NOTHING`,
      [
        setId,
        tenantId,
        `${String(item.row.field_mapping_key).slice(0, 120)}-${item.clientId}`,
        String(item.row.display_name),
        item.row.description ?? null,
        item.row.owner_scope_type,
        item.row.owner_scope_type === 'client' ? item.clientId : null,
        now * 1000,
        now * 1000,
      ]
    );
    const [existing] = await repository.listFieldMappingVersions(tenantId, setId, { versionId });
    if (!existing)
      await repository.createFieldMappingVersion(
        tenantId,
        setId,
        toVersionInput(content, 'tenant-copy', actor),
        { versionId }
      );
    await repository.publishFieldMappingVersion(tenantId, setId, versionId);
    const compiled = await repository.compileFieldMappingVersion(tenantId, setId, versionId, {
      catalogVersionId,
    });
    await repository.activateFieldMappingVersion(tenantId, setId, versionId, {
      snapshotId: compiled.id,
      activationScope: {
        ...object(localRewrite(item.activationScope)),
        ...mappingSetActivationScope(await mappingSetDestination(repository, tenantId, content)),
        tenantId,
        clientId: item.clientId,
      },
    });
  }
  if (env)
    for (const client of snapshot.clients)
      if (client.policy) {
        const mapping = snapshot.mappings.find((item) => item.clientId === client.clientId);
        await installRpPolicy(env, admin, tenantId, client.clientId, client.policy, (value) =>
          rewrite(replaceIds(value, mapping?.ids ?? {}))
        );
      }
}

export async function installTenantRpClients(
  db: DatabaseAdapter,
  tenantId: string,
  snapshot: TenantRpSnapshot,
  rewrite: (value: unknown) => unknown
): Promise<void> {
  const repository = new ClientRepository(db, tenantId);
  for (const item of snapshot.clients) {
    const existing = await repository.findByClientId(item.clientId);
    if (!existing)
      await repository.create({
        ...(rewrite(item.input) as CreateClientInput),
        enabled: false,
        tenant_id: tenantId,
      });
    if (!existing)
      await db.execute(
        'UPDATE oauth_clients SET request_object_signing_alg=? WHERE tenant_id=? AND client_id=?',
        [item.advanced.request_object_signing_alg, tenantId, item.clientId]
      );
  }
}
