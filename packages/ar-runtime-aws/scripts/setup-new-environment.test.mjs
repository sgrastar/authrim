// The `new-environment` setup mode: a brand-new AWS environment with no restored backup, whose
// first administrator enrols on the console host. Configuration and refusals, hash stability of
// the existing modes, the real stage pipeline over a fake AWS CLI, the canonical fresh manifest,
// the enrolment window and the printed operator runbook (no token in any persisted artifact).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createAwsSetupCli } from './setup-aws-cli.mjs';
import { createSetupConfiguration } from './setup-config.mjs';
import { canonicalSetupJson, readSetupJson, setupDigest } from './setup-execution-state.mjs';
import {
  EXECUTION_STAGES,
  EXECUTION_TEMPLATES,
  executionTemplates,
  normalizeExecutionConfig,
} from './setup-execution-plan.mjs';
import { createFakeTemplateStore } from './setup-template-store.test-fake.mjs';
import { executeAwsSetup } from './setup-executor.mjs';
import { freshEnvironmentManifest } from './setup-artifacts.mjs';
import { freshEnvironmentRunbook } from './setup-fresh-runbook.mjs';
import { adminDatabaseStackParameters } from './setup-admin-database.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const account = '123456789012';
const region = 'ap-northeast-1';
const uuid = '11111111-1111-4111-8111-111111111111';
const CONSOLE = 'https://console.example.test';
const INPUT_SECRET = `arn:aws:secretsmanager:${region}:${account}:secret:fresh-input-abcdef`;
const TOKEN = 'SETUP-TOKEN-NEVER-PERSISTED-0000000000000000';
const SIGNING_KEY_ARN = `arn:aws:kms:${region}:${account}:key/0123abcd-0123-4abc-8def-0123456789ab`;

const base = () => ({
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
    inputSecretArn: INPUT_SECRET,
    inputSecretVersionId: 'b'.repeat(32),
  },
});
const configure = (input) => createSetupConfiguration(input, '/tmp/config-id/config.json');

test('new-environment configuration has no fixture, issuer or access stack', () => {
  const config = configure(base());
  assert.equal(config.mode, 'new-environment');
  assert.equal(Object.hasOwn(config, 'fixture'), false);
  assert.equal(Object.hasOwn(config, 'issuer'), false);
  assert.deepEqual(Object.keys(config.stacks).sort(), [
    'adminTaskRoles',
    'bootstrap',
    'database',
    'egressRelay',
    'foundation',
    'templateStore',
    'workload',
  ]);
  assert.deepEqual(config.stacks.templateStore, {
    name: 'fresh-test-templates',
    disposition: 'create',
  });
  assert.deepEqual(config.stacks.egressRelay, { name: 'fresh-test-relay', disposition: 'create' });
  // The admin task's schedule role: a create-only stack of the bootstrap administrator.
  assert.deepEqual(config.stacks.adminTaskRoles, {
    name: 'fresh-test-bootstrap-task',
    disposition: 'create',
  });
  assert.equal(config.databasePrefix, 'authrim_dr_runtime');
  assert.deepEqual(config.freshEnvironment, base().freshEnvironment);
  assert.deepEqual(normalizeExecutionConfig(config), config);
  assert.deepEqual(adminDatabaseStackParameters(config), {
    AdminDatabase: 'enabled',
    AdminDatabaseProfile: 'setup',
  });
});

test('the admin task roles stack exists only in a new environment, created, under its own name', () => {
  const config = configure(base());
  const refused = (value) =>
    assert.throws(() => normalizeExecutionConfig(value), { code: 'aws_setup_config_invalid' });
  // A new environment configured before the admin task existed has none: still a valid config
  // (it keeps resuming and finalizing up to clients), with the templates it was planned with.
  const { adminTaskRoles: _roles, ...withoutTask } = config.stacks;
  const older = normalizeExecutionConfig({ ...config, stacks: withoutTask });
  assert.equal(Object.hasOwn(older.stacks, 'adminTaskRoles'), false);
  assert.equal(Object.hasOwn(executionTemplates(older), 'adminTaskRoles'), false);
  assert.equal(Object.hasOwn(executionTemplates(config), 'adminTaskRoles'), true);
  // Reused, it is refused.
  refused({
    ...config,
    stacks: {
      ...config.stacks,
      adminTaskRoles: {
        name: 'fresh-test-bootstrap-task',
        disposition: 'reuse',
        stackId: `arn:aws:cloudformation:${region}:${account}:stack/fresh-test-bootstrap-task/${uuid}`,
        templateSha256: 'a'.repeat(64),
      },
    },
  });
  // Its name must not be another stack's.
  refused({
    ...config,
    stacks: { ...config.stacks, adminTaskRoles: { name: 'fresh-test-db', disposition: 'create' } },
  });
  // With a parameter it does not take.
  refused({
    ...config,
    stacks: {
      ...config.stacks,
      adminTaskRoles: {
        name: 'fresh-test-bootstrap-task',
        disposition: 'create',
        parameters: { WorkloadStackName: 'other-workload' },
      },
    },
  });
  // A restored environment (here the browser rehearsal) never has it.
  const input = {
    ...base(),
    mode: 'browser-rehearsal',
    role: 'secondary',
    ui: { login: { mode: 'disabled' }, admin: { mode: 'disabled' } },
  };
  delete input.adminDatabase;
  delete input.adminApi;
  delete input.freshEnvironment;
  const restored = configure(input);
  assert.equal(Object.hasOwn(restored.stacks, 'adminTaskRoles'), false);
  assert.deepEqual(executionTemplates(restored), {
    ...EXECUTION_TEMPLATES,
    templateStore: 'setup-template-store.yaml',
  });
  refused({
    ...restored,
    stacks: {
      ...restored.stacks,
      adminTaskRoles: { name: 'fresh-test-bootstrap-task', disposition: 'create' },
    },
  });
});

test('the users grant profile exists only in a new environment with the admin task roles stack', () => {
  const named = (value) =>
    assert.throws(() => normalizeExecutionConfig(value), {
      code: 'aws_setup_users_requires_new_environment',
    });
  // A restored environment (the browser rehearsal) with the users profile and no Admin API.
  const input = {
    ...base(),
    mode: 'browser-rehearsal',
    role: 'secondary',
    ui: { login: { mode: 'disabled' }, admin: { mode: 'disabled' } },
  };
  delete input.adminApi;
  delete input.freshEnvironment;
  input.adminDatabase = { profile: 'read_only' };
  const restored = configure(input);
  normalizeExecutionConfig(restored);
  named({ ...restored, adminDatabase: { profile: 'users' } });
  // A new environment at users, without the stack (configured before it existed).
  const users = {
    ...configure({ ...base(), controlDatabase: {}, adminAudit: {} }),
    adminDatabase: { profile: 'users' },
    adminApi: { enabled: true, setupEnrolment: 'closed', writes: 'users' },
  };
  normalizeExecutionConfig(users);
  const { adminTaskRoles: _roles, ...withoutTask } = users.stacks;
  named({ ...users, stacks: withoutTask });
});

test('the existing modes keep their exact configuration bytes', () => {
  // Digests of createSetupConfiguration output computed with the scripts before this mode existed.
  const external = { login: { mode: 'disabled' }, admin: { mode: 'external', baseUrl: CONSOLE } };
  const rehearsal = {
    ...base(),
    name: 'new-test',
    mode: 'browser-rehearsal',
    role: 'secondary',
    ui: { login: { mode: 'disabled' }, admin: { mode: 'disabled' } },
  };
  delete rehearsal.adminDatabase;
  delete rehearsal.adminApi;
  delete rehearsal.freshEnvironment;
  const issuer = {
    mode: 'existing-issuer',
    fixture: { directory: '/tmp/fixture', descriptorSha256: 'a'.repeat(64) },
    issuer: {
      host: 'issuer.example.test',
      certificateArn: `arn:aws:acm:${region}:${account}:certificate/abc-123`,
      inputSecretArn: `arn:aws:secretsmanager:${region}:${account}:secret:input-abcdef`,
      inputSecretVersionId: 'b'.repeat(32),
    },
  };
  const inputs = {
    '14f0316ac660490f432d46d5ecbcb006fa86426858b0650a909ed188571f898c': rehearsal,
    '0ba3e97e2bcdcdb023b365c1420c69a0b3a88847a39ade7b2e175924398972c4': {
      ...rehearsal,
      ui: external,
      adminDatabase: {},
      adminApi: { enabled: true },
    },
    '858dbbffb37d7dbdf61f8dccf07707609a7c0baabcd675c9fddf5d171585a606': {
      ...rehearsal,
      adminDatabase: { profile: 'setup' },
    },
    d2c9066971e9464b4c62274419f56bac09d460ada9f0f9593d4e4ed22a60a342: { ...rehearsal, ...issuer },
    '2a6b663d16d4780ae33b6e4c990458ad761b2142ee1dcf31320ed76d42c96e61': {
      ...rehearsal,
      ...issuer,
      ui: external,
      adminDatabase: { profile: 'read_write' },
      adminApi: { enabled: true },
    },
    '56800fbcb052421d4b3ca1357d33a87011a17d1ac1042f357a4a743b59559e26': {
      ...rehearsal,
      ...issuer,
      authState: { backend: 'dynamodb' },
      dynamoDbGatewayPrefixListId: 'pl-87654321',
    },
  };
  for (const [digest, input] of Object.entries(inputs)) {
    // The template store is the one thing added to them since.
    const { templateStore, ...stacks } = configure(input).stacks;
    assert.deepEqual(templateStore, { name: 'new-test-templates', disposition: 'create' });
    assert.equal(setupDigest(canonicalSetupJson({ ...configure(input), stacks })), digest);
  }
});

test('new-environment refuses missing prerequisites and restored material by name', () => {
  const without = (key) => {
    const input = base();
    delete input[key];
    return input;
  };
  const cases = [
    [without('adminDatabase'), 'aws_setup_configuration_input_invalid'],
    [without('adminApi'), 'aws_setup_configuration_input_invalid'],
    [without('freshEnvironment'), 'aws_setup_configuration_input_invalid'],
    [
      { ...base(), ui: { login: { mode: 'disabled' }, admin: { mode: 'disabled' } } },
      'aws_setup_admin_api_requires_external_admin_ui',
    ],
    [{ ...base(), adminDatabase: {} }, 'aws_setup_admin_api_enrolment_requires_setup_profile'],
    [
      { ...base(), adminDatabase: { profile: 'read_write' } },
      'aws_setup_admin_api_enrolment_requires_setup_profile',
    ],
    [
      { ...base(), adminApi: { enabled: true } },
      'aws_setup_admin_api_setup_profile_requires_enrolment',
    ],
    [
      { ...base(), adminApi: { enabled: true, setupEnrolment: 'closed' } },
      'aws_setup_admin_api_setup_profile_requires_enrolment',
    ],
    [
      { ...base(), adminApi: { enabled: true, setupEnrolment: 'pending' } },
      'aws_setup_admin_api_invalid',
    ],
    [
      { ...base(), fixture: { directory: '/tmp/fixture', descriptorSha256: 'a'.repeat(64) } },
      'aws_setup_configuration_input_invalid',
    ],
    [
      { ...base(), issuer: { host: 'issuer.example.test' } },
      'aws_setup_configuration_input_invalid',
    ],
    [{ ...base(), authState: { backend: 'postgresql' } }, 'aws_setup_configuration_input_invalid'],
    [
      {
        ...base(),
        ui: {
          login: {
            mode: 'external',
            baseUrl: 'https://login.example.test',
            clientId: 'login',
            paths: { login: '/login', reauth: '/reauth' },
          },
          admin: { mode: 'external', baseUrl: CONSOLE },
        },
      },
      'aws_setup_config_invalid',
    ],
    [
      { ...base(), freshEnvironment: { ...base().freshEnvironment, environmentName: 'bad name' } },
      'aws_setup_config_invalid',
    ],
    [
      {
        ...base(),
        freshEnvironment: {
          ...base().freshEnvironment,
          certificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc-123',
        },
      },
      'aws_setup_config_invalid',
    ],
    [
      { ...base(), freshEnvironment: { ...base().freshEnvironment, extra: 'x' } },
      'aws_setup_config_invalid',
    ],
  ];
  for (const [input, code] of cases) assert.throws(() => configure(input), { code });
  // The execution plan refuses the same mixes when written by hand.
  const config = configure(base());
  for (const edit of [
    (x) => {
      x.fixture = { directory: '/tmp/fixture', generate: false, descriptorSha256: 'a'.repeat(64) };
    },
    (x) => {
      delete x.adminApi;
    },
    (x) => {
      x.authState = { backend: 'dynamodb' };
    },
    (x) => {
      x.stacks.access = { name: 'fresh-test-access', disposition: 'create' };
    },
  ]) {
    const changed = structuredClone(config);
    edit(changed);
    assert.throws(() => normalizeExecutionConfig(changed));
  }
  // freshEnvironment belongs to the new mode only.
  const {
    adminDatabase: _db,
    adminApi: _api,
    freshEnvironment: _fresh,
    ...rehearsalInput
  } = base();
  const rehearsal = configure({ ...rehearsalInput, mode: 'browser-rehearsal' });
  assert.throws(
    () => normalizeExecutionConfig({ ...rehearsal, freshEnvironment: base().freshEnvironment }),
    { code: 'aws_setup_config_invalid' }
  );
  assert.throws(
    () =>
      configure({
        ...rehearsalInput,
        mode: 'browser-rehearsal',
        freshEnvironment: base().freshEnvironment,
      }),
    {
      code: 'aws_setup_configuration_input_invalid',
    }
  );
});

test('the enrolment window: open is m0_setup with setup, closed is m0 with read_only', () => {
  const open = configure(base());
  assert.deepEqual(freshEnvironmentManifest(open).adminApi, {
    profile: 'm0_setup',
    mode: 'read_only',
    origin: CONSOLE,
  });
  const closed = configure({
    ...base(),
    adminDatabase: { profile: 'read_only' },
    adminApi: { enabled: true, setupEnrolment: 'closed' },
  });
  assert.deepEqual(freshEnvironmentManifest(closed).adminApi, {
    profile: 'm0',
    mode: 'read_only',
    origin: CONSOLE,
  });
  assert.deepEqual(adminDatabaseStackParameters(closed), {
    AdminDatabase: 'enabled',
    AdminDatabaseProfile: 'read_only',
  });
  // `{ enabled: true }` stays exactly m0 / read_only in every mode.
  assert.equal(
    freshEnvironmentManifest(
      configure({ ...base(), adminDatabase: {}, adminApi: { enabled: true } })
    ).adminApi.profile,
    'm0'
  );
});

async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), 'authrim-setup-fresh-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function runPipeline(t, input) {
  const directory = await temporary(t);
  const cfg = configure(input);
  const templates = {};
  for (const [id, file] of Object.entries(executionTemplates(cfg))) {
    const bytes = await readFile(join(root, 'packages/ar-runtime-aws/deploy', file));
    templates[id] = { file, sha256: setupDigest(bytes), bytes: bytes.length };
  }
  const plan = { formatVersion: 3, config: cfg, templates, stages: EXECUTION_STAGES };
  const planSha256 = setupDigest(canonicalSetupJson(plan));
  const statePath = join(directory, 'state.json');
  const stacks = new Map();
  const changes = new Map();
  const calls = [];
  const role = (name) => `arn:aws:iam::${account}:role/authrim-dr/${name}`;
  const secret = (name) => `arn:aws:secretsmanager:${region}:${account}:secret:${name}-abcdef`;
  const outputs = {
    bootstrap: {
      OperatorRoleArn: cfg.identities.operator.principalArn,
      FoundationCfnServiceRoleArn: role('foundation'),
      WorkloadCfnServiceRoleArn: role('workload'),
      RuntimePermissionsBoundaryArn: role('boundary'),
      DbBootstrapCfnServiceRoleArn: role('job'),
      DbBootstrapPermissionsBoundaryArn: role('job-boundary'),
    },
    'bootstrap-aurora': {
      FoundationAuroraPolicyArn: `arn:aws:iam::${account}:policy/authrim-dr/cfn/fresh-aurora`,
    },
    'bootstrap-kms': { SigningKeyKmsKeyArn: SIGNING_KEY_ARN },
    'bootstrap-task': {
      AdminTaskScheduleRoleArn: `arn:aws:iam::${account}:role/authrim-dr/workload/fresh-test-workload-admin-schedule`,
    },
    foundation: {
      AssetsBucketName: 'fresh-assets',
      VpcId: 'vpc-123',
      PrivateSubnetIds: 'subnet-a,subnet-b',
      BootstrapSecurityGroupId: 'sg-123',
      DatabaseSecurityGroupId: 'sg-db',
      SecretsEndpointSecurityGroupId: 'sg-secrets',
      S3GatewayPrefixListId: 'pl-12345678',
      HttpApiId: 'abcdefghij',
      DatabaseEndpointAddress: `fresh.${region}.rds.amazonaws.com`,
      DatabaseMasterSecretArn: secret('master'),
    },
    relay: {
      EgressRelayFunctionArn: `arn:aws:lambda:${region}:${account}:function:relay`,
      LambdaEndpointSecurityGroupId: 'sg-relay',
    },
    db: {
      JobFunctionArn: `arn:aws:lambda:${region}:${account}:function:job`,
      RuntimeSecretArn: secret('runtime'),
      InitializationId: uuid,
    },
    workload: {
      LambdaFunctionArn: `arn:aws:lambda:${region}:${account}:function:idp`,
      RegionalDomainName: `d-abc123.execute-api.${region}.amazonaws.com`,
      ApiId: 'abcdefghij',
    },
  };
  const lookup = (name) =>
    [...stacks.values()].find((stack) => [stack.StackName, stack.StackId].includes(name));
  const parameters = (name) =>
    Object.fromEntries(lookup(name).Parameters.map((x) => [x.ParameterKey, x.ParameterValue]));
  const templateStore = createFakeTemplateStore({ name: 'fresh-test', account, region });
  outputs.templates = templateStore.outputs;
  const runProcess = async (_binary, args) => {
    if (args[0] === 'configure' && args[2] === 'cli_history') return { exitCode: 1, stdout: '' };
    const [service, action] = args;
    const input =
      service === 'lambda' && action === 'invoke'
        ? { FunctionName: args[args.indexOf('--function-name') + 1] }
        : JSON.parse(args[args.indexOf('--cli-input-json') + 1]);
    const profile = args[args.indexOf('--profile') + 1];
    calls.push({ service, action, input });
    const okay = (value) => ({ exitCode: 0, stdout: JSON.stringify(value) });
    const missing = () => ({ exitCode: 1, stderr: 'ResourceNotFound does not exist' });
    if (service === 'sts')
      return okay(
        profile === 'bootstrap'
          ? { Account: account, Arn: cfg.identities.bootstrap.principalArn }
          : {
              Account: account,
              Arn: `arn:aws:sts::${account}:assumed-role/fresh-test-bootstrap-operator/session`,
              UserId: 'AROATEST:session',
            }
      );
    if (service === 'iam')
      return okay({ Role: { Arn: cfg.identities.operator.principalArn, RoleId: 'AROATEST' } });
    if (service === 's3api' && templateStore.owns(input))
      return templateStore.s3(action, input, args);
    let sentTemplate;
    if (['validate-template', 'create-change-set'].includes(action)) {
      const { body, refused } = templateStore.resolve(input);
      if (refused) return refused;
      sentTemplate = body;
    }
    if (action === 'describe-stacks') {
      const stack = lookup(input.StackName);
      return stack ? okay({ Stacks: [stack] }) : missing();
    }
    if (action === 'describe-change-set') {
      const change =
        changes.get(input.ChangeSetName) ??
        [...changes.values()].find((x) => x.ChangeSetId === input.ChangeSetName);
      return change ? okay(change) : missing();
    }
    if (action === 'create-change-set') {
      const name = lookup(input.StackName)?.StackName ?? input.StackName;
      const stack = lookup(name) ?? {
        StackName: name,
        StackId: `arn:aws:cloudformation:${region}:${account}:stack/${name}/${uuid}`,
        StackStatus: 'REVIEW_IN_PROGRESS',
      };
      stacks.set(name, stack);
      const change = {
        ...input,
        TemplateBody: sentTemplate,
        StackId: stack.StackId,
        ChangeSetId: `change-${changes.size}`,
        Status: 'CREATE_COMPLETE',
        ExecutionStatus: 'AVAILABLE',
        Changes: [],
        kind: name === 'fresh-test' ? 'foundation' : name.replace('fresh-test-', ''),
      };
      changes.set(input.ChangeSetName, change);
      return okay({ Id: change.ChangeSetId, StackId: stack.StackId });
    }
    if (action === 'get-template')
      return okay({
        TemplateBody: input.ChangeSetName
          ? [...changes.values()].find((x) => x.ChangeSetId === input.ChangeSetName).TemplateBody
          : lookup(input.StackName).TemplateBody,
      });
    if (action === 'execute-change-set') {
      const change = [...changes.values()].find((x) => x.ChangeSetId === input.ChangeSetName);
      change.ExecutionStatus = 'EXECUTE_COMPLETE';
      Object.assign(lookup(input.StackName), {
        StackStatus: 'UPDATE_COMPLETE',
        Parameters: change.Parameters,
        RoleARN: change.RoleARN,
        TemplateBody: change.TemplateBody,
        Outputs: Object.entries(outputs[change.kind]).map(([OutputKey, OutputValue]) => ({
          OutputKey,
          OutputValue,
        })),
      });
      return okay({});
    }
    if (action === 'get-bucket-versioning') return okay({ Status: 'Enabled' });
    if (action === 'validate-template') return okay({});
    if (action === 'describe-secret')
      return okay({
        ARN: input.SecretId,
        VersionIdsToStages: { [cfg.freshEnvironment.inputSecretVersionId]: ['AWSCURRENT'] },
      });
    if (action === 'put-object')
      return okay({ VersionId: `version-${calls.length}`, ChecksumSHA256: input.ChecksumSHA256 });
    if (action === 'get-function-configuration') {
      const state = await readSetupJson(statePath);
      const name = input.FunctionName.split(':').at(-1);
      const artifact = state.stages.upload.receipt.artifacts[name];
      const p = parameters('fresh-test-db');
      // The template's fresh environment: the kind, no fixture variables.
      const env = {
        AUTHRIM_AWS_DEPLOYMENT_KIND: p.DeploymentKind,
        AUTHRIM_AWS_DB_HOST: p.DatabaseHost,
        AUTHRIM_AWS_DB_PORT: p.DatabasePort,
        AUTHRIM_AWS_MASTER_SECRET_ARN: p.MasterSecretArn,
        AUTHRIM_AWS_JOB_CONFIG_SECRET_ARN: p.JobConfigSecretArn,
        AUTHRIM_AWS_JOB_CONFIG_SECRET_VERSION_ID: p.JobConfigSecretVersionId,
        AUTHRIM_AWS_RUNTIME_SECRET_ARN: secret('runtime'),
        AUTHRIM_AWS_INITIALIZATION_ID: p.InitializationId,
        AUTHRIM_AWS_DATABASE_PREFIX: p.DatabasePrefix,
        AUTHRIM_AWS_ASSETS_BUCKET: p.AssetsBucketName,
        AUTHRIM_AWS_BUCKET_OWNER: p.BucketOwnerAccountId,
        AUTHRIM_AWS_ASSET_PREFIX: p.AssetPrefix,
        NODE_EXTRA_CA_CERTS: '/var/task/certs/rds-ca.pem',
        AUTHRIM_AWS_ADMIN_DATABASE: 'enabled',
        ...(p.AdminDatabaseProfile !== 'read_only'
          ? { AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: p.AdminDatabaseProfile }
          : {}),
        ...(p.ControlDatabase === 'enabled' ? { AUTHRIM_AWS_CONTROL_DATABASE: 'enabled' } : {}),
        ...(p.AdminAuditStore === 'enabled' ? { AUTHRIM_AWS_ADMIN_AUDIT_STORE: 'enabled' } : {}),
        ...(p.SigningKeyKmsKeyArn
          ? { AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: p.SigningKeyKmsKeyArn }
          : {}),
        ...(p.EgressRelay === 'enabled' ? { AUTHRIM_AWS_EGRESS_RELAY: 'enabled' } : {}),
      };
      return okay({
        FunctionArn: input.FunctionName,
        State: 'Active',
        LastUpdateStatus: 'Successful',
        CodeSha256: Buffer.from(artifact.sha256, 'hex').toString('base64'),
        Environment: { Variables: env },
      });
    }
    if (action === 'invoke') {
      const state = await readSetupJson(statePath);
      const event = JSON.parse(await readFile(args[args.indexOf('--payload') + 1].slice(8)));
      assert.deepEqual(event, { action: 'initialize' });
      await writeFile(
        args.at(-1),
        JSON.stringify({
          status: 'initialized',
          initializationId: state.initializationId,
          runtimeSecretVersionId: state.initializationId,
        })
      );
      return okay({ StatusCode: 200 });
    }
    throw new Error(`unexpected ${service}/${action}`);
  };
  const prepare = async () => {
    const artifacts = {};
    for (const name of ['job', 'idp', 'relay']) {
      const path = join(directory, `${name}.zip`);
      await writeFile(path, name);
      artifacts[name] = { path, sha256: setupDigest(name), size: name.length };
    }
    return { artifacts };
  };
  const dependencies = {
    verifyPlan: async () => {},
    createAws: (target) => createAwsSetupCli(target, { runProcess }),
    prepare,
  };
  let result = await executeAwsSetup(
    { mode: 'apply', plan, planSha256, statePath, root },
    dependencies
  );
  for (let attempt = 0; result.status === 'inProgress' && attempt < 40; attempt += 1)
    result = await executeAwsSetup(
      { mode: 'resume', plan, planSha256, statePath, root },
      dependencies
    );
  return { result, cfg, plan, planSha256, statePath, calls, parameters, directory, templateStore };
}

test('new-environment on Aurora PostgreSQL: only the foundation stack learns the engine', async (t) => {
  const { result, parameters, calls, statePath } = await runPipeline(t, {
    ...base(),
    database: 'aurora-postgresql',
    aurora: { minCapacity: 0.5, maxCapacity: 4 },
  });
  assert.equal(result.status, 'complete');
  const foundation = parameters('fresh-test');
  assert.equal(foundation.DatabaseEngine, 'aurora-postgresql');
  assert.equal(foundation.AuroraMinCapacity, '0.5');
  assert.equal(foundation.AuroraMaxCapacity, '4');
  // The foundation role's Aurora rights come first, in the bootstrap stage (then the admin task
  // roles stack of every new environment).
  assert.deepEqual(
    calls
      .filter((call) => call.action === 'create-change-set')
      .slice(0, 5)
      .map((call) => call.input.StackName),
    [
      'fresh-test-templates',
      'fresh-test-bootstrap',
      'fresh-test-bootstrap-aurora',
      'fresh-test-bootstrap-task',
      'fresh-test',
    ]
  );
  assert.deepEqual(parameters('fresh-test-bootstrap-aurora'), {
    FoundationCfnServiceRoleName: 'foundation',
    FoundationStackName: 'fresh-test',
  });
  assert.equal((await readSetupJson(statePath)).stages['bootstrap-aurora'].status, 'complete');
  for (const name of ['fresh-test-bootstrap', 'fresh-test-db', 'fresh-test-workload'])
    assert.ok(!Object.keys(parameters(name)).some((key) => /Engine|Aurora/u.test(key)), name);
  assert.equal(parameters('fresh-test-db').DatabaseHost, `fresh.${region}.rds.amazonaws.com`);
});

test('new-environment runs the shared pipeline: no restore, a fresh job and serving kind', async (t) => {
  const { result, cfg, plan, planSha256, statePath, calls, parameters, templateStore } =
    await runPipeline(t, base());
  assert.equal(result.status, 'complete');
  assert.equal(result.origin, CONSOLE);
  const state = await readSetupJson(statePath);
  for (const stage of ['endpoint', 'access-bind', 'restore', 'verify', 'sp-prepare'])
    assert.equal(state.stages[stage].skipped, true, stage);
  assert.equal(state.stages.initialize.receipt.status, 'initialized');
  // One maintenance invocation (initialize), nothing restored.
  assert.equal(calls.filter((call) => call.action === 'invoke').length, 1);
  // Only the three packages and the manifest are uploaded: no fixture, backup or supplement.
  assert.deepEqual(Object.keys(state.uploads).sort(), ['idp', 'job', 'relay']);
  assert.equal(
    calls.filter((call) => call.action === 'put-object' && !templateStore.owns(call.input)).length,
    4
  );
  // Every template but the store's own is in the template store.
  assert.equal(templateStore.objects.size, Object.keys(plan.templates).length - 1);
  assert.ok(!calls.some((call) => call.action === 'put-secret-value'));

  const database = parameters('fresh-test-db');
  assert.equal(database.DeploymentKind, 'fresh_environment');
  for (const key of ['FixtureKey', 'FixtureVersionId', 'FixtureSha256', 'AuthStateTableArn'])
    assert.equal(Object.hasOwn(database, key), false, key);
  assert.equal(database.AdminDatabase, 'enabled');
  assert.equal(database.AdminDatabaseProfile, 'setup');
  assert.equal(database.JobConfigSecretArn, INPUT_SECRET);
  assert.equal(database.BrowserSpSecretArn, '');

  const bootstrap = parameters('fresh-test-bootstrap');
  assert.equal(bootstrap.IssuerHost, 'console.example.test');
  const workload = parameters('fresh-test-workload');
  assert.equal(workload.DeploymentKind, 'fresh_environment');
  assert.equal(workload.IssuerHost, 'console.example.test');
  assert.equal(workload.CertificateArn, cfg.freshEnvironment.certificateArn);

  // The manifest: canonical bytes (no newline) and pinned by hash in the workload stack.
  const manifest = await readFile(`${statePath}.assets/runtime-manifest.json`, 'utf8');
  assert.equal(
    manifest,
    '{"adminApi":{"mode":"read_only","origin":"https://console.example.test","profile":"m0_setup"},' +
      '"environmentName":"fresh-test","formatVersion":1,"kind":"fresh_environment"}'
  );
  assert.equal(workload.ManifestSha256, setupDigest(manifest));
  assert.equal(state.stages.manifest.receipt.sha256, setupDigest(manifest));

  // No setup token anywhere this tooling persists (it never invokes issue-admin-setup).
  const runbook = freshEnvironmentRunbook({
    plan,
    planSha256,
    state,
    paths: { plan: '/tmp/plan.json', state: statePath },
  });
  const persisted = [
    canonicalSetupJson(plan),
    await readFile(statePath, 'utf8'),
    JSON.stringify(runbook),
  ];
  for (const name of await readdir(`${statePath}.assets`))
    persisted.push(await readFile(join(`${statePath}.assets`, name), 'utf8'));
  for (const text of persisted) {
    assert.ok(!text.includes(TOKEN));
    assert.ok(!/"token"\s*:/u.test(text));
    assert.ok(!text.includes('issue-admin-setup"') || text === JSON.stringify(runbook));
  }
  assert.ok(!calls.some((call) => JSON.stringify(call).includes('issue-admin-setup')));
  // The low-level runbook still prints the manual command (response to the terminal only) and
  // points at the guided path, which invokes the action in memory (setup-guided.test.mjs checks
  // that its token never reaches a file, an argv or a progress line).
  const issue = runbook.steps.find((step) => JSON.stringify(step).includes('issue-admin-setup'));
  assert.ok(issue);
  assert.match(JSON.stringify(issue), /lambda/u);
  assert.match(issue.note, /setup-guided\.mjs issue-admin/u);
  assert.match(issue.note, /in memory/u);
});

test('the Control database opt-in reaches the database stack and the initialize job only', async (t) => {
  const { result, parameters, calls, plan, planSha256, statePath } = await runPipeline(t, {
    ...base(),
    controlDatabase: {},
  });
  assert.equal(result.status, 'complete');
  assert.deepEqual(plan.config.controlDatabase, { profile: 'read_only' });
  assert.equal(parameters('fresh-test-db').ControlDatabase, 'enabled');
  for (const name of ['fresh-test-bootstrap', 'fresh-test', 'fresh-test-workload'])
    assert.ok(!Object.keys(parameters(name)).some((key) => /Control/u.test(key)), name);
  // The job ran with the template's environment (the executor compares it before invoking).
  assert.equal(calls.filter((call) => call.action === 'invoke').length, 1);
  const runbook = freshEnvironmentRunbook({
    plan,
    planSha256,
    state: await readSetupJson(statePath),
    paths: { plan: '/tmp/plan.json', state: statePath },
  });
  assert.equal(runbook.steps[0].controlDatabase, 'read_only');
  // Without the opt-in the stack has no Control parameter and the runbook no Control field.
  const plain = await runPipeline(t, base());
  assert.equal(Object.hasOwn(plain.parameters('fresh-test-db'), 'ControlDatabase'), false);
  const plainRunbook = freshEnvironmentRunbook({
    plan: plain.plan,
    planSha256: plain.planSha256,
    paths: { plan: 'p', state: 's' },
  });
  assert.equal(Object.hasOwn(plainRunbook.steps[0], 'controlDatabase'), false);
});

test('the signing-key store opt-in reaches the database stack, the job and the runbook only', async (t) => {
  const { result, parameters, calls, plan, planSha256, statePath } = await runPipeline(t, {
    ...base(),
    signingKeyStore: {},
  });
  assert.equal(result.status, 'complete');
  assert.deepEqual(plan.config.signingKeyStore, {});
  assert.equal(parameters('fresh-test').KmsInterfaceEndpoint, 'enabled');
  // The bootstrap administrator creates the key stack (no parameters) right after the roles
  // stack; its key ARN then reaches the job boundary (access stage) and the database stack.
  assert.deepEqual(parameters('fresh-test-bootstrap-kms'), {});
  assert.equal(parameters('fresh-test-bootstrap').DbBootstrapSigningKeyKmsKeyArn, SIGNING_KEY_ARN);
  assert.equal(parameters('fresh-test-db').SigningKeyKmsKeyArn, SIGNING_KEY_ARN);
  const created = calls
    .filter((call) => call.action === 'create-change-set')
    .map((call) => call.input.StackName.split('/').at(-2) ?? call.input.StackName);
  assert.deepEqual(created.slice(0, 8), [
    'fresh-test-templates',
    'fresh-test-bootstrap',
    'fresh-test-bootstrap-task',
    'fresh-test-bootstrap-kms',
    'fresh-test',
    'fresh-test-bootstrap',
    'fresh-test-relay',
    'fresh-test-db',
  ]);
  const state = await readSetupJson(statePath);
  assert.equal(state.stages['bootstrap-signing-key'].status, 'complete');
  assert.deepEqual(
    Object.keys(plan.templates).sort(),
    [
      ...Object.keys(EXECUTION_TEMPLATES),
      'adminTaskRoles',
      'egressRelay',
      'signingKey',
      'templateStore',
    ].sort()
  );
  assert.equal(plan.config.stacks.signingKey.name, 'fresh-test-bootstrap-kms');
  for (const name of ['fresh-test', 'fresh-test-workload'])
    assert.ok(!Object.keys(parameters(name)).some((key) => /SigningKey/u.test(key)), name);
  // Without the public hosts the serving function does not reach KMS: no endpoint ingress right.
  for (const name of ['fresh-test-workload', 'fresh-test-bootstrap'])
    assert.ok(!Object.hasOwn(parameters(name), 'KmsEndpointSecurityGroupId'), name);
  for (const name of ['fresh-test-workload'])
    assert.ok(!Object.keys(parameters(name)).some((key) => /Kms/u.test(key)), name);
  // The job ran with the template's environment, the key ARN included (compared before invoking).
  assert.equal(calls.filter((call) => call.action === 'invoke').length, 1);
  const runbook = freshEnvironmentRunbook({
    plan,
    planSha256,
    state: await readSetupJson(statePath),
    paths: { plan: '/tmp/plan.json', state: statePath },
  });
  const steps = runbook.steps.filter((step) => /signing-keys$/u.test(step.id));
  assert.deepEqual(
    steps.map((step) => [step.id, JSON.parse(step.command[step.command.indexOf('--payload') + 1])]),
    [
      ['initialize-signing-keys', { action: 'initialize-signing-keys', tenantId: 'default' }],
      [
        'rotate-signing-keys',
        { action: 'rotate-signing-keys', tenantId: 'default', mode: 'routine' },
      ],
    ]
  );
  assert.deepEqual(
    runbook.steps.map((step) => step.step),
    runbook.steps.map((_step, index) => index + 1)
  );
  for (const step of steps)
    assert.equal(
      step.command[step.command.indexOf('--function-name') + 1],
      `arn:aws:lambda:${region}:${account}:function:job`
    );
  // Without the opt-in neither the stack nor the runbook changes.
  const plain = await runPipeline(t, base());
  for (const name of ['fresh-test-bootstrap', 'fresh-test', 'fresh-test-db', 'fresh-test-workload'])
    assert.ok(!Object.keys(plain.parameters(name)).some((key) => /SigningKey/u.test(key)), name);
  assert.equal(Object.hasOwn(plain.plan.config.stacks, 'signingKey'), false);
  assert.deepEqual(
    Object.keys(plain.plan.templates).sort(),
    [...Object.keys(EXECUTION_TEMPLATES), 'adminTaskRoles', 'egressRelay', 'templateStore'].sort()
  );
  assert.ok(!plain.calls.some((call) => call.input?.StackName === 'fresh-test-bootstrap-kms'));
  assert.equal(Object.hasOwn(plain.parameters('fresh-test'), 'KmsInterfaceEndpoint'), false);
  const plainRunbook = freshEnvironmentRunbook({
    plan: plain.plan,
    planSha256: plain.planSha256,
    paths: { plan: 'p', state: 's' },
  });
  assert.ok(!plainRunbook.steps.some((step) => /signing-keys$/u.test(step.id)));
});

test('the write combination reaches the stack and job and deploys m1_settings read_write', async (t) => {
  const { result, statePath, parameters, calls } = await runPipeline(t, {
    ...base(),
    adminDatabase: { profile: 'settings' },
    controlDatabase: {},
    adminAudit: {},
    adminApi: { enabled: true, writes: 'settings' },
  });
  assert.equal(result.status, 'complete');
  const db = parameters('fresh-test-db');
  assert.equal(db.AdminDatabaseProfile, 'settings');
  assert.equal(db.ControlDatabase, 'enabled');
  assert.equal(db.AdminAuditStore, 'enabled');
  // Hot-only configurations that provision platform maintenance roles also enable the scheduled
  // admin task (and require the adminTaskRoles stack in config validation) even without OIDC/logArchive.
  const workload = parameters('fresh-test-workload');
  assert.equal(workload.AdminTaskEnabled, 'true');
  assert.match(
    workload.AdminTaskScheduleRoleArn,
    /:role\/authrim-dr\/workload\/fresh-test-workload-admin-schedule$/u
  );
  const settingsConfig = configure({
    ...base(),
    adminDatabase: { profile: 'settings' },
    controlDatabase: {},
    adminAudit: {},
    adminApi: { enabled: true, writes: 'settings' },
  });
  const { adminTaskRoles: _omittedTaskRoles, ...stacksWithoutTask } = settingsConfig.stacks;
  assert.throws(() => normalizeExecutionConfig({ ...settingsConfig, stacks: stacksWithoutTask }), {
    code: 'aws_setup_config_invalid',
  });
  // The job ran with the template's environment, which the executor compares before invoking.
  assert.equal(calls.filter((call) => call.action === 'invoke').length, 1);
  const manifest = JSON.parse(await readFile(`${statePath}.assets/runtime-manifest.json`, 'utf8'));
  assert.deepEqual(manifest.adminApi, {
    mode: 'read_write',
    origin: CONSOLE,
    profile: 'm1_settings',
  });
  // Without the opt-in no stack carries an audit parameter.
  const plain = await runPipeline(t, base());
  assert.equal(Object.hasOwn(plain.parameters('fresh-test-db'), 'AdminAuditStore'), false);
});

test('a closed enrolment deploys m0 with the read_only Admin database grant', async (t) => {
  const { result, statePath, parameters } = await runPipeline(t, {
    ...base(),
    adminDatabase: { profile: 'read_only' },
    adminApi: { enabled: true, setupEnrolment: 'closed' },
  });
  assert.equal(result.status, 'complete');
  assert.equal(parameters('fresh-test-db').AdminDatabaseProfile, 'read_only');
  const manifest = JSON.parse(await readFile(`${statePath}.assets/runtime-manifest.json`, 'utf8'));
  assert.equal(manifest.adminApi.profile, 'm0');
});

test('the runbook prints the operator path and never a token', async (t) => {
  const { plan, planSha256, statePath } = await runPipeline(t, base());
  const state = await readSetupJson(statePath);
  const runbook = freshEnvironmentRunbook({
    plan,
    planSha256,
    state,
    paths: { plan: '/tmp/plan.json', state: statePath },
  });
  assert.equal(runbook.setupEnrolment, 'open');
  assert.deepEqual(
    runbook.steps.map((step) => step.id),
    [
      'deploy',
      'console-ingress',
      'issue-admin-setup',
      'enrol',
      'close-admin-setup',
      'redeploy-closed',
    ]
  );
  assert.equal(runbook.steps[1].adminApiDomainName, `d-abc123.execute-api.${region}.amazonaws.com`);
  const issue = runbook.steps[2].command;
  assert.equal(issue.at(-1), '/dev/stdout');
  assert.ok(issue.includes(`arn:aws:lambda:${region}:${account}:function:job`));
  assert.ok(issue.includes('operator'));
  assert.deepEqual(JSON.parse(issue[issue.indexOf('--payload') + 1]), {
    action: 'issue-admin-setup',
    email: '<first-admin-email>',
  });
  assert.equal(issue[issue.indexOf('--log-type') + 1], 'None');
  const close = runbook.steps[4].command;
  assert.deepEqual(JSON.parse(close[close.indexOf('--payload') + 1]), {
    action: 'close-admin-setup',
  });
  assert.equal(runbook.steps[5].status, 'unsupported');
  // Before any deployment the ARNs are placeholders; a changed plan or another mode is refused.
  const early = freshEnvironmentRunbook({
    plan,
    planSha256,
    state: undefined,
    paths: { plan: '/tmp/plan.json', state: statePath },
  });
  assert.ok(early.steps[2].command.includes('<database stage output JobFunctionArn>'));
  assert.throws(
    () =>
      freshEnvironmentRunbook({
        plan: { ...plan, extra: true },
        planSha256,
        paths: { plan: 'p', state: 's' },
      }),
    { code: 'aws_setup_plan_digest_mismatch' }
  );
  const other = { ...plan, config: { ...plan.config, mode: 'existing-issuer' } };
  assert.throws(
    () =>
      freshEnvironmentRunbook({
        plan: other,
        planSha256: setupDigest(canonicalSetupJson(other)),
        paths: { plan: 'p', state: 's' },
      }),
    { code: 'aws_setup_runbook_mode_unsupported' }
  );
  assert.throws(
    () =>
      freshEnvironmentRunbook({
        plan,
        planSha256,
        state: { ...state, planSha256: 'c'.repeat(64) },
        paths: { plan: 'p', state: 's' },
      }),
    { code: 'aws_setup_state_plan_mismatch' }
  );
  // A closed plan has no issue/enrol/close steps.
  const closedConfig = configure({
    ...base(),
    adminDatabase: { profile: 'read_only' },
    adminApi: { enabled: true, setupEnrolment: 'closed' },
  });
  const closedPlan = { ...plan, config: closedConfig };
  const closed = freshEnvironmentRunbook({
    plan: closedPlan,
    planSha256: setupDigest(canonicalSetupJson(closedPlan)),
    paths: { plan: 'p', state: 's' },
  });
  assert.deepEqual(
    closed.steps.map((step) => step.id),
    ['deploy', 'console-ingress']
  );
});

test('the console origin must be servable by the generated ingress: no explicit port', () => {
  const withOrigin = (baseUrl) => ({
    ...base(),
    ui: { login: { mode: 'disabled' }, admin: { mode: 'external', baseUrl } },
  });
  for (const baseUrl of [
    'https://console.example.test:8443',
    'https://console.example.test:444',
    'https://console.example.test:80',
  ])
    assert.throws(() => configure(withOrigin(baseUrl)), {
      code: 'aws_setup_admin_api_origin_port_unsupported',
    });
  // Path, query, userinfo, a trailing slash, an explicit :443 and plain HTTP are not origins.
  for (const baseUrl of [
    'https://console.example.test/admin',
    'https://console.example.test/?x=1',
    'https://user@console.example.test',
    'https://console.example.test/',
    'https://console.example.test:443',
    'http://console.example.test',
  ])
    assert.throws(() => configure(withOrigin(baseUrl)), { code: 'aws_setup_ui_invalid' });
  // The same rule holds for the Admin API of a restored deployment (it is the same function).
  const rehearsal = {
    ...base(),
    mode: 'browser-rehearsal',
    role: 'secondary',
    adminDatabase: {},
    adminApi: { enabled: true },
    ui: {
      login: { mode: 'disabled' },
      admin: { mode: 'external', baseUrl: 'https://console.example.test:8443' },
    },
  };
  delete rehearsal.freshEnvironment;
  assert.throws(() => configure(rehearsal), {
    code: 'aws_setup_admin_api_origin_port_unsupported',
  });
  // Without the Admin API switch an external console on a port is accepted, as before.
  const { adminApi: _a, adminDatabase: _d, ...noSwitch } = rehearsal;
  assert.equal(configure(noSwitch).ui.admin.baseUrl, 'https://console.example.test:8443');
});
