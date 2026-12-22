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
  // The issuer host always, the admin host when it differs, a login host of its own for the
  // login UI's API paths.
  assert.deepEqual(
    ofType('AWS::ApiGatewayV2::DomainName').map(([name]) => name),
    ['IssuerDomain', 'AdminDomain', 'LoginDomain', 'TenantWildcardDomain']
  );
  assert.deepEqual(
    ofType('AWS::ApiGatewayV2::ApiMapping').map(([name]) => name),
    ['RootApiMapping', 'LoginApiMapping', 'AdminApiMapping', 'TenantWildcardApiMapping']
  );
  assert.equal(resources.TenantWildcardDomain.Condition, 'HasTenantWildcardDomain');
  assert.equal(resources.TenantWildcardApiMapping.Condition, 'HasTenantWildcardDomain');
  assert.deepEqual(conditions.HasTenantWildcardDomain, {
    'Fn::Equals': [{ Ref: 'TenantWildcardEnabled' }, 'true'],
  });
  assert.equal(parameters.TenantWildcardEnabled.Default, 'false');
  assert.deepEqual(resources.TenantWildcardDomain.Properties.DomainName, {
    'Fn::Sub': '*.${IssuerHost}',
  });
  assert.equal(resources.LoginDomain.Condition, 'HasSeparateLoginHost');
  assert.equal(resources.LoginApiMapping.Condition, 'HasSeparateLoginHost');
  assert.deepEqual(conditions.HasSeparateLoginHost, {
    'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'LoginHost' }, ''] }],
  });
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
    ['LoginDomain', 'LoginHost', 'LoginCertificateArn'],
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
    ['LoginApiMapping', 'LoginDomain'],
    ['TenantWildcardApiMapping', 'TenantWildcardDomain'],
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

test('a login host of its own is optional, fresh-environment only, distinct, and needs its certificate', () => {
  assert.equal(parameters.LoginHost.Default, '');
  assert.equal(parameters.LoginCertificateArn.Default, '');
  assert.equal(parameters.LoginHost.AllowedPattern, parameters.AdminHost.AllowedPattern);
  assert.equal(
    parameters.LoginCertificateArn.AllowedPattern,
    parameters.AdminCertificateArn.AllowedPattern
  );
  const rule = workload.Rules.SeparateLoginHostNeedsCertificate;
  assert.deepEqual(
    rule.Assertions.map((item) => item.Assert),
    [
      { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'LoginCertificateArn' }, ''] }] },
      { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'LoginHost' }, { Ref: 'IssuerHost' }] }] },
      { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'LoginHost' }, { Ref: 'AdminHost' }] }] },
      { 'Fn::Equals': [{ Ref: 'DeploymentKind' }, 'fresh_environment'] },
    ]
  );
  assert.ok(workload.Rules.LoginCertificateOnlyWithLoginHost);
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
  assert.equal(workload.Outputs.LoginRegionalDomainName.Condition, 'HasSeparateLoginHost');
  assert.deepEqual(workload.Outputs.LoginRegionalDomainName.Value, {
    'Fn::GetAtt': ['LoginDomain', 'RegionalDomainName'],
  });
  assert.equal(
    workload.Outputs.TenantWildcardRegionalDomainName.Condition,
    'HasTenantWildcardDomain'
  );
  assert.deepEqual(workload.Outputs.TenantWildcardRegionalDomainName.Value, {
    'Fn::GetAtt': ['TenantWildcardDomain', 'RegionalDomainName'],
  });
});

test('the workload creates no HTTP API of its own: the foundation API has its execute-api endpoint disabled', () => {
  assert.equal(ofType('AWS::ApiGatewayV2::Api').length, 0);
  assert.deepEqual(workload.Resources.LambdaIntegration.Properties.ApiId, { Ref: 'HttpApiId' });
  const api = foundation.Resources.EmptyHttpApi.Properties;
  assert.equal(api.DisableExecuteApiEndpoint, true);
  assert.equal(api.ProtocolType, 'HTTP');
});
