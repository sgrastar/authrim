import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AwsSetupError, createAwsSetupCli } from './setup-aws-cli.mjs';
import {
  assertSetupIdentity,
  executeSetupStack,
  STACK_RETRY_LIMIT,
  validateSetupChanges,
} from './setup-cloudformation.mjs';
import {
  canonicalSetupJson,
  lockSetupState,
  readSetupFile,
  readSetupJson,
  setupDigest,
  writeSetupState,
} from './setup-execution-state.mjs';
import {
  EXECUTION_TEMPLATES,
  executionTemplates,
  normalizeExecutionConfig,
  verifyExecutionPlan,
} from './setup-execution-plan.mjs';
import { executeAwsSetup, executeSetupMaintenance } from './setup-executor.mjs';
import { uploadExecutionObject } from './setup-artifacts.mjs';
import { templateUrl } from './setup-template-store.mjs';
import { readExecutionBuildPins } from './setup-build.mjs';
import { createFakeTemplateStore } from './setup-template-store.test-fake.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const account = '123456789012';
const region = 'ap-northeast-1';
const hash = 'a'.repeat(64);
const uuid = '11111111-1111-4111-8111-111111111111';
const rowCounts = Object.fromEntries(
  [
    'core.identity_accounts',
    'core.passkeys',
    'core.external_identity_providers',
    'pii.account_pii_records',
    'state.authrim_aws_account_auth_state',
    'state.authrim_aws_passkey_counters',
    'state.authrim_aws_saml_persistent_nameids',
    'state.authrim_aws_restore_activations',
  ].map((key) => [key, 1])
);
async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), 'authrim-setup-executor-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
function config(directory) {
  return {
    formatVersion: 1,
    backend: 'aws',
    role: 'secondary',
    mode: 'browser-rehearsal',
    target: { accountId: account, region },
    identities: {
      bootstrap: { profile: 'bootstrap', principalArn: `arn:aws:iam::${account}:user/operator` },
      operator: {
        profile: 'operator',
        principalArn: `arn:aws:iam::${account}:role/authrim-dr/operator/example-bootstrap-operator`,
      },
    },
    stacks: Object.fromEntries(
      ['templateStore', 'bootstrap', 'foundation', 'access', 'database', 'workload'].map((key) => [
        key,
        {
          name: key === 'templateStore' ? 'example-foundation-templates' : `example-${key}`,
          disposition: 'create',
          parameters:
            key === 'bootstrap'
              ? {
                  OperatorPrincipalArn: `arn:aws:iam::${account}:user/operator`,
                  OperatorPrincipalMode: 'iam-user',
                }
              : {},
        },
      ])
    ),
    assets: { prefix: 'synthetic/setup/', caBundlePath: join(directory, 'ca.pem') },
    fixture: { directory: join(directory, 'fixture'), generate: true },
    databasePrefix: 'authrim_dr_browser',
  };
}

test('config separates backend from role and rejects credentials, foreign accounts, reuse without pins', async (t) => {
  const value = config(await temporary(t));
  assert.equal(normalizeExecutionConfig(value).role, 'secondary');
  for (const edit of [
    (x) => {
      x.secretAccessKey = 'must-never-be-accepted';
    },
    (x) => {
      x.identities.operator.principalArn = x.identities.operator.principalArn.replace(
        account,
        '999999999999'
      );
    },
    (x) => {
      x.stacks.foundation.disposition = 'reuse';
    },
    (x) => {
      x.stacks.workload.parameters.Password = 'secret';
    },
    (x) => {
      x.mode = 'production';
    },
    (x) => {
      x.stacks.bootstrap.parameters = {};
    },
    (x) => {
      x.stacks.bootstrap.parameters.OperatorPrincipalMode = 'federated-role';
    },
  ]) {
    const changed = structuredClone(value);
    edit(changed);
    assert.throws(() => normalizeExecutionConfig(changed), /config_invalid/u);
  }
  await assert.rejects(verifyExecutionPlan({}, hash, root), /plan_digest_mismatch/u);
});

test('CLI uses fixed argv, one attempt and redacts untrusted AWS stderr', async () => {
  const calls = [];
  const aws = createAwsSetupCli(
    { region, profile: 'operator' },
    {
      runProcess: async (...args) => {
        // The CLI history setting (read before secret-bearing operations): unset.
        if (args[1][0] === 'configure') return { exitCode: 1, stdout: '' };
        calls.push(args);
        return { exitCode: 0, stdout: '{}' };
      },
    }
  );
  await aws('cloudformation', 'create-change-set', { TemplateBody: 'Resources: {}' });
  assert.equal(calls[0][0], 'aws');
  assert.equal(calls[0][2].shell, false);
  assert.equal(calls[0][2].env.AWS_MAX_ATTEMPTS, '1');
  assert.equal(calls[0][2].env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS, 'true');
  await assert.rejects(aws('cloudformation', 'delete-stack', {}), /operation_invalid/u);
  await assert.rejects(
    aws('secretsmanager', 'put-secret-value', { SecretString: 'secret' }),
    /operation_invalid/u
  );
  const denied = createAwsSetupCli(
    { region, profile: 'operator' },
    { runProcess: async () => ({ exitCode: 1, stderr: 'AccessDenied password=do-not-print' }) }
  );
  await assert.rejects(
    denied('sts', 'get-caller-identity'),
    (error) => error.code === 'aws_setup_access_denied' && !String(error).includes('do-not-print')
  );
});

test('CLI distinguishes cache access denial from expired login without exposing diagnostics', async () => {
  for (const [stderr, expected] of [
    [
      "[Errno 1] Operation not permitted: '/Users/DO_NOT_PRINT/.aws/login/cache/token.json'",
      'aws_setup_credential_cache_access_denied',
    ],
    [
      "Failed to refresh token: EACCES: permission denied, open '/Users/DO_NOT_PRINT/.aws/login/cache/token.json'. Please re-authenticate using aws login",
      'aws_setup_credential_cache_access_denied',
    ],
    [
      "PermissionError: [Errno 13] Permission denied: 'C:\\Users\\DO_NOT_PRINT\\.aws\\sso\\cache\\token.json'",
      'aws_setup_credential_cache_access_denied',
    ],
    ['ExpiredToken: DO_NOT_PRINT', 'aws_setup_login_required'],
    ['Your session has expired. Please reauthenticate. DO_NOT_PRINT', 'aws_setup_login_required'],
    [
      'The login session associated with this profile has expired. Please run aws login. DO_NOT_PRINT',
      'aws_setup_login_required',
    ],
    ['Please run \"aws login\" to authenticate. DO_NOT_PRINT', 'aws_setup_login_required'],
    ['AccessDenied: DO_NOT_PRINT', 'aws_setup_access_denied'],
    ["[Errno 13] Permission denied: '/tmp/DO_NOT_PRINT'", 'aws_setup_request_failed'],
  ]) {
    const client = createAwsSetupCli(
      { region, profile: 'operator' },
      { runProcess: async () => ({ exitCode: 255, stderr }), sleep: async () => {} }
    );
    await assert.rejects(client('sts', 'get-caller-identity'), (error) => {
      assert.equal(error.code, expected);
      assert.equal(error.ambiguous, false);
      assert.doesNotMatch(String(error), /DO_NOT_PRINT|token\.json/u);
      return true;
    });
  }
});

test('Lambda invoke uses supported CLI options and preserves file payload and positional output', async () => {
  const calls = [];
  const aws = createAwsSetupCli(
    { region, profile: 'operator' },
    {
      runProcess: async (...args) => {
        // The CLI history setting (read before secret-bearing operations): unset.
        if (args[1][0] === 'configure') return { exitCode: 1, stdout: '' };
        calls.push(args);
        return { exitCode: 0, stdout: '{"StatusCode":204}' };
      },
    }
  );
  const functionArn = `arn:aws:lambda:${region}:${account}:function:maintenance`;
  const files = {
    payload: '/private/fixture directory/request.json',
    response: '/private/output.json',
  };
  for (const invocationType of ['RequestResponse', 'DryRun']) {
    await aws(
      'lambda',
      'invoke',
      { FunctionName: functionArn, InvocationType: invocationType, LogType: 'None' },
      files
    );
    const [binary, args, options] = calls.at(-1);
    assert.equal(binary, 'aws');
    assert.deepEqual(args.slice(0, 8), [
      'lambda',
      'invoke',
      '--function-name',
      functionArn,
      '--invocation-type',
      invocationType,
      '--log-type',
      'None',
    ]);
    assert.equal(args.includes('--cli-input-json'), false);
    assert.equal(args[args.indexOf('--payload') + 1], `fileb://${files.payload}`);
    assert.equal(args.at(-1), files.response);
    assert.equal(args[args.indexOf('--cli-read-timeout') + 1], '910');
    assert.equal(options.timeout, 930_000);
    assert.equal(options.shell, false);
    assert.equal(options.env.AWS_MAX_ATTEMPTS, '1');
  }
  const before = calls.length;
  for (const input of [
    {},
    { FunctionName: '--endpoint-url' },
    { FunctionName: functionArn, InvocationType: 'unrecognized' },
    { FunctionName: functionArn, LogType: false },
    { FunctionName: functionArn, ClientContext: 'unexpected-input' },
    { FunctionName: functionArn, Qualifier: 'unexpected-version' },
    { FunctionName: functionArn, Payload: 'must-stay-in-file' },
  ])
    await assert.rejects(aws('lambda', 'invoke', input, files), /operation_invalid/u);
  assert.equal(calls.length, before);
});

test('state is private, exclusive and rejects symlink reads', async (t) => {
  const directory = await temporary(t);
  const path = join(directory, 'state.json');
  await writeSetupState(path, { status: 'pending' });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const release = await lockSetupState(path);
  await assert.rejects(lockSetupState(path), /locked/u);
  await release();
  await symlink(path, join(directory, 'link'));
  await assert.rejects(readSetupFile(join(directory, 'link')), /file_invalid/u);
});

test('a dead lock requires review and is never unlinked by competing resumptions', async (t) => {
  const directory = await temporary(t);
  const path = join(directory, 'state.json');
  const { hostname } = await import('node:os');
  await writeSetupState(`${path}.lock`, { pid: 2147483647, host: hostname(), token: uuid });
  const results = await Promise.allSettled([lockSetupState(path), lockSetupState(path)]);
  assert.ok(
    results.every(
      (result) =>
        result.status === 'rejected' &&
        result.reason.code === 'aws_setup_stale_lock_requires_review'
    )
  );
  assert.equal((await readSetupJson(`${path}.lock`)).token, uuid);
});

test('effective build pins include shared dist inputs rather than trusting source hashes alone', async (t) => {
  const directory = await temporary(t);
  const runtime = join(directory, 'packages/ar-runtime-aws/dist');
  const shared = join(directory, 'packages/shared/dist');
  await mkdir(runtime, { recursive: true });
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, 'index.js'), 'export const value = 1;');
  const outputs = {};
  for (const name of [
    'index',
    'restore-cli',
    'collector-cli',
    'lambda',
    'lambda-api',
    'db-bootstrap',
    'synthetic-backup-cli',
    'browser-sp',
    'egress-relay',
  ]) {
    outputs[`dist/${name}.mjs`] = {};
    await writeFile(join(runtime, `${name}.mjs`), 'export {};');
  }
  await writeFile(
    join(runtime, 'metafile.json'),
    JSON.stringify({ inputs: { '../shared/dist/index.js': {} }, outputs })
  );
  const before = await readExecutionBuildPins(directory);
  await writeFile(join(shared, 'index.js'), 'export const value = 2;');
  const after = await readExecutionBuildPins(directory);
  assert.equal(before.inputs[0].path, 'packages/shared/dist/index.js');
  assert.notEqual(before.inputs[0].sha256, after.inputs[0].sha256);
  assert.deepEqual(before.outputs, after.outputs);
});

test('principal verification checks account, exact role ARN and role unique ID', async () => {
  const expected = { principalArn: `arn:aws:iam::${account}:role/path/operator` };
  const responses = {
    identity: {
      Account: account,
      Arn: `arn:aws:sts::${account}:assumed-role/operator/session`,
      UserId: 'AROATEST:session',
    },
    role: { Role: { Arn: expected.principalArn, RoleId: 'AROATEST' } },
  };
  const aws = async (service) => (service === 'sts' ? responses.identity : responses.role);
  await assertSetupIdentity(aws, expected, { accountId: account });
  responses.identity.UserId = 'AROAFORGED:session';
  await assert.rejects(
    assertSetupIdentity(aws, expected, { accountId: account }),
    /principal_mismatch/u
  );
});

const body =
  'AWSTemplateFormatVersion: "2010-09-09"\nResources:\n  Function:\n    Type: AWS::Lambda::Function\nOutputs:\n  FunctionArn:\n    Value: example\n';
const addition = {
  Type: 'Resource',
  ResourceChange: {
    LogicalResourceId: 'Function',
    ResourceType: 'AWS::Lambda::Function',
    Action: 'Add',
  },
};
// Where every direct executeSetupStack call below says the template is stored.
const templateSource = {
  bucket: 'example-tmpl',
  region,
  key: `templates/${setupDigest(body)}/example.yaml`,
  versionId: 'version/1',
  sha256: setupDigest(body),
};
test('change review rejects resource deletion, replacement and unknown resources', () => {
  validateSetupChanges([addition], body);
  for (const patch of [
    { Action: 'Remove' },
    { Action: 'Modify', Replacement: 'True' },
    { Action: 'Modify', Replacement: 'Conditional' },
    { LogicalResourceId: 'Other' },
  ])
    assert.throws(
      () =>
        validateSetupChanges(
          [{ ...addition, ResourceChange: { ...addition.ResourceChange, ...patch } }],
          body
        ),
      /destructive_or_unknown_change/u
    );
});

test('lost create response adopts the same change set; failed stacks never auto rollback', async () => {
  const state = { operationId: uuid, stages: {} };
  let change;
  let stack;
  let createCount = 0;
  let executeCount = 0;
  const aws = async (_service, action, input) => {
    if (action === 'describe-stacks') {
      if (!stack) throw new AwsSetupError('aws_setup_not_found');
      return { Stacks: [stack] };
    }
    if (action === 'describe-change-set') {
      if (!change) throw new AwsSetupError('aws_setup_not_found');
      return change;
    }
    if (action === 'create-change-set') {
      createCount += 1;
      stack = { StackId: 'stack-id', StackStatus: 'REVIEW_IN_PROGRESS' };
      change = {
        ...input,
        StackId: 'stack-id',
        ChangeSetId: 'change-id',
        Status: 'CREATE_COMPLETE',
        ExecutionStatus: 'AVAILABLE',
        Changes: [addition],
      };
      throw new AwsSetupError('aws_setup_request_failed', { ambiguous: true });
    }
    if (action === 'get-template') return { TemplateBody: body };
    if (action === 'validate-template') return {};
    if (action === 'execute-change-set') {
      executeCount += 1;
      change.ExecutionStatus = 'EXECUTE_COMPLETE';
      stack.StackStatus = 'CREATE_FAILED';
      return {};
    }
    // The template's own failure: never sent again.
    if (action === 'list-stack-resources')
      return {
        StackResourceSummaries: [
          {
            LogicalResourceId: 'Function',
            ResourceStatus: 'CREATE_FAILED',
            ResourceStatusReason:
              'Resource handler returned message: "The role cannot be assumed" (HandlerErrorCode: InvalidRequest)',
          },
        ],
      };
    throw new Error(`unexpected ${action}`);
  };
  const run = () =>
    executeSetupStack({
      aws,
      state,
      stage: 'workload',
      save: async () => {},
      spec: { name: 'example-workload', disposition: 'create' },
      body,
      templateSource,
      parameters: {},
    });
  await assert.rejects(run(), /request_failed/u);
  assert.equal((await run()).status, 'inProgress');
  await assert.rejects(run(), /stack_failed_requires_review/u);
  assert.equal(createCount, 1);
  assert.equal(executeCount, 1);
});

test('resource types: sent with the change set only when given, and checked', async () => {
  const sent = [];
  const aws = async (_service, action, input) => {
    if (action === 'describe-stacks' || action === 'describe-change-set')
      throw new AwsSetupError('aws_setup_not_found');
    if (action === 'validate-template') return {};
    if (action === 'create-change-set') {
      sent.push(input);
      return { StackId: 'stack-id', Id: 'change-id' };
    }
    throw new Error(`unexpected ${action}`);
  };
  const run = (stage, resourceTypes) =>
    executeSetupStack({
      aws,
      state: { operationId: uuid, stages: {} },
      stage,
      save: async () => {},
      spec: { name: `example-${stage}`, disposition: 'create' },
      body,
      templateSource,
      parameters: {},
      resourceTypes,
    });
  await run('workload');
  await run('console', ['AWS::S3::Bucket']);
  // CloudFormation accepts only one of Capabilities and ResourceTypes.
  assert.equal(Object.hasOwn(sent[0], 'ResourceTypes'), false);
  assert.deepEqual(sent[0].Capabilities, ['CAPABILITY_NAMED_IAM']);
  assert.deepEqual(sent[1].ResourceTypes, ['AWS::S3::Bucket']);
  assert.equal(Object.hasOwn(sent[1], 'Capabilities'), false);
  // Sent without a capability, an IAM type could never be created: refused up front.
  for (const invalid of [[], ['Custom::X'], 'AWS::S3::Bucket', [1], ['AWS::IAM::Role']])
    await assert.rejects(run('console', invalid), /stage_inputs_invalid/u);
  assert.equal(sent.length, 2);
});

test('a refusal AWS gave before running the execution can be resent, an unknown outcome cannot', async () => {
  const state = { operationId: uuid, stages: {} };
  let change;
  let stack;
  let executeCount = 0;
  let refusal;
  const aws = async (_service, action, input) => {
    if (action === 'describe-stacks') {
      if (!stack) throw new AwsSetupError('aws_setup_not_found');
      return { Stacks: [stack] };
    }
    if (action === 'describe-change-set') {
      if (!change) throw new AwsSetupError('aws_setup_not_found');
      return change;
    }
    if (action === 'create-change-set') {
      stack = { StackId: 'stack-id', StackStatus: 'REVIEW_IN_PROGRESS' };
      change = {
        ...input,
        StackId: 'stack-id',
        ChangeSetId: 'change-id',
        Status: 'CREATE_COMPLETE',
        ExecutionStatus: 'AVAILABLE',
        Changes: [addition],
      };
      return { StackId: 'stack-id', Id: 'change-id' };
    }
    if (action === 'get-template') return { TemplateBody: body };
    if (action === 'validate-template') return {};
    if (action === 'execute-change-set') {
      executeCount += 1;
      if (refusal) throw refusal;
      change.ExecutionStatus = 'EXECUTE_IN_PROGRESS';
      stack.StackStatus = 'CREATE_IN_PROGRESS';
      return {};
    }
    throw new Error(`unexpected ${action}`);
  };
  const run = () =>
    executeSetupStack({
      aws,
      state,
      stage: 'workload',
      save: async () => {},
      spec: { name: 'example-workload', disposition: 'create' },
      body,
      templateSource,
      parameters: {},
    });
  assert.equal((await run()).status, 'inProgress');
  // The login expired, or the role was refused: AWS ran nothing, so the next resume sends it again.
  refusal = new AwsSetupError('aws_setup_login_required');
  await assert.rejects(run(), /login_required/u);
  refusal = new AwsSetupError('aws_setup_access_denied');
  await assert.rejects(run(), /access_denied/u);
  assert.equal(executeCount, 2);
  refusal = undefined;
  assert.equal((await run()).status, 'inProgress');
  assert.equal(executeCount, 3);
  // Once an execution was sent with an unknown outcome, it is only inspected, never resent.
  assert.equal((await run()).status, 'inProgress');
  assert.equal(executeCount, 3);
});

test('an execution whose outcome is unknown is not resent after the request failed', async () => {
  const state = { operationId: uuid, stages: {} };
  let change;
  let stack;
  let executeCount = 0;
  const aws = async (_service, action, input) => {
    if (action === 'describe-stacks') {
      if (!stack) throw new AwsSetupError('aws_setup_not_found');
      return { Stacks: [stack] };
    }
    if (action === 'describe-change-set') {
      if (!change) throw new AwsSetupError('aws_setup_not_found');
      return change;
    }
    if (action === 'create-change-set') {
      stack = { StackId: 'stack-id', StackStatus: 'REVIEW_IN_PROGRESS' };
      change = {
        ...input,
        StackId: 'stack-id',
        ChangeSetId: 'change-id',
        Status: 'CREATE_COMPLETE',
        ExecutionStatus: 'AVAILABLE',
        Changes: [addition],
      };
      return { StackId: 'stack-id', Id: 'change-id' };
    }
    if (action === 'get-template') return { TemplateBody: body };
    if (action === 'validate-template') return {};
    if (action === 'execute-change-set') {
      executeCount += 1;
      throw new AwsSetupError('aws_setup_request_failed', { ambiguous: true });
    }
    throw new Error(`unexpected ${action}`);
  };
  const run = () =>
    executeSetupStack({
      aws,
      state,
      stage: 'workload',
      save: async () => {},
      spec: { name: 'example-workload', disposition: 'create' },
      body,
      templateSource,
      parameters: {},
    });
  assert.equal((await run()).status, 'inProgress');
  await assert.rejects(run(), /request_failed/u);
  assert.equal((await run()).status, 'inProgress');
  assert.equal(executeCount, 1);
});

test('stack resume uses the saved change-set ARN and never resends a stale AVAILABLE execution', async () => {
  const state = { operationId: uuid, stages: {} };
  const lookups = [];
  let change;
  let stack;
  let createCount = 0;
  let executeCount = 0;
  const aws = async (_service, action, input) => {
    if (action === 'describe-stacks') {
      if (!stack) throw new AwsSetupError('aws_setup_not_found');
      return { Stacks: [stack] };
    }
    if (action === 'describe-change-set') {
      lookups.push(input.ChangeSetName);
      // The service can stop resolving the name while the returned ARN still works.
      if (!change || input.ChangeSetName !== change.ChangeSetId)
        throw new AwsSetupError('aws_setup_not_found');
      return change;
    }
    if (action === 'create-change-set') {
      createCount += 1;
      stack = { StackId: 'stack-id', StackStatus: 'REVIEW_IN_PROGRESS' };
      change = {
        ...input,
        StackId: 'stack-id',
        ChangeSetId: 'change-arn',
        Status: 'CREATE_COMPLETE',
        ExecutionStatus: 'AVAILABLE',
        Changes: [addition],
      };
      return { StackId: stack.StackId, Id: change.ChangeSetId };
    }
    if (action === 'get-template') return { TemplateBody: body };
    if (action === 'validate-template') return {};
    if (action === 'execute-change-set') {
      executeCount += 1;
      assert.equal(state.stages.workload.status, 'executing');
      assert.equal(input.ChangeSetName, 'change-arn');
      stack.StackStatus = 'CREATE_IN_PROGRESS';
      // Execute can be accepted while DescribeChangeSet still reports AVAILABLE.
      throw new AwsSetupError('aws_setup_request_failed', { ambiguous: true });
    }
    throw new Error(`unexpected ${action}`);
  };
  const run = () =>
    executeSetupStack({
      aws,
      state,
      stage: 'workload',
      save: async () => {},
      spec: { name: 'example-workload', disposition: 'create' },
      body,
      templateSource,
      parameters: {},
    });
  assert.equal((await run()).status, 'inProgress');
  const name = state.stages.workload.changeSetName;
  assert.deepEqual(lookups, [name]);
  await assert.rejects(run(), /request_failed/u);
  assert.equal((await run()).status, 'inProgress');
  assert.equal(executeCount, 1);
  assert.equal(state.stages.workload.status, 'executing');
  change.ExecutionStatus = 'EXECUTE_COMPLETE';
  stack.StackStatus = 'CREATE_COMPLETE';
  assert.equal((await run()).status, 'complete');
  assert.deepEqual(lookups, [name, 'change-arn', 'change-arn', 'change-arn']);
  assert.equal(createCount, 1);
  assert.equal(executeCount, 1);
});

test('stack resume rejects a response for a different recorded change-set ARN', async () => {
  const state = { operationId: uuid, stages: {} };
  let change;
  let executeCount = 0;
  const aws = async (_service, action, input) => {
    if (action === 'describe-stacks') {
      if (!change) throw new AwsSetupError('aws_setup_not_found');
      return { Stacks: [{ StackId: 'stack-id', StackStatus: 'REVIEW_IN_PROGRESS' }] };
    }
    if (action === 'describe-change-set') {
      if (!change) throw new AwsSetupError('aws_setup_not_found');
      assert.equal(input.ChangeSetName, 'saved-change-arn');
      return change;
    }
    if (action === 'validate-template') return {};
    if (action === 'create-change-set') {
      change = {
        ...input,
        StackId: 'stack-id',
        ChangeSetId: 'different-change-arn',
        Status: 'CREATE_COMPLETE',
        ExecutionStatus: 'AVAILABLE',
        Changes: [addition],
      };
      return { StackId: 'stack-id', Id: 'saved-change-arn' };
    }
    if (action === 'execute-change-set') executeCount += 1;
    throw new Error(`unexpected ${action}`);
  };
  const run = () =>
    executeSetupStack({
      aws,
      state,
      stage: 'workload',
      save: async () => {},
      spec: { name: 'example-workload', disposition: 'create' },
      body,
      templateSource,
      parameters: {},
    });
  assert.equal((await run()).status, 'inProgress');
  await assert.rejects(run(), /change_set_identity_mismatch/u);
  assert.equal(executeCount, 0);
  assert.equal(state.stages.workload.changeSetId, 'saved-change-arn');
});

test('S3 upload recovers lost response only with exact size/checksum and a version', async (t) => {
  const path = join(await temporary(t), 'artifact.zip');
  await writeFile(path, 'pinned');
  const sha256 = setupDigest('pinned');
  let heads = 0;
  const aws = async (_service, action) => {
    if (action === 'put-object')
      throw new AwsSetupError('aws_setup_request_failed', { ambiguous: true });
    heads += 1;
    return {
      ContentLength: 6,
      ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'),
      VersionId: 'version-1',
    };
  };
  const receipt = await uploadExecutionObject({
    aws,
    bucket: 'assets',
    owner: account,
    prefix: 'run/',
    path,
    expectedSha256: sha256,
  });
  assert.equal(heads, 1);
  assert.equal(receipt.versionId, 'version-1');
  await assert.rejects(
    uploadExecutionObject({
      aws,
      bucket: 'assets',
      owner: account,
      prefix: 'run/',
      path,
      expectedSha256: hash,
    }),
    /artifact_changed/u
  );
});

function evidence(origin, restoreId) {
  return {
    formatVersion: 1,
    restoreId,
    activatedAtMs: 1000,
    coreTargetId: uuid,
    piiTargetId: uuid.replace(/^1/u, '2'),
    coreReceiptSha256: hash,
    piiReceiptSha256: hash,
    stateReceiptSha256: hash,
    configurationSha256: hash,
    tenantId: 'tenant-a',
    issuer: origin,
    bundleId: 'a'.repeat(32),
    snapshotId: 'snapshot',
    inventoryDigestSha256: hash,
    boundaryUnixMs: 900,
    backupReceiptSha256: hash,
    supplementFileSha256: hash,
    maxSnapshotAgeMs: 3600000,
  };
}
test('lost restore response resumes with inspection, never a second restore', async (t) => {
  const directory = await temporary(t);
  const calls = [];
  const expected = { initializationId: uuid, restoreId: uuid, origin: 'https://id.example.test' };
  const state = { stages: {} };
  const artifact = { sha256: hash };
  const aws = async (_service, action, _input, files) => {
    if (action === 'get-function-configuration')
      return {
        FunctionArn: 'function',
        State: 'Active',
        LastUpdateStatus: 'Successful',
        CodeSha256: Buffer.from(hash, 'hex').toString('base64'),
        Environment: { Variables: {} },
      };
    const event = JSON.parse(await readFile(files.payload));
    calls.push(event.action);
    if (event.action === 'restore')
      throw new AwsSetupError('aws_setup_request_failed', { ambiguous: true });
    await writeFile(
      files.response,
      JSON.stringify({
        status: 'verified',
        evidence: evidence(expected.origin, uuid),
        runtimeSecretVersionId: uuid,
        readinessStatus: 200,
        coldReloadVerified: true,
        rowCounts,
      })
    );
    return { StatusCode: 200 };
  };
  const run = () =>
    executeSetupMaintenance({
      aws,
      state,
      stage: 'restore',
      save: async () => {},
      directory,
      functionArn: 'function',
      configuration: {},
      artifact,
      expected,
    });
  await assert.rejects(run(), /request_failed/u);
  assert.equal((await run()).status, 'verified');
  assert.deepEqual(calls, ['restore', 'inspect-restore']);
  assert.equal(state.stages.restore.recoveredByInspection, true);
});

for (const [authBackend, adminProfile, adminConsole, engine] of [
  ['legacy-postgresql'],
  ['postgresql'],
  ['dynamodb'],
  ['postgresql', 'read_only'],
  ['postgresql', 'read_write'],
  ['postgresql', 'setup'],
  // console: the external admin console without the Admin API switch; api: with it.
  ['postgresql', 'read_only', 'console'],
  ['postgresql', 'read_only', 'api'],
  ['postgresql', 'read_only', 'conflict'],
  // The engine is a foundation parameter only: everything downstream reads the same outputs.
  ['postgresql', 'read_only', undefined, 'aurora-postgresql'],
])
  test(`actual fixed stage pipeline with ${authBackend} auth state${adminProfile ? ` and ${adminProfile} Admin database` : ''}${adminConsole ? ` (${adminConsole} admin console)` : ''}${engine ? ` on ${engine}` : ''} resumes without duplicate writes`, async (t) => {
    const directory = await temporary(t);
    const cfg = config(directory);
    const auroraParameters = {
      DatabaseEngine: 'aurora-postgresql',
      AuroraMinCapacity: '0',
      AuroraMaxCapacity: '2',
    };
    if (engine) {
      Object.assign(cfg.stacks.foundation.parameters, auroraParameters);
      cfg.stacks.auroraRoles = { name: 'example-auroraRoles', disposition: 'create' };
    }
    if (authBackend !== 'legacy-postgresql') cfg.authState = { backend: authBackend };
    if (adminProfile) cfg.adminDatabase = { profile: adminProfile };
    const consoleOrigin =
      adminConsole === 'conflict'
        ? `https://abcdefghij.execute-api.${region}.amazonaws.com`
        : 'https://console.example.test';
    if (adminConsole) {
      cfg.components = { loginUi: false, adminUi: false };
      cfg.ui = { login: { mode: 'disabled' }, admin: { mode: 'external', baseUrl: consoleOrigin } };
    }
    if (adminConsole === 'api' || adminConsole === 'conflict') cfg.adminApi = { enabled: true };
    if (authBackend === 'dynamodb')
      cfg.stacks.foundation.parameters.DynamoDbGatewayPrefixListId = 'pl-87654321';
    const templates = {};
    for (const [id, file] of Object.entries(executionTemplates(cfg))) {
      const bytes = await readFile(join(root, 'packages/ar-runtime-aws/deploy', file));
      templates[id] = { file, sha256: setupDigest(bytes), bytes: bytes.length };
    }
    const plan = { config: cfg, templates };
    const statePath = join(directory, 'state.json');
    const stacks = new Map();
    const changes = new Map();
    const objects = new Map();
    const calls = [];
    const origin = `https://abcdefghij.execute-api.${region}.amazonaws.com`;
    const role = (name) => `arn:aws:iam::${account}:role/authrim-dr/${name}`;
    const secret = (name) => `arn:aws:secretsmanager:${region}:${account}:secret:${name}-abcdef`;
    const templateStore = createFakeTemplateStore({ name: 'example-foundation', account, region });
    const outputValues = {
      templateStore: templateStore.outputs,
      bootstrap: {
        OperatorRoleArn: cfg.identities.operator.principalArn,
        FoundationCfnServiceRoleArn: role('foundation'),
        WorkloadCfnServiceRoleArn: role('workload'),
        RuntimePermissionsBoundaryArn: role('boundary'),
      },
      auroraRoles: {
        FoundationAuroraPolicyArn: `arn:aws:iam::${account}:policy/authrim-dr/cfn/example-auroraRoles`,
      },
      foundation: {
        ...(authBackend === 'dynamodb'
          ? {
              AuthStateTableArn: `arn:aws:dynamodb:${region}:${account}:table/example-foundation-auth-state`,
              DynamoDbGatewayPrefixListId: 'pl-87654321',
            }
          : {}),
        AssetsBucketName: 'example-assets',
        VpcId: 'vpc-123',
        PrivateSubnetIds: 'subnet-a,subnet-b',
        BootstrapSecurityGroupId: 'sg-123',
        DatabaseEndpointAddress: engine
          ? `example-aurora.cluster-abc123.${region}.rds.amazonaws.com`
          : `example.${region}.rds.amazonaws.com`,
        DatabaseMasterSecretArn: engine
          ? `arn:aws:secretsmanager:${region}:${account}:secret:rds!cluster-1111-abcdef`
          : secret('master'),
      },
      access: {
        BrowserCfnServiceRoleArn: role('browser'),
        DbBootstrapCfnServiceRoleArn: role('job'),
        BrowserIdpPermissionsBoundaryArn: role('idp-boundary'),
        BrowserSpPermissionsBoundaryArn: role('sp-boundary'),
        DbBootstrapPermissionsBoundaryArn: role('job-boundary'),
        BrowserInputSecretArn: secret('input'),
        BrowserSpSecretArn: secret('sp'),
      },
      database: {
        JobFunctionArn: `arn:aws:lambda:${region}:${account}:function:job`,
        RuntimeSecretArn: secret('runtime'),
        InitializationId: uuid,
      },
      workload: {
        ApiId: 'abcdefghij',
        IssuerOrigin: origin,
        TestSpUrl: `${origin}/test-sp/start`,
        IdpFunctionArn: `arn:aws:lambda:${region}:${account}:function:idp`,
        SpFunctionArn: `arn:aws:lambda:${region}:${account}:function:sp`,
      },
    };
    const lookup = (name) =>
      [...stacks.values()].find((stack) => [stack.StackName, stack.StackId].includes(name));
    const runProcess = async (_binary, args, options) => {
      if (args[0] === 'configure' && args[2] === 'cli_history') return { exitCode: 1, stdout: '' };
      const [service, action] = args;
      const input =
        service === 'lambda' && action === 'invoke'
          ? {
              FunctionName: args[args.indexOf('--function-name') + 1],
              InvocationType: args[args.indexOf('--invocation-type') + 1],
              LogType: args[args.indexOf('--log-type') + 1],
            }
          : JSON.parse(args[args.indexOf('--cli-input-json') + 1]);
      const profile = args[args.indexOf('--profile') + 1];
      calls.push({ service, action, input });
      assert.equal(options.shell, false);
      assert.equal(options.env.AWS_MAX_ATTEMPTS, '1');
      const okay = (value) => ({ exitCode: 0, stdout: JSON.stringify(value) });
      const missing = () => ({ exitCode: 1, stderr: 'ResourceNotFound does not exist' });
      if (service === 'sts')
        return okay(
          profile === 'bootstrap'
            ? { Account: account, Arn: cfg.identities.bootstrap.principalArn }
            : {
                Account: account,
                Arn: `arn:aws:sts::${account}:assumed-role/example-bootstrap-operator/session`,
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
        const kind =
          name === templateStore.stackName ? 'templateStore' : name.replace('example-', '');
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
          kind,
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
          Outputs: Object.entries(outputValues[change.kind]).map(([OutputKey, OutputValue]) => ({
            OutputKey,
            OutputValue,
          })),
        });
        return okay({});
      }
      if (action === 'get-bucket-versioning') return okay({ Status: 'Enabled' });
      if (action === 'validate-template') return okay({});
      if (action === 'put-object') {
        const result = {
          VersionId: `version-${objects.size}`,
          ChecksumSHA256: input.ChecksumSHA256,
        };
        objects.set(input.Key, result);
        return okay(result);
      }
      if (action === 'put-secret-value') {
        const content = await readFile(args[args.indexOf('--secret-string') + 1].slice(7), 'utf8');
        assert.match(content, /fixture-secret/u);
        return okay({ ARN: input.SecretId, VersionId: input.ClientRequestToken });
      }
      if (action === 'get-function-configuration') {
        const state = await readSetupJson(statePath);
        const name = input.FunctionName.split(':').at(-1);
        const artifact = state.stages.upload.receipt.artifacts[name === 'job' ? 'job' : name];
        const p = Object.fromEntries(
          lookup('example-database').Parameters.map((x) => [x.ParameterKey, x.ParameterValue])
        );
        const env = Object.fromEntries(
          Object.entries({
            DB_HOST: 'DatabaseHost',
            DB_PORT: 'DatabasePort',
            MASTER_SECRET_ARN: 'MasterSecretArn',
            JOB_CONFIG_SECRET_ARN: 'JobConfigSecretArn',
            JOB_CONFIG_SECRET_VERSION_ID: 'JobConfigSecretVersionId',
            INITIALIZATION_ID: 'InitializationId',
            DATABASE_PREFIX: 'DatabasePrefix',
            ASSETS_BUCKET: 'AssetsBucketName',
            BUCKET_OWNER: 'BucketOwnerAccountId',
            ASSET_PREFIX: 'AssetPrefix',
            FIXTURE_KEY: 'FixtureKey',
            FIXTURE_VERSION_ID: 'FixtureVersionId',
            FIXTURE_SHA256: 'FixtureSha256',
            BROWSER_SP_SECRET_ARN: 'BrowserSpSecretArn',
          }).map(([key, value]) => [`AUTHRIM_AWS_${key}`, p[value]])
        );
        // The template sets these from the stack parameters; the profile only when not read_only.
        if (p.AdminDatabase === 'enabled') env.AUTHRIM_AWS_ADMIN_DATABASE = 'enabled';
        if (p.AdminDatabase === 'enabled' && p.AdminDatabaseProfile !== 'read_only')
          env.AUTHRIM_AWS_ADMIN_DATABASE_PROFILE = p.AdminDatabaseProfile;
        env.AUTHRIM_AWS_RUNTIME_SECRET_ARN = secret('runtime');
        env.NODE_EXTRA_CA_CERTS = '/var/task/certs/rds-ca.pem';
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
        const fixture = await readSetupJson(join(cfg.fixture.directory, 'fixture.json'));
        const activated = {
          ...evidence(origin, uuid),
          backupReceiptSha256: setupDigest(canonicalSetupJson(fixture.backup.receipt)),
          supplementFileSha256: fixture.supplement.sha256,
        };
        const receipt =
          event.action === 'initialize'
            ? {
                status: 'initialized',
                initializationId: state.initializationId,
                runtimeSecretVersionId: state.initializationId,
              }
            : event.action === 'prepare-browser-sp'
              ? {
                  status: 'browser-sp-prepared',
                  browserSpSecretVersionId: state.initializationId,
                  origin,
                  certificateDerSha256: hash,
                }
              : {
                  status: event.action === 'restore' ? 'restored' : 'verified',
                  runtimeSecretVersionId: state.initializationId,
                  readinessStatus: 200,
                  coldReloadVerified: true,
                  evidence: activated,
                  rowCounts,
                };
        await writeFile(args.at(-1), JSON.stringify(receipt));
        return okay({ StatusCode: 200 });
      }
      throw new Error(`unexpected ${service}/${action}`);
    };
    const prepare = async () => {
      await mkdir(cfg.fixture.directory);
      const part = Buffer.from('ciphertext');
      const supplement = Buffer.from('supplement');
      await writeFile(join(cfg.fixture.directory, 'part.bin'), part);
      await writeFile(join(cfg.fixture.directory, 'supplement.json'), supplement);
      const descriptor = {
        formatVersion: 1,
        manifest: { source: { tenantId: 'tenant-a', issuer: origin } },
        backup: {
          receipt: {},
          maxSnapshotAgeMs: 3600000,
          parts: [{ path: 'part.bin', sha256: setupDigest(part), size: part.length }],
        },
        supplement: {
          path: 'supplement.json',
          sha256: setupDigest(supplement),
          size: supplement.length,
        },
        restoreId: uuid,
        core: { targetId: uuid },
        pii: { targetId: uuid.replace(/^1/u, '2') },
        environmentName: 'aws-browser-rehearsal',
        spEntityIds: [`${origin}/test-sp/metadata`],
        allocationScope: 'shared_pool',
      };
      await writeFile(join(cfg.fixture.directory, 'fixture.json'), canonicalSetupJson(descriptor));
      await writeFile(
        join(cfg.fixture.directory, 'summary.json'),
        JSON.stringify({ syntheticOnly: true, issuer: origin, signingCertificateDerSha256: hash })
      );
      await writeFile(
        join(cfg.fixture.directory, 'secrets.json'),
        JSON.stringify({
          backupPassphrase: 'fixture-secret',
          awsFlowRuntimeHmacSecret: 'fixture-secret',
          awsLookupReadKeys: [],
        }),
        { mode: 0o600 }
      );
      const artifacts = {};
      for (const name of ['job', 'idp', 'sp']) {
        const path = join(directory, `${name}.zip`);
        await writeFile(path, name);
        artifacts[name] = { path, sha256: setupDigest(name), size: name.length };
      }
      return { fixtureSha256: setupDigest(canonicalSetupJson(descriptor)), artifacts };
    };
    const dependencies = {
      verifyPlan: async () => {},
      createAws: (target) => createAwsSetupCli(target, { runProcess }),
      prepare,
    };
    if (adminConsole === 'conflict') {
      // The rehearsal's issuer origin is known after the endpoint stage: refused before the next write.
      await assert.rejects(
        async () => {
          let blocked = await executeAwsSetup(
            { mode: 'apply', plan, planSha256: hash, statePath, root },
            dependencies
          );
          for (let attempt = 0; blocked.status === 'inProgress' && attempt < 30; attempt += 1)
            blocked = await executeAwsSetup(
              { mode: 'resume', plan, planSha256: hash, statePath, root },
              dependencies
            );
        },
        { code: 'aws_setup_admin_api_origin_conflict' }
      );
      const blocked = await readSetupJson(statePath);
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.currentStage, 'access-bind');
      assert.equal(blocked.code, 'aws_setup_admin_api_origin_conflict');
      assert.equal(blocked.stages.endpoint.status, 'complete');
      assert.equal(calls.filter((call) => call.action === 'create-change-set').length, 5);
      // Only the templates were uploaded.
      assert.ok(
        !calls.some(
          (call) =>
            call.action === 'invoke' ||
            (call.action === 'put-object' && !templateStore.owns(call.input))
        )
      );
      return;
    }
    let result = await executeAwsSetup(
      { mode: 'apply', plan, planSha256: hash, statePath, root },
      dependencies
    );
    for (let attempt = 0; result.status === 'inProgress' && attempt < 30; attempt += 1)
      result = await executeAwsSetup(
        { mode: 'resume', plan, planSha256: hash, statePath, root },
        dependencies
      );
    assert.equal(result.status, 'complete');
    assert.equal(result.deploymentStatus, 'configured');
    assert.equal(result.browserLoginVerified, false);
    assert.equal(result.trafficSwitched, false);
    const state = await readSetupJson(statePath);
    assert.equal(state.status, 'complete');
    const before = calls.filter((call) =>
      [
        'create-change-set',
        'execute-change-set',
        'invoke',
        'put-object',
        'put-secret-value',
      ].includes(call.action)
    ).length;
    await executeAwsSetup(
      { mode: 'resume', plan, planSha256: hash, statePath, root },
      dependencies
    );
    assert.equal(
      calls.filter((call) =>
        [
          'create-change-set',
          'execute-change-set',
          'invoke',
          'put-object',
          'put-secret-value',
        ].includes(call.action)
      ).length,
      before
    );
    assert.equal(calls.filter((call) => call.action === 'invoke').length, 4);
    assert.equal(
      calls.filter((call) => call.action === 'create-change-set').length,
      engine ? 9 : 8
    );
    assert.ok(!JSON.stringify(state).includes('fixture-secret'));
    const manifest = await readFile(`${statePath}.assets/runtime-manifest.json`, 'utf8');
    assert.equal(manifest, canonicalSetupJson(JSON.parse(manifest)));
    assert.deepEqual(
      JSON.parse(manifest).authState,
      authBackend === 'dynamodb'
        ? {
            backend: 'dynamodb',
            region,
            tableArn: outputValues.foundation.AuthStateTableArn,
            namespace: uuid,
          }
        : authBackend === 'legacy-postgresql'
          ? undefined
          : { backend: 'postgresql' }
    );
    const cloudFixture = await readSetupJson(`${statePath}.assets/cloud-fixture.json`);
    assert.deepEqual(cloudFixture.authState, JSON.parse(manifest).authState);
    // Only the switch adds adminApi, derived from the console's origin; the console alone does not.
    const adminApi =
      adminConsole === 'api'
        ? { profile: 'm0', mode: 'read_only', origin: consoleOrigin }
        : undefined;
    assert.equal(Object.hasOwn(cloudFixture, 'adminApi'), adminApi !== undefined);
    assert.equal(Object.hasOwn(JSON.parse(manifest), 'adminApi'), adminApi !== undefined);
    assert.deepEqual(cloudFixture.adminApi, adminApi);
    assert.deepEqual(JSON.parse(manifest).adminApi, adminApi);
    assert.equal(Object.hasOwn(cloudFixture, 'destinationUi'), adminConsole !== undefined);
    assert.equal(Object.hasOwn(cloudFixture, 'authState'), authBackend !== 'legacy-postgresql');
    assert.equal(
      Object.hasOwn(JSON.parse(manifest), 'authState'),
      authBackend !== 'legacy-postgresql'
    );
    const foundationParameters = Object.fromEntries(
      lookup('example-foundation').Parameters.map((item) => [
        item.ParameterKey,
        item.ParameterValue,
      ])
    );
    assert.equal(
      foundationParameters.AuthStateBackend,
      authBackend === 'legacy-postgresql' ? undefined : authBackend
    );
    assert.equal(
      foundationParameters.DynamoDbGatewayPrefixListId,
      authBackend === 'dynamodb' ? 'pl-87654321' : undefined
    );
    for (const [key, value] of Object.entries(auroraParameters))
      assert.equal(foundationParameters[key], engine ? value : undefined, key);
    // Aurora: the role's Aurora rights are deployed by the bootstrap identity, without a service
    // role, inside the bootstrap stage and strictly before the foundation change set.
    const created = calls
      .filter((call) => call.action === 'create-change-set')
      .map((call) => call.input.StackName);
    assert.deepEqual(created.slice(0, engine ? 4 : 3), [
      'example-foundation-templates',
      'example-bootstrap',
      ...(engine ? ['example-auroraRoles'] : []),
      'example-foundation',
    ]);
    assert.equal(Object.hasOwn(state.stages, 'bootstrap-aurora'), Boolean(engine));
    if (engine) {
      const policy = lookup('example-auroraRoles');
      assert.equal(policy.RoleARN, undefined);
      assert.deepEqual(
        Object.fromEntries(policy.Parameters.map((x) => [x.ParameterKey, x.ParameterValue])),
        { FoundationCfnServiceRoleName: 'foundation', FoundationStackName: 'example-foundation' }
      );
      assert.equal(state.stages['bootstrap-aurora'].status, 'complete');
    }
    // The same outputs reach the maintenance job and the access stack, whatever the engine.
    const jobParameters = Object.fromEntries(
      lookup('example-database').Parameters.map((item) => [item.ParameterKey, item.ParameterValue])
    );
    assert.equal(jobParameters.DatabaseHost, outputValues.foundation.DatabaseEndpointAddress);
    assert.equal(jobParameters.MasterSecretArn, outputValues.foundation.DatabaseMasterSecretArn);
    for (const stackName of ['example-access', 'example-database', 'example-workload']) {
      const parameters = Object.fromEntries(
        lookup(stackName).Parameters.map((item) => [item.ParameterKey, item.ParameterValue])
      );
      assert.equal(
        parameters.AuthStateTableArn,
        authBackend === 'dynamodb' ? outputValues.foundation.AuthStateTableArn : undefined
      );
    }
    const databaseParameters = Object.fromEntries(
      lookup('example-database').Parameters.map((item) => [item.ParameterKey, item.ParameterValue])
    );
    // Absent: the stack gets neither parameter, exactly as before. Present: only these two.
    assert.equal(Object.hasOwn(databaseParameters, 'AdminDatabase'), Boolean(adminProfile));
    assert.equal(Object.hasOwn(databaseParameters, 'AdminDatabaseProfile'), Boolean(adminProfile));
    if (adminProfile) {
      assert.equal(databaseParameters.AdminDatabase, 'enabled');
      assert.equal(databaseParameters.AdminDatabaseProfile, adminProfile);
    }
    for (const stackName of ['example-bootstrap', 'example-foundation', 'example-workload'])
      assert.equal(
        lookup(stackName).Parameters.some((item) => /^AdminDatabase/u.test(item.ParameterKey)),
        false
      );
    assert.ok(
      calls.every(
        (call) => !/delete|rollback|route53|cloudflare/u.test(`${call.service}/${call.action}`)
      )
    );
  });

function failingStack({ reasons, replacement = 'True' }) {
  const calls = [];
  const changes = new Map();
  let stack;
  let executions = 0;
  const failed = () =>
    Object.entries(reasons[Math.min(executions, reasons.length) - 1] ?? {}).map(
      ([LogicalResourceId, ResourceStatusReason]) => ({
        LogicalResourceId,
        ResourceStatus: 'CREATE_FAILED',
        ResourceStatusReason,
      })
    );
  const aws = async (_service, action, input) => {
    calls.push(action);
    if (action === 'describe-stacks') {
      if (!stack) throw new AwsSetupError('aws_setup_not_found');
      return { Stacks: [stack] };
    }
    if (action === 'describe-change-set') {
      const change = changes.get(input.ChangeSetName);
      if (!change) throw new AwsSetupError('aws_setup_not_found');
      return change;
    }
    if (action === 'validate-template') return {};
    if (action === 'create-change-set') {
      const update = input.ChangeSetType === 'UPDATE';
      assert.equal(update, Boolean(stack));
      stack ??= { StackId: 'stack-id', StackStatus: 'REVIEW_IN_PROGRESS' };
      const id = `change-${changes.size + 1}`;
      changes.set(input.ChangeSetName, {
        ...input,
        StackId: 'stack-id',
        ChangeSetId: id,
        Status: 'CREATE_COMPLETE',
        ExecutionStatus: 'AVAILABLE',
        Changes: [
          update
            ? {
                ...addition,
                ResourceChange: {
                  ...addition.ResourceChange,
                  Action: 'Modify',
                  Replacement: replacement,
                },
              }
            : addition,
        ],
      });
      changes.set(id, changes.get(input.ChangeSetName));
      return { StackId: 'stack-id', Id: id };
    }
    if (action === 'get-template') return { TemplateBody: body };
    if (action === 'execute-change-set') {
      executions += 1;
      const change = changes.get(input.ChangeSetName);
      const fails = executions <= reasons.length;
      change.ExecutionStatus = fails ? 'EXECUTE_FAILED' : 'EXECUTE_COMPLETE';
      stack.StackStatus = fails
        ? executions === 1
          ? 'CREATE_FAILED'
          : 'UPDATE_FAILED'
        : 'UPDATE_COMPLETE';
      return {};
    }
    if (action === 'list-stack-resources') return { StackResourceSummaries: failed() };
    throw new Error(`unexpected ${action}`);
  };
  const state = { operationId: uuid, stages: {} };
  const run = () =>
    executeSetupStack({
      aws,
      state,
      stage: 'workload',
      save: async () => {},
      spec: { name: 'example-workload', disposition: 'create' },
      body,
      templateSource,
      parameters: {},
    });
  const settle = async () => {
    for (let turn = 0; turn < 30; turn += 1) {
      const result = await run();
      if (result.status !== 'inProgress') return result;
    }
    throw new Error('did not settle');
  };
  return { calls, state, settle, executions: () => executions, changes };
}
const SERVICE_FAILURE =
  'Resource handler returned message: "Internal error reported from downstream service during operation \'The request has failed due to a temporary failure of the server. (Service: CloudFront, Status Code: 503, Request ID: null)\'." (RequestToken: example, HandlerErrorCode: ServiceInternalError)';

test('a stack AWS failed on its own side is sent again with the same template, and completes', async () => {
  const fake = failingStack({ reasons: [{ Function: SERVICE_FAILURE }] });
  const result = await fake.settle();
  assert.equal(result.status, 'complete');
  assert.equal(fake.executions(), 2);
  const record = fake.state.stages.workload;
  assert.equal(record.retries, 1);
  assert.equal(record.changeSetType, 'UPDATE');
  assert.deepEqual(record.replaceable, ['Function']);
  // Two change sets with different names and tokens; the second is an update of the same stack.
  const sets = [...new Set(fake.changes.values())];
  assert.equal(sets.length, 2);
  assert.notEqual(sets[0].ChangeSetName, sets[1].ChangeSetName);
  assert.notEqual(sets[0].ClientToken, sets[1].ClientToken);
  assert.deepEqual(
    sets.map((item) => item.ChangeSetType),
    ['CREATE', 'UPDATE']
  );
  for (const set of sets) {
    assert.equal(set.TemplateURL, templateUrl(templateSource));
    assert.equal(Object.hasOwn(set, 'TemplateBody'), false);
  }
  assert.ok(fake.calls.every((action) => !/delete|rollback/u.test(action)));
});

test('retries of a failed stack are bounded, and only a transient failure is retried', async () => {
  // Fails every time: the first send plus STACK_RETRY_LIMIT retries, then a person decides.
  const always = failingStack({
    reasons: Array.from({ length: 10 }, () => ({ Function: SERVICE_FAILURE })),
  });
  await assert.rejects(always.settle(), /change_set_execution_failed/u);
  assert.equal(always.executions(), 1 + STACK_RETRY_LIMIT);
  assert.equal(always.state.stages.workload.retries, STACK_RETRY_LIMIT);
  await assert.rejects(always.settle(), /change_set_execution_failed/u);
  assert.equal(always.executions(), 1 + STACK_RETRY_LIMIT);

  // The template's own failure, alone or beside a transient one: not sent again.
  for (const reasons of [
    [
      {
        Function:
          'Resource handler returned message: "Invalid request" (HandlerErrorCode: InvalidRequest)',
      },
    ],
    [{ Function: SERVICE_FAILURE, Other: 'Value at Runtime failed to satisfy constraint' }],
    // Only cancelled resources, with nothing that names a transient failure.
    [{ Function: 'Resource creation cancelled' }],
    [{}],
  ]) {
    const fake = failingStack({ reasons });
    await assert.rejects(fake.settle(), /change_set_execution_failed/u);
    assert.equal(fake.executions(), 1);
    assert.equal(fake.state.stages.workload.retries, undefined);
  }

  // A cancelled neighbour of a transient failure is retried with it.
  const cancelled = failingStack({
    reasons: [{ Function: SERVICE_FAILURE, Other: 'Resource creation cancelled' }],
  });
  await cancelled.settle().catch(() => {});
  assert.deepEqual(cancelled.state.stages.workload.replaceable, ['Function', 'Other']);

  // On the retry, replacement is accepted only as CloudFormation words re-creating a failed
  // resource; a conditional replacement is still refused.
  const conditional = failingStack({
    reasons: [{ Function: SERVICE_FAILURE }],
    replacement: 'Conditional',
  });
  await assert.rejects(conditional.settle(), /destructive_or_unknown_change/u);
  assert.equal(conditional.executions(), 1);
});

test('a retrying record is never restarted with new inputs', async () => {
  const aws = async () => {
    throw new AwsSetupError('aws_setup_not_found');
  };
  await assert.rejects(
    executeSetupStack({
      aws,
      state: {
        operationId: uuid,
        stages: {
          workload: {
            status: 'preparing',
            inputHash: 'f'.repeat(64),
            changeSetName: 'authrim-workload-old',
            requestId: 'old',
            changeSetType: 'UPDATE',
            stackId: 'stack-id',
            retries: 1,
          },
        },
      },
      stage: 'workload',
      save: async () => {},
      spec: { name: 'example-workload', disposition: 'create' },
      body,
      templateSource,
      parameters: {},
    }),
    /stage_inputs_changed/u
  );
});

test('a stage that was refused before any change set existed restarts with new inputs', async () => {
  const created = [];
  let changeSetExists = false;
  const aws = async (_service, action, input) => {
    if (action === 'describe-stacks') throw new AwsSetupError('aws_setup_not_found');
    if (action === 'describe-change-set') {
      if (changeSetExists) return { ChangeSetName: input.ChangeSetName };
      throw new AwsSetupError('aws_setup_not_found');
    }
    if (action === 'validate-template') return {};
    if (action === 'create-change-set') {
      created.push(input.ChangeSetName);
      return { StackId: 'stack-id', Id: 'change-id' };
    }
    throw new Error(`unexpected ${action}`);
  };
  const stale = (extra = {}) => ({
    status: 'preparing',
    inputHash: 'f'.repeat(64),
    changeSetName: 'authrim-workload-old',
    requestId: 'old',
    changeSetType: 'CREATE',
    ...extra,
  });
  const run = (state) =>
    executeSetupStack({
      aws,
      state,
      stage: 'workload',
      save: async () => {},
      spec: { name: 'example-workload', disposition: 'create' },
      body,
      templateSource,
      parameters: {},
    });
  // No change set exists: the old record is dropped and a new one is written for the new inputs.
  const fresh = { operationId: uuid, stages: { workload: stale() } };
  await run(fresh);
  assert.notEqual(fresh.stages.workload.inputHash, 'f'.repeat(64));
  assert.notEqual(fresh.stages.workload.changeSetName, 'authrim-workload-old');
  assert.deepEqual(created, [fresh.stages.workload.changeSetName]);
  // The change set exists: refused.
  changeSetExists = true;
  await assert.rejects(
    run({ operationId: uuid, stages: { workload: stale() } }),
    /stage_inputs_changed/u
  );
  // A record past 'preparing' is refused without asking AWS.
  changeSetExists = false;
  await assert.rejects(
    run({ operationId: uuid, stages: { workload: stale({ changeSetId: 'change-id' }) } }),
    /stage_inputs_changed/u
  );
  await assert.rejects(
    run({ operationId: uuid, stages: { workload: stale({ status: 'complete' }) } }),
    /stage_inputs_changed/u
  );
  assert.equal(created.length, 1);
});

test('a read that fails for an unrecognised reason is repeated, a change or a recognised failure is not', async () => {
  const build = (failures, stderr = 'connection reset') => {
    const calls = [];
    const waits = [];
    const aws = createAwsSetupCli(
      { region, profile: 'operator' },
      {
        sleep: async (ms) => {
          waits.push(ms);
        },
        runProcess: async (...args) => {
          if (args[1][0] === 'configure') return { exitCode: 1, stdout: '' };
          calls.push(args);
          return calls.length <= failures
            ? { exitCode: 255, stderr }
            : { exitCode: 0, stdout: '{"Stacks":[]}' };
        },
      }
    );
    return { aws, calls, waits };
  };
  const stack = { StackName: 'example-workload' };
  const recovered = build(2);
  assert.deepEqual(await recovered.aws('cloudformation', 'describe-stacks', stack), {
    Stacks: [],
  });
  assert.equal(recovered.calls.length, 3);
  assert.deepEqual(recovered.waits, [1000, 3000]);
  const failing = build(3);
  await assert.rejects(
    failing.aws('cloudformation', 'describe-stacks', stack),
    (error) => error.code === 'aws_setup_request_failed'
  );
  assert.equal(failing.calls.length, 3);
  const change = build(1);
  await assert.rejects(
    change.aws('cloudformation', 'create-change-set', { TemplateBody: 'Resources: {}' }),
    (error) => error.code === 'aws_setup_request_failed' && error.ambiguous === true
  );
  assert.equal(change.calls.length, 1);
  const denied = build(3, 'AccessDenied: nope');
  await assert.rejects(
    denied.aws('cloudformation', 'describe-stacks', stack),
    (error) => error.code === 'aws_setup_access_denied'
  );
  assert.equal(denied.calls.length, 1);
});
