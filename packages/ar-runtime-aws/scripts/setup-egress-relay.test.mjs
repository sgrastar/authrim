// Setup's `relay` stage: where it runs, what the later stages learn from it, how it resumes, and
// that an environment from before it is refused by name while a finished one stays finished.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAwsSetupCli } from './setup-aws-cli.mjs';
import {
  canonicalSetupJson,
  readSetupJson,
  setupDigest,
  writeSetupState,
} from './setup-execution-state.mjs';
import {
  createExecutionPlan,
  EXECUTION_STAGES,
  normalizeExecutionConfig,
  verifyExecutionPlan,
} from './setup-execution-plan.mjs';
import { egressRelayConcurrency } from './setup-egress-relay.mjs';
import { runGuidedCommand } from './setup-guided.mjs';
import { ACCOUNT, CONSOLE, createFakeAws, NAME, REGION } from './setup-guided.test-fake.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const PREDATES = 'aws_setup_environment_predates_egress_relay';
const RELAY_ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:relay`;

async function guided(t) {
  const home = await mkdtemp(join(tmpdir(), 'authrim-egress-relay-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fake = createFakeAws(root);
  const dependencies = fake.dependencies(home, []);
  const directory = join(home, '.authrim', 'aws', NAME);
  const command = (args, extra = {}) =>
    runGuidedCommand(args, { root, home, dependencies: { ...dependencies, ...extra } });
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
  await command(['configure', '--answers', answersPath]);
  return { fake, command, directory, answersPath, read };
}

/** Per stage, the digest of what its stack is deployed with, without the values made per run. */
async function stackInputs(fake, read) {
  const digests = {};
  for (const file of ['state.json', 'console-state.json'])
    for (const [stage, record] of Object.entries((await read(file)).stages)) {
      if (record.parameters === undefined) continue;
      const {
        EgressRelay: _enabled,
        EgressRelayFunctionArn: _function,
        LambdaEndpointSecurityGroupId: _group,
        ...parameters
      } = record.parameters;
      const { StackName: stack, RoleARN: role = null } = fake.lookup(record.stackId);
      digests[stage] = setupDigest(
        canonicalSetupJson({ stack, role, parameters })
          .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu, 'uuid')
          .replace(/"version-\d+"/gu, '"version"')
      );
    }
  return digests;
}

test('the relay is created after the upload, by the bootstrap administrator, and wired into the later stages', async (t) => {
  assert.deepEqual(EXECUTION_STAGES.slice(EXECUTION_STAGES.indexOf('upload')).slice(0, 3), [
    'upload',
    'relay',
    'database',
  ]);
  const { fake, command, read } = await guided(t);
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  const state = await read('state.json');
  const plan = await read('plan.json');
  const artifact = state.stages.upload.receipt.artifacts.relay;
  assert.deepEqual(fake.parameters(`${NAME}-relay`), {
    WorkloadStackName: `${NAME}-workload`,
    VpcId: 'vpc-123',
    PrivateSubnetIds: 'subnet-a,subnet-b',
    ArtifactBucket: 'fresh-assets',
    ArtifactKey: artifact.key,
    ArtifactObjectVersion: artifact.versionId,
    ReservedConcurrency: egressRelayConcurrency(plan.config),
  });
  const about = (call) => String(call.input.StackName ?? '').includes(`${NAME}-relay`);
  const relayCalls = fake.world.calls.filter(about);
  assert.ok(relayCalls.length > 0);
  // Never the operator role, and no deployment role on the stack.
  assert.ok(relayCalls.every((call) => call.profile === 'bootstrap'));
  assert.equal(fake.lookup(`${NAME}-relay`).RoleARN, undefined);
  assert.equal(fake.parameters(`${NAME}-db`).EgressRelay, 'enabled');
  assert.ok(!Object.values(fake.parameters(`${NAME}-db`)).includes(RELAY_ARN));
  for (const stack of [`${NAME}-bootstrap`, `${NAME}-workload`]) {
    const parameters = fake.parameters(stack);
    assert.equal(parameters.EgressRelayFunctionArn, RELAY_ARN, stack);
    assert.equal(parameters.LambdaEndpointSecurityGroupId, 'sg-0e1a7', stack);
  }
  for (const stack of [NAME, `${NAME}-console`, `${NAME}-login`])
    assert.ok(!Object.keys(fake.parameters(stack)).some((key) => /Relay/u.test(key)), stack);
});

test('the other stages are deployed with exactly what they were before the relay', async (t) => {
  // Computed with this same function from the setup before the relay existed. The input hash is
  // made of these values and the template's bytes (setup-template-store.test.mjs pins how).
  const pinned = {
    templates: 'd709135b0176b4f470fb50b8225b008e161a20401f9568055b247f4355120f89',
    bootstrap: '65a25187bc5834c523f6078494453d0529c0f9ff62837a279139817404965243',
    'bootstrap-admin-task': 'a5a0af56851b27f1960937da016fafedca322acf7bf5bfa2ecf3b9dfcbbf94df',
    'bootstrap-signing-key': 'f3030abd88165a8bff4f15b5fe7675d26a2615a509deba4f2542305e946912c5',
    foundation: 'a71116715dd22a7d2decd5bfef2d3660bca5a42392c794e6d586a732ff4cbe86',
    access: 'dabc30b8e64299c9b03e7801e67b8621a7b9343f253cdaf4cc50cc8dbec91610',
    database: 'c3fc5f8a1129b237a13a5228a7d509a856cb9c4c41b68dc2d65362ff698e13e9',
    'runtime-bind': 'eee155fd5de2acec1a6d462cf97ed583a371f966473ae4791b8e27bee68e3e02',
    workload: '3ad40ac19a53c59024df13f9b27e500f9071d5c02ea54a1aeabd8ae728345d55',
    'console-bind': '7cc01dfaf2904596bcae94e14c287a662801f2b8dd711bba6f495f8962643639',
    console: 'c3624ad5d126f82de3bf9a5f94b2a974cf4b54b28285ea99333494e7fdaa9939',
    'login-ui-bind': 'ef3337c4692b5ddf0cbbecf8fa8fed1682b57454d3a7efd1a8fbcd5f684e9cd8',
    'login-ui': '616f358d7c16b671e419aa9b9142a441733ae59ba32ebafa7788085995e9b368',
    edge: 'f5ebd8d8a8e2a4c918b8ded889fea0d45b674950b3454aa6d88cdee70a0abdf5',
    'tenant-edge': 'b71bf73c3fe179eb5606b43a6afd21735fd03f3fd352860eb0979389a7b5d688',
  };
  const { fake, command, read } = await guided(t);
  await command(['run', '--name', NAME]);
  const { relay: _relay, ...others } = await stackInputs(fake, read);
  assert.deepEqual(others, pinned);
});

test('a lost response is found again, and the stack is created once', async (t) => {
  const { fake, command, read } = await guided(t);
  // AWS did what was asked, but its answer never arrived: once per action.
  const lost = new Set(['create-change-set', 'execute-change-set']);
  const createAws = (target, options = {}) =>
    createAwsSetupCli(target, {
      ...options,
      runProcess: async (...call) => {
        const result = await fake.runProcess(...call);
        const { action, input } = fake.world.calls.at(-1) ?? {};
        const relay = String(input?.StackName ?? '').includes(`${NAME}-relay`);
        if (!relay || !lost.delete(action)) return result;
        return { exitCode: 255, stderr: 'Read timeout on endpoint' };
      },
    });
  let stopped = 0;
  let result;
  while (result === undefined)
    try {
      result = await command(['run', '--name', NAME], { createAws });
    } catch {
      stopped += 1;
      assert.ok(stopped <= 2);
      const blocked = await read('state.json');
      assert.equal(blocked.currentStage, 'relay');
      assert.equal(blocked.stages.database, undefined);
    }
  assert.equal(result.status, 'complete');
  assert.equal(lost.size, 0);
  const created = [...fake.world.changes.values()].filter((change) => change.kind === 'relay');
  assert.equal(created.length, 1);
  const count = (action) =>
    fake.world.calls.filter(
      (call) => call.action === action && String(call.input.StackName).includes(`${NAME}-relay`)
    ).length;
  assert.equal(count('create-change-set'), 1);
  assert.equal(count('execute-change-set'), 1);
});

test('a refused request stops at the relay stage, and the next run goes on from there', async (t) => {
  const { fake, command, read } = await guided(t);
  for (const action of ['create-change-set', 'execute-change-set']) {
    fake.world.failOnce = (call) =>
      call.action === action && String(call.input.StackName).includes(`${NAME}-relay`);
    await assert.rejects(command(['run', '--name', NAME]), { code: 'aws_setup_access_denied' });
    const blocked = await read('state.json');
    assert.equal(blocked.currentStage, 'relay');
    assert.equal(blocked.stages.upload.status, 'complete');
    assert.equal(blocked.stages.database, undefined);
  }
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
});

test('the last stage refuses a relay that is not the packaged one outside the VPC', async (t) => {
  const { fake, command, read } = await guided(t);
  for (const configuration of [
    { CodeSha256: 'other' },
    { State: 'Pending' },
    { VpcConfig: { VpcId: 'vpc-123', SubnetIds: ['subnet-a'], SecurityGroupIds: ['sg-1'] } },
  ]) {
    fake.world.relayConfiguration = configuration;
    await assert.rejects(command(['run', '--name', NAME]), {
      code: 'aws_setup_egress_relay_changed',
    });
    assert.equal((await read('state.json')).currentStage, 'complete');
  }
  // What AWS answers for a function without a VPC.
  fake.world.relayConfiguration = {
    VpcConfig: { VpcId: '', SubnetIds: [], SecurityGroupIds: [] },
  };
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
});

test('the relay has at least the serving function’s concurrency', () => {
  const config = (value) => ({
    stacks: { workload: value === undefined ? {} : { parameters: { ReservedConcurrency: value } } },
  });
  assert.equal(egressRelayConcurrency(config()), '5');
  assert.equal(egressRelayConcurrency(config('3')), '5');
  assert.equal(egressRelayConcurrency(config('27')), '27');
  assert.equal(egressRelayConcurrency(config('100')), '100');
});

/** The files of a finished environment as the setup before the relay wrote them. */
async function withoutRelay(read, rename = (text) => text) {
  const files = {};
  for (const file of [
    'guided.json',
    'answers.json',
    'config.json',
    'plan.json',
    'state.json',
    'console-state.json',
  ])
    files[file] = JSON.parse(rename(JSON.stringify(await read(file))));
  const plan = files['plan.json'];
  const state = files['state.json'];
  delete files['config.json'].stacks.egressRelay;
  delete plan.config.stacks.egressRelay;
  delete plan.templates.egressRelay;
  plan.stages = plan.stages.filter((stage) => stage !== 'relay');
  delete state.stages.relay;
  delete state.stages.templates.objects.egressRelay;
  delete state.stages.prepare.receipt.artifacts.relay;
  delete state.stages.upload.receipt.artifacts.relay;
  delete state.uploads.relay;
  const planSha256 = setupDigest(canonicalSetupJson(plan));
  for (const file of ['state.json', 'console-state.json']) files[file].planSha256 = planSha256;
  return { files, plan, planSha256 };
}

test('an environment from before the relay is refused by name, and stays finished where it was', async (t) => {
  const { fake, command, directory, answersPath, read } = await guided(t);
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  const status = await command(['status', '--name', NAME]);
  const { files, plan, planSha256 } = await withoutRelay(read);
  for (const [file, value] of Object.entries(files)) {
    await rm(join(directory, file));
    await writeSetupState(join(directory, file), value);
  }
  // Its job function was never told of a relay.
  const job = fake.lookup(`${NAME}-db`);
  job.Parameters = job.Parameters.filter((item) => item.ParameterKey !== 'EgressRelay');
  assert.deepEqual(await command(['status', '--name', NAME]), status);
  assert.equal(status.steps.run, 'complete');
  const config = files['config.json'];
  assert.deepEqual(normalizeExecutionConfig(config), config);
  await command(['configure', '--answers', answersPath]);
  assert.deepEqual(await read('config.json'), config);
  const calls = fake.world.calls.length;
  await assert.rejects(createExecutionPlan(config, root), { code: PREDATES });
  await assert.rejects(verifyExecutionPlan(plan, planSha256, root), { code: PREDATES });
  for (const through of ['domain', 'complete'])
    await assert.rejects(command(['run', '--name', NAME, '--through', through]), {
      code: PREDATES,
    });
  assert.equal(fake.world.calls.length, calls);
  // One older than the template store as well keeps that refusal.
  const oldest = structuredClone(config);
  delete oldest.stacks.templateStore;
  await assert.rejects(createExecutionPlan(oldest, root), {
    code: 'aws_setup_environment_predates_template_store',
  });
});

test('the relay’s name ending is refused for a new environment only', async (t) => {
  const { command, directory, answersPath, read } = await guided(t);
  await command(['run', '--name', NAME]);
  const status = await command(['status', '--name', NAME]);
  const older = 'old-relay';
  const { files } = await withoutRelay(read, (text) => text.replaceAll(NAME, older));
  const olderDirectory = join(directory, '..', older);
  await mkdir(olderDirectory, { mode: 0o700 });
  for (const [file, value] of Object.entries(files))
    await writeSetupState(join(olderDirectory, file), value);
  const reported = await command(['status', '--name', older]);
  assert.equal(reported.name, older);
  assert.deepEqual(reported.steps, status.steps);
  const answers = JSON.parse(await readFile(answersPath, 'utf8'));
  const configure = async (name) => {
    await writeFile(answersPath, JSON.stringify({ ...answers, name }));
    return command(['configure', '--answers', answersPath]);
  };
  await assert.rejects(configure(older), { code: PREDATES });
  await assert.rejects(command(['run', '--name', older]), { code: PREDATES });
  await assert.rejects(configure('new-relay'), { code: 'aws_setup_guided_answers_invalid' });
  assert.ok(!(await readdir(join(directory, '..'))).includes('new-relay'));
  // With the relay, or for the store's own ending, the configuration itself refuses the name.
  const config = files['config.json'];
  assert.deepEqual(normalizeExecutionConfig(config), config);
  assert.throws(
    () =>
      normalizeExecutionConfig(
        JSON.parse(JSON.stringify(config).replaceAll(older, 'old-templates'))
      ),
    { code: 'aws_setup_config_invalid' }
  );
  config.stacks.egressRelay = { name: `${older}-relay`, disposition: 'create' };
  assert.throws(() => normalizeExecutionConfig(config), { code: 'aws_setup_config_invalid' });
});
