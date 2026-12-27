/**
 * Runs the guided AWS engine (packages/ar-runtime-aws/scripts/setup-guided.mjs) one subcommand at
 * a time. This module only starts the fixed script and reads its one JSON result line; it has no
 * AWS logic of its own (see aws.ts for the boundary).
 *
 * Output handling: stdout and stderr are pipes, never inherited. stdout is kept in memory only
 * (it can hold the one-time setup token of `issue-admin`) and is never echoed, logged or put into
 * an error. stderr is read as progress lines `{ stage, status }`; anything else is dropped.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import {
  guidedAddressMismatches,
  type GuidedAddressMismatch,
} from '../../core/aws-guided-steps.js';
import { requireScript } from './aws.js';

export interface GuidedProgressEvent {
  stage: string;
  status: string;
}

export type GuidedEngineResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; code: string; addresses?: GuidedAddressMismatch[] };

/** Every user interrupt (Ctrl+C, SIGTERM, SIGHUP) calls the listeners once; returns the unsubscribe. */
export interface InterruptSource {
  subscribe(listener: () => void): () => void;
}

/** An interrupt source that fires once, when the signal aborts. */
export function interruptsFromSignal(signal?: AbortSignal): InterruptSource {
  return {
    subscribe(listener) {
      if (!signal) return () => undefined;
      signal.addEventListener('abort', listener, { once: true });
      return () => signal.removeEventListener('abort', listener);
    },
  };
}

export interface GuidedEngineCall {
  onProgress?: (event: GuidedProgressEvent) => void;
  signal?: AbortSignal;
  /** Each interrupt is forwarded to the engine as exactly one SIGINT (the second one forces). */
  interrupts?: InterruptSource;
}

export interface GuidedEngine {
  run(subcommand: string, args: string[], call?: GuidedEngineCall): Promise<GuidedEngineResult>;
}

export const ENGINE_SOURCE_MISSING = 'aws_setup_source_missing';
export const ENGINE_PROCESS_FAILED = 'aws_setup_process_failed';
export const ENGINE_INTERRUPTED = 'interrupted';
/** The engine's own codes (setup-guided-interrupt.mjs). */
export const ENGINE_STOPPED = 'aws_setup_guided_interrupted';
export const ENGINE_STOPPED_FORCED = 'aws_setup_guided_interrupted_forced';
/** The engine's grace period for a request in flight (90 s) plus a margin. */
export const ENGINE_INTERRUPT_WAIT_MS = 105_000;
const MAX_STDOUT_BYTES = 64 * 1024;

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function progressEvent(line: string): GuidedProgressEvent | undefined {
  const value = parseObject(line);
  return typeof value?.stage === 'string' && typeof value.status === 'string'
    ? { stage: value.stage, status: value.status }
    : undefined;
}

/**
 * The one JSON line the engine prints: a result, or `{ status: 'blocked', code }` (with `addresses`
 * when public addresses do not answer as declared).
 */
export function readEngineResult(stdout: string, exitCode: number): GuidedEngineResult {
  const last = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  const value = last === undefined ? undefined : parseObject(last);
  if (value?.status === 'blocked') {
    const addresses = guidedAddressMismatches(value.addresses);
    return {
      ok: false,
      code: typeof value.code === 'string' ? value.code : ENGINE_PROCESS_FAILED,
      ...(addresses.length > 0 ? { addresses } : {}),
    };
  }
  if (exitCode === 0 && value) return { ok: true, value };
  return { ok: false, code: ENGINE_PROCESS_FAILED };
}

export function createGuidedEngine(
  rootDir: string,
  dependencies: { spawnProcess?: typeof spawn; interruptWaitMs?: number } = {}
): GuidedEngine {
  const spawnProcess = dependencies.spawnProcess ?? spawn;
  const interruptWaitMs = dependencies.interruptWaitMs ?? ENGINE_INTERRUPT_WAIT_MS;
  return {
    async run(subcommand, args, call = {}) {
      let script: string;
      try {
        script = await requireScript(rootDir, 'setup-guided.mjs');
      } catch {
        return { ok: false, code: ENGINE_SOURCE_MISSING };
      }
      // Ctrl+C while the script was looked up: a listener on an aborted signal never fires.
      if (call.signal?.aborted) return { ok: false, code: ENGINE_INTERRUPTED };
      return new Promise<GuidedEngineResult>((resolveResult) => {
        let child: ChildProcess;
        try {
          child = spawnProcess(process.execPath, [script, subcommand, ...args], {
            cwd: rootDir,
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            // Its own process group: the terminal's Ctrl+C reaches only this process, which
            // forwards exactly one SIGINT per interrupt. (Not unref'd: it is awaited.)
            detached: true,
          });
        } catch {
          resolveResult({ ok: false, code: ENGINE_PROCESS_FAILED });
          return;
        }
        let stdout = '';
        let stderrTail = '';
        let overflow = false;
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
          if (stdout.length + chunk.length > MAX_STDOUT_BYTES) overflow = true;
          else stdout += chunk;
        });
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => {
          const lines = (stderrTail + chunk).split('\n');
          stderrTail = lines.pop() ?? '';
          for (const line of lines) {
            const event = progressEvent(line);
            if (event) call.onProgress?.(event);
          }
        });
        let interrupted = false;
        let deadline: NodeJS.Timeout | undefined;
        let settled = false;
        const interrupts = call.interrupts ?? interruptsFromSignal(call.signal);
        const unsubscribe = interrupts.subscribe(() => {
          if (settled) return;
          // One delivery path: one SIGINT per user interrupt; the second is the engine's force.
          child.kill('SIGINT');
          if (!interrupted) {
            interrupted = true;
            // The engine answers within its own grace period; never wait longer than that.
            deadline = setTimeout(() => {
              child.kill('SIGKILL');
              finish({ ok: false, code: ENGINE_STOPPED_FORCED });
            }, interruptWaitMs);
          }
        });
        // The engine must not outlive this process silently.
        const stopChild = () => {
          if (!settled) child.kill('SIGTERM');
        };
        process.once('exit', stopChild);
        const finish = (result: GuidedEngineResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          unsubscribe();
          process.removeListener('exit', stopChild);
          resolveResult(result);
        };
        child.once('error', () => finish({ ok: false, code: ENGINE_PROCESS_FAILED }));
        child.once('close', (code) => {
          if (interrupted || call.signal?.aborted) {
            const result = readEngineResult(stdout, code ?? 1);
            finish({
              ok: false,
              code:
                !result.ok && result.code === ENGINE_STOPPED_FORCED
                  ? ENGINE_STOPPED_FORCED
                  : ENGINE_INTERRUPTED,
            });
          } else if (overflow) finish({ ok: false, code: ENGINE_PROCESS_FAILED });
          else finish(readEngineResult(stdout, code ?? 1));
        });
      });
    },
  };
}
