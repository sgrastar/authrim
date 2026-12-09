import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';

const body = await readFile(
  new URL('../deploy/admin-console-workload.yaml', import.meta.url),
  'utf8'
);
const template = parse(body);
const resources = template.Resources;
const fn = resources.ConsoleFunction.Properties;
const variables = fn.Environment.Variables;

test('the function runs the adapter-node server behind the pinned Web Adapter layer', () => {
  assert.equal(fn.Runtime, 'nodejs24.x');
  assert.deepEqual(fn.Architectures, ['arm64']);
  assert.equal(fn.Handler, 'run.sh');
  assert.deepEqual(fn.Layers, [{ Ref: 'WebAdapterLayerArn' }]);
  assert.equal(fn.VpcConfig, undefined);
  assert.equal(variables.AWS_LAMBDA_EXEC_WRAPPER, '/opt/bootstrap');
  assert.equal(variables.AWS_LWA_PORT, variables.PORT);
  assert.equal(variables.HOST, '127.0.0.1');
  assert.equal(variables.BODY_SIZE_LIMIT, '6M');
  assert.equal(variables.AWS_LWA_READINESS_CHECK_PATH, '/admin/login');
  assert.equal(fn.Code.S3ObjectVersion.Ref, 'ConsoleArtifactObjectVersion');
});

test('required environment keys are present and the private key is never a variable', () => {
  for (const key of [
    'ORIGIN',
    'API_BACKEND_URL',
    'PUBLIC_API_BASE_URL',
    'PUBLIC_AUTHRIM_ISSUER',
    'ADMIN_UI_BFF_CLIENT_ID',
    'ADMIN_UI_BFF_KEY_ID',
    'ADMIN_UI_BFF_SCOPES',
    'AUTHRIM_AWS_CONSOLE_SECRET_ARN',
    'AUTHRIM_AWS_CONSOLE_SECRET_VERSION_ID',
  ])
    assert.ok(key in variables, key);
  assert.ok(!body.includes('ADMIN_UI_BFF_PRIVATE_KEY_PEM'));
  assert.ok(!body.includes('{{resolve:'));
});

test('ORIGIN falls back to the API endpoint without a circular dependency', () => {
  assert.deepEqual(variables.ORIGIN['Fn::If'], [
    'HasConsoleOrigin',
    { Ref: 'ConsoleOrigin' },
    { 'Fn::GetAtt': ['ConsoleApi', 'ApiEndpoint'] },
  ]);
  assert.ok(!JSON.stringify(resources.ConsoleApi).includes('ConsoleFunction'));
});

test('the role only logs and reads the version-pinned secret', () => {
  const [policy] = resources.ConsoleRole.Properties.Policies;
  const statements = policy.PolicyDocument.Statement;
  assert.equal(statements.length, 2);
  assert.deepEqual(statements[0].Action, ['logs:CreateLogStream', 'logs:PutLogEvents']);
  assert.match(
    statements[0].Resource['Fn::Sub'],
    /log-group:\/authrim\/aws-console\/\$\{AWS::StackName\}:\*$/u
  );
  const [condition, secret, none] = statements[1]['Fn::If'];
  assert.equal(condition, 'HasSecret');
  assert.deepEqual(none, { Ref: 'AWS::NoValue' });
  assert.equal(secret.Action, 'secretsmanager:GetSecretValue');
  assert.deepEqual(secret.Resource, { Ref: 'ConsoleSecretArn' });
  assert.deepEqual(secret.Condition, {
    StringEquals: { 'secretsmanager:VersionId': { Ref: 'ConsoleSecretVersionId' } },
  });
  assert.ok(!/"Resource":\s*"\*"/u.test(JSON.stringify(template)));
  assert.equal(statements[0].Effect, 'Allow');
});

test('only the root and proxy routes exist', () => {
  const routes = Object.values(resources)
    .filter((resource) => resource.Type === 'AWS::ApiGatewayV2::Route')
    .map((resource) => resource.Properties.RouteKey)
    .sort();
  assert.deepEqual(routes, ['ANY /', 'ANY /{proxy+}']);
  assert.equal(resources.ConsoleApi.Properties.Target, undefined);
});

test('the invoke permission is scoped to this account and API', () => {
  const permission = resources.ConsoleInvokePermission.Properties;
  assert.equal(permission.Principal, 'apigateway.amazonaws.com');
  assert.deepEqual(permission.SourceAccount, { Ref: 'AWS::AccountId' });
  assert.match(permission.SourceArn['Fn::Sub'], /:\$\{ConsoleApi\}\/\*\/\*$/u);
});

test('the log group is retained', () => {
  const group = resources.ConsoleLogGroup;
  assert.equal(group.DeletionPolicy, 'Retain');
  assert.equal(group.UpdateReplacePolicy, 'Retain');
  assert.equal(group.Properties.RetentionInDays, 14);
  assert.deepEqual(fn.LoggingConfig.LogGroup, { Ref: 'ConsoleLogGroup' });
});

test('the layer pattern pins the Web Adapter account and arm64 layer', () => {
  const pattern = new RegExp(template.Parameters.WebAdapterLayerArn.AllowedPattern, 'u');
  assert.equal(template.Parameters.WebAdapterLayerArn.Default, undefined);
  assert.ok(
    pattern.test('arn:aws:lambda:ap-northeast-1:753240598075:layer:LambdaAdapterLayerArm64:30')
  );
  assert.ok(
    !pattern.test('arn:aws:lambda:ap-northeast-1:123456789012:layer:LambdaAdapterLayerArm64:30')
  );
  assert.ok(
    !pattern.test('arn:aws:lambda:ap-northeast-1:753240598075:layer:LambdaAdapterLayerX86:30')
  );
  assert.ok(
    !pattern.test('arn:aws:lambda:ap-northeast-1:753240598075:layer:LambdaAdapterLayerArm64')
  );
});

test('the secret pair and BFF client rules exist', () => {
  assert.ok(template.Rules.SecretPairMustBeComplete);
  const rule = template.Rules.BffClientRequiresKeyAndSecret;
  assert.equal(rule.Assertions.length, 2);
  assert.ok(JSON.stringify(rule).includes('BffKeyId'));
  assert.ok(JSON.stringify(rule).includes('ConsoleSecretArn'));
});

test('outputs expose the API, the effective origin and the function', () => {
  assert.deepEqual(Object.keys(template.Outputs).sort(), [
    'ApiId',
    'ConsoleFunctionArn',
    'ConsoleOrigin',
  ]);
});

test('the code object version is pinned without restricting the opaque S3 version ID', () => {
  const version = template.Parameters.ConsoleArtifactObjectVersion;
  assert.equal(version.AllowedPattern, undefined);
  assert.equal(version.Default, undefined);
  assert.equal(version.MinLength, 1);
  assert.equal(version.MaxLength, 1024);
});
