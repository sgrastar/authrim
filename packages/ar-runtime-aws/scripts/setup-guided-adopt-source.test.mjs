// `adopt-source` against a small checkout of its own (the source digest's inputs, the deploy
// templates, the build pins and a CA bundle), so that plans are derived and verified with the real
// createExecutionPlan / verifyExecutionPlan: what it adopts, what it refuses without writing, the
// copies and the record it keeps, that it resumes after an interruption at every file it writes,
// and that it never calls AWS.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { canonicalSetupJson, setupDigest } from './setup-execution-state.mjs';
import {
  createExecutionPlan,
  EXECUTION_STAGES,
  executionTemplates,
  verifyExecutionPlan,
} from './setup-execution-plan.mjs';
import { guidedConfiguration, normalizeGuidedAnswers } from './setup-guided-environment.mjs';
import { guidedPaths, readGuidedFile, writeGuidedFile } from './setup-guided-layout.mjs';
import { phaseTwoConfig, phaseTwoState } from './setup-guided-phase-two.mjs';
import { readConsoleState } from './setup-guided-console.mjs';
import { runWithSignals } from './setup-guided-interrupt.mjs';
import { runGuidedCommand } from './setup-guided.mjs';
import { adoptGuidedSourceFiles } from './setup-guided-adopt-source.mjs';
import { ACCOUNT, createFakeAws, NAME, REGION } from './setup-guided.test-fake.mjs';

const execute = promisify(execFile);
const repository = fileURLToPath(new URL('../../..', import.meta.url));
const digest = (value) => setupDigest(canonicalSetupJson(value));
const AT = Date.parse('2026-12-18T01:02:03.000Z');
const uuid = '11111111-1111-4111-8111-111111111111';
const BUILD_ENTRIES = [
  'index',
  'restore-cli',
  'collector-cli',
  'lambda',
  'lambda-api',
  'db-bootstrap',
  'synthetic-backup-cli',
  'browser-sp',
  'egress-relay',
];

function configFor(caBundlePath) {
  return guidedConfiguration(
    normalizeGuidedAnswers({
      name: NAME,
      region: REGION,
      bootstrapProfile: 'bootstrap',
      consoleOrigin: 'https://console.example.test',
      webAdapterLayerVersion: 25,
      caBundlePath,
    }),
    {
      accountId: ACCOUNT,
      region: REGION,
      bootstrapPrincipalArn: `arn:aws:iam::${ACCOUNT}:role/Admin`,
      s3GatewayPrefixListId: 'pl-12345678',
    },
    {
      arn: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-db-input-AbCdEf`,
      versionId: '22222222-2222-4222-8222-222222222222',
    },
    {
      regional: `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/abc-123`,
      global: `arn:aws:acm:us-east-1:${ACCOUNT}:certificate/def-456`,
    },
    '/tmp/x/config.json',
    {
      originVerifySecret: {
        arn: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-console-origin-verify-GhIjKl`,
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
        arn: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-login-ui-secret-MnOpQr`,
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
}

/** A self-signed CA the serving bundle check accepts. */
async function writeCa(directory) {
  const settings = join(directory, 'ca.cnf');
  await writeFile(
    settings,
    '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=extensions\n[dn]\nCN=Authrim Synthetic CA\n[extensions]\nbasicConstraints=critical,CA:true\n'
  );
  const path = join(directory, 'ca.pem');
  await execute('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-config',
    settings,
    '-keyout',
    join(directory, 'ca-private.pem'),
    '-out',
    path,
  ]);
  return path;
}

/**
 * A checkout with just what a plan pins: the package's sources and templates, the build pins and
 * the migration directories; the CA bundle beside it. Returns the environment's files too.
 */
async function environment(t, { phaseOne = {}, consoleStages, phaseTwo = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'authrim-adopt-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'checkout');
  const home = join(root, 'home');
  const runtime = join(checkout, 'packages/ar-runtime-aws');
  for (const directory of ['scripts', 'deploy', 'dist'])
    await mkdir(join(runtime, directory), { recursive: true });
  for (const family of ['core', 'pii', 'admin', 'control', 'lookup'])
    await mkdir(join(checkout, 'migrations', family, 'postgresql'), { recursive: true });
  await mkdir(home);
  await writeFile(join(checkout, 'package.json'), '{"name":"checkout","private":true}\n');
  await writeFile(
    join(runtime, 'package.json'),
    '{"name":"@authrim/ar-runtime-aws","private":true}\n'
  );
  await writeFile(join(runtime, 'scripts/tool.mjs'), 'export const value = 1;\n');
  const outputs = {};
  for (const entry of BUILD_ENTRIES) {
    outputs[`dist/${entry}.mjs`] = {};
    await writeFile(join(runtime, `dist/${entry}.mjs`), `export const entry = '${entry}';\n`);
  }
  await writeFile(join(runtime, 'dist/metafile.json'), JSON.stringify({ inputs: {}, outputs }));
  const config = configFor(await writeCa(root));
  for (const file of Object.values(executionTemplates(config)))
    await copyFile(
      join(repository, 'packages/ar-runtime-aws/deploy', file),
      join(runtime, 'deploy', file)
    );

  const paths = guidedPaths(home, NAME);
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  await writeGuidedFile(paths.config, config);
  let plan = await createExecutionPlan(config, checkout, { rebuild: false });
  if (phaseOne.pinned) plan = phaseOne.pinned(plan);
  await writeGuidedFile(paths.plan, plan);
  const stages = phaseOne.stages ?? {};
  const state = {
    formatVersion: 1,
    operationId: uuid,
    planSha256: digest(plan),
    target: plan.config.target,
    backend: 'aws',
    role: plan.config.role,
    initializationId: uuid,
    inputVersion: uuid,
    stages,
    status: phaseOne.status ?? 'inProgress',
  };
  if (phaseOne.stages) await writeGuidedFile(paths.state, state);
  if (consoleStages)
    await writeGuidedFile(paths.console, {
      formatVersion: 1,
      operationId: uuid,
      planSha256: digest(plan),
      stages: consoleStages,
      status: 'inProgress',
    });
  if (phaseTwo) {
    const plan2 = await createExecutionPlan(phaseTwoConfig(config, 'clients'), checkout, {
      rebuild: false,
    });
    await writeGuidedFile(paths.plan2, plan2);
    await writeGuidedFile(
      paths.state2,
      phaseTwoState({ plan, planSha256: digest(plan), state, plan2Sha256: digest(plan2) })
    );
  }

  const fake = createFakeAws(checkout);
  const failures = { at: 0, count: 0, operations: [] };
  // Every file the command writes or removes goes through these, counted; `failures.at` makes
  // that operation fail before it touches anything (an interruption between two files).
  const counted =
    (name, action) =>
    async (path, ...rest) => {
      failures.count += 1;
      failures.operations.push(`${name} ${path.slice(paths.directory.length + 1)}`);
      if (failures.count === failures.at) throw new Error('injected interruption');
      return action(path, ...rest);
    };
  const real = adoptGuidedSourceFiles;
  const dependencies = {
    ...fake.dependencies(home),
    now: () => AT,
    adoptionFiles: {
      write: counted('write', real.write),
      writeBackup: counted('backup', real.writeBackup),
      remove: counted('remove', real.remove),
    },
  };
  const command = () =>
    runGuidedCommand(['adopt-source', '--name', NAME], { root: checkout, home, dependencies });
  const editTemplate = (id) =>
    appendFile(join(runtime, 'deploy', executionTemplates(config)[id]), '# changed\n');
  const editSource = () =>
    writeFile(join(runtime, 'scripts/tool.mjs'), 'export const value = 2;\n');
  return { checkout, home, runtime, paths, fake, failures, command, editTemplate, editSource };
}

/** Every file of the environment directory with its bytes. */
async function snapshot(directory) {
  const files = {};
  for (const name of (await readdir(directory)).sort())
    files[name] = await readFile(join(directory, name), 'utf8');
  return files;
}

/** Phase one complete: every stage, the bootstrap's own stacks included. */
function completePhaseOne() {
  const stages = Object.fromEntries(
    EXECUTION_STAGES.map((stage) => [stage, { status: 'complete' }])
  );
  stages.database.stackId = `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${NAME}-db/1`;
  stages.workload.stackId = `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${NAME}-workload/1`;
  stages['bootstrap-admin-task'] = { status: 'complete' };
  stages['bootstrap-signing-key'] = { status: 'complete' };
  return stages;
}

test('a source change is adopted, kept on record with the previous plan, and only once', async (t) => {
  const env = await environment(t, {
    phaseOne: { stages: { bootstrap: { status: 'complete' }, foundation: { status: 'complete' } } },
    consoleStages: {},
  });
  const previous = await readGuidedFile(env.paths.plan);
  const previousBytes = await readFile(env.paths.plan, 'utf8');
  await env.editSource();
  await assert.rejects(verifyExecutionPlan(previous, digest(previous), env.checkout), {
    code: 'aws_setup_plan_inputs_changed',
  });
  const result = await env.command();
  const plan = await readGuidedFile(env.paths.plan);
  assert.notEqual(plan.sourceSha256, previous.sourceSha256);
  assert.deepEqual(result, {
    status: 'adopt-source',
    name: NAME,
    changed: true,
    at: new Date(AT).toISOString(),
    plans: [{ file: 'plan.json', from: digest(previous), to: digest(plan) }],
    sourceSha256: { from: previous.sourceSha256, to: plan.sourceSha256 },
    templates: [],
  });
  // Every existing reader sees ordinary, self-consistent files.
  const state = await readGuidedFile(env.paths.state);
  await verifyExecutionPlan(plan, state.planSha256, env.checkout);
  assert.equal((await readConsoleState(env.paths.console, digest(plan))).planSha256, digest(plan));
  // Same bytes convention as every other writer: canonical JSON and a newline.
  assert.equal(await readFile(env.paths.plan, 'utf8'), `${canonicalSetupJson(plan)}\n`);
  const records = await readGuidedFile(env.paths.adoptions);
  assert.deepEqual(records, [
    {
      at: result.at,
      plans: result.plans,
      sourceSha256: result.sourceSha256,
      templates: [],
    },
  ]);
  const backup = join(env.paths.directory, `plan.${digest(previous)}.json`);
  assert.equal(await readFile(backup, 'utf8'), previousBytes);
  assert.equal(await readGuidedFile(env.paths.adoptionPending), undefined);
  // Again: nothing to adopt, nothing written.
  const before = await snapshot(env.paths.directory);
  const writes = env.failures.count;
  assert.deepEqual(await env.command(), { status: 'adopt-source', name: NAME, changed: false });
  assert.equal(env.failures.count, writes);
  assert.deepEqual(await snapshot(env.paths.directory), before);
  assert.deepEqual(env.fake.world.calls, []);
});

test('a changed template no stage used yet is adopted and named', async (t) => {
  const env = await environment(t, {
    phaseOne: { stages: { bootstrap: { status: 'complete' } } },
    consoleStages: { 'console-bind': { status: 'complete' } },
  });
  await env.editTemplate('edge');
  const result = await env.command();
  assert.equal(result.changed, true);
  assert.deepEqual(result.templates, ['edge']);
  const plan = await readGuidedFile(env.paths.plan);
  await verifyExecutionPlan(plan, (await readGuidedFile(env.paths.state)).planSha256, env.checkout);
  assert.deepEqual(env.fake.world.calls, []);
});

test('a changed template whose stage is still preparing without a change set is adopted', async (t) => {
  const env = await environment(t, {
    phaseOne: { stages: completePhaseOne(), status: 'complete' },
    consoleStages: {
      edge: {
        status: 'preparing',
        inputHash: 'e'.repeat(64),
        changeSetName: 'authrim-edge-x',
        requestId: 'x',
        changeSetType: 'CREATE',
      },
    },
  });
  await env.editTemplate('edge');
  const result = await env.command();
  assert.deepEqual(result.templates, ['edge']);
  const consoleState = await readGuidedFile(env.paths.console);
  // The record itself is left as it was: its stage restarts through the existing rule.
  assert.equal(consoleState.stages.edge.inputHash, 'e'.repeat(64));
  assert.equal(consoleState.planSha256, digest(await readGuidedFile(env.paths.plan)));
});

test('a changed template of a stage that ran is refused with its path and nothing is written', async (t) => {
  for (const consoleStages of [
    { edge: { status: 'complete' } },
    // A change set already requested: AWS may hold it.
    { edge: { status: 'preparing', changeSetId: 'arn:aws:cloudformation:x' } },
  ]) {
    const env = await environment(t, {
      phaseOne: { stages: completePhaseOne(), status: 'complete' },
      consoleStages,
    });
    await env.editTemplate('edge');
    const before = await snapshot(env.paths.directory);
    await assert.rejects(env.command(), (error) => {
      assert.equal(error.code, 'aws_setup_guided_adoption_inputs_changed');
      assert.deepEqual(error.differences, [
        'plan.json:templates.edge.bytes',
        'plan.json:templates.edge.sha256',
      ]);
      return true;
    });
    assert.deepEqual(await snapshot(env.paths.directory), before);
    assert.equal(env.failures.count, 0);
  }
  // The executor's stages the same way (the database template, deployed by `database`).
  const env = await environment(t, { phaseOne: { stages: completePhaseOne() } });
  await env.editTemplate('database');
  await assert.rejects(env.command(), (error) => {
    assert.deepEqual(error.differences, [
      'plan.json:templates.database.bytes',
      'plan.json:templates.database.sha256',
    ]);
    return true;
  });
  assert.equal(env.failures.count, 0);
});

test('the refusal line carries the differing paths and exit status 2', async (t) => {
  const env = await environment(t, { phaseOne: { stages: completePhaseOne() } });
  await env.editTemplate('database');
  const lines = [];
  const host = {
    on: () => undefined,
    off: () => undefined,
    exit: () => undefined,
    stdout: { write: (line) => lines.push(line) },
  };
  await runWithSignals(() => env.command(), { host });
  assert.equal(host.exitCode, 2);
  assert.deepEqual(JSON.parse(lines[0]), {
    status: 'blocked',
    code: 'aws_setup_guided_adoption_inputs_changed',
    differences: ['plan.json:templates.database.bytes', 'plan.json:templates.database.sha256'],
  });
});

test('a build, CA or config difference is refused and nothing is written', async (t) => {
  const cases = [
    {
      edit: (env) =>
        writeFile(join(env.runtime, 'dist/lambda.mjs'), 'export const entry = "other";\n'),
      paths: ['plan.json:build.outputs.lambda.bytes', 'plan.json:build.outputs.lambda.sha256'],
    },
    {
      edit: async (env) => writeCa(join(env.checkout, '..')),
      paths: ['plan.json:caSha256'],
    },
    {
      // A plan pinned under another normalisation of the same config.
      pinned: (plan) => ({ ...plan, config: { ...plan.config, controlDatabase: {} } }),
      paths: ['plan.json:config.controlDatabase.profile'],
    },
  ];
  for (const item of cases) {
    const env = await environment(t, {
      phaseOne: { stages: { bootstrap: { status: 'complete' } }, pinned: item.pinned },
    });
    await item.edit?.(env);
    await env.editSource();
    const before = await snapshot(env.paths.directory);
    await assert.rejects(env.command(), (error) => {
      assert.equal(error.code, 'aws_setup_guided_adoption_inputs_changed');
      // The source digest may be adopted: only what is refused is listed.
      assert.deepEqual(error.differences, item.paths);
      return true;
    });
    assert.deepEqual(await snapshot(env.paths.directory), before);
    assert.equal(env.failures.count, 0);
  }
});

test('both phases: plan and plan-2, and every state, are updated together', async (t) => {
  const env = await environment(t, {
    phaseOne: { stages: completePhaseOne(), status: 'complete' },
    consoleStages: { edge: { status: 'complete' } },
    phaseTwo: true,
  });
  const previous = await readGuidedFile(env.paths.plan);
  const previous2 = await readGuidedFile(env.paths.plan2);
  await env.editSource();
  const result = await env.command();
  const plan = await readGuidedFile(env.paths.plan);
  const plan2 = await readGuidedFile(env.paths.plan2);
  assert.deepEqual(result.plans, [
    { file: 'plan.json', from: digest(previous), to: digest(plan) },
    { file: 'plan-2.json', from: digest(previous2), to: digest(plan2) },
  ]);
  assert.equal(plan2.sourceSha256, plan.sourceSha256);
  const state = await readGuidedFile(env.paths.state);
  const state2 = await readGuidedFile(env.paths.state2);
  await verifyExecutionPlan(plan, state.planSha256, env.checkout);
  await verifyExecutionPlan(plan2, state2.planSha256, env.checkout);
  assert.equal(state2.predecessor.planSha256, digest(plan));
  assert.equal((await readGuidedFile(env.paths.console)).planSha256, digest(plan));
  for (const [file, value] of [
    ['plan', previous],
    ['plan-2', previous2],
  ])
    assert.deepEqual(
      await readGuidedFile(join(env.paths.directory, `${file}.${digest(value)}.json`)),
      value
    );
  assert.deepEqual(env.fake.world.calls, []);
});

test('an interruption between any two files resumes to the adopted state', async (t) => {
  const order = [
    'backup plan.json',
    'backup plan-2.json',
    'write adoption-pending.json',
    'write plan.json',
    'write plan-2.json',
    'write state-2.json',
    'write console-state.json',
    'write state.json',
    'write adoptions.json',
    'remove adoption-pending.json',
  ];
  for (let at = 1; at <= order.length; at += 1) {
    const env = await environment(t, {
      phaseOne: { stages: completePhaseOne(), status: 'complete' },
      consoleStages: { edge: { status: 'complete' } },
      phaseTwo: true,
    });
    await env.editSource();
    env.failures.at = at;
    await assert.rejects(env.command(), /injected interruption/u);
    assert.deepEqual(
      env.failures.operations.map((item) => item.replace(/\.[a-f0-9]{64}\.json$/u, '.json')),
      order.slice(0, at)
    );
    // Until state.json names the new plan, the phase-one plan and state never verify together.
    const plan = await readGuidedFile(env.paths.plan);
    const state = await readGuidedFile(env.paths.state);
    if (at <= order.indexOf('write state.json') + 1)
      await assert.rejects(verifyExecutionPlan(plan, state.planSha256, env.checkout));
    else await verifyExecutionPlan(plan, state.planSha256, env.checkout);
    env.failures.at = 0;
    const result = await env.command();
    assert.equal(result.changed, true, `resumed after ${order[at - 1]}`);
    const adopted = await readGuidedFile(env.paths.plan);
    const adopted2 = await readGuidedFile(env.paths.plan2);
    await verifyExecutionPlan(
      adopted,
      (await readGuidedFile(env.paths.state)).planSha256,
      env.checkout
    );
    await verifyExecutionPlan(
      adopted2,
      (await readGuidedFile(env.paths.state2)).planSha256,
      env.checkout
    );
    assert.equal((await readGuidedFile(env.paths.console)).planSha256, digest(adopted));
    assert.equal((await readGuidedFile(env.paths.adoptions)).length, 1);
    assert.equal(await readGuidedFile(env.paths.adoptionPending), undefined);
    const names = await readdir(env.paths.directory);
    assert.equal(names.filter((name) => /^plan\.[a-f0-9]{64}\.json$/u.test(name)).length, 1);
    assert.equal(names.filter((name) => /^plan-2\.[a-f0-9]{64}\.json$/u.test(name)).length, 1);
    assert.ok(!names.some((name) => name.endsWith('.tmp')));
    assert.deepEqual(await env.command(), { status: 'adopt-source', name: NAME, changed: false });
    assert.deepEqual(env.fake.world.calls, []);
  }
});

test('a pending adoption whose files match neither digest is refused', async (t) => {
  const env = await environment(t, { phaseOne: { stages: { bootstrap: { status: 'complete' } } } });
  await env.editSource();
  // Stopped before state.json: plan.json is already the new plan, so the adoption took effect.
  env.failures.at = 4;
  await assert.rejects(env.command(), /injected interruption/u);
  env.failures.at = 0;
  const state = await readGuidedFile(env.paths.state);
  await writeGuidedFile(env.paths.state, { ...state, planSha256: 'f'.repeat(64) });
  const before = await snapshot(env.paths.directory);
  await assert.rejects(env.command(), { code: 'aws_setup_guided_adoption_pending_invalid' });
  assert.deepEqual(await snapshot(env.paths.directory), before);
});

test('nothing configured is the usual refusal; a state of another plan is refused', async (t) => {
  const env = await environment(t, { phaseOne: { stages: {} } });
  await assert.rejects(
    runGuidedCommand(['adopt-source', '--name', 'other-name'], {
      root: env.checkout,
      home: env.home,
    }),
    { code: 'aws_setup_guided_not_configured' }
  );
  const state = await readGuidedFile(env.paths.state);
  await writeGuidedFile(env.paths.state, { ...state, planSha256: 'f'.repeat(64) });
  await assert.rejects(env.command(), { code: 'aws_setup_guided_adoption_state_plan_mismatch' });
  assert.equal(env.failures.count, 0);
});
