// The serving workload's public API hosts: one regional custom domain and one API mapping per
// host that carries API paths, and the HTTP API's own endpoint switched off.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { URL } from 'node:url';
import { parse } from 'yaml';

const customTags = [
  { tag: '!Ref', resolve: (value) => ({ Ref: value }) },
  { tag: '!Sub', resolve: (value) => ({ 'Fn::Sub': value }) },
  { tag: '!GetAtt', resolve: (value) => ({ 'Fn::GetAtt': value.split('.') }) },
  { tag: '!Join', collection: 'seq', resolve: (value) => ({ 'Fn::Join': value.toJSON() }) },
  { tag: '!Not', collection: 'seq', resolve: (value) => ({ 'Fn::Not': value.toJSON() }) },
  { tag: '!Equals', collection: 'seq', resolve: (value) => ({ 'Fn::Equals': value.toJSON() }) },
  { tag: '!If', collection: 'seq', resolve: (value) => ({ 'Fn::If': value.toJSON() }) },
];
const load = async (name) =>
  parse(await readFile(new URL(`../deploy/${name}`, import.meta.url), 'utf8'), { customTags });
const workload = await load('saml-idp-workload.yaml');
const foundation = await load('saml-idp-foundation.yaml');
const { Parameters: parameters, Resources: resources, Conditions: conditions } = workload;

const ofType = (type) => Object.entries(resources).filter(([, resource]) => resource.Type === type);

test('one regional custom domain and one mapping per host that carries API paths', () => {
  // The issuer host always, the admin host when it differs; a login-only host carries no API path yet.
  assert.deepEqual(
    ofType('AWS::ApiGatewayV2::DomainName').map(([name]) => name),
    ['IssuerDomain', 'AdminDomain']
  );
  assert.deepEqual(
    ofType('AWS::ApiGatewayV2::ApiMapping').map(([name]) => name),
    ['RootApiMapping', 'AdminApiMapping']
  );
  assert.equal(resources.IssuerDomain.Condition, undefined);
  assert.equal(resources.RootApiMapping.Condition, undefined);
  assert.equal(resources.AdminDomain.Condition, 'HasSeparateAdminHost');
  assert.equal(resources.AdminApiMapping.Condition, 'HasSeparateAdminHost');
  assert.deepEqual(conditions.HasSeparateAdminHost, {
    'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'AdminHost' }, ''] }],
  });
});

test('each domain is regional, mapping-only, TLS 1.2 and bound to its own host and certificate', () => {
  for (const [name, host, certificate] of [
    ['IssuerDomain', 'IssuerHost', 'CertificateArn'],
    ['AdminDomain', 'AdminHost', 'AdminCertificateArn'],
  ]) {
    const properties = resources[name].Properties;
    assert.deepEqual(properties.DomainName, { Ref: host });
    assert.equal(properties.RoutingMode, 'API_MAPPING_ONLY');
    assert.deepEqual(properties.DomainNameConfigurations, [
      { EndpointType: 'REGIONAL', CertificateArn: { Ref: certificate }, SecurityPolicy: 'TLS_1_2' },
    ]);
  }
});

test('each mapping puts its domain on the same API and stage, with no path prefix', () => {
  for (const [name, domain] of [
    ['RootApiMapping', 'IssuerDomain'],
    ['AdminApiMapping', 'AdminDomain'],
  ]) {
    const properties = resources[name].Properties;
    assert.deepEqual(properties.ApiId, { Ref: 'HttpApiId' });
    assert.deepEqual(properties.DomainName, { Ref: domain });
    assert.deepEqual(properties.Stage, { Ref: 'ApiStage' });
    assert.equal(properties.ApiMappingKey, undefined);
    assert.deepEqual(resources[name].DependsOn, [
      'DenyFunctionCodeVpcApis',
      'DefaultRoute',
      'InvokePermission',
    ]);
  }
});

test('the admin host is optional, fresh-environment only, and needs its certificate', () => {
  assert.equal(parameters.AdminHost.Default, '');
  assert.equal(parameters.AdminCertificateArn.Default, '');
  assert.match('console.example.test', new RegExp(parameters.AdminHost.AllowedPattern, 'u'));
  assert.match('', new RegExp(parameters.AdminHost.AllowedPattern, 'u'));
  assert.doesNotMatch('Console.Example.Test', new RegExp(parameters.AdminHost.AllowedPattern, 'u'));
  assert.doesNotMatch(
    'https://console.example.test',
    new RegExp(parameters.AdminHost.AllowedPattern, 'u')
  );
  assert.doesNotMatch(
    'arn:aws:iam::123456789012:role/x',
    new RegExp(parameters.AdminCertificateArn.AllowedPattern, 'u')
  );
  const rule = workload.Rules.SeparateAdminHostNeedsCertificate;
  assert.equal(rule.Assertions.length, 3);
  const text = JSON.stringify(rule);
  assert.ok(text.includes('AdminCertificateArn') && text.includes('fresh_environment'));
  assert.ok(workload.Rules.AdminCertificateOnlyWithAdminHost);
});

test('outputs give the DNS target of every API host', () => {
  assert.deepEqual(workload.Outputs.RegionalDomainName.Value, {
    'Fn::GetAtt': ['IssuerDomain', 'RegionalDomainName'],
  });
  assert.deepEqual(workload.Outputs.RegionalHostedZoneId.Value, {
    'Fn::GetAtt': ['IssuerDomain', 'RegionalHostedZoneId'],
  });
  for (const [name, attribute] of [
    ['AdminRegionalDomainName', 'RegionalDomainName'],
    ['AdminRegionalHostedZoneId', 'RegionalHostedZoneId'],
  ]) {
    assert.equal(workload.Outputs[name].Condition, 'HasSeparateAdminHost');
    assert.deepEqual(workload.Outputs[name].Value, { 'Fn::GetAtt': ['AdminDomain', attribute] });
  }
});

test('the workload creates no HTTP API of its own: the foundation API has its execute-api endpoint disabled', () => {
  assert.equal(ofType('AWS::ApiGatewayV2::Api').length, 0);
  assert.deepEqual(workload.Resources.LambdaIntegration.Properties.ApiId, { Ref: 'HttpApiId' });
  const api = foundation.Resources.EmptyHttpApi.Properties;
  assert.equal(api.DisableExecuteApiEndpoint, true);
  assert.equal(api.ProtocolType, 'HTTP');
});
