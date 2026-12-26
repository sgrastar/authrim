// The setup's database engine choice: RDS PostgreSQL (unchanged), Aurora PostgreSQL (one cluster,
// one Serverless v2 writer) and Aurora DSQL (refused for the full setup; its probe stays).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import { createSetupConfiguration } from './setup-config.mjs';
import {
  EXECUTION_TEMPLATES,
  executionTemplates,
  normalizeExecutionConfig,
} from './setup-execution-plan.mjs';
import {
  AURORA_CAPACITY_DEFAULTS,
  AURORA_COLD_RESUME_WARNING,
  databaseEngineWarnings,
} from './setup-database-engine.mjs';
import { freshEnvironmentRunbook } from './setup-fresh-runbook.mjs';
import { canonicalSetupJson, setupDigest } from './setup-execution-state.mjs';
import { runExecutionCommand } from './setup-execute.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOSTED_TEMPLATE_MAX_BYTES } from './setup-template-store.mjs';

const account = '123456789012';
const region = 'ap-northeast-1';
const rehearsal = () => ({
  database: 'postgresql',
  accountId: account,
  region,
  name: 'engine-test',
  mode: 'browser-rehearsal',
  role: 'secondary',
  bootstrapProfile: 'bootstrap',
  bootstrapPrincipalArn: `arn:aws:iam::${account}:user/operator`,
  operatorProfile: 'operator',
  caBundlePath: '/tmp/ca.pem',
  s3GatewayPrefixListId: 'pl-12345678',
  components: { loginUi: false, adminUi: false },
  ui: { login: { mode: 'disabled' }, admin: { mode: 'disabled' } },
});
const issuer = () => ({
  ...rehearsal(),
  mode: 'existing-issuer',
  fixture: { directory: '/tmp/fixture', descriptorSha256: 'a'.repeat(64) },
  issuer: {
    host: 'issuer.example.test',
    certificateArn: `arn:aws:acm:${region}:${account}:certificate/abc-123`,
    inputSecretArn: `arn:aws:secretsmanager:${region}:${account}:secret:input-abcdef`,
    inputSecretVersionId: 'b'.repeat(32),
  },
});
const fresh = () => ({
  ...rehearsal(),
  mode: 'new-environment',
  role: 'primary',
  ui: {
    login: { mode: 'disabled' },
    admin: { mode: 'external', baseUrl: 'https://console.example.test' },
  },
  adminDatabase: { profile: 'setup' },
  adminApi: { enabled: true, setupEnrolment: 'open' },
  freshEnvironment: {
    environmentName: 'engine-test',
    certificateArn: `arn:aws:acm:${region}:${account}:certificate/abc-123`,
    inputSecretArn: `arn:aws:secretsmanager:${region}:${account}:secret:fresh-abcdef`,
    inputSecretVersionId: 'b'.repeat(32),
  },
});
const modes = {
  'browser-rehearsal': rehearsal,
  'existing-issuer': issuer,
  'new-environment': fresh,
};
const configure = (input) => createSetupConfiguration(input, '/tmp/config-id/config.json');
const foundation = (config) => config.stacks.foundation.parameters;

test('aurora-postgresql is accepted in every mode: foundation engine parameters and the Aurora roles stack', () => {
  for (const [mode, input] of Object.entries(modes)) {
    const postgres = configure(input());
    const aurora = configure({ ...input(), database: 'aurora-postgresql' });
    assert.deepEqual(foundation(aurora), {
      ...foundation(postgres),
      DatabaseEngine: 'aurora-postgresql',
      AuroraMinCapacity: String(AURORA_CAPACITY_DEFAULTS.minCapacity),
      AuroraMaxCapacity: String(AURORA_CAPACITY_DEFAULTS.maxCapacity),
    });
    // The foundation role's Aurora rights: a create-only stack named after the bootstrap stack.
    assert.deepEqual(aurora.stacks.auroraRoles, {
      name: 'engine-test-bootstrap-aurora',
      disposition: 'create',
    });
    assert.equal(Object.hasOwn(postgres.stacks, 'auroraRoles'), false);
    // Nothing else in the plan knows the engine.
    const strip = (config) => {
      const { auroraRoles: _roles, ...stacks } = config.stacks;
      return {
        ...config,
        stacks: { ...stacks, foundation: { ...config.stacks.foundation, parameters: {} } },
      };
    };
    assert.deepEqual(strip(aurora), strip(postgres), mode);
    // A new environment also pins the admin task roles and relay templates, whatever its engine.
    const task =
      postgres.mode === 'new-environment'
        ? {
            adminTaskRoles: 'saml-idp-admin-task-roles.yaml',
            egressRelay: 'egress-relay.yaml',
          }
        : {};
    const store = { templateStore: 'setup-template-store.yaml' };
    assert.deepEqual(executionTemplates(postgres), { ...EXECUTION_TEMPLATES, ...store, ...task });
    assert.deepEqual(executionTemplates(aurora), {
      ...EXECUTION_TEMPLATES,
      ...store,
      auroraRoles: 'saml-idp-bootstrap-roles-aurora.yaml',
      ...task,
    });
    assert.deepEqual(normalizeExecutionConfig(aurora), aurora, mode);
    // postgresql spells the engine by absence: its plan bytes are those from before the choice.
    assert.equal(Object.hasOwn(foundation(postgres), 'DatabaseEngine'), false);
  }
});

test('Aurora capacity is optional, half-step ACUs, 0 to 128, max at least 1 and at least min', () => {
  const at = (aurora) =>
    foundation(configure({ ...rehearsal(), database: 'aurora-postgresql', aurora }));
  assert.deepEqual(
    [at({}), at({ minCapacity: 0.5 }), at({ minCapacity: 1, maxCapacity: 1 })].map((p) => [
      p.AuroraMinCapacity,
      p.AuroraMaxCapacity,
    ]),
    [
      ['0.5', '2'],
      ['0.5', '2'],
      ['1', '1'],
    ]
  );
  assert.equal(at({ minCapacity: 0, maxCapacity: 128 }).AuroraMaxCapacity, '128');
  assert.equal(at({ minCapacity: 0 }).AuroraMinCapacity, '0');
  assert.equal(at({ minCapacity: 2.5, maxCapacity: 16.5 }).AuroraMinCapacity, '2.5');
  for (const aurora of [
    null,
    [],
    'small',
    { minCapacity: -0.5 },
    { minCapacity: 0.25 },
    { minCapacity: '0' },
    { maxCapacity: 0.5 },
    { maxCapacity: 128.5 },
    { minCapacity: 3, maxCapacity: 2 },
    { minCapacity: Number.NaN },
    { maxCapacity: Number.POSITIVE_INFINITY },
    { minCapacity: 0, autoPause: true },
  ])
    assert.throws(
      () => at(aurora),
      { code: 'aws_setup_database_capacity_invalid' },
      String(aurora)
    );
  // Capacity belongs to Aurora only.
  assert.throws(() => configure({ ...rehearsal(), aurora: {} }), {
    code: 'aws_setup_configuration_input_invalid',
  });
});

test('the Aurora roles stack exists exactly with Aurora and only as a fresh create', () => {
  const aurora = configure({ ...rehearsal(), database: 'aurora-postgresql' });
  const postgres = configure(rehearsal());
  for (const [config, change] of [
    [aurora, (c) => delete c.stacks.auroraRoles],
    [postgres, (c) => (c.stacks.auroraRoles = { name: 'engine-test-x', disposition: 'create' })],
    [aurora, (c) => (c.stacks.auroraRoles.disposition = 'reuse')],
    [aurora, (c) => (c.stacks.auroraRoles.name = c.stacks.bootstrap.name)],
    [aurora, (c) => (c.stacks.auroraRoles.parameters = { FoundationStackName: 'other' })],
  ]) {
    const copy = structuredClone(config);
    change(copy);
    assert.throws(() => normalizeExecutionConfig(copy), { code: 'aws_setup_config_invalid' });
  }
});

test('auto-pause at 0 ACUs is accepted with a plain cold-resume warning in plan and runbook', () => {
  const at = (aurora, input = rehearsal) =>
    configure({ ...input(), database: 'aurora-postgresql', aurora });
  assert.deepEqual(databaseEngineWarnings(configure(rehearsal())), []);
  assert.deepEqual(databaseEngineWarnings(at({})), []);
  assert.deepEqual(databaseEngineWarnings(at({ minCapacity: 0 })), [AURORA_COLD_RESUME_WARNING]);
  assert.match(AURORA_COLD_RESUME_WARNING, /15 seconds.*5 s.*10 s/su);
  const runbook = (config) => {
    const plan = { formatVersion: 2, config };
    return freshEnvironmentRunbook({
      plan,
      planSha256: setupDigest(canonicalSetupJson(plan)),
      paths: { plan: '/tmp/plan.json', state: '/tmp/state.json' },
    });
  };
  assert.deepEqual(runbook(at({ minCapacity: 0 }, fresh)).warnings, [AURORA_COLD_RESUME_WARNING]);
  for (const config of [configure(fresh()), at({}, fresh)])
    assert.equal(Object.hasOwn(runbook(config), 'warnings'), false);
});

test('the configure command prints the cold-resume warning only for 0 ACUs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'authrim-engine-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = async (name, input) => {
    await writeFile(join(directory, `${name}.json`), JSON.stringify(input));
    return runExecutionCommand([
      'configure',
      '--input',
      join(directory, `${name}.json`),
      '--out',
      join(directory, `${name}-config.json`),
    ]);
  };
  const paused = await run('paused', {
    ...rehearsal(),
    database: 'aurora-postgresql',
    aurora: { minCapacity: 0 },
  });
  assert.deepEqual(paused.warnings, [AURORA_COLD_RESUME_WARNING]);
  for (const [name, input] of [
    ['postgres', rehearsal()],
    ['aurora', { ...rehearsal(), database: 'aurora-postgresql' }],
  ])
    assert.equal(Object.hasOwn(await run(name, input), 'warnings'), false, name);
});

test('a hand-written plan cannot mix engines, misspell them or carry bad capacity', () => {
  const aurora = configure({ ...rehearsal(), database: 'aurora-postgresql' });
  const edit = (change) => {
    const copy = structuredClone(aurora);
    change(foundation(copy));
    return () => normalizeExecutionConfig(copy);
  };
  for (const [change, code] of [
    [(p) => (p.DatabaseEngine = 'postgresql'), 'aws_setup_config_invalid'],
    [(p) => (p.DatabaseEngine = 'mysql'), 'aws_setup_config_invalid'],
    [
      (p) => (p.DatabaseEngine = 'aurora-dsql'),
      'aws_setup_database_engine_unsupported:aurora-dsql',
    ],
    [(p) => delete p.DatabaseEngine, 'aws_setup_config_invalid'],
    [(p) => delete p.AuroraMinCapacity, 'aws_setup_database_capacity_invalid'],
    [(p) => (p.AuroraMaxCapacity = '2.0'), 'aws_setup_database_capacity_invalid'],
    [(p) => (p.AuroraMaxCapacity = '0.5'), 'aws_setup_database_capacity_invalid'],
    [(p) => (p.AuroraMinCapacity = '4'), 'aws_setup_database_capacity_invalid'],
    [(p) => (p.AuroraMinCapacity = '00'), 'aws_setup_database_capacity_invalid'],
    [(p) => (p.DatabaseInstanceClass = 'db.t4g.micro'), 'aws_setup_config_invalid'],
    [(p) => (p.AllocatedStorageGiB = '20'), 'aws_setup_config_invalid'],
  ])
    assert.throws(edit(change), { code });
  // The instance keeps its own parameters and refuses Aurora capacity.
  const postgres = configure(rehearsal());
  postgres.stacks.foundation.parameters.DatabaseInstanceClass = 'db.t4g.small';
  assert.doesNotThrow(() => normalizeExecutionConfig(postgres));
  postgres.stacks.foundation.parameters.AuroraMaxCapacity = '2';
  assert.throws(() => normalizeExecutionConfig(postgres), { code: 'aws_setup_config_invalid' });
});

test('aurora-dsql: the full setup is refused by name in every mode, the probe shape still works', () => {
  for (const input of Object.values(modes))
    assert.throws(() => configure({ ...input(), database: 'aurora-dsql' }), {
      code: 'aws_setup_database_engine_unsupported:aurora-dsql',
    });
  const probe = {
    database: 'aurora-dsql',
    accountId: account,
    region,
    hostname: `${'a'.repeat(26)}.dsql.${region}.on.aws`,
    user: 'admin',
  };
  assert.deepEqual(configure(probe), {
    hostname: probe.hostname,
    region,
    user: 'admin',
  });
  // A probe with a stray key is an invalid probe, not a full setup.
  assert.throws(() => configure({ ...probe, name: 'engine-test' }), {
    code: 'aws_setup_configuration_input_invalid',
  });
  for (const database of ['mysql', 'aurora', 'Aurora-PostgreSQL', undefined])
    assert.throws(() => configure({ ...rehearsal(), database }), {
      code: 'aws_setup_configuration_input_invalid',
    });
});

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
const body = await readFile(new URL('../deploy/saml-idp-foundation.yaml', import.meta.url), 'utf8');
const template = parse(body, { customTags });
const resources = template.Resources;

test('foundation template: exactly one engine exists, chosen by DatabaseEngine', () => {
  assert.ok(Buffer.byteLength(body) <= HOSTED_TEMPLATE_MAX_BYTES);
  assert.deepEqual(template.Parameters.DatabaseEngine.AllowedValues, [
    'postgresql',
    'aurora-postgresql',
  ]);
  assert.equal(template.Parameters.DatabaseEngine.Default, 'postgresql');
  assert.deepEqual(template.Conditions.IsAurora, {
    'Fn::Equals': [{ Ref: 'DatabaseEngine' }, 'aurora-postgresql'],
  });
  assert.deepEqual(template.Conditions.IsRdsInstance, { 'Fn::Not': [{ Condition: 'IsAurora' }] });
  const byCondition = (condition) =>
    Object.entries(resources)
      .filter(([, resource]) => resource.Condition === condition)
      .map(([name]) => name)
      .sort();
  assert.deepEqual(byCondition('IsRdsInstance'), ['Database', 'DatabaseParameterGroup']);
  assert.deepEqual(byCondition('IsAurora'), [
    'AuroraCluster',
    'AuroraClusterParameterGroup',
    'AuroraWriter',
  ]);
  // Every RDS database resource is in exactly one engine; shared network pieces are in neither.
  for (const [name, resource] of Object.entries(resources))
    if (
      /^AWS::RDS::DB(?:Instance|Cluster|ParameterGroup|ClusterParameterGroup)$/u.test(resource.Type)
    )
      assert.ok(['IsAurora', 'IsRdsInstance'].includes(resource.Condition), name);
  assert.equal(resources.DatabaseSubnetGroup.Condition, undefined);
  assert.equal(resources.DatabaseSecurityGroup.Condition, undefined);
  for (const name of ['AuroraCluster', 'AuroraClusterParameterGroup', 'AuroraWriter']) {
    assert.equal(resources[name].DeletionPolicy, 'Retain', name);
    assert.equal(resources[name].UpdateReplacePolicy, 'Retain', name);
  }
});

test('foundation template: the Aurora cluster is private, encrypted, TLS-only and Serverless v2', () => {
  const cluster = resources.AuroraCluster.Properties;
  assert.equal(resources.AuroraCluster.Type, 'AWS::RDS::DBCluster');
  assert.equal(cluster.Engine, 'aurora-postgresql');
  assert.equal(cluster.EngineVersion, '17.11');
  assert.equal(cluster.EngineLifecycleSupport, 'open-source-rds-extended-support-disabled');
  assert.equal(cluster.StorageEncrypted, true);
  assert.equal(cluster.StorageType, 'aurora');
  assert.equal(cluster.Port, 5432);
  assert.equal(cluster.ManageMasterUserPassword, true);
  assert.equal(cluster.MasterUsername, resources.Database.Properties.MasterUsername);
  assert.equal(cluster.MasterUserPassword, undefined);
  assert.equal(cluster.DeletionProtection, true);
  assert.deepEqual(cluster.BackupRetentionPeriod, { Ref: 'BackupRetentionDays' });
  assert.deepEqual(cluster.DBSubnetGroupName, { Ref: 'DatabaseSubnetGroup' });
  assert.deepEqual(cluster.VpcSecurityGroupIds, [{ Ref: 'DatabaseSecurityGroup' }]);
  assert.deepEqual(cluster.DBClusterParameterGroupName, { Ref: 'AuroraClusterParameterGroup' });
  assert.deepEqual(cluster.ServerlessV2ScalingConfiguration, {
    MinCapacity: { Ref: 'AuroraMinCapacity' },
    MaxCapacity: { Ref: 'AuroraMaxCapacity' },
  });
  // RDS-instance-only or Multi-AZ-DB-cluster-only properties are absent.
  for (const key of ['AllocatedStorage', 'DBClusterInstanceClass', 'PubliclyAccessible', 'Iops'])
    assert.equal(cluster[key], undefined, key);
  const group = resources.AuroraClusterParameterGroup.Properties;
  assert.equal(group.Family, 'aurora-postgresql17');
  assert.deepEqual(group.Parameters, { 'rds.force_ssl': '1' });
  const writer = resources.AuroraWriter.Properties;
  assert.equal(resources.AuroraWriter.Type, 'AWS::RDS::DBInstance');
  assert.deepEqual(writer.DBClusterIdentifier, { Ref: 'AuroraCluster' });
  assert.equal(writer.Engine, 'aurora-postgresql');
  assert.equal(writer.DBInstanceClass, 'db.serverless');
  assert.equal(writer.PubliclyAccessible, false);
  assert.equal(writer.AutoMinorVersionUpgrade, false);
  // The writer inherits storage, credentials, network and backups from the cluster.
  for (const key of [
    'AllocatedStorage',
    'StorageType',
    'MasterUsername',
    'ManageMasterUserPassword',
    'VPCSecurityGroups',
    'DBSubnetGroupName',
    'EngineVersion',
    'MultiAZ',
  ])
    assert.equal(writer[key], undefined, key);
  // Distinct identifiers from the instance's `<stack>-postgres`.
  assert.deepEqual(cluster.DBClusterIdentifier, { 'Fn::Sub': '${AWS::StackName}-aurora' });
  assert.deepEqual(writer.DBInstanceIdentifier, { 'Fn::Sub': '${AWS::StackName}-aurora-1' });
  const { AuroraMinCapacity: min, AuroraMaxCapacity: max } = template.Parameters;
  assert.deepEqual(
    [min.Default, min.MinValue, min.MaxValue, max.Default, max.MinValue, max.MaxValue],
    [0.5, 0, 128, 2, 1, 128]
  );
});

test('foundation template: outputs keep their names and pick the chosen engine', () => {
  const outputs = template.Outputs;
  assert.deepEqual(outputs.DatabaseEndpointAddress.Value, {
    'Fn::If': [
      'IsAurora',
      { 'Fn::GetAtt': ['AuroraCluster', 'Endpoint', 'Address'] },
      { 'Fn::GetAtt': ['Database', 'Endpoint', 'Address'] },
    ],
  });
  assert.deepEqual(outputs.DatabaseEndpointPort.Value, {
    'Fn::If': [
      'IsAurora',
      { 'Fn::GetAtt': ['AuroraCluster', 'Endpoint', 'Port'] },
      { 'Fn::GetAtt': ['Database', 'Endpoint', 'Port'] },
    ],
  });
  assert.deepEqual(outputs.DatabaseMasterSecretArn.Value, {
    'Fn::If': [
      'IsAurora',
      { 'Fn::GetAtt': ['AuroraCluster', 'MasterUserSecret', 'SecretArn'] },
      { 'Fn::GetAtt': ['Database', 'MasterUserSecret', 'SecretArn'] },
    ],
  });
  // No output references a conditional database resource outside an engine branch.
  for (const [name, output] of Object.entries(outputs)) {
    if (output.Value?.['Fn::If']?.[0] === 'IsAurora') continue;
    assert.ok(!/"(?:Database|AuroraCluster|AuroraWriter)"/u.test(JSON.stringify(output)), name);
  }
});

const rolesBody = await readFile(
  new URL('../deploy/saml-idp-bootstrap-roles-aurora.yaml', import.meta.url),
  'utf8'
);
const roles = parse(rolesBody, { customTags });

test('Aurora roles template: one retained managed policy on the foundation role, exact ARNs, both guards', () => {
  assert.ok(Buffer.byteLength(rolesBody) <= HOSTED_TEMPLATE_MAX_BYTES);
  assert.deepEqual(Object.keys(roles.Resources), ['FoundationAuroraPolicy']);
  const resource = roles.Resources.FoundationAuroraPolicy;
  assert.equal(resource.Type, 'AWS::IAM::ManagedPolicy');
  assert.equal(resource.DeletionPolicy, 'Retain');
  assert.equal(resource.UpdateReplacePolicy, 'Retain');
  assert.deepEqual(resource.Properties.Roles, [{ Ref: 'FoundationCfnServiceRoleName' }]);
  assert.equal(resource.Properties.Path, '/authrim-dr/cfn/');
  assert.match(
    'engine-test-bootstrap-foundation-cfn',
    new RegExp(roles.Parameters.FoundationCfnServiceRoleName.AllowedPattern, 'u')
  );
  const arn = (suffix) => ({
    'Fn::Sub': `arn:\${AWS::Partition}:rds:\${AWS::Region}:\${AWS::AccountId}:${suffix}`,
  });
  const statements = Object.fromEntries(
    resource.Properties.PolicyDocument.Statement.map((s) => [s.Sid, s])
  );
  assert.deepEqual(Object.keys(statements), [
    'ManageNamedFoundationAurora',
    'CreateWithEngineDefaultGroups',
    'DenyUnmanagedClusterMasterPasswordAtCreation',
    'DenyDisablingClusterManagedMasterPassword',
  ]);
  const manage = statements.ManageNamedFoundationAurora;
  assert.equal(manage.Effect, 'Allow');
  assert.deepEqual(manage.Resource, [
    arn('cluster:${FoundationStackName}-aurora'),
    arn('db:${FoundationStackName}-aurora-1'),
    arn('cluster-pg:${FoundationStackName}-*'),
    arn('subgrp:${FoundationStackName}-db-subnets'),
  ]);
  for (const action of [
    'rds:CreateDBCluster',
    'rds:ModifyDBCluster',
    'rds:DescribeDBClusters',
    'rds:CreateDBClusterParameterGroup',
    'rds:CreateDBInstance',
    'rds:AddTagsToResource',
  ])
    assert.ok(manage.Action.includes(action), action);
  assert.ok(manage.Action.every((action) => /^rds:[A-Za-z]+$/u.test(action)));
  const defaults = statements.CreateWithEngineDefaultGroups;
  assert.deepEqual(defaults.Action, ['rds:CreateDBCluster', 'rds:CreateDBInstance']);
  assert.deepEqual(defaults.Resource, [
    arn('og:default:aurora-postgresql-17'),
    arn('pg:default.aurora-postgresql17'),
  ]);
  const cluster = arn('cluster:${FoundationStackName}-aurora');
  assert.deepEqual(statements.DenyUnmanagedClusterMasterPasswordAtCreation, {
    Sid: 'DenyUnmanagedClusterMasterPasswordAtCreation',
    Effect: 'Deny',
    Action: 'rds:CreateDBCluster',
    Resource: cluster,
    Condition: { BoolIfExists: { 'rds:ManageMasterUserPassword': 'false' } },
  });
  assert.deepEqual(statements.DenyDisablingClusterManagedMasterPassword, {
    Sid: 'DenyDisablingClusterManagedMasterPassword',
    Effect: 'Deny',
    Action: 'rds:ModifyDBCluster',
    Resource: cluster,
    Condition: { Bool: { 'rds:ManageMasterUserPassword': 'false' } },
  });
  // The identifiers match the foundation template's Aurora resources.
  assert.deepEqual(resources.AuroraCluster.Properties.DBClusterIdentifier, {
    'Fn::Sub': '${AWS::StackName}-aurora',
  });
  assert.deepEqual(resources.AuroraWriter.Properties.DBInstanceIdentifier, {
    'Fn::Sub': '${AWS::StackName}-aurora-1',
  });
  assert.deepEqual(resources.DatabaseSubnetGroup.Properties.DBSubnetGroupName, {
    'Fn::Sub': '${AWS::StackName}-db-subnets',
  });
});
