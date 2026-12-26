// The signing-key store opt-in of the setup tooling: input shape, the new-environment requirement,
// the template wiring (parameter, rule, KMS key, job grant and variable, output), the runbook's
// two commands on both enrolment paths, and the unchanged bytes of every configuration without it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readdir, readFile } from 'node:fs/promises';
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
  SIGNING_KEY_ARN_OUTPUT,
  SIGNING_KEY_STACK,
  SIGNING_KEY_TEMPLATE,
  SIGNING_KEY_STORE_MODE,
  normalizeSetupSigningKeyStore,
  signingKeyStoreBootstrapParameters,
  signingKeyStoreEnvironment,
  signingKeyStoreFoundationParameters,
  signingKeyStoreStackParameters,
} from './setup-signing-key-store.mjs';
import { HOSTED_TEMPLATE_MAX_BYTES } from './setup-template-store.mjs';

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
// The template store and the egress relay, which every new environment gained after these digests
// were pinned, are left out.
const digest = (input) => {
  const config = configure(input);
  const { templateStore: _store, egressRelay: _relay, ...stacks } = config.stacks;
  return setupDigest(canonicalSetupJson({ ...config, stacks }));
};
const refused = (input, code) => assert.throws(() => configure(input), { code });
const runbook = (config) => {
  const plan = { formatVersion: 3, config };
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
  assert.equal(digest(base()), 'd66d0deded7c8ef350d57aa22d28684520710d74e5f79f96bbdcb92403e9f78e');
  const config = configure(base());
  assert.equal(Object.hasOwn(config, 'signingKeyStore'), false);
  const unread = () => assert.fail('no stack output is read');
  assert.deepEqual(signingKeyStoreStackParameters(config, unread), {});
  assert.deepEqual(signingKeyStoreFoundationParameters(config), {});
  assert.deepEqual(signingKeyStoreBootstrapParameters(config, unread), {});
  assert.equal(Object.hasOwn(config.stacks, SIGNING_KEY_STACK), false);
  assert.deepEqual(executionTemplates(config), {
    ...EXECUTION_TEMPLATES,
    templateStore: 'setup-template-store.yaml',
    adminTaskRoles: 'saml-idp-admin-task-roles.yaml',
    egressRelay: 'egress-relay.yaml',
  });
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
  assert.deepEqual(
    signingKeyStoreStackParameters(config, () => KEY_ARN),
    { SigningKeyKmsKeyArn: KEY_ARN }
  );
  assert.deepEqual(signingKeyStoreFoundationParameters(config), {
    KmsInterfaceEndpoint: 'enabled',
  });
  assert.deepEqual(
    signingKeyStoreBootstrapParameters(config, () => KEY_ARN),
    { DbBootstrapSigningKeyKmsKeyArn: KEY_ARN }
  );
  // The KMS key: a create-only stack of the bootstrap administrator, named after its stack.
  assert.deepEqual(config.stacks[SIGNING_KEY_STACK], {
    name: 'fresh-test-bootstrap-kms',
    disposition: 'create',
  });
  assert.deepEqual(executionTemplates(config), {
    ...EXECUTION_TEMPLATES,
    templateStore: 'setup-template-store.yaml',
    adminTaskRoles: 'saml-idp-admin-task-roles.yaml',
    egressRelay: 'egress-relay.yaml',
    [SIGNING_KEY_STACK]: SIGNING_KEY_TEMPLATE,
  });
  // The stack exists exactly when the store is selected.
  const stacks = { ...config.stacks };
  delete stacks[SIGNING_KEY_STACK];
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

test('the database bootstrap template takes the key ARN and grants the job only that key', async () => {
  const template = await readFile(
    new URL('../deploy/saml-idp-db-bootstrap.yaml', import.meta.url),
    'utf8'
  );
  assert.match(
    template,
    /\n {2}SigningKeyKmsKeyArn:\n {4}Type: String\n {4}Default: ''\n {4}AllowedPattern: '\^\$\|\^arn:\(aws\|aws-cn\|aws-us-gov\):kms:\[a-z0-9-\]\+:\[0-9\]\{12\}:key\/\[A-Za-z0-9-\]\+\$'\n/u
  );
  assert.match(
    template,
    /\n {2}SigningKeyStoreRequiresFreshEnvironment:\n {4}RuleCondition: !Not \[!Equals \[!Ref SigningKeyKmsKeyArn, ''\]\]\n {4}Assertions:\n {6}- Assert: !Equals \[!Ref DeploymentKind, fresh_environment\]\n/u
  );
  assert.match(
    template,
    /\n {2}HasSigningKeyStore: !Not \[!Equals \[!Ref SigningKeyKmsKeyArn, ''\]\]\n/u
  );
  assert.match(
    template,
    /\n {16}- HasSigningKeyStore\n {16}- Effect: Allow\n {18}Action: \[kms:GenerateDataKey, kms:Decrypt\]\n {18}Resource: !Ref SigningKeyKmsKeyArn\n {18}Condition:\n {20}StringEquals:\n {22}kms:EncryptionContext:purpose: authrim-key-manager-state\n/u
  );
  assert.match(
    template,
    /\n {10}AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN:\n {12}!If \[HasSigningKeyStore, !Ref SigningKeyKmsKeyArn, !Ref 'AWS::NoValue'\]\n/u
  );
  // No key, alias, enable switch or key output here any more.
  for (const gone of [
    'AWS::KMS::Key',
    'AWS::KMS::Alias',
    '\n  SigningKeyStore:',
    'SigningKeyStateKey',
  ])
    assert.ok(!template.includes(gone), gone);
  assert.deepEqual(
    [...template.matchAll(/kms:[A-Za-z*]+/gu)].map((match) => match[0]).sort(),
    ['kms:Decrypt', 'kms:EncryptionContext', 'kms:GenerateDataKey'].sort()
  );
  assert.ok(Buffer.byteLength(template) < HOSTED_TEMPLATE_MAX_BYTES);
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
  assert.ok(Buffer.byteLength(template) < HOSTED_TEMPLATE_MAX_BYTES);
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
  assert.ok(Buffer.byteLength(body) <= HOSTED_TEMPLATE_MAX_BYTES, name);
  return parse(body, { customTags });
};
const PURPOSE = { 'kms:EncryptionContext:purpose': 'authrim-key-manager-state' };

test('the signing-key stack creates the retained key and alias and grants nothing', async () => {
  const template = await deployTemplate(SIGNING_KEY_TEMPLATE);
  assert.equal(Object.hasOwn(template, 'Parameters'), false);
  assert.deepEqual(Object.keys(template.Resources), [
    'SigningKeyStateKey',
    'SigningKeyStateKeyAlias',
  ]);
  const key = template.Resources.SigningKeyStateKey;
  assert.equal(key.Type, 'AWS::KMS::Key');
  assert.equal(key.DeletionPolicy, 'Retain');
  assert.equal(key.UpdateReplacePolicy, 'Retain');
  assert.equal(key.Properties.EnableKeyRotation, true);
  assert.equal(key.Properties.KeySpec, 'SYMMETRIC_DEFAULT');
  assert.deepEqual(key.Properties.KeyPolicy.Statement, [
    {
      Sid: 'AccountIamPolicies',
      Effect: 'Allow',
      Principal: { AWS: { 'Fn::Sub': 'arn:${AWS::Partition}:iam::${AWS::AccountId}:root' } },
      Action: 'kms:*',
      Resource: '*',
    },
  ]);
  assert.deepEqual(template.Resources.SigningKeyStateKeyAlias, {
    Type: 'AWS::KMS::Alias',
    Properties: {
      AliasName: { 'Fn::Sub': 'alias/${AWS::StackName}-signing-key-state' },
      TargetKeyId: { Ref: 'SigningKeyStateKey' },
    },
  });
  assert.deepEqual(Object.keys(template.Outputs), [SIGNING_KEY_ARN_OUTPUT]);
  assert.deepEqual(template.Outputs[SIGNING_KEY_ARN_OUTPUT].Value, {
    'Fn::GetAtt': ['SigningKeyStateKey', 'Arn'],
  });
});

test('the bootstrap roles boundary lets the job use the exact key under the purpose only', async () => {
  const template = await deployTemplate('saml-idp-bootstrap-roles.yaml');
  assert.deepEqual(template.Parameters.DbBootstrapSigningKeyKmsKeyArn, {
    Type: 'String',
    Default: '',
    AllowedPattern: '^$|^arn:(aws|aws-cn|aws-us-gov):kms:[a-z0-9-]+:[0-9]{12}:key/[A-Za-z0-9-]+$',
  });
  assert.deepEqual(template.Conditions.HasDbBootstrapSigningKey, {
    'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'DbBootstrapSigningKeyKmsKeyArn' }, ''] }],
  });
  const gated =
    template.Resources.DbBootstrapPermissionsBoundary.Properties.PolicyDocument.Statement.filter(
      (statement) => statement['Fn::If']?.[0] === 'HasDbBootstrapSigningKey'
    );
  assert.deepEqual(gated, [
    {
      'Fn::If': [
        'HasDbBootstrapSigningKey',
        {
          Effect: 'Allow',
          Action: ['kms:GenerateDataKey', 'kms:Decrypt'],
          Resource: { Ref: 'DbBootstrapSigningKeyKmsKeyArn' },
          Condition: { StringEquals: PURPOSE },
        },
        { Ref: 'AWS::NoValue' },
      ],
    },
  ]);
  // KMS appears nowhere else in the boundary, and the database service role gets none.
  const boundary = JSON.stringify(template.Resources.DbBootstrapPermissionsBoundary);
  assert.equal([...boundary.matchAll(/"kms:[A-Za-z]+"/gu)].length, 2);
  assert.ok(!JSON.stringify(template.Resources.DbBootstrapCfnServiceRole).includes('kms:'));
});

test('no deploy template grants key creation, tagging or key-policy rights', async () => {
  const directory = new URL('../deploy/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => /\.ya?ml$/u.test(name));
  assert.ok(names.includes(SIGNING_KEY_TEMPLATE));
  for (const name of names) {
    const body = await readFile(new URL(name, directory), 'utf8');
    for (const action of ['kms:TagResource', 'kms:CreateKey', 'kms:PutKeyPolicy'])
      assert.ok(!body.includes(action), `${name}: ${action}`);
    // A kms wildcard only as the signing-key's account-delegating key policy.
    const wildcards = [...body.matchAll(/kms:[A-Za-z]*\*/gu)].length;
    assert.equal(wildcards, name === SIGNING_KEY_TEMPLATE ? 1 : 0, name);
  }
});
