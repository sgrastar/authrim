import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSetupConfiguration } from './setup-config.mjs';
import { normalizeSetupUi } from './setup-ui-config.mjs';
import { executionAuthState, normalizeSetupAuthState } from './setup-auth-state.mjs';
import {
  adminDatabaseEnvironment,
  adminDatabaseStackParameters,
  normalizeSetupAdminDatabase,
} from './setup-admin-database.mjs';
import { executionAdminApi, normalizeSetupAdminApi } from './setup-admin-api.mjs';
import { runExecutionCommand } from './setup-execute.mjs';
import { normalizeExecutionConfig } from './setup-execution-plan.mjs';

const input = () => ({
  database: 'postgresql',
  accountId: '123456789012',
  region: 'ap-northeast-1',
  name: 'new-test',
  mode: 'browser-rehearsal',
  role: 'secondary',
  bootstrapProfile: 'bootstrap',
  bootstrapPrincipalArn: 'arn:aws:iam::123456789012:user/operator',
  operatorProfile: 'operator',
  caBundlePath: '/tmp/ca.pem',
  s3GatewayPrefixListId: 'pl-12345678',
  components: { loginUi: false, adminUi: false },
  ui: { login: { mode: 'disabled' }, admin: { mode: 'disabled' } },
});
test('authentication state selection is explicit, pins the deployment table and rejects fallback', () => {
  const config = createSetupConfiguration(
    { ...input(), authState: { backend: 'dynamodb' }, dynamoDbGatewayPrefixListId: 'pl-87654321' },
    '/tmp/config.json'
  );
  assert.deepEqual(config.authState, { backend: 'dynamodb' });
  assert.equal(config.stacks.foundation.parameters.DynamoDbGatewayPrefixListId, 'pl-87654321');
  const tableArn = 'arn:aws:dynamodb:ap-northeast-1:123456789012:table/new-test-auth-state';
  const state = { stages: { foundation: { outputs: { AuthStateTableArn: tableArn } } } };
  const restoreId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.deepEqual(executionAuthState(config, state, restoreId), {
    backend: 'dynamodb',
    region: 'ap-northeast-1',
    tableArn,
    namespace: restoreId,
  });
  for (const authState of [{ backend: 'other' }, { backend: 'dynamodb', tableArn }, null])
    assert.throws(() => normalizeSetupAuthState(authState));
  assert.throws(() => executionAuthState(config, { stages: {} }, restoreId));
  state.stages.foundation.outputs.AuthStateTableArn = tableArn.replace(
    '123456789012',
    '999999999999'
  );
  assert.throws(() => executionAuthState(config, state, restoreId));
  assert.throws(() =>
    createSetupConfiguration({ ...input(), authState: { backend: 'dynamodb' } }, '/tmp/config.json')
  );
  assert.throws(() =>
    createSetupConfiguration(
      { ...input(), dynamoDbGatewayPrefixListId: 'pl-87654321' },
      '/tmp/config.json'
    )
  );
});
test('form configuration derives scoped create-only stacks and never changes explicit role or UI', () => {
  for (const role of ['primary', 'secondary']) {
    const config = createSetupConfiguration({ ...input(), role }, '/tmp/config-id/config.json');
    assert.equal(config.role, role);
    assert.deepEqual(config.ui, input().ui);
    assert.equal(config.fixture.directory, '/tmp/config-id/fixture');
    assert.equal(
      config.identities.operator.principalArn,
      'arn:aws:iam::123456789012:role/authrim-dr/operator/new-test-bootstrap-operator'
    );
    assert.ok(Object.values(config.stacks).every((stack) => stack.disposition === 'create'));
  }
});
test('rejects foundation names that cannot form the derived S3 bucket before planning', () => {
  for (const name of ['New-test', 'new_Test', 'a'.repeat(29)]) {
    assert.throws(() => createSetupConfiguration({ ...input(), name }, '/tmp/config.json'));
    const config = createSetupConfiguration(input(), '/tmp/config.json');
    config.stacks.foundation.name = name;
    assert.throws(() => normalizeExecutionConfig(config));
  }
});
test('refuses environment names that end in a stack suffix (another environment stack name)', () => {
  for (const suffix of [
    '-console',
    '-console-roles',
    '-db',
    '-workload',
    '-bootstrap',
    '-access',
  ]) {
    const name = `new-test${suffix}`;
    assert.throws(() => createSetupConfiguration({ ...input(), name }, '/tmp/config.json'));
    const config = createSetupConfiguration(input(), '/tmp/config.json');
    config.stacks.foundation.name = name;
    assert.throws(() => normalizeExecutionConfig(config));
  }
  // A name that only contains such a word is fine.
  assert.equal(
    createSetupConfiguration({ ...input(), name: 'new-consolex' }, '/tmp/config.json').stacks
      .foundation.name,
    'new-consolex'
  );
});
test('configuration cannot override stacks, target identity, credential fields or fixture destination', () => {
  for (const key of ['password', 'statePath', 'stacks', 'script'])
    assert.throws(() =>
      createSetupConfiguration({ ...input(), [key]: 'extra' }, '/tmp/config.json')
    );
  assert.throws(() =>
    createSetupConfiguration(
      { ...input(), bootstrapPrincipalArn: 'arn:aws:iam::999999999999:user/operator' },
      '/tmp/config.json'
    )
  );
  assert.throws(() =>
    createSetupConfiguration(
      { ...input(), fixture: { directory: '/tmp/other' } },
      '/tmp/config.json'
    )
  );
});
test('disabled and external UI selections remain independent and unsafe origin/path inputs fail', () => {
  const components = input().components;
  const external = {
    mode: 'external',
    baseUrl: 'https://ui.example.test',
    clientId: 'browser',
    paths: { login: '/login', reauth: '/reauth' },
  };
  for (const clientId of [123, [123], null])
    assert.throws(() =>
      normalizeSetupUi(
        components,
        { login: { ...external, clientId }, admin: { mode: 'disabled' } },
        'existing-issuer'
      )
    );
  for (const login of [{ mode: 'disabled' }, external])
    for (const admin of [
      { mode: 'disabled' },
      { mode: 'external', baseUrl: 'https://admin.example.test' },
    ])
      assert.deepEqual(normalizeSetupUi(components, { login, admin }, 'existing-issuer'), {
        components,
        ui: { login, admin },
      });
  for (const path of [
    '//evil.test',
    '/a//b',
    '/%2f%2fevil.test',
    '/a/../b',
    '/a?x=1',
    `/${'a'.repeat(256)}`,
  ])
    assert.throws(() =>
      normalizeSetupUi(
        components,
        {
          login: { ...external, paths: { login: path, reauth: '/reauth' } },
          admin: { mode: 'disabled' },
        },
        'existing-issuer'
      )
    );
  assert.throws(
    () => normalizeSetupUi({ loginUi: true, adminUi: false }, input().ui, 'browser-rehearsal'),
    /packaged_ui_unsupported/u
  );
  assert.throws(() =>
    normalizeSetupUi(
      components,
      { ...input().ui, login: { mode: 'embedded-rehearsal' } },
      'existing-issuer'
    )
  );
  assert.equal(normalizeSetupUi(undefined, undefined, 'existing-issuer'), undefined);
});
test('configure command creates a private public-config file once and cannot overwrite it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'authrim-config-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'input.json');
  const out = join(directory, 'config.json');
  await writeFile(source, JSON.stringify(input()));
  const result = await runExecutionCommand(['configure', '--input', source, '--out', out]);
  assert.equal(result.status, 'configured');
  assert.equal((await stat(out)).mode & 0o077, 0);
  const before = await readFile(out, 'utf8');
  await assert.rejects(runExecutionCommand(['configure', '--input', source, '--out', out]));
  assert.equal(await readFile(out, 'utf8'), before);
});

test('Admin database selection is optional, defaults to read_only and leaves absent plans unchanged', () => {
  const absent = createSetupConfiguration(input(), '/tmp/config.json');
  assert.equal(Object.hasOwn(absent, 'adminDatabase'), false);
  assert.deepEqual(
    absent,
    createSetupConfiguration({ ...input(), adminDatabase: undefined }, '/tmp/config.json')
  );
  assert.deepEqual(normalizeExecutionConfig(absent), absent);
  assert.deepEqual(absent.stacks.database, { name: 'new-test-db', disposition: 'create' });
  for (const [adminDatabase, profile] of [
    [{}, 'read_only'],
    [{ profile: 'read_only' }, 'read_only'],
    [{ profile: 'read_write' }, 'read_write'],
    [{ profile: 'setup' }, 'setup'],
  ]) {
    const config = createSetupConfiguration({ ...input(), adminDatabase }, '/tmp/config.json');
    assert.deepEqual(config.adminDatabase, { profile });
    assert.deepEqual(normalizeExecutionConfig(config), config);
    // Nothing else changes: the stacks and their parameters are those of the absent plan.
    assert.deepEqual(
      { ...config, adminDatabase: undefined },
      { ...absent, adminDatabase: undefined }
    );
    assert.deepEqual(adminDatabaseStackParameters(config), {
      AdminDatabase: 'enabled',
      AdminDatabaseProfile: profile,
    });
    assert.deepEqual(
      adminDatabaseEnvironment(config),
      profile === 'read_only'
        ? { AUTHRIM_AWS_ADMIN_DATABASE: 'enabled' }
        : {
            AUTHRIM_AWS_ADMIN_DATABASE: 'enabled',
            AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: profile,
          }
    );
  }
  assert.deepEqual(adminDatabaseStackParameters(absent), {});
  assert.deepEqual(adminDatabaseEnvironment(absent), {});
});

test('Admin database selection refuses unknown keys and values by name', () => {
  for (const adminDatabase of [
    null,
    true,
    'read_only',
    [],
    { profile: 'admin' },
    { profile: undefined },
    { profile: null },
    { profile: 'READ_ONLY' },
    { profile: 'SETUP' },
    { profile: 'read_only', extra: 1 },
    { enabled: true },
  ]) {
    assert.throws(
      () => createSetupConfiguration({ ...input(), adminDatabase }, '/tmp/config.json'),
      { code: 'aws_setup_admin_database_invalid' }
    );
    assert.throws(() => normalizeSetupAdminDatabase(adminDatabase), {
      code: 'aws_setup_admin_database_invalid',
    });
  }
  const config = createSetupConfiguration(input(), '/tmp/config.json');
  assert.throws(() => normalizeExecutionConfig({ ...config, adminDatabase: { profile: 'x' } }), {
    code: 'aws_setup_admin_database_invalid',
  });
});

const externalAdmin = { mode: 'external', baseUrl: 'https://console.example.test' };
const adminApiInput = (overrides = {}) => ({
  ...input(),
  ui: { login: { mode: 'disabled' }, admin: externalAdmin },
  adminDatabase: {},
  adminApi: { enabled: true },
  ...overrides,
});
const existingIssuer = (host, overrides = {}) =>
  adminApiInput({
    mode: 'existing-issuer',
    fixture: { directory: '/tmp/fixture', descriptorSha256: 'a'.repeat(64) },
    issuer: {
      host,
      certificateArn: 'arn:aws:acm:ap-northeast-1:123456789012:certificate/abc-123',
      inputSecretArn: 'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:input-abcdef',
      inputSecretVersionId: 'b'.repeat(32),
    },
    ...overrides,
  });

test('Admin API switch is optional and an external admin console alone changes nothing', () => {
  const absent = createSetupConfiguration(input(), '/tmp/config.json');
  assert.equal(Object.hasOwn(absent, 'adminApi'), false);
  assert.equal(normalizeSetupAdminApi(absent), undefined);
  assert.equal(executionAdminApi(absent, 'https://issuer.example.test'), undefined);
  // The external console with the Admin database but without the switch: exactly as before.
  const { adminApi: _off, ...withoutSwitch } = adminApiInput();
  const console = createSetupConfiguration(withoutSwitch, '/tmp/config.json');
  assert.equal(Object.hasOwn(console, 'adminApi'), false);
  assert.equal(executionAdminApi(console, 'https://console.example.test'), undefined);
  assert.deepEqual(
    createSetupConfiguration({ ...withoutSwitch, adminApi: undefined }, '/tmp/config.json'),
    console
  );
});

test('Admin API switch derives the read-only M0 manifest key from the external console', () => {
  const expected = { profile: 'm0', mode: 'read_only', origin: externalAdmin.baseUrl };
  for (const value of [adminApiInput(), existingIssuer('issuer.example.test')]) {
    const config = createSetupConfiguration(value, '/tmp/config.json');
    assert.deepEqual(config.adminApi, { enabled: true });
    assert.deepEqual(normalizeExecutionConfig(config), config);
    assert.deepEqual(normalizeSetupAdminApi(config), expected);
    assert.deepEqual(executionAdminApi(config, 'https://issuer.example.test'), expected);
    // Nothing else in the plan changes with the switch.
    const { adminApi: _switch, ...rest } = config;
    const { adminApi: _input, ...restInput } = value;
    assert.deepEqual(rest, createSetupConfiguration(restInput, '/tmp/config.json'));
  }
  assert.deepEqual(
    normalizeSetupAdminApi(
      createSetupConfiguration(
        adminApiInput({ adminDatabase: { profile: 'read_write' } }),
        '/tmp/config.json'
      )
    ),
    expected
  );
});

test('Admin API switch refuses other shapes and missing prerequisites by name', () => {
  for (const adminApi of [
    null,
    true,
    false,
    'enabled',
    [],
    {},
    { enabled: false },
    { enabled: 'true' },
    { enabled: true, origin: 'https://console.example.test' },
    { enabled: true, profile: 'm0' },
    { enabled: true, mode: 'read_only' },
  ]) {
    assert.throws(() => createSetupConfiguration(adminApiInput({ adminApi }), '/tmp/config.json'), {
      code: 'aws_setup_admin_api_invalid',
    });
  }
  assert.throws(
    () =>
      createSetupConfiguration(
        adminApiInput({ ui: { login: { mode: 'disabled' }, admin: { mode: 'disabled' } } }),
        '/tmp/config.json'
      ),
    { code: 'aws_setup_admin_api_requires_external_admin_ui' }
  );
  // The form requires a UI selection; a plan may omit it, and then has no console either.
  const {
    components: _c,
    ui: _u,
    ...noUi
  } = createSetupConfiguration({ ...input(), adminDatabase: {} }, '/tmp/config.json');
  assert.throws(() => normalizeExecutionConfig({ ...noUi, adminApi: { enabled: true } }), {
    code: 'aws_setup_admin_api_requires_external_admin_ui',
  });
  const { adminDatabase: _db, ...noDatabase } = adminApiInput();
  assert.throws(() => createSetupConfiguration(noDatabase, '/tmp/config.json'), {
    code: 'aws_setup_admin_api_requires_admin_database',
  });
});

test('Admin API console must not share the issuer host: plan time for an existing issuer', () => {
  assert.throws(
    () => createSetupConfiguration(existingIssuer('console.example.test'), '/tmp/config.json'),
    { code: 'aws_setup_admin_api_origin_conflict' }
  );
  // Without the switch the same host is accepted, exactly as before.
  const { adminApi: _off, ...withoutSwitch } = existingIssuer('console.example.test');
  assert.equal(
    Object.hasOwn(createSetupConfiguration(withoutSwitch, '/tmp/config.json'), 'adminApi'),
    false
  );
  // Another port is the same host (cookies and the WebAuthn rpID ignore the port).
  const config = createSetupConfiguration(adminApiInput(), '/tmp/config.json');
  for (const issuer of [
    'https://console.example.test',
    'https://console.example.test:8443',
    'not a url',
  ])
    assert.throws(() => executionAdminApi(config, issuer), {
      code: 'aws_setup_admin_api_origin_conflict',
    });
});
