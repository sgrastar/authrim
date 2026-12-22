// Phase two's config, the plan-2 rule and the successor state; plus the fixed local layout.
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, symlink, mkdir, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { normalizeSetupAdminApi } from './setup-admin-api.mjs';
import { adminDatabaseStackParameters } from './setup-admin-database.mjs';
import { EXECUTION_STAGES } from './setup-execution-plan.mjs';
import { guidedConfiguration, normalizeGuidedAnswers } from './setup-guided-environment.mjs';
import {
  guidedPaths,
  prepareGuidedDirectory,
  readGuidedFile,
  readGuidedRecord,
  writeGuidedFile,
} from './setup-guided-layout.mjs';
import {
  assertPhaseTwoPlan,
  DEFAULT_FINALIZE_WRITES,
  FINALIZE_WRITES,
  phaseTwoConfig,
  phaseTwoState,
  phaseTwoWrites,
} from './setup-guided-phase-two.mjs';

const account = '123456789012';
const region = 'ap-northeast-1';
const config = guidedConfiguration(
  normalizeGuidedAnswers({
    name: 'fresh-test',
    region,
    bootstrapProfile: 'bootstrap',
    consoleOrigin: 'https://console.example.test',
    webAdapterLayerVersion: 25,
    caBundlePath: '/tmp/ca.pem',
  }),
  {
    accountId: account,
    region,
    bootstrapPrincipalArn: `arn:aws:iam::${account}:role/Admin`,
    s3GatewayPrefixListId: 'pl-12345678',
  },
  {
    arn: `arn:aws:secretsmanager:${region}:${account}:secret:fresh-test-db-input-AbCdEf`,
    versionId: '22222222-2222-4222-8222-222222222222',
  },
  {
    regional: `arn:aws:acm:${region}:${account}:certificate/abc-123`,
    global: `arn:aws:acm:us-east-1:${account}:certificate/def-456`,
  },
  '/tmp/x/config.json',
  {
    originVerifySecret: {
      arn: `arn:aws:secretsmanager:${region}:${account}:secret:fresh-test-console-origin-verify-GhIjKl`,
      versionId: '44444444-4444-4444-8444-444444444444',
    },
    package: {
      sha256: 'a'.repeat(64),
      size: 10,
      staticFilesSha256: 'b'.repeat(64),
      staticFileCount: 3,
    },
  },
  { tokenFamilyId: 'TokenFamilyIdFixture00', hosts: {} },
  {
    secret: {
      arn: `arn:aws:secretsmanager:${region}:${account}:secret:fresh-test-login-ui-secret-MnOpQr`,
      versionId: '55555555-5555-4555-8555-555555555555',
    },
    package: {
      sha256: 'c'.repeat(64),
      size: 12,
      staticFilesSha256: 'd'.repeat(64),
      staticFileCount: 4,
    },
  }
);

test('phase two changes only the admin database profile and the Admin API', () => {
  for (const [writes, profile, adminApi] of [
    ['tenants', 'tenants', { enabled: true, setupEnrolment: 'closed', writes: 'tenants' }],
    ['users', 'users', { enabled: true, setupEnrolment: 'closed', writes: 'users' }],
    ['clients', 'clients', { enabled: true, setupEnrolment: 'closed', writes: 'clients' }],
    ['directory', 'directory', { enabled: true, setupEnrolment: 'closed', writes: 'directory' }],
    [
      'administration',
      'administration',
      { enabled: true, setupEnrolment: 'closed', writes: 'administration' },
    ],
    ['settings', 'settings', { enabled: true, setupEnrolment: 'closed', writes: 'settings' }],
    ['none', 'read_only', { enabled: true, setupEnrolment: 'closed' }],
  ]) {
    const next = phaseTwoConfig(config, writes);
    assert.deepEqual(next.adminDatabase, { profile });
    assert.deepEqual(next.adminApi, adminApi);
    assert.deepEqual(
      { ...next, adminDatabase: config.adminDatabase, adminApi: config.adminApi },
      config
    );
    assert.equal(phaseTwoWrites({ config: next }), writes);
  }
  assert.throws(() => phaseTwoConfig(config, 'everything'), {
    code: 'aws_setup_guided_arguments_invalid',
  });
  assert.throws(() => phaseTwoConfig(phaseTwoConfig(config, 'settings'), 'settings'), {
    code: 'aws_setup_guided_finalize_requires_open_phase_one',
  });
});

test('finalize offers every write set and defaults to tenants', () => {
  assert.deepEqual(FINALIZE_WRITES, [
    'tenants',
    'users',
    'clients',
    'directory',
    'administration',
    'settings',
    'none',
  ]);
  assert.equal(DEFAULT_FINALIZE_WRITES, 'tenants');
});

test('phase two with users deploys m5_users with the users grant profile, in a new environment only', () => {
  const next = phaseTwoConfig(config, 'users');
  const adminApi = normalizeSetupAdminApi(next);
  assert.deepEqual([adminApi.profile, adminApi.mode], ['m5_users', 'read_write']);
  assert.deepEqual(adminDatabaseStackParameters(next), {
    AdminDatabase: 'enabled',
    AdminDatabaseProfile: 'users',
  });
  // Anywhere but a new environment (a restored one) it is refused by name.
  assert.throws(() => normalizeSetupAdminApi({ ...next, mode: 'restored-tenant' }), {
    code: 'aws_setup_users_requires_new_environment',
  });
  // The users write set needs the users grant profile, like every other write set.
  assert.throws(() => normalizeSetupAdminApi({ ...next, adminDatabase: { profile: 'clients' } }), {
    code: 'aws_setup_admin_api_writes_requires_users_profile',
  });
});

test('phase two with clients deploys m4_clients with the clients grant profile', () => {
  const next = phaseTwoConfig(config, 'clients');
  const adminApi = normalizeSetupAdminApi(next);
  assert.equal(adminApi.profile, 'm4_clients');
  assert.equal(adminApi.mode, 'read_write');
  assert.equal(adminApi.origin, 'https://console.example.test');
  assert.deepEqual(adminDatabaseStackParameters(next), {
    AdminDatabase: 'enabled',
    AdminDatabaseProfile: 'clients',
  });
  // The Lookup database and both writer roles exist only beside the admin audit store and the
  // Control database (the bootstrap generates them on the first initialise); phase two keeps both.
  assert.deepEqual(next.adminAudit, {});
  assert.deepEqual(next.controlDatabase, config.controlDatabase);
  assert.equal(normalizeSetupAdminApi(phaseTwoConfig(config, 'directory')).profile, 'm3_directory');
});

test('plan-2 may differ from plan one in its config only', () => {
  const plan = { formatVersion: 2, config, templates: { a: 1 }, sourceSha256: 'a'.repeat(64) };
  assertPhaseTwoPlan(plan, { ...plan, config: phaseTwoConfig(config, 'none') });
  assert.throws(() => assertPhaseTwoPlan(plan, { ...plan, sourceSha256: 'b'.repeat(64) }), {
    code: 'aws_setup_guided_finalize_source_changed',
  });
  assert.throws(() => assertPhaseTwoPlan(plan, { ...plan, templates: { a: 2 } }), {
    code: 'aws_setup_guided_finalize_source_changed',
  });
});

test('the successor state carries every unchanged stage and names the stacks to update', () => {
  const stages = Object.fromEntries(
    EXECUTION_STAGES.map((stage) => [
      stage,
      {
        status: 'complete',
        ...(['database', 'workload'].includes(stage) ? { stackId: `${stage}-id` } : {}),
      },
    ])
  );
  const state = {
    formatVersion: 1,
    operationId: 'op-1',
    planSha256: 'p'.repeat(64),
    target: config.target,
    backend: 'aws',
    role: 'primary',
    initializationId: 'init-1',
    inputVersion: 'v-1',
    uploads: { job: {} },
    stages: { ...stages, 'bootstrap-signing-key': { status: 'complete' } },
    status: 'complete',
  };
  const plan = { config };
  const next = phaseTwoState({
    plan,
    planSha256: state.planSha256,
    state,
    plan2Sha256: 'q'.repeat(64),
  });
  assert.notEqual(next.operationId, state.operationId);
  assert.equal(next.planSha256, 'q'.repeat(64));
  assert.equal(next.initializationId, 'init-1');
  assert.equal(next.inputVersion, 'v-1');
  assert.deepEqual(next.uploads, state.uploads);
  assert.deepEqual(next.stackUpdates, { database: 'database-id', workload: 'workload-id' });
  assert.deepEqual(next.predecessor, { planSha256: state.planSha256, operationId: 'op-1' });
  assert.deepEqual(
    Object.keys(next.stages).sort(),
    [
      ...EXECUTION_STAGES.filter(
        (stage) => !['database', 'initialize', 'manifest', 'workload', 'complete'].includes(stage)
      ),
      'bootstrap-signing-key',
    ].sort()
  );
  assert.equal(next.status, 'inProgress');
  for (const broken of [
    { ...state, status: 'blocked' },
    { ...state, planSha256: 'x'.repeat(64) },
    { ...state, stages: { ...state.stages, workload: { status: 'running' } } },
  ])
    assert.throws(
      () => phaseTwoState({ plan, planSha256: state.planSha256, state: broken, plan2Sha256: 'q' }),
      { code: 'aws_setup_guided_finalize_requires_complete_phase_one' }
    );
});

test('the layout: fixed names, a private directory, private files, no links', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'authrim-guided-layout-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = guidedPaths(home, 'fresh-test');
  assert.equal(paths.directory, join(home, '.authrim', 'aws', 'fresh-test'));
  assert.equal(paths.state2, join(paths.directory, 'state-2.json'));
  for (const name of ['', 'Fresh', '../x', 'a'.repeat(29), '1abc'])
    assert.throws(() => guidedPaths(home, name), { code: 'aws_setup_guided_name_invalid' });
  await prepareGuidedDirectory(paths);
  assert.equal((await stat(paths.directory)).mode & 0o777, 0o700);
  await chmod(paths.directory, 0o755);
  await prepareGuidedDirectory(paths);
  assert.equal((await stat(paths.directory)).mode & 0o777, 0o700);
  assert.equal(await readGuidedFile(paths.plan), undefined);
  assert.deepEqual(await readGuidedRecord(paths), { formatVersion: 1 });
  await writeGuidedFile(paths.guided, { formatVersion: 1, closed: { revokedTokens: 0 } });
  assert.equal((await stat(paths.guided)).mode & 0o777, 0o600);
  assert.deepEqual((await readGuidedRecord(paths)).closed, { revokedTokens: 0 });
  await writeGuidedFile(paths.guided, { formatVersion: 2 });
  await assert.rejects(readGuidedRecord(paths), { code: 'aws_setup_guided_record_invalid' });
  const linked = guidedPaths(home, 'linked');
  await mkdir(join(home, 'elsewhere'));
  await symlink(join(home, 'elsewhere'), linked.directory);
  await assert.rejects(prepareGuidedDirectory(linked), {
    code: 'aws_setup_guided_directory_invalid',
  });
});
