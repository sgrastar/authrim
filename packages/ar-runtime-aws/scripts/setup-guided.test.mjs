// The guided setup end to end against the in-memory AWS (setup-guided.test-fake.mjs): derive,
// configure, run (stage by stage, and after an interruption), signing keys, the first
// administrator's setup (issue, status before and after enrolment, close), phase two (finalize on
// the same stacks) and status; refusals; and that no file under the environment directory, no
// argv and no progress line ever holds the setup token, the operator credentials or the input
// secret's values.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  canonicalSetupJson,
  lockSetupState,
  readSetupJson,
  setupDigest,
} from './setup-execution-state.mjs';
import { freshLookup } from './setup-guided-domain.mjs';
import { EXECUTION_STAGES } from './setup-execution-plan.mjs';
import { runGuidedCommand } from './setup-guided.mjs';
import { writeGuidedFile } from './setup-guided-layout.mjs';
import { phaseTwoConfig } from './setup-guided-phase-two.mjs';
import {
  ACCESS_KEY_ID,
  ACCOUNT,
  CONSOLE,
  createFakeAws,
  NAME,
  REGION,
  SECRET_ACCESS_KEY,
  SESSION_TOKEN,
  TOKEN,
  TOKEN_FAMILY_ID,
} from './setup-guided.test-fake.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));

async function environment(t, options, extraAnswers = {}) {
  const home = await mkdtemp(join(tmpdir(), 'authrim-guided-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fake = createFakeAws(root, options);
  const progress = [];
  const dependencies = fake.dependencies(home, progress);
  const directory = join(home, '.authrim', 'aws', NAME);
  const command = (args) => runGuidedCommand(args, { root, home, dependencies });
  const refused = async (args, code) =>
    assert.rejects(command(args), (error) => {
      assert.equal(error.code, code);
      return true;
    });
  const answersPath = join(home, 'answers.json');
  const answers = {
    name: NAME,
    region: REGION,
    bootstrapProfile: 'bootstrap',
    consoleOrigin: CONSOLE,
    webAdapterLayerVersion: 25,
    caBundlePath: '/tmp/ca.pem',
    ...extraAnswers,
  };
  await writeFile(answersPath, JSON.stringify(answers));
  return { home, fake, progress, directory, command, refused, answersPath, answers };
}

async function filesUnder(directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(path)));
    else found.push(path);
  }
  return found;
}

test('derive reports the account, the IAM role (with path) of an assumed role and the prefix list', async (t) => {
  const { command, fake } = await environment(t);
  assert.deepEqual(await command(['derive', '--bootstrap-profile', 'bootstrap']), {
    status: 'derived',
    accountId: ACCOUNT,
    region: REGION,
    bootstrapPrincipalArn: `arn:aws:iam::${ACCOUNT}:role/aws-reserved/sso.amazonaws.com/Admin`,
    s3GatewayPrefixListId: 'pl-12345678',
  });
  // Read-only: no mutation of any kind.
  assert.ok(
    fake.world.calls.every((call) =>
      ['get-caller-identity', 'get-role', 'describe-managed-prefix-lists'].includes(call.action)
    )
  );
});

test('the whole guided sequence, phase two on the same stacks, and nothing secret on disk', async (t) => {
  const { command, refused, fake, progress, directory, answersPath, home } = await environment(t);
  const configured = await command(['configure', '--answers', answersPath]);
  assert.equal(configured.status, 'configured');
  const config = await readSetupJson(join(directory, 'config.json'), { privateFile: true });
  assert.deepEqual(config.identities.operator, {
    source: 'bootstrap-assume-role',
    principalArn: `arn:aws:iam::${ACCOUNT}:role/authrim-dr/operator/${NAME}-bootstrap-operator`,
  });
  assert.equal(config.freshEnvironment.inputSecretArn, configured.inputSecret.arn);
  assert.deepEqual(config.adminApi, { enabled: true, setupEnrolment: 'open' });
  assert.deepEqual(config.signingKeyStore, {});
  // The generated values, in the shapes the job accepts; then the console's own origin-verify
  // secret with only the same awsAdminIngressVerifySecret value, and the login UI secret with
  // only the same two login UI values.
  assert.equal(fake.world.secretValues.length, 3);
  const seed = fake.world.secretValues[0];
  assert.deepEqual(fake.world.secretValues[1], {
    awsAdminIngressVerifySecret: seed.awsAdminIngressVerifySecret,
  });
  assert.deepEqual(fake.world.secretValues[2], {
    loginUiProxySecret: seed.awsLoginUiProxySecret,
    loginUiOriginVerifySecret: seed.awsLoginUiOriginVerifySecret,
  });
  assert.notEqual(
    config.freshEnvironment.console.originVerifySecretArn,
    configured.inputSecret.arn
  );
  assert.equal(
    config.freshEnvironment.console.originVerifySecretArn,
    configured.originVerifySecret.arn
  );
  // Both values went on stdin: no request file, no argument (nothing read back either).
  assert.deepEqual(fake.world.secretReads, []);
  assert.deepEqual(Object.keys(seed).sort(), [
    'awsAdminIngressVerifySecret',
    'awsFlowRuntimeHmacSecret',
    'awsLoginUiOriginVerifySecret',
    'awsLoginUiProxySecret',
    'awsLookupReadKeys',
  ]);
  assert.match(seed.awsAdminIngressVerifySecret, /^[A-Za-z0-9_-]{43}$/u);
  // The token family id: generated once, kept in guided.json, the same on every configure.
  const kept = await readSetupJson(join(directory, 'guided.json'), { privateFile: true });
  assert.deepEqual(kept.oidc, { tokenFamilyId: TOKEN_FAMILY_ID });
  assert.equal(config.freshEnvironment.oidc.tokenFamilyId, TOKEN_FAMILY_ID);
  // configure again with the same answers changes nothing and creates no second secret.
  assert.deepEqual(await command(['configure', '--answers', answersPath]), configured);
  assert.equal(fake.world.secretValues.length, 3);

  // Stage by stage: every boundary is a resumable stopping point.
  for (const stage of EXECUTION_STAGES.slice(0, -1)) {
    const result = await command(['run', '--name', NAME, '--through', stage]);
    assert.equal(result.stage, stage);
    const state = await readSetupJson(join(directory, 'state.json'), { privateFile: true });
    assert.equal(state.stages[stage].status, 'complete', stage);
  }
  const ran = await command(['run', '--name', NAME]);
  assert.deepEqual(ran, { status: 'complete', stage: 'complete', name: NAME, origin: CONSOLE });
  // The manifest's `oidc` block: the layout, the family id and the signing key's KMS key.
  const phaseOneManifest = JSON.parse(
    await readFile(join(directory, 'state.json.assets/runtime-manifest.json'), 'utf8')
  );
  assert.deepEqual(phaseOneManifest.oidc, {
    formatVersion: 1,
    tenantId: 'default',
    issuerOrigin: CONSOLE,
    loginUiOrigin: CONSOLE,
    adminUiOrigin: CONSOLE,
    tokenFamilyId: TOKEN_FAMILY_ID,
    keyState: { kmsKeyArn: phaseOneManifest.oidc.keyState.kmsKeyArn },
    stage: 'D',
  });
  assert.match(phaseOneManifest.oidc.keyState.kmsKeyArn, /^arn:aws:kms:/u);
  // Running again is a no-op that still re-derives the plan.
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.ok(progress.length > 0);
  for (const line of progress)
    assert.deepEqual(Object.keys(line).sort(), ['stage', 'status'], JSON.stringify(line));

  // The operator ran on in-memory session credentials, never a profile.
  const operatorCalls = fake.world.calls.filter((call) => call.profile === undefined);
  assert.ok(operatorCalls.some((call) => call.action === 'create-change-set'));
  for (const call of operatorCalls)
    assert.deepEqual(call.credentials, {
      AWS_ACCESS_KEY_ID: ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY,
      AWS_SESSION_TOKEN: SESSION_TOKEN,
      AWS_PROFILE: undefined,
    });
  assert.ok(fake.world.calls.filter((call) => call.profile === 'bootstrap').length > 0);

  const keys = await command(['signing-keys', '--name', NAME]);
  assert.equal(keys.status, 'signing-keys-initialized');
  assert.equal(keys.created.length, 4);
  assert.equal((await command(['signing-keys', '--name', NAME])).changed, false);

  await refused(['finalize', '--name', NAME], 'aws_setup_guided_finalize_requires_close');
  // Before finalize has started, status carries no writes.
  assert.equal((await command(['status', '--name', NAME])).writes, undefined);
  const issued = await command(['issue-admin', '--name', NAME, '--email', 'First@Example.test']);
  assert.deepEqual(issued, {
    status: 'issued',
    adminUserId: 'admin-1',
    email: 'first@example.test',
    expiresAt: issued.expiresAt,
    setupUrl: `${CONSOLE}/setup/complete?token=${TOKEN}`,
  });
  assert.deepEqual(await command(['admin-status', '--name', NAME]), {
    status: 'admin-status',
    enrolled: false,
    pendingToken: true,
    pendingExpiresAt: issued.expiresAt,
  });
  // The local record keeps the address (public) beside the user id and the expiry, never the token.
  const record = await readSetupJson(join(directory, 'guided.json'), { privateFile: true });
  assert.deepEqual(record.issueAdmin, {
    adminUserId: 'admin-1',
    email: 'first@example.test',
    expiresAt: issued.expiresAt,
  });
  assert.equal((await command(['status', '--name', NAME])).adminEmail, 'first@example.test');
  await refused(['close-admin', '--name', NAME], 'aws_admin_setup_not_enrolled');
  // The passkey enrolment happens in the browser.
  fake.world.admin.enrolled = true;
  assert.equal((await command(['admin-status', '--name', NAME])).enrolled, true);
  assert.deepEqual(await command(['close-admin', '--name', NAME]), {
    status: 'closed',
    revokedTokens: 1,
  });
  await refused(
    ['issue-admin', '--name', NAME, '--email', 'x@example.test'],
    'aws_setup_guided_admin_setup_closed'
  );

  // Phase two: refused when the source moved, then the same stacks are updated in place.
  fake.world.sourceChanged = true;
  await refused(['finalize', '--name', NAME], 'aws_setup_guided_finalize_source_changed');
  fake.world.sourceChanged = false;
  const stackIds = Object.fromEntries(
    [...fake.world.stacks.values()].map((stack) => [stack.StackName, stack.StackId])
  );
  const before = fake.world.changes.size;
  const finalized = await command(['finalize', '--name', NAME]);
  // Without --writes, finalize enables the widest write set: tenants.
  assert.deepEqual(finalized, {
    status: 'finalized',
    writes: 'tenants',
    adminApi: { profile: 'm6_tenants', mode: 'read_write', origin: CONSOLE },
    origin: CONSOLE,
  });
  const phaseTwoChanges = [...fake.world.changes.values()].slice(before);
  assert.deepEqual(
    phaseTwoChanges.map((change) => [change.kind, change.ChangeSetType]),
    [
      ['db', 'UPDATE'],
      ['workload', 'UPDATE'],
    ]
  );
  assert.deepEqual(
    Object.fromEntries([...fake.world.stacks.values()].map((s) => [s.StackName, s.StackId])),
    stackIds
  );
  const db = fake.parameters(`${NAME}-db`);
  assert.equal(db.AdminDatabaseProfile, 'tenants');
  const state1 = await readSetupJson(join(directory, 'state.json'), { privateFile: true });
  const state2 = await readSetupJson(join(directory, 'state-2.json'), { privateFile: true });
  assert.equal(db.InitializationId, state1.initializationId);
  assert.equal(state2.initializationId, state1.initializationId);
  assert.equal(fake.world.admin.grant, 'tenants');
  const manifest = await readFile(
    join(directory, 'state-2.json.assets/runtime-manifest.json'),
    'utf8'
  );
  assert.equal(JSON.parse(manifest).adminApi.profile, 'm6_tenants');
  assert.equal(fake.parameters(`${NAME}-workload`).ManifestSha256, setupDigest(manifest));
  // Phase two keeps the sizing phase one deployed.
  const [plan1, plan2] = await Promise.all(
    ['plan.json', 'plan-2.json'].map((file) =>
      readSetupJson(join(directory, file), { privateFile: true })
    )
  );
  assert.deepEqual(plan2.config.stacks, plan1.config.stacks);
  assert.equal(fake.parameters(`${NAME}-workload`).ReservedConcurrency, '11');
  assert.equal(fake.parameters(NAME).DatabaseInstanceClass, 'db.t4g.small');
  // Phase one's state is left as it was.
  assert.equal(state1.status, 'complete');
  assert.equal((await command(['finalize', '--name', NAME])).status, 'finalized');
  await refused(['close-admin', '--name', NAME], 'aws_setup_guided_finalize_started');
  await refused(
    ['finalize', '--name', NAME, '--writes', 'settings'],
    'aws_setup_guided_writes_downgrade_unsupported'
  );

  assert.deepEqual(await command(['status', '--name', NAME]), {
    status: 'status',
    name: NAME,
    // The default class and what follows from it, as the saved configuration holds it.
    capacity: {
      databaseClass: 'db.t4g.small',
      servingConcurrency: 11,
      apiRateLimit: 22,
      apiBurstLimit: 22,
      uiConcurrency: 20,
    },
    steps: {
      configure: true,
      run: 'complete',
      domain: 'route53',
      console: 'complete',
      tenant: 'complete',
      signingKeys: true,
      issueAdmin: true,
      enrolled: true,
      closed: true,
      finalized: 'complete',
    },
    // From the saved phase-two plan, not from any argument of this command.
    writes: 'tenants',
    // The address the link was issued for (as the job function stored it), for the front ends.
    adminEmail: 'first@example.test',
    remote: { available: true, enrolled: true, pendingToken: false, pendingExpiresAt: null },
  });

  // No token, operator credential or input secret value anywhere on disk under the environment
  // (and in the home), in any argv, in any progress line; files and the directory are private.
  const forbidden = [
    TOKEN,
    SECRET_ACCESS_KEY,
    SESSION_TOKEN,
    seed.awsFlowRuntimeHmacSecret,
    seed.awsLookupReadKeys[0].secret,
    seed.awsAdminIngressVerifySecret,
    seed.awsLoginUiProxySecret,
    seed.awsLoginUiOriginVerifySecret,
  ];
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  for (const path of await filesUnder(home)) {
    const text = await readFile(path, 'utf8');
    for (const value of forbidden) assert.ok(!text.includes(value), `${path} holds a secret`);
    assert.ok(!/"token"\s*:/u.test(text), path);
    if (path.startsWith(directory)) assert.equal((await stat(path)).mode & 0o077, 0, path);
  }
  for (const call of fake.world.calls)
    for (const value of forbidden) assert.ok(!call.args.join(' ').includes(value));
  for (const value of forbidden) assert.ok(!JSON.stringify(progress).includes(value));
  // The invokes of the admin setup actions took their response on stdout, never a file.
  const inMemory = fake.world.calls.filter(
    (call) => call.action === 'invoke' && call.args.at(-1) === '/dev/stdout'
  );
  assert.ok(inMemory.length >= 5);
  for (const call of inMemory) assert.equal(call.args[call.args.indexOf('--log-type') + 1], 'None');
});

test('an interrupted run resumes from state.json; changed inputs are refused', async (t) => {
  const { command, refused, fake, directory, answersPath, progress } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  // A refusal on the database stack's execution: blocked, then resumed by running again.
  fake.world.failOnce = (call) =>
    call.action === 'execute-change-set' && call.input.StackName.includes('-db');
  await refused(['run', '--name', NAME], 'aws_setup_access_denied');
  const blocked = await readSetupJson(join(directory, 'state.json'), { privateFile: true });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.currentStage, 'database');
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.ok(progress.some((line) => line.stage === 'database' && line.status === 'running'));
  // An edited config no longer matches the pinned plan.
  const configPath = join(directory, 'config.json');
  const config = await readSetupJson(configPath, { privateFile: true });
  const certificateArn = `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/def-456`;
  const { oidc } = config.freshEnvironment;
  await writeGuidedFile(configPath, {
    ...config,
    freshEnvironment: {
      ...config.freshEnvironment,
      certificateArn,
      oidc: {
        ...oidc,
        certificates: { issuer: { ...oidc.certificates.issuer, regional: certificateArn } },
      },
    },
  });
  await refused(['run', '--name', NAME], 'aws_setup_guided_inputs_changed');
  // Changed answers are refused by configure.
  await writeFile(
    answersPath,
    JSON.stringify({ ...JSON.parse(await readFile(answersPath, 'utf8')), region: 'us-east-1' })
  );
  await refused(['configure', '--answers', answersPath], 'aws_setup_guided_answers_changed');
});

test('the admin task roles stack: created at bootstrap from the generated config, resumed alone, carried to phase two', async (t) => {
  const { command, refused, fake, directory, answersPath } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  const config = await readSetupJson(join(directory, 'config.json'), { privateFile: true });
  assert.deepEqual(config.stacks.adminTaskRoles, {
    name: `${NAME}-bootstrap-task`,
    disposition: 'create',
  });
  // Interrupted after the bootstrap roles stack, at the admin task roles stack's execution.
  fake.world.failOnce = (call) =>
    call.action === 'execute-change-set' && call.input.StackName.includes(`${NAME}-bootstrap-task`);
  await refused(['run', '--name', NAME], 'aws_setup_access_denied');
  const plan = await readSetupJson(join(directory, 'plan.json'), { privateFile: true });
  assert.equal(plan.templates.adminTaskRoles.file, 'saml-idp-admin-task-roles.yaml');
  const blocked = await readSetupJson(join(directory, 'state.json'), { privateFile: true });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.currentStage, 'bootstrap');
  assert.notEqual(blocked.stages['bootstrap-admin-task']?.status, 'complete');
  const changesBefore = fake.world.changes.size;
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  // The resume finished only the missing stack: the bootstrap roles stack was not touched again
  // before the foundation stage (its later access-bind update is a stage of its own).
  const after = [...fake.world.changes.values()].slice(changesBefore).map((change) => change.kind);
  const foundationAt = after.indexOf('foundation');
  assert.ok(foundationAt >= 0);
  assert.ok(!after.slice(0, foundationAt).includes('bootstrap'), after.join(','));
  const state = await readSetupJson(join(directory, 'state.json'), { privateFile: true });
  assert.equal(state.stages['bootstrap-admin-task'].status, 'complete');
  assert.deepEqual(fake.parameters(`${NAME}-bootstrap-task`), {
    FoundationCfnServiceRoleName: `${NAME}-bootstrap-foundation-cfn`,
    FoundationStackName: NAME,
    IssuerHost: 'console.example.test',
    RuntimePermissionsBoundaryArn: `arn:aws:iam::123456789012:policy/authrim-dr/boundary/${NAME}-bootstrap-runtime-boundary`,
    WorkloadStackName: `${NAME}-workload`,
    WorkloadCfnServiceRoleName: `${NAME}-bootstrap-workload-cfn`,
  });
  // Phase one already runs the admin task: its public hosts sign end users in, and the task
  // sweeps the sign-in state they leave (the user stages wait for users).
  const roleArn = state.stages['bootstrap-admin-task'].outputs.AdminTaskScheduleRoleArn;
  const workload = fake.parameters(`${NAME}-workload`);
  assert.deepEqual(
    [workload.AdminTaskEnabled, workload.AdminTaskScheduleRoleArn],
    ['true', roleArn]
  );
  await command(['issue-admin', '--name', NAME, '--email', 'first@example.test']);
  fake.world.admin.enrolled = true;
  await command(['close-admin', '--name', NAME]);
  assert.equal(
    (await command(['finalize', '--name', NAME, '--writes', 'clients'])).writes,
    'clients'
  );
  await refused(
    ['finalize', '--name', NAME, '--writes', 'settings'],
    'aws_setup_guided_finalize_inputs_changed'
  );
  // Phase two carries the record (and its role ARN) and, at clients, keeps the admin task.
  const state2 = await readSetupJson(join(directory, 'state-2.json'), { privateFile: true });
  assert.deepEqual(state2.stages['bootstrap-admin-task'], state.stages['bootstrap-admin-task']);
  assert.match(
    state2.stages['bootstrap-admin-task'].outputs.AdminTaskScheduleRoleArn,
    /:role\/authrim-dr\/workload\/.+-admin-schedule$/u
  );
  const finalWorkload = fake.parameters(`${NAME}-workload`);
  assert.deepEqual(
    [finalWorkload.AdminTaskEnabled, finalWorkload.AdminTaskScheduleRoleArn],
    ['true', roleArn]
  );
});

test('finalize --writes users: the users grant, m5_users and the admin task with the carried schedule role; no way back', async (t) => {
  const { command, refused, fake, directory, answersPath } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME]);
  await command(['issue-admin', '--name', NAME, '--email', 'first@example.test']);
  fake.world.admin.enrolled = true;
  await command(['close-admin', '--name', NAME]);
  const finalized = await command(['finalize', '--name', NAME, '--writes', 'users']);
  assert.deepEqual([finalized.writes, finalized.adminApi.profile], ['users', 'm5_users']);
  assert.equal(fake.world.admin.grant, 'users');
  assert.equal(fake.parameters(`${NAME}-db`).AdminDatabaseProfile, 'users');
  const state = await readSetupJson(join(directory, 'state.json'), { privateFile: true });
  const roleArn = state.stages['bootstrap-admin-task'].outputs.AdminTaskScheduleRoleArn;
  assert.match(roleArn, /:role\/authrim-dr\/workload\/.+-admin-schedule$/u);
  const workload = fake.parameters(`${NAME}-workload`);
  assert.deepEqual(
    [workload.AdminTaskEnabled, workload.AdminTaskScheduleRoleArn],
    ['true', roleArn]
  );
  // Narrowing would remove the task and its schedule: refused, before anything changes.
  const changes = fake.world.changes.size;
  for (const writes of ['clients', 'none'])
    await refused(
      ['finalize', '--name', NAME, '--writes', writes],
      'aws_setup_guided_writes_downgrade_unsupported'
    );
  assert.equal(fake.world.changes.size, changes);
  // Without --writes, or with users again, the saved choice stands.
  for (const args of [[], ['--writes', 'users']])
    assert.equal((await command(['finalize', '--name', NAME, ...args])).writes, 'users');
});

test('the write set chosen at configure is saved in the guided record and taken by finalize', async (t) => {
  const { command, refused, fake, directory, answersPath } = await environment(t);
  await refused(
    ['configure', '--answers', answersPath, '--writes', 'everything'],
    'aws_setup_guided_arguments_invalid'
  );
  await command(['configure', '--answers', answersPath, '--writes', 'clients']);
  const record = await readSetupJson(join(directory, 'guided.json'), { privateFile: true });
  assert.equal(record.requestedWrites, 'clients');
  // Kept out of the config (plan one's digest does not depend on it).
  assert.equal(
    JSON.stringify(
      await readSetupJson(join(directory, 'config.json'), { privateFile: true })
    ).includes('clients'),
    false
  );
  // A re-run may repeat it or leave it out, not change it.
  await command(['configure', '--answers', answersPath, '--writes', 'clients']);
  await command(['configure', '--answers', answersPath]);
  await refused(
    ['configure', '--answers', answersPath, '--writes', 'users'],
    'aws_setup_guided_answers_changed'
  );
  await command(['run', '--name', NAME]);
  await command(['issue-admin', '--name', NAME, '--email', 'first@example.test']);
  fake.world.admin.enrolled = true;
  await command(['close-admin', '--name', NAME]);
  assert.equal((await command(['status', '--name', NAME])).requestedWrites, 'clients');
  // finalize without --writes (a resumed CLI, a restarted wizard) takes the saved choice.
  const finalized = await command(['finalize', '--name', NAME]);
  assert.deepEqual([finalized.writes, finalized.adminApi.profile], ['clients', 'm4_clients']);
});

test('a saved write set that is not one of the finalize choices makes the record invalid', async (t) => {
  const { command, refused, fake, directory, answersPath } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME]);
  await command(['issue-admin', '--name', NAME, '--email', 'first@example.test']);
  fake.world.admin.enrolled = true;
  await command(['close-admin', '--name', NAME]);
  const path = join(directory, 'guided.json');
  const record = await readSetupJson(path, { privateFile: true });
  assert.equal(Object.hasOwn(record, 'requestedWrites'), false);
  assert.equal(Object.hasOwn(await command(['status', '--name', NAME]), 'requestedWrites'), false);
  await writeGuidedFile(path, { ...record, requestedWrites: 'everything' });
  for (const args of [['status'], ['finalize']])
    await refused([...args, '--name', NAME], 'aws_setup_guided_record_invalid');
  // Without a saved choice finalize takes the default, as before.
  await writeGuidedFile(path, record);
  assert.equal((await command(['finalize', '--name', NAME])).writes, 'tenants');
});

test('an environment whose saved answers have no database class stays on the template defaults', async (t) => {
  const { command, refused, fake, directory, answersPath, answers } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  // What an environment configured before the class existed holds on disk.
  const answersFile = join(directory, 'answers.json');
  const saved = await readSetupJson(answersFile, { privateFile: true });
  const { databaseClass: _class, ...savedWithout } = saved;
  await writeGuidedFile(answersFile, savedWithout);
  const configPath = join(directory, 'config.json');
  const config = await readSetupJson(configPath, { privateFile: true });
  for (const name of ['foundation', 'workload', 'console', 'loginUi'])
    for (const key of [
      'DatabaseInstanceClass',
      'ReservedConcurrency',
      'ApiRateLimit',
      'ApiBurstLimit',
    ])
      delete config.stacks[name].parameters?.[key];
  for (const name of ['workload', 'console', 'loginUi'])
    if (Object.keys(config.stacks[name].parameters ?? {}).length === 0)
      delete config.stacks[name].parameters;
  await writeGuidedFile(configPath, config);

  // The same answers again: accepted, nothing sized, and asking for a class now is a change.
  await command(['configure', '--answers', answersPath]);
  assert.deepEqual(await readSetupJson(configPath, { privateFile: true }), config);
  assert.equal(Object.hasOwn(await command(['status', '--name', NAME]), 'capacity'), false);
  const sizedPath = `${answersPath}.sized`;
  await writeFile(sizedPath, JSON.stringify({ ...answers, databaseClass: 'db.t4g.small' }));
  await refused(['configure', '--answers', sizedPath], 'aws_setup_guided_answers_changed');

  await command(['run', '--name', NAME]);
  for (const stack of [NAME, `${NAME}-workload`, `${NAME}-console`, `${NAME}-login`])
    for (const key of ['DatabaseInstanceClass', 'ReservedConcurrency', 'ApiRateLimit'])
      assert.equal(Object.hasOwn(fake.parameters(stack), key), false, `${stack} ${key}`);
});

test('public hosts without the admin task roles stack are refused before any AWS change', async (t) => {
  // Public hosts sign end users in, and only the admin task sweeps the sign-in state they leave:
  // a configuration with them always has the task's schedule role (an older configuration, from
  // before the admin task, also predates the public hosts and is refused for that).
  const { command, refused, fake, directory, answersPath } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  const configPath = join(directory, 'config.json');
  const config = await readSetupJson(configPath, { privateFile: true });
  assert.notEqual(config.freshEnvironment.oidc, undefined);
  const { adminTaskRoles: _roles, ...stacks } = config.stacks;
  await writeGuidedFile(configPath, { ...config, stacks });
  const changes = fake.world.changes.size;
  await refused(['run', '--name', NAME], 'aws_setup_config_invalid');
  // A configure re-run keeps that configuration, which is refused again.
  await command(['configure', '--answers', answersPath]);
  await refused(['run', '--name', NAME], 'aws_setup_config_invalid');
  assert.equal(fake.world.changes.size, changes);
  assert.equal(fake.world.stacks.has(`${NAME}-bootstrap-task`), false);
});

test('the database job refusing users for an older runtime secret is reported by its name', async (t) => {
  const { command, refused, fake, directory, answersPath } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME]);
  await command(['issue-admin', '--name', NAME, '--email', 'first@example.test']);
  fake.world.admin.enrolled = true;
  await command(['close-admin', '--name', NAME]);
  fake.world.initializeRefusal = 'aws_db_bootstrap_users_requires_new_environment';
  const workload = fake.parameters(`${NAME}-workload`);
  await refused(
    ['finalize', '--name', NAME, '--writes', 'users'],
    'aws_db_bootstrap_users_requires_new_environment'
  );
  const state2 = await readSetupJson(join(directory, 'state-2.json'), { privateFile: true });
  assert.equal(state2.stages.initialize.code, 'aws_db_bootstrap_users_requires_new_environment');
  // The workload was not updated: it is still phase one's.
  assert.deepEqual(fake.parameters(`${NAME}-workload`), workload);
  // Any other refusal text of the job is never read: the generic code.
  fake.world.initializeRefusal = 'aws_db_bootstrap_something_else';
  await refused(
    ['finalize', '--name', NAME, '--writes', 'users'],
    'aws_setup_maintenance_invocation_failed'
  );
});

test('finalize resumes after an interruption at each of its steps', async (t) => {
  const { command, refused, fake, directory, answersPath } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME]);
  await command(['issue-admin', '--name', NAME, '--email', 'first@example.test']);
  fake.world.admin.enrolled = true;
  await command(['close-admin', '--name', NAME]);
  // Interrupted after plan-2 was written but before state-2: a plan-2 alone is picked up.
  const plan = await readSetupJson(join(directory, 'plan.json'), { privateFile: true });
  await writeGuidedFile(
    join(directory, 'plan-2.json'),
    await fake.createPlan(phaseTwoConfig(plan.config, 'settings'))
  );
  // Interrupted in the workload update: blocked, the job already on phase two's environment.
  fake.world.failOnce = (call) =>
    call.action === 'execute-change-set' && call.input.StackName.includes('-workload');
  await refused(['finalize', '--name', NAME, '--writes', 'settings'], 'aws_setup_access_denied');
  const state2 = await readSetupJson(join(directory, 'state-2.json'), { privateFile: true });
  assert.equal(state2.status, 'blocked');
  assert.equal(state2.stages.initialize.status, 'complete');
  assert.equal(fake.world.admin.grant, 'settings');
  // While phase two is incomplete, status reports it and the old serving manifest is still pinned.
  const blockedStatus = await command(['status', '--name', NAME]);
  assert.equal(blockedStatus.steps.finalized, 'blocked');
  assert.equal(blockedStatus.writes, 'settings');
  await refused(['close-admin', '--name', NAME], 'aws_setup_guided_finalize_started');
  const finalized = await command(['finalize', '--name', NAME, '--writes', 'settings']);
  assert.equal(finalized.adminApi.profile, 'm1_settings');
  // Repeated without --writes, the saved choice stands (not the default, which is wider).
  const repeated = await command(['finalize', '--name', NAME]);
  assert.deepEqual([repeated.writes, repeated.adminApi.profile], ['settings', 'm1_settings']);
});

test('a command writes guided.json as read under the lock: what another command wrote just before stays', async (t) => {
  const { command, fake, directory, answersPath, home } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME]);
  const guided = () => readSetupJson(join(directory, 'guided.json'), { privateFile: true });
  // A command that, after loading the environment and before taking the lock, waits for others
  // to complete in between.
  const interleaved = (args, between) => {
    let done = false;
    return runGuidedCommand(args, {
      root,
      home,
      dependencies: {
        ...fake.dependencies(home, []),
        lockSetupState: async (path) => {
          if (!done) {
            done = true;
            for (const other of between) await command(other);
          }
          return lockSetupState(path);
        },
      },
    });
  };
  // issue-admin between signing-keys' load and its lock: the issued link stays recorded.
  assert.equal(
    (
      await interleaved(
        ['signing-keys', '--name', NAME],
        [['issue-admin', '--name', NAME, '--email', 'first@example.test']]
      )
    ).status,
    'signing-keys-initialized'
  );
  let record = await guided();
  assert.equal(record.signingKeys.status, 'complete');
  assert.equal(record.issueAdmin.email, 'first@example.test');
  // close-admin and finalize between admin-status' load and its lock: both stay.
  fake.world.admin.enrolled = true;
  assert.equal(record.enrolled, undefined);
  assert.equal(
    (
      await interleaved(
        ['admin-status', '--name', NAME],
        [
          ['close-admin', '--name', NAME],
          ['finalize', '--name', NAME],
        ]
      )
    ).status,
    'admin-status'
  );
  record = await guided();
  assert.equal(record.enrolled, true);
  assert.ok(record.closed);
  assert.deepEqual(record.finalized, { writes: 'tenants' });
  assert.equal(record.issueAdmin.email, 'first@example.test');
  assert.equal(record.signingKeys.status, 'complete');
});

test('an IAM-user bootstrap principal needs a one-time MFA code for the operator session', async (t) => {
  const { command, refused, fake, answersPath, home } = await environment(t, { bootstrap: 'user' });
  await command(['configure', '--answers', answersPath]);
  await refused(['run', '--name', NAME], 'aws_setup_operator_mfa_required');
  const serial = `arn:aws:iam::${ACCOUNT}:mfa/admin`;
  await refused(
    ['run', '--name', NAME, '--mfa-serial', serial],
    'aws_setup_guided_arguments_invalid'
  );
  const result = await command([
    'run',
    '--name',
    NAME,
    '--mfa-serial',
    serial,
    '--mfa-code',
    '908172',
  ]);
  assert.equal(result.status, 'complete');
  assert.deepEqual(
    fake.world.assumeRequests.map((request) => [request.SerialNumber, request.TokenCode]).at(-1),
    [serial, '908172']
  );
  // The code is never written anywhere.
  for (const path of await filesUnder(home))
    assert.ok(!(await readFile(path, 'utf8')).includes('908172'), path);
});

test('configure with --expected-account refuses another account before any write', async (t) => {
  const { fake, directory, command, refused, answersPath } = await environment(t);
  await refused(
    ['configure', '--answers', answersPath, '--expected-account', '12345'],
    'aws_setup_guided_arguments_invalid'
  );
  await refused(
    ['configure', '--answers', answersPath, '--expected-account', '999999999999'],
    'aws_setup_guided_expected_account_mismatch'
  );
  // Only the identity was read: nothing created in AWS, nothing written locally.
  const reads = new Set([
    'sts/get-caller-identity',
    'iam/get-role',
    'configure/get',
    'ec2/describe-managed-prefix-lists',
  ]);
  assert.deepEqual(
    fake.world.calls
      .map((call) => `${call.service}/${call.action}`)
      .filter((operation) => !reads.has(operation)),
    []
  );
  assert.deepEqual(await filesUnder(directory).catch(() => []), []);
  // The confirmed account goes through, exactly as without the flag.
  const configured = await command([
    'configure',
    '--answers',
    answersPath,
    '--expected-account',
    ACCOUNT,
  ]);
  assert.equal(configured.status, 'configured');
  assert.equal(configured.accountId, ACCOUNT);
});

test('two configure runs of one checkout package one at a time; the lock goes with a failure', async (t) => {
  // Two environments (their own homes) built from the same checkout: one packaging lock.
  const shared = await mkdtemp(join(tmpdir(), 'authrim-checkout-'));
  t.after(() => rm(shared, { recursive: true, force: true }));
  const first = await environment(t, {}, { issuerOrigin: 'https://first.example.test' });
  const second = await environment(t, {}, { issuerOrigin: 'https://second.example.test' });
  const configure = (env, dependencies) =>
    runGuidedCommand(['configure', '--answers', env.answersPath], {
      root,
      home: env.home,
      dependencies: { ...dependencies, packageBuildLockRoot: shared },
    });
  const lockFile = join(shared, '.authrim', 'package-build.lock');
  first.fake.world.loginBuild = 'first build';
  second.fake.world.loginBuild = 'second build';
  const pinned = async (env) =>
    (await readSetupJson(join(env.directory, 'config.json'))).freshEnvironment.loginUi.package
      .sha256;
  const firstDependencies = first.fake.dependencies(first.home, []);
  const secondDependencies = second.fake.dependencies(second.home, []);
  let overlapped = false;
  const firstResult = await configure(first, {
    ...firstDependencies,
    packageLoginUi: async (input) => {
      // The second run starts while the first is building: it is refused before it builds.
      await assert.rejects(configure(second, secondDependencies), {
        code: 'aws_setup_guided_package_build_locked',
      });
      overlapped = true;
      return firstDependencies.packageLoginUi(input);
    },
  });
  assert.equal(overlapped, true);
  assert.equal(firstResult.status, 'configured');
  assert.equal(second.fake.world.packaged, 0);
  assert.deepEqual(second.fake.world.loginPackaged, []);
  assert.deepEqual(
    first.fake.world.loginPackaged.map((values) => values.PUBLIC_AUTHRIM_ISSUER),
    ['https://first.example.test']
  );
  await assert.rejects(stat(lockFile), { code: 'ENOENT' });
  // A failed build releases the lock; the next run packages its own build.
  await assert.rejects(
    configure(second, {
      ...secondDependencies,
      packageLoginUi: async () => {
        throw new Error('build broke');
      },
    }),
    /build broke/u
  );
  await assert.rejects(stat(lockFile), { code: 'ENOENT' });
  assert.equal((await configure(second, secondDependencies)).status, 'configured');
  // Each environment pinned its own build.
  assert.equal(await pinned(first), setupDigest('first build'));
  assert.equal(await pinned(second), setupDigest('second build'));
  assert.deepEqual(
    second.fake.world.loginPackaged.map((values) => values.PUBLIC_AUTHRIM_ISSUER),
    ['https://second.example.test']
  );
  // Both pinned: a re-run verifies its private copies and takes no packaging lock at all.
  await writeFile(
    lockFile,
    canonicalSetupJson({ pid: process.pid, host: 'elsewhere', token: 'x' })
  );
  assert.equal((await configure(first, firstDependencies)).status, 'configured');
  await rm(lockFile);
});

test('a packaging lock left by a run that is gone, or by an owner nobody can name, needs a person', async (t) => {
  const env = await environment(t);
  const lockFile = join(env.home, '.authrim', 'package-build.lock');
  await mkdir(join(env.home, '.authrim'), { recursive: true, mode: 0o700 });
  for (const owner of [
    { pid: 2 ** 31 - 2, host: hostname(), token: 'gone' },
    { pid: 0, host: '', token: 'nameless' },
  ]) {
    await writeFile(lockFile, canonicalSetupJson(owner), { mode: 0o600 });
    await env.refused(
      ['configure', '--answers', env.answersPath],
      'aws_setup_guided_package_build_lock_stale'
    );
    // Not taken over: the file is the one left behind.
    assert.deepEqual(await readSetupJson(lockFile, { privateFile: true }), owner);
  }
  assert.equal(env.fake.world.packaged, 0);
  await rm(lockFile);
  assert.equal(
    (await env.command(['configure', '--answers', env.answersPath])).status,
    'configured'
  );
});

test('configure with --expected-principal refuses another principal of the same account before any write', async (t) => {
  const { fake, directory, command, refused, answersPath } = await environment(t);
  const derived = await command(['derive', '--bootstrap-profile', 'bootstrap']);
  const principal = derived.bootstrapPrincipalArn;
  fake.world.calls.length = 0;
  await refused(
    ['configure', '--answers', answersPath, '--expected-principal', 'not-an-arn'],
    'aws_setup_guided_arguments_invalid'
  );
  await refused(
    [
      'configure',
      '--answers',
      answersPath,
      '--expected-account',
      ACCOUNT,
      '--expected-principal',
      `arn:aws:iam::${ACCOUNT}:role/SomeoneElse`,
    ],
    'aws_setup_guided_expected_principal_mismatch'
  );
  const reads = new Set([
    'sts/get-caller-identity',
    'iam/get-role',
    'configure/get',
    'ec2/describe-managed-prefix-lists',
  ]);
  assert.deepEqual(
    fake.world.calls
      .map((call) => `${call.service}/${call.action}`)
      .filter((operation) => !reads.has(operation)),
    []
  );
  assert.deepEqual(await filesUnder(directory).catch(() => []), []);
  const configured = await command([
    'configure',
    '--answers',
    answersPath,
    '--expected-account',
    ACCOUNT,
    '--expected-principal',
    principal,
  ]);
  assert.equal(configured.status, 'configured');
});

test('commands refuse unknown arguments and an unconfigured environment', async (t) => {
  const { refused } = await environment(t);
  await refused(['run'], 'aws_setup_guided_arguments_invalid');
  await refused(['run', '--name', NAME, '--extra', 'x'], 'aws_setup_guided_arguments_invalid');
  await refused(['unknown'], 'aws_setup_guided_arguments_invalid');
  await refused(['run', '--name', 'Bad_Name'], 'aws_setup_guided_name_invalid');
  await refused(['run', '--name', NAME], 'aws_setup_guided_not_configured');
  await refused(
    ['run', '--name', NAME, '--through', 'nowhere'],
    'aws_setup_guided_arguments_invalid'
  );
  // The canonical layout digest helper is the same one the plan uses.
  assert.equal(setupDigest(canonicalSetupJson({ a: 1 })).length, 64);
});

test('the readiness lookup never asks the system resolver for a name the DNS servers deny', async () => {
  const lookup = (resolver, options = {}) => {
    const fallback = [];
    return new Promise((done) => {
      freshLookup(
        'console.example.test',
        options,
        (error, address, family) => done({ error, address, family, fallback }),
        {
          resolver,
          fallback: (hostname, _options, callback) => {
            fallback.push(hostname);
            callback(null, '192.0.2.9', 4);
          },
        }
      );
    });
  };
  const denied = (code) => () => Promise.reject(Object.assign(new Error(code), { code }));
  // Not there yet: the answer is "not found", and the system's cache is never asked (it would
  // keep that answer for the browser long after the record exists).
  const missing = await lookup({ resolve4: denied('ENOTFOUND'), resolve6: denied('ENODATA') });
  assert.equal(missing.error?.code, 'ENOTFOUND');
  assert.deepEqual(missing.fallback, []);
  // Found by the DNS servers: their address.
  const found = await lookup({
    resolve4: () => Promise.resolve(['192.0.2.1']),
    resolve6: denied('ENODATA'),
  });
  assert.deepEqual([found.address, found.family, found.fallback], ['192.0.2.1', 4, []]);
  // The DNS servers cannot be reached at all (a VPN's own resolver, say): the system lookup.
  const unreachable = await lookup({
    resolve4: denied('ECONNREFUSED'),
    resolve6: denied('ETIMEOUT'),
  });
  assert.deepEqual(unreachable.fallback, ['console.example.test']);
  assert.equal(unreachable.address, '192.0.2.9');
  // One family got no answer (a timeout) while the other has no record: still the system lookup,
  // since "no AAAA" says nothing about the A record that could not be asked for.
  // Asked for explicitly (a domain the system resolves through its own resolver): the system only.
  const forced = await new Promise((done) => {
    freshLookup('console.example.test', {}, (error, address) => done({ error, address }), {
      resolver: { resolve4: denied('ENOTFOUND'), resolve6: denied('ENOTFOUND') },
      fallback: (_hostname, _options, callback) => callback(null, '192.0.2.7', 4),
      systemOnly: true,
    });
  });
  assert.equal(forced.address, '192.0.2.7');
  const mixed = await lookup({ resolve4: denied('ETIMEOUT'), resolve6: denied('ENODATA') });
  assert.deepEqual(mixed.fallback, ['console.example.test']);
  assert.equal(mixed.address, '192.0.2.9');
});
