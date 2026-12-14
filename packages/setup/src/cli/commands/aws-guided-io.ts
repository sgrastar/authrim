/** The terminal side of `aws init`: prompts, spinner, builds, browser and the answers file. */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confirm, input, password, select } from '@inquirer/prompts';
import ora from '../timed-ora.js';
import { openExternalHttpsUrl } from '../../core/open-external-url.js';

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

export interface GuidedAnswersFile {
  path: string;
  cleanup(): Promise<void>;
}

export interface GuidedIo {
  log(line: string): void;
  spinner(text: string): GuidedSpinner;
  prompts: GuidedPrompts;
  /** Runs one build step in the source root with its output hidden. */
  build(step: GuidedBuildStep, root: string, signal?: AbortSignal): Promise<GuidedBuildResult>;
  openUrl(url: string): Promise<boolean>;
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
    build: (step, root, signal) =>
      new Promise<GuidedBuildResult>((resolveBuild) => {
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
      }),
    openUrl: (url) => openExternalHttpsUrl(url),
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
