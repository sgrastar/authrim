// The Control database opt-in of the setup tooling: input shape (that of adminDatabase, one
// profile), the new-environment-only rule, normalisation into the plan, and the unchanged bytes of
// every configuration that does not select it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { createSetupConfiguration } from './setup-config.mjs';
import { canonicalSetupJson, setupDigest } from './setup-execution-state.mjs';
import { NEW_ENVIRONMENT_MODE, normalizeExecutionConfig } from './setup-execution-plan.mjs';
import {
  CONTROL_DATABASE_MODE,
  controlDatabaseEnvironment,
  controlDatabaseStackParameters,
  normalizeSetupControlDatabase,
} from './setup-control-database.mjs';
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
const configure = (input) => createSetupConfiguration(input, '/tmp/config-id/config.json');
// The template store and the egress relay, which every new environment gained after these digests
// were pinned, are left out.
const digest = (input) => {
  const config = configure(input);
  const { templateStore: _store, egressRelay: _relay, ...stacks } = config.stacks;
  return setupDigest(canonicalSetupJson({ ...config, stacks }));
};

test('uses the plan’s new-environment mode value', () => {
  assert.equal(CONTROL_DATABASE_MODE, NEW_ENVIRONMENT_MODE);
});

test('a new environment without the opt-in keeps its exact configuration bytes', () => {
  // Computed with the scripts before the Control database existed (origin/develop), then again
  // when every new environment gained the admin task roles stack (S6 2b).
  assert.equal(digest(base()), 'd66d0deded7c8ef350d57aa22d28684520710d74e5f79f96bbdcb92403e9f78e');
  assert.equal(
    digest(
      base({
        adminDatabase: { profile: 'read_only' },
        adminApi: { enabled: true, setupEnrolment: 'closed' },
      })
    ),
    'fe088a70002856a6ea4efc5b39398679c9cac399e9b20eb91d7c4fb1fdc321cf'
  );
  assert.equal(
    digest(base({ database: 'aurora-postgresql', aurora: { minCapacity: 0.5, maxCapacity: 4 } })),
    'a18eb4b2bc850537ef8b497d1c4aff1d2b7de2638630a46215b3821f146204c5'
  );
  const config = configure(base());
  assert.equal(Object.hasOwn(config, 'controlDatabase'), false);
  assert.deepEqual(controlDatabaseStackParameters(config), {});
  assert.deepEqual(controlDatabaseEnvironment(config), {});
});

test('the opt-in normalises to the read_only profile and selects the stack and job inputs', () => {
  const implicit = configure(base({ controlDatabase: {} }));
  const explicit = configure(base({ controlDatabase: { profile: 'read_only' } }));
  assert.deepEqual(implicit.controlDatabase, { profile: 'read_only' });
  assert.equal(canonicalSetupJson(implicit), canonicalSetupJson(explicit));
  assert.deepEqual(normalizeExecutionConfig(implicit), implicit);
  assert.deepEqual(controlDatabaseStackParameters(implicit), { ControlDatabase: 'enabled' });
  assert.deepEqual(controlDatabaseEnvironment(implicit), {
    AUTHRIM_AWS_CONTROL_DATABASE: 'enabled',
  });
});

test('refuses another profile, other keys and non-objects by name', () => {
  for (const controlDatabase of [
    { profile: 'read_write' },
    { profile: 'setup' },
    { profile: 'read_only', extra: true },
    null,
    [],
    'enabled',
    true,
  ])
    assert.throws(() => configure(base({ controlDatabase })), {
      code: 'aws_setup_control_database_invalid',
    });
});

test('refuses the opt-in outside a new environment, in the input and in a hand-written plan', () => {
  const rest = base();
  delete rest.adminDatabase;
  delete rest.adminApi;
  delete rest.freshEnvironment;
  const rehearsal = { ...rest, mode: 'browser-rehearsal', role: 'secondary' };
  rehearsal.ui = { login: { mode: 'disabled' }, admin: { mode: 'disabled' } };
  assert.throws(() => configure({ ...rehearsal, controlDatabase: {} }), {
    code: 'aws_setup_configuration_input_invalid',
  });
  assert.throws(() => normalizeExecutionConfig({ ...configure(rehearsal), controlDatabase: {} }), {
    code: 'aws_setup_control_database_requires_new_environment',
  });
  assert.throws(
    () => normalizeSetupControlDatabase({ mode: 'existing-issuer', controlDatabase: {} }),
    { code: 'aws_setup_control_database_requires_new_environment' }
  );
});

test('the database bootstrap template maps the parameter to the job variable for fresh only', async () => {
  const template = await readFile(
    new URL('../deploy/saml-idp-db-bootstrap.yaml', import.meta.url),
    'utf8'
  );
  assert.match(
    template,
    /\n {2}ControlDatabase:\n {4}Type: String\n {4}Default: disabled\n {4}AllowedValues: \[disabled, enabled\]\n/u
  );
  assert.match(
    template,
    /\n {2}ControlDatabaseRequiresFreshEnvironment:\n {4}RuleCondition: !Equals \[!Ref ControlDatabase, enabled\]\n {4}Assertions:\n {6}- Assert: !Equals \[!Ref DeploymentKind, fresh_environment\]\n/u
  );
  assert.match(template, /\n {2}HasControlDatabase: !Equals \[!Ref ControlDatabase, enabled\]\n/u);
  assert.match(
    template,
    /\n {10}AUTHRIM_AWS_CONTROL_DATABASE: !If \[HasControlDatabase, enabled, !Ref 'AWS::NoValue'\]\n/u
  );
  // The template limit the plan enforces (createExecutionPlan).
  assert.ok(Buffer.byteLength(template) < HOSTED_TEMPLATE_MAX_BYTES);
});
