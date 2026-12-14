// derive and configure's pieces: principal resolution, the Region fallback, the answers rules,
// the configuration a fresh guided environment gets, and the input secret's resumable creation.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAwsSetupCli } from './setup-aws-cli.mjs';
import {
  deriveGuidedTarget,
  ensureGuidedInputSecret,
  generateInputSecretValues,
  guidedConfiguration,
  normalizeGuidedAnswers,
} from './setup-guided-environment.mjs';
import { normalizeExecutionConfig } from './setup-execution-plan.mjs';

const account = '123456789012';
const region = 'ap-northeast-1';

function cli(handler) {
  const calls = [];
  const runProcess = async (_binary, args) => {
    const [service, action] = args;
    const json = args.indexOf('--cli-input-json');
    calls.push({ service, action, args, input: json < 0 ? {} : JSON.parse(args[json + 1]) });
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
    '/tmp/x/config.json'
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
    },
  });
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
    '/tmp/x/config.json'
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

test('input secret values: three 256-bit base64url values in the job’s shapes', () => {
  const values = generateInputSecretValues();
  assert.deepEqual(Object.keys(values).sort(), [
    'awsAdminIngressVerifySecret',
    'awsFlowRuntimeHmacSecret',
    'awsLookupReadKeys',
  ]);
  assert.match(values.awsFlowRuntimeHmacSecret, /^[A-Za-z0-9_-]{43}$/u);
  assert.match(values.awsAdminIngressVerifySecret, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(values.awsLookupReadKeys.length, 1);
  assert.equal(values.awsLookupReadKeys[0].generation, 1);
  assert.match(values.awsLookupReadKeys[0].secret, /^[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(
    generateInputSecretValues().awsFlowRuntimeHmacSecret,
    values.awsFlowRuntimeHmacSecret
  );
});

test('input secret: created once, adopted after a lost response, refused when foreign', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'authrim-guided-secret-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = { accountId: account, region };
  const existing = new Map();
  let lose = true;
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
    if (call.action === 'create-secret') {
      existing.set(call.input.Name, { arn: secret.arn, version: call.input.ClientRequestToken });
      // The first response is lost after AWS created the secret.
      if (lose) {
        lose = false;
        return { exitCode: 255, stderr: 'Read timeout on endpoint URL' };
      }
      return { ARN: secret.arn, Name: call.input.Name, VersionId: call.input.ClientRequestToken };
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
    ensureGuidedInputSecret({ aws, record, save, directory, target, name: 'fresh-test' }),
    (error) => error.code === 'aws_setup_request_failed' && error.ambiguous
  );
  assert.equal(record.inputSecret.status, 'creating');
  // The temporary request file is gone either way.
  assert.deepEqual(await readdir(directory), []);
  const adopted = await ensureGuidedInputSecret({
    aws,
    record,
    save,
    directory,
    target,
    name: 'fresh-test',
  });
  assert.deepEqual(adopted, {
    name: 'fresh-test-db-input',
    arn: secret.arn,
    versionId: record.inputSecret.versionId,
  });
  assert.equal(fake.calls.filter((call) => call.action === 'create-secret').length, 1);
  const create = fake.calls.find((call) => call.action === 'create-secret');
  assert.deepEqual(Object.keys(create.input).sort(), ['ClientRequestToken', 'Description', 'Name']);
  assert.ok(create.args.join(' ').includes('--secret-string file://'));
  assert.ok(saves >= 2);
  // Created: no further AWS call.
  const count = fake.calls.length;
  await ensureGuidedInputSecret({ aws, record, save, directory, target, name: 'fresh-test' });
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
    ensureGuidedInputSecret({ aws, record: other, save, directory, target, name: 'fresh-test' }),
    { code: 'aws_setup_guided_input_secret_conflict' }
  );
});
