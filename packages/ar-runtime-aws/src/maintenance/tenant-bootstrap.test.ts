// Preparing and enabling a new environment's tenant runtime over SQLite stand-ins of the Core and
// Admin databases: what is written (and audited) once, what is kept, what is refused, and that
// readiness is checked exactly as the serving runtime checks it.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminAuditLogRepository } from '@authrim/ar-lib-core';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { readTenantRuntimeBootstrapPhase } from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import {
  buildPolicyConstrainedRegionShardConfig,
  getRegionShardConfig,
  validateRegionShardResidencyStrict,
} from '@authrim/ar-lib-core/utils/region-sharding';
import {
  FAMILY_ID,
  freshTenantDatabases,
  ISSUER,
  KMS_KEY,
  LOGIN,
  TENANT,
  type FreshTenantDatabases,
} from '../__tests__/fresh-tenant-fixture';
import { openKeyManagerState } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { createKeyStateStore } from '../keys/key-state-store';
import type { AwsSignInCapabilities } from '../startup/sign-in-capabilities';
import { ADMIN_DATABASE_PROFILES } from './database';
import { servingSignInCapabilities } from './serving-sign-in';
import {
  assertOwnerSideTenantReady,
  parseTenantBootstrapActionInput,
  runTenantBootstrapAction,
  tenantBootstrapFailureCode,
  type TenantBootstrapContext,
} from './tenant-bootstrap';
import {
  defaultTenantRegionShardDocument,
  TENANT_RUNTIME_SETTINGS,
} from './tenant-bootstrap-writes';
import {
  BASELINE_LOGIN_ASSIGNMENT_ID,
  BASELINE_LOGIN_FLOW_ID,
  BASELINE_LOGIN_FLOW_VERSION_ID,
  PASSKEY_LOGIN_FLOW_ID,
  PASSKEY_LOGIN_FLOW_VERSION_ID,
  passkeyLoginFlowDefinition,
} from './tenant-bootstrap-login-flow';
import {
  assertPasskeyOnlyLoginRuntimeProfile,
  assertPasskeyOnlySamlRuntimeProfile,
} from '../ui/passkey-flow-profile';
import { STANDARD_SIGN_UP_FLOW_ID } from '../tenant/sign-up-flow';
import {
  bootstrapTenantEnv,
  sqliteTenantBootstrapContext,
} from '../__tests__/tenant-bootstrap-context';

// The state database is a stand-in here; its schema has tests of its own.
vi.mock('../import/aws-schema-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../import/aws-schema-bootstrap')>()),
  assertAwsRuntimeSchemaReady: async () => undefined,
}));

let databases: FreshTenantDatabases;
let context: TenantBootstrapContext;
let clock: number;

const BOOTSTRAP = {
  action: 'tenant-bootstrap',
  tenantId: TENANT,
  layout: { issuerOrigin: ISSUER, loginUiOrigin: LOGIN },
  tokenFamilyId: FAMILY_ID,
} as const;

beforeEach(async () => {
  databases = await freshTenantDatabases();
  clock = 1_800_000_100_000;
  context = sqliteTenantBootstrapContext(databases, () => (clock += 1));
}, 60_000);

const count = (db: 'admin' | 'core', sql: string) =>
  Number(
    ((db === 'admin' ? databases.adminDb : databases.coreDb).prepare(sql).get() as { n: number }).n
  );
/** Admin audit records (each a stored record with its receipt). */
const adminAudits = () =>
  count('admin', "SELECT COUNT(*) AS n FROM admin_audit_log WHERE event_kind = 'receipt'");
const coreAudits = () =>
  count('core', "SELECT COUNT(*) AS n FROM core_audit_events WHERE event_category = 'tenant'");

async function run(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await runTenantBootstrapAction(
    context,
    parseTenantBootstrapActionInput(input)
  )) as Record<string, unknown>;
}

async function failure(input: Record<string, unknown>): Promise<string | undefined> {
  try {
    await run(input);
  } catch (error) {
    return tenantBootstrapFailureCode(error) ?? (error as Error).message;
  }
  return undefined;
}

const assignedFlow = () =>
  (
    databases.coreDb
      .prepare(
        `SELECT flow_id FROM flow_assignments
          WHERE tenant_id = 'default' AND target_type = 'tenant' AND flow_kind = 'login'`
      )
      .get() as { flow_id: string }
  ).flow_id;

const phase = async () =>
  (await readTenantRuntimeBootstrapPhase(databases.settingsReader, TENANT))?.phase;

describe('tenant-bootstrap', () => {
  it('prepares a pristine environment in one run, writes everything once, then nothing', async () => {
    const prepared = await run(BOOTSTRAP);
    expect(prepared).toEqual({
      tenantId: TENANT,
      phase: 'prepared',
      changed: {
        phase: true,
        signingKeys: true,
        tenantSecrets: true,
        settings: ['authentication-methods', 'oauth', 'security'],
        loginClient: true,
        approvedOrigin: true,
        loginFlow: true,
        signUpFlow: true,
        regionShard: true,
      },
    });
    expect(context.reapplyReaderGrants).toHaveBeenCalledTimes(1);
    // Written and audited: two phases, three settings documents, the region shard document; the
    // login client, its origin, the login Flow and the sign-up Flow with a Core audit row each.
    expect(adminAudits()).toBe(6);
    expect(coreAudits()).toBe(4);
    const client = databases.coreDb
      .prepare(
        `SELECT client_name, redirect_uris, allowed_channels, application_type, token_endpoint_auth_method,
                is_trusted, skip_consent, require_pkce, enabled, client_secret_hash
           FROM oauth_clients WHERE tenant_id = 'default' AND client_id = 'login-ui'`
      )
      .get();
    expect(client).toEqual({
      client_name: 'Login UI',
      redirect_uris: '[]',
      allowed_channels: '["direct","browser"]',
      application_type: 'web',
      token_endpoint_auth_method: 'none',
      is_trusted: 1,
      skip_consent: 1,
      require_pkce: 1,
      enabled: 1,
      client_secret_hash: null,
    });
    expect(
      databases.coreDb
        .prepare(
          `SELECT origin, handoff_allowed, is_active FROM web_origin_registry
            WHERE tenant_id = 'default' AND client_id = 'login-ui'`
        )
        .all()
    ).toEqual([{ origin: LOGIN, handoff_allowed: 1, is_active: 1 }]);
    // The passkey-only Flow is assigned; the baseline's Flow is kept as it was.
    expect(assignedFlow()).toBe(PASSKEY_LOGIN_FLOW_ID);
    expect(
      databases.coreDb
        .prepare(
          `SELECT f.status, f.published_version_id, v.flow_id FROM flows f
             JOIN flow_versions v ON v.id = f.published_version_id WHERE f.id = ?`
        )
        .get(PASSKEY_LOGIN_FLOW_ID)
    ).toEqual({
      status: 'published',
      published_version_id: PASSKEY_LOGIN_FLOW_VERSION_ID,
      flow_id: PASSKEY_LOGIN_FLOW_ID,
    });
    expect(
      databases.coreDb
        .prepare('SELECT published_version_id, deleted_at FROM flows WHERE id = ?')
        .get(BASELINE_LOGIN_FLOW_ID)
    ).toEqual({ published_version_id: BASELINE_LOGIN_FLOW_VERSION_ID, deleted_at: null });
    expect(
      databases.coreDb
        .prepare(
          `SELECT event_type, resource_type, resource_id FROM core_audit_events
            WHERE event_category = 'tenant' AND resource_type = 'flow'
            ORDER BY event_type`
        )
        .all()
    ).toEqual([
      {
        event_type: 'tenant_runtime.login_flow.assigned',
        resource_type: 'flow',
        resource_id: PASSKEY_LOGIN_FLOW_ID,
      },
      {
        event_type: 'tenant_runtime.sign_up_flow.assigned',
        resource_type: 'flow',
        resource_id: STANDARD_SIGN_UP_FLOW_ID,
      },
    ]);

    // Again: nothing changes and nothing is audited.
    const again = await run(BOOTSTRAP);
    expect(again).toMatchObject({
      phase: 'prepared',
      changed: {
        phase: false,
        loginFlow: false,
        signUpFlow: false,
        signingKeys: false,
        tenantSecrets: false,
        settings: [],
      },
    });
    expect(adminAudits()).toBe(6);
    expect(coreAudits()).toBe(4);
    expect(JSON.stringify(prepared)).not.toMatch(/https?:|arn:|password|secret|key_/u);
  });

  it('writes the sign-in secrets into the key state once and never replaces them', async () => {
    const secretsOf = async () => {
      const row = await createKeyStateStore(databases.coreEndUser).read(TENANT);
      if (!row) throw new Error('no key state');
      const opened = await openKeyManagerState({
        tenantId: TENANT,
        envelope: row.envelope,
        dataKeys: databases.kms.port,
      });
      return opened.snapshot.rsa.secrets;
    };
    await run(BOOTSTRAP);
    const first = await secretsOf();
    expect(Object.keys(first).sort()).toEqual(
      [
        'field-mapping-hash',
        'identifier-salt:default',
        'tenant:default:consent:ip-salt',
        'tenant:default:external-idp:token-key',
        'tenant:default:subject-reference',
      ].sort()
    );
    for (const secret of Object.values(first)) {
      expect(secret.active.value).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(secret.updatedAt).toBeGreaterThanOrEqual(secret.active.createdAt);
    }
    // One signing_key audit row names the secrets made, never a value.
    const audits = databases.coreDb
      .prepare(
        `SELECT event_type, payload_json FROM core_audit_events
          WHERE event_category = 'signing_key' AND resource_type = 'tenant_secrets'`
      )
      .all() as Array<{ event_type: string; payload_json: string }>;
    expect(audits.map((row) => row.event_type)).toEqual(['key_manager.tenant_secrets.initialize']);
    for (const secret of Object.values(first))
      expect(audits[0].payload_json).not.toContain(secret.active.value);

    const again = await run(BOOTSTRAP);
    expect(again).toMatchObject({ changed: { tenantSecrets: false } });
    expect(await secretsOf()).toEqual(first);
  });

  it('refuses the baseline login Flow with another method on, by its readiness code', async () => {
    await databases.saveSettings('authentication-methods', {
      'authentication-methods.totp.login_enabled': true,
    });
    expect(await failure(BOOTSTRAP)).toBe('aws_login_methods_unsupported');
    expect(await phase()).toBe('bootstrapping');
    // The Flow is assigned all the same: it is what the readiness checks once the setting is off.
    expect(assignedFlow()).toBe(PASSKEY_LOGIN_FLOW_ID);
  });

  it('never changes a login Flow assignment an administrator made', async () => {
    // Another Flow assigned to the tenant (here the baseline's, published again as a new Flow).
    databases.coreDb.exec(`
      INSERT INTO flows (id, tenant_id, profile_id, name, graph_definition, version, is_active,
                         is_builtin, created_at, updated_at, slug, kind, status,
                         published_version_id)
        SELECT 'flow-admin', tenant_id, profile_id, name, graph_definition, version, 1, 0,
               created_at, updated_at, 'admin', kind, 'published', 'flow-admin-v1'
          FROM flows WHERE id = '${BASELINE_LOGIN_FLOW_ID}';
      INSERT INTO flow_versions (id, tenant_id, flow_id, version_number, schema_version,
                                 runtime_snapshot_json, editor_snapshot_json,
                                 validation_result_json, published_at, created_at)
        SELECT 'flow-admin-v1', tenant_id, 'flow-admin', 1, schema_version, runtime_snapshot_json,
               editor_snapshot_json, validation_result_json, published_at, created_at
          FROM flow_versions WHERE id = '${BASELINE_LOGIN_FLOW_VERSION_ID}';
      UPDATE flow_assignments SET flow_id = 'flow-admin'
       WHERE id = '${BASELINE_LOGIN_ASSIGNMENT_ID}';`);
    expect(await failure(BOOTSTRAP)).toBe('aws_login_flow_profile_unsupported');
    expect(assignedFlow()).toBe('flow-admin');
    expect(
      count('core', `SELECT COUNT(*) AS n FROM flows WHERE id = '${PASSKEY_LOGIN_FLOW_ID}'`)
    ).toBe(0);
    // The baseline's assignment turned off: kept off.
    databases.coreDb.exec(
      `UPDATE flow_assignments SET flow_id = '${BASELINE_LOGIN_FLOW_ID}', enabled = 0
        WHERE id = '${BASELINE_LOGIN_ASSIGNMENT_ID}'`
    );
    expect(await failure(BOOTSTRAP)).toBe('aws_login_flow_assignment_missing');
    expect(
      count('core', `SELECT COUNT(*) AS n FROM flows WHERE id = '${PASSKEY_LOGIN_FLOW_ID}'`)
    ).toBe(0);
    // The baseline's Flow published at another version: an administrator's change, kept.
    databases.coreDb.exec(`
      UPDATE flow_assignments SET enabled = 1 WHERE id = '${BASELINE_LOGIN_ASSIGNMENT_ID}';
      UPDATE flows SET published_version_id = 'flow-admin-v1' WHERE id = '${BASELINE_LOGIN_FLOW_ID}';`);
    expect(await failure(BOOTSTRAP)).toBe('aws_login_flow_version_missing');
    expect(assignedFlow()).toBe(BASELINE_LOGIN_FLOW_ID);
    expect(
      count('core', `SELECT COUNT(*) AS n FROM flows WHERE id = '${PASSKEY_LOGIN_FLOW_ID}'`)
    ).toBe(0);
  });

  it('writes no part of the login Flow when the assignment changes before the batch', async () => {
    const batch = databases.coreEndUser.batch.bind(databases.coreEndUser);
    const spy = vi
      .spyOn(databases.coreEndUser, 'batch')
      .mockImplementation(async (statements, options) => {
        if (statements.some((statement) => statement.sql.includes('UPDATE flow_assignments')))
          databases.coreDb.exec(
            `UPDATE flow_assignments SET enabled = 0 WHERE id = '${BASELINE_LOGIN_ASSIGNMENT_ID}'`
          );
        return batch(statements, options);
      });
    try {
      expect(await failure(BOOTSTRAP)).toBe('aws_tenant_bootstrap_conflict');
    } finally {
      spy.mockRestore();
    }
    expect(
      count('core', `SELECT COUNT(*) AS n FROM flows WHERE id = '${PASSKEY_LOGIN_FLOW_ID}'`)
    ).toBe(0);
    expect(
      count(
        'core',
        "SELECT COUNT(*) AS n FROM core_audit_events WHERE event_type = 'tenant_runtime.login_flow.assigned'"
      )
    ).toBe(0);
  });

  it.each([
    [
      'disabled',
      `UPDATE flow_assignments SET enabled = 0 WHERE id = '${BASELINE_LOGIN_ASSIGNMENT_ID}'`,
    ],
    [
      'pointed at another Flow',
      `INSERT INTO flows (id, tenant_id, profile_id, name, graph_definition, version, is_active,
                         is_builtin, created_at, updated_at, slug, kind, status)
         SELECT 'flow-admin', tenant_id, profile_id, name, graph_definition, version, 1, 0,
                created_at, updated_at, 'admin', kind, 'draft'
           FROM flows WHERE id = '${BASELINE_LOGIN_FLOW_ID}';
       UPDATE flow_assignments SET flow_id = 'flow-admin' WHERE id = '${BASELINE_LOGIN_ASSIGNMENT_ID}';`,
    ],
  ])(
    'commits no part of the login Flow when the assignment is %s before the batch, even with row counts compared after the commit',
    async (_name, change) => {
      // A Core connection that commits a batch first and compares its row counts afterwards.
      const spy = vi
        .spyOn(databases.coreEndUser, 'batch')
        .mockImplementation(async (statements) => {
          if (statements.some((statement) => statement.sql.includes('UPDATE flow_assignments')))
            databases.coreDb.exec(change);
          databases.coreDb.exec('BEGIN');
          const counts: number[] = [];
          try {
            for (const statement of statements)
              counts.push(
                Number(
                  databases.coreDb
                    .prepare(statement.sql)
                    .run(
                      ...((statement.params ?? []).map((value) => value ?? null) as (
                        | string
                        | number
                        | null
                      )[])
                    ).changes
                )
              );
            databases.coreDb.exec('COMMIT');
          } catch (error) {
            databases.coreDb.exec('ROLLBACK');
            throw error;
          }
          statements.forEach((statement, index) => {
            if (
              statement.expectedRowsAffected !== undefined &&
              statement.expectedRowsAffected !== counts[index]
            )
              throw new Error('database_batch_rows_affected_mismatch');
          });
          return counts.map((rowsAffected) => ({ rowsAffected, success: true }));
        });
      try {
        expect(await failure(BOOTSTRAP)).toBe('aws_tenant_bootstrap_conflict');
      } finally {
        spy.mockRestore();
      }
      expect(
        count('core', `SELECT COUNT(*) AS n FROM flows WHERE id = '${PASSKEY_LOGIN_FLOW_ID}'`)
      ).toBe(0);
      expect(
        count(
          'core',
          `SELECT COUNT(*) AS n FROM flow_versions WHERE id = '${PASSKEY_LOGIN_FLOW_VERSION_ID}'`
        )
      ).toBe(0);
      expect(
        count(
          'core',
          "SELECT COUNT(*) AS n FROM core_audit_events WHERE event_type = 'tenant_runtime.login_flow.assigned'"
        )
      ).toBe(0);
      expect(count('core', "SELECT COUNT(*) AS n FROM core_audit_events WHERE id = ''")).toBe(0);
      expect(assignedFlow()).not.toBe(PASSKEY_LOGIN_FLOW_ID);
    }
  );

  it('publishes a Flow the Flow model validates and the OpenID Connect check accepts', () => {
    const { editor, runtime, validation } = passkeyLoginFlowDefinition();
    expect(validation.errors).toEqual([]);
    expect(() =>
      assertPasskeyOnlyLoginRuntimeProfile(runtime, { completion: 'oidc' })
    ).not.toThrow();
    // The SAML page reads no method profile: the same Flow is not one it can serve.
    expect(() => assertPasskeyOnlySamlRuntimeProfile(runtime)).toThrow(
      'aws_login_flow_profile_unsupported'
    );
    expect(editor.edges.map((edge) => edge.source_handle)).toEqual(['next']);
    // Another method profile could narrow or widen the methods: refused.
    const narrowed = JSON.parse(JSON.stringify(runtime)) as typeof runtime;
    narrowed.ui.steps[1].config = {
      ...narrowed.ui.steps[1].config,
      authentication_profile_ref: 'p',
    };
    expect(() => assertPasskeyOnlyLoginRuntimeProfile(narrowed, { completion: 'oidc' })).toThrow(
      'aws_login_flow_profile_unsupported'
    );
  });

  it('fixes the layout and token family on the first run', async () => {
    await run(BOOTSTRAP);
    for (const changed of [
      {
        ...BOOTSTRAP,
        layout: { ...BOOTSTRAP.layout, loginUiOrigin: 'https://other.example.test' },
      },
      { ...BOOTSTRAP, layout: { ...BOOTSTRAP.layout, issuerOrigin: 'https://other.example.test' } },
      { ...BOOTSTRAP, tokenFamilyId: 'ZyXwVuTsRqPoNmLkJiHgFe' },
    ])
      expect(await failure(changed)).toBe('aws_tenant_layout_immutable');
    expect(
      count('core', "SELECT COUNT(*) AS n FROM web_origin_registry WHERE client_id = 'login-ui'")
    ).toBe(1);
  });

  it('keeps a setting an administrator changed to another valid value', async () => {
    await databases.saveSettings('authentication-methods', {
      'authentication-methods.email_otp.enabled': true,
      'authentication-methods.email_otp.login_enabled': false,
      'authentication-methods.email_otp.reauth_enabled': false,
      'authentication-methods.email_otp.signup_enabled': false,
      'authentication-methods.email_otp.account_link_enabled': false,
    });
    expect(await run(BOOTSTRAP)).toMatchObject({ phase: 'prepared' });
    const stored = JSON.parse(
      (
        databases.adminDb
          .prepare(
            `SELECT document_json FROM settings_documents
              WHERE scope_kind = 'tenant' AND category_or_key = 'authentication-methods'`
          )
          .get() as { document_json: string }
      ).document_json
    ) as Record<string, unknown>;
    const values = JSON.stringify(stored);
    expect(values).toContain('"authentication-methods.email_otp.enabled":true');
    expect(values).toContain('"authentication-methods.passkey.login_enabled":true');
  });

  describe('with an administrator saving the settings between its read and its save', () => {
    const storedAuthenticationMethods = () =>
      JSON.parse(
        (
          databases.adminDb
            .prepare(
              `SELECT document_json FROM settings_documents
                WHERE scope_kind = 'tenant' AND category_or_key = 'authentication-methods'`
            )
            .get() as { document_json: string }
        ).document_json
      ) as unknown;
    /** After each of the first `times` reads of the document, an administrator saves it. */
    function administratorSavesAfterReads(times: number, values: () => Record<string, unknown>) {
      const load = DatabaseSettingsCanonicalStore.prototype.load;
      let left = times;
      let saving = false;
      return vi
        .spyOn(DatabaseSettingsCanonicalStore.prototype, 'load')
        .mockImplementation(async function (this: DatabaseSettingsCanonicalStore, ...args) {
          const read = await load.apply(this, args);
          if (!saving && left > 0 && args[0] === 'authentication-methods') {
            left -= 1;
            saving = true;
            try {
              await databases.saveSettings('authentication-methods', values());
            } finally {
              saving = false;
            }
          }
          return read;
        });
    }

    it('keeps the administrator value and adds only the keys still missing', async () => {
      const spy = administratorSavesAfterReads(1, () => ({
        'authentication-methods.email_otp.enabled': true,
        'authentication-methods.email_otp.login_enabled': false,
        'authentication-methods.email_otp.reauth_enabled': false,
        'authentication-methods.email_otp.signup_enabled': false,
        'authentication-methods.email_otp.account_link_enabled': false,
      }));
      try {
        expect(await run(BOOTSTRAP)).toMatchObject({ phase: 'prepared' });
      } finally {
        spy.mockRestore();
      }
      const values = JSON.stringify(storedAuthenticationMethods());
      expect(values).toContain('"authentication-methods.email_otp.enabled":true');
      expect(values).toContain('"authentication-methods.passkey.login_enabled":true');
    });

    it('refuses as a conflict, overwriting nothing, when the document keeps changing', async () => {
      let round = 0;
      const spy = administratorSavesAfterReads(Infinity, () => ({
        'authentication-methods.email_otp.enabled': true,
        'authentication-methods.email_otp.login_enabled': false,
        'authentication-methods.email_otp.reauth_enabled': false,
        'authentication-methods.email_otp.signup_enabled': false,
        'authentication-methods.email_otp.account_link_enabled': false,
        'authentication-methods.passkey.enabled': (round += 1) % 2 === 1,
      }));
      try {
        expect(await failure(BOOTSTRAP)).toBe('aws_tenant_bootstrap_conflict');
      } finally {
        spy.mockRestore();
      }
      const values = JSON.stringify(storedAuthenticationMethods());
      expect(values).toContain('"authentication-methods.email_otp.enabled":true');
      expect(values).toContain(
        `"authentication-methods.passkey.enabled":${round % 2 === 1 ? 'true' : 'false'}`
      );
      expect(values).not.toContain('passkey.login_enabled');
    });
  });

  it('refuses a stored invalid setting by its readiness code and leaves it as it is', async () => {
    await databases.saveSettings('oauth', { 'oauth.prompt_create_enabled': true });
    expect(await failure(BOOTSTRAP)).toBe('aws_registration_unsupported');
    expect(await phase()).toBe('bootstrapping');
    expect(
      JSON.stringify(
        databases.adminDb
          .prepare(
            "SELECT document_json FROM settings_documents WHERE scope_kind = 'tenant' AND category_or_key = 'oauth'"
          )
          .get()
      )
    ).toContain('prompt_create_enabled\\":true');
  });

  it('rolls a Core write back with its failing audit row', async () => {
    databases.coreDb.exec('ALTER TABLE core_audit_events RENAME TO core_audit_events_off');
    expect(await failure(BOOTSTRAP)).toBeDefined();
    expect(
      count('core', "SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id = 'login-ui'")
    ).toBe(0);
    expect(count('core', 'SELECT COUNT(*) AS n FROM web_origin_registry')).toBe(0);
  });

  it('rolls an Admin write back with its failing audit record', async () => {
    const rows = () =>
      count(
        'admin',
        "SELECT COUNT(*) AS n FROM admin_coordination_state WHERE namespace = 'tenant_runtime_bootstrap'"
      );
    databases.adminDb.exec('ALTER TABLE admin_audit_log RENAME TO admin_audit_log_off');
    expect(await failure(BOOTSTRAP)).toBeDefined();
    expect(await phase()).toBeUndefined();
    expect(rows()).toBe(0);
    expect(count('admin', 'SELECT COUNT(*) AS n FROM settings_documents')).toBe(0);
    // With the audit back, the phase is recorded, and a failing settings audit keeps its save out.
    databases.adminDb.exec('ALTER TABLE admin_audit_log_off RENAME TO admin_audit_log');
    const prepareAuditLog = AdminAuditLogRepository.prototype.prepareAuditLog;
    let calls = 0;
    const spy = vi
      .spyOn(AdminAuditLogRepository.prototype, 'prepareAuditLog')
      .mockImplementation(async function (this: AdminAuditLogRepository, input) {
        calls += 1;
        const prepared = await prepareAuditLog.call(this, input);
        // The second record (the first settings document's) gets a statement that fails.
        if (calls === 2)
          return {
            ...prepared,
            statements: [
              ...prepared.statements,
              { sql: 'INSERT INTO no_such_table (id) VALUES (?)', params: ['x'] },
            ],
          };
        return prepared;
      });
    try {
      expect(await failure(BOOTSTRAP)).toBeDefined();
    } finally {
      spy.mockRestore();
    }
    expect(await phase()).toBe('bootstrapping');
    expect(count('admin', 'SELECT COUNT(*) AS n FROM settings_documents')).toBe(0);
  });

  it('writes the default region shard document, resolvable through the tenant configuration', async () => {
    await run(BOOTSTRAP);
    const { env } = bootstrapTenantEnv(databases, {
      issuerOrigin: ISSUER,
      loginUiOrigin: LOGIN,
      tokenFamilyId: FAMILY_ID,
    });
    const resolved = await getRegionShardConfig(env, TENANT, { bypassCache: true });
    validateRegionShardResidencyStrict(resolved);
    expect(resolved.residency).toEqual(defaultTenantRegionShardDocument(0).residency);
    expect(resolved.updatedBy).toBe('setup:control-residency-policy');
  });

  it('writes an explicit region shard document instead, and refuses another one later', async () => {
    const document = JSON.parse(
      JSON.stringify(
        buildPolicyConstrainedRegionShardConfig({
          residency: {
            version: 1,
            residencyPolicyId: 'policy-apac',
            residencyPartition: 'default',
            policyGeneration: 1,
            allowedRegions: ['apac'],
            jurisdiction: null,
          },
          now: 1_800_000_000_000,
        })
      )
    ) as Record<string, unknown>;
    await run({ ...BOOTSTRAP, regionShard: document });
    const { env } = bootstrapTenantEnv(databases, {
      issuerOrigin: ISSUER,
      loginUiOrigin: LOGIN,
      tokenFamilyId: FAMILY_ID,
    });
    expect(
      (await getRegionShardConfig(env, TENANT, { bypassCache: true })).residency
    ).toMatchObject({ residencyPolicyId: 'policy-apac', allowedRegions: ['apac'] });
    // The same document again is accepted; another one is refused, and the stored one kept.
    expect(await run({ ...BOOTSTRAP, regionShard: document })).toMatchObject({ phase: 'prepared' });
    expect(
      await failure({
        ...BOOTSTRAP,
        regionShard: JSON.parse(JSON.stringify(defaultTenantRegionShardDocument(1))) as object,
      })
    ).toBe('aws_tenant_region_shard_immutable');
    expect(
      (await getRegionShardConfig(env, TENANT, { bypassCache: true })).residency
    ).toMatchObject({ residencyPolicyId: 'policy-apac' });
  });
});

describe('the default region shard document', () => {
  it('has the field values of the Cloudflare setup default', () => {
    const document = defaultTenantRegionShardDocument(1_800_000_000_000);
    validateRegionShardResidencyStrict(document);
    expect(document.residency).toEqual({
      version: 1,
      residencyPolicyId: 'builtin:residency:default',
      residencyPartition: 'default',
      policyGeneration: 1,
      allowedRegions: ['apac', 'weur', 'eeur', 'enam', 'wnam', 'oc', 'afr', 'me'],
      jurisdiction: null,
    });
    expect(document).toMatchObject({
      version: 2,
      updatedBy: 'setup:control-residency-policy',
      updatedAt: 1_800_000_000_000,
    });
    expect(document).toEqual({
      version: 2,
      currentGeneration: 1,
      currentTotalShards: 4,
      currentRegions: {
        apac: { startShard: 0, endShard: 0, shardCount: 1 },
        enam: { startShard: 1, endShard: 1, shardCount: 1 },
        weur: { startShard: 2, endShard: 2, shardCount: 1 },
        wnam: { startShard: 3, endShard: 3, shardCount: 1 },
      },
      previousGenerations: [],
      maxPreviousGenerations: 5,
      residency: document.residency,
      updatedAt: 1_800_000_000_000,
      updatedBy: 'setup:control-residency-policy',
    });
  });
});

describe('tenant-enable and tenant-status', () => {
  it('enables only a prepared tenant that is still ready, once', async () => {
    expect(await failure({ action: 'tenant-enable', tenantId: TENANT })).toBe(
      'aws_tenant_bootstrap_incomplete'
    );
    expect(await run({ action: 'tenant-status', tenantId: TENANT })).toEqual({
      tenantId: TENANT,
      phase: 'bootstrapping',
      readiness: 'aws_tenant_bootstrap_incomplete',
    });
    await databases.saveSettings('security', { 'security.par_required': true });
    expect(await failure(BOOTSTRAP)).toBe('aws_par_required_policy_unsupported');
    expect(await failure({ action: 'tenant-enable', tenantId: TENANT })).toBe(
      'aws_tenant_bootstrap_incomplete'
    );
    expect(await run({ action: 'tenant-status', tenantId: TENANT })).toEqual({
      tenantId: TENANT,
      phase: 'bootstrapping',
      readiness: 'aws_par_required_policy_unsupported',
    });
    await databases.saveSettings('security', { 'security.par_required': false });
    await run(BOOTSTRAP);
    // No longer ready: refused by its code, still prepared.
    await databases.saveSettings('security', { 'security.par_required': true });
    expect(await failure({ action: 'tenant-enable', tenantId: TENANT })).toBe(
      'aws_par_required_policy_unsupported'
    );
    expect(await phase()).toBe('prepared');
    await databases.saveSettings('security', { 'security.par_required': false });
    const audits = adminAudits();
    expect(await run({ action: 'tenant-enable', tenantId: TENANT })).toEqual({
      tenantId: TENANT,
      phase: 'enabled',
      changed: true,
    });
    expect(adminAudits()).toBe(audits + 1);
    expect(await run({ action: 'tenant-enable', tenantId: TENANT })).toEqual({
      tenantId: TENANT,
      phase: 'enabled',
      changed: false,
    });
    expect(adminAudits()).toBe(audits + 1);
    expect(await run({ action: 'tenant-status', tenantId: TENANT })).toEqual({
      tenantId: TENANT,
      phase: 'enabled',
      readiness: 'ready',
    });
    // A later bootstrap with the same layout changes nothing on an enabled tenant.
    expect(await run(BOOTSTRAP)).toMatchObject({ phase: 'enabled', changed: { phase: false } });
  });
});

describe('the readiness of the maintenance job', () => {
  it('judges each profile’s tenant as its serving runtime does, with and without the relay', async () => {
    await run(BOOTSTRAP);
    const ready = (signIn: AwsSignInCapabilities) =>
      assertOwnerSideTenantReady({
        tenantId: TENANT,
        deployment: { issuerOrigin: ISSUER, loginUiOrigin: LOGIN, tokenFamilyId: FAMILY_ID },
        coreEndUserDb: databases.coreEndUser,
        settingsReaderDb: databases.settingsReader,
        piiEndUserDb: databases.piiEndUser,
        coreEndUserPublicationDb: databases.coreEndUserPublication,
        lookupEndUserPublicationDb: databases.lookupEndUserPublication,
        identityMappingReaderDb: databases.identityMappingReader,
        identityMappingReviewWriterDb: databases.identityMappingReviewWriter,
        stateDb: { query: vi.fn() } as never,
        dataKeys: databases.kms.port,
        kmsKeyArn: KMS_KEY,
        flowHmacSecret: 'synthetic-flow-key-with-at-least-32-bytes',
        lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
        assertGrantsReady: async () => undefined,
        signIn,
      }).then(
        () => 'ready',
        (error: Error) => error.message
      );
    const methods = 'authentication-methods';
    for (const [category, on, off, code, capability] of [
      [
        methods,
        { [`${methods}.external_provider_usage`]: '["google"]' },
        { [`${methods}.external_provider_usage`]: '[]' },
        'aws_external_providers_unsupported',
        'reachesExternalProviders',
      ],
      [
        methods,
        { [`${methods}.email_otp.login_enabled`]: true },
        { [`${methods}.email_otp.login_enabled`]: false },
        'aws_login_methods_unsupported',
        'provisionsAccounts',
      ],
      [
        'oauth',
        { 'oauth.prompt_create_enabled': true },
        { 'oauth.prompt_create_enabled': false },
        'aws_registration_unsupported',
        'provisionsAccounts',
      ],
    ] as const) {
      await databases.saveSettings(category, on);
      for (const adminDatabaseProfile of ADMIN_DATABASE_PROFILES)
        for (const relay of [{}, { egressRelay: true as const }]) {
          // Of the serving runtime itself: startup/fresh-environment.test.ts.
          const signIn = servingSignInCapabilities({ adminDatabaseProfile, ...relay });
          expect(await ready(signIn), `${adminDatabaseProfile} ${code}`).toBe(
            signIn[capability] ? 'ready' : code
          );
        }
      await databases.saveSettings(category, off);
    }
  });
});

describe('the action input', () => {
  it('accepts exactly the documented keys', () => {
    expect(parseTenantBootstrapActionInput({ ...BOOTSTRAP })).toEqual(BOOTSTRAP);
    expect(parseTenantBootstrapActionInput({ action: 'tenant-status', tenantId: TENANT })).toEqual({
      action: 'tenant-status',
      tenantId: TENANT,
    });
    for (const bad of [
      { ...BOOTSTRAP, tenantId: 'other' },
      { ...BOOTSTRAP, extra: 1 },
      { ...BOOTSTRAP, layout: { ...BOOTSTRAP.layout, adminUiOrigin: 'https://a.example.test' } },
      { ...BOOTSTRAP, layout: { ...BOOTSTRAP.layout, issuerOrigin: 'http://id.example.test' } },
      { ...BOOTSTRAP, layout: { ...BOOTSTRAP.layout, loginUiOrigin: `${LOGIN}/` } },
      { ...BOOTSTRAP, tokenFamilyId: `${FAMILY_ID},${FAMILY_ID}` },
      { ...BOOTSTRAP, tokenFamilyId: 'unset' },
      { ...BOOTSTRAP, regionShard: { version: 2 } },
      { action: 'tenant-enable', tenantId: TENANT, layout: BOOTSTRAP.layout },
    ])
      expect(() => parseTenantBootstrapActionInput(bad)).toThrow(
        'aws_maintenance_configuration_invalid'
      );
  });

  it('writes only keys the readiness check reads', () => {
    expect(Object.keys(TENANT_RUNTIME_SETTINGS).sort()).toEqual([
      'authentication-methods',
      'oauth',
      'security',
    ]);
  });
});
