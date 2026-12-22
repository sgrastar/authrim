import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  buildPostgresMaintenanceRoleGrantStatements,
  CONTROL_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  maintenanceRolePrivileges,
  PII_RUNTIME_PERMISSION_MANIFEST,
  POSTGRES_RUNTIME_PERMISSION_MANIFESTS,
  type RuntimeRolePermissionManifest,
  type StandbyWriteException,
} from '../runtime-role-permissions';

const REPO_ROOT = resolve(__dirname, '../../../../..');

function parsePostgresSchemaColumns(family: string): Map<string, Set<string>> {
  const dir = resolve(REPO_ROOT, 'migrations', family.replaceAll('_', '-'), 'postgresql');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const tables = new Map<string, Set<string>>();

  for (const file of files) {
    const raw = readFileSync(resolve(dir, file), 'utf8')
      .replace(/--[^\n]*/gu, '')
      .replace(/\/\*[\s\S]*?\*\//gu, '');

    // Parse CREATE TABLE [IF NOT EXISTS] [public.]table_name ( ... );
    const createRegex =
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(([\s\S]*?)\);/giu;
    let match: RegExpExecArray | null;
    while ((match = createRegex.exec(raw)) !== null) {
      const tableName = (match[1] ?? '').toLowerCase();
      const body = match[2] ?? '';
      const cols = tables.get(tableName) ?? new Set<string>();
      const topLevelItems: string[] = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < body.length; i += 1) {
        const ch = body[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        else if (ch === ',' && depth === 0) {
          topLevelItems.push(body.slice(start, i));
          start = i + 1;
        }
      }
      topLevelItems.push(body.slice(start));
      for (const item of topLevelItems) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (/^(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY)\b/iu.test(trimmed)) {
          continue;
        }
        const colMatch = /^"?([a-z_][a-z0-9_]*)"?\s+/iu.exec(trimmed);
        if (colMatch?.[1]) {
          cols.add(colMatch[1].toLowerCase());
        }
      }
      tables.set(tableName, cols);
    }

    // Parse ALTER TABLE [IF EXISTS] [ONLY] [public.]table_name ADD [COLUMN] [IF NOT EXISTS] col_name ...
    const alterRegex =
      /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s+([\s\S]*?);/giu;
    while ((match = alterRegex.exec(raw)) !== null) {
      const tableName = (match[1] ?? '').toLowerCase();
      const actions = match[2] ?? '';
      const cols = tables.get(tableName) ?? new Set<string>();
      const addColRegex =
        /ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z_][a-z0-9_]*)"?\s+/giu;
      let addMatch: RegExpExecArray | null;
      while ((addMatch = addColRegex.exec(actions)) !== null) {
        const candidate = (addMatch[1] ?? '').toLowerCase();
        if (!['constraint', 'primary', 'unique', 'check', 'foreign'].includes(candidate)) {
          cols.add(candidate);
        }
      }
      const dropColRegex = /DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?"?([a-z_][a-z0-9_]*)"?/giu;
      let dropMatch: RegExpExecArray | null;
      while ((dropMatch = dropColRegex.exec(actions)) !== null) {
        cols.delete((dropMatch[1] ?? '').toLowerCase());
      }
      tables.set(tableName, cols);
    }
  }
  return tables;
}

describe('POSTGRES_RUNTIME_PERMISSION_MANIFESTS 1:1 PostgreSQL migration column parity', () => {
  const manifestEntries: Array<[string, RuntimeRolePermissionManifest]> = Object.entries(
    POSTGRES_RUNTIME_PERMISSION_MANIFESTS
  );
  for (const [family, manifest] of manifestEntries) {
    it(`verifies every table and column in ${family} manifest exists in migrations/${family}/postgresql`, () => {
      const schema = parsePostgresSchemaColumns(family);
      for (const table of manifest.tables) {
        expect(schema.has(table), `${family}: missing table ${table}`).toBe(true);
      }

      const checkTableList = (label: string, list: readonly string[] | undefined) => {
        for (const table of list ?? []) {
          expect(schema.has(table), `${family}.${label}: missing table ${table}`).toBe(true);
        }
      };
      checkTableList('adminWriterReadTables', manifest.adminWriterReadTables);
      checkTableList('adminUserWriterReadTables', manifest.adminUserWriterReadTables);
      checkTableList('endUserReadTables', manifest.endUserReadTables);
      checkTableList('endUserPublicationReadTables', manifest.endUserPublicationReadTables);
      checkTableList('maintenanceReadTables', manifest.maintenanceReadTables);

      const exceptionGroups: Array<[string, readonly StandbyWriteException[] | undefined]> = [
        ['readOnlyWriteExceptions', manifest.readOnlyWriteExceptions],
        ['setupWriteExceptions', manifest.setupWriteExceptions],
        ['settingsWriteExceptions', manifest.settingsWriteExceptions],
        ['administrationWriteExceptions', manifest.administrationWriteExceptions],
        ['directoryWriteExceptions', manifest.directoryWriteExceptions],
        ['usersWriteExceptions', manifest.usersWriteExceptions],
        ['tenantsWriteExceptions', manifest.tenantsWriteExceptions],
        ['maintenanceWriteExceptions', manifest.maintenanceWriteExceptions],
        ['adminDirectoryWriterExceptions', manifest.adminDirectoryWriterExceptions],
        ['adminClientWriterExceptions', manifest.adminClientWriterExceptions],
        ['adminUserWriterExceptions', manifest.adminUserWriterExceptions],
        ['adminTenantWriterExceptions', manifest.adminTenantWriterExceptions],
        ['endUserWriteExceptions', manifest.endUserWriteExceptions],
        ['endUserPublicationWriteExceptions', manifest.endUserPublicationWriteExceptions],
      ];

      for (const [groupName, exceptions] of exceptionGroups) {
        for (const entry of exceptions ?? []) {
          const cols = schema.get(entry.table);
          expect(cols, `${family}.${groupName}: missing table ${entry.table}`).toBeDefined();
          for (const col of entry.insertableColumns ?? []) {
            expect(
              cols?.has(col),
              `${family}.${groupName}.${entry.table}: missing insertable column ${col}`
            ).toBe(true);
          }
          for (const col of entry.updatableColumns ?? []) {
            expect(
              cols?.has(col),
              `${family}.${groupName}.${entry.table}: missing updatable column ${col}`
            ).toBe(true);
          }
        }
      }
    });
  }
});

describe('buildPostgresMaintenanceRoleGrantStatements & maintenanceRolePrivileges', () => {
  it('grants scheduled maintenance privileges on admin without DELETE/TRUNCATE/UPDATE on admin_audit_log or migration_metadata', () => {
    const statements = buildPostgresMaintenanceRoleGrantStatements(
      ADMIN_RUNTIME_PERMISSION_MANIFEST,
      'authrim_admin_maintenance'
    );
    const joined = statements.join('\n');
    expect(joined).not.toContain('migration_metadata');
    expect(joined).not.toContain('DELETE ON TABLE "admin_audit_log"');
    expect(joined).not.toContain('TRUNCATE');
    expect(joined).not.toMatch(/UPDATE.*ON TABLE "admin_audit_log"/u);
    expect(joined).not.toMatch(/INSERT.*ON TABLE "admin_users"/u);
    expect(joined).not.toMatch(/DELETE.*ON TABLE "admin_users"/u);
    expect(joined).not.toMatch(/UPDATE.*ON TABLE "settings_documents"/u);

    expect(joined).toContain('GRANT INSERT, DELETE ON TABLE "log_iceberg_records"');
    expect(joined).toContain('GRANT INSERT, DELETE ON TABLE "log_object_catalog"');
    expect(joined).toContain('GRANT INSERT, DELETE ON TABLE "log_iceberg_governance"');
    expect(joined).toContain('GRANT DELETE ON TABLE "admin_sessions"');

    const privileges = maintenanceRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST);
    expect(privileges.some((p) => p.table === 'admin_audit_log' && p.privilege !== 'SELECT')).toBe(
      false
    );
    expect(privileges.some((p) => p.table === 'migration_metadata')).toBe(false);
  });

  it('grants narrow maintenance privileges on control, core, and pii without migration_metadata access', () => {
    for (const [manifest, role] of [
      [CONTROL_RUNTIME_PERMISSION_MANIFEST, 'authrim_control_maintenance'],
      [CORE_RUNTIME_PERMISSION_MANIFEST, 'authrim_core_maintenance'],
      [PII_RUNTIME_PERMISSION_MANIFEST, 'authrim_pii_maintenance'],
    ] as const) {
      const statements = buildPostgresMaintenanceRoleGrantStatements(manifest, role);
      const joined = statements.join('\n');
      expect(joined).not.toContain('migration_metadata');
      expect(joined).not.toContain('TRUNCATE');
      const privileges = maintenanceRolePrivileges(manifest);
      expect(privileges.some((p) => p.table === 'migration_metadata')).toBe(false);
      expect(privileges.length).toBeGreaterThan(0);
    }

    const controlJoined = buildPostgresMaintenanceRoleGrantStatements(
      CONTROL_RUNTIME_PERMISSION_MANIFEST,
      'authrim_control_maintenance'
    ).join('\n');
    expect(controlJoined).toContain('GRANT INSERT, DELETE ON TABLE "control_backup_boundaries"');
    expect(controlJoined).not.toContain('"control_tenant_shards"');

    const coreJoined = buildPostgresMaintenanceRoleGrantStatements(
      CORE_RUNTIME_PERMISSION_MANIFEST,
      'authrim_core_maintenance'
    ).join('\n');
    expect(coreJoined).not.toMatch(/(?:INSERT|UPDATE|DELETE).*ON TABLE "oauth_clients"/u);
    expect(coreJoined).not.toMatch(/(?:INSERT|UPDATE|DELETE).*ON TABLE "web_origin_registry"/u);
    expect(coreJoined).not.toMatch(/(?:INSERT|UPDATE|DELETE).*ON TABLE "identity_accounts"/u);
    expect(coreJoined).not.toMatch(/(?:INSERT|UPDATE|DELETE).*ON TABLE "identity_subjects"/u);
    expect(coreJoined).not.toMatch(/(?:INSERT|UPDATE|DELETE).*ON TABLE "core_event_outbox"/u);
    expect(coreJoined).toContain('GRANT DELETE ON TABLE "password_reset_tokens"');
    expect(coreJoined).toContain('GRANT DELETE ON TABLE "idempotency_records"');
    expect(coreJoined).toContain('GRANT DELETE ON TABLE "device_secrets"');

    const piiJoined = buildPostgresMaintenanceRoleGrantStatements(
      PII_RUNTIME_PERMISSION_MANIFEST,
      'authrim_pii_maintenance'
    ).join('\n');
    expect(piiJoined).not.toMatch(/GRANT INSERT ON TABLE "account_pii_records"/u);
    expect(piiJoined).not.toContain('"email"');
    expect(piiJoined).not.toContain('"phone_number"');
    expect(piiJoined).not.toContain('"display_name"');
    expect(piiJoined).not.toContain('"preferred_username"');
    expect(piiJoined).toContain(
      'GRANT UPDATE ("version", "updated_at") ON TABLE "account_pii_records"'
    );
    expect(piiJoined).toContain('GRANT DELETE ON TABLE "pii_erasure_tombstones"');
    expect(piiJoined).toContain('GRANT DELETE ON TABLE "pii_coordination_state"');
  });
});
