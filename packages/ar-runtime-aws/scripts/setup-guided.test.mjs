// The guided setup end to end against the in-memory AWS (setup-guided.test-fake.mjs): derive,
// configure, run (stage by stage, and after an interruption), signing keys, the first
// administrator's setup (issue, status before and after enrolment, close), phase two (finalize on
// the same stacks) and status; refusals; and that no file under the environment directory, no
// argv and no progress line ever holds the setup token, the operator credentials or the input
// secret's values.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { canonicalSetupJson, readSetupJson, setupDigest } from './setup-execution-state.mjs';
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
  // The three generated values, in the shapes the job accepts; then the console's own
  // origin-verify secret with only the same awsAdminIngressVerifySecret value.
  assert.equal(fake.world.secretValues.length, 2);
  const seed = fake.world.secretValues[0];
  assert.deepEqual(fake.world.secretValues[1], {
    awsAdminIngressVerifySecret: seed.awsAdminIngressVerifySecret,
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
    'awsLookupReadKeys',
  ]);
  assert.match(seed.awsAdminIngressVerifySecret, /^[A-Za-z0-9_-]{43}$/u);
  // configure again with the same answers changes nothing and creates no second secret.
  assert.deepEqual(await command(['configure', '--answers', answersPath]), configured);
  assert.equal(fake.world.secretValues.length, 2);

  // Stage by stage: every boundary is a resumable stopping point.
  for (const stage of EXECUTION_STAGES.slice(0, -1)) {
    const result = await command(['run', '--name', NAME, '--through', stage]);
    assert.equal(result.stage, stage);
    const state = await readSetupJson(join(directory, 'state.json'), { privateFile: true });
    assert.equal(state.stages[stage].status, 'complete', stage);
  }
  const ran = await command(['run', '--name', NAME]);
  assert.deepEqual(ran, { status: 'complete', stage: 'complete', name: NAME, origin: CONSOLE });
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
  // Without --writes, finalize enables the widest write set: clients.
  assert.deepEqual(finalized, {
    status: 'finalized',
    writes: 'clients',
    adminApi: { profile: 'm4_clients', mode: 'read_write', origin: CONSOLE },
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
  assert.equal(db.AdminDatabaseProfile, 'clients');
  const state1 = await readSetupJson(join(directory, 'state.json'), { privateFile: true });
  const state2 = await readSetupJson(join(directory, 'state-2.json'), { privateFile: true });
  assert.equal(db.InitializationId, state1.initializationId);
  assert.equal(state2.initializationId, state1.initializationId);
  assert.equal(fake.world.admin.grant, 'clients');
  const manifest = await readFile(
    join(directory, 'state-2.json.assets/runtime-manifest.json'),
    'utf8'
  );
  assert.equal(JSON.parse(manifest).adminApi.profile, 'm4_clients');
  assert.equal(fake.parameters(`${NAME}-workload`).ManifestSha256, setupDigest(manifest));
  // Phase one's state is left as it was.
  assert.equal(state1.status, 'complete');
  assert.equal((await command(['finalize', '--name', NAME])).status, 'finalized');
  await refused(['close-admin', '--name', NAME], 'aws_setup_guided_finalize_started');
  await refused(
    ['finalize', '--name', NAME, '--writes', 'settings'],
    'aws_setup_guided_finalize_inputs_changed'
  );

  assert.deepEqual(await command(['status', '--name', NAME]), {
    status: 'status',
    name: NAME,
    steps: {
      configure: true,
      run: 'complete',
      domain: 'route53',
      console: 'complete',
      signingKeys: true,
      issueAdmin: true,
      enrolled: true,
      closed: true,
      finalized: 'complete',
    },
    // From the saved phase-two plan, not from any argument of this command.
    writes: 'clients',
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
  await writeGuidedFile(configPath, {
    ...config,
    freshEnvironment: {
      ...config.freshEnvironment,
      certificateArn: `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/def-456`,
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
