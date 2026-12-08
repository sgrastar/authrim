/**
 * `execa` that also times each Cloudflare CLI run (Wrangler now, cf later) for the command's
 * timing report (`phase-timings.ts`). It returns execa's own child process unchanged and only
 * watches it settle, so callers behave exactly as with `execa`. Other programs (pnpm install,
 * turbo, rm) are not timed here.
 *
 * Only the subcommand (from a fixed list), a fixed set of flag names and the Worker component are
 * recorded: never argument values, which can hold SQL, resource names or secrets.
 */
import { basename } from 'node:path';
import { execa as baseExeca } from 'execa';
import { cfCommandPath } from './cf-commands.js';
import { WORKER_COMPONENTS } from './naming.js';
import { beginCliCallTiming, type CliCallHandle, type CliCallStart } from './phase-timings.js';

/** Subcommands the setup CLI runs; the longest one that matches the leading words is kept. */
const KNOWN_COMMANDS: readonly (readonly string[])[] = [
  ['deploy'],
  ['delete'],
  ['dev'],
  ['whoami'],
  ['auth', 'token'],
  ['versions', 'upload'],
  ['versions', 'deploy'],
  ['versions', 'view'],
  ['versions', 'list'],
  ['versions', 'secret', 'bulk'],
  ['deployments', 'list'],
  ['deployments', 'status'],
  ['triggers', 'deploy'],
  ['secret', 'list'],
  ['secret', 'bulk'],
  ['secret', 'put'],
  ['d1', 'list'],
  ['d1', 'create'],
  ['d1', 'info'],
  ['d1', 'execute'],
  ['kv', 'namespace', 'list'],
  ['kv', 'namespace', 'create'],
  ['kv', 'key', 'put'],
  ['kv', 'key', 'get'],
  ['kv', 'key', 'list'],
  ['queues', 'create'],
  ['queues', 'list'],
  ['queues', 'consumer', 'worker', 'remove'],
  ['r2', 'bucket', 'create'],
  ['r2', 'bucket', 'list'],
  ['r2', 'bucket', 'info'],
  ['r2', 'bucket', 'delete'],
  ['r2', 'object', 'put'],
  ['r2', 'object', 'get'],
  ['r2', 'object', 'delete'],
  ['pages', 'project', 'list'],
];

/** Flags whose presence changes what a call costs; their values are never read. */
const RECORDED_FLAGS = new Set([
  '--version',
  '--remote',
  '--local',
  '--file',
  '--command',
  '--json',
  '--dry-run',
  '--preview',
]);

/**
 * Components that may be recorded. A fixed list, so a folder or Worker name that merely starts
 * with `ar-` (a user's own name) is never written to the report.
 */
const KNOWN_COMPONENTS: readonly string[] = [
  ...WORKER_COMPONENTS,
  'ar-admin-ui',
  'ar-admin-console',
  'ar-login-ui',
];

type CliTool = CliCallStart['tool'];

/** The CLI and its own arguments, or null for a program that is not a Cloudflare CLI. */
function cliInvocation(
  file: string,
  args: readonly string[]
): { tool: CliTool; args: readonly string[] } | null {
  const program = basename(file);
  if (program === 'wrangler') return { tool: 'wrangler', args };
  if (program === 'cf') return { tool: 'cf', args };
  if (program === 'npx' && args[0] === 'wrangler') return { tool: 'wrangler', args: args.slice(1) };
  if (program === 'pnpm' && args[0] === 'exec' && args[1] === 'wrangler') {
    return { tool: 'wrangler', args: args.slice(2) };
  }
  // `cf-cli.ts` starts the pinned cf entry with the running Node: `node …/cf/bin/cf <args>`.
  if (/^node(?:\.exe)?$/u.test(program) && /[\\/]cf[\\/]bin[\\/]cf$/u.test(args[0] ?? '')) {
    return { tool: 'cf', args: args.slice(1) };
  }
  return null;
}

function knownCommand(tool: CliTool, args: readonly string[]): string {
  if (tool === 'cf')
    return cfCommandPath(args) ?? (args[0] === '--version' ? '--version' : '(other)');
  let best: readonly string[] | null = null;
  for (const command of KNOWN_COMMANDS) {
    if (best && command.length <= best.length) continue;
    if (command.every((word, index) => args[index] === word)) best = command;
  }
  if (best) return best.join(' ');
  if (args.length === 1 && args[0] === '--version') return '--version';
  return '(other)';
}

function recordedFlags(args: readonly string[]): string[] {
  const flags = new Set<string>();
  for (const arg of args) {
    const name = arg.startsWith('--') ? arg.split('=', 1)[0] : null;
    if (name && RECORDED_FLAGS.has(name)) flags.add(name);
  }
  return [...flags].sort();
}

/** The Worker component, from the package folder the call runs in or the `--name` Worker. */
function workerComponent(args: readonly string[], cwd: unknown): string | null {
  if (typeof cwd === 'string' || cwd instanceof URL) {
    const folder = basename(typeof cwd === 'string' ? cwd : cwd.pathname);
    if (KNOWN_COMPONENTS.includes(folder)) return folder;
  }
  const nameIndex = args.indexOf('--name');
  const workerName = nameIndex >= 0 ? args[nameIndex + 1] : undefined;
  if (typeof workerName === 'string') {
    // Worker names are `<env>-<component>`; keep only a known component at the end.
    let best: string | null = null;
    for (const component of KNOWN_COMPONENTS) {
      const matches = workerName === component || workerName.endsWith(`-${component}`);
      if (matches && (!best || component.length > best.length)) best = component;
    }
    return best;
  }
  return null;
}

/** What to record about a run, or null when it is not a Cloudflare CLI run. Exported for tests. */
export function describeCliCall(
  file: unknown,
  args: unknown,
  options: unknown
): CliCallStart | null {
  if (typeof file !== 'string' || !Array.isArray(args)) return null;
  if (!args.every((arg): arg is string => typeof arg === 'string')) return null;
  const invocation = cliInvocation(file, args);
  if (!invocation) return null;
  const cwd =
    options && typeof options === 'object' ? (options as { cwd?: unknown }).cwd : undefined;
  return {
    tool: invocation.tool,
    command: knownCommand(invocation.tool, invocation.args),
    flags: recordedFlags(invocation.args),
    component: workerComponent(invocation.args, cwd),
  };
}

function outcomeOf(result: unknown): 'ok' | 'failed' | 'timeout' {
  if (!result || typeof result !== 'object') return 'ok';
  const settled = result as { timedOut?: unknown; failed?: unknown; exitCode?: unknown };
  if (settled.timedOut === true) return 'timeout';
  if (settled.failed === true) return 'failed';
  if (typeof settled.exitCode === 'number' && settled.exitCode !== 0) return 'failed';
  return 'ok';
}

/** Ends the timing when the child settles, without changing what the caller sees. */
function watch(child: unknown, handle: CliCallHandle): void {
  const thenable = child as { then?: unknown } | null | undefined;
  if (!thenable || typeof thenable.then !== 'function') {
    handle.end('ok');
    return;
  }
  // Both branches are handled, so this side chain never adds an unhandled rejection; the
  // caller's own await still sees the original result or error.
  (child as PromiseLike<unknown>).then(
    (result) => handle.end(outcomeOf(result)),
    (error: unknown) => handle.end(outcomeOf(error) === 'timeout' ? 'timeout' : 'failed')
  );
}

export const execa: typeof baseExeca = ((...params: unknown[]) => {
  const start = describeCliCall(params[0], params[1], params[2]);
  const handle = start ? beginCliCallTiming(start) : null;
  let child: unknown;
  try {
    child = (baseExeca as unknown as (...forwarded: unknown[]) => unknown)(...params);
  } catch (error) {
    handle?.end('failed');
    throw error;
  }
  if (handle) watch(child, handle);
  return child;
}) as unknown as typeof baseExeca;
