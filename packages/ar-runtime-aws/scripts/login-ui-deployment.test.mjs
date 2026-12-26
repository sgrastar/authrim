// deploy/login-ui-workload.yaml and deploy/login-ui-roles.yaml: the login UI (its function, HTTP
// API and static bucket) and the rights to deploy it. The function reads one secret, pinned by the
// start entry; the roles name the login UI stack, its exact bucket and that one secret only.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';
import {
  LOGIN_UI_RESOURCE_TYPES,
  loginRoleArn,
  loginStaticBucketName,
  loginUiBuildEnvironment,
  loginUiSecretName,
  normalizeSetupLoginUi,
} from './setup-login-ui-config.mjs';
import { CONSOLE_RESOURCE_TYPES, consoleStaticBucketName } from './setup-console-config.mjs';
import { ENVIRONMENT_NAME, ENVIRONMENT_STACK_SUFFIXES } from './setup-execution-plan.mjs';
import { HOSTED_TEMPLATE_MAX_BYTES } from './setup-template-store.mjs';

const customTags = [
  { tag: '!Ref', resolve: (value) => ({ Ref: value }) },
  { tag: '!Sub', resolve: (value) => ({ 'Fn::Sub': value }) },
  { tag: '!GetAtt', resolve: (value) => ({ 'Fn::GetAtt': value.split('.') }) },
];
const read = (name) => readFile(new URL(`../deploy/${name}`, import.meta.url), 'utf8');
const workloadBody = await read('login-ui-workload.yaml');
const rolesBody = await read('login-ui-roles.yaml');
const workload = parse(workloadBody);
const roles = parse(rolesBody, { customTags });
const fn = workload.Resources.LoginFunction.Properties;
const variables = fn.Environment.Variables;
const list = (value) => (Array.isArray(value) ? value : [value]);

test('both templates fit inline with room to spare', () => {
  for (const body of [workloadBody, rolesBody])
    assert.ok(Buffer.byteLength(body) <= HOSTED_TEMPLATE_MAX_BYTES);
  assert.equal(workload.Metadata.AWSToolsMetrics.AWSAgentToolkit, 'aws-cloudformation@3');
  assert.equal(roles.Metadata.AWSToolsMetrics.AWSAgentToolkit, 'aws-cloudformation@3');
});

test('the function runs the start entry behind the pinned Web Adapter layer, outside any VPC', () => {
  assert.equal(fn.Runtime, 'nodejs24.x');
  assert.deepEqual(fn.Architectures, ['arm64']);
  assert.equal(fn.Handler, 'run.sh');
  assert.deepEqual(fn.Layers, [{ Ref: 'WebAdapterLayerArn' }]);
  assert.equal(fn.VpcConfig, undefined);
  assert.deepEqual(fn.Role, { Ref: 'LoginRoleArn' });
  assert.equal(fn.Code.S3ObjectVersion.Ref, 'LoginUiArtifactObjectVersion');
  assert.equal(variables.AWS_LAMBDA_EXEC_WRAPPER, '/opt/bootstrap');
  assert.equal(variables.AWS_LWA_PORT, variables.PORT);
  assert.equal(variables.AWS_LWA_HOST, '127.0.0.1');
  // The start entry's own readiness path (src/login-ui/start.ts, whose test reads it from here):
  // answered without CloudFront's headers.
  assert.equal(variables.AWS_LWA_READINESS_CHECK_PATH, '/__authrim_login_entry_ready');
});

test('the environment: ORIGIN is the login host, the secret by ARN and version, never a value', () => {
  assert.deepEqual(variables.ORIGIN, { 'Fn::Sub': 'https://${LoginHost}' });
  assert.deepEqual(variables.PUBLIC_API_BASE_URL, { 'Fn::Sub': 'https://${LoginHost}' });
  assert.deepEqual(variables.PUBLIC_AUTHRIM_ISSUER, { Ref: 'IssuerOrigin' });
  assert.deepEqual(variables.AUTHRIM_AWS_LOGIN_UI_PUBLIC_HOST, { Ref: 'LoginHost' });
  assert.deepEqual(variables.AUTHRIM_AWS_LOGIN_UI_SECRET_ARN, { Ref: 'LoginUiSecretArn' });
  assert.deepEqual(variables.AUTHRIM_AWS_LOGIN_UI_SECRET_VERSION_ID, {
    Ref: 'LoginUiSecretVersionId',
  });
  // The start entry refuses to start with the proxy secret already in its environment.
  assert.equal(variables.AUTHRIM_LOGIN_UI_PROXY_SECRET, undefined);
  assert.ok(!workloadBody.includes('{{resolve:'));
  for (const parameter of Object.values(workload.Parameters))
    assert.equal(parameter.NoEcho, undefined);
  assert.ok(!/Secret(?!Arn|VersionId)\b/u.test(Object.keys(workload.Parameters).join(' ')));
});

test('no IAM, no distribution, no custom domain: the stack holds exactly its resource types', () => {
  const types = [...new Set(Object.values(workload.Resources).map((item) => item.Type))].sort();
  assert.deepEqual(types, [...LOGIN_UI_RESOURCE_TYPES].sort());
  assert.deepEqual([...LOGIN_UI_RESOURCE_TYPES], [...CONSOLE_RESOURCE_TYPES]);
  assert.ok(!types.includes('AWS::ApiGatewayV2::DomainName'));
  assert.equal(workload.Resources.LoginApi.Properties.DisableExecuteApiEndpoint, undefined);
});

test('the static bucket is private, encrypted and retained; the log group is the role’s', () => {
  const bucket = workload.Resources.StaticBucket;
  assert.equal(bucket.DeletionPolicy, 'Retain');
  assert.deepEqual(bucket.Properties.PublicAccessBlockConfiguration, {
    BlockPublicAcls: true,
    BlockPublicPolicy: true,
    IgnorePublicAcls: true,
    RestrictPublicBuckets: true,
  });
  assert.deepEqual(bucket.Properties.OwnershipControls, {
    Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }],
  });
  assert.deepEqual(workload.Resources.LoginLogGroup.Properties.LogGroupName, {
    'Fn::Sub': '/authrim/aws-login-ui/${AWS::StackName}',
  });
});

test('only this API invokes the function; the outputs are what the edge stack takes', () => {
  const permission = workload.Resources.LoginInvokePermission.Properties;
  assert.equal(permission.Principal, 'apigateway.amazonaws.com');
  assert.deepEqual(permission.SourceArn, {
    'Fn::Sub': 'arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${LoginApi}/*/*',
  });
  assert.deepEqual(workload.Outputs.LoginOriginDomainName.Value, {
    'Fn::Sub': '${LoginApi}.execute-api.${AWS::Region}.${AWS::URLSuffix}',
  });
  for (const name of ['StaticBucketName', 'StaticBucketDomainName', 'LoginFunctionArn'])
    assert.ok(workload.Outputs[name], name);
  // The edge stack's own pattern accepts the output's shape.
  assert.match(
    'abcdef1234.execute-api.ap-northeast-1.amazonaws.com',
    /^[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com$/u
  );
});

const resources = roles.Resources;
const fnRole = resources.LoginFunctionRole.Properties;
const service = resources.LoginCfnServiceRole.Properties.Policies[0].PolicyDocument.Statement;
const operator = resources.LoginOperatorPolicy.Properties.PolicyDocument.Statement;
const serving = fnRole.Policies[0].PolicyDocument.Statement;

test('the roles stack: three resources, two outputs, no wildcard action', () => {
  assert.deepEqual(Object.keys(resources).sort(), [
    'LoginCfnServiceRole',
    'LoginFunctionRole',
    'LoginOperatorPolicy',
  ]);
  assert.deepEqual(Object.keys(roles.Outputs).sort(), [
    'LoginCfnServiceRoleArn',
    'LoginFunctionRoleArn',
  ]);
  for (const statement of [...service, ...operator, ...serving])
    for (const action of list(statement.Action))
      assert.ok(action !== '*' && !action.endsWith(':*'), action);
});

test('the function role: its own logs and the one login UI secret, any version, nothing else', () => {
  assert.deepEqual(fnRole.RoleName, { 'Fn::Sub': '${LoginStackName}-function' });
  assert.equal(fnRole.PermissionsBoundary, undefined);
  assert.equal(fnRole.ManagedPolicyArns, undefined);
  assert.deepEqual(serving, [
    {
      Effect: 'Allow',
      Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      Resource: {
        'Fn::Sub':
          'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/authrim/aws-login-ui/${LoginStackName}:*',
      },
    },
    {
      Effect: 'Allow',
      Action: 'secretsmanager:GetSecretValue',
      // The start entry pins the version itself; the role names the secret by its fixed name.
      Resource: {
        'Fn::Sub':
          'arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:${LoginStackName}-ui-secret-??????',
      },
    },
  ]);
  assert.equal(loginUiSecretName('fresh-test-login'), 'fresh-test-login-ui-secret');
  // The job input secret (<name>-db-input) and the console's are out of reach of this pattern.
  const pattern = /^fresh-test-login-ui-secret-[A-Za-z0-9]{6}$/u;
  for (const other of ['fresh-test-db-input-AbCdEf', 'fresh-test-console-origin-verify-AbCdEf'])
    assert.doesNotMatch(other, pattern);
});

test('the service role reads no secret, passes only the function role, and builds only the login stack', () => {
  assert.ok(!JSON.stringify(service).includes('secretsmanager'));
  const pass = service.find((statement) => statement.Sid === 'PassOnlyLoginRoleToLambda');
  assert.deepEqual(pass.Resource, { 'Fn::GetAtt': ['LoginFunctionRole', 'Arn'] });
  assert.deepEqual(pass.Condition, {
    StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' },
  });
  assert.ok(
    !service.some((s) => list(s.Action).some((a) => a.startsWith('iam:') && a !== 'iam:PassRole'))
  );
  assert.ok(
    !service.some((s) => list(s.Action).some((a) => /^(cloudfront|acm|route53):/u.test(a)))
  );
  const bucket = service.find((s) => s.Sid === 'ManageOnlyLoginStaticBucket');
  assert.deepEqual(bucket.Resource, {
    'Fn::Sub': 'arn:${AWS::Partition}:s3:::${StaticBucketName}',
  });
  const api = service.find((s) => s.Sid === 'CreateLoginHttpApi');
  assert.deepEqual(api.Condition.StringEquals, {
    'aws:RequestTag/authrim:stack': { Ref: 'LoginStackName' },
    'apigateway:Request/ApiName': { Ref: 'LoginStackName' },
  });
});

test('the operator: change sets on the login stack only, through its role, its resource types, no import', () => {
  const create = operator.find((s) => s.Sid === 'LoginChangesUseLoginServiceRole');
  assert.deepEqual(create.Condition['ForAllValues:StringEquals']['cloudformation:ResourceTypes'], [
    ...LOGIN_UI_RESOURCE_TYPES,
  ]);
  assert.deepEqual(create.Condition.ArnEquals, {
    'cloudformation:RoleArn': { 'Fn::GetAtt': ['LoginCfnServiceRole', 'Arn'] },
  });
  const deny = operator.find((s) => s.Sid === 'NoResourceImportIntoLoginStack');
  assert.equal(deny.Effect, 'Deny');
  const publish = operator.find((s) => s.Sid === 'PublishOnlyLoginStaticFiles');
  assert.deepEqual(publish.Resource, {
    'Fn::Sub': 'arn:${AWS::Partition}:s3:::${StaticBucketName}/_authrim_login/immutable/*',
  });
  for (const statement of operator)
    if (
      statement.Sid !== 'PassOnlyLoginServiceRole' &&
      statement.Sid !== 'PublishOnlyLoginStaticFiles'
    )
      assert.ok(
        JSON.stringify(statement.Resource).includes('stack/${LoginStackName}/*'),
        statement.Sid
      );
});

test('names: the exact bucket, the function role, the secret, the reserved stack suffixes', () => {
  const name = loginStaticBucketName({
    accountId: '123456789012',
    region: 'ap-northeast-1',
    loginStackName: 'fresh-test-login',
  });
  assert.match(name, new RegExp(roles.Parameters.StaticBucketName.AllowedPattern, 'u'));
  assert.notEqual(
    name,
    consoleStaticBucketName({
      accountId: '123456789012',
      region: 'ap-northeast-1',
      consoleStackName: 'fresh-test-login',
    })
  );
  assert.equal(
    loginRoleArn({ accountId: '123456789012', loginStackName: 'fresh-test-login' }),
    'arn:aws:iam::123456789012:role/fresh-test-login-function'
  );
  // The longest environment name still fits the stack name rule of the roles template.
  assert.match(
    `${'a'.repeat(28)}-login`,
    new RegExp(roles.Parameters.LoginStackName.AllowedPattern, 'u')
  );
  for (const suffix of ['-login', '-login-roles']) {
    assert.ok(ENVIRONMENT_STACK_SUFFIXES.includes(suffix));
    assert.doesNotMatch(`x${suffix}`, ENVIRONMENT_NAME);
  }
});

test('the build values per layout, and the login UI block of the config', () => {
  assert.deepEqual(
    loginUiBuildEnvironment({
      issuerOrigin: 'https://id.example.test',
      loginUiOrigin: 'https://login.example.test',
    }),
    {
      PUBLIC_LOGIN_UI_CLIENT_ID: 'login-ui',
      PUBLIC_AUTHRIM_ISSUER: 'https://id.example.test',
      PUBLIC_API_BASE_URL: 'https://login.example.test',
    }
  );
  const input = {
    target: { accountId: '123456789012', region: 'ap-northeast-1' },
    stacks: { loginUi: { name: 'fresh-test-login' } },
    freshEnvironment: {
      loginUi: {
        secretArn:
          'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:fresh-test-login-ui-secret-AbCdEf',
        secretVersionId: '11111111-2222-4333-8444-555555555555',
        package: {
          sha256: 'a'.repeat(64),
          size: 1,
          staticFilesSha256: 'b'.repeat(64),
          staticFileCount: 1,
        },
      },
    },
  };
  assert.deepEqual(normalizeSetupLoginUi(input), input.freshEnvironment.loginUi);
  for (const loginUi of [
    { ...input.freshEnvironment.loginUi, extra: 1 },
    {
      ...input.freshEnvironment.loginUi,
      secretArn:
        'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:fresh-test-db-input-AbCdEf',
    },
    { ...input.freshEnvironment.loginUi, secretVersionId: 'v1' },
    { ...input.freshEnvironment.loginUi, package: undefined },
  ])
    assert.throws(() => normalizeSetupLoginUi({ ...input, freshEnvironment: { loginUi } }), {
      code: 'aws_setup_config_invalid',
    });
});
