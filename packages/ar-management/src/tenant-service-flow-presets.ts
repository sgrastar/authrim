/** Tenant creation copies published service flows, never the retired authentication-flow engine. */
import type { TenantRpSnapshot } from './tenant-service-flow-rp';
import { z } from 'zod';
import {
  ADMIN_PERMISSIONS,
  FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
  createAuthContextFromHono,
  ensureDatabaseAdapter,
  getTenantIdFromContext,
  getTenantMetadataContextFromHono,
  isPlatformProfileId,
  requireDedicatedAdminDatabaseAdapter,
  resolveTenantDatabaseSourceFromRegistry,
  type DatabaseAdapter,
  type Env,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import type { Context } from 'hono';
import { requireTenantProvisioningAuthority } from './admin-tenant-access';

export const TenantRpCopiesSchema = z
  .array(
    z
      .object({
        source_client_id: z.string().min(1).max(200),
        name: z.string().trim().min(1).max(200),
        redirect_uris: z.array(z.string().max(2048)).max(20),
      })
      .strict()
  )
  .max(20)
  .default([]);
export type TenantRpCopies = z.infer<typeof TenantRpCopiesSchema>;

export const TenantServiceFlowsSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }).strict(),
  z
    .object({
      mode: z.literal('copy'),
      source_tenant_id: z.string().min(1).max(63),
      read_only: z.boolean().default(false),
      clients: TenantRpCopiesSchema,
      flows: z
        .array(
          z
            .object({
              flow_id: z.string().min(1).max(200),
              version_id: z.string().min(1).max(200),
              default: z.boolean(),
            })
            .strict()
        )
        .min(1)
        .max(20),
    })
    .strict(),
]);
export type TenantServiceFlows = z.infer<typeof TenantServiceFlowsSchema>;
type Row = Record<string, unknown>;
type Table =
  | 'screens'
  | 'custom_claim_schemas'
  | 'consent_statements'
  | 'consent_statement_versions'
  | 'consent_statement_localizations';
export interface TenantFlowSnapshot {
  sourceTenantId?: string;
  rps?: TenantRpSnapshot;
  flows: Array<{ row: Row; version: Row; default: boolean }>;
  resources: Partial<Record<Table, Row[]>>;
  profiles: Array<{ kind: 'method' | 'session'; row: Row }>;
}

function walk(value: unknown, visit: (key: string, value: unknown) => void): void {
  if (Array.isArray(value)) for (const item of value) walk(item, visit);
  else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value)) {
      visit(key, item);
      walk(item, visit);
    }
}
function json(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export async function tenantFlowSource(env: Env, tenantId: string): Promise<DatabaseAdapter> {
  if (env.RUNTIME_DATA_PORTS) {
    const tenant = await env.RUNTIME_DATA_PORTS.resolveTenant(tenantId);
    return ensureDatabaseAdapter(tenant.coreDb, `tenant-flow-presets:${tenantId}`);
  }
  const source = await resolveTenantDatabaseSourceFromRegistry(env, {
    tenantId,
    role: 'tenant_core',
    shardGroup: 'default',
    shardIndex: 0,
  });
  return ensureDatabaseAdapter(source.source, `tenant-flow-presets:${tenantId}`);
}

/** Only configuration tables are copied. Accounts, credentials, keys and sessions never enter the snapshot. */
export async function captureTenantFlows(
  db: DatabaseAdapter,
  admin: DatabaseAdapter,
  selection: TenantServiceFlows,
  env?: Env
): Promise<TenantFlowSnapshot> {
  const snapshot: TenantFlowSnapshot = { flows: [], resources: {}, profiles: [] };
  if (selection.mode === 'none') return snapshot;
  const source = selection.source_tenant_id;
  snapshot.sourceTenantId = source;
  const defaults = new Set<string>();
  const ids = new Set<string>();
  const screens = new Set<string>();
  const statements = new Set<string>();
  const profileRefs = new Map<string, 'method' | 'session'>();
  const fieldValues = new Set<string>();
  function references(value: unknown) {
    walk(value, (key, item) => {
      if (typeof item !== 'string') return;
      fieldValues.add(item);
      if (item.startsWith('field.canonical.'))
        fieldValues.add(item.slice('field.canonical.'.length));
      if (key === 'screen_ref' || key.endsWith('_screen_ref')) screens.add(item);
      else if (key === 'statement_id') statements.add(item);
      else if (key === 'authentication_profile_ref') profileRefs.set(item, 'method');
      else if (key === 'session_profile_ref') profileRefs.set(item, 'session');
      else if (
        key.endsWith('_ref') ||
        ['provider_id', 'idp_id', 'group_id', 'role_id'].includes(key)
      ) {
        throw new Error(`Service flow dependency cannot be copied: ${key} (${item})`);
      }
    });
  }
  for (const entry of selection.flows) {
    if (ids.has(entry.flow_id)) throw new Error('Select each service flow only once');
    ids.add(entry.flow_id);
    const row = await db.queryOne<Row>(
      `SELECT * FROM flows WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL
       AND status = 'published' AND is_active = 1`,
      [source, entry.flow_id]
    );
    if (!row || row.published_version_id !== entry.version_id) {
      throw new Error('The selected service flow changed or is unavailable; reload the choices');
    }
    const version = await db.queryOne<Row>(
      'SELECT * FROM flow_versions WHERE tenant_id = ? AND flow_id = ? AND id = ?',
      [source, entry.flow_id, entry.version_id]
    );
    if (!version || version.schema_version !== FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION)
      throw new Error('The selected service flow has no current published contract');
    const targetKind = `${typeof row.client_id === 'string' ? `oidc_client:${row.client_id}` : 'tenant'}/${String(row.kind)}`;
    if (entry.default) {
      if (defaults.has(targetKind)) throw new Error('Select one default service flow per kind');
      defaults.add(targetKind);
    }
    const editor = json(version.editor_snapshot_json),
      runtime = json(version.runtime_snapshot_json);
    if (
      !editor ||
      typeof editor !== 'object' ||
      !runtime ||
      typeof runtime !== 'object' ||
      (runtime as Record<string, unknown>).flow_kind !== row.kind ||
      (runtime as Record<string, unknown>).flow_id !== row.id
    )
      throw new Error(
        'The service-flow kind or published contract changed; publish it before copying'
      );
    references(editor);
    references(runtime);
    snapshot.flows.push({
      row: { ...row, is_builtin: selection.read_only || Number(row.is_builtin) === 1 ? 1 : 0 },
      version,
      default: entry.default,
    });
  }
  for (const kind of new Set(
    snapshot.flows.map(
      ({ row }) =>
        `${typeof row.client_id === 'string' ? `oidc_client:${row.client_id}` : 'tenant'}/${String(row.kind)}`
    )
  )) {
    if (!defaults.has(kind)) throw new Error(`Select a default service flow for ${kind}`);
  }
  const clientIds = new Set(
    snapshot.flows
      .map(({ row }) => row.client_id)
      .filter((id): id is string => typeof id === 'string')
  );
  if (clientIds.size > 0 || selection.clients.length > 0) {
    const { captureTenantRps } = await import('./tenant-service-flow-rp');
    snapshot.rps = await captureTenantRps(
      db,
      admin,
      source,
      clientIds,
      selection.clients,
      references,
      env
    );
  }
  // Runtime screens also include implicit system screens (verification code, profile completion).
  const allScreens = await db.query<Row>(
    'SELECT * FROM screens WHERE tenant_id = ? AND is_active = 1',
    [source]
  );
  const included = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of allScreens)
      if (
        !included.has(String(row.id)) &&
        (Number(row.is_system) === 1 ||
          screens.has(String(row.id)) ||
          screens.has(String(row.screen_key)))
      ) {
        included.add(String(row.id));
        (snapshot.resources.screens ??= []).push(row);
        references(json(row.fields_json));
        references(json(row.settings_json));
        changed = true;
      }
  }
  for (const ref of screens)
    if (
      ref !== 'basic_profile' &&
      !allScreens.some((row) => row.id === ref || row.screen_key === ref)
    ) {
      throw new Error(`Service flow screen is missing or inactive: ${ref}`);
    }
  const schemas = await db.query<Row>(
    "SELECT * FROM custom_claim_schemas WHERE tenant_id = ? AND is_active = 1 AND operation_status = 'active'",
    [source]
  );
  snapshot.resources.custom_claim_schemas = schemas.filter((row) =>
    fieldValues.has(String(row.field_key))
  );
  for (const id of statements) {
    const row = await db.queryOne<Row>(
      'SELECT * FROM consent_statements WHERE tenant_id = ? AND id = ? AND is_active = 1 AND retired_at IS NULL',
      [source, id]
    );
    const version = await db.queryOne<Row>(
      "SELECT * FROM consent_statement_versions WHERE tenant_id = ? AND statement_id = ? AND is_current = 1 AND status = 'active'",
      [source, id]
    );
    if (!row || !version) throw new Error(`Service flow consent statement is unavailable: ${id}`);
    (snapshot.resources.consent_statements ??= []).push(row);
    (snapshot.resources.consent_statement_versions ??= []).push(version);
    const localizationsRaw =
      typeof version.localizations_json === 'string'
        ? (json(version.localizations_json) as Record<string, unknown>)
        : {};
    if (
      !localizationsRaw ||
      typeof localizationsRaw !== 'object' ||
      Object.keys(localizationsRaw).length === 0
    )
      throw new Error(`Service flow consent statement has no translations: ${id}`);
  }
  for (const [id, kind] of profileRefs) {
    if (id === 'default' || isPlatformProfileId(kind, id)) continue;
    const docKind = kind === 'method' ? 'authentication_method_profile' : 'session_profile';
    const row = await admin.queryOne<Row>(
      `SELECT id, name, name_key, document_json, revision
         FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ? AND id = ?
          AND base_profile_id IS NULL`,
      [docKind, source, id]
    );
    if (!row) throw new Error(`Service flow ${kind} profile is unavailable: ${String(id)}`);
    snapshot.profiles.push({ kind, row });
  }
  if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > 1_000_000)
    throw new Error('Selected service flows exceed the copy size limit');
  return snapshot;
}

/** Stable ids plus insert-if-absent make saga replay safe without overwriting an accepted copy. */
export async function installTenantFlows(
  db: DatabaseAdapter,
  admin: DatabaseAdapter,
  tenantId: string,
  snapshot: TenantFlowSnapshot,
  actor: string,
  now: number,
  env?: Env
): Promise<void> {
  const ids = new Map<string, string>();
  let n = 0;
  const mapped = (id: unknown) => {
    const key = String(id);
    if (!ids.has(key)) ids.set(key, `tenant-preset:${tenantId}:${++n}`);
    return ids.get(key)!;
  };
  for (const [source, target] of Object.entries(snapshot.rps?.ids ?? {})) ids.set(source, target);
  // Allocate every id before rewriting JSON references.
  for (const { row, version, default: isDefault } of snapshot.flows) {
    if (typeof row.client_id === 'string' && isDefault) {
      const clientId = ids.get(row.client_id);
      if (!clientId) throw new Error('The RP copy has no destination client id');
      ids.set(
        String(row.id),
        `rp-service:${tenantId}:${clientId}${row.kind === 'login' ? '' : `:${String(row.kind)}`}`
      );
    } else mapped(row.id);
    mapped(version.id);
  }
  for (const [table, rows] of Object.entries(snapshot.resources))
    for (const row of rows) {
      const key =
        table === 'screens'
          ? 'screen_key'
          : table === 'custom_claim_schemas'
            ? 'active_field_key'
            : null;
      const existing =
        key && row[key]
          ? await db.queryOne<Row>(`SELECT id FROM ${table} WHERE tenant_id = ? AND ${key} = ?`, [
              tenantId,
              row[key],
            ])
          : null;
      // Allocate the same slot even when the row exists, so every retry maps ids identically.
      const id = mapped(row.id);
      ids.set(String(row.id), existing ? String(existing.id) : id);
    }
  for (const { row } of snapshot.profiles) mapped(row.id);
  const rewrite = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') {
      if (
        key &&
        ['tenant_id', 'tenantId', 'owner_tenant_id', 'ownerTenantId'].includes(key) &&
        value === snapshot.sourceTenantId
      )
        return tenantId;
      if (
        value === 'default' &&
        (key === 'authentication_profile_ref' || key === 'session_profile_ref')
      )
        return value;
      if (key === 'screen_ref' || key?.endsWith('_screen_ref')) {
        if (
          (snapshot.resources.screens ?? []).some((screen) => screen.screen_key === value) ||
          value === 'basic_profile'
        )
          return value;
      }
      if (
        key &&
        ['label', 'title', 'description', 'text', 'placeholder', 'display_name'].includes(key)
      )
        return value;
      return ids.get(value) ?? value;
    }
    if (Array.isArray(value)) return value.map((item) => rewrite(item, key));
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, k)]));
    return value;
  };
  const insert = (table: string, row: Row, update?: string[]): PreparedStatement => {
    const keys = Object.keys(row);
    // Tables/columns come only from our server-created, pinned configuration snapshot.
    if (!keys.every((key) => /^[a-z_]+$/.test(key))) throw new Error('Invalid preset column');
    const conflictTarget = update
      ? table === 'screens'
        ? '(tenant_id,screen_key)'
        : '(tenant_id,active_field_key) WHERE active_field_key IS NOT NULL'
      : '(id)';
    return {
      sql: `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})
      ON CONFLICT ${conflictTarget} ${update ? `DO UPDATE SET ${update.map((k) => `${k}=excluded.${k}`).join(',')}` : 'DO NOTHING'}`,
      params: keys.map((key) => row[key]),
    };
  };
  for (const { kind, row } of snapshot.profiles) {
    const docKind = kind === 'method' ? 'authentication_method_profile' : 'session_profile';
    const nameKey = String(row.name_key);
    const documentJson =
      typeof row.document_json === 'string' ? row.document_json : String(row.values_json);
    const revision = Number(row.revision ?? row.version ?? 1);
    const statement = insert('settings_documents', {
      id: mapped(row.id),
      doc_kind: docKind,
      scope_kind: 'tenant',
      tenant_id: tenantId,
      scope_id: tenantId,
      category_or_key: `named:${nameKey}`,
      name: row.name,
      name_key: nameKey,
      base_profile_id: null,
      document_json: documentJson,
      revision,
      status: 'active',
      created_by: actor,
      created_at: now,
      updated_at: now,
    });
    await admin.execute(statement.sql, statement.params);
  }
  if (snapshot.rps) {
    const { installTenantRpClients } = await import('./tenant-service-flow-rp');
    await installTenantRpClients(db, tenantId, snapshot.rps, rewrite);
  }
  const writes: PreparedStatement[] = [];
  for (const table of [
    'screens',
    'custom_claim_schemas',
    'consent_statements',
    'consent_statement_versions',
  ] as const) {
    for (const original of snapshot.resources[table] ?? []) {
      const row: Row = {
        ...original,
        id: mapped(original.id),
        tenant_id: tenantId,
        created_at: now,
        updated_at: now,
      };
      for (const key of ['statement_id', 'version_id', 'current_statement_guard'])
        if (row[key]) row[key] = rewrite(row[key]);
      for (const key of ['fields_json', 'settings_json'])
        if (row[key]) row[key] = JSON.stringify(rewrite(json(row[key])));
      // Existing destination built-ins were just seeded. Replace configuration but keep their ids.
      const update =
        table === 'screens' || table === 'custom_claim_schemas'
          ? Object.keys(row).filter(
              (k) =>
                !['id', 'tenant_id', 'screen_key', 'active_field_key', 'created_at'].includes(k)
            )
          : undefined;
      writes.push(insert(table, row, update));
    }
  }
  for (const { row: source, version: sourceVersion, default: isDefault } of snapshot.flows) {
    const editor = JSON.stringify(rewrite(json(sourceVersion.editor_snapshot_json)));
    const runtime = JSON.stringify(rewrite(json(sourceVersion.runtime_snapshot_json)));
    const row: Row = {
      ...source,
      id: mapped(source.id),
      tenant_id: tenantId,
      client_id: source.client_id ? rewrite(source.client_id) : null,
      graph_definition: editor,
      compiled_plan: runtime,
      draft_editor_json: editor,
      draft_runtime_base_json: runtime,
      published_version_id: mapped(sourceVersion.id),
      created_by: actor,
      updated_by: actor,
      created_at: now,
      updated_at: now,
    };
    writes.push(insert('flows', row));
    writes.push(
      insert('flow_versions', {
        ...sourceVersion,
        id: mapped(sourceVersion.id),
        tenant_id: tenantId,
        flow_id: row.id,
        version_number: 1,
        runtime_snapshot_json: runtime,
        editor_snapshot_json: editor,
        published_by: actor,
        published_at: now,
        created_at: now,
      })
    );
    if (isDefault)
      writes.push(
        insert('flow_assignments', {
          id: `${String(row.id)}:assignment`,
          tenant_id: tenantId,
          target_type: row.client_id ? 'oidc_client' : 'tenant',
          target_id: row.client_id ?? null,
          flow_kind: row.kind,
          flow_id: row.id,
          enabled: 1,
          created_at: now,
          updated_at: now,
        })
      );
  }
  if (writes.length) await db.batch(writes);
  if (snapshot.rps) {
    const { installTenantRpMappings } = await import('./tenant-service-flow-rp');
    await installTenantRpMappings(admin, db, tenantId, snapshot.rps, rewrite, actor, now, env);
  }
}

export async function adminTenantFlowPresetsHandler(c: Context<{ Bindings: Env }>) {
  const forbidden = await requireTenantProvisioningAuthority(c, ADMIN_PERMISSIONS.TENANT_PROVISION);
  if (forbidden) return forbidden;
  const tenantId = c.req.query('source_tenant_id') || getTenantIdFromContext(c);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenantId)) return c.json({ error: 'invalid_request' }, 400);
  const db =
    tenantId === getTenantIdFromContext(c) && getTenantMetadataContextFromHono(c)
      ? createAuthContextFromHono(c, tenantId).coreAdapter
      : await tenantFlowSource(c.env, tenantId);
  const flows = await db.query<Row>(
    `SELECT f.id, COALESCE(f.display_name,f.name) AS display_name, f.kind, f.is_builtin, f.published_version_id,
       f.client_id, c.client_name, c.token_endpoint_auth_method,
       CASE WHEN a.id IS NULL THEN 0 ELSE 1 END AS is_default
     FROM flows f JOIN flow_versions v ON v.tenant_id=f.tenant_id AND v.flow_id=f.id AND v.id=f.published_version_id AND v.schema_version=?
       LEFT JOIN oauth_clients c ON c.tenant_id=f.tenant_id AND c.client_id=f.client_id
       LEFT JOIN flow_assignments a ON a.tenant_id=f.tenant_id AND a.flow_id=f.id
       AND ((a.target_type='tenant' AND a.target_id IS NULL AND f.client_id IS NULL) OR (a.target_type='oidc_client' AND a.target_id=f.client_id)) AND a.enabled=1
     WHERE f.tenant_id=? AND f.deleted_at IS NULL AND f.status='published' AND f.is_active=1
       AND f.published_version_id IS NOT NULL ORDER BY f.kind,f.display_name,f.id`,
    [FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION, tenantId]
  );
  return c.json({ source_tenant_id: tenantId, flows });
}

export async function snapshotTenantFlowSelection(
  env: Env,
  selection: TenantServiceFlows
): Promise<TenantFlowSnapshot> {
  if (selection.mode === 'none') return { flows: [], resources: {}, profiles: [] };
  return captureTenantFlows(
    await tenantFlowSource(env, selection.source_tenant_id),
    requireDedicatedAdminDatabaseAdapter(env, 'tenant-flow-presets'),
    selection,
    env
  );
}
