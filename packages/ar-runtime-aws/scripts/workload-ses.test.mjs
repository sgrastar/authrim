// The serving workload and foundation templates' opt-in private Amazon SES v2 access:
// disabled by default (`0` extra USD/day), and when opted in provisions the private VPC interface
// endpoint plus scoped `ses:SendEmail` IAM and matching TCP 443 security-group rules.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { URL } from 'node:url';
import { parse } from 'yaml';
import {
  emailDeliveryFoundationParameters,
  emailDeliveryRuntimeBindParameters,
  emailDeliveryWorkloadParameters,
  freshEmailManifest,
  isSesEmailEnabled,
  normalizeSetupEmail,
  normalizeSetupEmailValue,
} from './setup-email-delivery.mjs';

const customTags = [
  { tag: '!Ref', resolve: (value) => ({ Ref: value }) },
  { tag: '!Sub', resolve: (value) => ({ 'Fn::Sub': value }) },
  { tag: '!GetAtt', resolve: (value) => ({ 'Fn::GetAtt': value.split('.') }) },
  { tag: '!GetAZs', resolve: (value) => ({ 'Fn::GetAZs': value }) },
  { tag: '!Condition', resolve: (value) => ({ Condition: value }) },
  { tag: '!Not', collection: 'seq', resolve: (value) => ({ 'Fn::Not': value.toJSON() }) },
  { tag: '!And', collection: 'seq', resolve: (value) => ({ 'Fn::And': value.toJSON() }) },
  { tag: '!Or', collection: 'seq', resolve: (value) => ({ 'Fn::Or': value.toJSON() }) },
  { tag: '!Equals', collection: 'seq', resolve: (value) => ({ 'Fn::Equals': value.toJSON() }) },
  { tag: '!If', collection: 'seq', resolve: (value) => ({ 'Fn::If': value.toJSON() }) },
  { tag: '!Select', collection: 'seq', resolve: (value) => ({ 'Fn::Select': value.toJSON() }) },
  { tag: '!Join', collection: 'seq', resolve: (value) => ({ 'Fn::Join': value.toJSON() }) },
];

const [workload, foundation, bootstrapRoles] = await Promise.all(
  [
    '../deploy/saml-idp-workload.yaml',
    '../deploy/saml-idp-foundation.yaml',
    '../deploy/saml-idp-bootstrap-roles.yaml',
  ].map(async (rel) => parse(await readFile(new URL(rel, import.meta.url), 'utf8'), { customTags }))
);

test('Amazon SES delivery is disabled by default across foundation, bootstrap-roles, and workload', () => {
  assert.equal(foundation.Parameters.SesInterfaceEndpoint.Default, 'disabled');
  assert.deepEqual(foundation.Parameters.SesInterfaceEndpoint.AllowedValues, [
    'disabled',
    'enabled',
  ]);
  assert.equal(bootstrapRoles.Parameters.SesEndpointSecurityGroupId.Default, '');
  assert.equal(workload.Parameters.SesDeliveryEnabled.Default, 'false');
  assert.deepEqual(workload.Parameters.SesDeliveryEnabled.AllowedValues, ['true', 'false']);
  assert.equal(workload.Parameters.SesEndpointSecurityGroupId.Default, '');
  assert.match(
    'sg-0123abcd',
    new RegExp(workload.Parameters.SesEndpointSecurityGroupId.AllowedPattern)
  );
});

test('workload SES resources exist only when SesDeliveryEnabled is true', () => {
  assert.deepEqual(workload.Conditions.HasSesDelivery, {
    'Fn::Equals': [{ Ref: 'SesDeliveryEnabled' }, 'true'],
  });
  for (const name of ['RuntimeSesPolicy', 'RuntimeSesEgress', 'RuntimeSesIngress']) {
    assert.equal(workload.Resources[name].Condition, 'HasSesDelivery', name);
  }
});

test('RuntimeSesPolicy grants only ses:SendEmail on regional identities and configuration sets', () => {
  const policy = workload.Resources.RuntimeSesPolicy.Properties;
  assert.deepEqual(policy.Roles, [
    { Ref: 'RuntimeRole' },
    {
      'Fn::If': ['HasAdminTaskRole', { Ref: 'AdminTaskRole' }, { Ref: 'AWS::NoValue' }],
    },
  ]);
  assert.deepEqual(policy.PolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Action: 'ses:SendEmail',
      Resource: [
        { 'Fn::Sub': 'arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/*' },
        {
          'Fn::Sub':
            'arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:configuration-set/*',
        },
      ],
    },
  ]);
});

test('RuntimeSesEgress and RuntimeSesIngress form one TCP 443 pair with SesEndpointSecurityGroupId', () => {
  const egress = workload.Resources.RuntimeSesEgress;
  const ingress = workload.Resources.RuntimeSesIngress;
  assert.equal(egress.Type, 'AWS::EC2::SecurityGroupEgress');
  assert.equal(ingress.Type, 'AWS::EC2::SecurityGroupIngress');
  for (const rule of [egress.Properties, ingress.Properties]) {
    assert.equal(rule.IpProtocol, 'tcp');
    assert.equal(rule.FromPort, 443);
    assert.equal(rule.ToPort, 443);
  }
  assert.deepEqual(egress.Properties.GroupId, { Ref: 'RuntimeSecurityGroup' });
  assert.deepEqual(egress.Properties.DestinationSecurityGroupId, {
    Ref: 'SesEndpointSecurityGroupId',
  });
  assert.deepEqual(ingress.Properties.GroupId, { Ref: 'SesEndpointSecurityGroupId' });
  assert.deepEqual(ingress.Properties.SourceSecurityGroupId, { Ref: 'RuntimeSecurityGroup' });
});

test('RequireSesEndpointForDelivery and RejectUnusedSesEndpoint enforce symmetric pairing in fresh_environment', () => {
  const { RequireSesEndpointForDelivery: requireEndpoint, RejectUnusedSesEndpoint: rejectUnused } =
    workload.Rules;
  assert.deepEqual(requireEndpoint.RuleCondition, {
    'Fn::Equals': [{ Ref: 'SesDeliveryEnabled' }, 'true'],
  });
  assert.deepEqual(requireEndpoint.Assertions[0].Assert, {
    'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'SesEndpointSecurityGroupId' }, ''] }],
  });
  assert.deepEqual(requireEndpoint.Assertions[1].Assert, {
    'Fn::Equals': [{ Ref: 'DeploymentKind' }, 'fresh_environment'],
  });
  assert.deepEqual(rejectUnused.RuleCondition, {
    'Fn::Equals': [{ Ref: 'SesDeliveryEnabled' }, 'false'],
  });
  assert.deepEqual(rejectUnused.Assertions[0].Assert, {
    'Fn::Equals': [{ Ref: 'SesEndpointSecurityGroupId' }, ''],
  });
});

test('setup-email-delivery normalizes disabled and SES configurations and maps CloudFormation parameters', () => {
  assert.equal(normalizeSetupEmailValue(undefined), undefined);
  assert.deepEqual(normalizeSetupEmailValue({ provider: 'disabled' }), { provider: 'disabled' });
  assert.deepEqual(
    normalizeSetupEmailValue({
      provider: 'ses',
      fromAddress: 'noreply@example.com',
      fromName: 'Authrim Sign-In',
      configurationSetName: 'authrim_transactional',
    }),
    {
      provider: 'ses',
      fromAddress: 'noreply@example.com',
      fromName: 'Authrim Sign-In',
      configurationSetName: 'authrim_transactional',
    }
  );
  assert.throws(() => normalizeSetupEmailValue({ provider: 'ses', fromAddress: 'bad-address' }));
  assert.throws(() =>
    normalizeSetupEmailValue({
      provider: 'ses',
      fromAddress: 'noreply@example.com',
      fromName: 'Header <Inject>',
    })
  );
  assert.throws(() =>
    normalizeSetupEmailValue({
      provider: 'ses',
      fromAddress: 'noreply@example.com',
      fromName: 'Authrim "Support"',
    })
  );
  assert.throws(() =>
    normalizeSetupEmailValue({
      provider: 'ses',
      fromAddress: 'noreply@example.com',
      fromName: 'Authrim \\ Support',
    })
  );
  assert.throws(() =>
    normalizeSetupEmailValue({
      provider: 'ses',
      fromAddress: 'noreply@example.com',
      fromName: '   ',
    })
  );
  assert.throws(() =>
    normalizeSetupEmail({
      mode: 'restore',
      freshEnvironment: { email: { provider: 'ses', fromAddress: 'noreply@example.com' } },
    })
  );

  const disabledCfg = { mode: 'new-environment', freshEnvironment: {} };
  assert.equal(isSesEmailEnabled(disabledCfg), false);
  assert.deepEqual(emailDeliveryFoundationParameters(disabledCfg), {});
  assert.deepEqual(
    emailDeliveryRuntimeBindParameters(disabledCfg, () => 'sg-0123'),
    {}
  );
  assert.deepEqual(
    emailDeliveryWorkloadParameters(disabledCfg, () => 'sg-0123'),
    {}
  );
  assert.equal(freshEmailManifest(disabledCfg), undefined);

  const sesCfg = {
    mode: 'new-environment',
    freshEnvironment: {
      email: {
        provider: 'ses',
        fromAddress: 'noreply@example.com',
        fromName: 'Authrim',
      },
    },
  };
  assert.equal(isSesEmailEnabled(sesCfg), true);
  assert.deepEqual(emailDeliveryFoundationParameters(sesCfg), { SesInterfaceEndpoint: 'enabled' });
  assert.deepEqual(
    emailDeliveryRuntimeBindParameters(sesCfg, () => 'sg-0123abcd'),
    { SesEndpointSecurityGroupId: 'sg-0123abcd' }
  );
  assert.deepEqual(
    emailDeliveryWorkloadParameters(sesCfg, () => 'sg-0123abcd'),
    { SesDeliveryEnabled: 'true', SesEndpointSecurityGroupId: 'sg-0123abcd' }
  );
  assert.deepEqual(freshEmailManifest(sesCfg), {
    formatVersion: 1,
    provider: 'ses',
    fromAddress: 'noreply@example.com',
    fromName: 'Authrim',
  });
});
