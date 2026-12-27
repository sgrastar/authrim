// The admin audit store opt-in and the Admin API write pairing of the setup tooling: input shape,
// the new-environment and Admin database requirements, the settings and administration profiles,
// the m1_settings and m2_admin manifests, the template wiring and the unchanged bytes of every
// configuration without them.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { createSetupConfiguration } from './setup-config.mjs';
import { canonicalSetupJson, setupDigest } from './setup-execution-state.mjs';
import { NEW_ENVIRONMENT_MODE, normalizeExecutionConfig } from './setup-execution-plan.mjs';
import {
  ADMIN_AUDIT_MODE,
  adminAuditEnvironment,
  adminAuditStackParameters,
  normalizeSetupAdminAudit,
} from './setup-admin-audit.mjs';
import { normalizeSetupAdminApi } from './setup-admin-api.mjs';
import {
  adminDatabaseEnvironment,
  adminDatabaseStackParameters,
  normalizeSetupAdminDatabase,
} from './setup-admin-database.mjs';
import { HOSTED_TEMPLATE_MAX_BYTES } from './setup-template-store.mjs';

const account = '123456789012';
const region = 'ap-northeast-1';
const CONSOLE = 'https://console.example.test';
const base = (extra = {}) => ({
  database: 'postgresql',
  accountId: account,
  region,
  name: 'fresh-test',
  mode: 'new-environment',
  role: 'primary',
  bootstrapProfile: 'bootstrap',
  bootstrapPrincipalArn: `arn:aws:iam::${account}:user/operator`,
  operatorProfile: 'operator',
  caBundlePath: '/tmp/ca.pem',
  s3GatewayPrefixListId: 'pl-12345678',
  components: { loginUi: false, adminUi: false },
  ui: { login: { mode: 'disabled' }, admin: { mode: 'external', baseUrl: CONSOLE } },
  adminDatabase: { profile: 'setup' },
  adminApi: { enabled: true, setupEnrolment: 'open' },
  freshEnvironment: {
    environmentName: 'fresh-test',
    certificateArn: `arn:aws:acm:${region}:${account}:certificate/abc-123`,
    inputSecretArn: `arn:aws:secretsmanager:${region}:${account}:secret:fresh-input-abcdef`,
    inputSecretVersionId: 'b'.repeat(32),
  },
  ...extra,
});
const writes = (extra = {}) =>
  base({
    adminDatabase: { profile: 'settings' },
    controlDatabase: {},
    adminAudit: {},
    adminApi: { enabled: true, writes: 'settings' },
    ...extra,
  });
const administration = (extra = {}) =>
  writes({
    adminDatabase: { profile: 'administration' },
    adminApi: { enabled: true, writes: 'administration' },
    ...extra,
  });
const configure = (input) => createSetupConfiguration(input, '/tmp/config-id/config.json');
// The template store and the egress relay, which every new environment gained after these digests
// were pinned, are left out.
const digest = (input) => {
  const config = configure(input);
  const { templateStore: _store, egressRelay: _relay, ...stacks } = config.stacks;
  return setupDigest(canonicalSetupJson({ ...config, stacks }));
};
const refused = (input, code) => assert.throws(() => configure(input), { code });

test('uses the plan’s new-environment mode value', () => {
  assert.equal(ADMIN_AUDIT_MODE, NEW_ENVIRONMENT_MODE);
});

test('a configuration without the opt-in keeps its exact bytes and inputs', () => {
  assert.equal(digest(base()), 'd66d0deded7c8ef350d57aa22d28684520710d74e5f79f96bbdcb92403e9f78e');
  const config = configure(base());
  assert.equal(Object.hasOwn(config, 'adminAudit'), false);
  assert.deepEqual(adminAuditStackParameters(config), {});
  assert.deepEqual(adminAuditEnvironment(config), {});
  assert.equal(normalizeSetupAdminAudit(config), undefined);
});

test('adminAudit {} normalises into the plan and selects the stack and job inputs', () => {
  const config = configure(base({ adminAudit: {} }));
  assert.deepEqual(config.adminAudit, {});
  assert.deepEqual(normalizeExecutionConfig(config), config);
  assert.deepEqual(adminAuditStackParameters(config), { AdminAuditStore: 'enabled' });
  assert.deepEqual(adminAuditEnvironment(config), { AUTHRIM_AWS_ADMIN_AUDIT_STORE: 'enabled' });
});

test('adminAudit refuses any other shape by name', () => {
  for (const adminAudit of [
    { profile: 'read_only' },
    { enabled: true },
    null,
    [],
    'enabled',
    true,
    false,
  ])
    refused(base({ adminAudit }), 'aws_setup_admin_audit_invalid');
});

test('adminAudit needs a new environment and the Admin database', () => {
  const rest = base();
  delete rest.adminDatabase;
  delete rest.adminApi;
  delete rest.freshEnvironment;
  const rehearsal = { ...rest, mode: 'browser-rehearsal', role: 'secondary' };
  rehearsal.ui = { login: { mode: 'disabled' }, admin: { mode: 'disabled' } };
  refused({ ...rehearsal, adminAudit: {} }, 'aws_setup_configuration_input_invalid');
  assert.throws(() => normalizeExecutionConfig({ ...configure(rehearsal), adminAudit: {} }), {
    code: 'aws_setup_admin_audit_requires_new_environment',
  });
  assert.throws(
    () => normalizeSetupAdminAudit({ mode: 'existing-issuer', adminDatabase: {}, adminAudit: {} }),
    { code: 'aws_setup_admin_audit_requires_new_environment' }
  );
  // Without adminDatabase the input is refused as a configuration (fresh requires the key).
  const noDatabase = base({ adminAudit: {} });
  delete noDatabase.adminDatabase;
  delete noDatabase.adminApi;
  refused(noDatabase, 'aws_setup_configuration_input_invalid');
  assert.throws(() => normalizeSetupAdminAudit({ mode: 'new-environment', adminAudit: {} }), {
    code: 'aws_setup_admin_audit_requires_admin_database',
  });
});

test('the settings profile is an Admin database profile and reaches stack and job', () => {
  assert.deepEqual(normalizeSetupAdminDatabase({ profile: 'settings' }), { profile: 'settings' });
  const config = configure(writes());
  assert.deepEqual(adminDatabaseStackParameters(config), {
    AdminDatabase: 'enabled',
    AdminDatabaseProfile: 'settings',
  });
  assert.equal(adminDatabaseEnvironment(config).AUTHRIM_AWS_ADMIN_DATABASE_PROFILE, 'settings');
  assert.throws(() => normalizeSetupAdminDatabase({ profile: 'write' }), {
    code: 'aws_setup_admin_database_invalid',
  });
});

test('the full write combination gives the m1_settings read_write manifest', () => {
  const config = configure(writes());
  assert.deepEqual(normalizeExecutionConfig(config), config);
  assert.deepEqual(normalizeSetupAdminApi(config), {
    profile: 'm1_settings',
    mode: 'read_write',
    origin: CONSOLE,
  });
  // The other combinations are unchanged.
  assert.equal(normalizeSetupAdminApi(configure(base())).profile, 'm0_setup');
  assert.equal(normalizeSetupAdminApi(configure(base())).mode, 'read_only');
  // adminAudit without writes only provisions the store.
  const audit = configure(
    base({
      adminDatabase: { profile: 'read_only' },
      adminApi: { enabled: true },
      adminAudit: {},
    })
  );
  assert.equal(normalizeSetupAdminApi(audit).profile, 'm0');
});

test('the administration profile is an Admin database profile and reaches stack and job', () => {
  assert.deepEqual(normalizeSetupAdminDatabase({ profile: 'administration' }), {
    profile: 'administration',
  });
  const config = configure(administration());
  assert.deepEqual(adminDatabaseStackParameters(config), {
    AdminDatabase: 'enabled',
    AdminDatabaseProfile: 'administration',
  });
  assert.equal(
    adminDatabaseEnvironment(config).AUTHRIM_AWS_ADMIN_DATABASE_PROFILE,
    'administration'
  );
  for (const profile of ['admin', 'Administration', 'm2_admin'])
    assert.throws(() => normalizeSetupAdminDatabase({ profile }), {
      code: 'aws_setup_admin_database_invalid',
    });
});

test('writes: administration gives the m2_admin read_write manifest', () => {
  const config = configure(administration());
  assert.deepEqual(normalizeExecutionConfig(config), config);
  assert.deepEqual(normalizeSetupAdminApi(config), {
    profile: 'm2_admin',
    mode: 'read_write',
    origin: CONSOLE,
  });
});

test('the administration pairing is refused by name, both directions', () => {
  const api = (extra) => ({ enabled: true, ...extra });
  const cases = [
    // writes: administration needs the administration profile ...
    [
      administration({ adminDatabase: { profile: 'settings' } }),
      'writes_requires_administration_profile',
    ],
    [
      administration({ adminDatabase: { profile: 'read_only' } }),
      'writes_requires_administration_profile',
    ],
    [
      administration({ adminDatabase: { profile: 'read_write' } }),
      'writes_requires_administration_profile',
    ],
    // ... writes: settings does not take it ...
    [writes({ adminDatabase: { profile: 'administration' } }), 'writes_requires_settings_profile'],
    // ... and the administration profile needs writes.
    [
      base({ adminDatabase: { profile: 'administration' }, adminApi: api({}) }),
      'administration_profile_requires_writes',
    ],
    [
      base({
        adminDatabase: { profile: 'administration' },
        adminApi: api({ setupEnrolment: 'closed' }),
      }),
      'administration_profile_requires_writes',
    ],
    // open enrolment excludes writes
    [
      administration({ adminApi: api({ writes: 'administration', setupEnrolment: 'open' }) }),
      'writes_require_closed_enrolment',
    ],
    // writes need the Control database and the admin audit store
    [
      (() => {
        const x = administration();
        delete x.controlDatabase;
        return x;
      })(),
      'writes_requires_control_database',
    ],
    [
      (() => {
        const x = administration();
        delete x.adminAudit;
        return x;
      })(),
      'writes_requires_admin_audit',
    ],
    // only the two named write sets
    [administration({ adminApi: api({ writes: 'm2_admin' }) }), 'invalid'],
    [administration({ adminApi: api({ writes: 'Administration' }) }), 'invalid'],
  ];
  for (const [input, code] of cases) refused(input, `aws_setup_admin_api_${code}`);
});

test('the database bootstrap template allows the administration profile setup passes it', async () => {
  const template = await readFile(
    new URL('../deploy/saml-idp-db-bootstrap.yaml', import.meta.url),
    'utf8'
  );
  // adminDatabaseStackParameters hands AdminDatabaseProfile: administration to this stack.
  assert.match(
    template,
    /\n {2}AdminDatabaseProfile:\n {4}Type: String\n {4}Default: read_only\n {4}AllowedValues:\s+\[read_only, read_write, setup, settings, administration, directory, clients, users, tenants\]\n/u
  );
});

test('the write pairing is refused by name', () => {
  const api = (extra) => ({ enabled: true, ...extra });
  const cases = [
    // writes needs the settings profile, and the settings profile needs writes
    [writes({ adminDatabase: { profile: 'read_only' } }), 'writes_requires_settings_profile'],
    [writes({ adminDatabase: { profile: 'setup' } }), 'writes_requires_settings_profile'],
    [
      base({ adminDatabase: { profile: 'settings' }, adminApi: api({}) }),
      'settings_profile_requires_writes',
    ],
    // open enrolment excludes writes
    [
      writes({ adminApi: api({ writes: 'settings', setupEnrolment: 'open' }) }),
      'writes_require_closed_enrolment',
    ],
    // writes need the Control database and the admin audit store
    [
      (() => {
        const x = writes();
        delete x.controlDatabase;
        return x;
      })(),
      'writes_requires_control_database',
    ],
    [
      (() => {
        const x = writes();
        delete x.adminAudit;
        return x;
      })(),
      'writes_requires_admin_audit',
    ],
    // the only write set is settings
    [writes({ adminApi: api({ writes: 'all' }) }), 'invalid'],
    [writes({ adminApi: api({ writes: true }) }), 'invalid'],
  ];
  for (const [input, code] of cases) refused(input, `aws_setup_admin_api_${code}`);
});

test('the database bootstrap template wires the parameter, rule, condition and job variable', async () => {
  const template = await readFile(
    new URL('../deploy/saml-idp-db-bootstrap.yaml', import.meta.url),
    'utf8'
  );
  assert.match(
    template,
    /AllowedValues:\s+\[read_only, read_write, setup, settings, administration, directory, clients, users, tenants\]\n/u
  );
  assert.match(
    template,
    /\n {2}AdminAuditStore:\n {4}Type: String\n {4}Default: disabled\n {4}AllowedValues: \[disabled, enabled\]\n/u
  );
  assert.match(
    template,
    /\n {2}AdminAuditStoreRequiresFreshAdminDatabase:\n {4}RuleCondition: !Equals \[!Ref AdminAuditStore, enabled\]\n {4}Assertions:\n {6}- Assert: !And\n {10}- !Equals \[!Ref DeploymentKind, fresh_environment\]\n {10}- !Equals \[!Ref AdminDatabase, enabled\]\n/u
  );
  assert.match(template, /\n {2}HasAdminAuditStore: !Equals \[!Ref AdminAuditStore, enabled\]\n/u);
  assert.match(
    template,
    /\n {10}AUTHRIM_AWS_ADMIN_AUDIT_STORE: !If \[HasAdminAuditStore, enabled, !Ref 'AWS::NoValue'\]\n/u
  );
  assert.ok(Buffer.byteLength(template) < HOSTED_TEMPLATE_MAX_BYTES);
});
