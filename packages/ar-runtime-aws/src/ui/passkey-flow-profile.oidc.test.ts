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
import { passkeyLoginFlowDefinition } from '../tenant/passkey-login-flow-definition';
import {
  assertPasskeyOnlyLoginRuntimeProfile,
  assertPasskeyOnlyOidcFlowReady,
  assertPasskeyOnlySamlRuntimeProfile,
} from './passkey-flow-profile';

let databases: FreshTenantDatabases;

beforeEach(async () => {
  databases = await freshTenantDatabases();
}, 60_000);

type Runtime = { ui: { steps: Array<{ config?: Record<string, unknown> }> } };

function runtime(block?: unknown): Runtime {
  const value = JSON.parse(passkeyOnlyOidcLoginFlowSnapshots().runtime) as Runtime;
  value.ui.steps[2].config = block === undefined ? {} : { completion_block: block };
  return value;
}

/** The same Flow with the sign-in step's screen set to `screenRef` (undefined: none named). */
function withScreen(value: Runtime, screenRef: string | undefined): Runtime {
  const config = { ...value.ui.steps[1].config };
  if (screenRef === undefined) delete config.screen_ref;
  else config.screen_ref = screenRef;
  value.ui.steps[1].config = config;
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
    // The SAML page draws its own form: its Flow names no screen.
    expect(() =>
      assertPasskeyOnlySamlRuntimeProfile(withScreen(runtime({ protocol: 'saml' }), undefined))
    ).not.toThrow();
    expect(() => assertPasskeyOnlySamlRuntimeProfile(runtime({ protocol: 'saml' }))).toThrow(
      'aws_login_flow_profile_unsupported'
    );
  });

  it('needs the sign-in step to name the built-in sign-in screen', () => {
    // The login UI draws the step from its screen and offers nothing to sign in with without one.
    for (const screenRef of [undefined, 'custom', 'registration', '', 'Login']) {
      expect(
        () =>
          assertPasskeyOnlyLoginRuntimeProfile(withScreen(runtime(), screenRef), {
            completion: 'oidc',
          }),
        String(screenRef)
      ).toThrow('aws_login_flow_profile_unsupported');
    }
  });

  it('takes the Flow a new tenant is given', () => {
    const { runtime: published } = passkeyLoginFlowDefinition();
    expect(() =>
      assertPasskeyOnlyLoginRuntimeProfile(published, { completion: 'oidc' })
    ).not.toThrow();
    const step = published.ui.steps.find(
      (entry) => entry.component === 'authentication_method_selector'
    );
    expect((step?.config as Record<string, unknown>).screen_ref).toBe('login');
  });
});

/** The published Flow with its sign-in step naming `handles`, each with a branch of its own. */
function publishWithBranches(handles: string[] | undefined, branches: string[] = handles ?? []) {
  const { editor, runtime: published } = passkeyLoginFlowDefinition();
  const step = published.ui.steps[1];
  step.config = { ...(step.config as object), ...(handles ? { output_handles: handles } : {}) };
  for (const handle of branches)
    editor.edges.push({
      id: `authentication:${handle}`,
      source: 'authentication',
      source_handle: handle,
      target: 'oidc-authorization-complete',
    });
  databases.publishPasskeyOnlyLoginFlow();
  databases.coreDb
    .prepare(
      `UPDATE flow_versions SET runtime_snapshot_json = ?, editor_snapshot_json = ?
        WHERE id = (SELECT f.published_version_id FROM flows f JOIN flow_assignments a
                      ON a.flow_id = f.id
                     WHERE a.target_type = 'tenant' AND a.flow_kind = 'login')`
    )
    .run(JSON.stringify(published), JSON.stringify(editor));
}

describe('the methods of the sign-in step', () => {
  it.each([
    ['none named: whichever the tenant offers', undefined, undefined],
    ['a passkey only, as Flows published before', ['passkey'], undefined],
    [
      'an emailed code and external providers',
      ['passkey', 'mail_otp', 'google', 'my_idp'],
      undefined,
    ],
  ])('takes %s', async (_name, handles, branches) => {
    publishWithBranches(handles, branches);
    addClient();
    addOrigin();
    expect(await check()).toBe('ready');
  });

  it.each([
    ['no passkey', ['google'], undefined],
    ['a method not served', ['passkey', 'totp'], undefined],
    ['a guest', ['passkey', 'guest'], undefined],
    ['a handle no provider has', ['passkey', 'My IdP'], undefined],
    ['one named twice', ['passkey', 'google', 'google'], undefined],
    ['an empty list', [], undefined],
    ['a branch missing', ['passkey', 'google'], ['passkey']],
    ['a branch for some methods and none named', undefined, ['passkey']],
  ])('refuses %s', async (_name, handles, branches) => {
    publishWithBranches(handles, branches);
    addClient();
    addOrigin();
    expect(await check()).toBe('aws_login_flow_profile_unsupported');
  });

  it('keeps the SAML page to a passkey it names', () => {
    for (const handles of [undefined, ['passkey', 'google'], ['passkey', 'mail_otp']]) {
      const value = withScreen(runtime({ protocol: 'saml' }), undefined);
      const config = { ...value.ui.steps[1].config };
      delete config.output_handles;
      delete config.authentication_profile_ref;
      value.ui.steps[1].config = { ...config, ...(handles ? { output_handles: handles } : {}) };
      expect(() => assertPasskeyOnlySamlRuntimeProfile(value), String(handles)).toThrow(
        'aws_login_flow_profile_unsupported'
      );
    }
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
    // The sign-in screen the Flow names has to be there to draw.
    databases.coreDb.exec("UPDATE screens SET is_active = 0 WHERE screen_key LIKE 'login%'");
    expect(await check()).toBe('aws_login_screen_missing');
    databases.coreDb.exec("UPDATE screens SET is_active = 1 WHERE screen_key LIKE 'login%'");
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
      'screens',
      'web_origin_registry',
    ]);
    for (const table of tables)
      expect(CORE_RUNTIME_PERMISSION_MANIFEST.tables as readonly string[]).toContain(table);
  });
});
