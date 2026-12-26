/**
 * `adopt-source`: lets a half-built guided environment continue after the checkout changed in a
 * way that cannot affect anything already deployed. Purely local: no AWS request, under the
 * guided lock (the caller takes it).
 *
 * Every resume re-derives the pinned plan from the checkout and refuses any difference
 * (verifyExecutionPlan). This command re-derives each pinned plan (`plan.json`, `plan-2.json`)
 * the same way and adopts the new one only when every difference is
 * - `sourceSha256`, or
 * - `templates.<id>.sha256` / `templates.<id>.bytes` of a template no stage has used yet.
 * Anything else (config, build, CA, stage list, file names, a used template, keys added or
 * removed) is refused as `aws_setup_guided_adoption_inputs_changed` with `differences`: the
 * refused key paths, prefixed with the plan file (`plan.json:templates.database.sha256`), never
 * values. Nothing is written then.
 *
 * "Used" is read from the state files, conservatively: a template is used when any stage that
 * deploys it has a record in its state file, unless that record is still `preparing` without a
 * change-set id and is not retrying a failed stack (executeSetupStack restarts exactly such a record with new inputs, once AWS
 * confirms its change set does not exist). A template id this module cannot map to its stages is
 * always used. Uploading a template to the template store is not use: the `templates` stage uploads
 * the adopted one beside it on the next run. The stages that deploy each template (`STAGE_TEMPLATES`) are those of
 * setup-executor.mjs (`stack(stage, kind, ...)`, recorded in `state.json` / `state-2.json`) and of
 * setup-guided-console.mjs (`stack(kind, ...)` per stage, recorded in `console-state.json`).
 *
 * What an adoption writes, in this order (every file canonical JSON, 0600, write to a temporary
 * file + fsync + rename, as writeSetupState does):
 *   1. each replaced plan's copy, `plan.<previous digest>.json` / `plan-2.<previous digest>.json`
 *      (created, never overwritten: an existing copy must hold that same plan);
 *   2. `adoption-pending.json`: the adoption record and the new plan documents;
 *   3. `plan.json`, then `plan-2.json`;
 *   4. the plan digest in `state-2.json` (and its predecessor's, when that names the previous
 *      phase-one plan), then `console-state.json`, then `state.json`;
 *   5. the record appended to `adoptions.json`;
 *   6. `adoption-pending.json` removed.
 * From the first plan written until `state.json` is, the phase-one state names another plan than
 * `plan.json`, so every existing command refuses (the executor's state_plan_mismatch, the console
 * state's plan mismatch, the job commands' run_incomplete) instead of acting on mixed files.
 * `state.json` comes last for that reason.
 *
 * Recovery, when `adoption-pending.json` exists at the start of a run:
 * - every plan it names still has its previous digest: the adoption never took effect; the
 *   pending file is removed and the run evaluates the checkout afresh (copies already made are
 *   reused);
 * - otherwise each plan it names must have its previous or its new digest, and each existing
 *   state file the previous or the new digest of its plan; the remaining steps are completed
 *   (anything already new is left as it is, the record is appended once). Any other digest is
 *   refused as `aws_setup_guided_adoption_pending_invalid` and nothing is written.
 */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { AwsSetupError } from './setup-aws-cli.mjs';
import {
  canonicalSetupJson,
  readSetupFile,
  readSetupJson,
  setupDigest,
} from './setup-execution-state.mjs';
import { createExecutionPlan } from './setup-execution-plan.mjs';
import { readGuidedFile, writeGuidedFile } from './setup-guided-layout.mjs';
import { assertPhaseTwoPlan } from './setup-guided-phase-two.mjs';
import {
  ADMIN_TASK_ROLES_RECORD,
  ADMIN_TASK_ROLES_STACK,
  AURORA_ROLES_RECORD,
  AURORA_ROLES_STACK,
} from './setup-database-engine.mjs';
import { SIGNING_KEY_RECORD, SIGNING_KEY_STACK } from './setup-signing-key-store.mjs';
import { CONSOLE_ROLES_STACK, CONSOLE_STACK } from './setup-console-config.mjs';
import { EDGE_STACK, TENANT_EDGE_RECORD, TENANT_EDGE_STACK } from './setup-guided-hosts.mjs';
import { LOGIN_UI_ROLES_STACK, LOGIN_UI_STACK } from './setup-login-ui-config.mjs';
import { EGRESS_RELAY_STACK, EGRESS_RELAY_STAGE } from './setup-egress-relay.mjs';
import { TEMPLATE_STORE_STACK, TEMPLATE_STORE_STAGE } from './setup-template-store.mjs';

const HASH = /^[a-f0-9]{64}$/u;
const fail = (code) => {
  throw new AwsSetupError(`aws_setup_guided_adoption_${code}`);
};
const same = (left, right) => canonicalSetupJson(left) === canonicalSetupJson(right);
const digest = (value) => setupDigest(canonicalSetupJson(value));
const plain = (value) =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

/** The plan files, in write order, with the layout key of each. */
const PLANS = [
  { file: 'plan.json', key: 'plan' },
  { file: 'plan-2.json', key: 'plan2' },
];
/** The state files, in write order (state.json last), with the plan each one is pinned to. */
const STATES = [
  { key: 'state2', plan: 'plan2', kind: 'executor' },
  { key: 'console', plan: 'plan', kind: 'console' },
  { key: 'state', plan: 'plan', kind: 'executor' },
];

/**
 * The stage records that deploy each template, per state file kind. The executor's depend on the
 * mode: a browser rehearsal deploys the browser access and browser workload templates, any other
 * mode deploys the bootstrap template again at `access` and `runtime-bind` and never deploys the
 * browser templates.
 */
function stageTemplates(config) {
  const browser = config.mode === 'browser-rehearsal';
  return {
    executor: {
      [TEMPLATE_STORE_STACK]: [TEMPLATE_STORE_STAGE],
      bootstrap: browser ? ['bootstrap'] : ['bootstrap', 'access', 'runtime-bind'],
      foundation: ['foundation'],
      access: browser ? ['access', 'access-bind'] : [],
      browser: browser ? ['endpoint', 'workload'] : [],
      workload: browser ? [] : ['workload'],
      database: ['database'],
      [AURORA_ROLES_STACK]: [AURORA_ROLES_RECORD],
      [ADMIN_TASK_ROLES_STACK]: [ADMIN_TASK_ROLES_RECORD],
      [SIGNING_KEY_STACK]: [SIGNING_KEY_RECORD],
      [EGRESS_RELAY_STACK]: [EGRESS_RELAY_STAGE],
    },
    console: {
      [CONSOLE_ROLES_STACK]: ['console-bind'],
      [CONSOLE_STACK]: ['console'],
      [LOGIN_UI_ROLES_STACK]: ['login-ui-bind'],
      [LOGIN_UI_STACK]: ['login-ui'],
      [EDGE_STACK]: ['edge'],
      [TENANT_EDGE_STACK]: [TENANT_EDGE_RECORD, 'edge'],
    },
  };
}

/** Whether any stage may already have sent the template to AWS (unknown templates: yes). */
function templateUsed(id, config, states) {
  const mapping = stageTemplates(config);
  if (!Object.hasOwn(mapping.executor, id) && !Object.hasOwn(mapping.console, id)) return true;
  const started = (record) =>
    record !== undefined &&
    !(
      plain(record) &&
      record.status === 'preparing' &&
      record.changeSetId === undefined &&
      record.retries === undefined
    );
  return STATES.some(({ key, kind }) => {
    const state = states[key];
    const stages = Object.hasOwn(mapping[kind], id) ? mapping[kind][id] : [];
    return state !== undefined && stages.some((stage) => started(state.stages[stage]));
  });
}

/** The key paths where two plan documents differ (objects and equal-length arrays descended). */
function differences(left, right, path = []) {
  if (plain(left) && plain(right)) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    return keys.flatMap((key) =>
      Object.hasOwn(left, key) && Object.hasOwn(right, key)
        ? differences(left[key], right[key], [...path, key])
        : [[...path, key].join('.')]
    );
  }
  if (Array.isArray(left) && Array.isArray(right) && left.length === right.length)
    return left.flatMap((item, index) => differences(item, right[index], [...path, String(index)]));
  return same(left, right) ? [] : [path.join('.')];
}

/** The template id whose pin a difference changes, when that difference may be adopted. */
function adoptable(path, pinned, current, used) {
  if (path === 'sourceSha256') return { template: undefined };
  const match = /^templates\.([^.]+)\.(?:sha256|bytes)$/u.exec(path);
  if (!match) return undefined;
  const id = match[1];
  if (
    !plain(pinned.templates) ||
    !plain(current.templates) ||
    !Object.hasOwn(pinned.templates, id) ||
    !Object.hasOwn(current.templates, id)
  )
    return undefined;
  return used(id) ? undefined : { template: id };
}

const backupPath = (path, previous) => path.replace(/\.json$/u, `.${previous}.json`);

async function syncDirectory(path) {
  const directory = await open(path, constants.O_RDONLY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** A new private file with exactly these bytes; refuses (EEXIST) rather than replace one. */
async function writeBackup(path, bytes) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await handle?.close();
    await unlink(temporary).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function removeFile(path) {
  await unlink(path);
  await syncDirectory(dirname(path));
}

/** The file operations an adoption uses (replaced in tests to interrupt it between two files). */
export const adoptGuidedSourceFiles = Object.freeze({
  write: writeGuidedFile,
  writeBackup,
  remove: removeFile,
});

/** The previous plan's copy, made once; an existing copy must hold that plan. */
async function keepPrevious(files, path, previous) {
  const bytes = await readSetupFile(path, { privateFile: true });
  if (digest(JSON.parse(bytes.toString('utf8'))) !== previous) fail('state_plan_mismatch');
  const destination = backupPath(path, previous);
  try {
    await files.writeBackup(destination, bytes);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (digest(await readSetupJson(destination, { privateFile: true })) !== previous)
      fail('backup_conflict');
  }
}

/** Plans and states as they are, each state checked against the plan it is pinned to. */
async function readPinned(paths) {
  const plans = {};
  for (const { key } of PLANS) plans[key] = await readGuidedFile(paths[key]);
  if (plans.plan2 !== undefined && plans.plan === undefined) fail('state_plan_mismatch');
  const states = {};
  for (const { key, plan } of STATES) {
    const state = await readGuidedFile(paths[key]);
    if (state === undefined) continue;
    if (
      plans[plan] === undefined ||
      !plain(state) ||
      !plain(state.stages) ||
      state.planSha256 !== digest(plans[plan])
    )
      fail('state_plan_mismatch');
    states[key] = state;
  }
  return { plans, states };
}

function validPending(pending) {
  const record = pending?.record;
  if (
    !plain(pending) ||
    pending.formatVersion !== 1 ||
    !plain(record) ||
    !plain(pending.documents) ||
    !Array.isArray(record.plans) ||
    record.plans.length === 0 ||
    record.plans.length > PLANS.length
  )
    fail('pending_invalid');
  const seen = new Set();
  for (const item of record.plans) {
    if (
      !plain(item) ||
      !PLANS.some(({ file }) => file === item.file) ||
      seen.has(item.file) ||
      !HASH.test(item.from ?? '') ||
      !HASH.test(item.to ?? '') ||
      item.from === item.to ||
      !plain(pending.documents[item.file]) ||
      digest(pending.documents[item.file]) !== item.to
    )
      fail('pending_invalid');
    seen.add(item.file);
  }
  return pending;
}

/**
 * Steps 3 to 6 of the write order; each file still at its previous digest is written, each one
 * already new is left alone, anything else is refused before the first write.
 */
async function complete(paths, pending, files) {
  const { record, documents } = pending;
  const change = Object.fromEntries(
    record.plans.map((item) => [PLANS.find(({ file }) => file === item.file).key, item])
  );
  const plans = {};
  for (const { key } of PLANS) {
    const plan = await readGuidedFile(paths[key]);
    if (change[key] === undefined) {
      plans[key] = plan;
      continue;
    }
    if (plan === undefined || ![change[key].from, change[key].to].includes(digest(plan)))
      fail('pending_invalid');
    plans[key] = plan;
  }
  const states = {};
  for (const { key, plan } of STATES) {
    const state = await readGuidedFile(paths[key]);
    if (state === undefined) continue;
    const pin = change[plan];
    const accepted =
      pin === undefined
        ? plans[plan] !== undefined && state?.planSha256 === digest(plans[plan])
        : [pin.from, pin.to].includes(state?.planSha256);
    if (!plain(state) || !accepted) fail('pending_invalid');
    states[key] = state;
  }
  for (const { key, file } of PLANS)
    if (change[key] !== undefined && digest(plans[key]) !== change[key].to)
      await files.write(paths[key], documents[file]);
  for (const { key, plan } of STATES) {
    const state = states[key];
    if (state === undefined) continue;
    const next = { ...state };
    if (change[plan] !== undefined) next.planSha256 = change[plan].to;
    // The successor state names the phase-one plan it continued from: kept pointing at it.
    if (
      key === 'state2' &&
      change.plan !== undefined &&
      plain(state.predecessor) &&
      state.predecessor.planSha256 === change.plan.from
    )
      next.predecessor = { ...state.predecessor, planSha256: change.plan.to };
    if (!same(next, state)) await files.write(paths[key], next);
  }
  const list = (await readGuidedFile(paths.adoptions)) ?? [];
  if (!Array.isArray(list)) fail('record_invalid');
  if (!list.some((item) => same(item, record)))
    await files.write(paths.adoptions, [...list, record]);
  await files.remove(paths.adoptionPending);
  return { changed: true, ...record };
}

/**
 * Adopts the checkout's source into the environment's pinned plans when nothing deployed can
 * depend on what changed (see above). Returns `{ changed }` and, when it adopted, the record.
 */
export async function adoptGuidedSource({ paths, root, dependencies = {} }) {
  const files = { ...adoptGuidedSourceFiles, ...dependencies.adoptionFiles };
  const now = dependencies.now ?? Date.now;
  const pendingFile = await readGuidedFile(paths.adoptionPending);
  if (pendingFile !== undefined) {
    const pending = validPending(pendingFile);
    const untouched = [];
    for (const item of pending.record.plans) {
      const plan = await readGuidedFile(paths[PLANS.find(({ file }) => file === item.file).key]);
      untouched.push(plan !== undefined && digest(plan) === item.from);
    }
    if (!untouched.every(Boolean)) return complete(paths, pending, files);
    // No plan was replaced yet: nothing took effect, the checkout is evaluated afresh.
    await files.remove(paths.adoptionPending);
  }

  const { plans, states } = await readPinned(paths);
  if (plans.plan === undefined) return { changed: false };
  const config = plans.plan.config;
  const used = (id) => templateUsed(id, config, states);
  const current = {};
  const refused = [];
  const templates = new Set();
  const changes = [];
  for (const { key, file } of PLANS) {
    const pinned = plans[key];
    if (pinned === undefined) continue;
    current[key] = await createExecutionPlan(pinned.config, root, { rebuild: false });
    const found = differences(pinned, current[key]);
    for (const path of found) {
      const allowed = adoptable(path, pinned, current[key], used);
      if (allowed === undefined) refused.push(`${file}:${path}`);
      else if (allowed.template !== undefined) templates.add(allowed.template);
    }
    if (found.length > 0)
      changes.push({ key, file, from: digest(pinned), to: digest(current[key]) });
  }
  if (refused.length > 0) {
    const error = new AwsSetupError('aws_setup_guided_adoption_inputs_changed');
    error.differences = refused;
    throw error;
  }
  if (changes.length === 0) return { changed: false };
  // Phase two's plan stays phase one's plus its own config (the finalize rule).
  if (current.plan2 !== undefined) assertPhaseTwoPlan(current.plan, current.plan2);

  const record = {
    at: new Date(now()).toISOString(),
    plans: changes.map(({ file, from, to }) => ({ file, from, to })),
    sourceSha256: { from: plans.plan.sourceSha256, to: current.plan.sourceSha256 },
    templates: [...templates].sort(),
  };
  for (const { key, from } of changes) await keepPrevious(files, paths[key], from);
  const pending = {
    formatVersion: 1,
    record,
    documents: Object.fromEntries(changes.map(({ key, file }) => [file, current[key]])),
  };
  await files.write(paths.adoptionPending, pending);
  return complete(paths, pending, files);
}
