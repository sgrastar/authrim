import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse } from 'yaml';
import { AwsSetupError, createAwsSetupCli } from './setup-aws-cli.mjs';
import { uploadExecutionTemplates } from './setup-artifacts.mjs';
import { executeSetupStack } from './setup-cloudformation.mjs';
import {
  canonicalSetupJson,
  readSetupJson,
  setupDigest,
  writeSetupState,
} from './setup-execution-state.mjs';
import {
  createExecutionPlan,
  normalizeExecutionConfig,
  verifyExecutionPlan,
} from './setup-execution-plan.mjs';
import { executeAwsSetup } from './setup-executor.mjs';
import { runGuidedCommand } from './setup-guided.mjs';
import { ACCOUNT, CONSOLE, createFakeAws, NAME, REGION } from './setup-guided.test-fake.mjs';
import { createFakeTemplateStore } from './setup-template-store.test-fake.mjs';
import {
  HOSTED_TEMPLATE_MAX_BYTES,
  INLINE_TEMPLATE_MAX_BYTES,
  storedTemplateSource,
  TEMPLATE_STORE_TEMPLATE,
  templateMaxBytes,
  templateUrl,
} from './setup-template-store.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const deploy = join(root, 'packages/ar-runtime-aws/deploy');
const uuid = '11111111-1111-4111-8111-111111111111';
const PREDATES = 'aws_setup_environment_predates_template_store';

const tags = ['!Ref', '!Sub', '!GetAtt', '!Condition', '!ImportValue', '!GetAZs', '!Base64']
  .map((tag) => ({ tag, resolve: (value) => ({ [tag]: value }) }))
  .concat(
    ['!If', '!Equals', '!Not', '!And', '!Or', '!Join', '!Select', '!Split', '!Cidr', '!Sub'].map(
      (tag) => ({
        tag,
        collection: 'seq',
        resolve: (value) => ({ [tag]: value.toJSON() }),
      })
    )
  );
const template = async (file) =>
  parse(await readFile(join(deploy, file), 'utf8'), { customTags: tags });

const temporary = async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'authrim-template-store-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};

/** A checkout holding just these templates, their plan, and the store behind the real transport. */
async function stored(t, bodies) {
  const checkout = await temporary(t);
  await mkdir(join(checkout, 'packages/ar-runtime-aws/deploy'), { recursive: true });
  const plan = { config: { target: { accountId: ACCOUNT, region: REGION } }, templates: {} };
  const write = async (id, body) => {
    const file = `${id}.yaml`;
    await writeFile(join(checkout, 'packages/ar-runtime-aws/deploy', file), body);
    plan.templates[id] = { file, sha256: setupDigest(body), bytes: Buffer.byteLength(body) };
  };
  for (const [id, body] of Object.entries({ templateStore: 'store', ...bodies }))
    await write(id, body);
  const store = createFakeTemplateStore({ name: NAME, account: ACCOUNT, region: REGION });
  const calls = [];
  let stack;
  let change;
  const cli = createAwsSetupCli(
    { region: REGION, profile: 'operator' },
    {
      sleep: async () => {},
      runProcess: async (_binary, args) => {
        if (args[0] === 'configure') return { exitCode: 1, stdout: '' };
        const [service, action] = args;
        const input = JSON.parse(args[args.indexOf('--cli-input-json') + 1]);
        calls.push({ action, input });
        const okay = (value) => ({ exitCode: 0, stdout: JSON.stringify(value) });
        if (service === 's3api') return store.s3(action, input, args);
        if (action === 'describe-stacks')
          return stack ? okay({ Stacks: [stack] }) : { exitCode: 1, stderr: 'does not exist' };
        if (action === 'describe-change-set')
          return change ? okay(change) : { exitCode: 1, stderr: 'ChangeSetNotFound' };
        if (action === 'get-template') return okay({ TemplateBody: change.body });
        if (action === 'execute-change-set') {
          change.ExecutionStatus = 'EXECUTE_COMPLETE';
          stack.StackStatus = 'CREATE_COMPLETE';
          return okay({});
        }
        const { body, refused } = store.resolve(input);
        if (refused) return refused;
        if (action === 'validate-template') return okay({});
        assert.equal(action, 'create-change-set');
        stack = { StackId: 'stack-id', StackStatus: 'REVIEW_IN_PROGRESS' };
        change = {
          ...input,
          body,
          StackId: 'stack-id',
          ChangeSetId: 'change-id',
          Status: 'CREATE_COMPLETE',
          ExecutionStatus: 'AVAILABLE',
          Changes: [],
        };
        return okay({ StackId: 'stack-id', Id: 'change-id' });
      },
    }
  );
  const state = {
    operationId: uuid,
    stages: { templates: { status: 'complete', outputs: { ...store.outputs } } },
  };
  const upload = () =>
    uploadExecutionTemplates({ aws: cli, plan, state, save: async () => {}, root: checkout });
  const execute = (id, body, source) =>
    executeSetupStack({
      aws: cli,
      state,
      stage: id,
      save: async () => {},
      spec: { name: `${NAME}-${id}`, disposition: 'create' },
      body,
      templateSource: source ?? storedTemplateSource({ plan, state, id }),
      parameters: {},
    });
  return { plan, state, store, calls, upload, execute, write };
}
const small =
  "AWSTemplateFormatVersion: '2010-09-09'\nResources:\n  Topic:\n    Type: AWS::SNS::Topic\n";
const large = `# ${'x'.repeat(INLINE_TEMPLATE_MAX_BYTES + 5_000)}\n${small}`;

test('the input hash and the change set of a stack do not depend on where its template is kept', async () => {
  // Computed with executeSetupStack before templates had a location.
  const body =
    "AWSTemplateFormatVersion: '2010-09-09'\nResources:\n  Table:\n    Type: AWS::DynamoDB::Table\n";
  const pinned = [
    [
      undefined,
      'b5204b72c9582739e82832e628739bf35567acc5423072e753ea09a8a7e5213f',
      'authrim-foundation-95e27566eaba83d1ff45297cfabf04a398b2fcea55e368fd',
    ],
    [
      ['AWS::DynamoDB::Table'],
      'abe72200f357a71c907217231c254e7294e4f67486ae76920572470f476c5850',
      'authrim-foundation-62e3ddb5bf0db900c2b2b7d35171d4f0632045128927586e',
    ],
  ];
  const at = (bucket, versionId) => ({
    bucket,
    region: REGION,
    key: `templates/${setupDigest(body)}/table.yaml`,
    versionId,
    sha256: setupDigest(body),
  });
  for (const [resourceTypes, inputHash, changeSetName] of pinned)
    for (const templateSource of [{ inline: true }, at('one-tmpl', 'v1'), at('two-tmpl', 'v2')]) {
      const state = { operationId: uuid, stages: {} };
      await executeSetupStack({
        aws: async (_service, action) => {
          if (action === 'create-change-set') return { StackId: 'stack', Id: 'change' };
          if (action === 'validate-template') return {};
          throw new AwsSetupError('aws_setup_not_found');
        },
        state,
        stage: 'foundation',
        save: async () => {},
        spec: { name: 'env', disposition: 'create' },
        body,
        templateSource,
        parameters: { A: '1', B: '2' },
        roleArn: 'arn:aws:iam::123456789012:role/cfn',
        resourceTypes,
      });
      assert.equal(state.stages.foundation.inputHash, inputHash);
      assert.equal(state.stages.foundation.changeSetName, changeSetName);
    }
});

test('a template over the inline limit deploys from the store, by exact object version', async (t) => {
  const env = await stored(t, { big: large });
  await env.upload();
  assert.equal((await env.execute('big', large)).status, 'inProgress');
  assert.equal((await env.execute('big', large)).status, 'inProgress');
  assert.equal((await env.execute('big', large)).status, 'complete');
  const { key, versionId } = env.state.stages.templates.objects.big;
  assert.equal(key, `templates/${setupDigest(large)}/big.yaml`);
  const sent = env.calls.filter(({ action }) =>
    ['validate-template', 'create-change-set'].includes(action)
  );
  assert.equal(sent.length, 2);
  for (const { input } of sent) {
    assert.equal(
      input.TemplateURL,
      `https://${env.store.bucket}.s3.${REGION}.amazonaws.com/${key}?versionId=${versionId}`
    );
    assert.equal(Object.hasOwn(input, 'TemplateBody'), false);
  }
  // Where the template is kept is not part of the stack's record.
  assert.ok(!JSON.stringify(env.state.stages.big).includes(env.store.bucket));
});

test('a stack is refused without a stored template of exactly its bytes', async (t) => {
  const env = await stored(t, { topic: small });
  await assert.rejects(async () => env.execute('topic', small), {
    code: 'aws_setup_template_not_uploaded',
  });
  await env.upload();
  const source = storedTemplateSource({ plan: env.plan, state: env.state, id: 'topic' });
  const before = env.calls.length;
  for (const [body, value] of [
    [small, null],
    [small, { ...source, sha256: 'a'.repeat(64) }],
    [`${small}# edited\n`, source],
    [large, { inline: true }],
  ])
    await assert.rejects(env.execute('topic', body, value ?? {}), {
      code: 'aws_setup_template_source_invalid',
    });
  assert.equal(env.calls.length, before);
  // What CloudFormation refuses: another version, a missing object.
  const found = env.store.objects.get(source.key);
  await assert.rejects(env.execute('topic', small, { ...source, versionId: 'other' }));
  env.store.objects.delete(source.key);
  await assert.rejects(env.execute('topic', small));
  assert.ok(!env.calls.some(({ action }) => action === 'create-change-set'));
  env.store.objects.set(source.key, found);
  // A template changed since the upload has no object until it is uploaded again.
  await env.write('topic', `${small}# edited\n`);
  assert.throws(() => storedTemplateSource({ plan: env.plan, state: env.state, id: 'topic' }), {
    code: 'aws_setup_template_not_uploaded',
  });
});

test('a change set CloudFormation made from other bytes is never executed', async (t) => {
  const env = await stored(t, { topic: small });
  await env.upload();
  // A valid template under the recorded key and version, with one resource property more.
  const { key } = env.state.stages.templates.objects.topic;
  const other = `${small}    Properties:\n      DisplayName: other\n`;
  env.store.objects.set(key, { ...env.store.objects.get(key), body: Buffer.from(other) });
  assert.equal((await env.execute('topic', small)).status, 'inProgress');
  for (let attempt = 0; attempt < 2; attempt += 1)
    await assert.rejects(env.execute('topic', small), {
      code: 'aws_setup_change_set_template_mismatch',
    });
  const count = (name) => env.calls.filter(({ action }) => action === name).length;
  assert.equal(count('create-change-set'), 1);
  assert.equal(count('execute-change-set'), 0);
});

test('uploads resume after a lost response, write nothing twice and follow a changed template', async (t) => {
  const env = await stored(t, { one: small, two: large });
  const puts = () => env.calls.filter(({ action }) => action === 'put-object').length;
  env.store.loseNextPut = true;
  await env.upload();
  assert.equal(puts(), 2);
  assert.deepEqual(Object.keys(env.state.stages.templates.objects), ['one', 'two']);
  assert.equal(
    env.state.stages.templates.objects.one.versionId,
    env.store.objects.get(env.state.stages.templates.objects.one.key).versionId
  );
  await env.upload();
  assert.equal(puts(), 2);
  // The state was lost after the uploads: the objects are found again, not written again.
  const { objects } = env.state.stages.templates;
  delete env.state.stages.templates.objects;
  await env.upload();
  assert.deepEqual(env.state.stages.templates.objects, objects);
  assert.equal(env.store.objects.size, 2);
  await env.write('one', `${small}# edited\n`);
  await env.upload();
  assert.equal(env.store.objects.size, 3);
  assert.notEqual(env.state.stages.templates.objects.one.key, objects.one.key);
  assert.deepEqual(env.state.stages.templates.objects.two, objects.two);
});

test('the template URL encodes the version and names the regional endpoint', () => {
  const source = { bucket: 'b-tmpl', region: REGION, key: 'templates/x/y.yaml', versionId: 'a+/=' };
  assert.equal(
    templateUrl(source),
    `https://b-tmpl.s3.${REGION}.amazonaws.com/templates/x/y.yaml?versionId=a%2B%2F%3D`
  );
  assert.equal(templateMaxBytes('templateStore'), INLINE_TEMPLATE_MAX_BYTES);
  assert.equal(templateMaxBytes('foundation'), HOSTED_TEMPLATE_MAX_BYTES);
});

test('CloudFormation being refused the template object is an access refusal', async () => {
  const aws = createAwsSetupCli(
    { region: REGION, profile: 'operator' },
    {
      runProcess: async (_binary, args) =>
        args[0] === 'configure'
          ? { exitCode: 1, stdout: '' }
          : {
              exitCode: 254,
              stderr:
                'An error occurred (ValidationError) when calling the ValidateTemplate operation: S3 error: Access Denied',
            },
    }
  );
  await assert.rejects(
    aws('cloudformation', 'validate-template', { TemplateURL: 'https://b.s3.amazonaws.com/k' }),
    { code: 'aws_setup_access_denied' }
  );
});

test('the store is one private, versioned, retained, TLS-only bucket whose name always fits', async () => {
  const body = await readFile(join(deploy, TEMPLATE_STORE_TEMPLATE));
  assert.ok(body.length <= INLINE_TEMPLATE_MAX_BYTES);
  const { Parameters, Resources, Outputs } = await template(TEMPLATE_STORE_TEMPLATE);
  assert.deepEqual(Object.keys(Resources), ['TemplateBucket', 'TemplateBucketPolicy']);
  for (const resource of Object.values(Resources)) {
    assert.equal(resource.DeletionPolicy, 'Retain');
    assert.equal(resource.UpdateReplacePolicy, 'Retain');
  }
  const bucket = Resources.TemplateBucket.Properties;
  assert.equal(bucket.VersioningConfiguration.Status, 'Enabled');
  assert.equal(
    bucket.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault
      .SSEAlgorithm,
    'AES256'
  );
  assert.deepEqual(Object.values(bucket.PublicAccessBlockConfiguration), [true, true, true, true]);
  assert.equal(bucket.OwnershipControls.Rules[0].ObjectOwnership, 'BucketOwnerEnforced');
  const [deny, ...others] = Resources.TemplateBucketPolicy.Properties.PolicyDocument.Statement;
  assert.deepEqual(others, []);
  assert.equal(deny.Effect, 'Deny');
  assert.deepEqual(deny.Condition, { Bool: { 'aws:SecureTransport': 'false' } });
  assert.deepEqual(Object.keys(Outputs), ['TemplateBucketName']);
  const longest = bucket.BucketName['!Sub']
    .replace('${FoundationStackName}', 'n'.repeat(Parameters.FoundationStackName.MaxLength))
    .replace('${AWS::AccountId}', ACCOUNT)
    .replace('${AWS::Region}', 'ap-northeast-1');
  assert.ok(longest.length <= 63, longest);
});

test('the operator role reads the stored templates and no role template lets anyone write them', async () => {
  const roles = await template('saml-idp-bootstrap-roles.yaml');
  const granted = [];
  const visit = (value, path) => {
    if (value === null || typeof value !== 'object') return;
    if (value.Effect !== undefined && JSON.stringify(value).includes('TemplateBucketName'))
      granted.push({ path: path[0], ...value });
    for (const [key, item] of Object.entries(value)) visit(item, [...path, key]);
  };
  visit(roles.Resources, []);
  assert.deepEqual(granted, [
    {
      path: 'OperatorRole',
      Sid: 'ReadStoredTemplates',
      Effect: 'Allow',
      Action: ['s3:GetObject', 's3:GetObjectVersion'],
      Resource: { '!Sub': 'arn:${AWS::Partition}:s3:::${TemplateBucketName}/templates/*' },
    },
  ]);
  for (const file of (await readdir(deploy)).filter((name) => name.endsWith('.yaml')))
    if (file !== TEMPLATE_STORE_TEMPLATE)
      assert.ok(!(await readFile(join(deploy, file), 'utf8')).includes('-tmpl'), file);
  // The console's and the login UI's operator policies are attached to that same role.
  for (const file of ['admin-console-roles.yaml', 'login-ui-roles.yaml'])
    assert.match(await readFile(join(deploy, file), 'utf8'), /OperatorRoleName/u, file);
});

async function guided(t) {
  const home = await temporary(t);
  const fake = createFakeAws(root);
  const dependencies = fake.dependencies(home, []);
  const directory = join(home, '.authrim', 'aws', NAME);
  const command = (args, extra = {}) =>
    runGuidedCommand(args, { root, home, dependencies: { ...dependencies, ...extra } });
  const answersPath = join(home, 'answers.json');
  await writeFile(
    answersPath,
    JSON.stringify({
      name: NAME,
      region: REGION,
      bootstrapProfile: 'bootstrap',
      consoleOrigin: CONSOLE,
      webAdapterLayerVersion: 25,
      caBundlePath: '/tmp/ca.pem',
    })
  );
  const read = (file) => readSetupJson(join(directory, file), { privateFile: true });
  await command(['configure', '--answers', answersPath]);
  return { fake, command, directory, answersPath, read };
}

test('guided setup: every stack comes from the store, also after an interrupted upload', async (t) => {
  const { fake, command, read } = await guided(t);
  const { templateStore, calls } = fake.world;
  // The third template's upload is refused: the store's stack is complete, its content is not.
  let puts = 0;
  fake.world.failOnce = (call) =>
    call.action === 'put-object' && call.input.Bucket === templateStore.bucket && (puts += 1) === 3;
  await assert.rejects(command(['run', '--name', NAME]), { code: 'aws_setup_access_denied' });
  const blocked = await read('state.json');
  assert.equal(blocked.currentStage, 'templates');
  assert.equal(Object.keys(blocked.stages.templates.objects).length, 2);
  assert.equal(blocked.stages.bootstrap, undefined);
  // Resumed, with a response lost on the way.
  templateStore.loseNextPut = true;
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  const plan = await read('plan.json');
  const state = await read('state.json');
  assert.deepEqual(
    Object.keys(state.stages.templates.objects).sort(),
    Object.keys(plan.templates)
      .filter((id) => id !== 'templateStore')
      .sort()
  );
  const sent = calls.filter(({ action }) =>
    ['validate-template', 'create-change-set'].includes(action)
  );
  const inline = sent.filter(({ input }) => input.TemplateBody !== undefined);
  // validate-template and one change set of the store's own stack.
  assert.equal(inline.length, 2);
  assert.equal(inline[1].input.StackName, `${NAME}-templates`);
  const deployed = new Set(
    sent.filter(({ input }) => input.StackName).map(({ input }) => input.TemplateURL)
  );
  for (const id of ['foundation', 'workload', 'console', 'consoleRoles', 'edge', 'loginUi'])
    if (plan.templates[id])
      assert.ok(
        [...deployed].some((url) => url?.includes(plan.templates[id].sha256)),
        id
      );
  assert.equal(fake.parameters(`${NAME}-bootstrap`).TemplateBucketName, templateStore.bucket);
});

test('a reused roles stack without this template bucket is refused by name', async (t) => {
  const directory = await temporary(t);
  const bootstrap = { profile: 'bootstrap', principalArn: `arn:aws:iam::${ACCOUNT}:user/admin` };
  const roles = await readFile(join(deploy, 'saml-idp-bootstrap-roles.yaml'), 'utf8');
  const stackId = `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${NAME}-bootstrap/${uuid}`;
  const stacks = Object.fromEntries(
    ['foundation', 'access', 'database', 'workload'].map((id) => [
      id,
      { name: `${NAME}-${id}`, disposition: 'create' },
    ])
  );
  const config = {
    role: 'secondary',
    mode: 'browser-rehearsal',
    target: { accountId: ACCOUNT, region: REGION },
    identities: { bootstrap },
    stacks: {
      ...stacks,
      templateStore: { name: `${NAME}-templates`, disposition: 'create' },
      bootstrap: {
        name: `${NAME}-bootstrap`,
        disposition: 'reuse',
        stackId,
        templateSha256: setupDigest(roles),
      },
    },
  };
  const file = 'saml-idp-bootstrap-roles.yaml';
  const sha256 = setupDigest(roles);
  const plan = { config, templates: { bootstrap: { file, sha256 } } };
  const bucket = `${NAME}-${ACCOUNT}-${REGION}-tmpl`;
  const actions = [];
  const attempt = async (name, given, { through = 'bootstrap', fresh = true } = {}) => {
    const statePath = join(directory, `${name}.json`);
    if (fresh)
      await writeSetupState(statePath, {
        formatVersion: 1,
        operationId: uuid,
        planSha256: 'a'.repeat(64),
        target: config.target,
        stages: {
          templates: {
            status: 'complete',
            outputs: { TemplateBucketName: bucket },
            objects: {
              bootstrap: { key: `templates/${sha256}/${file}`, versionId: 'v1', sha256 },
            },
          },
        },
        status: 'inProgress',
      });
    return executeAwsSetup(
      {
        mode: 'resume',
        plan,
        planSha256: 'a'.repeat(64),
        statePath,
        root,
        through,
      },
      {
        verifyPlan: async () => {},
        createAws: () => async (_service, action) => {
          actions.push(action);
          if (action === 'get-caller-identity')
            return { Account: ACCOUNT, Arn: bootstrap.principalArn };
          if (action === 'get-template') return { TemplateBody: roles };
          assert.equal(action, 'describe-stacks');
          return {
            Stacks: [
              {
                StackId: stackId,
                StackStatus: 'CREATE_COMPLETE',
                Parameters: given
                  ? [{ ParameterKey: 'TemplateBucketName', ParameterValue: given }]
                  : [],
                Outputs: [
                  ...roles.slice(roles.indexOf('\nOutputs:')).matchAll(/^  (\w+):$/gmu),
                ].map(([, OutputKey]) => ({ OutputKey, OutputValue: 'value' })),
              },
            ],
          };
        },
      }
    );
  };
  const code = 'aws_setup_reuse_template_access_missing';
  await assert.rejects(attempt('none', undefined), { code });
  await assert.rejects(attempt('other', 'another-tmpl'), { code });
  // Resumed on the same state file, whole sequence: the same refusal, and no later stage starts.
  for (let resume = 0; resume < 2; resume += 1) {
    await assert.rejects(attempt('none', undefined, { through: 'complete', fresh: false }), {
      code,
    });
    const state = await readSetupJson(join(directory, 'none.json'), { privateFile: true });
    assert.equal(state.status, 'blocked');
    assert.equal(state.currentStage, 'bootstrap');
    assert.deepEqual(Object.keys(state.stages).sort(), ['bootstrap', 'templates']);
  }
  assert.deepEqual([...new Set(actions)].sort(), [
    'describe-stacks',
    'get-caller-identity',
    'get-template',
  ]);
  // The roles stack updated with the bucket: the same state goes on.
  assert.equal((await attempt('none', bucket, { fresh: false })).stage, 'bootstrap');
  assert.equal((await attempt('same', bucket)).stage, 'bootstrap');
});

test('an environment from before the store is refused by name, and stays finished where it was', async (t) => {
  const { fake, command, directory, answersPath, read } = await guided(t);
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  const status = await command(['status', '--name', NAME]);
  // The files as the setup before the store wrote them.
  const config = await read('config.json');
  delete config.stacks.templateStore;
  const plan = await read('plan.json');
  delete plan.templates.templateStore;
  delete plan.config.stacks.templateStore;
  plan.formatVersion = 2;
  plan.stages = plan.stages.filter((stage) => stage !== 'templates');
  const planSha256 = setupDigest(canonicalSetupJson(plan));
  const files = { 'config.json': config, 'plan.json': plan };
  for (const file of ['state.json', 'console-state.json']) {
    files[file] = await read(file);
    files[file].planSha256 = planSha256;
  }
  delete files['state.json'].stages.templates;
  for (const [file, value] of Object.entries(files)) {
    await rm(join(directory, file));
    await writeSetupState(join(directory, file), value);
  }
  assert.deepEqual(await command(['status', '--name', NAME]), status);
  // Its configuration is still readable and compares equal when configured again.
  assert.deepEqual(normalizeExecutionConfig(config), config);
  await command(['configure', '--answers', answersPath]);
  assert.deepEqual(await read('config.json'), config);
  const calls = fake.world.calls.length;
  await assert.rejects(createExecutionPlan(config, root), { code: PREDATES });
  await assert.rejects(verifyExecutionPlan(plan, planSha256, root), { code: PREDATES });
  await assert.rejects(
    command(['run', '--name', NAME], {
      createPlan: createExecutionPlan,
      verifyPlan: verifyExecutionPlan,
    }),
    { code: PREDATES }
  );
  assert.equal(fake.world.calls.length, calls);
});

test('the store’s name ending is refused for a new environment only', async (t) => {
  const { command, directory, answersPath, read } = await guided(t);
  await command(['run', '--name', NAME]);
  const status = await command(['status', '--name', NAME]);
  // The same environment, finished before the store existed, under a name that was free then.
  const older = 'old-templates';
  const files = {};
  for (const file of [
    'guided.json',
    'answers.json',
    'config.json',
    'plan.json',
    'state.json',
  ].concat('console-state.json'))
    files[file] = JSON.parse(JSON.stringify(await read(file)).replaceAll(NAME, older));
  delete files['config.json'].stacks.templateStore;
  const plan = files['plan.json'];
  delete plan.templates.templateStore;
  delete plan.config.stacks.templateStore;
  plan.formatVersion = 2;
  plan.stages = plan.stages.filter((stage) => stage !== 'templates');
  delete files['state.json'].stages.templates;
  for (const file of ['state.json', 'console-state.json'])
    files[file].planSha256 = setupDigest(canonicalSetupJson(plan));
  const olderDirectory = join(directory, '..', older);
  await mkdir(olderDirectory, { mode: 0o700 });
  for (const [file, value] of Object.entries(files))
    await writeSetupState(join(olderDirectory, file), value);
  // (The administrator's state is a live read as the operator role, which the fake has for NAME.)
  const reported = await command(['status', '--name', older]);
  assert.equal(reported.name, older);
  assert.deepEqual(reported.steps, status.steps);
  assert.equal(status.steps.console, 'complete');
  const answers = JSON.parse(await readFile(answersPath, 'utf8'));
  const configure = async (name) => {
    await writeFile(answersPath, JSON.stringify({ ...answers, name }));
    return command(['configure', '--answers', answersPath]);
  };
  await assert.rejects(configure(older), { code: PREDATES });
  // A run refuses before its first stage, whichever stage it was asked to stop at.
  for (const through of ['domain', 'complete'])
    await assert.rejects(command(['run', '--name', older, '--through', through]), {
      code: PREDATES,
    });
  await assert.rejects(configure('new-templates'), { code: 'aws_setup_guided_answers_invalid' });
  assert.ok(!(await readdir(join(directory, '..'))).includes('new-templates'));
  // With the store, the configuration itself refuses the name.
  const config = files['config.json'];
  assert.deepEqual(normalizeExecutionConfig(config), config);
  config.stacks.templateStore = { name: `${older}-templates`, disposition: 'create' };
  assert.throws(() => normalizeExecutionConfig(config), { code: 'aws_setup_config_invalid' });
});
