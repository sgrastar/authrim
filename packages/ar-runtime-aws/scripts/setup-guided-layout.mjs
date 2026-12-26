/**
 * The guided setup's fixed local layout: everything for one environment lives under
 * `<root>/.authrim/aws/<name>/` (the directory 0700, every file 0600, `.authrim/` is git-ignored).
 *
 * - `answers.json`  the operator's small answers object, as given to `configure`;
 * - `config.json`   the strict execution configuration derived from it;
 * - `plan.json`, `state.json`        phase one (open enrolment);
 * - `plan-2.json`, `state-2.json`    phase two (`finalize`: closed enrolment, Admin API writes);
 * - `console-state.json`  the console host's stages (domain, certificates, the console stack,
 *                   its static files, DNS, readiness); its `.assets` directory holds the packaged
 *                   console;
 * - `guided.json`   the guided steps' own record (input secret location, console host domain and
 *                   certificates, signing keys, issue, close, finalize), public values only;
 * - `adoptions.json`  every source adoption (`adopt-source`): when, the plan digests before and
 *                   after, the source digests and the templates whose pin changed (digests only);
 *                   `adoption-pending.json` exists only while an adoption is being written, and
 *                   `plan.<digest>.json` / `plan-2.<digest>.json` keep each plan an adoption
 *                   replaced (see setup-guided-adopt-source.mjs).
 *
 * No file here ever holds a secret value, a setup token or operator credentials, not even for a
 * moment: the generated secret values go to `create-secret` on the AWS CLI's stdin (an interrupt
 * or a crash cannot leave them behind).
 * - `guided.json` also records the console origin-verify secret's location (never its value).
 */
import { lstat, mkdir, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AwsSetupError } from './setup-aws-cli.mjs';
import { readSetupJson, writeSetupState } from './setup-execution-state.mjs';
import { ENVIRONMENT_NAME, EXISTING_ENVIRONMENT_NAME } from './setup-execution-plan.mjs';
import { FINALIZE_WRITES } from './setup-guided-phase-two.mjs';

/** The environment name: the foundation stack's name rule (setup-execution-plan.mjs). */
export { ENVIRONMENT_NAME };

/** The files of an environment, new or existing: `configure` applies the rule for new names. */
export function guidedPaths(root, name) {
  if (!EXISTING_ENVIRONMENT_NAME.test(name ?? ''))
    throw new AwsSetupError('aws_setup_guided_name_invalid');
  const directory = join(resolve(root), '.authrim', 'aws', name);
  return {
    directory,
    answers: join(directory, 'answers.json'),
    config: join(directory, 'config.json'),
    plan: join(directory, 'plan.json'),
    state: join(directory, 'state.json'),
    plan2: join(directory, 'plan-2.json'),
    state2: join(directory, 'state-2.json'),
    guided: join(directory, 'guided.json'),
    console: join(directory, 'console-state.json'),
    adoptions: join(directory, 'adoptions.json'),
    adoptionPending: join(directory, 'adoption-pending.json'),
  };
}

/** Creates the directory (0700) when missing; refuses a link or a directory others can read. */
export async function prepareGuidedDirectory(paths) {
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(paths.directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new AwsSetupError('aws_setup_guided_directory_invalid');
  if ((stat.mode & 0o077) !== 0) await chmod(paths.directory, 0o700);
}

/** A private JSON file of the layout, or undefined when it does not exist yet. */
export async function readGuidedFile(path) {
  try {
    return await readSetupJson(path, { privateFile: true });
  } catch (error) {
    if (error.code === 'aws_setup_file_missing') return undefined;
    throw error;
  }
}

/** Canonical JSON, 0600, written atomically (writeSetupState). */
export const writeGuidedFile = (path, value) => writeSetupState(path, value);

/**
 * The guided record, created empty on first use. `requestedWrites` (absent in a record written
 * before it existed) is the write set chosen when the environment was configured, for finalize.
 */
export async function readGuidedRecord(paths) {
  const record = (await readGuidedFile(paths.guided)) ?? { formatVersion: 1 };
  if (
    record.formatVersion !== 1 ||
    (Object.hasOwn(record, 'requestedWrites') && !FINALIZE_WRITES.includes(record.requestedWrites))
  )
    throw new AwsSetupError('aws_setup_guided_record_invalid');
  return record;
}
