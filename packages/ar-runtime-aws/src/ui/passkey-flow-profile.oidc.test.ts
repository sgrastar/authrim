// The tenant-default login Flow check of a new environment's tenant runtime: the passkey-only
// profile with an OpenID Connect completion (or none), the login client and its approved origin,
// all read with SELECT only from the Core tables the end-user role may read.
import { CORE_RUNTIME_PERMISSION_MANIFEST } from '@authrim/ar-lib-core/db/runtime-role-permissions';
import { beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  freshTenantDatabases,
  LOGIN,
  passkeyOnlyOidcLoginFlowSnapshots,
  TENANT,
  type FreshTenantDatabases,
} from '../__tests__/fresh-tenant-fixture';
import {
  assertPasskeyOnlyLoginRuntimeProfile,
  assertPasskeyOnlyOidcFlowReady,
  assertPasskeyOnlySamlRuntimeProfile,
} from './passkey-flow-profile';

let databases: FreshTenantDatabases;

beforeEach(async () => {
  databases = await freshTenantDatabases();
}, 60_000);

function runtime(block?: unknown): unknown {
  const value = JSON.parse(passkeyOnlyOidcLoginFlowSnapshots().runtime) as {
    ui: { steps: Array<{ config?: Record<string, unknown> }> };
  };
  value.ui.steps[2].config = block === undefined ? {} : { completion_block: block };
  return value;
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  return 'ready';
}

const check = (db: Pick<DatabaseAdapter, 'queryOne'> = databases.coreEndUser) =>
  code(assertPasskeyOnlyOidcFlowReady(db, TENANT, LOGIN));

function addClient(overrides: Record<string, unknown> = {}) {
  const row = {
    client_id: 'login-ui',
    tenant_id: TENANT,
    client_name: 'Login UI',
    redirect_uris: '[]',
    grant_types: '["authorization_code"]',
    response_types: '["code"]',
    application_type: 'web',
    allowed_channels: '["direct","browser"]',
    enabled: 1,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
  const columns = Object.keys(row);
  databases.coreDb
    .prepare(
      `INSERT INTO oauth_clients (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
    )
    .run(...Object.values(row));
}

function addOrigin(origin = LOGIN, handoff = 1) {
  databases.coreDb
    .prepare(
      `INSERT INTO web_origin_registry (id, tenant_id, client_id, origin, handoff_allowed, is_active, created_at, updated_at)
       VALUES (?, 'default', 'login-ui', ?, ?, 1, 1, 1)`
    )
    .run(`origin-${origin}`, origin, handoff);
}

describe('the passkey-only login profile', () => {
  it('takes the completion block of the protocol served, or none', () => {
    expect(() =>
      assertPasskeyOnlyLoginRuntimeProfile(runtime(), { completion: 'oidc' })
    ).not.toThrow();
    expect(() =>
      assertPasskeyOnlyLoginRuntimeProfile(runtime({ protocol: 'oidc' }), { completion: 'oidc' })
    ).not.toThrow();
    expect(() =>
      assertPasskeyOnlyLoginRuntimeProfile(runtime({ protocol: 'saml' }), { completion: 'oidc' })
    ).toThrow('aws_login_flow_profile_unsupported');
    expect(() => assertPasskeyOnlySamlRuntimeProfile(runtime({ protocol: 'oidc' }))).toThrow(
      'aws_login_flow_profile_unsupported'
    );
    expect(() => assertPasskeyOnlySamlRuntimeProfile(runtime({ protocol: 'saml' }))).not.toThrow();
  });
});

describe('the tenant-default login Flow check', () => {
  it('names each missing piece in order, then passes', async () => {
    // The baseline's Flow offers more than a passkey.
    expect(await check()).toBe('aws_login_flow_profile_unsupported');
    databases.publishPasskeyOnlyLoginFlow();
    expect(await check()).toBe('aws_login_client_unavailable');
    addClient({ allowed_channels: '["direct"]' });
    expect(await check()).toBe('aws_login_client_channel_unavailable');
    databases.coreDb.exec(
      `UPDATE oauth_clients SET allowed_channels = '["direct","browser"]' WHERE client_id = 'login-ui'`
    );
    addOrigin(LOGIN, 0);
    expect(await check()).toBe('aws_login_origin_unavailable');
    databases.coreDb.exec('UPDATE web_origin_registry SET handoff_allowed = 1');
    expect(await check()).toBe('ready');
    // A disabled or secret-holding client is not the login client.
    databases.coreDb.exec("UPDATE oauth_clients SET enabled = 0 WHERE client_id = 'login-ui'");
    expect(await check()).toBe('aws_login_client_unavailable');
  });

  it('needs the tenant-wide assignment and its published version', async () => {
    databases.publishPasskeyOnlyLoginFlow();
    addClient();
    addOrigin();
    databases.coreDb.exec(
      "UPDATE flow_assignments SET enabled = 0 WHERE tenant_id = 'default' AND target_type = 'tenant'"
    );
    expect(await check()).toBe('aws_login_flow_assignment_missing');
  });

  it('refuses a bad origin or client id before reading anything', async () => {
    const reads: string[] = [];
    const db = {
      queryOne: (sql: string) => {
        reads.push(sql);
        return Promise.resolve(null);
      },
    } as unknown as Pick<DatabaseAdapter, 'queryOne'>;
    expect(await code(assertPasskeyOnlyOidcFlowReady(db, TENANT, 'not a url'))).toBe(
      'aws_login_origin_invalid'
    );
    for (const [origin, clientId, tenant] of [
      ['http://login.example.test', 'login-ui', TENANT],
      [`${LOGIN}/`, 'login-ui', TENANT],
      [LOGIN, 'bad client', TENANT],
      [LOGIN, 'login-ui', ''],
    ])
      expect(await code(assertPasskeyOnlyOidcFlowReady(db, tenant, origin, clientId))).toBe(
        'aws_login_flow_inventory_invalid'
      );
    expect(reads).toEqual([]);
  });

  it('reads with SELECT only, from Core tables the end-user role may read', async () => {
    databases.publishPasskeyOnlyLoginFlow();
    addClient();
    addOrigin();
    const statements: string[] = [];
    const db = {
      queryOne: (sql: string, params?: unknown[]) => {
        statements.push(sql);
        return databases.coreEndUser.queryOne(sql, params);
      },
    } as unknown as Pick<DatabaseAdapter, 'queryOne'>;
    expect(await check(db)).toBe('ready');
    const tables = new Set<string>();
    for (const sql of statements) {
      expect(sql.trimStart().startsWith('SELECT')).toBe(true);
      for (const match of sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/gu)) tables.add(match[1]);
    }
    expect([...tables].sort()).toEqual([
      'flow_assignments',
      'flow_versions',
      'flows',
      'oauth_clients',
      'web_origin_registry',
    ]);
    for (const table of tables)
      expect(CORE_RUNTIME_PERMISSION_MANIFEST.tables as readonly string[]).toContain(table);
  });
});
