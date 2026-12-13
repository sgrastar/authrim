// The signing-key store opt-in of the setup tooling: input shape, the new-environment requirement,
// the template wiring (parameter, rule, KMS key, job grant and variable, output), the runbook's
// two commands on both enrolment paths, and the unchanged bytes of every configuration without it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { parse } from 'yaml';
import { createSetupConfiguration } from './setup-config.mjs';
import { canonicalSetupJson, setupDigest } from './setup-execution-state.mjs';
import {
  EXECUTION_TEMPLATES,
  executionTemplates,
  NEW_ENVIRONMENT_MODE,
  normalizeExecutionConfig,
} from './setup-execution-plan.mjs';
import { freshEnvironmentRunbook } from './setup-fresh-runbook.mjs';
import {
  SIGNING_KEY_ROLES_STACK,
  SIGNING_KEY_ROLES_TEMPLATE,
  SIGNING_KEY_STORE_MODE,
  normalizeSetupSigningKeyStore,
  signingKeyStoreBootstrapParameters,
  signingKeyStoreEnvironment,
  signingKeyStoreFoundationParameters,
  signingKeyStoreStackParameters,
} from './setup-signing-key-store.mjs';

const account = '123456789012';
const region = 'ap-northeast-1';
const CONSOLE = 'https://console.example.test';
const KEY_ARN = `arn:aws:kms:${region}:${account}:key/0123abcd-0123-4abc-8def-0123456789ab`;
const base = (extra = {}) => ({
  database: 'postgresql',
  accountId: account,
  region,
  name: 'fresh-test',
  mode: 'new-environment',
  role: 'primary',
  bootstrapProfile: 'bootstrap',
  bootstrapPrincipalArn: `arn:aws:iam::${account}:user/operator`,
  operatorProfile: 'operator',
  caBundlePath: '/tmp/ca.pem',
  s3GatewayPrefixListId: 'pl-12345678',
  components: { loginUi: false, adminUi: false },
  ui: { login: { mode: 'disabled' }, admin: { mode: 'external', baseUrl: CONSOLE } },
  adminDatabase: { profile: 'setup' },
  adminApi: { enabled: true, setupEnrolment: 'open' },
  freshEnvironment: {
    environmentName: 'fresh-test',
    certificateArn: `arn:aws:acm:${region}:${account}:certificate/abc-123`,
    inputSecretArn: `arn:aws:secretsmanager:${region}:${account}:secret:fresh-input-abcdef`,
    inputSecretVersionId: 'b'.repeat(32),
  },
  ...extra,
});
const configure = (input) => createSetupConfiguration(input, '/tmp/config-id/config.json');
const digest = (input) => setupDigest(canonicalSetupJson(configure(input)));
const refused = (input, code) => assert.throws(() => configure(input), { code });
const runbook = (config) => {
  const plan = { formatVersion: 2, config };
  return freshEnvironmentRunbook({
    plan,
    planSha256: setupDigest(canonicalSetupJson(plan)),
    paths: { plan: '/tmp/plan.json', state: '/tmp/state.json' },
  });
};
const payload = (step) => JSON.parse(step.command[step.command.indexOf('--payload') + 1]);

test('uses the plan’s new-environment mode value', () => {
  assert.equal(SIGNING_KEY_STORE_MODE, NEW_ENVIRONMENT_MODE);
});

test('a configuration without the opt-in keeps its exact bytes, inputs and runbook', () => {
  // The same digest the admin audit test pins for this input.
  assert.equal(digest(base()), 'fb39ee857ac66e6a2b9838d9ca6f3b29096802290c904883e63c85e9f0cbcc74');
  const config = configure(base());
  assert.equal(Object.hasOwn(config, 'signingKeyStore'), false);
  assert.deepEqual(signingKeyStoreStackParameters(config), {});
  assert.deepEqual(signingKeyStoreFoundationParameters(config), {});
  assert.deepEqual(signingKeyStoreBootstrapParameters(config), {});
  assert.equal(Object.hasOwn(config.stacks, SIGNING_KEY_ROLES_STACK), false);
  assert.deepEqual(executionTemplates(config), EXECUTION_TEMPLATES);
  assert.deepEqual(
    signingKeyStoreEnvironment(config, () => assert.fail('no stack output is read')),
    {}
  );
  assert.ok(!runbook(config).steps.some((step) => /signing-keys$/u.test(step.id)));
});

test('signingKeyStore {} normalises into the plan and selects the stack and job inputs', () => {
  const config = configure(base({ signingKeyStore: {} }));
  assert.deepEqual(config.signingKeyStore, {});
  assert.deepEqual(normalizeExecutionConfig(config), config);
  assert.deepEqual(signingKeyStoreStackParameters(config), { SigningKeyStore: 'enabled' });
  assert.deepEqual(signingKeyStoreFoundationParameters(config), {
    KmsInterfaceEndpoint: 'enabled',
  });
  assert.deepEqual(signingKeyStoreBootstrapParameters(config), {
    DbBootstrapSigningKeyStore: 'enabled',
  });
  // The database service role's KMS rights: a create-only stack named after the bootstrap stack.
  assert.deepEqual(config.stacks[SIGNING_KEY_ROLES_STACK], {
    name: 'fresh-test-bootstrap-kms',
    disposition: 'create',
  });
  assert.deepEqual(executionTemplates(config), {
    ...EXECUTION_TEMPLATES,
    [SIGNING_KEY_ROLES_STACK]: SIGNING_KEY_ROLES_TEMPLATE,
  });
  // The stack exists exactly when the store is selected.
  const stacks = { ...config.stacks };
  delete stacks[SIGNING_KEY_ROLES_STACK];
  assert.throws(() => normalizeExecutionConfig({ ...config, stacks }), {
    code: 'aws_setup_config_invalid',
  });
  // A reused foundation could lack the KMS endpoint without the reuse check noticing.
  assert.throws(
    () =>
      normalizeExecutionConfig({
        ...config,
        stacks: {
          ...config.stacks,
          foundation: {
            ...config.stacks.foundation,
            disposition: 'reuse',
            stackId:
              'arn:aws:cloudformation:ap-northeast-1:123456789012:stack/fresh-test-foundation/1',
            templateSha256: 'a'.repeat(64),
          },
        },
      }),
    { code: 'aws_setup_config_invalid' }
  );
  const withoutStore = { ...config };
  delete withoutStore.signingKeyStore;
  assert.throws(() => normalizeExecutionConfig(withoutStore), {
    code: 'aws_setup_config_invalid',
  });
  assert.deepEqual(
    signingKeyStoreEnvironment(config, () => KEY_ARN),
    { AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: KEY_ARN }
  );
});

test('signingKeyStore refuses any other shape by name', () => {
  for (const signingKeyStore of [
    { enabled: true },
    { kmsKeyArn: KEY_ARN },
    null,
    [],
    'enabled',
    true,
  ])
    refused(base({ signingKeyStore }), 'aws_setup_signing_key_store_invalid');
});

test('signingKeyStore needs a new environment', () => {
  const rest = base();
  delete rest.adminDatabase;
  delete rest.adminApi;
  delete rest.freshEnvironment;
  const rehearsal = { ...rest, mode: 'browser-rehearsal', role: 'secondary' };
  rehearsal.ui = { login: { mode: 'disabled' }, admin: { mode: 'disabled' } };
  refused({ ...rehearsal, signingKeyStore: {} }, 'aws_setup_configuration_input_invalid');
  assert.throws(() => normalizeExecutionConfig({ ...configure(rehearsal), signingKeyStore: {} }), {
    code: 'aws_setup_signing_key_store_requires_new_environment',
  });
  assert.throws(
    () => normalizeSetupSigningKeyStore({ mode: 'existing-issuer', signingKeyStore: {} }),
    { code: 'aws_setup_signing_key_store_requires_new_environment' }
  );
});

test('the runbook prints the two signing-key commands after the other steps', () => {
  const open = runbook(configure(base({ signingKeyStore: {} })));
  const closed = runbook(
    configure(
      base({
        signingKeyStore: {},
        adminDatabase: { profile: 'read_only' },
        adminApi: { enabled: true, setupEnrolment: 'closed' },
      })
    )
  );
  for (const result of [open, closed]) {
    const [initialize, rotate] = result.steps.slice(-2);
    assert.equal(initialize.id, 'initialize-signing-keys');
    assert.equal(rotate.id, 'rotate-signing-keys');
    assert.deepEqual(payload(initialize), {
      action: 'initialize-signing-keys',
      tenantId: 'default',
    });
    assert.deepEqual(payload(rotate), {
      action: 'rotate-signing-keys',
      tenantId: 'default',
      mode: 'routine',
    });
    assert.equal(initialize.identity, 'operator');
    assert.deepEqual(
      result.steps.map((step) => step.step),
      result.steps.map((_step, index) => index + 1)
    );
  }
  assert.equal(open.steps.length, 8);
  assert.equal(closed.steps.length, 4);
});

test('the database bootstrap template wires the parameter, rule, key, grant, variable and output', async () => {
  const template = await readFile(
    new URL('../deploy/saml-idp-db-bootstrap.yaml', import.meta.url),
    'utf8'
  );
  assert.match(
    template,
    /\n {2}SigningKeyStore:\n {4}Type: String\n {4}Default: disabled\n {4}AllowedValues: \[disabled, enabled\]\n/u
  );
  assert.match(
    template,
    /\n {2}SigningKeyStoreRequiresFreshEnvironment:\n {4}RuleCondition: !Equals \[!Ref SigningKeyStore, enabled\]\n {4}Assertions:\n {6}- Assert: !Equals \[!Ref DeploymentKind, fresh_environment\]\n/u
  );
  assert.match(template, /\n {2}HasSigningKeyStore: !Equals \[!Ref SigningKeyStore, enabled\]\n/u);
  assert.match(
    template,
    /\n {2}SigningKeyStateKey:\n {4}Type: AWS::KMS::Key\n {4}Condition: HasSigningKeyStore\n {4}DeletionPolicy: Retain\n {4}UpdateReplacePolicy: Retain\n/u
  );
  assert.match(template, /\n {6}EnableKeyRotation: true\n/u);
  assert.match(
    template,
    /\n {16}- HasSigningKeyStore\n {16}- Effect: Allow\n {18}Action: \[kms:GenerateDataKey, kms:Decrypt\]\n {18}Resource: !GetAtt SigningKeyStateKey\.Arn\n {18}Condition:\n {20}StringEquals:\n {22}kms:EncryptionContext:purpose: authrim-key-manager-state\n/u
  );
  assert.match(
    template,
    /\n {10}AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN:\n {12}!If \[HasSigningKeyStore, !GetAtt SigningKeyStateKey\.Arn, !Ref 'AWS::NoValue'\]\n/u
  );
  assert.match(
    template,
    /\n {2}SigningKeyKmsKeyArn:\n {4}Condition: HasSigningKeyStore\n(?: {4}.*\n)* {4}Value: !GetAtt SigningKeyStateKey\.Arn\n?/u
  );
  // KMS actions appear only in that grant and the key policy's account delegation.
  assert.deepEqual(
    [...template.matchAll(/kms:[A-Za-z*]+/gu)].map((match) => match[0]).sort(),
    ['kms:*', 'kms:Decrypt', 'kms:EncryptionContext', 'kms:GenerateDataKey'].sort()
  );
  assert.ok(Buffer.byteLength(template) < 51_200);
});

test('the foundation template adds the KMS interface endpoint for the bootstrap job only', async () => {
  const template = await readFile(
    new URL('../deploy/saml-idp-foundation.yaml', import.meta.url),
    'utf8'
  );
  assert.match(
    template,
    /\n {2}KmsInterfaceEndpoint:\n {4}Type: String\n {4}Default: disabled\n {4}AllowedValues: \[disabled, enabled\]\n/u
  );
  assert.match(
    template,
    /\n {2}HasKmsInterfaceEndpoint: !Equals \[!Ref KmsInterfaceEndpoint, enabled\]\n/u
  );
  // The endpoint mirrors the Secrets Manager one: both private subnets, private DNS, its own
  // group, retained, and no endpoint policy (the Secrets Manager endpoint has none either).
  const resource = (name) => {
    const start = template.indexOf(`\n  ${name}:\n`);
    assert.ok(start > 0, name);
    const end = template.slice(start + 1).search(/\n\n {2}[A-Za-z]|\nOutputs:/u);
    return template.slice(start, start + 1 + end);
  };
  const endpoint = resource('KmsInterfaceEndpointResource');
  for (const line of [
    'Type: AWS::EC2::VPCEndpoint',
    'Condition: HasKmsInterfaceEndpoint',
    'DeletionPolicy: Retain',
    'VpcEndpointType: Interface',
    "ServiceName: !Sub 'com.amazonaws.${AWS::Region}.kms'",
    'PrivateDnsEnabled: true',
    '- !Ref PrivateSubnetA',
    '- !Ref PrivateSubnetB',
    '- !Ref KmsEndpointSecurityGroup',
  ])
    assert.ok(endpoint.includes(line), line);
  assert.ok(!endpoint.includes('PolicyDocument'));
  const secrets = resource('SecretsInterfaceEndpoint');
  assert.ok(!secrets.includes('PolicyDocument'));
  // Reachable from the bootstrap job's group only, in both directions of the rule pair.
  const ingress = resource('BootstrapKmsIngress');
  assert.ok(ingress.includes('GroupId: !Ref KmsEndpointSecurityGroup'));
  assert.ok(ingress.includes('SourceSecurityGroupId: !Ref BootstrapSecurityGroup'));
  const egress = resource('BootstrapKmsEgress');
  assert.ok(egress.includes('GroupId: !Ref BootstrapSecurityGroup'));
  assert.ok(egress.includes('DestinationSecurityGroupId: !Ref KmsEndpointSecurityGroup'));
  assert.equal([...template.matchAll(/!Ref KmsEndpointSecurityGroup/gu)].length, 4);
  for (const name of [
    'KmsEndpointSecurityGroup',
    'BootstrapKmsIngress',
    'BootstrapKmsEgress',
    'KmsInterfaceEndpointResource',
  ])
    assert.ok(resource(name).includes('Condition: HasKmsInterfaceEndpoint'), name);
  assert.ok(Buffer.byteLength(template) < 51_200);
});

const customTags = [
  ...['Ref', 'Sub', 'Condition'].map((name) => ({
    tag: `!${name}`,
    resolve: (value) => ({
      [name === 'Ref' || name === 'Condition' ? name : `Fn::${name}`]: value,
    }),
  })),
  { tag: '!GetAtt', resolve: (value) => ({ 'Fn::GetAtt': value.split('.') }) },
  ...['If', 'Not', 'Equals', 'And', 'Select'].map((name) => ({
    tag: `!${name}`,
    collection: 'seq',
    resolve: (value) => ({ [`Fn::${name}`]: value.toJSON() }),
  })),
];
const deployTemplate = async (name) => {
  const body = await readFile(new URL(`../deploy/${name}`, import.meta.url), 'utf8');
  assert.ok(Buffer.byteLength(body) <= 51_200, name);
  return parse(body, { customTags });
};
const kmsArn = (suffix) => ({
  'Fn::Sub': `arn:\${AWS::Partition}:kms:\${AWS::Region}:\${AWS::AccountId}:${suffix}`,
});
const STACK_TAG = { 'aws:ResourceTag/authrim:stack': { Ref: 'DbBootstrapStackName' } };

test('the signing-key roles stack grants the database service role the key and alias only', async () => {
  const template = await deployTemplate(SIGNING_KEY_ROLES_TEMPLATE);
  assert.deepEqual(Object.keys(template.Parameters), [
    'DbBootstrapStackName',
    'DbBootstrapCfnServiceRoleName',
  ]);
  assert.equal(
    template.Parameters.DbBootstrapCfnServiceRoleName.AllowedPattern,
    '^[A-Za-z][A-Za-z0-9-]{0,44}-db-bootstrap-cfn$'
  );
  assert.deepEqual(Object.keys(template.Resources), ['DbBootstrapSigningKeyPolicy']);
  const policy = template.Resources.DbBootstrapSigningKeyPolicy;
  assert.equal(policy.Type, 'AWS::IAM::ManagedPolicy');
  assert.equal(policy.DeletionPolicy, 'Retain');
  assert.deepEqual(policy.Properties.Roles, [{ Ref: 'DbBootstrapCfnServiceRoleName' }]);
  const statements = Object.fromEntries(
    policy.Properties.PolicyDocument.Statement.map((statement) => [statement.Sid, statement])
  );
  const requestTag = {
    StringEquals: { 'aws:RequestTag/authrim:stack': { Ref: 'DbBootstrapStackName' } },
    'ForAllValues:StringEquals': { 'aws:TagKeys': ['authrim:stack'] },
  };
  assert.deepEqual(statements, {
    CreateTaggedSigningKeyStateKey: {
      Sid: 'CreateTaggedSigningKeyStateKey',
      Effect: 'Allow',
      Action: 'kms:CreateKey',
      Resource: '*',
      Condition: requestTag,
    },
    TagSigningKeyStateKeyAtCreation: {
      Sid: 'TagSigningKeyStateKeyAtCreation',
      Effect: 'Allow',
      Action: 'kms:TagResource',
      Resource: kmsArn('key/*'),
      Condition: requestTag,
    },
    ManageTaggedSigningKeyStateKey: {
      Sid: 'ManageTaggedSigningKeyStateKey',
      Effect: 'Allow',
      Action: [
        'kms:DescribeKey',
        'kms:GetKeyPolicy',
        'kms:EnableKeyRotation',
        'kms:GetKeyRotationStatus',
        'kms:ListResourceTags',
        'kms:UpdateKeyDescription',
        'kms:CreateAlias',
        'kms:UpdateAlias',
        'kms:DeleteAlias',
      ],
      Resource: kmsArn('key/*'),
      Condition: { StringEquals: STACK_TAG },
    },
    SigningKeyStateAliasOnly: {
      Sid: 'SigningKeyStateAliasOnly',
      Effect: 'Allow',
      Action: ['kms:CreateAlias', 'kms:UpdateAlias', 'kms:DeleteAlias'],
      Resource: kmsArn('alias/${DbBootstrapStackName}-signing-key-state'),
    },
    ListAliasesForAliasReads: {
      Sid: 'ListAliasesForAliasReads',
      Effect: 'Allow',
      Action: 'kms:ListAliases',
      Resource: '*',
    },
  });
  // No deletion of the retained key and no cryptographic use by the service role.
  const actions = Object.values(statements).flatMap((statement) => [statement.Action].flat());
  for (const action of [
    'kms:ScheduleKeyDeletion',
    'kms:Decrypt',
    'kms:GenerateDataKey',
    'kms:Encrypt',
    'kms:CreateGrant',
  ])
    assert.ok(!actions.includes(action), action);
  // The key and alias it covers are the database template's, tagged and named alike.
  const database = await deployTemplate('saml-idp-db-bootstrap.yaml');
  assert.deepEqual(database.Resources.SigningKeyStateKey.Properties.Tags, [
    { Key: 'authrim:stack', Value: { Ref: 'AWS::StackName' } },
  ]);
  assert.deepEqual(database.Resources.SigningKeyStateKeyAlias.Properties.AliasName, {
    'Fn::Sub': 'alias/${AWS::StackName}-signing-key-state',
  });
});

test('the bootstrap roles boundary lets the job use the tagged key under the purpose only', async () => {
  const template = await deployTemplate('saml-idp-bootstrap-roles.yaml');
  assert.deepEqual(template.Parameters.DbBootstrapSigningKeyStore, {
    Type: 'String',
    Default: 'disabled',
    AllowedValues: ['disabled', 'enabled'],
  });
  assert.deepEqual(template.Conditions.HasDbBootstrapSigningKeyStore, {
    'Fn::Equals': [{ Ref: 'DbBootstrapSigningKeyStore' }, 'enabled'],
  });
  const gated =
    template.Resources.DbBootstrapPermissionsBoundary.Properties.PolicyDocument.Statement.filter(
      (statement) => statement['Fn::If']?.[0] === 'HasDbBootstrapSigningKeyStore'
    );
  assert.deepEqual(gated, [
    {
      'Fn::If': [
        'HasDbBootstrapSigningKeyStore',
        {
          Effect: 'Allow',
          Action: ['kms:GenerateDataKey', 'kms:Decrypt'],
          Resource: kmsArn('key/*'),
          Condition: {
            StringEquals: {
              ...STACK_TAG,
              'kms:EncryptionContext:purpose': 'authrim-key-manager-state',
            },
          },
        },
        { Ref: 'AWS::NoValue' },
      ],
    },
  ]);
  // KMS appears nowhere else in the boundary.
  const boundary = JSON.stringify(template.Resources.DbBootstrapPermissionsBoundary);
  assert.equal([...boundary.matchAll(/"kms:[A-Za-z]+"/gu)].length, 2);
});
