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
  assert.equal(variables.AWS_LWA_HOST, '127.0.0.1');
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
  // The origin-verify header moved to the edge stack: no dynamic reference is left here.
  assert.ok(!body.includes('{{resolve:'));
});

test('ORIGIN is the console origin parameter and the stack has no distribution', () => {
  assert.deepEqual(variables.ORIGIN, { Ref: 'ConsoleOrigin' });
  assert.equal(template.Parameters.ConsoleOrigin.Default, undefined);
  assert.ok(!Object.values(resources).some((item) => item.Type.startsWith('AWS::CloudFront::')));
  assert.ok(!Object.values(resources).some((item) => item.Type === 'AWS::S3::BucketPolicy'));
  assert.equal(template.Mappings, undefined);
  for (const name of [
    'PriceClass',
    'ConsoleCertificateArn',
    'AdminApiDomainName',
    'AdminApiOriginVerifySecret',
    'AdminApiOriginVerifySecretArn',
    'AdminApiOriginVerifySecretVersionId',
  ])
    assert.equal(template.Parameters[name], undefined, name);
  assert.ok(!JSON.stringify(resources.ConsoleApi).includes('ConsoleFunction'));
});

test('the static bucket is private, encrypted and retained', () => {
  const bucket = resources.StaticBucket;
  assert.equal(bucket.DeletionPolicy, 'Retain');
  assert.equal(bucket.UpdateReplacePolicy, 'Retain');
  // Generated unless the guided path passes its exact name (granted exactly by the roles stack).
  assert.deepEqual(bucket.Properties.BucketName, {
    'Fn::If': ['HasStaticBucketName', { Ref: 'StaticBucketName' }, { Ref: 'AWS::NoValue' }],
  });
  assert.equal(template.Parameters.StaticBucketName.Default, '');
  assert.deepEqual(bucket.Properties.PublicAccessBlockConfiguration, {
    BlockPublicAcls: true,
    BlockPublicPolicy: true,
    IgnorePublicAcls: true,
    RestrictPublicBuckets: true,
  });
  assert.equal(
    bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0]
      .ServerSideEncryptionByDefault.SSEAlgorithm,
    'AES256'
  );
  assert.equal(bucket.Properties.OwnershipControls.Rules[0].ObjectOwnership, 'BucketOwnerEnforced');
});

test('reserved concurrency defaults to 20', () => {
  assert.equal(template.Parameters.ReservedConcurrency.Default, 20);
  assert.equal(fn.ReservedConcurrentExecutions.Ref, 'ReservedConcurrency');
});

const roleBody = await readFile(
  new URL('../deploy/admin-console-function-role.yaml', import.meta.url),
  'utf8'
);
const roleTemplate = parse(roleBody);

test('the stack holds no IAM resource: the function role is a parameter', () => {
  assert.ok(!Object.values(resources).some((resource) => resource.Type.startsWith('AWS::IAM::')));
  assert.deepEqual(fn.Role, { Ref: 'ConsoleRoleArn' });
  assert.equal(template.Parameters.ConsoleRoleArn.Default, undefined);
  assert.equal(template.Parameters.PermissionsBoundaryArn, undefined);
});

test('the manual path role (admin-console-function-role.yaml) only logs and reads the pinned secret', () => {
  assert.deepEqual(Object.keys(roleTemplate.Resources), ['ConsoleRole']);
  assert.deepEqual(Object.keys(roleTemplate.Outputs), ['ConsoleRoleArn']);
  const role = roleTemplate.Resources.ConsoleRole.Properties;
  assert.deepEqual(role.PermissionsBoundary['Fn::If'][0], 'HasPermissionsBoundary');
  const [policy] = role.Policies;
  const statements = policy.PolicyDocument.Statement;
  assert.equal(statements.length, 2);
  assert.deepEqual(statements[0].Action, ['logs:CreateLogStream', 'logs:PutLogEvents']);
  // The console stack's log group (the function writes there).
  assert.match(
    statements[0].Resource['Fn::Sub'],
    /log-group:\/authrim\/aws-console\/\$\{ConsoleStackName\}:\*$/u
  );
  assert.deepEqual(resources.ConsoleLogGroup.Properties.LogGroupName, {
    'Fn::Sub': '/authrim/aws-console/${AWS::StackName}',
  });
  const [condition, secret, none] = statements[1]['Fn::If'];
  assert.equal(condition, 'HasSecret');
  assert.deepEqual(none, { Ref: 'AWS::NoValue' });
  assert.equal(secret.Action, 'secretsmanager:GetSecretValue');
  assert.deepEqual(secret.Resource, { Ref: 'ConsoleSecretArn' });
  assert.deepEqual(secret.Condition, {
    StringEquals: { 'secretsmanager:VersionId': { Ref: 'ConsoleSecretVersionId' } },
  });
  assert.ok(!/"Resource":\s*"\*"/u.test(JSON.stringify(roleTemplate)));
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

test('outputs expose the API, the origin, the function and what the edge stack reads', () => {
  assert.deepEqual(Object.keys(template.Outputs).sort(), [
    'ApiId',
    'ConsoleFunctionArn',
    'ConsoleOrigin',
    'ConsoleOriginDomainName',
    'StaticAssetsPrefix',
    'StaticBucketDomainName',
    'StaticBucketName',
  ]);
  assert.deepEqual(template.Outputs.ConsoleOriginDomainName.Value, {
    'Fn::Sub': '${ConsoleApi}.execute-api.${AWS::Region}.${AWS::URLSuffix}',
  });
  assert.deepEqual(template.Outputs.StaticBucketDomainName.Value, {
    'Fn::GetAtt': ['StaticBucket', 'RegionalDomainName'],
  });
});

test('the code object version is pinned without restricting the opaque S3 version ID', () => {
  const version = template.Parameters.ConsoleArtifactObjectVersion;
  assert.equal(version.AllowedPattern, undefined);
  assert.equal(version.Default, undefined);
  assert.equal(version.MinLength, 1);
  assert.equal(version.MaxLength, 1024);
});

function dependenciesOf(resource) {
  const names = new Set();
  const visit = (value, key) => {
    if (typeof value === 'string') {
      if (key === 'Ref' || key === 'DependsOn') names.add(value);
      if (key === 'Fn::Sub')
        for (const match of value.matchAll(/\$\{([A-Za-z0-9]+)(?:\.[A-Za-z0-9.]+)?\}/gu))
          names.add(match[1]);
      return;
    }
    if (Array.isArray(value)) {
      if (key === 'Fn::GetAtt' && typeof value[0] === 'string') names.add(value[0]);
      if (key === 'DependsOn') for (const entry of value) names.add(entry);
      if (key === 'Fn::Sub' && typeof value[0] === 'string') visit(value[0], 'Fn::Sub');
      for (const entry of value) if (typeof entry !== 'string') visit(entry, undefined);
      return;
    }
    if (value && typeof value === 'object')
      for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
  };
  visit(resource, undefined);
  return [...names].filter((name) => name in resources);
}

function findCycle(graph) {
  const state = new Map();
  const walk = (name, path) => {
    if (state.get(name) === 'done') return undefined;
    if (state.get(name) === 'open') return [...path.slice(path.indexOf(name)), name];
    state.set(name, 'open');
    for (const next of graph[name] ?? []) {
      const cycle = walk(next, [...path, name]);
      if (cycle) return cycle;
    }
    state.set(name, 'done');
    return undefined;
  };
  for (const name of Object.keys(graph)) {
    const cycle = walk(name, []);
    if (cycle) return cycle;
  }
  return undefined;
}

test('the resource dependency graph has no cycle', () => {
  const graph = Object.fromEntries(
    Object.entries(resources).map(([name, resource]) => [name, dependenciesOf(resource)])
  );
  assert.equal(findCycle(graph), undefined);
  assert.ok(graph.ConsoleIntegration.includes('ConsoleFunction'));
  // The checker itself must see indirect cycles through DependsOn.
  assert.deepEqual(
    findCycle({
      ...graph,
      ConsoleFunction: [...graph.ConsoleFunction, 'ConsoleIntegration'],
    })?.includes('ConsoleIntegration'),
    true
  );
});
