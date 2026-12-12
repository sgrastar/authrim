import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  SQLITE_SNAPSHOT_SCHEMA,
  sqliteSnapshotTriggers,
  sqliteSnapshotPageQuery,
} from '../sqlite-snapshot';
import { sqliteSnapshotStartStatement } from '../sqlite-capture-plan';
import { packedSqliteRowToJson } from '../sqlite-packed-row';
import { expect, it } from 'vitest';
import {
  inspectBackupSchema,
  inventoryBackupSchemas,
} from '../../../../../../scripts/tenant-backup/schema-inventory';
import { planSqliteTenantDatasets } from '../sqlite-dataset-plan';
import type { TenantBackupSelection } from '../selection-contract';
const selection: TenantBackupSelection = {
  settings: true,
  users: false,
  admin: false,
  artifacts: false,
  logs: { audit: false, other: false, sensitive: false, period: 'all' },
};
function schemas(sql: string) {
  return inspectBackupSchema([sql]).tables;
}
it('uses explicit tenants.id ownership and direct tenant_id, excludes users without dropping their classification', () => {
  const tables = schemas(`CREATE TABLE tenants(id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE oauth_clients(id TEXT PRIMARY KEY NOT NULL,tenant_id TEXT NOT NULL);
    CREATE TABLE identity_accounts(id TEXT PRIMARY KEY NOT NULL,tenant_id TEXT NOT NULL);`);
  const plan = planSqliteTenantDatasets('core', tables, selection);
  expect(plan.entries.map((entry) => [entry.table, entry.selection.action])).toEqual([
    ['identity_accounts', 'excluded'],
    ['oauth_clients', 'selected'],
    ['tenants', 'selected'],
  ]);
  expect(plan.captureSchemas.map((schema) => schema.table)).toEqual(['oauth_clients', 'tenants']);
  expect(plan.captureSchemas[1]).toMatchObject({ tenantColumn: 'id' });
});
it('captures parent ownership even when the parent is a dependency rather than a selected dataset', () => {
  const plan = planSqliteTenantDatasets(
    'admin',
    schemas(`
    CREATE TABLE agent_execution_plans(id TEXT NOT NULL,version INTEGER NOT NULL,tenant_id TEXT NOT NULL,PRIMARY KEY(id,version));
    CREATE TABLE agent_bulk_tenant_executions(id TEXT PRIMARY KEY NOT NULL,bulk_plan_id TEXT NOT NULL,bulk_plan_version INTEGER NOT NULL);
  `),
    { ...selection, admin: true }
  );
  const child = plan.entries.find((entry) => entry.table === 'agent_bulk_tenant_executions');
  expect(child?.selection.action).toBe('selected');
  expect(child?.capture).toMatchObject({
    parent: {
      childColumns: ['bulk_plan_id', 'bulk_plan_version'],
      schema: { table: 'agent_execution_plans', tenantColumn: 'tenant_id' },
    },
  });
  expect(plan.captureSchemas.map((schema) => schema.table)).toEqual([
    'agent_execution_plans',
    'agent_bulk_tenant_executions',
  ]);
});
it('does not infer ownership from tenant_id when an explicit scoped rule exists', () => {
  const plan = planSqliteTenantDatasets(
    'admin',
    schemas(`
    CREATE TABLE admin_destinations(id TEXT PRIMARY KEY NOT NULL,tenant_id TEXT,scope_type TEXT,scope_id TEXT);
  `),
    selection
  );
  expect(plan.entries[0].concerns).toEqual([]);
  expect(plan.captureSchemas[0]).toMatchObject({
    tenantColumn: 'scope_id',
    scopeTypeColumn: 'scope_type',
  });
});
it.each([
  ['CREATE INDEX c_order ON oauth_clients(tenant_id, id)', 'c_order'],
  ['CREATE UNIQUE INDEX c_order ON oauth_clients(tenant_id, id)', 'c_order'],
  ['CREATE INDEX c_tenant ON oauth_clients(tenant_id)', undefined],
  ['CREATE INDEX c_wider ON oauth_clients(tenant_id, id, name)', undefined],
  ['CREATE INDEX c_desc ON oauth_clients(tenant_id, id DESC)', undefined],
  ['CREATE INDEX c_nocase ON oauth_clients(tenant_id, id COLLATE NOCASE)', undefined],
  ['CREATE INDEX c_partial ON oauth_clients(tenant_id, id) WHERE name IS NOT NULL', undefined],
  // The tenant equality compares with the column's NOCASE collation; a BINARY index can't serve it.
  [
    'CREATE INDEX c_binary ON oauth_clients(tenant_id COLLATE BINARY, id)',
    undefined,
    'tenant_id TEXT NOT NULL COLLATE NOCASE',
  ],
  [
    'CREATE INDEX c_inherit ON oauth_clients(tenant_id, id)',
    undefined,
    'tenant_id TEXT NOT NULL COLLATE NOCASE',
  ],
])(
  'records a (tenant, primary key) index for export paging: %s',
  (index, expected, tenant = 'tenant_id TEXT NOT NULL') => {
    const plan = planSqliteTenantDatasets(
      'core',
      schemas(`CREATE TABLE tenants(id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE oauth_clients(id TEXT PRIMARY KEY NOT NULL,${tenant},name TEXT);
      ${index};`),
      selection
    );
    const [clients, tenants] = plan.captureSchemas;
    // Absent rather than undefined, so plans without such an index persist byte-identically.
    expect(Object.keys(clients).includes('tenantOrderIndex')).toBe(expected !== undefined);
    expect(clients.table).toBe('oauth_clients');
    expect('parent' in clients ? null : clients.tenantOrderIndex).toBe(expected);
    // A key that starts with the tenant is already paged by tenant.
    expect(Object.keys(tenants).includes('tenantOrderIndex')).toBe(false);
  }
);
it('blocks partial capture when parent ownership cannot be resolved', () => {
  const plan = planSqliteTenantDatasets(
    'admin',
    schemas(`
    CREATE TABLE admin_roles(id TEXT PRIMARY KEY NOT NULL,tenant_id TEXT);
    CREATE TABLE agent_bulk_tenant_executions(id TEXT PRIMARY KEY NOT NULL,bulk_plan_id TEXT,bulk_plan_version INTEGER);
  `),
    { ...selection, admin: true }
  );
  expect(plan.entries.find((entry) => entry.table === 'admin_roles')?.capture).not.toBeNull();
  expect(
    plan.entries.find((entry) => entry.table === 'agent_bulk_tenant_executions')?.concerns
  ).toEqual(['backup_plan_parent_missing']);
  expect(plan.captureSchemas).toEqual([]);
});
it('requires the entire parent primary key', () => {
  const plan = planSqliteTenantDatasets(
    'admin',
    schemas(`
    CREATE TABLE agent_execution_plans(id TEXT NOT NULL,version INTEGER NOT NULL,tenant_id TEXT NOT NULL,PRIMARY KEY(tenant_id,id,version));
    CREATE TABLE agent_bulk_tenant_executions(id TEXT PRIMARY KEY NOT NULL,bulk_plan_id TEXT,bulk_plan_version INTEGER);
  `),
    { ...selection, admin: true }
  );
  expect(
    plan.entries.find((entry) => entry.table === 'agent_bulk_tenant_executions')?.concerns
  ).toEqual(['backup_plan_parent_key_mismatch']);
});
it('fails closed for unclassified tables or duplicate inventory entries', () => {
  const tables = schemas('CREATE TABLE unknown_table(id TEXT PRIMARY KEY NOT NULL,tenant_id TEXT)');
  expect(() => planSqliteTenantDatasets('core', tables, selection)).toThrow(
    'backup_plan_unclassified_table'
  );
  expect(() => planSqliteTenantDatasets('core', [...tables, ...tables], selection)).toThrow(
    'backup_plan_duplicate_table'
  );
});
it('preserves log-window requirements and never turns current safety state off', () => {
  const plan = planSqliteTenantDatasets(
    'core',
    schemas(`CREATE TABLE core_audit_events(id TEXT PRIMARY KEY NOT NULL,tenant_id TEXT);`),
    {
      ...selection,
      logs: { audit: true, other: false, sensitive: false, period: 7 },
    }
  );
  expect(plan.entries[0].selection).toEqual({ action: 'selected', timeFilter: 'log_window' });
});

it('splits user grants from role and group permission settings', () => {
  const tables = schemas(`CREATE TABLE resource_permissions(
    id TEXT PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL
  );`);
  const settingsPlan = planSqliteTenantDatasets('core', tables, selection);
  const settingsEntry = settingsPlan.entries[0];
  expect(settingsEntry.rowPartitions).toEqual([
    { value: 'user', kind: 'users', selection: { action: 'excluded', reason: 'not_selected' } },
    { value: 'role', kind: 'settings', selection: { action: 'selected', timeFilter: 'none' } },
    { value: 'group', kind: 'settings', selection: { action: 'selected', timeFilter: 'none' } },
  ]);
  expect(settingsEntry.capture).toMatchObject({
    rowPartition: { column: 'subject_type', values: ['user', 'role', 'group'] },
  });

  const usersPlan = planSqliteTenantDatasets('core', tables, {
    ...selection,
    settings: false,
    users: true,
  });
  expect(usersPlan.entries[0].selection).toEqual({ action: 'selected', timeFilter: 'none' });
  expect(
    usersPlan.entries[0].rowPartitions?.map(({ value, selection }) => [value, selection.action])
  ).toEqual([
    ['user', 'selected'],
    ['role', 'excluded'],
    ['group', 'excluded'],
  ]);
});

it('stops snapshot admission when a partitioned table contains an unknown row kind', () => {
  const sql = `CREATE TABLE resource_permissions(
    id TEXT PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL,
    subject_type TEXT NOT NULL
  );`;
  const plan = planSqliteTenantDatasets('core', schemas(sql), selection);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`${sql}${SQLITE_SNAPSHOT_SCHEMA}`);
    for (const capture of plan.captureSchemas) db.exec(sqliteSnapshotTriggers(capture));
    db.exec("INSERT INTO resource_permissions VALUES ('bad','a','device')");
    const start = sqliteSnapshotStartStatement(plan.captureSchemas, 'snapshot', 'a');
    expect(db.prepare(start.sql).run(...start.params).changes).toBe(0);
    expect(db.prepare('SELECT count(*) AS count FROM tenant_backup_snapshots').get()).toEqual({
      count: 0,
    });
  } finally {
    db.close();
  }
});

it('keeps scoped settings at the original tenant boundary through scope moves', async () => {
  const sql = `CREATE TABLE admin_destinations(id TEXT PRIMARY KEY NOT NULL,scope_type TEXT NOT NULL,scope_id TEXT NOT NULL,value TEXT);`;
  const plan = planSqliteTenantDatasets('admin', schemas(sql), selection);
  expect(plan.entries.every((entry) => entry.concerns.length === 0)).toBe(true);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(sql + SQLITE_SNAPSHOT_SCHEMA);
    db.exec(
      `INSERT INTO admin_destinations VALUES ('ours','tenant','a','old'),('platform','platform','a','hidden'),('other','tenant','b','hidden');`
    );
    for (const schema of plan.captureSchemas) db.exec(sqliteSnapshotTriggers(schema));
    const start = sqliteSnapshotStartStatement(plan.captureSchemas, 'snapshot', 'a');
    expect(db.prepare(start.sql).run(...start.params).changes).toBe(1);
    db.exec(`UPDATE admin_destinations SET scope_type='platform',value='changed' WHERE id='ours';
      UPDATE admin_destinations SET scope_type='tenant',value='changed' WHERE id='platform';
      INSERT INTO admin_destinations VALUES ('new-key','tenant','a','new');`);
    const target = plan.captureSchemas.find((schema) => schema.table === 'admin_destinations')!;
    const rows = db.prepare(sqliteSnapshotPageQuery(target)).all('snapshot', 'a', '', 100);
    expect(rows).toHaveLength(1);
    const bytes = rows[0].row_json as Uint8Array;
    async function* chunks() {
      yield bytes;
    }
    let json = '';
    for await (const part of packedSqliteRowToJson(chunks(), target.columns))
      json += new TextDecoder().decode(part);
    expect(JSON.parse(json)).toMatchObject({ id: ['text', 'ours'], value: ['text', 'old'] });
  } finally {
    db.close();
  }
});

it('pins tenantKey separately from tenant ID for logs', async () => {
  const sql = `CREATE TABLE log_chunk_record_index(id TEXT PRIMARY KEY NOT NULL,tenant_key TEXT NOT NULL);`;
  const plan = planSqliteTenantDatasets('admin', schemas(sql), selection);
  expect(plan.entries.every((entry) => entry.concerns.length === 0)).toBe(true);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(sql + SQLITE_SNAPSHOT_SCHEMA);
    db.exec(
      `INSERT INTO log_chunk_record_index VALUES ('ours','key-a'),('collision','a'),('other','key-b');`
    );
    for (const schema of plan.captureSchemas) db.exec(sqliteSnapshotTriggers(schema));
    expect(() => sqliteSnapshotStartStatement(plan.captureSchemas, 'snapshot', 'a')).toThrow(
      'snapshot_missing_tenant_key'
    );
    const start = sqliteSnapshotStartStatement(plan.captureSchemas, 'snapshot', 'a', 'key-a');
    expect(db.prepare(start.sql).run(...start.params).changes).toBe(1);
    expect(() => db.exec("UPDATE tenant_backup_snapshots SET tenant_key='key-b'")).toThrow(
      'snapshot_identity_immutable'
    );
    expect(() => db.exec("UPDATE tenant_backup_snapshots SET tenant_id='b'")).toThrow(
      'snapshot_identity_immutable'
    );
    db.exec("UPDATE log_chunk_record_index SET tenant_key='key-b' WHERE id='ours'");
    for (const schema of plan.captureSchemas) {
      const rows = db.prepare(sqliteSnapshotPageQuery(schema)).all('snapshot', 'a', '', 100);
      expect(rows).toHaveLength(1);
      const bytes = rows[0].row_json as Uint8Array;
      async function* chunks() {
        yield bytes;
      }
      let json = '';
      for await (const part of packedSqliteRowToJson(chunks(), schema.columns))
        json += new TextDecoder().decode(part);
      const record = JSON.parse(json);
      expect(record).toMatchObject({ id: ['text', 'ours'], tenant_key: ['text', 'key-a'] });
      expect(
        db.prepare(sqliteSnapshotPageQuery(schema)).all('snapshot', 'b', '', 100)
      ).toHaveLength(0);
    }
  } finally {
    db.close();
  }
});

it('binds Admin children to their resource parent, never their actor identifiers', () => {
  const plan = planSqliteTenantDatasets(
    'admin',
    schemas(`
      CREATE TABLE agent_execution_plans(id TEXT NOT NULL,version INTEGER NOT NULL,tenant_id TEXT NOT NULL,PRIMARY KEY(id,version));
      CREATE TABLE agent_bulk_tenant_executions(id TEXT PRIMARY KEY NOT NULL,bulk_plan_id TEXT NOT NULL,bulk_plan_version INTEGER NOT NULL,target_tenant_id TEXT);
    `),
    { ...selection, admin: true }
  );
  expect(
    plan.entries.find((entry) => entry.table === 'agent_bulk_tenant_executions')?.capture
  ).toMatchObject({
    parent: {
      childColumns: ['bulk_plan_id', 'bulk_plan_version'],
      schema: { table: 'agent_execution_plans', tenantColumn: 'tenant_id' },
    },
  });
});

it('uses both plan ID and version to isolate Agent bulk tenant executions', async () => {
  const sql = `CREATE TABLE agent_execution_plans(id TEXT NOT NULL,version INTEGER NOT NULL,tenant_id TEXT NOT NULL,PRIMARY KEY(id,version));
    CREATE TABLE agent_bulk_tenant_executions(id TEXT PRIMARY KEY NOT NULL,bulk_plan_id TEXT NOT NULL,bulk_plan_version INTEGER NOT NULL,value TEXT);`;
  const plan = planSqliteTenantDatasets('admin', schemas(sql), { ...selection, admin: true });
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(sql + SQLITE_SNAPSHOT_SCHEMA);
    db.exec(`INSERT INTO agent_execution_plans VALUES ('same',1,'a'),('same',2,'b');
      INSERT INTO agent_bulk_tenant_executions VALUES ('exec-1','same',1,'old-a'),('exec-2','same',2,'private-b');`);
    for (const schema of plan.captureSchemas) db.exec(sqliteSnapshotTriggers(schema));
    const start = sqliteSnapshotStartStatement(plan.captureSchemas, 's', 'a');
    expect(db.prepare(start.sql).run(...start.params).changes).toBe(1);
    db.exec(`UPDATE agent_execution_plans SET tenant_id='b' WHERE version=1;
      UPDATE agent_bulk_tenant_executions SET value='changed';`);
    const child = plan.captureSchemas.find(
      (schema) => schema.table === 'agent_bulk_tenant_executions'
    );
    expect(child).toBeDefined();
    if (!child) throw new Error('missing_child');
    const rows = db.prepare(sqliteSnapshotPageQuery(child)).all('s', 'a', '', 100);
    expect(rows).toHaveLength(1);
    async function* chunks() {
      yield rows[0].row_json as Uint8Array;
    }
    let json = '';
    for await (const part of packedSqliteRowToJson(chunks(), child.columns))
      json += new TextDecoder().decode(part);
    expect(JSON.parse(json)).toMatchObject({
      bulk_plan_version: ['integer', '1'],
      value: ['text', 'old-a'],
    });
  } finally {
    db.close();
  }
});

it('excludes transient Agent auth sessions while retaining invitation lifecycle records', () => {
  const plan = planSqliteTenantDatasets(
    'admin',
    schemas(`
    CREATE TABLE admin_invitations(id TEXT PRIMARY KEY NOT NULL,tenant_id TEXT NOT NULL,status TEXT);
    CREATE TABLE agent_auth_sessions(id TEXT PRIMARY KEY NOT NULL,tenant_id TEXT NOT NULL,session_kind TEXT);
  `),
    { ...selection, admin: true }
  );
  expect(plan.entries.find((entry) => entry.table === 'agent_auth_sessions')?.selection).toEqual({
    action: 'excluded',
    reason: 'ephemeral',
  });
  expect(plan.captureSchemas.map((schema) => schema.table)).toEqual(['admin_invitations']);
});

it('plans the consolidated Admin ownership adapters against manifest-selected migrations', () => {
  const root = fileURLToPath(new URL('../../../../../../', import.meta.url));
  const stream = inventoryBackupSchemas(root).inspectedStreams.find(
    (stream) => stream.id === 'admin-d1'
  );
  if (!stream) throw new Error('missing_admin_stream');
  const plan = planSqliteTenantDatasets('admin', stream.tables, { ...selection, admin: true });
  for (const table of [
    'agent_bulk_tenant_executions',
    'admin_destinations',
    'internal_notification_routes',
    'admin_coordination_state',
    'settings_documents',
  ]) {
    const entry = plan.entries.find((entry) => entry.table === table);
    expect(entry?.concerns, table).toEqual([]);
    expect(entry?.capture, table).not.toBeNull();
  }
  expect(plan.entries.find((entry) => entry.table === 'admin_credentials')).toMatchObject({
    selection: { action: 'excluded', reason: 'ephemeral' },
    capture: null,
    concerns: [],
  });
});
