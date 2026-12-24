// derive and configure's pieces: principal resolution, the Region fallback, the answers rules
// (the public hosts' layout included), the configuration a fresh guided environment gets, and the
// input secret's resumable creation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAwsSetupCli } from './setup-aws-cli.mjs';
import {
  deriveGuidedTarget,
  ensureGuidedSecrets,
  generateInputSecretValues,
  guidedConfiguration,
  normalizeGuidedAnswers,
} from './setup-guided-environment.mjs';
import { normalizeExecutionConfig } from './setup-execution-plan.mjs';

const account = '123456789012';
const region = 'ap-northeast-1';

function cli(handler) {
  const calls = [];
  const runProcess = async (_binary, args, options) => {
    if (args[0] === 'configure' && args[2] === 'cli_history') return { exitCode: 1, stdout: '' };
    const [service, action] = args;
    const json = args.indexOf('--cli-input-json');
    calls.push({
      service,
      action,
      args,
      input: json < 0 ? {} : JSON.parse(args[json + 1]),
      stdin: options?.input,
    });
    const value = await handler(calls.at(-1));
    return value?.exitCode !== undefined ? value : { exitCode: 0, stdout: JSON.stringify(value) };
  };
  return {
    calls,
    runProcess,
    createAws: (target) => createAwsSetupCli(target, { runProcess }),
  };
}

const prefix = (call) =>
  call.action === 'describe-managed-prefix-lists'
    ? {
        PrefixLists: [
          { PrefixListId: 'pl-0a1b2c3d', PrefixListName: `com.amazonaws.${region}.s3` },
        ],
      }
    : undefined;

test('derive: an IAM user is used as is, the Region falls back to the profile', async () => {
  const fake = cli(
    (call) =>
      prefix(call) ??
      (call.service === 'configure'
        ? { exitCode: 0, stdout: `${region}\n` }
        : { Account: account, Arn: `arn:aws:iam::${account}:user/ops/admin` })
  );
  const result = await deriveGuidedTarget({ bootstrapProfile: 'boot' }, fake);
  assert.deepEqual(result, {
    status: 'derived',
    accountId: account,
    region,
    bootstrapPrincipalArn: `arn:aws:iam::${account}:user/ops/admin`,
    s3GatewayPrefixListId: 'pl-0a1b2c3d',
  });
  assert.deepEqual(fake.calls[0].args, ['configure', 'get', 'region', '--profile', 'boot']);
  assert.deepEqual(fake.calls.at(-1).input, {
    Filters: [{ Name: 'prefix-list-name', Values: [`com.amazonaws.${region}.s3`] }],
  });
});

test('derive refuses the root, an unresolvable role, a missing Region and a foreign prefix list', async () => {
  const root = cli(
    (call) => prefix(call) ?? { Account: account, Arn: `arn:aws:iam::${account}:root` }
  );
  await assert.rejects(deriveGuidedTarget({ bootstrapProfile: 'boot', region }, root), {
    code: 'aws_setup_guided_bootstrap_principal_unsupported',
  });
  const role = cli(
    (call) =>
      prefix(call) ??
      (call.action === 'get-role'
        ? { Role: { Arn: `arn:aws:iam::${account}:role/OtherRole`, RoleId: 'AROAX' } }
        : {
            Account: account,
            Arn: `arn:aws:sts::${account}:assumed-role/Admin/me`,
            UserId: 'AROAX:me',
          })
  );
  await assert.rejects(deriveGuidedTarget({ bootstrapProfile: 'boot', region }, role), {
    code: 'aws_setup_guided_identity_invalid',
  });
  const noRegion = cli(() => ({ exitCode: 1, stderr: '' }));
  await assert.rejects(deriveGuidedTarget({ bootstrapProfile: 'boot' }, noRegion), {
    code: 'aws_setup_guided_region_required',
  });
  const twoLists = cli((call) =>
    call.action === 'describe-managed-prefix-lists'
      ? { PrefixLists: [] }
      : { Account: account, Arn: `arn:aws:iam::${account}:user/admin` }
  );
  await assert.rejects(deriveGuidedTarget({ bootstrapProfile: 'boot', region }, twoLists), {
    code: 'aws_setup_guided_prefix_list_invalid',
  });
});

const answers = {
  name: 'fresh-test',
  region,
  bootstrapProfile: 'bootstrap',
  consoleOrigin: 'https://console.example.test',
  webAdapterLayerVersion: 25,
  caBundlePath: '/tmp/ca.pem',
};
const consoleInputs = {
  originVerifySecret: {
    arn: `arn:aws:secretsmanager:${region}:${account}:secret:fresh-test-console-origin-verify-GhIjKl`,
    versionId: '44444444-4444-4444-8444-444444444444',
  },
  package: {
    sha256: 'a'.repeat(64),
    size: 10,
    staticFilesSha256: 'b'.repeat(64),
    staticFileCount: 3,
  },
};
const certificates = {
  regional: `arn:aws:acm:${region}:${account}:certificate/abc-123`,
  global: `arn:aws:acm:us-east-1:${account}:certificate/def-456`,
};
const derived = {
  accountId: account,
  region,
  bootstrapPrincipalArn: `arn:aws:iam::${account}:role/Admin`,
  s3GatewayPrefixListId: 'pl-12345678',
};
const secret = {
  arn: `arn:aws:secretsmanager:${region}:${account}:secret:fresh-test-db-input-AbCdEf`,
  versionId: '22222222-2222-4222-8222-222222222222',
};
const oidcInputs = { tokenFamilyId: 'TokenFamilyIdFixture00', hosts: {} };
const loginUiInputs = {
  secret: {
    arn: `arn:aws:secretsmanager:${region}:${account}:secret:fresh-test-login-ui-secret-MnOpQr`,
    versionId: '55555555-5555-4555-8555-555555555555',
  },
  package: {
    sha256: 'c'.repeat(64),
    size: 12,
    staticFilesSha256: 'd'.repeat(64),
    staticFileCount: 4,
  },
};

test('answers: exact keys, an https origin, the database choice', () => {
  assert.equal(normalizeGuidedAnswers(answers).database, 'postgresql');
  // Explicit certificates are optional; given, each must be in its own Region.
  const given = normalizeGuidedAnswers({
    ...answers,
    certificateArn: certificates.regional,
    consoleCertificateArn: certificates.global,
  });
  assert.equal(given.certificateArn, certificates.regional);
  assert.equal(given.consoleCertificateArn, certificates.global);
  for (const bad of [
    { ...answers, extra: 1 },
    { ...answers, consoleOrigin: 'http://console.example.test' },
    { ...answers, consoleOrigin: 'https://console.example.test/' },
    { ...answers, name: 'Fresh' },
    { ...answers, database: 'aurora-dsql' },
    { ...answers, aurora: { minCapacity: 1 } },
    { ...answers, caBundlePath: 'ca.pem' },
    { ...answers, region: undefined },
    { ...answers, consoleOrigin: 'https://console.example.test:8443' },
    { ...answers, webAdapterLayerVersion: undefined },
    { ...answers, webAdapterLayerVersion: 0 },
    { ...answers, webAdapterLayerVersion: '25' },
    { ...answers, certificateArn: `arn:aws:acm:us-east-1:${account}:certificate/abc-123` },
    { ...answers, consoleCertificateArn: certificates.regional },
  ])
    assert.throws(() => normalizeGuidedAnswers(bad), { code: 'aws_setup_guided_answers_invalid' });
});

test('configure: open enrolment, every store on, the operator by assume-role', () => {
  const config = guidedConfiguration(
    normalizeGuidedAnswers(answers),
    derived,
    secret,
    certificates,
    '/tmp/x/config.json',
    consoleInputs,
    oidcInputs,
    loginUiInputs
  );
  assert.deepEqual(normalizeExecutionConfig(config), config);
  assert.equal(config.mode, 'new-environment');
  assert.equal(config.role, 'primary');
  assert.deepEqual(config.adminDatabase, { profile: 'setup' });
  assert.deepEqual(config.adminApi, { enabled: true, setupEnrolment: 'open' });
  assert.deepEqual(config.controlDatabase, { profile: 'read_only' });
  assert.deepEqual(config.adminAudit, {});
  assert.deepEqual(config.signingKeyStore, {});
  assert.deepEqual(config.ui, {
    login: { mode: 'disabled' },
    admin: { mode: 'external', baseUrl: answers.consoleOrigin },
  });
  assert.deepEqual(config.freshEnvironment, {
    environmentName: 'fresh-test',
    certificateArn: certificates.regional,
    inputSecretArn: secret.arn,
    inputSecretVersionId: secret.versionId,
    console: {
      certificateArn: certificates.global,
      webAdapterLayerArn: `arn:aws:lambda:${region}:753240598075:layer:LambdaAdapterLayerArm64:25`,
      originVerifySecretArn: consoleInputs.originVerifySecret.arn,
      originVerifySecretVersionId: consoleInputs.originVerifySecret.versionId,
      package: consoleInputs.package,
    },
    // One host for the console, the issuer and the login UI (the defaults).
    oidc: {
      issuerOrigin: answers.consoleOrigin,
      loginUiOrigin: answers.consoleOrigin,
      adminUiOrigin: answers.consoleOrigin,
      tokenFamilyId: oidcInputs.tokenFamilyId,
      certificates: { issuer: certificates },
    },
    loginUi: {
      secretArn: loginUiInputs.secret.arn,
      secretVersionId: loginUiInputs.secret.versionId,
      package: loginUiInputs.package,
    },
  });
  assert.equal(config.stacks.edge.name, 'fresh-test-edge');
  assert.equal(config.stacks.loginUi.name, 'fresh-test-login');
  assert.equal(config.stacks.loginUiRoles.name, 'fresh-test-login-roles');
  // The login UI secret must be the login UI stack's own (never the job input secret or the
  // console's), and its package pins are required.
  for (const bad of [
    { ...loginUiInputs, secret },
    { ...loginUiInputs, secret: consoleInputs.originVerifySecret },
    { ...loginUiInputs, package: undefined },
  ])
    assert.throws(
      () =>
        guidedConfiguration(
          normalizeGuidedAnswers(answers),
          derived,
          secret,
          certificates,
          '/tmp/x/config.json',
          consoleInputs,
          oidcInputs,
          bad
        ),
      { code: 'aws_setup_config_invalid' }
    );
  // The login UI comes with the console: neither without the other.
  const { loginUi: _loginUi, ...withoutLoginUi } = config.freshEnvironment;
  assert.throws(() => normalizeExecutionConfig({ ...config, freshEnvironment: withoutLoginUi }), {
    code: 'aws_setup_config_invalid',
  });
  const { loginUi: _stack, ...withoutLoginStack } = config.stacks;
  assert.throws(() => normalizeExecutionConfig({ ...config, stacks: withoutLoginStack }), {
    code: 'aws_setup_config_invalid',
  });
  // The serving function reads its keys through the private KMS endpoint: no store, no plan.
  assert.throws(() => normalizeExecutionConfig({ ...config, signingKeyStore: undefined }), {
    code: 'aws_kms_endpoint_required',
  });
  // No family id, or a certificate that is not the console's, is refused.
  for (const oidc of [
    { ...config.freshEnvironment.oidc, tokenFamilyId: undefined },
    { ...config.freshEnvironment.oidc, tokenFamilyId: 'short' },
    {
      ...config.freshEnvironment.oidc,
      certificates: { issuer: { ...certificates, global: `${certificates.global}0` } },
    },
    { ...config.freshEnvironment.oidc, extra: 1 },
  ])
    assert.throws(
      () =>
        normalizeExecutionConfig({
          ...config,
          freshEnvironment: { ...config.freshEnvironment, oidc },
        }),
      { code: 'aws_setup_config_invalid' }
    );
  // The origin-verify secret must be the console's own (never the job input secret), and the
  // package pins are required.
  for (const bad of [
    { ...consoleInputs, originVerifySecret: secret },
    { ...consoleInputs, package: undefined },
    { ...consoleInputs, package: { ...consoleInputs.package, sha256: 'x' } },
  ])
    assert.throws(
      () =>
        guidedConfiguration(
          normalizeGuidedAnswers(answers),
          derived,
          secret,
          certificates,
          '/tmp/x/config.json',
          bad,
          oidcInputs,
          loginUiInputs
        ),
      { code: 'aws_setup_config_invalid' }
    );
  assert.equal(config.stacks.console.name, 'fresh-test-console');
  assert.equal(config.stacks.consoleRoles.name, 'fresh-test-console-roles');
  assert.deepEqual(config.identities.operator, {
    source: 'bootstrap-assume-role',
    principalArn: `arn:aws:iam::${account}:role/authrim-dr/operator/fresh-test-bootstrap-operator`,
  });
  assert.equal(config.stacks.bootstrap.parameters.OperatorPrincipalMode, 'federated-role');
  const aurora = guidedConfiguration(
    normalizeGuidedAnswers({
      ...answers,
      database: 'aurora-postgresql',
      aurora: { maxCapacity: 4 },
    }),
    derived,
    secret,
    certificates,
    '/tmp/x/config.json',
    consoleInputs,
    oidcInputs,
    loginUiInputs
  );
  assert.equal(aurora.stacks.foundation.parameters.DatabaseEngine, 'aurora-postgresql');
  // The marker is for a new environment only, and never with a profile.
  assert.throws(() =>
    normalizeExecutionConfig({
      ...config,
      identities: {
        ...config.identities,
        operator: { ...config.identities.operator, profile: 'op' },
      },
    })
  );
  assert.throws(() =>
    normalizeExecutionConfig({
      ...config,
      identities: {
        ...config.identities,
        operator: { ...config.identities.operator, source: 'x' },
      },
    })
  );
});

test('separate hosts: the issuer host carries the workload domain, the console host its own', () => {
  const issuerCertificates = {
    regional: `arn:aws:acm:${region}:${account}:certificate/aaa-111`,
    global: `arn:aws:acm:us-east-1:${account}:certificate/bbb-222`,
  };
  const login = {
    regional: `arn:aws:acm:${region}:${account}:certificate/ddd-444`,
    global: `arn:aws:acm:us-east-1:${account}:certificate/ccc-333`,
  };
  const config = guidedConfiguration(
    normalizeGuidedAnswers({
      ...answers,
      issuerOrigin: 'https://id.example.test',
      loginUiOrigin: 'https://login.example.test',
    }),
    derived,
    secret,
    certificates,
    '/tmp/x/config.json',
    consoleInputs,
    { ...oidcInputs, hosts: { issuer: issuerCertificates, login } },
    loginUiInputs
  );
  assert.equal(config.freshEnvironment.certificateArn, issuerCertificates.regional);
  assert.equal(config.freshEnvironment.console.certificateArn, certificates.global);
  assert.deepEqual(config.freshEnvironment.oidc, {
    issuerOrigin: 'https://id.example.test',
    loginUiOrigin: 'https://login.example.test',
    adminUiOrigin: answers.consoleOrigin,
    tokenFamilyId: oidcInputs.tokenFamilyId,
    certificates: { issuer: issuerCertificates, admin: certificates, login },
  });
  // The login UI stays off in the config; the runtime reads the login origin from the manifest.
  assert.deepEqual(config.ui.login, { mode: 'disabled' });
  // A separate host without its certificates is refused.
  assert.throws(
    () =>
      guidedConfiguration(
        normalizeGuidedAnswers({ ...answers, issuerOrigin: 'https://id.example.test' }),
        derived,
        secret,
        certificates,
        '/tmp/x/config.json',
        consoleInputs,
        oidcInputs,
        loginUiInputs
      ),
    { code: 'aws_setup_config_invalid' }
  );
});

test('the login UI on the console host, the issuer apart: two hosts, the console certificates for both', () => {
  const issuer = {
    regional: `arn:aws:acm:${region}:${account}:certificate/aaa-111`,
    global: `arn:aws:acm:us-east-1:${account}:certificate/bbb-222`,
  };
  const build = (hosts) =>
    guidedConfiguration(
      normalizeGuidedAnswers({
        ...answers,
        issuerOrigin: 'https://id.example.test',
        loginUiOrigin: answers.consoleOrigin,
      }),
      derived,
      secret,
      certificates,
      '/tmp/x/config.json',
      consoleInputs,
      { ...oidcInputs, hosts },
      loginUiInputs
    );
  const config = build({ issuer });
  assert.equal(config.freshEnvironment.certificateArn, issuer.regional);
  assert.equal(config.freshEnvironment.console.certificateArn, certificates.global);
  assert.deepEqual(config.freshEnvironment.oidc, {
    issuerOrigin: 'https://id.example.test',
    loginUiOrigin: answers.consoleOrigin,
    adminUiOrigin: answers.consoleOrigin,
    tokenFamilyId: oidcInputs.tokenFamilyId,
    certificates: { issuer, admin: certificates },
  });
  // A certificate pair for a login host the layout does not have, or none for the issuer's.
  assert.throws(() => build({ issuer, login: issuer }), { code: 'aws_setup_config_invalid' });
  assert.throws(() => build({}), { code: 'aws_setup_config_invalid' });
});

test('hosts in the answers: defaults, the login UI on the console host, one tenant only', () => {
  const defaults = normalizeGuidedAnswers(answers);
  assert.equal(defaults.issuerOrigin, answers.consoleOrigin);
  assert.equal(defaults.loginUiOrigin, answers.consoleOrigin);
  const issuerOnly = normalizeGuidedAnswers({
    ...answers,
    issuerOrigin: 'https://id.example.test',
  });
  // The login UI defaults to the issuer origin, not the console's.
  assert.equal(issuerOnly.loginUiOrigin, 'https://id.example.test');
  // The console and the login UI on one host that is not the issuer's.
  const shared = normalizeGuidedAnswers({
    ...answers,
    issuerOrigin: 'https://id.example.test',
    loginUiOrigin: answers.consoleOrigin,
  });
  assert.equal(shared.issuerOrigin, 'https://id.example.test');
  assert.equal(shared.loginUiOrigin, answers.consoleOrigin);
  for (const bad of [
    { ...answers, tenants: ['a', 'b'] },
    { ...answers, tenantId: 'other' },
  ])
    assert.throws(() => normalizeGuidedAnswers(bad), {
      code: 'aws_setup_guided_multi_tenant_unsupported',
    });
  assert.equal(normalizeGuidedAnswers({ ...answers, tenantId: 'default' }).tenantId, 'default');
  for (const bad of [
    { ...answers, issuerOrigin: 'http://id.example.test' },
    { ...answers, loginUiOrigin: 'https://login.example.test:8443' },
    // Certificates only for a host of the layout other than the console's, in its own Regions.
    {
      ...answers,
      certificates: { 'id.example.test': { global: certificates.global } },
    },
    {
      ...answers,
      certificates: { 'console.example.test': { global: certificates.global } },
    },
    {
      ...answers,
      loginUiOrigin: 'https://login.example.test',
      certificates: { 'login.example.test': { regional: certificates.global } },
    },
    {
      ...answers,
      issuerOrigin: 'https://id.example.test',
      certificates: { 'id.example.test': { global: certificates.regional } },
    },
  ])
    assert.throws(() => normalizeGuidedAnswers(bad), { code: 'aws_setup_guided_answers_invalid' });
});

test('input secret values: 256-bit base64url values in the job’s shapes', () => {
  const values = generateInputSecretValues();
  assert.deepEqual(Object.keys(values).sort(), [
    'awsAdminIngressVerifySecret',
    'awsFlowRuntimeHmacSecret',
    'awsLoginUiOriginVerifySecret',
    'awsLoginUiProxySecret',
    'awsLookupReadKeys',
  ]);
  assert.match(values.awsFlowRuntimeHmacSecret, /^[A-Za-z0-9_-]{43}$/u);
  assert.match(values.awsAdminIngressVerifySecret, /^[A-Za-z0-9_-]{43}$/u);
  assert.match(values.awsLoginUiProxySecret, /^[A-Za-z0-9_-]{43}$/u);
  assert.match(values.awsLoginUiOriginVerifySecret, /^[A-Za-z0-9_-]{43}$/u);
  // The three ingress values all differ.
  assert.equal(
    new Set([
      values.awsAdminIngressVerifySecret,
      values.awsLoginUiProxySecret,
      values.awsLoginUiOriginVerifySecret,
    ]).size,
    3
  );
  assert.equal(values.awsLookupReadKeys.length, 1);
  assert.equal(values.awsLookupReadKeys[0].generation, 1);
  assert.match(values.awsLookupReadKeys[0].secret, /^[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(
    generateInputSecretValues().awsFlowRuntimeHmacSecret,
    values.awsFlowRuntimeHmacSecret
  );
});

test('secrets: created once over stdin, adopted after a lost response, refused when foreign', async () => {
  const target = { accountId: account, region };
  const existing = new Map();
  let lose = 'fresh-test-db-input';
  const arnOf = (name) =>
    ({
      'fresh-test-db-input': secret.arn,
      'fresh-test-console-origin-verify': consoleInputs.originVerifySecret.arn,
      'fresh-test-login-ui-secret': loginUiInputs.secret.arn,
    })[name];
  const fake = cli(async (call) => {
    if (call.action === 'describe-secret') {
      const found = existing.get(call.input.SecretId);
      return found
        ? {
            ARN: found.arn,
            Name: call.input.SecretId,
            VersionIdsToStages: { [found.version]: ['AWSCURRENT'] },
          }
        : { exitCode: 254, stderr: 'ResourceNotFoundException' };
    }
    if (call.action === 'get-secret-value') {
      const found = [...existing.values()].find((item) => item.arn === call.input.SecretId);
      return { ARN: found.arn, VersionId: found.version, SecretString: found.value };
    }
    if (call.action === 'create-secret') {
      existing.set(call.input.Name, {
        arn: arnOf(call.input.Name),
        version: call.input.ClientRequestToken,
        value: call.stdin,
      });
      // The first response is lost after AWS created the secret.
      if (lose === call.input.Name) {
        lose = undefined;
        return { exitCode: 255, stderr: 'Read timeout on endpoint URL' };
      }
      return {
        ARN: arnOf(call.input.Name),
        Name: call.input.Name,
        VersionId: call.input.ClientRequestToken,
      };
    }
    throw new Error(call.action);
  });
  const aws = fake.createAws({ region, profile: 'bootstrap' });
  const record = {};
  let saves = 0;
  const save = async () => {
    saves += 1;
  };
  await assert.rejects(
    ensureGuidedSecrets({ aws, record, save, target, name: 'fresh-test' }),
    (error) => error.code === 'aws_setup_request_failed' && error.ambiguous
  );
  assert.equal(record.inputSecret.status, 'creating');
  assert.equal(record.originVerifySecret, undefined);
  const adopted = await ensureGuidedSecrets({ aws, record, save, target, name: 'fresh-test' });
  assert.deepEqual(adopted, {
    input: {
      name: 'fresh-test-db-input',
      arn: secret.arn,
      versionId: record.inputSecret.versionId,
    },
    originVerify: {
      name: 'fresh-test-console-origin-verify',
      arn: consoleInputs.originVerifySecret.arn,
      versionId: record.originVerifySecret.versionId,
    },
    loginUi: {
      name: 'fresh-test-login-ui-secret',
      arn: loginUiInputs.secret.arn,
      versionId: record.loginUiSecret.versionId,
    },
  });
  const creates = fake.calls.filter((call) => call.action === 'create-secret');
  assert.equal(creates.length, 3);
  for (const create of creates) {
    assert.deepEqual(Object.keys(create.input).sort(), [
      'ClientRequestToken',
      'Description',
      'Name',
    ]);
    // The value only on stdin: never in argv.
    assert.equal(create.args[create.args.indexOf('--secret-string') + 1], 'file:///dev/stdin');
    assert.ok(!create.args.join(' ').includes(create.stdin));
  }
  const input = JSON.parse(creates[0].stdin);
  assert.deepEqual(Object.keys(input).sort(), [
    'awsAdminIngressVerifySecret',
    'awsFlowRuntimeHmacSecret',
    'awsLoginUiOriginVerifySecret',
    'awsLoginUiProxySecret',
    'awsLookupReadKeys',
  ]);
  // The second run read the value back (pinned version) rather than generating another.
  assert.deepEqual(
    fake.calls.filter((call) => call.action === 'get-secret-value').map((call) => call.input),
    [{ SecretId: secret.arn, VersionId: record.inputSecret.versionId }]
  );
  assert.deepEqual(JSON.parse(creates[1].stdin), {
    awsAdminIngressVerifySecret: input.awsAdminIngressVerifySecret,
  });
  // The login UI secret: exactly the two login UI values, from the same read.
  assert.deepEqual(JSON.parse(creates[2].stdin), {
    loginUiProxySecret: input.awsLoginUiProxySecret,
    loginUiOriginVerifySecret: input.awsLoginUiOriginVerifySecret,
  });
  assert.ok(saves >= 4);
  // Created: no further AWS call.
  const count = fake.calls.length;
  await ensureGuidedSecrets({ aws, record, save, target, name: 'fresh-test' });
  assert.equal(fake.calls.length, count);
  // A secret of that name without our version belongs to someone else.
  const other = {
    inputSecret: {
      name: 'fresh-test-db-input',
      versionId: '33333333-3333-4333-8333-333333333333',
      status: 'creating',
    },
  };
  await assert.rejects(
    ensureGuidedSecrets({ aws, record: other, save, target, name: 'fresh-test' }),
    { code: 'aws_setup_guided_input_secret_conflict' }
  );
  // In one uninterrupted run nothing is read back: the value comes from memory.
  const fresh = cli(async (call) => {
    if (call.action === 'describe-secret')
      return { exitCode: 254, stderr: 'ResourceNotFoundException' };
    if (call.action === 'create-secret')
      return {
        ARN: arnOf(call.input.Name),
        Name: call.input.Name,
        VersionId: call.input.ClientRequestToken,
      };
    throw new Error(call.action);
  });
  await ensureGuidedSecrets({
    aws: fresh.createAws({ region, profile: 'bootstrap' }),
    record: {},
    save,
    target,
    name: 'fresh-test',
  });
  const [first, second, third] = fresh.calls.filter((call) => call.action === 'create-secret');
  assert.equal(
    JSON.parse(second.stdin).awsAdminIngressVerifySecret,
    JSON.parse(first.stdin).awsAdminIngressVerifySecret
  );
  assert.deepEqual(JSON.parse(third.stdin), {
    loginUiProxySecret: JSON.parse(first.stdin).awsLoginUiProxySecret,
    loginUiOriginVerifySecret: JSON.parse(first.stdin).awsLoginUiOriginVerifySecret,
  });
  assert.ok(!fresh.calls.some((call) => call.action === 'get-secret-value'));
});

const configurationFor = (extra) =>
  guidedConfiguration(
    normalizeGuidedAnswers({ ...answers, ...extra }),
    derived,
    secret,
    certificates,
    '/tmp/x/config.json',
    consoleInputs,
    oidcInputs,
    loginUiInputs
  );

test('answers: the database class defaults to small, and only for RDS PostgreSQL', () => {
  assert.equal(normalizeGuidedAnswers(answers).databaseClass, 'db.t4g.small');
  for (const databaseClass of ['db.t4g.micro', 'db.t4g.small', 'db.t4g.medium', 'db.t4g.large'])
    assert.equal(
      normalizeGuidedAnswers({ ...answers, databaseClass }).databaseClass,
      databaseClass
    );
  assert.throws(() => normalizeGuidedAnswers({ ...answers, databaseClass: 'db.r6g.large' }), {
    code: 'aws_setup_database_class_unsupported',
  });
  assert.throws(
    () =>
      normalizeGuidedAnswers({
        ...answers,
        database: 'aurora-postgresql',
        databaseClass: 'db.t4g.small',
      }),
    { code: 'aws_setup_guided_answers_invalid' }
  );
  assert.equal(
    Object.hasOwn(
      normalizeGuidedAnswers({ ...answers, database: 'aurora-postgresql' }),
      'databaseClass'
    ),
    false
  );
});

test('answers: saved answers without a class are not given one on a re-run', () => {
  const { databaseClass: _class, ...saved } = normalizeGuidedAnswers(answers);
  assert.deepEqual(normalizeGuidedAnswers(answers, saved), saved);
  // A saved class keeps the default rule.
  assert.equal(
    normalizeGuidedAnswers(answers, normalizeGuidedAnswers(answers)).databaseClass,
    'db.t4g.small'
  );
});

test('configure: the class sizes the database, the API and the UI functions', () => {
  const { stacks } = configurationFor({ databaseClass: 'db.t4g.micro' });
  assert.equal(stacks.foundation.parameters.DatabaseInstanceClass, 'db.t4g.micro');
  assert.deepEqual(stacks.workload.parameters, {
    ReservedConcurrency: '3',
    ApiRateLimit: '6',
    ApiBurstLimit: '10',
  });
  assert.deepEqual(stacks.console.parameters, { ReservedConcurrency: '6' });
  assert.deepEqual(stacks.loginUi.parameters, { ReservedConcurrency: '6' });
  const aurora = configurationFor({ database: 'aurora-postgresql' });
  assert.equal(Object.hasOwn(aurora.stacks.foundation.parameters, 'DatabaseInstanceClass'), false);
  for (const name of ['workload', 'console', 'loginUi'])
    assert.equal(aurora.stacks[name].parameters, undefined);
});

test('configure: the plan allows only the added keys on the UI stacks', () => {
  const config = configurationFor({});
  for (const name of ['console', 'loginUi'])
    assert.throws(
      () =>
        normalizeExecutionConfig({
          ...config,
          stacks: {
            ...config.stacks,
            [name]: { ...config.stacks[name], parameters: { ApiRateLimit: '1' } },
          },
        }),
      { code: 'aws_setup_config_invalid' }
    );
});

test('configure: an alarm topic of the target account and Region reaches the workload', () => {
  const topic = `arn:aws:sns:${region}:${account}:alarms`;
  assert.equal(
    configurationFor({ alarmTopicArn: topic }).stacks.workload.parameters.AlarmTopicArn,
    topic
  );
  assert.equal(
    Object.hasOwn(configurationFor({}).stacks.workload.parameters, 'AlarmTopicArn'),
    false
  );
  for (const bad of [`arn:aws:sns:us-east-1:${account}:alarms`, 'alarms', 1])
    assert.throws(() => normalizeGuidedAnswers({ ...answers, alarmTopicArn: bad }), {
      code: 'aws_setup_guided_answers_invalid',
    });
  assert.throws(
    () => configurationFor({ alarmTopicArn: `arn:aws:sns:${region}:999999999999:alarms` }),
    { code: 'aws_setup_guided_answers_invalid' }
  );
});
