// The guided engine's safety edges: the AWS CLI's command history (never on for a secret-bearing
// call), Ctrl+C/SIGTERM (the in-flight request finishes, the locks are released, the same command
// resumes; a crashed process's lock is still reported), hosted-zone paging, and the phase-two
// writes in `status`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createAwsSetupCli, NO_CONFIG_FILE, SECRET_OPERATIONS } from './setup-aws-cli.mjs';
import { readSetupJson } from './setup-execution-state.mjs';
import { findHostedZone } from './setup-guided-domain.mjs';
import {
  createInterruption,
  INTERRUPTED,
  INTERRUPTED_FORCED,
  runWithSignals,
} from './setup-guided-interrupt.mjs';
import { runGuidedCommand } from './setup-guided.mjs';
import { CONSOLE, createFakeAws, NAME, REGION } from './setup-guided.test-fake.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));

async function environment(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'authrim-guided-safety-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fake = createFakeAws(root, options);
  const progress = [];
  const base = { ...fake.dependencies(home, progress), timeoutMs: 30 * 60_000 };
  const directory = join(home, '.authrim', 'aws', NAME);
  const command = (args, extra = {}) =>
    runGuidedCommand(args, { root, home, dependencies: { ...base, ...extra } });
  const answersPath = join(home, 'answers.json');
  await writeFile(
    answersPath,
    JSON.stringify({
      name: NAME,
      region: REGION,
      bootstrapProfile: 'bootstrap',
      consoleOrigin: CONSOLE,
      webAdapterLayerVersion: 25,
      caBundlePath: '/tmp/ca.pem',
    })
  );
  const read = (file) => readSetupJson(join(directory, file), { privateFile: true });
  const locks = async () => (await readdir(directory)).filter((name) => name.endsWith('.lock'));
  return { home, fake, base, directory, command, answersPath, read, locks };
}

const rejectsWith = (promise, code) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    return true;
  });

// --- CLI history -------------------------------------------------------------------------------

function recorder(history) {
  const calls = [];
  const runProcess = async (_binary, args, options) => {
    calls.push({ args, env: options.env });
    if (args[0] === 'configure')
      return history === undefined
        ? { exitCode: 1, stdout: '' }
        : typeof history === 'number'
          ? { exitCode: history, stdout: '', stderr: 'The config profile could not be found' }
          : { exitCode: 0, stdout: `${history}\n` };
    if (args[0] === 'lambda') return { exitCode: 0, stdout: '{"ok":true}{"StatusCode":200}' };
    return { exitCode: 0, stdout: '{}' };
  };
  return { calls, runProcess };
}

const SECRET_CALLS = [
  [
    'sts',
    'assume-role',
    {
      RoleArn: 'arn:aws:iam::123456789012:role/authrim-dr/operator/x',
      RoleSessionName: 'ab',
      DurationSeconds: 3600,
    },
  ],
  [
    'secretsmanager',
    'create-secret',
    { Name: 'x', ClientRequestToken: '22222222-2222-4222-8222-222222222222', Description: 'd' },
    { secretValue: '{"k":"v"}' },
  ],
  [
    'secretsmanager',
    'put-secret-value',
    { SecretId: 'x', ClientRequestToken: '22222222-2222-4222-8222-222222222222' },
    { secret: '/tmp/s.json' },
  ],
  [
    'secretsmanager',
    'get-secret-value',
    {
      SecretId: `arn:aws:secretsmanager:${REGION}:123456789012:secret:${NAME}-db-input-AbCdEf`,
      VersionId: '22222222-2222-4222-8222-222222222222',
    },
  ],
  [
    'lambda',
    'invoke',
    { FunctionName: 'maintenance', LogType: 'None' },
    { payload: '/tmp/p.json', response: '/dev/stdout' },
  ],
];

test('profile mode: every secret-bearing operation is refused while cli_history is enabled', async () => {
  assert.deepEqual(
    [...SECRET_OPERATIONS].sort(),
    SECRET_CALLS.map(([service, action]) => `${service}/${action}`).sort()
  );
  for (const call of SECRET_CALLS) {
    const { calls, runProcess } = recorder('enabled');
    const aws = createAwsSetupCli({ region: REGION, profile: 'bootstrap' }, { runProcess });
    await rejectsWith(aws(...call), 'aws_setup_cli_history_enabled');
    // Only the local read ran: the profile's own setting, no AWS request at all.
    assert.deepEqual(
      calls.map((c) => c.args),
      [['configure', 'get', 'cli_history', '--profile', 'bootstrap']]
    );
  }
  // Unset or any other value: allowed, and the setting is read once per transport.
  for (const history of [undefined, 'disabled']) {
    const { calls, runProcess } = recorder(history);
    const aws = createAwsSetupCli({ region: REGION, profile: 'bootstrap' }, { runProcess });
    for (const call of SECRET_CALLS) await aws(...call);
    assert.equal(calls.filter((c) => c.args[0] === 'configure').length, 1);
    assert.equal(calls.length, 1 + SECRET_CALLS.length);
  }
  // Operations without a secret never read it.
  const { calls, runProcess } = recorder('enabled');
  const aws = createAwsSetupCli({ region: REGION, profile: 'bootstrap' }, { runProcess });
  await aws('sts', 'get-caller-identity');
  await aws('cloudformation', 'describe-stacks', { StackName: 'x' });
  assert.ok(calls.every((c) => c.args[0] !== 'configure'));
  // A setting the CLI cannot report (for example an unknown profile) is not taken as off.
  const failing = recorder(255);
  await rejectsWith(
    createAwsSetupCli({ region: REGION, profile: 'nope' }, failing)(...SECRET_CALLS[1]),
    'aws_setup_cli_history_unknown'
  );
});

test('in-memory credential mode: no config file at all, so history cannot be on', async () => {
  const { calls, runProcess } = recorder('enabled');
  const aws = createAwsSetupCli(
    {
      region: REGION,
      credentials: async () => ({
        AccessKeyId: 'ASIAEXAMPLEEXAMPLE01',
        SecretAccessKey: 'S'.repeat(40),
        SessionToken: 'Q'.repeat(64),
      }),
    },
    { runProcess }
  );
  for (const call of SECRET_CALLS.slice(1)) await aws(...call);
  await aws('sts', 'get-caller-identity');
  assert.ok(calls.every((c) => c.args[0] !== 'configure'));
  for (const { env } of calls) {
    assert.equal(env.AWS_CONFIG_FILE, NO_CONFIG_FILE);
    assert.equal(env.AWS_SHARED_CREDENTIALS_FILE, NO_CONFIG_FILE);
  }
});

test('the guided configure stops before creating any secret while history is on', async (t) => {
  const { fake, command, answersPath } = await environment(t);
  fake.world.cliHistory = 'enabled';
  await rejectsWith(
    command(['configure', '--answers', answersPath]),
    'aws_setup_cli_history_enabled'
  );
  assert.equal(fake.world.calls.filter((call) => call.action === 'create-secret').length, 0);
  assert.deepEqual([...new Set(fake.world.historyChecks)], ['bootstrap']);
  // Turned off: configure goes on.
  fake.world.cliHistory = undefined;
  assert.equal((await command(['configure', '--answers', answersPath])).status, 'configured');
});

// --- Ctrl+C / SIGTERM ------------------------------------------------------------------------

test('a signal during a waiting loop: interrupted, no lock left, the same command resumes', async (t) => {
  const { fake, command, answersPath, read, locks } = await environment(t, { zone: false });
  await command(['configure', '--answers', answersPath]);
  // Everything up to the certificates first; the next run then waits for the owner there.
  await command(['run', '--name', NAME, '--through', 'manifest']);
  const interruption = createInterruption();
  let polls = 0;
  await rejectsWith(
    command(['run', '--name', NAME], {
      interruption,
      // The manual mode waits for the certificates; Ctrl+C arrives during that wait.
      sleep: () => {
        polls += 1;
        if (polls < 1) return Promise.resolve();
        interruption.request();
        // A wait that would never end on its own: only the signal ends it.
        return new Promise(() => {});
      },
    }),
    INTERRUPTED
  );
  assert.deepEqual(await locks(), []);
  const waiting = await read('console-state.json');
  assert.equal(waiting.currentStage, 'certificates');
  assert.equal(waiting.code, undefined);
  // Resumed without a signal once the owner validated: the run completes.
  fake.world.externalDns.validation = true;
  fake.world.externalDns.host = 'd111111abcdef8.cloudfront.net';
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
});

test('a signal during an in-flight request: it finishes, nothing new starts, then resume', async (t) => {
  const { fake, command, answersPath, read, locks } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  const interruption = createInterruption();
  let release;
  const started = [];
  // The foundation's change set creation is slow; Ctrl+C arrives while it is in flight.
  const runProcess = async (binary, args, options) => {
    const input = args.includes('--cli-input-json')
      ? JSON.parse(args[args.indexOf('--cli-input-json') + 1])
      : {};
    started.push(`${args[0]}/${args[1]}`);
    if (args[1] === 'create-change-set' && input.StackName === NAME && !release) {
      const result = fake.runProcess(binary, args, options);
      await new Promise((resolve) => {
        release = resolve;
        interruption.request();
        setTimeout(resolve, 20);
      });
      return result;
    }
    return fake.runProcess(binary, args, options);
  };
  await rejectsWith(
    command(['run', '--name', NAME], {
      interruption,
      createAws: (target) => createAwsSetupCli(target, { runProcess }),
    }),
    INTERRUPTED
  );
  // The in-flight request completed (its change set exists) and nothing ran after it.
  assert.equal(started.at(-1), 'cloudformation/create-change-set');
  assert.ok([...fake.world.changes.values()].some((change) => change.kind === 'foundation'));
  assert.deepEqual(await locks(), []);
  // Recorded as it was: that stage waits for its change set (or is blocked as interrupted when
  // the next call was refused inside it); either way the same command resumes.
  const state = await read('state.json');
  assert.ok(['inProgress', 'blocked'].includes(state.status), state.status);
  assert.ok(state.code === undefined || state.code === INTERRUPTED, state.code);
  // The same command resumes and completes, reusing that change set.
  const before = [...fake.world.changes.values()].filter((c) => c.kind === 'foundation').length;
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.equal(
    [...fake.world.changes.values()].filter((c) => c.kind === 'foundation').length,
    before
  );
});

test("a crashed process's lock is still reported for review", async (t) => {
  const { command, answersPath, directory } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  // A process that has exited: its pid no longer exists.
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid;
  await new Promise((resolve) => child.on('exit', resolve));
  await writeFile(
    join(directory, 'guided.json.lock'),
    JSON.stringify({ host: hostname(), pid, token: 'x' }),
    { mode: 0o600 }
  );
  await rejectsWith(command(['run', '--name', NAME]), 'aws_setup_stale_lock_requires_review');
});

function host() {
  const emitter = new EventEmitter();
  const out = [];
  emitter.stdout = { write: (line) => out.push(JSON.parse(line)) };
  emitter.exits = [];
  emitter.exit = (code) => emitter.exits.push(code);
  emitter.out = out;
  return emitter;
}

test('process wiring: one signal ends interrupted; a second one, or the grace period, forces', async () => {
  // First signal: the run sees the request, unwinds, one blocked line with the distinct code.
  const first = host();
  await runWithSignals(
    async (interruption) => {
      first.emit('SIGINT');
      interruption.check();
    },
    { host: first }
  );
  assert.deepEqual(first.out, [{ status: 'blocked', code: INTERRUPTED }]);
  assert.equal(first.exitCode, 2);
  assert.deepEqual(first.exits, []);
  assert.equal(first.listenerCount('SIGINT'), 0);
  // A local step killed by the same Ctrl+C is reported as the interruption too.
  const local = host();
  await runWithSignals(
    async () => {
      local.emit('SIGTERM');
      throw new Error('child killed');
    },
    { host: local }
  );
  assert.deepEqual(local.out, [{ status: 'blocked', code: INTERRUPTED }]);
  // Second signal: forced at once, nothing printed afterwards.
  const second = host();
  let finish;
  const running = runWithSignals(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    { host: second }
  );
  second.emit('SIGINT');
  second.emit('SIGINT');
  assert.deepEqual(second.exits, [130]);
  finish({ status: 'complete' });
  await running;
  assert.deepEqual(second.out, [{ status: 'blocked', code: INTERRUPTED_FORCED }]);
  // The grace period running out forces as well.
  const slow = host();
  let done;
  const pending = runWithSignals(
    () =>
      new Promise((resolve) => {
        done = resolve;
      }),
    { host: slow, graceMs: 5 }
  );
  slow.emit('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(slow.exits, [130]);
  done({});
  await pending;
  assert.deepEqual(slow.out, [{ status: 'blocked', code: INTERRUPTED_FORCED }]);
  // No signal: the result line, nothing else.
  const quiet = host();
  await runWithSignals(async () => ({ status: 'complete' }), { host: quiet });
  assert.deepEqual(quiet.out, [{ status: 'complete' }]);
});

// --- Hosted zone paging ----------------------------------------------------------------------

function zones(pagesByName) {
  const requests = [];
  const aws = async (_service, _action, input) => {
    requests.push(input);
    const pages = pagesByName[input.DNSName] ?? [[]];
    const index = input.HostedZoneId ? Number(input.HostedZoneId.slice(-1)) : 0;
    const page = pages[index];
    const more = index + 1 < pages.length;
    return {
      HostedZones: page,
      IsTruncated: more,
      ...(more ? { NextDNSName: `${input.DNSName}.`, NextHostedZoneId: `ZNEXT${index + 1}` } : {}),
    };
  };
  return { aws, requests };
}
const zone = (id, name, privateZone) => ({
  Id: `/hostedzone/${id}`,
  Name: `${name}.`,
  Config: { PrivateZone: privateZone },
});

test('hosted zones: every page of the candidate name is read, in any order', async () => {
  // private, public | public: two public zones of one name are refused.
  const ambiguous = zones({
    'example.test': [
      [zone('ZPRIVATE1', 'example.test', true), zone('ZPUBLIC1', 'example.test', false)],
      [zone('ZPUBLIC2', 'example.test', false)],
    ],
  });
  await rejectsWith(
    findHostedZone(ambiguous.aws, 'console.example.test'),
    'aws_setup_guided_domain_zone_ambiguous'
  );
  // private, private | public: the public zone on the second page is found.
  const hidden = zones({
    'example.test': [
      [zone('ZPRIVATE1', 'example.test', true), zone('ZPRIVATE2', 'example.test', true)],
      [zone('ZPUBLIC1', 'example.test', false)],
    ],
  });
  assert.deepEqual(await findHostedZone(hidden.aws, 'console.example.test'), {
    hostedZoneId: 'ZPUBLIC1',
    zoneName: 'example.test',
  });
  assert.deepEqual(
    hidden.requests.filter((r) => r.DNSName === 'example.test'),
    [
      { DNSName: 'example.test', MaxItems: '2' },
      { DNSName: 'example.test', HostedZoneId: 'ZNEXT1', MaxItems: '2' },
    ]
  );
  // The longer name is tried first, with its own pages: private only there, so the parent wins.
  const nested = zones({
    'console.example.test': [[zone('ZPRIVATE9', 'console.example.test', true)]],
    'example.test': [[zone('ZPUBLIC1', 'example.test', false)]],
  });
  assert.equal((await findHostedZone(nested.aws, 'console.example.test')).hostedZoneId, 'ZPUBLIC1');
  // A page that moves on to another name ends that name.
  const other = zones({
    'example.test': [[zone('ZPRIVATE1', 'example.test', true), zone('ZX', 'other.test', false)]],
  });
  assert.equal(await findHostedZone(other.aws, 'console.example.test'), undefined);
  // Too many zones of one name: refused rather than guessed.
  const many = zones({
    'example.test': Array.from({ length: 12 }, (_, i) => [
      zone(`ZPRIVATE${i}`, 'example.test', true),
      zone(`ZPRIVATEB${i}`, 'example.test', true),
    ]),
  });
  await rejectsWith(
    findHostedZone(many.aws, 'console.example.test'),
    'aws_setup_guided_domain_zone_lookup_incomplete'
  );
  // The transport accepts the paging marker, a zone id only.
  const { runProcess } = recorder(undefined);
  const aws = createAwsSetupCli(
    { region: REGION, profile: 'bootstrap', scope: { host: 'console.example.test' } },
    { runProcess }
  );
  await aws('route53', 'list-hosted-zones-by-name', {
    DNSName: 'example.test',
    HostedZoneId: 'ZNEXT1',
    MaxItems: '2',
  });
  await rejectsWith(
    aws('route53', 'list-hosted-zones-by-name', {
      DNSName: 'example.test',
      HostedZoneId: '/hostedzone/../x',
      MaxItems: '2',
    }),
    'aws_setup_operation_invalid'
  );
});
