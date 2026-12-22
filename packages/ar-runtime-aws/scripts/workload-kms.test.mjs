// The serving workload template's private KMS access: a decrypt-only statement bound to the
// signing-key state's context, a matching egress and ingress pair on the foundation KMS endpoint
// group, all behind a condition that is off while the key ARN is empty.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { URL } from 'node:url';
import { parse } from 'yaml';

const customTags = [
  { tag: '!Ref', resolve: (value) => ({ Ref: value }) },
  { tag: '!Sub', resolve: (value) => ({ 'Fn::Sub': value }) },
  { tag: '!GetAtt', resolve: (value) => ({ 'Fn::GetAtt': value.split('.') }) },
  { tag: '!Condition', resolve: (value) => ({ Condition: value }) },
  { tag: '!Not', collection: 'seq', resolve: (value) => ({ 'Fn::Not': value.toJSON() }) },
  { tag: '!And', collection: 'seq', resolve: (value) => ({ 'Fn::And': value.toJSON() }) },
  { tag: '!Or', collection: 'seq', resolve: (value) => ({ 'Fn::Or': value.toJSON() }) },
  { tag: '!Equals', collection: 'seq', resolve: (value) => ({ 'Fn::Equals': value.toJSON() }) },
  { tag: '!If', collection: 'seq', resolve: (value) => ({ 'Fn::If': value.toJSON() }) },
  { tag: '!Join', collection: 'seq', resolve: (value) => ({ 'Fn::Join': value.toJSON() }) },
];
const template = parse(
  await readFile(new URL('../deploy/saml-idp-workload.yaml', import.meta.url), 'utf8'),
  { customTags }
);
const { Parameters: parameters, Resources: resources, Conditions: conditions } = template;

test('the key ARN and the endpoint group are optional and empty by default', () => {
  for (const name of ['SigningKeyKmsKeyArn', 'KmsEndpointSecurityGroupId']) {
    assert.equal(parameters[name].Type, 'String');
    assert.equal(parameters[name].Default, '');
  }
  assert.match('', new RegExp(parameters.SigningKeyKmsKeyArn.AllowedPattern));
  assert.match(
    'arn:aws:kms:ap-northeast-1:123456789012:key/0123abcd-0123-4abc-8def-0123456789ab',
    new RegExp(parameters.SigningKeyKmsKeyArn.AllowedPattern)
  );
  assert.doesNotMatch('alias/authrim', new RegExp(parameters.SigningKeyKmsKeyArn.AllowedPattern));
  assert.match('sg-0123abcd', new RegExp(parameters.KmsEndpointSecurityGroupId.AllowedPattern));
  assert.doesNotMatch(
    'vpce-0123',
    new RegExp(parameters.KmsEndpointSecurityGroupId.AllowedPattern)
  );
});

test('the KMS resources exist only while the key ARN is set', () => {
  assert.deepEqual(conditions.HasSigningKeyStore, {
    'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'SigningKeyKmsKeyArn' }, ''] }],
  });
  for (const name of ['RuntimeKmsPolicy', 'RuntimeKmsEgress', 'RuntimeKmsIngress'])
    assert.equal(resources[name].Condition, 'HasSigningKeyStore', name);
});

test('the serving role may only decrypt and generate data keys under the key, for the key-state purpose', () => {
  const policy = resources.RuntimeKmsPolicy.Properties;
  assert.deepEqual(policy.Roles, [
    { Ref: 'RuntimeRole' },
    {
      'Fn::If': ['HasAdminTaskRole', { Ref: 'AdminTaskRole' }, { Ref: 'AWS::NoValue' }],
    },
  ]);
  assert.deepEqual(policy.PolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Action: ['kms:Decrypt', 'kms:GenerateDataKey'],
      Resource: { Ref: 'SigningKeyKmsKeyArn' },
      Condition: {
        StringEquals: {
          'kms:EncryptionContext:purpose': 'authrim-key-manager-state',
        },
      },
    },
  ]);
});

test('egress and ingress form one TCP 443 pair between the runtime and the endpoint group', () => {
  const egress = resources.RuntimeKmsEgress;
  const ingress = resources.RuntimeKmsIngress;
  assert.equal(egress.Type, 'AWS::EC2::SecurityGroupEgress');
  assert.equal(ingress.Type, 'AWS::EC2::SecurityGroupIngress');
  for (const rule of [egress.Properties, ingress.Properties]) {
    assert.equal(rule.IpProtocol, 'tcp');
    assert.equal(rule.FromPort, 443);
    assert.equal(rule.ToPort, 443);
  }
  assert.deepEqual(egress.Properties.GroupId, { Ref: 'RuntimeSecurityGroup' });
  assert.deepEqual(egress.Properties.DestinationSecurityGroupId, {
    Ref: 'KmsEndpointSecurityGroupId',
  });
  assert.deepEqual(ingress.Properties.GroupId, { Ref: 'KmsEndpointSecurityGroupId' });
  assert.deepEqual(ingress.Properties.SourceSecurityGroupId, { Ref: 'RuntimeSecurityGroup' });
});

test('the key ARN and the endpoint group are required together, in a new environment only', () => {
  const rules = template.Rules;
  const needsEndpoint = rules.RequireKmsEndpointForSigningKeys;
  assert.deepEqual(needsEndpoint.RuleCondition, {
    'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'SigningKeyKmsKeyArn' }, ''] }],
  });
  assert.deepEqual(needsEndpoint.Assertions[0].Assert, {
    'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'KmsEndpointSecurityGroupId' }, ''] }],
  });
  assert.deepEqual(needsEndpoint.Assertions[1].Assert, {
    'Fn::Equals': [{ Ref: 'DeploymentKind' }, 'fresh_environment'],
  });
  const unused = rules.RejectUnusedKmsEndpoint;
  assert.deepEqual(unused.RuleCondition, { 'Fn::Equals': [{ Ref: 'SigningKeyKmsKeyArn' }, ''] });
  assert.deepEqual(unused.Assertions[0].Assert, {
    'Fn::Equals': [{ Ref: 'KmsEndpointSecurityGroupId' }, ''],
  });
});
