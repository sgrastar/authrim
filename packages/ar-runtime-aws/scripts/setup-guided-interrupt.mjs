/**
 * Ctrl+C / SIGTERM for the guided engine. The first signal is a request: no new AWS call starts
 * (every transport checks before it spawns the CLI), a waiting loop wakes up at once, and the
 * request already in flight is left to finish (the CLI runs in its own process group, so the
 * terminal's Ctrl+C does not reach it), because killing a mutating request midway leaves
 * an ambiguous state. The command then unwinds through its normal `finally` blocks, so the locks
 * this process holds are released, and it ends with `{ status: 'blocked', code:
 * 'aws_setup_guided_interrupted' }`; the same command resumes.
 *
 * A second signal, or the grace period running out (a long request still in flight), forces the
 * exit with `aws_setup_guided_interrupted_forced`. The locks then stay where they are on purpose:
 * a request may still be running, and the next run reports the lock for review as for a crash.
 */
import { AwsSetupError } from './setup-aws-cli.mjs';

export const INTERRUPTED = 'aws_setup_guided_interrupted';
export const INTERRUPTED_FORCED = 'aws_setup_guided_interrupted_forced';
/** How long an in-flight request may take after the first signal (the CLI's own read timeout is 30 s). */
export const INTERRUPT_GRACE_MS = 90_000;

export function createInterruption() {
  let requested = false;
  const waiters = new Set();
  return {
    get requested() {
      return requested;
    },
    request() {
      if (requested) return;
      requested = true;
      for (const wake of waiters) wake();
      waiters.clear();
    },
    /** Throws the interrupted refusal once a signal arrived; nothing has been sent at that point. */
    check() {
      if (requested) throw new AwsSetupError(INTERRUPTED, { notSent: true });
    },
    /** Resolves when a signal arrives (or at once when one already has). */
    wait() {
      return requested ? Promise.resolve() : new Promise((resolve) => waiters.add(resolve));
    },
  };
}

/**
 * Transports that refuse to start a new call after a signal; calls in flight are untouched. The
 * check runs at the entrance and again inside the transport right before the CLI is spawned, so
 * a signal during the history check or the operator credentials still stops the call there.
 */
export function interruptibleDependencies(dependencies, interruption, createAwsDefault) {
  const createAws = dependencies.createAws ?? createAwsDefault;
  // The default sleep is cancelled by the signal, so no timer keeps the process alive.
  const sleep =
    dependencies.sleep ??
    ((ms) =>
      new Promise((done) => {
        const timer = setTimeout(done, ms);
        interruption.wait().then(() => {
          clearTimeout(timer);
          done();
        });
      }));
  return {
    ...dependencies,
    createAws: (target, options = {}) => {
      const aws = createAws(target, {
        ...options,
        beforeSend: () => {
          options.beforeSend?.();
          interruption.check();
        },
        processGroup: true,
      });
      return (...args) => {
        interruption.check();
        return aws(...args);
      };
    },
    sleep: async (ms) => {
      interruption.check();
      await Promise.race([sleep(ms), interruption.wait()]);
      interruption.check();
    },
  };
}

/**
 * The engine's process wiring: runs `run(interruption)`, prints one JSON line, and handles
 * SIGINT/SIGTERM as described above. `host` is the process (or a test double) with `on`, `off`,
 * `stdout`, `exit` and a settable `exitCode`.
 */
export async function runWithSignals(run, { host = process, graceMs = INTERRUPT_GRACE_MS } = {}) {
  const interruption = createInterruption();
  let forced = false;
  let timer;
  const forceExit = () => {
    if (forced) return;
    forced = true;
    host.stdout.write(`${JSON.stringify({ status: 'blocked', code: INTERRUPTED_FORCED })}\n`);
    host.exit(130);
  };
  const onSignal = () => {
    if (interruption.requested) return forceExit();
    interruption.request();
    timer = setTimeout(forceExit, graceMs);
  };
  host.on('SIGINT', onSignal);
  host.on('SIGTERM', onSignal);
  try {
    const result = await run(interruption);
    if (!forced) host.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    if (forced) return;
    let code = error instanceof AwsSetupError ? error.code : 'aws_setup_execution_failed';
    // A local step killed by the same Ctrl+C (the terminal signals the whole process group) is
    // the interruption too; an ambiguous AWS outcome keeps its own code.
    if (interruption.requested && !error?.ambiguous) code = INTERRUPTED;
    // A refusal that names what differs (key paths only, never values) says so on the same line.
    const differences =
      code !== INTERRUPTED &&
      error instanceof AwsSetupError &&
      Array.isArray(error.differences) &&
      error.differences.every((item) => typeof item === 'string')
        ? { differences: error.differences }
        : {};
    // The public addresses that did not answer as declared, or the one a run gave up waiting for
    // (setup-guided-addresses.mjs).
    const addresses =
      code !== INTERRUPTED && error instanceof AwsSetupError && Array.isArray(error.addresses)
        ? { addresses: error.addresses }
        : {};
    host.stdout.write(
      `${JSON.stringify({ status: 'blocked', code, ...differences, ...addresses })}\n`
    );
    host.exitCode = 2;
  } finally {
    clearTimeout(timer);
    host.off('SIGINT', onSignal);
    host.off('SIGTERM', onSignal);
  }
}
