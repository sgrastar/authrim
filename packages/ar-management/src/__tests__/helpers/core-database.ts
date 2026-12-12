import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLiteDatabase } from '../test-sqlite';

/**
 * The real Core baseline on SQLite: `oauth_clients`, `identity_providers` and the platform's
 * `tenants` directory as the migration creates them. For tests that read the apps of a tenant (or
 * the list of tenants) the way production does.
 */
const REPO_ROOT = resolve(__dirname, '../../../../..');

export function openCoreDatabase(): SQLiteDatabase {
  const db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/core/d1'))) {
    db.exec(sql);
  }
  // The baseline seeds the default tenant; the tests name their own.
  db.exec('DELETE FROM tenants');
  return db;
}

export function insertTenant(db: SQLiteDatabase, id: string): void {
  db.prepare(
    `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 1)`
  ).run(id, `code-${id}`, `key-${id}`, `Tenant ${id}`);
}

/** An OIDC client; `identityMapping` is stored as the admin API stores it (JSON text) unless a string. */
export function insertOAuthClient(
  db: SQLiteDatabase,
  input: { tenantId: string; clientId: string; identityMapping?: unknown }
): void {
  const mapping =
    input.identityMapping === undefined
      ? null
      : typeof input.identityMapping === 'string'
        ? input.identityMapping
        : JSON.stringify(input.identityMapping);
  db.prepare(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, response_types,
       token_endpoint_auth_method, require_pkce, tenant_id, identity_mapping, created_at, updated_at)
     VALUES (?, ?, '["https://example.com/callback"]', '["authorization_code"]', '["code"]',
       'none', 1, ?, ?, 1, 1)`
  ).run(input.clientId, `Client ${input.clientId}`, input.tenantId, mapping);
}

export function insertSamlProvider(
  db: SQLiteDatabase,
  input: { tenantId: string; id: string; providerType?: string; config: unknown }
): void {
  const providerType = input.providerType ?? 'saml_sp';
  const configObj =
    typeof input.config === 'string'
      ? (JSON.parse(input.config) as Record<string, unknown>)
      : (input.config as Record<string, unknown>);
  const entityId = typeof configObj?.entityId === 'string' ? configObj.entityId : null;
  db.prepare(
    `INSERT INTO external_identity_providers (id, name, protocol, provider_type, entity_id, config_json, tenant_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`
  ).run(
    input.id,
    `Provider ${input.id}`,
    providerType === 'saml_idp' ? 'saml_idp' : 'saml_sp',
    providerType,
    entityId,
    typeof input.config === 'string' ? input.config : JSON.stringify(input.config),
    input.tenantId
  );
}
