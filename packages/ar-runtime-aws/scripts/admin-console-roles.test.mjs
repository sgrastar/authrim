// deploy/admin-console-roles.yaml: the console deployment rights a new environment's bootstrap
// administrator adds beside the size-limited bootstrap roles template. Least privilege: every
// right names the console stack, its generated resources or an exact parameter value; nothing
// touches Route 53, certificates, other stacks or IAM beyond the console function's own role.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';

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
const boundary = resources.ConsolePermissionsBoundary.Properties.PolicyDocument.Statement;
const all = [...service, ...operator.PolicyDocument.Statement, ...boundary];
const list = (value) => (Array.isArray(value) ? value : [value]);
const actions = (statement) => list(statement.Action);
const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
const bySid = (sid) => service.find((statement) => statement.Sid === sid);

test('a separate, small bootstrap-side stack: three resources, two outputs, under the size limit', () => {
  assert.ok(Buffer.byteLength(body) < 51_200);
  assert.deepEqual(Object.keys(resources).sort(), [
    'ConsoleCfnServiceRole',
    'ConsoleOperatorPolicy',
    'ConsolePermissionsBoundary',
  ]);
  assert.deepEqual(Object.keys(template.Outputs).sort(), [
    'ConsoleCfnServiceRoleArn',
    'ConsolePermissionsBoundaryArn',
  ]);
  assert.equal(role.Path, '/authrim-dr/cfn/');
  assert.deepEqual(role.AssumeRolePolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Principal: { Service: 'cloudformation.amazonaws.com' },
      Action: 'sts:AssumeRole',
    },
  ]);
  // Only Allow statements; nothing grants every action of a service or every action at all.
  for (const statement of all) {
    assert.equal(statement.Effect, 'Allow');
    for (const action of actions(statement)) {
      assert.match(action, /^[a-z0-9]+:[A-Za-z]+$/u, action);
    }
  }
});

test('no Route 53, no certificate requests, no other stack, no other hosted zone', () => {
  const every = all.flatMap(actions);
  assert.ok(!every.some((action) => action.startsWith('route53')));
  assert.deepEqual(
    every.filter((action) => action.startsWith('acm:')),
    ['acm:DescribeCertificate']
  );
  assert.deepEqual(bySid('UseOnlyTheConsoleCertificate').Resource, {
    Ref: 'ConsoleCertificateArn',
  });
  assert.ok(!/hostedzone|FoundationStackName|WorkloadStackName|DbBootstrapStackName/u.test(body));
  // IAM: only the console function's generated role, created with the boundary.
  const iam = service.filter((statement) => actions(statement).some((a) => a.startsWith('iam:')));
  for (const statement of iam)
    assert.equal(
      statement.Resource['Fn::Sub'],
      'arn:${AWS::Partition}:iam::${AWS::AccountId}:role/${ConsoleStackName}-ConsoleRole-*'
    );
  assert.deepEqual(bySid('CreateOnlyBoundaryCappedConsoleRole').Condition, {
    ArnEquals: { 'iam:PermissionsBoundary': { Ref: 'ConsolePermissionsBoundary' } },
  });
  assert.ok(
    !iam
      .flatMap(actions)
      .some((action) =>
        [
          'iam:AttachRolePolicy',
          'iam:CreatePolicy',
          'iam:CreateUser',
          'iam:PutUserPolicy',
        ].includes(action)
      )
  );
});

test('every resource names the console stack or an exact parameter; wildcards are tag-bound', () => {
  const exact = new Set([
    'WebAdapterLayerArn',
    'ConsoleCertificateArn',
    'ConsolePermissionsBoundary',
  ]);
  for (const statement of all)
    for (const resource of list(statement.Resource)) {
      const value = text(resource);
      if (resource?.Ref) assert.ok(exact.has(resource.Ref), value);
      else if (resource?.['Fn::GetAtt'])
        assert.deepEqual(resource['Fn::GetAtt'], ['ConsoleCfnServiceRole', 'Arn']);
      else if (value === '*') {
        // Only listing log groups, in this Region.
        assert.deepEqual(actions(statement), ['logs:DescribeLogGroups']);
        assert.deepEqual(statement.Condition, {
          StringEquals: { 'aws:RequestedRegion': { Ref: 'AWS::Region' } },
        });
      } else if (value.includes('${ConsoleStackName}')) {
        // Named after the console stack (its function, role, logs, static bucket, change sets).
      } else if (value.includes('${AssetsBucketName}/${AssetPrefix}*'))
        assert.deepEqual(actions(statement), ['s3:GetObject', 's3:GetObjectVersion']);
      else if (value.endsWith('::/apis/*/stages"}')) {
        // CreateStage's tagging check: the API id is unknown here; POST on the API is tag-bound.
        assert.equal(statement.Sid, 'TagConsoleStageOnCreation');
        assert.deepEqual(actions(statement), ['apigateway:TagResource']);
        assert.equal(statement.Condition, undefined);
      } else if (/::\/apis(?:\/\*)?"\}$|%2Fv2%2Fapis%2F\*"\}$|distribution\/\*"\}$/u.test(value)) {
        // An id that only exists once created (an API, a distribution): bound by the stack tag.
        const condition = text(statement.Condition);
        assert.ok(
          /aws:(?:Request|Resource)Tag\/authrim:stack/u.test(condition) &&
            condition.includes('"Ref":"ConsoleStackName"'),
          statement.Sid
        );
      } else
        // Not taggable and only created by this stack: origin access controls and header policies.
        assert.match(value, /:(origin-access-control|response-headers-policy)\/\*"\}$/u, value);
    }
});

test('the function: the pinned layer only, the boundary caps it at its own logs', () => {
  assert.deepEqual(bySid('CreateConsoleFunctionWithPinnedLayerOnly').Condition, {
    'ForAllValues:StringEquals': { 'lambda:Layer': [{ Ref: 'WebAdapterLayerArn' }] },
  });
  assert.deepEqual(bySid('UsePinnedWebAdapterLayer').Resource, { Ref: 'WebAdapterLayerArn' });
  assert.deepEqual(boundary, [
    {
      Effect: 'Allow',
      Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      Resource: {
        'Fn::Sub':
          'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/authrim/aws-console/${ConsoleStackName}:*',
      },
    },
  ]);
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
  assert.deepEqual(statements[0].Condition, {
    ArnEquals: { 'cloudformation:RoleArn': { 'Fn::GetAtt': ['ConsoleCfnServiceRole', 'Arn'] } },
  });
  const pass = statements.find((s) => actions(s).includes('iam:PassRole'));
  assert.deepEqual(pass.Resource, { 'Fn::GetAtt': ['ConsoleCfnServiceRole', 'Arn'] });
  assert.deepEqual(pass.Condition, {
    StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' },
  });
  const s3 = statements.find((s) => actions(s).includes('s3:PutObject'));
  assert.equal(
    s3.Resource['Fn::Sub'],
    'arn:${AWS::Partition}:s3:::${ConsoleStackName}-staticbucket-*/_authrim_admin/immutable/*'
  );
  // No IAM editing, no deletes, no Route 53 or ACM for the operator.
  const operatorActions = statements.flatMap(actions);
  assert.deepEqual(
    operatorActions.filter((action) => action.startsWith('iam:')),
    ['iam:PassRole']
  );
  assert.ok(!operatorActions.some((action) => /Delete|route53|acm:/u.test(action)));
});

test('parameters pin the stack name to the static bucket rule and the exact layer account', () => {
  const p = template.Parameters;
  assert.equal(p.ConsoleStackName.AllowedPattern, '^[a-z][a-z0-9-]{0,35}$');
  assert.match(
    p.WebAdapterLayerArn.AllowedPattern,
    /:753240598075:layer:LambdaAdapterLayerArm64:/u
  );
  assert.match(p.ConsoleCertificateArn.AllowedPattern, /:acm:us-east-1:/u);
  assert.match(p.OperatorRoleName.AllowedPattern, /-operator\$$/u);
});

test('tagged creation: every tag write a new resource needs is allowed by the request tag', () => {
  const stackTag = { 'aws:RequestTag/authrim:stack': { Ref: 'ConsoleStackName' } };
  // HTTP API: CreateApi with Tags is POST /apis plus POST on the new API's /tags/ resource.
  const create = bySid('CreateConsoleHttpApi');
  assert.deepEqual(actions(create), ['apigateway:POST']);
  assert.deepEqual(create.Condition, {
    StringEquals: { ...stackTag, 'apigateway:Request/ApiName': { Ref: 'ConsoleStackName' } },
  });
  const tags = bySid('TagConsoleHttpApiOnCreation');
  assert.deepEqual(actions(tags), ['apigateway:POST']);
  assert.equal(
    tags.Resource['Fn::Sub'],
    'arn:${AWS::Partition}:apigateway:${AWS::Region}::/tags/arn%3A${AWS::Partition}%3Aapigateway%3A${AWS::Region}%3A%3A%2Fv2%2Fapis%2F*'
  );
  assert.deepEqual(tags.Condition, { StringEquals: stackTag });
  // Stage: CreateStage also authorizes apigateway:TagResource on the stage collection.
  const stage = bySid('TagConsoleStageOnCreation');
  assert.equal(
    stage.Resource['Fn::Sub'],
    'arn:${AWS::Partition}:apigateway:${AWS::Region}::/apis/*/stages'
  );
  assert.ok(
    template.Resources.ConsoleCfnServiceRole.Metadata['authrim:StageTaggingPermissionException']
  );
  // Distribution: TagResource is allowed under the request tag, not only on tagged distributions.
  const distribution = bySid('CreateConsoleDistribution');
  assert.deepEqual(actions(distribution), [
    'cloudfront:CreateDistribution',
    'cloudfront:CreateDistributionWithTags',
    'cloudfront:TagResource',
  ]);
  assert.deepEqual(distribution.Condition, { StringEquals: stackTag });
  // Function, role and log group: tagging on the exact console names, no tag condition.
  for (const [sid, action] of [
    ['ManageConsoleFunction', 'lambda:TagResource'],
    ['ManageOnlyConsoleRoleInlinePolicy', 'iam:TagRole'],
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
    'cloudfront:DeleteDistribution',
    'cloudfront:DeleteOriginAccessControl',
    'cloudfront:DeleteResponseHeadersPolicy',
    'apigateway:DELETE',
    'lambda:DeleteFunction',
    'lambda:RemovePermission',
    'iam:DeleteRole',
    'iam:DeleteRolePolicy',
    's3:DeleteBucketPolicy',
    'logs:GetDataProtectionPolicy',
  ])
    assert.ok(allowed.has(action), action);
  // Deleting a distribution is limited to the console's tagged one.
  assert.deepEqual(bySid('ManageOnlyConsoleTaggedDistribution').Condition, {
    StringEquals: { 'aws:ResourceTag/authrim:stack': { Ref: 'ConsoleStackName' } },
  });
});
