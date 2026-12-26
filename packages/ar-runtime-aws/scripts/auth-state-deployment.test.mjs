import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';
import {
  HOSTED_TEMPLATE_MAX_BYTES,
  INLINE_TEMPLATE_MAX_BYTES,
  TEMPLATE_STORE_TEMPLATE,
} from './setup-template-store.mjs';

const names = [
  'saml-idp-foundation',
  'saml-idp-bootstrap-roles',
  'saml-browser-access',
  'saml-idp-db-bootstrap',
  'saml-idp-workload',
  'saml-browser-workload',
  'saml-idp-admin-task-roles',
];
const customTags = [
  ...['Ref', 'Sub', 'Condition', 'GetAZs'].map((name) => ({
    tag: `!${name}`,
    resolve: (value) => ({
      [name === 'Ref' || name === 'Condition' ? name : `Fn::${name}`]: value,
    }),
  })),
  { tag: '!GetAtt', resolve: (value) => ({ 'Fn::GetAtt': value.split('.') }) },
  ...['If', 'Not', 'Equals', 'And', 'Or', 'Select', 'Join'].map((name) => ({
    tag: `!${name}`,
    collection: 'seq',
    resolve: (value) => ({ [`Fn::${name}`]: value.toJSON() }),
  })),
];
const bodies = Object.fromEntries(
  await Promise.all(
    names.map(async (name) => [
      name,
      await readFile(new URL(`../deploy/${name}.yaml`, import.meta.url), 'utf8'),
    ])
  )
);
const templates = Object.fromEntries(
  Object.entries(bodies).map(([name, body]) => [name, parse(body, { customTags })])
);
const tableArn = 'arn:aws:dynamodb:ap-northeast-1:123456789012:table/rehearsal-auth-state';
const dataActions = [
  'dynamodb:GetItem',
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
  'dynamodb:ConditionCheckItem',
  'dynamodb:Query',
  'dynamodb:Scan',
  'dynamodb:DescribeTable',
];
const spActions = [
  'dynamodb:GetItem',
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
  'dynamodb:DescribeTable',
];
function evaluate(template, value, parameters) {
  const values = {
    ...Object.fromEntries(Object.entries(template.Parameters).map(([k, v]) => [k, v.Default])),
    ...parameters,
  };
  const visit = (v) => {
    if (Array.isArray(v)) return v.map(visit).filter((item) => item !== undefined);
    if (!v || typeof v !== 'object') return v;
    if (v.Ref) return v.Ref === 'AWS::NoValue' ? undefined : (values[v.Ref] ?? v);
    // `{ Condition: name }` is a condition reference; a statement's Condition block is not.
    if (typeof v.Condition === 'string' && Object.keys(v).length === 1)
      return visit(template.Conditions[v.Condition]);
    if (v['Fn::If']) {
      const [condition, yes, no] = v['Fn::If'];
      return visit(visit(template.Conditions[condition]) ? yes : no);
    }
    if (v['Fn::Equals']) return visit(v['Fn::Equals'][0]) === visit(v['Fn::Equals'][1]);
    if (v['Fn::Not']) return !visit(v['Fn::Not'][0]);
    if (v['Fn::And']) return v['Fn::And'].every(visit);
    if (v['Fn::Or']) return v['Fn::Or'].some(visit);
    return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, visit(item)]));
  };
  return visit(value);
}
function statements(resource) {
  if (resource.Properties.PolicyDocument) return resource.Properties.PolicyDocument.Statement;
  return resource.Properties.Policies.flatMap((policy) => policy.PolicyDocument.Statement);
}
function dynamoStatements(template, resourceName, parameters) {
  return evaluate(template, statements(template.Resources[resourceName]), parameters).filter(
    (statement) => JSON.stringify(statement.Action).includes('dynamodb:')
  );
}

test('PostgreSQL stays the default; DynamoDB table, routes and outputs require explicit selection', () => {
  const template = templates['saml-idp-foundation'];
  assert.equal(template.Parameters.AuthStateBackend.Default, 'postgresql');
  assert.deepEqual(template.Parameters.AuthStateBackend.AllowedValues, ['postgresql', 'dynamodb']);
  for (const backend of ['postgresql', 'dynamodb']) {
    const enabled = backend === 'dynamodb';
    const parameters = { AuthStateBackend: backend };
    for (const name of ['AuthStateTable', 'DynamoDbGatewayEndpoint', 'AuthStateBootstrapEgress']) {
      const condition = template.Resources[name].Condition;
      assert.equal(evaluate(template, { Condition: condition }, parameters), enabled);
    }
    for (const name of ['AuthStateTableArn', 'DynamoDbGatewayPrefixListId']) {
      assert.equal(
        evaluate(template, { Condition: template.Outputs[name].Condition }, parameters),
        enabled
      );
    }
  }
  for (const [backend, prefix, valid] of [
    ['postgresql', '', true],
    ['postgresql', 'pl-12345678', false],
    ['dynamodb', '', false],
    ['dynamodb', 'pl-12345678', true],
  ]) {
    const parameters = { AuthStateBackend: backend, DynamoDbGatewayPrefixListId: prefix };
    assert.equal(
      Object.values(template.Rules).every(
        (rule) =>
          !evaluate(template, rule.RuleCondition, parameters) ||
          rule.Assertions.every((assertion) => evaluate(template, assertion.Assert, parameters))
      ),
      valid
    );
  }
});

test('DynamoDB authentication state is retained, protected, encrypted and uses the runtime key/TTL contract', () => {
  const resource = templates['saml-idp-foundation'].Resources.AuthStateTable;
  assert.equal(resource.Type, 'AWS::DynamoDB::Table');
  assert.equal(resource.DeletionPolicy, 'Retain');
  assert.equal(resource.UpdateReplacePolicy, 'Retain');
  const properties = resource.Properties;
  assert.equal(properties.BillingMode, 'PAY_PER_REQUEST');
  assert.equal(properties.ProvisionedThroughput, undefined);
  assert.equal(properties.DeletionProtectionEnabled, true);
  assert.equal(properties.SSESpecification.SSEEnabled, true);
  assert.equal(properties.PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled, true);
  assert.deepEqual(properties.KeySchema, [
    { AttributeName: 'pk', KeyType: 'HASH' },
    { AttributeName: 'sk', KeyType: 'RANGE' },
  ]);
  assert.deepEqual(properties.AttributeDefinitions, [
    { AttributeName: 'pk', AttributeType: 'S' },
    { AttributeName: 'sk', AttributeType: 'S' },
  ]);
  assert.deepEqual(properties.TimeToLiveSpecification, { AttributeName: 'ttl', Enabled: true });
  assert.deepEqual(properties.TableName, { 'Fn::Sub': '${AWS::StackName}-auth-state' });
});

test('private endpoint and egress do not introduce internet routes or unrelated table access', () => {
  const foundation = templates['saml-idp-foundation'];
  const endpoint = foundation.Resources.DynamoDbGatewayEndpoint;
  assert.equal(endpoint.Properties.VpcEndpointType, 'Gateway');
  assert.deepEqual(endpoint.Properties.ServiceName, {
    'Fn::Sub': 'com.amazonaws.${AWS::Region}.dynamodb',
  });
  assert.deepEqual(endpoint.Properties.RouteTableIds, [
    { Ref: 'PrivateRouteTableA' },
    { Ref: 'PrivateRouteTableB' },
  ]);
  const statement = endpoint.Properties.PolicyDocument.Statement[0];
  assert.deepEqual(statement.Resource, { 'Fn::GetAtt': ['AuthStateTable', 'Arn'] });
  assert.deepEqual(statement.Condition.StringEquals['aws:PrincipalAccount'], {
    Ref: 'AWS::AccountId',
  });
  assert.deepEqual(statement.Action, dataActions);
  for (const [template, name, group] of [
    [foundation, 'AuthStateBootstrapEgress', 'BootstrapSecurityGroup'],
    [templates['saml-idp-workload'], 'AuthStateRuntimeEgress', 'RuntimeSecurityGroup'],
  ]) {
    const properties = template.Resources[name].Properties;
    assert.deepEqual(properties.GroupId, { Ref: group });
    assert.equal(properties.IpProtocol, 'tcp');
    assert.equal(properties.FromPort, 443);
    assert.equal(properties.ToPort, 443);
    assert.deepEqual(properties.DestinationPrefixListId, { Ref: 'DynamoDbGatewayPrefixListId' });
    assert.equal(properties.CidrIp, undefined);
    assert.equal(properties.CidrIpv6, undefined);
  }
  assert.ok(
    !Object.values(foundation.Resources).some((r) =>
      ['AWS::EC2::InternetGateway', 'AWS::EC2::NatGateway', 'AWS::EC2::Route'].includes(r.Type)
    )
  );
});

test('serving and maintenance roles and boundaries grant only selected-table operations when enabled', () => {
  for (const [name, resourceNames] of [
    ['saml-idp-bootstrap-roles', ['RuntimePermissionsBoundary', 'DbBootstrapPermissionsBoundary']],
    ['saml-browser-access', ['BrowserIdpPermissionsBoundary', 'DbBootstrapPermissionsBoundary']],
    ['saml-idp-db-bootstrap', ['JobRole']],
    ['saml-idp-workload', ['RuntimeRole']],
    ['saml-browser-workload', ['IdpRole']],
    ['saml-browser-access', ['BrowserSpPermissionsBoundary']],
    ['saml-browser-workload', ['SpRole']],
  ]) {
    const template = templates[name];
    assert.equal(template.Parameters.AuthStateTableArn.Default, '');
    for (const resource of resourceNames) {
      assert.deepEqual(dynamoStatements(template, resource, {}), []);
      assert.deepEqual(dynamoStatements(template, resource, { AuthStateTableArn: tableArn }), [
        {
          Sid: 'SelectedAuthState',
          Effect: 'Allow',
          Action: resource.includes('Sp') ? spActions : dataActions,
          Resource: tableArn,
        },
      ]);
    }
  }
});

test('foundation service role can manage only the stack-derived table and has no item access', () => {
  const template = templates['saml-idp-bootstrap-roles'];
  const statements = dynamoStatements(template, 'FoundationCfnServiceRole', {});
  assert.equal(statements.length, 1);
  assert.deepEqual(statements[0].Resource, {
    'Fn::Sub':
      'arn:${AWS::Partition}:dynamodb:${AWS::Region}:${AWS::AccountId}:table/${FoundationStackName}-auth-state',
  });
  assert.deepEqual(statements[0].Action, [
    'dynamodb:CreateTable',
    'dynamodb:DeleteTable',
    'dynamodb:UpdateTable',
    'dynamodb:DescribeTable',
    'dynamodb:DescribeContinuousBackups',
    'dynamodb:UpdateContinuousBackups',
    'dynamodb:DescribeTimeToLive',
    'dynamodb:UpdateTimeToLive',
    'dynamodb:ListTagsOfResource',
    'dynamodb:TagResource',
    'dynamodb:UntagResource',
  ]);
});

test('every deploy template is within the size of the template store, and the store within the inline limit', async () => {
  // A template over its limit would only fail on a real deployment.
  const directory = new URL('../deploy/', import.meta.url);
  const files = (await readdir(directory)).filter((file) => file.endsWith('.yaml'));
  assert.ok(files.includes('saml-idp-bootstrap-roles.yaml'));
  assert.ok(files.includes(TEMPLATE_STORE_TEMPLATE));
  for (const file of files) {
    const size = (await stat(new URL(file, directory))).size;
    const limit =
      file === TEMPLATE_STORE_TEMPLATE ? INLINE_TEMPLATE_MAX_BYTES : HOSTED_TEMPLATE_MAX_BYTES;
    assert.ok(size <= limit, `${file}: ${size} bytes`);
  }
});

test('all templates remain within the size limit of the template store', () => {
  for (const [name, body] of Object.entries(bodies)) {
    assert.ok(Buffer.byteLength(body) <= HOSTED_TEMPLATE_MAX_BYTES, name);
    assert.equal(templates[name].Metadata.AWSToolsMetrics.AWSAgentToolkit, 'aws-cloudformation@3');
  }
});

test('admin task roles: the schedule role invokes only the task function; the workload role manages only its schedule', () => {
  const template = templates['saml-idp-admin-task-roles'];
  const sub = (value) => ({ 'Fn::Sub': value });
  assert.deepEqual(Object.keys(template.Resources), [
    'AdminTaskScheduleRole',
    'WorkloadSchedulePolicy',
    'WorkloadAdminDomainPolicy',
    'WorkloadLoginDomainPolicy',
    'WorkloadTenantWildcardDomainPolicy',
    'FoundationLogArchivePolicy',
    'WorkloadAdminTaskRolePolicy',
  ]);
  const role = template.Resources.AdminTaskScheduleRole;
  assert.equal(role.Type, 'AWS::IAM::Role');
  assert.equal(role.Properties.Path, '/authrim-dr/workload/');
  assert.deepEqual(role.Properties.RoleName, sub('${WorkloadStackName}-admin-schedule'));
  assert.equal(Object.hasOwn(role.Properties, 'ManagedPolicyArns'), false);
  assert.deepEqual(role.Properties.AssumeRolePolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Principal: { Service: 'scheduler.amazonaws.com' },
      Action: 'sts:AssumeRole',
      Condition: {
        StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
        ArnEquals: {
          'aws:SourceArn': sub(
            'arn:${AWS::Partition}:scheduler:${AWS::Region}:${AWS::AccountId}:schedule-group/default'
          ),
        },
      },
    },
  ]);
  assert.equal(role.Properties.Policies.length, 1);
  assert.deepEqual(role.Properties.Policies[0].PolicyDocument.Statement, [
    {
      Sid: 'InvokeOnlyAdminTaskFunction',
      Effect: 'Allow',
      Action: 'lambda:InvokeFunction',
      Resource: sub(
        'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:${WorkloadStackName}-admin-task'
      ),
    },
  ]);
  const policy = template.Resources.WorkloadSchedulePolicy;
  assert.equal(policy.Type, 'AWS::IAM::ManagedPolicy');
  assert.equal(policy.Properties.Path, '/authrim-dr/cfn/');
  assert.deepEqual(policy.Properties.Roles, [{ Ref: 'WorkloadCfnServiceRoleName' }]);
  assert.deepEqual(policy.Properties.PolicyDocument.Statement, [
    {
      Sid: 'ManageOnlyAdminTaskSchedule',
      Effect: 'Allow',
      Action: [
        'scheduler:CreateSchedule',
        'scheduler:GetSchedule',
        'scheduler:UpdateSchedule',
        'scheduler:DeleteSchedule',
      ],
      Resource: sub(
        'arn:${AWS::Partition}:scheduler:${AWS::Region}:${AWS::AccountId}:schedule/default/${WorkloadStackName}-admin-task'
      ),
    },
    {
      Sid: 'PassOnlyScheduleRole',
      Effect: 'Allow',
      Action: 'iam:PassRole',
      Resource: { 'Fn::GetAtt': ['AdminTaskScheduleRole', 'Arn'] },
      Condition: { StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' } },
    },
  ]);
  // No wildcard resource anywhere.
  assert.ok(!/"Resource":"\*"/u.test(JSON.stringify(template.Resources)));
  const roleName = new RegExp(template.Parameters.WorkloadCfnServiceRoleName.AllowedPattern, 'u');
  assert.match('fresh-test-bootstrap-workload-cfn', roleName);
  assert.doesNotMatch('fresh-test-bootstrap-foundation-cfn', roleName);
  // The longest workload stack name setup makes (28 + '-workload') fits the role name limit.
  const workload = new RegExp(template.Parameters.WorkloadStackName.AllowedPattern, 'u');
  assert.match(`${'a'.repeat(28)}-workload`, workload);
  assert.doesNotMatch('a'.repeat(50), workload);
  assert.deepEqual(template.Outputs.AdminTaskScheduleRoleArn.Value, {
    'Fn::GetAtt': ['AdminTaskScheduleRole', 'Arn'],
  });
});

test('admin task roles: with a console host of its own, the workload role manages only that domain', () => {
  const template = templates['saml-idp-admin-task-roles'];
  const sub = (value) => ({ 'Fn::Sub': value });
  assert.deepEqual(template.Parameters.AdminHost, {
    Type: 'String',
    Default: '',
    AllowedPattern: templates['saml-idp-bootstrap-roles'].Parameters.IssuerHost.AllowedPattern,
    Description: template.Parameters.AdminHost.Description,
  });
  const policy = template.Resources.WorkloadAdminDomainPolicy;
  assert.equal(policy.Type, 'AWS::IAM::ManagedPolicy');
  assert.equal(policy.Condition, 'HasAdminHost');
  // Off without the host (a shared console and issuer host, as before).
  assert.equal(evaluate(template, { Condition: 'HasAdminHost' }, {}), false);
  assert.equal(
    evaluate(template, { Condition: 'HasAdminHost' }, { AdminHost: 'admin.example.test' }),
    true
  );
  assert.deepEqual(policy.Properties.ManagedPolicyName, sub('${AWS::StackName}-admin-domain'));
  assert.equal(policy.Properties.Path, '/authrim-dr/cfn/');
  assert.deepEqual(policy.Properties.Roles, [{ Ref: 'WorkloadCfnServiceRoleName' }]);
  const domain = 'arn:${AWS::Partition}:apigateway:${AWS::Region}::';
  assert.deepEqual(policy.Properties.PolicyDocument.Statement, [
    {
      Sid: 'ManageOnlyExactAdminDomain',
      Effect: 'Allow',
      Action: [
        'apigateway:GET',
        'apigateway:POST',
        'apigateway:PATCH',
        'apigateway:PUT',
        'apigateway:DELETE',
        'apigateway:AddCertificateToDomain',
        'apigateway:RemoveCertificateFromDomain',
      ],
      Resource: [
        sub(`${domain}/domainnames/\${AdminHost}`),
        sub(`${domain}/domainnames/\${AdminHost}/*`),
        sub(`${domain}/tags/*%2Fdomainnames%2F\${AdminHost}`),
      ],
    },
  ]);
  // The same rights the bootstrap roles stack gives on the issuer host, and nothing else: no
  // condition, no other host, no IAM.
  const issuer = evaluate(
    templates['saml-idp-bootstrap-roles'],
    statements(templates['saml-idp-bootstrap-roles'].Resources.WorkloadCfnServiceRole),
    { IssuerHost: 'auth.example.test' }
  ).find((statement) => statement.Sid === 'ManageOnlyExactIssuerDomain');
  assert.deepEqual(policy.Properties.PolicyDocument.Statement[0].Action, issuer.Action);
  assert.deepEqual(
    policy.Properties.PolicyDocument.Statement[0].Resource.map((r) => r['Fn::Sub']),
    issuer.Resource.map((r) => r['Fn::Sub'].replaceAll('${IssuerHost}', '${AdminHost}'))
  );
  assert.ok(!JSON.stringify(policy).includes('iam:'));
});

test('admin task roles: with a login host of its own, the workload role manages only that domain', () => {
  const template = templates['saml-idp-admin-task-roles'];
  assert.deepEqual(template.Parameters.LoginHost, {
    ...template.Parameters.AdminHost,
    Description: template.Parameters.LoginHost.Description,
  });
  const admin = template.Resources.WorkloadAdminDomainPolicy;
  const login = template.Resources.WorkloadLoginDomainPolicy;
  assert.equal(login.Condition, 'HasLoginHost');
  assert.equal(evaluate(template, { Condition: 'HasLoginHost' }, {}), false);
  assert.equal(
    evaluate(template, { Condition: 'HasLoginHost' }, { LoginHost: 'login.example.test' }),
    true
  );
  assert.deepEqual(login.Properties.ManagedPolicyName, {
    'Fn::Sub': '${AWS::StackName}-login-domain',
  });
  assert.equal(login.Properties.Path, admin.Properties.Path);
  assert.deepEqual(login.Properties.Roles, admin.Properties.Roles);
  // The admin domain's statement with the login host in place of the admin host, nothing else.
  const [statement] = login.Properties.PolicyDocument.Statement;
  assert.equal(login.Properties.PolicyDocument.Statement.length, 1);
  const [adminStatement] = admin.Properties.PolicyDocument.Statement;
  assert.equal(statement.Sid, 'ManageOnlyExactLoginDomain');
  assert.deepEqual(statement.Action, adminStatement.Action);
  assert.deepEqual(
    statement.Resource.map((r) => r['Fn::Sub']),
    adminStatement.Resource.map((r) => r['Fn::Sub'].replaceAll('${AdminHost}', '${LoginHost}'))
  );
});

test('bootstrap roles: the KMS endpoint ingress and the serving decrypt exist only with their bindings', () => {
  const template = templates['saml-idp-bootstrap-roles'];
  const workloadRole = template.Resources.WorkloadCfnServiceRole;
  const boundary = template.Resources.RuntimePermissionsBoundary;
  const group = (id) =>
    `arn:\${AWS::Partition}:ec2:\${AWS::Region}:\${AWS::AccountId}:security-group/\${${id}}`;
  const ingress = (parameters) =>
    evaluate(template, statements(workloadRole), parameters).find(
      (statement) => statement.Sid === 'EditOnlyBoundFoundationIngress'
    );
  const foundation = {
    DatabaseSecurityGroupId: 'sg-db',
    SecretsEndpointSecurityGroupId: 'sg-secrets',
  };
  assert.equal(template.Parameters.KmsEndpointSecurityGroupId.Default, '');
  // A restored tenant (no KMS endpoint group): the two foundation groups, as before.
  assert.deepEqual(ingress(foundation), {
    Sid: 'EditOnlyBoundFoundationIngress',
    Effect: 'Allow',
    Action: ['ec2:AuthorizeSecurityGroupIngress', 'ec2:RevokeSecurityGroupIngress'],
    Resource: [
      { 'Fn::Sub': group('DatabaseSecurityGroupId') },
      { 'Fn::Sub': group('SecretsEndpointSecurityGroupId') },
    ],
  });
  // With the signing-key store: exactly the KMS endpoint group as well, and only that one.
  assert.deepEqual(ingress({ ...foundation, KmsEndpointSecurityGroupId: 'sg-kms' }).Resource, [
    { 'Fn::Sub': group('DatabaseSecurityGroupId') },
    { 'Fn::Sub': group('SecretsEndpointSecurityGroupId') },
    { 'Fn::Sub': group('KmsEndpointSecurityGroupId') },
  ]);
  // Not without the foundation binding.
  assert.equal(ingress({ KmsEndpointSecurityGroupId: 'sg-kms' }), undefined);
  // No other ingress right anywhere in the role.
  assert.equal(
    evaluate(template, statements(workloadRole), {
      ...foundation,
      KmsEndpointSecurityGroupId: 'sg-kms',
    }).filter((statement) => JSON.stringify(statement.Action).includes('Ingress')).length,
    1
  );

  const decrypt = (parameters) =>
    evaluate(template, statements(boundary), parameters).filter((statement) =>
      JSON.stringify(statement).includes('SigningKey')
    );
  assert.deepEqual(decrypt({}), []);
  const key = 'arn:aws:kms:ap-northeast-1:123456789012:key/11111111-2222-4333-8444-555555555555';
  const [statement, ...rest] = decrypt({ DbBootstrapSigningKeyKmsKeyArn: key });
  assert.deepEqual(rest, []);
  assert.deepEqual(statement, {
    Sid: 'BoundSigningKeyStateDecrypt',
    Effect: 'Allow',
    Action: ['kms:Decrypt', 'kms:GenerateDataKey'],
    Resource: key,
    Condition: {
      StringEquals: {
        'kms:EncryptionContext:purpose': 'authrim-key-manager-state',
      },
    },
  });
  // The boundary allows what the serving function's own policy grants, under the same context.
  const runtime = templates['saml-idp-workload'].Resources.RuntimeKmsPolicy.Properties;
  const [granted] = runtime.PolicyDocument.Statement;
  assert.deepEqual(granted.Action, statement.Action);
  assert.deepEqual(granted.Condition, statement.Condition);
  // Only Decrypt and GenerateDataKey under the key-manager-state encryption context.
  const kms = evaluate(template, statements(boundary), {
    DbBootstrapSigningKeyKmsKeyArn: key,
  }).filter((item) => JSON.stringify(item.Action).includes('kms:'));
  assert.ok(!JSON.stringify(kms).includes('CreateKey'));
  assert.deepEqual(
    kms.map((item) => item.Sid),
    ['BoundSigningKeyStateDecrypt']
  );
});

test('workload: the admin task function and its schedule exist only when enabled, beside the serving function', () => {
  const template = templates['saml-idp-workload'];
  const resources = template.Resources;
  assert.deepEqual(template.Parameters.AdminTaskEnabled, {
    Type: 'String',
    Default: 'false',
    AllowedValues: ['true', 'false'],
    Description: template.Parameters.AdminTaskEnabled.Description,
  });
  assert.equal(template.Parameters.AdminTaskScheduleRoleArn.Default, '');
  assert.deepEqual(template.Conditions.HasAdminTask, {
    'Fn::Equals': [{ Ref: 'AdminTaskEnabled' }, 'true'],
  });
  const rule = template.Rules.AdminTaskOnlyForFreshEnvironment;
  assert.deepEqual(rule.RuleCondition, { 'Fn::Equals': [{ Ref: 'AdminTaskEnabled' }, 'true'] });
  assert.deepEqual(
    rule.Assertions.map((assertion) => assertion.Assert),
    [
      { 'Fn::Equals': [{ Ref: 'DeploymentKind' }, 'fresh_environment'] },
      { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'AdminTaskScheduleRoleArn' }, ''] }] },
    ]
  );
  const task = resources.AdminTaskFunction;
  const serving = resources.RuntimeFunction.Properties;
  assert.equal(task.Condition, 'HasAdminTask');
  const properties = task.Properties;
  assert.deepEqual(properties.FunctionName, { 'Fn::Sub': '${AWS::StackName}-admin-task' });
  assert.equal(properties.Timeout, 900);
  assert.equal(properties.ReservedConcurrentExecutions, 1);
  assert.equal(properties.MemorySize, 1024);
  for (const key of ['Runtime', 'Handler', 'Code', 'VpcConfig'])
    assert.deepEqual(properties[key], serving[key], key);
  assert.deepEqual(properties.Role, {
    'Fn::If': [
      'HasAdminTaskRole',
      { 'Fn::GetAtt': ['AdminTaskRole', 'Arn'] },
      { 'Fn::GetAtt': ['RuntimeRole', 'Arn'] },
    ],
  });
  assert.deepEqual(evaluate(template, properties.Role, {}), {
    'Fn::GetAtt': ['RuntimeRole', 'Arn'],
  });
  assert.deepEqual(
    evaluate(template, properties.Role, {
      AdminTaskEnabled: 'true',
      LogArchiveBucketName: 'fresh-test-123456789012-ap-northeast-1-logs',
    }),
    { 'Fn::GetAtt': ['AdminTaskRole', 'Arn'] }
  );
  assert.deepEqual(properties.LoggingConfig.LogGroup, serving.LoggingConfig.LogGroup);
  const {
    AUTHRIM_AWS_ISSUER_ORIGIN: _origin,
    AUTHRIM_AWS_DEPLOYMENT_KIND: _kind,
    // The task contacts no external identity provider, so it is not told of the relay.
    AUTHRIM_AWS_EGRESS_RELAY_FUNCTION_ARN: _relay,
    ...pins
  } = serving.Environment.Variables;
  assert.deepEqual(properties.Environment.Variables, {
    AUTHRIM_AWS_TASK_FUNCTION: 'admin-task',
    ...pins,
    AUTHRIM_AWS_DEPLOYMENT_KIND: 'fresh_environment',
  });
  // No HTTP route reaches it: nothing else references the task function but the schedule,
  // its error alarm and the Deny of the VPC APIs.
  const referencing = Object.entries(resources)
    .filter(([name]) => name !== 'AdminTaskFunction')
    .filter(([, resource]) => JSON.stringify(resource).includes('"AdminTaskFunction"'))
    .map(([name]) => name);
  assert.deepEqual(referencing.sort(), [
    'AdminTaskErrorAlarm',
    'AdminTaskSchedule',
    'DenyFunctionCodeVpcApis',
  ]);
  assert.deepEqual(
    resources.DenyFunctionCodeVpcApis.Properties.PolicyDocument.Statement[0].Condition.ArnEquals[
      'lambda:SourceFunctionArn'
    ],
    [
      { 'Fn::GetAtt': ['RuntimeFunction', 'Arn'] },
      {
        'Fn::If': [
          'HasAdminTask',
          { 'Fn::GetAtt': ['AdminTaskFunction', 'Arn'] },
          { Ref: 'AWS::NoValue' },
        ],
      },
    ]
  );
  const schedule = resources.AdminTaskSchedule;
  assert.equal(schedule.Type, 'AWS::Scheduler::Schedule');
  assert.equal(schedule.Condition, 'HasAdminTask');
  assert.deepEqual(schedule.Properties.Name, { 'Fn::Sub': '${AWS::StackName}-admin-task' });
  assert.equal(schedule.Properties.ScheduleExpression, 'rate(15 minutes)');
  assert.deepEqual(schedule.Properties.FlexibleTimeWindow, { Mode: 'OFF' });
  assert.deepEqual(schedule.Properties.Target, {
    Arn: { 'Fn::GetAtt': ['AdminTaskFunction', 'Arn'] },
    RoleArn: { Ref: 'AdminTaskScheduleRoleArn' },
    Input: '{"authrimTask":"admin-recovery","version":1}',
    RetryPolicy: { MaximumRetryAttempts: 0 },
  });
  assert.deepEqual(JSON.parse(schedule.Properties.Target.Input), {
    authrimTask: 'admin-recovery',
    version: 1,
  });
  assert.match(
    'arn:aws:iam::123456789012:role/authrim-dr/workload/fresh-test-workload-admin-schedule',
    new RegExp(template.Parameters.AdminTaskScheduleRoleArn.AllowedPattern, 'u')
  );
  const metricFilter = resources.AdminTaskFailureMetricFilter;
  assert.equal(metricFilter.Type, 'AWS::Logs::MetricFilter');
  assert.equal(metricFilter.Condition, 'HasAdminTaskAlarm');
  assert.deepEqual(metricFilter.Properties.LogGroupName, { Ref: 'RuntimeLogGroup' });
  assert.equal(
    metricFilter.Properties.FilterPattern,
    '{ $.event = "authrim.aws_admin_task" && $.level = "ERROR" }'
  );
  const alarm = resources.AdminTaskErrorAlarm;
  assert.equal(alarm.Type, 'AWS::CloudWatch::Alarm');
  assert.equal(alarm.Condition, 'HasAdminTaskAlarm');
  assert.equal(alarm.Properties.Metrics[0].Expression, 'SUM([m1, m2])');
});
