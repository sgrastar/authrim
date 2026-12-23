/** The terminal side of `aws init`: prompts, spinner, builds, browser and the answers file. */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confirm, input, password, select } from '@inquirer/prompts';
import ora from '../timed-ora.js';

export interface GuidedSpinner {
  text: string;
  start(): void;
  stop(): void;
  succeed(text?: string): void;
  fail(text?: string): void;
}

export interface GuidedPrompts {
  input(options: {
    message: string;
    default?: string;
    validate?: (value: string) => true | string;
  }): Promise<string>;
  password(options: {
    message: string;
    validate?: (value: string) => true | string;
  }): Promise<string>;
  select<T extends string>(options: {
    message: string;
    choices: { value: T; name: string }[];
    default?: T;
  }): Promise<T>;
  confirm(options: { message: string; default?: boolean }): Promise<boolean>;
}

export interface GuidedBuildStep {
  command: string;
  args: string[];
}

export interface GuidedBuildResult {
  ok: boolean;
  /** The tail of the build output, kept only so a failure can be shown. */
  output: string;
}

/**
 * How a stopped build ends (optional; without it a stop is the one SIGINT it always was).
 * With it the build runs in its own process group; after a stop, `force` or `stopGraceMs`
 * without an exit kills the whole group, and the call resolves only once the group is gone.
 */
export interface GuidedBuildControl {
  force?: AbortSignal;
  stopGraceMs?: number;
  /** Each complete output line as it arrives (stdout and stderr), for a caller that shows it. */
  onOutput?: (line: string) => void;
}

export interface GuidedAnswersFile {
  path: string;
  cleanup(): Promise<void>;
}

export interface GuidedIo {
  log(line: string): void;
  spinner(text: string): GuidedSpinner;
  prompts: GuidedPrompts;
  /** Runs one build step in the source root with its output hidden. */
  build(
    step: GuidedBuildStep,
    root: string,
    signal?: AbortSignal,
    control?: GuidedBuildControl
  ): Promise<GuidedBuildResult>;
  /** Writes the (public) answers object to a private temporary file for `configure`. */
  writeAnswers(answers: unknown): Promise<GuidedAnswersFile>;
  /** A public file the engine saved for this environment (answers or config), if it exists. */
  readEnvironmentFile(
    root: string,
    name: string,
    file: 'answers.json' | 'config.json'
  ): Promise<Record<string, unknown> | undefined>;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  now(): number;
}

const OUTPUT_TAIL = 2000;

/** The build as `aws init` runs it: one SIGINT on a stop. */
function plainBuild(
  step: GuidedBuildStep,
  root: string,
  signal?: AbortSignal
): Promise<GuidedBuildResult> {
  return new Promise<GuidedBuildResult>((resolveBuild) => {
    let output = '';
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL);
    };
    const child = spawn(step.command, step.args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const abort = () => child.kill('SIGINT');
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', () => resolveBuild({ ok: false, output }));
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      resolveBuild({ ok: code === 0, output });
    });
  });
}

const GROUP_GONE_WAIT_MS = 5_000;

/** Signals the build's process group; false once the group no longer exists. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** The build in its own process group, with a forced stop and a stop deadline. */
function controlledBuild(
  step: GuidedBuildStep,
  root: string,
  signal: AbortSignal | undefined,
  control: GuidedBuildControl
): Promise<GuidedBuildResult> {
  return new Promise<GuidedBuildResult>((resolveBuild) => {
    let output = '';
    const pending = { stdout: '', stderr: '' };
    const lines = (from: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      output = (output + text).slice(-OUTPUT_TAIL);
      if (!control.onOutput) return;
      const parts = (pending[from] + text).split(/\r?\n|\r/u);
      pending[from] = (parts.pop() ?? '').slice(-OUTPUT_TAIL);
      for (const line of parts) if (line.trim()) control.onOutput(line);
    };
    const child = spawn(step.command, step.args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      detached: true,
    });
    const pid = child.pid;
    child.stdout?.on('data', lines('stdout'));
    child.stderr?.on('data', lines('stderr'));
    let stopped = false;
    let killTimer: NodeJS.Timeout | undefined;
    const kill = () => {
      stopped = true;
      if (pid !== undefined) signalGroup(pid, 'SIGKILL');
      else child.kill('SIGKILL');
    };
    const stop = () => {
      stopped = true;
      if (pid !== undefined) signalGroup(pid, 'SIGINT');
      else child.kill('SIGINT');
      killTimer ??= setTimeout(kill, control.stopGraceMs ?? 10_000);
    };
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    if (control.force?.aborted) kill();
    control.force?.addEventListener('abort', kill, { once: true });
    let settled = false;
    const finish = async (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', stop);
      control.force?.removeEventListener('abort', kill);
      for (const rest of [pending.stdout, pending.stderr])
        if (rest.trim()) control.onOutput?.(rest);
      // A stopped build's helpers (its process group) go with it before the call returns.
      if (stopped && pid !== undefined) {
        signalGroup(pid, 'SIGKILL');
        const deadline = Date.now() + GROUP_GONE_WAIT_MS;
        while (signalGroup(pid, 0) && Date.now() < deadline)
          await new Promise((done) => setTimeout(done, 50));
      }
      resolveBuild({ ok: ok && !stopped, output });
    };
    child.once('error', () => void finish(false));
    child.once('close', (code) => void finish(code === 0));
  });
}

export function createGuidedIo(): GuidedIo {
  return {
    log: (line) => console.log(line),
    spinner(text) {
      const spinner = ora(text);
      return {
        get text() {
          return spinner.text;
        },
        set text(value: string) {
          spinner.text = value;
        },
        start: () => void spinner.start(),
        stop: () => void spinner.stop(),
        succeed: (message) => void spinner.succeed(message),
        fail: (message) => void spinner.fail(message),
      };
    },
    prompts: {
      input: (options) => input(options),
      password: (options) => password({ mask: '*', ...options }),
      select: (options) => select(options),
      confirm: (options) => confirm(options),
    },
    build: (step, root, signal, control) =>
      control ? controlledBuild(step, root, signal, control) : plainBuild(step, root, signal),
    async writeAnswers(answers) {
      const directory = await mkdtemp(join(tmpdir(), 'authrim-aws-answers-'));
      const path = join(directory, 'answers.json');
      await writeFile(path, JSON.stringify(answers), { mode: 0o600 });
      return { path, cleanup: () => rm(directory, { recursive: true, force: true }) };
    },
    async readEnvironmentFile(root, name, file) {
      try {
        const value: unknown = JSON.parse(
          await readFile(join(root, '.authrim', 'aws', name, file), 'utf8')
        );
        return value !== null && typeof value === 'object' && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : undefined;
      } catch {
        return undefined;
      }
    },
    sleep: (ms, signal) =>
      new Promise<void>((resolveSleep) => {
        if (signal?.aborted) return resolveSleep();
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', done);
          resolveSleep();
        }, ms);
        const done = () => {
          clearTimeout(timer);
          resolveSleep();
        };
        signal?.addEventListener('abort', done, { once: true });
      }),
    now: () => Date.now(),
  };
}
