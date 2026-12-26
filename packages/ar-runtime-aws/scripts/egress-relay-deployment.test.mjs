// The egress relay's template and what the other templates grant it: the one function with internet
// access is outside the VPC and can read nothing, and only the serving function may call it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { URL, fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'yaml';

const deploy = new URL('../deploy/', import.meta.url);
const scalar = (tag, key, map = (value) => value) => ({
  tag,
  resolve: (value) => ({ [key]: map(value) }),
});
const sequence = (name) => ({
  tag: `!${name}`,
  collection: 'seq',
  resolve: (value) => ({ [`Fn::${name}`]: value.toJSON() }),
});
const customTags = [
  scalar('!Ref', 'Ref'),
  scalar('!Sub', 'Fn::Sub'),
  scalar('!GetAtt', 'Fn::GetAtt', (value) => value.split('.')),
  scalar('!Condition', 'Condition'),
  ...['Not', 'And', 'Or', 'Equals', 'If', 'Join', 'Select', 'Split', 'Cidr'].map(sequence),
  scalar('!GetAZs', 'Fn::GetAZs'),
];
const template = async (file) =>
  parse(await readFile(new URL(file, deploy), 'utf8'), { customTags });
const relay = await template('egress-relay.yaml');
const roles = await template('saml-idp-bootstrap-roles.yaml');
const workload = await template('saml-idp-workload.yaml');
const database = await template('saml-idp-db-bootstrap.yaml');
const FUNCTION_ARN = 'arn:aws:lambda:ap-northeast-1:123456789012:function:fresh-test-relay';

/** Every object in a template that satisfies `match`, with the resource it is in. */
function found(resources, match) {
  const results = [];
  const visit = (value, resource) => {
    if (value === null || typeof value !== 'object') return;
    if (match(value)) results.push({ resource, value });
    for (const item of Object.values(value)) visit(item, resource);
  };
  for (const [name, resource] of Object.entries(resources)) visit(resource, name);
  return results;
}
const invokes = (value) =>
  value.Effect === 'Allow' &&
  [value.Action].flat().some((item) => /^lambda:(?:Invoke|\*)/u.test(item));

test('the relay function is outside the VPC and is told nothing', () => {
  const functions = Object.entries(relay.Resources).filter(
    ([, resource]) => resource.Type === 'AWS::Lambda::Function'
  );
  assert.deepEqual(
    functions.map(([name]) => name),
    ['RelayFunction']
  );
  const { Properties: properties } = relay.Resources.RelayFunction;
  for (const key of ['VpcConfig', 'Environment', 'Layers', 'FileSystemConfigs', 'KmsKeyArn'])
    assert.equal(Object.hasOwn(properties, key), false, key);
  assert.equal(properties.Handler, 'egress-relay.handler');
  // Longer than the longest request the relay takes, and no longer than its caller waits
  // (src/egress/request-deadline.test.ts ties these to the serving function's limits).
  assert.ok(properties.Timeout > 25 && properties.Timeout <= 27);
  assert.deepEqual(properties.ReservedConcurrentExecutions, { Ref: 'ReservedConcurrency' });
  // No URL, permission or event source makes it callable by anything else.
  assert.deepEqual([...new Set(Object.values(relay.Resources).map(({ Type }) => Type))].sort(), [
    'AWS::EC2::SecurityGroup',
    'AWS::EC2::VPCEndpoint',
    'AWS::IAM::Role',
    'AWS::Lambda::Function',
    'AWS::Logs::LogGroup',
  ]);
});

test('the relay role can write its own log lines and do nothing else', () => {
  const { Properties: properties } = relay.Resources.RelayRole;
  assert.equal(Object.hasOwn(properties, 'ManagedPolicyArns'), false);
  assert.equal(properties.Policies.length, 1);
  assert.deepEqual(properties.Policies[0].PolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      Resource: {
        'Fn::Sub':
          'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:${RelayLogGroup}:*',
      },
    },
  ]);
  assert.deepEqual(properties.AssumeRolePolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Principal: { Service: 'lambda.amazonaws.com' },
      Action: 'sts:AssumeRole',
    },
  ]);
  assert.deepEqual(relay.Resources.RelayFunction.Properties.Role, {
    'Fn::GetAtt': ['RelayRole', 'Arn'],
  });
});

test('the Lambda endpoint is in the private subnets, for one role and one function', () => {
  const { Properties: endpoint } = relay.Resources.LambdaInterfaceEndpoint;
  assert.equal(endpoint.VpcEndpointType, 'Interface');
  assert.deepEqual(endpoint.ServiceName, { 'Fn::Sub': 'com.amazonaws.${AWS::Region}.lambda' });
  assert.equal(endpoint.PrivateDnsEnabled, true);
  assert.deepEqual(endpoint.VpcId, { Ref: 'VpcId' });
  assert.deepEqual(endpoint.SubnetIds, { Ref: 'PrivateSubnetIds' });
  assert.deepEqual(endpoint.SecurityGroupIds, [{ Ref: 'LambdaEndpointSecurityGroup' }]);
  assert.deepEqual(endpoint.PolicyDocument.Statement, [
    {
      Sid: 'ServingFunctionInvokesRelay',
      Effect: 'Allow',
      Principal: '*',
      Action: 'lambda:InvokeFunction',
      Resource: [
        { 'Fn::GetAtt': ['RelayFunction', 'Arn'] },
        { 'Fn::Sub': '${RelayFunction.Arn}:*' },
      ],
      Condition: {
        ArnEquals: {
          'aws:PrincipalArn': {
            'Fn::Sub':
              'arn:${AWS::Partition}:iam::${AWS::AccountId}:role/authrim-dr/workload/${WorkloadStackName}-runtime',
          },
        },
      },
    },
  ]);
  // The named role is the workload stack's serving role.
  const runtime = workload.Resources.RuntimeRole.Properties;
  assert.equal(runtime.Path, '/authrim-dr/workload/');
  assert.deepEqual(runtime.RoleName, { 'Fn::Sub': '${AWS::StackName}-runtime' });
  // The group starts with no way in and no way out.
  const group = relay.Resources.LambdaEndpointSecurityGroup.Properties;
  assert.equal(Object.hasOwn(group, 'SecurityGroupIngress'), false);
  assert.deepEqual(
    group.SecurityGroupEgress.map((rule) => rule.CidrIp),
    ['127.0.0.1/32']
  );
});

test('only the serving role, within its boundary, may invoke the relay', async () => {
  assert.deepEqual(found(workload.Resources, invokes), [
    {
      resource: 'RuntimeEgressRelayPolicy',
      value: {
        Effect: 'Allow',
        Action: 'lambda:InvokeFunction',
        Resource: { Ref: 'EgressRelayFunctionArn' },
        Condition: {
          ArnEquals: { 'lambda:SourceFunctionArn': { 'Fn::GetAtt': ['RuntimeFunction', 'Arn'] } },
        },
      },
    },
  ]);
  const policy = workload.Resources.RuntimeEgressRelayPolicy;
  assert.equal(policy.Condition, 'HasEgressRelay');
  assert.deepEqual(policy.Properties.Roles, [{ Ref: 'RuntimeRole' }]);
  // The boundary names the same one function.
  const bounded = found({ boundary: roles.Resources.RuntimePermissionsBoundary }, invokes);
  assert.deepEqual(
    bounded.map(({ value }) => value),
    [
      {
        Sid: 'BoundEgressRelay',
        Effect: 'Allow',
        Action: 'lambda:InvokeFunction',
        Resource: { Ref: 'EgressRelayFunctionArn' },
        Condition: {
          ArnEquals: {
            'lambda:SourceFunctionArn': {
              'Fn::Sub':
                'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:${WorkloadStackName}-serving',
            },
          },
        },
      },
    ]
  );
  // No other template grants anything on the relay, by parameter or by its role's path.
  const allowed = ['egress-relay.yaml', 'saml-idp-bootstrap-roles.yaml', 'saml-idp-workload.yaml'];
  for (const file of (await readdir(deploy)).filter((name) => name.endsWith('.yaml')))
    if (!allowed.includes(file))
      assert.doesNotMatch(
        await readFile(new URL(file, deploy), 'utf8'),
        /EgressRelayFunctionArn|authrim-dr\/relay/u,
        file
      );
});

test('the boundary alone refuses the relay to any function but the serving one', () => {
  const values = {
    'AWS::Partition': 'aws',
    'AWS::Region': 'ap-northeast-1',
    'AWS::AccountId': '123456789012',
    'AWS::StackName': 'fresh-test-workload',
    WorkloadStackName: 'fresh-test-workload',
  };
  const fill = (text) => text.replace(/\$\{([^}]+)\}/gu, (_all, name) => values[name]);
  const [{ value: bounded }] = found(
    { boundary: roles.Resources.RuntimePermissionsBoundary },
    invokes
  );
  // Whatever the workload's own grant says: an exact match, with no other operator beside it.
  assert.deepEqual(Object.keys(bounded.Condition), ['ArnEquals']);
  const only = fill(bounded.Condition.ArnEquals['lambda:SourceFunctionArn']['Fn::Sub']);
  assert.doesNotMatch(only, /[*?]/u);
  const arn = (name) => `arn:aws:lambda:ap-northeast-1:123456789012:function:${name}`;
  const { FunctionName: name } = workload.Resources.RuntimeFunction.Properties;
  // The name is fixed only where there is a relay: naming an existing function would replace it.
  assert.deepEqual(
    [name['Fn::If'][0], name['Fn::If'][2]],
    ['HasEgressRelay', { Ref: 'AWS::NoValue' }]
  );
  assert.equal(only, arn(fill(name['Fn::If'][1]['Fn::Sub'])));
  const task = workload.Resources.AdminTaskFunction.Properties.FunctionName['Fn::Sub'];
  for (const other of [fill(task), 'fresh-test-workload-other', 'fresh-test-workload-serving-2'])
    assert.notEqual(only, arn(other));
});

test('the workload opens one TCP 443 pair to the endpoint group, and only with a relay', () => {
  const { RuntimeEgressRelayEgress: egress, RuntimeEgressRelayIngress: ingress } =
    workload.Resources;
  for (const rule of [egress, ingress]) {
    assert.equal(rule.Condition, 'HasEgressRelay');
    assert.equal(rule.Properties.IpProtocol, 'tcp');
    assert.equal(rule.Properties.FromPort, 443);
    assert.equal(rule.Properties.ToPort, 443);
  }
  assert.deepEqual(egress.Properties.GroupId, { Ref: 'RuntimeSecurityGroup' });
  assert.deepEqual(egress.Properties.DestinationSecurityGroupId, {
    Ref: 'LambdaEndpointSecurityGroupId',
  });
  assert.deepEqual(ingress.Properties.GroupId, { Ref: 'LambdaEndpointSecurityGroupId' });
  assert.deepEqual(ingress.Properties.SourceSecurityGroupId, { Ref: 'RuntimeSecurityGroup' });
  // The workload's deployment role may edit that group's ingress, once it is named.
  const edit = found(roles.Resources, (value) => value.Sid === 'EditOnlyBoundFoundationIngress');
  assert.equal(edit.length, 1);
  assert.ok(
    edit[0].value.Resource.some(
      (item) =>
        item['Fn::If']?.[0] === 'HasLambdaEndpointSecurityGroup' &&
        item['Fn::If'][1]['Fn::Sub'].endsWith('security-group/${LambdaEndpointSecurityGroupId}')
    )
  );
});

test('the relay parameters are off by default, required together and for a new environment only', () => {
  const unset = { 'Fn::Equals': [{ Ref: 'EgressRelayFunctionArn' }, ''] };
  for (const { Parameters: parameters } of [roles, workload])
    for (const name of ['EgressRelayFunctionArn', 'LambdaEndpointSecurityGroupId'])
      assert.equal(parameters[name].Default, '', name);
  const pattern = new RegExp(workload.Parameters.EgressRelayFunctionArn.AllowedPattern, 'u');
  assert.equal(
    roles.Parameters.EgressRelayFunctionArn.AllowedPattern,
    workload.Parameters.EgressRelayFunctionArn.AllowedPattern
  );
  assert.match(FUNCTION_ARN, pattern);
  for (const value of [`${FUNCTION_ARN}:1`, `${FUNCTION_ARN}*`, 'fresh-test-relay'])
    assert.doesNotMatch(value, pattern);
  const { RequireLambdaEndpointForRelay: required, RejectUnusedLambdaEndpoint: unused } =
    workload.Rules;
  assert.deepEqual(required.RuleCondition, { 'Fn::Not': [unset] });
  assert.deepEqual(
    required.Assertions.map(({ Assert }) => Assert),
    [
      { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'LambdaEndpointSecurityGroupId' }, ''] }] },
      { 'Fn::Equals': [{ Ref: 'DeploymentKind' }, 'fresh_environment'] },
    ]
  );
  assert.deepEqual(unused.RuleCondition, unset);
  // The job is told that there is a relay and gets no right to it.
  assert.equal(database.Parameters.EgressRelay.Default, 'disabled');
  assert.deepEqual(database.Rules.EgressRelayRequiresFreshEnvironment.Assertions[0].Assert, {
    'Fn::Equals': [{ Ref: 'DeploymentKind' }, 'fresh_environment'],
  });
  assert.deepEqual(
    database.Resources.JobFunction.Properties.Environment.Variables.AUTHRIM_AWS_EGRESS_RELAY,
    { 'Fn::If': ['HasEgressRelay', 'enabled', { Ref: 'AWS::NoValue' }] }
  );
  assert.deepEqual(found(database.Resources, invokes), []);
});

test('the relay package holds the relay bundle alone and is the same for the same bundle', async () => {
  const run = async () =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, [
          fileURLToPath(new URL('package-egress-relay.mjs', import.meta.url)),
        ])
      ).stdout
    );
  // dist is there already: the package's tests run after its build.
  const first = await run();
  assert.deepEqual(first.files, ['egress-relay.mjs']);
  assert.equal(first.handler, relay.Resources.RelayFunction.Properties.Handler);
  assert.equal(first.runtime, relay.Resources.RelayFunction.Properties.Runtime);
  assert.equal((await run()).sha256, first.sha256);
  const bundle = await import(new URL('../dist/egress-relay.mjs', import.meta.url).href);
  assert.equal(typeof bundle.handler, 'function');
});
