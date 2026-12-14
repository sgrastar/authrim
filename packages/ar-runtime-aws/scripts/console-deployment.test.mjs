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
  // The only dynamic reference is the origin-verify header (below): never in the function.
  assert.ok(!JSON.stringify(resources.ConsoleFunction).includes('{{resolve:'));
  assert.equal(body.split('{{resolve:').length, 2);
});

test('ORIGIN falls back to the distribution domain without a circular dependency', () => {
  assert.deepEqual(variables.ORIGIN['Fn::If'], [
    'HasConsoleOrigin',
    { Ref: 'ConsoleOrigin' },
    { 'Fn::Sub': 'https://${ConsoleDistribution.DomainName}' },
  ]);
  assert.ok(!JSON.stringify(resources.ConsoleApi).includes('ConsoleFunction'));
  const distribution = JSON.stringify(resources.ConsoleDistribution);
  assert.ok(!distribution.includes('ConsoleFunction'));
  assert.ok(!distribution.includes('ConsoleIntegration'));
  assert.ok(distribution.includes('ConsoleApi'));
});

const distributionConfig = resources.ConsoleDistribution.Properties.DistributionConfig;
const managed = template.Mappings.ManagedPolicies.Ids;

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
  const control = resources.StaticOriginAccessControl.Properties.OriginAccessControlConfig;
  assert.equal(control.OriginAccessControlOriginType, 's3');
  assert.equal(control.SigningProtocol, 'sigv4');
  assert.equal(control.SigningBehavior, 'always');
});

test('the bucket policy admits only this distribution and requires TLS', () => {
  const [allow, deny] = resources.StaticBucketPolicy.Properties.PolicyDocument.Statement;
  assert.equal(allow.Effect, 'Allow');
  assert.deepEqual(allow.Principal, { Service: 'cloudfront.amazonaws.com' });
  assert.equal(allow.Action, 's3:GetObject');
  assert.deepEqual(allow.Resource, { 'Fn::Sub': '${StaticBucket.Arn}/*' });
  assert.equal(
    allow.Condition.StringEquals['AWS:SourceArn']['Fn::Sub'],
    'arn:${AWS::Partition}:cloudfront::${AWS::AccountId}:distribution/${ConsoleDistribution}'
  );
  assert.equal(deny.Effect, 'Deny');
  assert.deepEqual(deny.Condition, { Bool: { 'aws:SecureTransport': 'false' } });
  assert.equal(resources.StaticBucketPolicy.Properties.PolicyDocument.Statement.length, 2);
});

test('hashed files go to S3 as GET/HEAD only and everything else to the console', () => {
  assert.equal(distributionConfig.Enabled, true);
  assert.equal(distributionConfig.HttpVersion, 'http2and3');
  assert.equal(distributionConfig.IPV6Enabled, true);
  // No alias unless the us-east-1 console certificate is given (see the console-host test).
  assert.deepEqual(distributionConfig.Aliases['Fn::If'][0], 'HasConsoleAlias');
  assert.deepEqual(distributionConfig.Aliases['Fn::If'][2], { Ref: 'AWS::NoValue' });
  assert.equal(template.Parameters.PriceClass.Default, 'PriceClass_200');
  assert.deepEqual(template.Parameters.PriceClass.AllowedValues, [
    'PriceClass_100',
    'PriceClass_200',
    'PriceClass_All',
  ]);
  const origins = Object.fromEntries(distributionConfig.Origins.map((o) => [o.Id, o]));
  assert.deepEqual(origins.static.S3OriginConfig, { OriginAccessIdentity: '' });
  assert.deepEqual(origins.static.OriginPath, { Ref: 'StaticAssetsPrefix' });
  assert.deepEqual(origins.static.DomainName, {
    'Fn::GetAtt': ['StaticBucket', 'RegionalDomainName'],
  });
  assert.equal(origins.console.CustomOriginConfig.OriginProtocolPolicy, 'https-only');
  assert.deepEqual(origins.console.CustomOriginConfig.OriginSSLProtocols, ['TLSv1.2']);
  assert.equal(origins.console.CustomOriginConfig.OriginReadTimeout, 30);

  // The second and third behaviors exist only with AdminApiDomainName (see the console-host test).
  assert.equal(distributionConfig.CacheBehaviors.length, 3);
  const [immutable, ...adminApi] = distributionConfig.CacheBehaviors;
  for (const behavior of adminApi) {
    assert.equal(behavior['Fn::If'][0], 'HasAdminApiOrigin');
    assert.deepEqual(behavior['Fn::If'][2], { Ref: 'AWS::NoValue' });
  }
  assert.equal(immutable.PathPattern, '/_authrim_admin/immutable/*');
  assert.equal(immutable.TargetOriginId, 'static');
  assert.deepEqual(immutable.AllowedMethods, ['GET', 'HEAD']);
  assert.equal(immutable.Compress, true);
  assert.equal(immutable.ViewerProtocolPolicy, 'redirect-to-https');
  assert.equal(immutable.CachePolicyId['Fn::FindInMap'][2], 'CachingOptimized');
  assert.equal(managed.CachingOptimized, '658327ea-f89d-4fab-a63d-7e88639e58f6');
  const headers = resources.StaticResponseHeadersPolicy.Properties.ResponseHeadersPolicyConfig;
  assert.equal(headers.CustomHeadersConfig, undefined);
  assert.equal(headers.SecurityHeadersConfig.ContentTypeOptions.Override, true);
});

test('the default behavior never caches and never forwards Host to API Gateway', () => {
  const behavior = distributionConfig.DefaultCacheBehavior;
  assert.equal(behavior.TargetOriginId, 'console');
  assert.equal(behavior.AllowedMethods.length, 7);
  assert.equal(behavior.Compress, true);
  assert.equal(behavior.ViewerProtocolPolicy, 'redirect-to-https');
  assert.equal(behavior.CachePolicyId['Fn::FindInMap'][2], 'CachingDisabled');
  assert.equal(behavior.OriginRequestPolicyId['Fn::FindInMap'][2], 'AllViewerExceptHostHeader');
  assert.equal(managed.CachingDisabled, '4135ea2d-6df8-44a3-9df3-4b5a84be39ad');
  assert.equal(managed.AllViewerExceptHostHeader, 'b689b0a8-53d0-40ab-baf2-68738e2966ac');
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

test('outputs expose the API, the effective origin and the function', () => {
  assert.deepEqual(Object.keys(template.Outputs).sort(), [
    'ApiId',
    'ConsoleFunctionArn',
    'ConsoleOrigin',
    'DistributionDomainName',
    'DistributionId',
    'StaticAssetsPrefix',
    'StaticBucketName',
  ]);
});

test('the code object version is pinned without restricting the opaque S3 version ID', () => {
  const version = template.Parameters.ConsoleArtifactObjectVersion;
  assert.equal(version.AllowedPattern, undefined);
  assert.equal(version.Default, undefined);
  assert.equal(version.MinLength, 1);
  assert.equal(version.MaxLength, 1024);
});

test('the static origin and behavior are wired to the access control and the headers policy', () => {
  const origin = distributionConfig.Origins.find((entry) => entry.Id === 'static');
  assert.deepEqual(origin.OriginAccessControlId, {
    'Fn::GetAtt': ['StaticOriginAccessControl', 'Id'],
  });
  assert.equal(origin.S3OriginConfig.OriginAccessIdentity, '');
  const behavior = distributionConfig.CacheBehaviors.find(
    (entry) => entry.TargetOriginId === 'static'
  );
  assert.deepEqual(behavior.ResponseHeadersPolicyId, { Ref: 'StaticResponseHeadersPolicy' });
  const policy = resources.StaticResponseHeadersPolicy.Properties.ResponseHeadersPolicyConfig;
  // Error responses get the policy too, so a long Cache-Control must never be set here.
  assert.equal(policy.CustomHeadersConfig, undefined);
  assert.equal(policy.SecurityHeadersConfig.ContentTypeOptions.Override, true);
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
  assert.ok(graph.ConsoleFunction.includes('ConsoleDistribution'));
  assert.ok(graph.ConsoleDistribution.includes('StaticOriginAccessControl'));
  // The checker itself must see indirect cycles through DependsOn.
  assert.deepEqual(
    findCycle({ ...graph, StaticBucket: [...graph.StaticBucket, 'ConsoleFunction'] })?.includes(
      'StaticBucket'
    ),
    true
  );
});

test('the console host carries /api/admin/* to the serving API with Host forwarded, nothing else', () => {
  assert.deepEqual(distributionConfig.Aliases['Fn::If'][1], [
    { 'Fn::Select': [2, { 'Fn::Split': ['/', { Ref: 'ConsoleOrigin' }] }] },
  ]);
  const certificate = distributionConfig.ViewerCertificate['Fn::If'];
  assert.equal(certificate[0], 'HasConsoleAlias');
  assert.deepEqual(certificate[1], {
    AcmCertificateArn: { Ref: 'ConsoleCertificateArn' },
    SslSupportMethod: 'sni-only',
    MinimumProtocolVersion: 'TLSv1.2_2021',
  });
  assert.deepEqual(certificate[2], {
    CloudFrontDefaultCertificate: true,
    MinimumProtocolVersion: 'TLSv1',
  });
  assert.match(template.Parameters.ConsoleCertificateArn.AllowedPattern, /:acm:us-east-1:/u);
  const origin = distributionConfig.Origins.find((item) => item['Fn::If'])['Fn::If'];
  assert.equal(origin[0], 'HasAdminApiOrigin');
  assert.deepEqual(origin[1].DomainName, { Ref: 'AdminApiDomainName' });
  assert.equal(origin[1].CustomOriginConfig.OriginProtocolPolicy, 'https-only');
  assert.deepEqual(origin[1].CustomOriginConfig.OriginSSLProtocols, ['TLSv1.2']);
  const behavior = distributionConfig.CacheBehaviors[1]['Fn::If'][1];
  assert.equal(behavior.PathPattern, '/api/admin/*');
  assert.equal(behavior.TargetOriginId, 'admin-api');
  assert.equal(behavior.ViewerProtocolPolicy, 'https-only');
  assert.equal(behavior.CachePolicyId['Fn::FindInMap'][2], 'CachingDisabled');
  // API Gateway picks the console host's custom domain by Host (all viewer headers); the runtime
  // routes by that domain and takes the client from CloudFront-Viewer-Address, which only this
  // managed policy adds (AllViewer does not).
  assert.equal(behavior.OriginRequestPolicyId['Fn::FindInMap'][2], 'AllViewerAndCloudFrontHeaders');
  assert.equal(managed.AllViewerAndCloudFrontHeaders, '33f36d7e-f396-46d9-90e0-52428a34d9dc');
  // The origin-verify secret: a NoEcho parameter sent as an origin custom header, never an output.
  const secret = template.Parameters.AdminApiOriginVerifySecret;
  assert.equal(secret.NoEcho, true);
  assert.equal(secret.Default, '');
  assert.equal(secret.AllowedPattern, '^$|^[A-Za-z0-9_-]{43,128}$');
  // Or, in its place, a dynamic reference CloudFormation resolves itself: the input secret's
  // awsAdminIngressVerifySecret field at the pinned version, so no tool ever reads the value.
  assert.deepEqual(origin[1].OriginCustomHeaders, [
    {
      HeaderName: 'X-Authrim-Origin-Verify',
      HeaderValue: {
        'Fn::If': [
          'HasOriginVerifySecretReference',
          {
            'Fn::Sub':
              '{{resolve:secretsmanager:${AdminApiOriginVerifySecretArn}:SecretString:awsAdminIngressVerifySecret::${AdminApiOriginVerifySecretVersionId}}}',
          },
          { Ref: 'AdminApiOriginVerifySecret' },
        ],
      },
    },
  ]);
  assert.equal(template.Parameters.AdminApiOriginVerifySecretArn.Default, '');
  assert.equal(template.Parameters.AdminApiOriginVerifySecretVersionId.Default, '');
  assert.ok(!JSON.stringify(template.Outputs ?? {}).includes('AdminApiOriginVerifySecret'));
  const needs = JSON.stringify(template.Rules.AdminApiNeedsOriginVerifySecret);
  assert.ok(needs.includes('"AdminApiOriginVerifySecret"'));
  assert.ok(needs.includes('"AdminApiOriginVerifySecretArn"'));
  // One source only, and the reference always version-pinned.
  const one = JSON.stringify(template.Rules.OriginVerifySecretOneSource);
  assert.ok(one.includes('AdminApiOriginVerifySecretVersionId'));
  assert.equal(template.Rules.OriginVerifySecretOneSource.Assertions.length, 2);
  assert.match(
    'd-abc123.execute-api.ap-northeast-1.amazonaws.com',
    new RegExp(template.Parameters.AdminApiDomainName.AllowedPattern, 'u')
  );
  assert.doesNotMatch(
    'evil.example.test',
    new RegExp(template.Parameters.AdminApiDomainName.AllowedPattern, 'u')
  );
  // The Admin API needs the alias, and the alias needs the origin (deploy-time rules).
  assert.ok(template.Rules.AdminApiNeedsConsoleAlias);
  assert.ok(template.Rules.ConsoleAliasNeedsOrigin);
});

test('the console host carries GET /health/ready, uncached, to the serving API as /api/admin/* is', () => {
  const [, adminApi, ready] = distributionConfig.CacheBehaviors.map((item) => item['Fn::If']?.[1]);
  assert.equal(ready.PathPattern, '/health/ready');
  assert.equal(ready.TargetOriginId, 'admin-api');
  assert.equal(ready.ViewerProtocolPolicy, 'https-only');
  assert.deepEqual(ready.AllowedMethods, ['GET', 'HEAD']);
  assert.deepEqual(ready.CachedMethods, ['GET', 'HEAD']);
  assert.equal(ready.CachePolicyId['Fn::FindInMap'][2], 'CachingDisabled');
  // Same headers as the Admin API: Host selects the custom domain, CloudFront-Viewer-Address the client.
  assert.deepEqual(ready.OriginRequestPolicyId, adminApi.OriginRequestPolicyId);
  assert.deepEqual(ready.CachePolicyId, adminApi.CachePolicyId);
  // No other path reaches the serving API.
  const paths = distributionConfig.CacheBehaviors.filter(
    (item) => item['Fn::If']?.[1]?.TargetOriginId === 'admin-api'
  ).map((item) => item['Fn::If'][1].PathPattern);
  assert.deepEqual(paths, ['/api/admin/*', '/health/ready']);
});
