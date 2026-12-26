// deploy/admin-console-roles.yaml: the console deployment rights a new environment's bootstrap
// administrator adds beside the size-limited bootstrap roles template. Least privilege: every
// right names the console stack, its generated resources or an exact parameter value; nothing
// touches Route 53, certificates, other stacks or IAM beyond the console function's own role.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';
import {
  CONSOLE_RESOURCE_TYPES,
  consoleRoleArn,
  consoleRoleName,
  consoleStaticBucketName,
} from './setup-console-config.mjs';
import { ENVIRONMENT_NAME, ENVIRONMENT_STACK_SUFFIXES } from './setup-execution-plan.mjs';
import { EDGE_RESOURCE_TYPES } from './setup-guided-hosts.mjs';
import { HOSTED_TEMPLATE_MAX_BYTES } from './setup-template-store.mjs';

const customTags = [
  { tag: '!Ref', resolve: (value) => ({ Ref: value }) },
  { tag: '!Sub', resolve: (value) => ({ 'Fn::Sub': value }) },
  { tag: '!GetAtt', resolve: (value) => ({ 'Fn::GetAtt': value.split('.') }) },
];
const body = await readFile(new URL('../deploy/admin-console-roles.yaml', import.meta.url), 'utf8');
const template = parse(body, { customTags });
const resources = template.Resources;
const role = resources.ConsoleCfnServiceRole.Properties;
const service = role.Policies[0].PolicyDocument.Statement;
const operator = resources.ConsoleOperatorPolicy.Properties;
const functionRole = resources.ConsoleFunctionRole.Properties;
const serving = functionRole.Policies[0].PolicyDocument.Statement;
const all = [...service, ...operator.PolicyDocument.Statement, ...serving];
const list = (value) => (Array.isArray(value) ? value : [value]);
const actions = (statement) => list(statement.Action);
const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
const bySid = (sid) => service.find((statement) => statement.Sid === sid);

test('a separate, small bootstrap-side stack: three resources, two outputs, under the size limit', () => {
  assert.ok(Buffer.byteLength(body) < HOSTED_TEMPLATE_MAX_BYTES);
  assert.deepEqual(Object.keys(resources).sort(), [
    'ConsoleCfnServiceRole',
    'ConsoleFunctionRole',
    'ConsoleOperatorPolicy',
  ]);
  assert.deepEqual(Object.keys(template.Outputs).sort(), [
    'ConsoleCfnServiceRoleArn',
    'ConsoleFunctionRoleArn',
  ]);
  assert.equal(role.Path, '/authrim-dr/cfn/');
  assert.deepEqual(role.AssumeRolePolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Principal: { Service: 'cloudformation.amazonaws.com' },
      Action: 'sts:AssumeRole',
    },
  ]);
  // Allow statements, and one Deny (no resource import); nothing grants every action of a service
  // or every action at all.
  for (const statement of all) {
    assert.equal(
      statement.Effect,
      statement.Sid === 'NoResourceImportIntoConsoleStack' ? 'Deny' : 'Allow',
      statement.Sid
    );
    for (const action of actions(statement)) {
      assert.match(action, /^[a-z0-9]+:[A-Za-z]+$/u, action);
    }
  }
});

test('no Route 53, no certificate, no CloudFront, no other stack, no other hosted zone', () => {
  const every = all.flatMap(actions);
  assert.ok(!every.some((action) => action.startsWith('route53')));
  // The console stack creates no distribution, origin access control, headers policy or custom
  // domain any more (the edge stack, deployed by the bootstrap identity, serves the hosts): no
  // CloudFront or ACM right at all, and no certificate parameter.
  assert.deepEqual(
    every.filter((action) => /^(?:acm|cloudfront):/u.test(action)),
    []
  );
  for (const sid of [
    'CreateConsoleDistribution',
    'ManageOnlyConsoleTaggedDistribution',
    'ManageConsoleOriginAccessAndHeaders',
    'UseOnlyTheConsoleCertificate',
  ])
    assert.equal(bySid(sid), undefined, sid);
  assert.equal(template.Parameters.ConsoleCertificateArn, undefined);
  assert.ok(!/cloudfront|:acm:|origin-access-control|response-headers-policy/u.test(body));
  assert.ok(!/hostedzone|FoundationStackName|WorkloadStackName|DbBootstrapStackName/u.test(body));
  // IAM: the service role only passes the function role (created here) to Lambda; it cannot
  // create, change or delete any role.
  const iam = service.filter((statement) => actions(statement).some((a) => a.startsWith('iam:')));
  assert.deepEqual(iam, [
    {
      Sid: 'PassOnlyConsoleRoleToLambda',
      Effect: 'Allow',
      Action: 'iam:PassRole',
      Resource: { 'Fn::GetAtt': ['ConsoleFunctionRole', 'Arn'] },
      Condition: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
    },
  ]);
});

test('the function role: exact name, created by the bootstrap identity, its own logs only', () => {
  assert.deepEqual(functionRole.RoleName, { 'Fn::Sub': '${ConsoleStackName}-function' });
  assert.equal(functionRole.Path, undefined);
  assert.equal(functionRole.PermissionsBoundary, undefined);
  assert.equal(functionRole.ManagedPolicyArns, undefined);
  assert.deepEqual(functionRole.AssumeRolePolicyDocument.Statement, [
    { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
  ]);
  assert.deepEqual(serving, [
    {
      Effect: 'Allow',
      Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      Resource: {
        'Fn::Sub':
          'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/authrim/aws-console/${ConsoleStackName}:*',
      },
    },
  ]);
  // The ARN the plan derives is the one this template creates.
  assert.equal(
    consoleRoleArn({ accountId: '123456789012', consoleStackName: 'fresh-test-console' }),
    `arn:aws:iam::123456789012:role/${consoleRoleName('fresh-test-console')}`
  );
  assert.equal(
    functionRole.RoleName['Fn::Sub'].replace('${ConsoleStackName}', 'fresh-test-console'),
    consoleRoleName('fresh-test-console')
  );
});

test('every resource names the console stack or an exact parameter; wildcards are tag-bound', () => {
  const exact = new Set(['WebAdapterLayerArn']);
  for (const statement of all)
    for (const resource of list(statement.Resource)) {
      const value = text(resource);
      if (resource?.Ref) assert.ok(exact.has(resource.Ref), value);
      else if (resource?.['Fn::GetAtt'])
        assert.ok(
          ['ConsoleCfnServiceRole', 'ConsoleFunctionRole'].includes(resource['Fn::GetAtt'][0]) &&
            resource['Fn::GetAtt'][1] === 'Arn',
          value
        );
      else if (value === '*') {
        // Only listing log groups, in this Region.
        assert.deepEqual(actions(statement), ['logs:DescribeLogGroups']);
        assert.deepEqual(statement.Condition, {
          StringEquals: { 'aws:RequestedRegion': { Ref: 'AWS::Region' } },
        });
      } else if (value.includes('${ConsoleStackName}') || value.includes('${StaticBucketName}')) {
        // Exact names of the console stack's resources (function, role, logs, secret, static
        // bucket, change sets); no prefix wildcard (the collision walk below).
      } else if (value.includes('${AssetsBucketName}/${AssetPrefix}*'))
        assert.deepEqual(actions(statement), ['s3:GetObject', 's3:GetObjectVersion']);
      else if (value.endsWith('::/apis/*/stages"}')) {
        // CreateStage's tagging check: the API id is unknown here; POST on the API is tag-bound.
        assert.equal(statement.Sid, 'TagConsoleStageOnCreation');
        assert.deepEqual(actions(statement), ['apigateway:TagResource']);
        assert.equal(statement.Condition, undefined);
      } else {
        // An id that only exists once created (the API): bound by the stack tag.
        assert.match(value, /::\/apis(?:\/\*)?"\}$|%2Fv2%2Fapis%2F\*"\}$/u, value);
        const condition = text(statement.Condition);
        assert.ok(
          /aws:(?:Request|Resource)Tag\/authrim:stack/u.test(condition) &&
            condition.includes('"Ref":"ConsoleStackName"'),
          statement.Sid
        );
      }
    }
});

test('the function: the pinned layer only', () => {
  assert.deepEqual(bySid('CreateConsoleFunctionWithPinnedLayerOnly').Condition, {
    'ForAllValues:StringEquals': { 'lambda:Layer': [{ Ref: 'WebAdapterLayerArn' }] },
  });
  assert.deepEqual(bySid('UsePinnedWebAdapterLayer').Resource, { Ref: 'WebAdapterLayerArn' });
});

test('the origin-verify secret: CloudFormation may read the one pinned version only', () => {
  const statement = bySid('ResolveOnlyThePinnedOriginVerifySecret');
  assert.deepEqual(actions(statement), ['secretsmanager:GetSecretValue']);
  // Named from the console stack, never a parameter: the console's own origin-verify secret.
  const resource =
    'arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:${ConsoleStackName}-origin-verify-??????';
  assert.deepEqual(statement.Resource, { 'Fn::Sub': resource });
  assert.equal(template.Parameters.OriginVerifySecretArn, undefined);
  // The job input secret (<environment>-db-input-XXXXXX, which also holds the flow HMAC and
  // lookup keys) can never match, whatever the console stack is called (<environment>-console).
  const pattern = new RegExp(
    `^${resource
      .replace('${AWS::Partition}', 'aws')
      .replace('${AWS::Region}', 'ap-northeast-1')
      .replace('${AWS::AccountId}', '123456789012')
      .replace('${ConsoleStackName}', 'fresh-test-console')
      .replace('??????', '.{6}')}$`,
    'u'
  );
  assert.ok(
    pattern.test(
      'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:fresh-test-console-origin-verify-AbCdEf'
    )
  );
  for (const name of ['fresh-test-db-input-AbCdEf', 'fresh-test-console-db-input-AbCdEf'])
    assert.ok(!pattern.test(`arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:${name}`));
  assert.deepEqual(statement.Condition, {
    StringEquals: { 'secretsmanager:VersionId': { Ref: 'OriginVerifySecretVersionId' } },
  });
  // Nothing else in any policy reads a secret.
  assert.equal(
    all.filter((s) => actions(s).some((action) => action.startsWith('secretsmanager:'))).length,
    1
  );
});

test("the operator: the console stack's change sets through this role, its static files, nothing else", () => {
  assert.deepEqual(operator.Roles, [{ Ref: 'OperatorRoleName' }]);
  const statements = operator.PolicyDocument.Statement;
  const stack =
    'arn:${AWS::Partition}:cloudformation:${AWS::Region}:${AWS::AccountId}:stack/${ConsoleStackName}/*';
  for (const statement of statements.filter((s) =>
    actions(s).some((action) => action.startsWith('cloudformation:'))
  ))
    assert.equal(statement.Resource['Fn::Sub'], stack);
  assert.deepEqual(statements[0].Condition.ArnEquals, {
    'cloudformation:RoleArn': { 'Fn::GetAtt': ['ConsoleCfnServiceRole', 'Arn'] },
  });
  const pass = statements.find((s) => actions(s).includes('iam:PassRole'));
  assert.deepEqual(pass.Resource, { 'Fn::GetAtt': ['ConsoleCfnServiceRole', 'Arn'] });
  assert.deepEqual(pass.Condition, {
    StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' },
  });
  const s3 = statements.find((s) => actions(s).includes('s3:PutObject'));
  assert.equal(
    s3.Resource['Fn::Sub'],
    'arn:${AWS::Partition}:s3:::${StaticBucketName}/_authrim_admin/immutable/*'
  );
  // No IAM editing, no deletes, no Route 53 or ACM for the operator.
  const operatorActions = statements.flatMap(actions);
  assert.deepEqual(
    operatorActions.filter((action) => action.startsWith('iam:')),
    ['iam:PassRole']
  );
  assert.ok(!operatorActions.some((action) => /Delete|route53|acm:/u.test(action)));
  assert.ok(!operatorActions.includes('cloudformation:UpdateStack'));
});

test('parameters pin the stack name to the static bucket rule and the exact layer account', () => {
  const p = template.Parameters;
  assert.equal(p.ConsoleStackName.AllowedPattern, '^[a-z][a-z0-9-]{0,35}$');
  assert.match(
    p.WebAdapterLayerArn.AllowedPattern,
    /:753240598075:layer:LambdaAdapterLayerArm64:/u
  );
  assert.match(p.OperatorRoleName.AllowedPattern, /-operator\$$/u);
});

test('tagged creation: every tag write a new resource needs is allowed by the request tag', () => {
  const stackTag = { 'aws:RequestTag/authrim:stack': { Ref: 'ConsoleStackName' } };
  // HTTP API: CreateApi with Tags is POST /apis plus POST on the new API's /tags/ resource.
  const create = bySid('CreateConsoleHttpApi');
  assert.deepEqual(actions(create), ['apigateway:POST']);
  assert.deepEqual(create.Condition.StringEquals, {
    ...stackTag,
    'apigateway:Request/ApiName': { Ref: 'ConsoleStackName' },
  });
  const tags = bySid('TagConsoleHttpApiOnCreation');
  assert.deepEqual(actions(tags), ['apigateway:POST']);
  assert.equal(
    tags.Resource['Fn::Sub'],
    'arn:${AWS::Partition}:apigateway:${AWS::Region}::/tags/arn%3A${AWS::Partition}%3Aapigateway%3A${AWS::Region}%3A%3A%2Fv2%2Fapis%2F*'
  );
  assert.deepEqual(tags.Condition.StringEquals, stackTag);
  // Stage: CreateStage also authorizes apigateway:TagResource on the stage collection.
  const stage = bySid('TagConsoleStageOnCreation');
  assert.equal(
    stage.Resource['Fn::Sub'],
    'arn:${AWS::Partition}:apigateway:${AWS::Region}::/apis/*/stages'
  );
  assert.ok(
    template.Resources.ConsoleCfnServiceRole.Metadata['authrim:StageTaggingPermissionException']
  );
  // Function, log group and bucket: tagging on the exact console names, no tag condition.
  for (const [sid, action] of [
    ['ManageConsoleFunction', 'lambda:TagResource'],
    ['ManageOnlyConsoleLogs', 'logs:TagResource'],
    ['ManageOnlyConsoleStaticBucket', 's3:PutBucketTagging'],
  ]) {
    assert.ok(actions(bySid(sid)).includes(action), `${sid} ${action}`);
    assert.equal(bySid(sid).Condition, undefined, sid);
  }
});

test('a failed first deploy can roll back: every deletable console resource can be deleted', () => {
  const allowed = new Set(service.flatMap(actions));
  for (const action of [
    'apigateway:DELETE',
    'lambda:DeleteFunction',
    'lambda:RemovePermission',
    's3:DeleteBucketPolicy',
    'logs:GetDataProtectionPolicy',
  ])
    assert.ok(allowed.has(action), action);
});

const workloadBody = await readFile(
  new URL('../deploy/admin-console-workload.yaml', import.meta.url),
  'utf8'
);
const workload = parse(workloadBody);

test("no import, and only the console template's resource types, in any change set", () => {
  const statements = operator.PolicyDocument.Statement;
  const stack = {
    'Fn::Sub':
      'arn:${AWS::Partition}:cloudformation:${AWS::Region}:${AWS::AccountId}:stack/${ConsoleStackName}/*',
  };
  const deny = statements.find((s) => s.Sid === 'NoResourceImportIntoConsoleStack');
  assert.deepEqual(deny, {
    Sid: 'NoResourceImportIntoConsoleStack',
    Effect: 'Deny',
    Action: 'cloudformation:CreateChangeSet',
    Resource: stack,
    Condition: { Null: { 'cloudformation:ImportResourceTypes': 'false' } },
  });
  const allow = statements.find((s) => s.Sid === 'ConsoleChangesUseConsoleServiceRole');
  assert.deepEqual(allow.Condition, {
    ArnEquals: { 'cloudformation:RoleArn': { 'Fn::GetAtt': ['ConsoleCfnServiceRole', 'Arn'] } },
    Null: { 'cloudformation:ResourceTypes': 'false' },
    'ForAllValues:StringEquals': { 'cloudformation:ResourceTypes': [...CONSOLE_RESOURCE_TYPES] },
  });
  // The list is exactly the workload template's types: no custom resource, nested stack or
  // macro-produced type can be deployed with the console service role.
  const used = [...new Set(Object.values(workload.Resources).map((r) => r.Type))].sort();
  assert.deepEqual([...CONSOLE_RESOURCE_TYPES].sort(), used);
  assert.ok(!used.some((type) => /^Custom::|CloudFormation::(Stack|CustomResource)$/u.test(type)));
  // And no IAM type: a change set carries ResourceTypes or Capabilities, never both
  // (CreateChangeSet: "Only one of the Capabilities and ResourceType parameters can be specified").
  assert.ok(!used.some((type) => type.startsWith('AWS::IAM::')));
  assert.ok(!/AWS::IAM::/u.test(workloadBody));
  // The only CreateChangeSet Allow is that one.
  assert.equal(
    statements.filter(
      (s) => s.Effect === 'Allow' && actions(s).includes('cloudformation:CreateChangeSet')
    ).length,
    1
  );
});

test('tag writes on creation carry the stack tag and no other tag key', () => {
  const keys = { 'aws:TagKeys': ['authrim:stack', 'aws:cloudformation:*'] };
  for (const sid of ['CreateConsoleHttpApi', 'TagConsoleHttpApiOnCreation'])
    assert.deepEqual(bySid(sid).Condition['ForAllValues:StringLike'], keys, sid);
  // The stage statement stays as recorded on real AWS (no tags in that request to condition on).
  assert.equal(bySid('TagConsoleStageOnCreation').Condition, undefined);
});

test('exact names: the static bucket and the function role, the same in both templates', () => {
  assert.equal(
    bySid('ManageOnlyConsoleStaticBucket').Resource['Fn::Sub'],
    'arn:${AWS::Partition}:s3:::${StaticBucketName}'
  );
  assert.equal(
    template.Parameters.StaticBucketName.AllowedPattern,
    workload.Parameters.StaticBucketName.AllowedPattern.replace(/^\^\$\|/u, '')
  );
  const bucket = consoleStaticBucketName({
    accountId: '123456789012',
    region: 'ap-northeast-1',
    consoleStackName: 'fresh-test-console',
  });
  assert.match(bucket, new RegExp(template.Parameters.StaticBucketName.AllowedPattern, 'u'));
  assert.ok(bucket.length <= 63);
  // At the longest console stack name, still within S3's limit.
  assert.ok(
    consoleStaticBucketName({
      accountId: '123456789012',
      region: 'ap-southeast-1',
      consoleStackName: 'a'.repeat(36),
    }).length <= 63
  );
  // Distinct per account and Region, stable per input.
  for (const [accountId, region] of [
    ['210987654321', 'ap-northeast-1'],
    ['123456789012', 'us-east-1'],
  ])
    assert.notEqual(
      consoleStaticBucketName({ accountId, region, consoleStackName: 'fresh-test-console' }),
      bucket
    );
  assert.equal(
    consoleStaticBucketName({
      accountId: '123456789012',
      region: 'ap-northeast-1',
      consoleStackName: 'fresh-test-console',
    }),
    bucket
  );
  assert.equal(consoleRoleName('fresh-test-console'), 'fresh-test-console-function');
  // The workload takes the role as a parameter (it holds no IAM resource).
  assert.match(
    consoleRoleArn({ accountId: '123456789012', consoleStackName: 'fresh-test-console' }),
    new RegExp(workload.Parameters.ConsoleRoleArn.AllowedPattern, 'u')
  );
  assert.deepEqual(workload.Resources.ConsoleFunction.Properties.Role, { Ref: 'ConsoleRoleArn' });
  assert.deepEqual(workload.Resources.StaticBucket.Properties.BucketName, {
    'Fn::If': ['HasStaticBucketName', { Ref: 'StaticBucketName' }, { Ref: 'AWS::NoValue' }],
  });
});

// --- Two environments in one account and Region ------------------------------------------------

const ACCOUNT = '123456789012';
const REGION = 'ap-northeast-1';
/** IAM's resource matching: `*` any run of characters, `?` exactly one. */
const glob = (pattern) =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
      .replace(/\*/gu, '.*')
      .replace(/\?/gu, '.')}$`,
    'u'
  );
function resolved(environment, value) {
  const consoleStackName = `${environment}-console`;
  const names = {
    'AWS::Partition': 'aws',
    'AWS::Region': REGION,
    'AWS::AccountId': ACCOUNT,
    'AWS::StackName': `${environment}-console-roles`,
    ConsoleStackName: consoleStackName,
    StaticBucketName: consoleStaticBucketName({
      accountId: ACCOUNT,
      region: REGION,
      consoleStackName,
    }),
    AssetsBucketName: `${environment}-${ACCOUNT}-${REGION}-assets`,
    AssetPrefix: `${environment}/`,
  };
  return value.replace(/\$\{([^}]+)\}/gu, (_, key) => {
    assert.ok(key in names, key);
    return names[key];
  });
}
/** Every resource pattern that is scoped by this environment's names (not tag- or id-bound). */
const scoped = all.flatMap((statement) =>
  list(statement.Resource)
    .map((resource) => resource?.['Fn::Sub'])
    .filter((value) =>
      /\$\{(?:ConsoleStackName|StaticBucketName|AssetsBucketName)\}/u.test(value ?? '')
    )
    .map((value) => ({ sid: statement.Sid, value }))
);
/** What an environment owns, as concrete ARNs: its console resources and every stack it creates. */
function owned(environment) {
  const concrete = scoped.map(({ value }) =>
    resolved(environment, value).replace(/\?/gu, 'Q').replace(/\*/gu, 'Zz9-x')
  );
  const stacks = ['', ...ENVIRONMENT_STACK_SUFFIXES].map(
    (suffix) =>
      `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${environment}${suffix}/11111111-2222-4333-8444-555555555555`
  );
  // The function role this environment's roles stack creates (passed by GetAtt, not a pattern).
  const functionRole = consoleRoleArn({
    accountId: ACCOUNT,
    consoleStackName: `${environment}-console`,
  });
  return [...concrete, ...stacks, functionRole];
}

test('a second environment whose name extends the first matches none of its resource patterns', () => {
  assert.ok(scoped.length >= 10);
  const first = 'x';
  // Every name that extends the first by a piece of one of its resource names.
  const extensions = [
    'staticbucket',
    'console-staticbucket',
    'console-static',
    'console-function',
    'console-origin-verify',
    'console-roles-boundary',
    'consolex',
    'console-x',
    'c',
  ].map((piece) => `${first}-${piece}`);
  // All valid environment names (none ends in a stack suffix), so none is skipped.
  for (const name of extensions) assert.ok(ENVIRONMENT_NAME.test(name), name);
  for (const second of extensions)
    for (const arn of owned(second))
      for (const { sid, value } of scoped)
        assert.ok(!glob(resolved(first, value)).test(arn), `${second}: ${sid} ${arn}`);
  // And the other way round: the first environment's resources are not the second's.
  for (const second of extensions)
    for (const arn of owned(first))
      for (const { sid, value } of scoped)
        assert.ok(!glob(resolved(second, value)).test(arn), `${second} -> ${first}: ${sid}`);
  // The one role the service role may pass is the first environment's own.
  const passed = consoleRoleArn({ accountId: ACCOUNT, consoleStackName: `${first}-console` });
  for (const second of extensions) assert.ok(!owned(second).includes(passed), second);
  // The walk does find a match where there is one: the environment's own resources.
  for (const { value } of scoped)
    assert.ok(
      owned(first).some((arn) => glob(resolved(first, value)).test(arn)),
      value
    );
});

test('names that end in a stack suffix are refused, so no two environments share a stack name', () => {
  for (const suffix of ENVIRONMENT_STACK_SUFFIXES)
    assert.ok(!ENVIRONMENT_NAME.test(`fresh-test${suffix}`), suffix);
  for (const name of ['fresh-test', 'fresh-test-consolex', 'console', 'db', 'fresh-dbx'])
    assert.ok(ENVIRONMENT_NAME.test(name), name);
  // With the suffixes refused, two different names never produce the same stack name.
  const names = ['a', 'a-b', 'a-con', 'a-consolex', 'a-console-x', 'a-bootstrapx', 'a-kms'];
  const stacks = new Map();
  for (const name of names.filter((n) => ENVIRONMENT_NAME.test(n)))
    for (const suffix of ['', ...ENVIRONMENT_STACK_SUFFIXES]) {
      const stack = `${name}${suffix}`;
      assert.equal(stacks.get(stack) ?? name, name, stack);
      stacks.set(stack, name);
    }
});

test("the edge stack: exactly its template's resource types, no IAM, under the <environment>-edge name only", async () => {
  // Deployed by the bootstrap identity without a service role: what bounds it is the change set's
  // ResourceTypes (CloudFormation refuses any other type) and the stack name setup derives.
  const edgeBody = await readFile(
    new URL('../deploy/public-host-edge.yaml', import.meta.url),
    'utf8'
  );
  const edge = parse(edgeBody, { customTags });
  const used = [...new Set(Object.values(edge.Resources).map((r) => r.Type))].sort();
  assert.deepEqual([...EDGE_RESOURCE_TYPES].sort(), used);
  assert.ok(!used.some((type) => /^Custom::|^AWS::IAM::|CloudFormation::/u.test(type)));
  // None of the edge's types is one the console service role may deploy.
  assert.ok(!used.some((type) => CONSOLE_RESOURCE_TYPES.includes(type)));
  // `-edge` is a reserved suffix: no environment is named so that its own name, or a stack of
  // its, is another environment's edge stack.
  assert.ok(ENVIRONMENT_STACK_SUFFIXES.includes('-edge'));
  for (const name of ['x-edge', 'fresh-test-edge']) assert.ok(!ENVIRONMENT_NAME.test(name), name);
  for (const name of ['x-edgex', 'edge-x']) assert.ok(ENVIRONMENT_NAME.test(name), name);
});
