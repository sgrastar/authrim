/**
 * Runs Cloudflare's `cf` CLI for setup.
 *
 * cf signs the operator in (a `cf auth` profile) and mints the short-lived session token Setup uses
 * for the Cloudflare REST API and for the Wrangler commands that remain (deploy, versions upload,
 * triggers, dev). It is the default. `AUTHRIM_CLOUDFLARE_CLI=wrangler` selects the older
 * `wrangler login` OAuth sign-in, and only that does: where cf cannot run (a Node.js version it
 * does not support, so it is not installed) Setup says so and stops instead of changing the
 * sign-in on its own.
 *
 * Rules every caller relies on:
 * - cf is the exact version pinned in this package's dependencies, started with the running Node
 *   (never `npx cf`, which could fetch another version).
 * - Telemetry is off unless the operator set `CF_SEND_TELEMETRY` or `DO_NOT_TRACK` themselves;
 *   styling is off, and stdin is closed unless the caller sends input, so a confirmation prompt
 *   stops at once instead of waiting (destructive commands need an explicit `--force`).
 * - cf can report a failure with exit code 0 (`whoami --json` prints `{"error": ...}` when nobody is
 *   signed in), so `runCfJson` also treats an `error` field as a failure.
 * - Arguments must not hold secrets: send them as `input` or in a private temporary file. Error
 *   messages name only the command path, never argument values or cf's own output beyond its
 *   error text.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { cfCommandPath } from './cf-commands.js';
import { execa } from './timed-execa.js';

export type CloudflareCli = 'wrangler' | 'cf';

export const CLOUDFLARE_CLI_FLAG = 'AUTHRIM_CLOUDFLARE_CLI';

/**
 * Which CLI signs Setup in: cf, unless `AUTHRIM_CLOUDFLARE_CLI=wrangler` asks for Wrangler. Whether
 * cf is installed does not change the answer, so the sign-in never switches without the operator
 * knowing; a cf that cannot run is reported by `resolveCfEntry`. An unknown value is an error
 * rather than a silent default.
 */
export function cloudflareCli(env: NodeJS.ProcessEnv = process.env): CloudflareCli {
  const value = env[CLOUDFLARE_CLI_FLAG]?.trim().toLowerCase();
  if (value === 'wrangler') return 'wrangler';
  if (value && value !== 'cf') throw new Error(`${CLOUDFLARE_CLI_FLAG} must be "wrangler" or "cf"`);
  return 'cf';
}

/**
 * Whether the pinned cf can run here: a supported Node.js and the optional dependency installed
 * (package managers skip it on other Node.js versions).
 */
export function cfInstalled(): boolean {
  if (!nodeSupportsCf()) return false;
  try {
    resolveCfEntry();
    return true;
  } catch {
    return false;
  }
}

export { CF_COMMANDS, cfCommandPath } from './cf-commands.js';

/** The cf version Setup pins (its `optionalDependencies.cf`; a test keeps the two in step). */
export const CF_VERSION = '1.0.0';

/** Node.js versions the pinned cf supports (its `engines.node`). */
export const CF_NODE_RANGE = '^22.23.0 || ^24.22.0 || ^26.12.0';
const CF_NODE_MINIMUM_BY_MAJOR: Readonly<Record<number, number>> = { 22: 23, 24: 22, 26: 12 };

/** Whether this Node.js version is one the pinned cf supports (so it is installed). */
export function nodeSupportsCf(version: string = process.versions.node): boolean {
  const match = /^v?(\d+)\.(\d+)\./u.exec(version);
  if (!match) return false;
  const minimumMinor = CF_NODE_MINIMUM_BY_MAJOR[Number(match[1])];
  return minimumMinor !== undefined && Number(match[2]) >= minimumMinor;
}

/** What to tell the operator when cf mode is on and cf cannot run here. */
export function cfNotInstalledMessage(version: string = process.versions.node): string {
  const cause = nodeSupportsCf(version)
    ? 'the cf CLI is not installed; reinstall the dependencies'
    : `the cf CLI needs Node.js ${CF_NODE_RANGE} and this is Node.js ${version}; run Setup on a supported Node.js`;
  return `cf_cli_not_installed: ${cause}, or set ${CLOUDFLARE_CLI_FLAG}=wrangler to sign in with Wrangler instead`;
}

let cachedEntry: string | null = null;

/** Tests only: use this entry instead of resolving the installed cf (null restores it). */
export function setCfEntryForTesting(entry: string | null): void {
  cachedEntry = entry;
}

/** Absolute path of the pinned cf entry script. */
export function resolveCfEntry(): string {
  if (cachedEntry) return cachedEntry;
  const require = createRequire(import.meta.url);
  let packageJsonPath: string;
  try {
    packageJsonPath = require.resolve('cf/package.json');
  } catch {
    // cf is an optional dependency: package managers skip it on a Node.js version it does not
    // support, and the Wrangler sign-in must keep working there.
    throw new Error(cfNotInstalledMessage());
  }
  const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
    bin?: string | Record<string, string>;
  };
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.cf;
  if (!bin) throw new Error('cf_cli_entry_missing');
  cachedEntry = join(dirname(packageJsonPath), bin);
  return cachedEntry;
}

/** Environment for a cf child: the parent's, with setup's defaults where the operator set none. */
export function cfChildEnv(
  parent: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {}
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...parent };
  const telemetryChosen =
    parent.CF_SEND_TELEMETRY !== undefined || parent.DO_NOT_TRACK !== undefined;
  if (!telemetryChosen) env.CF_SEND_TELEMETRY = 'false';
  env.NO_COLOR = '1';
  // cf hands the run to another cf found from the working directory unless this is set; setup
  // must run the version it pinned.
  return { ...env, ...extra, CF_DELEGATION: '1' };
}

function withoutVariables(
  env: Record<string, string | undefined>,
  names: readonly string[] = []
): Record<string, string | undefined> {
  if (names.length === 0) return env;
  const copy = { ...env };
  // CF_DELEGATION stays: setup must run the pinned cf.
  for (const name of names) if (name !== 'CF_DELEGATION') delete copy[name];
  return copy;
}

export type CfFailureReason = 'timeout' | 'exit' | 'error_result' | 'invalid_json' | 'spawn';

export class CfCliError extends Error {
  readonly command: string;
  readonly reason: CfFailureReason;
  readonly exitCode: number | null;
  /** cf's own error text (its error box), without hints, prompts or agent notices. */
  readonly detail: string;

  constructor(input: {
    command: string;
    reason: CfFailureReason;
    exitCode: number | null;
    detail: string;
  }) {
    const suffix = input.detail ? `: ${input.detail}` : '';
    super(`cf ${input.command} failed (${input.reason})${suffix}`);
    this.name = 'CfCliError';
    this.command = input.command;
    this.reason = input.reason;
    this.exitCode = input.exitCode;
    this.detail = input.detail;
  }
}

const ANSI = new RegExp(String.raw`\u001b\[[0-9;?]*[ -/]*[@-~]`, 'gu');
const MAX_DETAIL = 500;

/** A flag token (`--name`, `--name=value`'s name part, or a one-letter `-x`), not a value. */
const FLAG_TOKEN = /^(?:--[A-Za-z][\w-]*|-[A-Za-z])$/u;

/** Values in `args` that are not command words or flag names (`--name=value` gives its value). */
function argumentValues(args: readonly string[]): string[] {
  const commandLength = (cfCommandPath(args) ?? '').split(' ').filter(Boolean).length;
  const values: string[] = [];
  for (const arg of args.slice(commandLength)) {
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (equals > 0) values.push(arg.slice(equals + 1));
    else if (!FLAG_TOKEN.test(arg)) values.push(arg);
  }
  return values;
}

/**
 * Replaces argument values and the given secrets in cf's error text: cf echoes rejected values
 * (`expects … (got '<value>')`), which may be SQL, resource names or secrets. Secrets are always
 * masked; argument values shorter than 3 characters are kept (masking them would garble the text).
 * cf wraps and re-spaces its text, so whitespace is ignored when matching. Plain string search, no
 * patterns built from the values; if masking fails for any reason, no detail is returned.
 */
export function maskCfDetail(
  detail: string,
  args: readonly string[],
  secrets: readonly string[] = []
): string {
  try {
    const needles = [
      ...secrets.map(stripWhitespace).filter((value) => value.length > 0),
      ...argumentValues(args)
        .map(stripWhitespace)
        .filter((value) => value.length >= 3),
    ];
    if (needles.length === 0) return detail;
    // The text without whitespace (by UTF-16 code unit), and where each unit sits in the original.
    let compact = '';
    const origin: number[] = [];
    for (let index = 0; index < detail.length; index++) {
      const unit = detail[index];
      if (!/\s/u.test(unit)) {
        compact += unit;
        origin.push(index);
      }
    }
    const hidden = new Uint8Array(detail.length);
    for (const needle of needles) {
      for (let at = compact.indexOf(needle); at >= 0; at = compact.indexOf(needle, at + 1)) {
        hidden.fill(1, origin[at], origin[at + needle.length - 1] + 1);
      }
    }
    let masked = '';
    for (let index = 0; index < detail.length; index++) {
      if (!hidden[index]) masked += detail[index];
      else if (index === 0 || !hidden[index - 1]) masked += '<value>';
    }
    return masked;
  } catch {
    return '';
  }
}

function stripWhitespace(value: string): string {
  return value.replace(/\s+/gu, '');
}

function limitDetail(detail: string): string {
  return detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL)}…` : detail;
}

/**
 * cf's error text from stderr. cf prints errors in a box (`┌ Error`, `│ …`, `└`) and adds hints
 * (`→ …`), prompts and, inside coding agents, notices addressed to the agent; only the box is kept.
 */
export function cfErrorDetail(stderr: string): string {
  const lines = stderr.replace(ANSI, '').split(/\r?\n/u);
  const box: string[] = [];
  let inBox = false;
  for (const line of lines) {
    if (line.startsWith('┌')) {
      inBox = true;
      const title = line.slice(1).trim();
      if (title && title !== 'Error') box.push(`${title}:`);
      continue;
    }
    if (!inBox) continue;
    if (line.startsWith('└')) {
      inBox = false;
      continue;
    }
    if (line.startsWith('│')) box.push(line.slice(1).trim());
  }
  // Not shortened here: masking needs the whole text (see `runCf`).
  return box.filter(Boolean).join(' ').replace(/\s+/gu, ' ').trim();
}

export interface CfRunOptions {
  cwd?: string;
  /** Values (besides the arguments) to mask in error text, such as a secret sent as input. */
  secrets?: readonly string[];
  /** Sent on stdin; otherwise stdin is closed. */
  input?: string;
  /** Milliseconds; default 60 s. */
  timeout?: number;
  /** Extra environment for this run (applied after setup's defaults). */
  env?: Record<string, string>;
  /** Variables removed from the child's environment (for example an API token cf would prefer). */
  unsetEnv?: readonly string[];
}

export interface CfRunResult {
  stdout: string;
  stderr: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;

function secretsOf(options: CfRunOptions): string[] {
  return [...(options.secrets ?? []), ...(options.input ? [options.input] : [])];
}

/** Runs cf and resolves with its output, or rejects with a `CfCliError`. */
export async function runCf(
  args: readonly string[],
  options: CfRunOptions = {}
): Promise<CfRunResult> {
  const command = cfCommandPath(args) ?? '(other)';
  const entry = resolveCfEntry();
  let result;
  try {
    result = await execa(process.execPath, [entry, ...args], {
      cwd: options.cwd,
      env: withoutVariables(cfChildEnv(process.env, options.env), options.unsetEnv),
      extendEnv: false,
      ...(options.input === undefined ? { stdin: 'ignore' as const } : { input: options.input }),
      reject: false,
      timeout: options.timeout ?? DEFAULT_TIMEOUT_MS,
    });
  } catch {
    throw new CfCliError({ command, reason: 'spawn', exitCode: null, detail: '' });
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  if (result.timedOut) {
    throw new CfCliError({ command, reason: 'timeout', exitCode: null, detail: '' });
  }
  if (result.exitCode !== 0) {
    throw new CfCliError({
      command,
      reason: 'exit',
      exitCode: result.exitCode ?? null,
      detail: limitDetail(maskCfDetail(cfErrorDetail(stderr), args, secretsOf(options))),
    });
  }
  return { stdout, stderr };
}

/** Runs cf and parses its JSON result; a JSON object with an `error` field is a failure. */
export async function runCfJson<T>(
  args: readonly string[],
  options: CfRunOptions = {}
): Promise<T> {
  const command = cfCommandPath(args) ?? '(other)';
  const { stdout } = await runCf(args, options);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new CfCliError({ command, reason: 'invalid_json', exitCode: 0, detail: '' });
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'error' in parsed) {
    const error = (parsed as { error: unknown }).error;
    if (error !== null && error !== undefined && error !== false) {
      const detail =
        typeof error === 'string'
          ? limitDetail(maskCfDetail(error, args, secretsOf(options)))
          : 'error result';
      throw new CfCliError({ command, reason: 'error_result', exitCode: 0, detail });
    }
  }
  return parsed as T;
}
