import { afterEach, describe, expect, it } from 'vitest';
import {
  ClientRepository,
  loadAssignedLoginFlowProfileRefs,
  loadMappingBindingBySetId,
  loadTenantRegistrationPolicy,
  resolveRuntimeScreenRow,
  seedDefaultConsentStatements,
} from '@authrim/ar-lib-core';
import {
  captureTenantFlows,
  installTenantFlows,
  type TenantServiceFlows,
} from '../tenant-service-flow-presets';
import { openCoreStore, sqliteAdapterFor } from './helpers/core-schema-sqlite';
import { openAdminDatabase } from './helpers/admin-authority-fixture';
import { IdentityMappingControlPlaneRepository } from '../identity-mapping-control-plane';
import type { SQLiteDatabase } from './test-sqlite';

function parseRuntime(text: string) {
  return JSON.parse(text) as {
    flow_id: string;
    ui: { steps: Array<{ component: string; config: Record<string, unknown> }> };
  };
}
const opened: SQLiteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});
function store(id: string) {
  const store = openCoreStore(id);
  opened.push(store.db);
  return store;
}
async function selection(db: ReturnType<typeof store>['adapter']): Promise<TenantServiceFlows> {
  const rows = await db.query<{ id: string; published_version_id: string }>(
    "SELECT id,published_version_id FROM flows WHERE tenant_id='default' AND id IN ('flow-default-login-no-consent','flow-default-registration-no-consent') ORDER BY kind"
  );
  return {
    mode: 'copy',
    source_tenant_id: 'default',
    read_only: false,
    clients: [],
    flows: rows.map((row) => ({
      flow_id: row.id,
      version_id: row.published_version_id,
      default: true,
    })),
  };
}
describe('tenant service-flow provisioning with the migrated SQL schema', () => {
  it('issues a new RP id for every copy, rebinds the assigned protected flow, and keeps callback settings independent', async () => {
    const source = store('source');
    const target = store('target');
    const repository = new ClientRepository(source.adapter, 'default');
    await repository.create({
      client_id: 'source-rp',
      client_name: 'Source app',
      redirect_uris: ['https://source.example/callback'],
      token_endpoint_auth_method: 'none',
      application_type: 'spa',
      require_pkce: true,
      identity_mapping: { mode: 'none' },
    });
    await source.adapter.execute(
      "UPDATE flows SET client_id='source-rp',is_builtin=1 WHERE id='flow-default-login-no-consent'"
    );
    const input = await selection(source.adapter);
    if (input.mode !== 'copy') throw new Error('fixture');
    const configured = {
      ...input,
      clients: [
        {
          source_client_id: 'source-rp',
          name: 'Target app',
          redirect_uris: ['https://target.example/callback'],
        },
      ],
    };
    const snapshot = await captureTenantFlows(source.adapter, source.adapter, configured);
    const another = await captureTenantFlows(source.adapter, source.adapter, configured);
    const clientId = snapshot.rps!.clients[0].clientId;
    expect(clientId).not.toBe('source-rp');
    expect(another.rps!.clients[0].clientId).not.toBe(clientId);
    expect(JSON.stringify(snapshot)).not.toContain('https://source.example/callback');
    await installTenantFlows(target.adapter, target.adapter, 'target', snapshot, 'admin', 1000);
    await installTenantFlows(target.adapter, target.adapter, 'target', snapshot, 'admin', 1001);
    const copied = await target.adapter.queryOne<{
      client_id: string;
      redirect_uris: string;
      client_secret_hash: string | null;
    }>(
      "SELECT client_id,redirect_uris,client_secret_hash FROM oauth_clients WHERE tenant_id='target'"
    );
    expect(copied?.client_id).toBe(clientId);
    expect(JSON.parse(copied!.redirect_uris)).toEqual(['https://target.example/callback']);
    expect(copied?.client_secret_hash).toBeNull();
    expect(
      await target.adapter.queryOne(
        "SELECT f.id FROM flows f JOIN flow_assignments a ON a.flow_id=f.id AND a.tenant_id=f.tenant_id WHERE f.tenant_id='target' AND f.is_builtin=1 AND a.target_type='oidc_client' AND a.target_id=? AND f.id=?",
        [clientId, `rp-service:target:${clientId}`]
      )
    ).not.toBeNull();
    expect(
      await loadAssignedLoginFlowProfileRefs(target.adapter, 'target', { clientId })
    ).not.toBeNull();
    expect(
      await loadAssignedLoginFlowProfileRefs(target.adapter, 'target', { clientId: 'source-rp' })
    ).toBeNull();
    const targetClient = new ClientRepository(target.adapter, 'target');
    await targetClient.update(clientId, { redirect_uris: ['https://other.example/callback'] });
    expect((await targetClient.findByClientId(clientId))?.redirect_uris).toBe(
      '["https://other.example/callback"]'
    );
    expect((await repository.findByClientId('source-rp'))?.redirect_uris).toBe(
      '["https://source.example/callback"]'
    );
    expect(
      await target.adapter.query("SELECT id FROM flows WHERE tenant_id='target' AND is_builtin=1")
    ).toHaveLength(1);
  });
  it('does not carry source secrets or callbacks into a confidential RP copy', async () => {
    const source = store('source');
    const target = store('target');
    await new ClientRepository(source.adapter, 'default').create({
      client_id: 'source-rp',
      client_name: 'Confidential',
      redirect_uris: ['https://source.example/callback'],
      token_endpoint_auth_method: 'client_secret_basic',
      client_secret_hash: 'source-secret-never-copy',
      identity_mapping: { mode: 'none' },
    });
    await source.adapter.execute(
      "UPDATE flows SET client_id='source-rp' WHERE id='flow-default-login-no-consent'"
    );
    const input = await selection(source.adapter);
    if (input.mode !== 'copy') throw new Error('fixture');
    const snapshot = await captureTenantFlows(source.adapter, source.adapter, {
      ...input,
      clients: [{ source_client_id: 'source-rp', name: 'New confidential', redirect_uris: [] }],
    });
    expect(JSON.stringify(snapshot)).not.toContain('source-secret-never-copy');
    expect(JSON.stringify(snapshot)).not.toContain('https://source.example/callback');
    await installTenantFlows(target.adapter, target.adapter, 'target', snapshot, 'admin', 1000);
    expect(
      await target.adapter.queryOne(
        "SELECT enabled,client_secret_hash,redirect_uris FROM oauth_clients WHERE tenant_id='target'"
      )
    ).toEqual({ enabled: 0, client_secret_hash: null, redirect_uris: '[]' });
  });
  it('copies RP output profiles, recompiles its mapping against destination attributes, and binds the new RP', async () => {
    const source = store('source'),
      target = store('target');
    const adminDb = openAdminDatabase();
    opened.push(adminDb);
    const admin = sqliteAdapterFor(adminDb);
    await admin.execute(`INSERT INTO mapping_profiles (id,tenant_id,profile_kind,profile_type,profile_key,display_name,lifecycle_state,active_version_id,created_at,updated_at)
      VALUES ('output','default','destination','oidc','output','Output','active','output-v1',1,1)`);
    await admin.execute(
      `INSERT INTO mapping_profile_versions (id,tenant_id,version_kind,profile_id,version_label,lifecycle_state,schema_hash,schema_json,details_json,created_at,updated_at)
      VALUES ('output-v1','default','destination_version','output','v1','active','hash',?,'{"validation_summary":{},"warning_summary":{},"release_impact":{}}',1,1)`,
      [
        JSON.stringify({
          destinationType: 'oidc',
          claims: [
            {
              claimName: 'nickname',
              valueType: 'string',
              valueMultiplicity: 'single',
              classification: 'pii',
              requiredScopes: ['profile'],
              surfaces: ['id_token', 'userinfo'],
            },
          ],
        }),
      ]
    );
    const repo = new IdentityMappingControlPlaneRepository(admin, () => 1000, source.adapter);
    const catalog = await repo.createCatalog('default', {
      catalogKey: 'rp-catalog',
      displayName: 'RP catalog',
      versionLabel: 'v1',
      entries: [
        {
          id: 'display-name',
          namespace: 'authrim.canonical',
          path: 'display_name',
          targetType: 'canonical',
          valueType: 'string',
          cardinality: 'single',
          classification: 'pii',
        },
      ],
    });
    const set = await repo.createFieldMappingSet('default', {
      fieldMappingKey: 'rp-output',
      displayName: 'RP output',
    });
    const targetRef = {
      side: 'destination',
      namespace: 'oidc.claim',
      path: 'nickname',
      profileId: 'output',
    };
    const version = await repo.createFieldMappingVersion('default', set.id, {
      versionLabel: 'v1',
      rules: [
        {
          ruleKey: 'nickname',
          ruleKind: 'direct',
          action: 'allow',
          edges: [
            {
              sourceRef: { side: 'source', namespace: 'authrim.canonical', path: 'display_name' },
              targetRef,
            },
          ],
        },
      ],
    });
    await repo.publishFieldMappingVersion('default', set.id, version.id);
    const compiled = await repo.compileFieldMappingVersion('default', set.id, version.id, {
      catalogVersionId: catalog.activeVersion.id,
    });
    await repo.activateFieldMappingVersion('default', set.id, version.id, {
      snapshotId: compiled.id,
      activationScope: { protocol: 'oidc', role: 'op' },
    });
    await new ClientRepository(source.adapter, 'default').create({
      client_id: 'source-rp',
      client_name: 'Source app',
      redirect_uris: ['https://source.example/callback'],
      token_endpoint_auth_method: 'none',
      identity_mapping: { fieldMappingSetId: set.id },
    });
    await source.adapter.execute(
      "UPDATE flows SET client_id='source-rp' WHERE id='flow-default-login-no-consent'"
    );
    await new ClientRepository(source.adapter, 'default').create({
      client_id: 'source-rp-2',
      client_name: 'Second source',
      redirect_uris: ['https://source-2.example/callback'],
      token_endpoint_auth_method: 'none',
      identity_mapping: { fieldMappingSetId: set.id },
    });
    const original = await source.adapter.queryOne<Record<string, unknown>>(
      "SELECT * FROM flows WHERE id='flow-default-login-no-consent'"
    );
    const originalVersion = await source.adapter.queryOne<
      { runtime_snapshot_json: string } & Record<string, unknown>
    >('SELECT * FROM flow_versions WHERE id=?', [original!.published_version_id]);
    const runtimeJson = originalVersion!.runtime_snapshot_json.replaceAll(
      'flow-default-login-no-consent',
      'second-rp-flow'
    );
    const duplicate = {
      ...original,
      id: 'second-rp-flow',
      client_id: 'source-rp-2',
      slug: 'second-rp-flow',
      published_version_id: 'second-rp-v1',
      compiled_plan: runtimeJson,
      draft_runtime_base_json: runtimeJson,
    };
    const insert = async (table: string, row: Record<string, unknown>) => {
      const keys = Object.keys(row);
      await source.adapter.execute(
        `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
        keys.map((key) => row[key])
      );
    };
    await insert('flows', duplicate);
    await insert('flow_versions', {
      ...originalVersion,
      id: 'second-rp-v1',
      flow_id: duplicate.id,
      runtime_snapshot_json: runtimeJson,
    });
    const input = await selection(source.adapter);
    if (input.mode !== 'copy') throw new Error('fixture');
    const snapshot = await captureTenantFlows(source.adapter, admin, {
      ...input,
      flows: [
        input.flows[0],
        { flow_id: 'second-rp-flow', version_id: 'second-rp-v1', default: true },
      ],
      clients: [
        {
          source_client_id: 'source-rp',
          name: 'Copied RP',
          redirect_uris: ['https://target.example/callback'],
        },
        {
          source_client_id: 'source-rp-2',
          name: 'Second target',
          redirect_uris: ['https://second-target.example/callback'],
        },
      ],
    });
    await installTenantFlows(target.adapter, admin, 'target', snapshot, 'admin', 1000);
    await installTenantFlows(target.adapter, admin, 'target', snapshot, 'admin', 1001);
    const clientId = snapshot.rps!.clients[0].clientId;
    const copied = await new ClientRepository(target.adapter, 'target').findByClientId(clientId);
    const selector = JSON.parse(copied!.identity_mapping!) as { fieldMappingSetId: string };
    expect(selector.fieldMappingSetId).not.toBe(set.id);
    const binding = await loadMappingBindingBySetId({
      adapter: admin,
      tenantId: 'target',
      setId: selector.fieldMappingSetId,
      tier: 'client',
      protocol: 'oidc',
      role: 'op',
      clientId,
    });
    expect(binding.destinationProfileId).not.toBe('output');
    expect(binding.fieldMappingVersionId).not.toBe(version.id);
    expect(binding.mappingSnapshotHash).not.toBe(compiled.snapshotHash);
    expect(
      await admin.query("SELECT id FROM field_mapping_versions WHERE tenant_id='target'")
    ).toHaveLength(2);
    const secondId = snapshot.rps!.clients[1].clientId;
    const second = await new ClientRepository(target.adapter, 'target').findByClientId(secondId);
    const secondSelector = JSON.parse(second!.identity_mapping!) as { fieldMappingSetId: string };
    expect(secondSelector.fieldMappingSetId).not.toBe(selector.fieldMappingSetId);
    await expect(
      loadMappingBindingBySetId({
        adapter: admin,
        tenantId: 'target',
        setId: selector.fieldMappingSetId,
        tier: 'client',
        protocol: 'oidc',
        role: 'op',
        clientId: secondId,
      })
    ).rejects.toThrow('set_inactive');
    expect(await admin.query('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('copies both published presets, assigns them, resolves runtime screens and registration policy, and safely replays', async () => {
    const source = store('source');
    const target = store('new-tenant');
    const input = await selection(source.adapter);
    const snapshot = await captureTenantFlows(source.adapter, source.adapter, input);
    // The source may change after acceptance: installation uses the pinned version, not its draft.
    await source.adapter.execute(
      "UPDATE flows SET draft_editor_json='{}',display_name='Changed' WHERE tenant_id='default'"
    );
    await installTenantFlows(
      target.adapter,
      target.adapter,
      'new-tenant',
      snapshot,
      'platform-admin',
      1000
    );
    await installTenantFlows(
      target.adapter,
      target.adapter,
      'new-tenant',
      snapshot,
      'platform-admin',
      1001
    );
    const rows = await target.adapter.query<{
      flow_kind: string;
      flow_id: string;
      runtime_snapshot_json: string;
    }>(
      `SELECT a.flow_kind,a.flow_id,v.runtime_snapshot_json FROM flow_assignments a
       JOIN flows f ON f.id=a.flow_id AND f.tenant_id=a.tenant_id
       JOIN flow_versions v ON v.id=f.published_version_id AND v.tenant_id=f.tenant_id
       WHERE a.tenant_id=? AND a.enabled=1 ORDER BY a.flow_kind`,
      ['new-tenant']
    );
    expect(rows.map((row) => row.flow_kind)).toEqual(['login', 'registration']);
    for (const row of rows)
      expect(parseRuntime(row.runtime_snapshot_json).flow_id).toBe(row.flow_id);
    expect(await loadTenantRegistrationPolicy(target.adapter, 'new-tenant')).not.toBeNull();
    expect(
      await resolveRuntimeScreenRow(
        target.adapter,
        'new-tenant',
        'login',
        'authentication_method_selector'
      )
    ).not.toBeNull();
    expect(
      await target.adapter.query('SELECT id FROM flow_versions WHERE tenant_id=?', ['new-tenant'])
    ).toHaveLength(2);
    expect(await target.adapter.query('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('creates no flows or assignments when none are selected', async () => {
    const target = store('empty');
    const snapshot = await captureTenantFlows(target.adapter, target.adapter, { mode: 'none' });
    await installTenantFlows(target.adapter, target.adapter, 'empty', snapshot, 'admin', 1000);
    expect(await target.adapter.query("SELECT id FROM flows WHERE tenant_id='empty'")).toEqual([]);
    expect(
      await target.adapter.query("SELECT id FROM flow_assignments WHERE tenant_id='empty'")
    ).toEqual([]);
  });
  it('copies multiple flows of one kind, assigns only the chosen default, and locks new copies on request', async () => {
    const source = store('source');
    const target = store('target');
    const input = await selection(source.adapter);
    if (input.mode !== 'copy') throw new Error('fixture');
    // Both are valid published definitions; kind is deliberately the same for this assignment test.
    await source.adapter.execute(
      "UPDATE flows SET kind='login' WHERE id='flow-default-registration-no-consent'"
    );
    await source.adapter.execute(
      "UPDATE flow_versions SET runtime_snapshot_json=json_set(runtime_snapshot_json,'$.flow_kind','login') WHERE flow_id='flow-default-registration-no-consent'"
    );
    const snapshot = await captureTenantFlows(source.adapter, source.adapter, {
      ...input,
      read_only: true,
      flows: input.flows.map((row, i) => ({ ...row, default: i === 1 })),
    });
    await installTenantFlows(target.adapter, target.adapter, 'target', snapshot, 'admin', 1000);
    expect(
      await target.adapter.query("SELECT id FROM flows WHERE tenant_id='target' AND is_builtin=1")
    ).toHaveLength(2);
    expect(
      await target.adapter.query("SELECT id FROM flow_assignments WHERE tenant_id='target'")
    ).toHaveLength(1);
  });
  it('rebinds custom-screen ids and copies a referenced attribute and method profile', async () => {
    const source = store('source');
    const target = store('target');
    const profileSql = `CREATE TABLE settings_documents (
      id TEXT PRIMARY KEY NOT NULL,
      doc_kind TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT 'platform',
      scope_id TEXT NOT NULL DEFAULT 'platform',
      category_or_key TEXT NOT NULL,
      name TEXT,
      name_key TEXT,
      base_profile_id TEXT,
      base_version INTEGER,
      locked INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      state_token TEXT,
      document_json TEXT NOT NULL DEFAULT '{}',
      version_hash TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      projection_state TEXT,
      projected_at INTEGER,
      reconciled_at INTEGER NOT NULL DEFAULT 0,
      published_at INTEGER,
      deleted_at INTEGER,
      created_by TEXT,
      updated_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`;
    source.db.exec(profileSql);
    target.db.exec(profileSql);
    await source.adapter.execute(
      `INSERT INTO settings_documents (
         id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
         name, name_key, base_profile_id, document_json, revision, status,
         created_by, created_at, updated_at
       ) VALUES ('method-source','authentication_method_profile','tenant','default','default','named:members','Members','members',NULL,'{}',1,'active','admin',1,1)`
    );
    await source.adapter.execute(
      "INSERT INTO custom_claim_schemas (id,tenant_id,field_key,active_field_key,display_label,field_type,created_at,updated_at) VALUES ('claim-color','default','favorite_color','favorite_color','Favorite color','string',1,1)"
    );
    await source.adapter.execute(
      "UPDATE screens SET fields_json=? WHERE tenant_id='default' AND screen_key='login'",
      [JSON.stringify([{ field: 'field.canonical.favorite_color', block_type: 'identity_field' }])]
    );
    const input = await selection(source.adapter);
    if (input.mode !== 'copy') throw new Error('fixture');
    const version = await source.adapter.queryOne<{ runtime_snapshot_json: string }>(
      'SELECT runtime_snapshot_json FROM flow_versions WHERE id=?',
      [input.flows[0].version_id]
    );
    const runtime = parseRuntime(version!.runtime_snapshot_json);
    const step = runtime.ui.steps.find(
      (step: { component: string }) => step.component === 'authentication_method_selector'
    );
    step!.config.authentication_profile_ref = 'method-source';
    step!.config.screen_ref = 'screen-login-default';
    await source.adapter.execute('UPDATE flow_versions SET runtime_snapshot_json=? WHERE id=?', [
      JSON.stringify(runtime),
      input.flows[0].version_id,
    ]);
    const snapshot = await captureTenantFlows(source.adapter, source.adapter, input);
    await installTenantFlows(target.adapter, target.adapter, 'target', snapshot, 'admin', 1000);
    const saved = await target.adapter.queryOne<{ runtime_snapshot_json: string }>(
      "SELECT runtime_snapshot_json FROM flow_versions WHERE tenant_id='target' AND runtime_snapshot_json LIKE '%authentication_method_selector%'"
    );
    const copiedStep = parseRuntime(saved!.runtime_snapshot_json).ui.steps.find(
      (step: { component: string }) => step.component === 'authentication_method_selector'
    );
    expect(copiedStep!.config.authentication_profile_ref).not.toBe('method-source');
    expect(
      await target.adapter.queryOne(
        "SELECT id FROM settings_documents WHERE doc_kind='authentication_method_profile' AND scope_kind='tenant' AND tenant_id=? AND id=?",
        ['target', copiedStep!.config.authentication_profile_ref]
      )
    ).not.toBeNull();
    expect(
      await target.adapter.queryOne(
        "SELECT id FROM custom_claim_schemas WHERE tenant_id='target' AND field_key='favorite_color'"
      )
    ).not.toBeNull();
    expect(
      await resolveRuntimeScreenRow(
        target.adapter,
        'target',
        String(copiedStep!.config.screen_ref),
        'authentication_method_selector'
      )
    ).not.toBeNull();
  });
  it('rejects stale versions, duplicate selections, and missing defaults before writing', async () => {
    const source = store('source');
    const input = await selection(source.adapter);
    if (input.mode !== 'copy') throw new Error('selection');
    await expect(
      captureTenantFlows(source.adapter, source.adapter, {
        ...input,
        flows: [{ ...input.flows[0], version_id: 'old' }],
      })
    ).rejects.toThrow('changed');
    await expect(
      captureTenantFlows(source.adapter, source.adapter, {
        ...input,
        flows: [input.flows[0], input.flows[0]],
      })
    ).rejects.toThrow('once');
    await expect(
      captureTenantFlows(source.adapter, source.adapter, {
        ...input,
        flows: input.flows.map((row) => ({ ...row, default: false })),
      })
    ).rejects.toThrow('default');
  });
  it('copies consent text and translations with tenant-local ids and keeps protected copies read-only', async () => {
    const source = store('source');
    const target = store('target');
    await seedDefaultConsentStatements(source.adapter, 'default', 1000);
    const statement = await source.adapter.queryOne<{ id: string }>(
      "SELECT id FROM consent_statements WHERE tenant_id='default' ORDER BY id LIMIT 1"
    );
    const input = await selection(source.adapter);
    if (input.mode !== 'copy' || !statement) throw new Error('fixture');
    const id = input.flows[0].flow_id;
    const version = await source.adapter.queryOne<{ runtime_snapshot_json: string }>(
      'SELECT runtime_snapshot_json FROM flow_versions WHERE id=?',
      [input.flows[0].version_id]
    );
    const runtime = parseRuntime(version!.runtime_snapshot_json);
    runtime.ui.steps[0].config.statements = [{ statement_id: statement.id, required: true }];
    await source.adapter.execute('UPDATE flow_versions SET runtime_snapshot_json=? WHERE id=?', [
      JSON.stringify(runtime),
      input.flows[0].version_id,
    ]);
    await source.adapter.execute('UPDATE flows SET is_builtin=1 WHERE id=?', [id]);
    const snapshot = await captureTenantFlows(source.adapter, source.adapter, input);
    await installTenantFlows(target.adapter, target.adapter, 'target', snapshot, 'admin', 1000);
    const copied = await target.adapter.queryOne<{ id: string }>(
      "SELECT id FROM consent_statements WHERE tenant_id='target'"
    );
    expect(copied?.id).not.toBe(statement.id);
    const copiedVersions = await target.adapter.query<{ localizations_json: string }>(
      "SELECT localizations_json FROM consent_statement_versions WHERE tenant_id='target'"
    );
    expect(copiedVersions).not.toHaveLength(0);
    expect(
      Object.keys(JSON.parse(copiedVersions[0].localizations_json) as Record<string, unknown>)
    ).not.toHaveLength(0);
    expect(
      await target.adapter.query("SELECT id FROM flows WHERE tenant_id='target' AND is_builtin=1")
    ).toHaveLength(1);
    const saved = await target.adapter.queryOne<{ runtime_snapshot_json: string }>(
      "SELECT v.runtime_snapshot_json FROM flow_versions v JOIN flows f ON f.id=v.flow_id WHERE v.tenant_id='target' AND f.is_builtin=1"
    );
    const statements = parseRuntime(saved!.runtime_snapshot_json).ui.steps[0].config
      .statements as Array<{ statement_id: string }>;
    expect(statements[0].statement_id).toBe(copied?.id);
    expect(await target.adapter.query('PRAGMA foreign_key_check')).toEqual([]);
  });
});
