import { describe, expect, it } from 'vitest';
import { createGuidedIo } from '../cli/commands/aws-guided-io.js';

// A build that ignores SIGINT and has a helper process (also ignoring it) in its tree.
const STUBBORN = [
  '-e',
  [
    "process.on('SIGINT', () => {});",
    "const { spawn } = require('node:child_process');",
    "const helper = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\"], { stdio: 'ignore' });",
    "console.log('helper=' + helper.pid);",
    'setInterval(() => {}, 1000);',
  ].join('\n'),
];

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function startStubborn(control: { force?: AbortSignal; stopGraceMs?: number }) {
  const stop = new AbortController();
  const result = createGuidedIo().build(
    { command: process.execPath, args: STUBBORN },
    process.cwd(),
    stop.signal,
    control
  );
  // Let the build start its helper before it is stopped.
  await new Promise((done) => setTimeout(done, 400));
  return { stop, result };
}

describe('the controlled guided build', () => {
  it('a second stop kills a build that ignores the first, with its whole process tree', async () => {
    const force = new AbortController();
    const { stop, result } = await startStubborn({ force: force.signal, stopGraceMs: 60_000 });
    stop.abort();
    let ended = false;
    void result.then(() => (ended = true));
    await new Promise((done) => setTimeout(done, 300));
    expect(ended).toBe(false);
    force.abort();
    const outcome = await result;
    expect(outcome.ok).toBe(false);
    const helper = Number(/helper=(\d+)/u.exec(outcome.output)?.[1]);
    expect(helper).toBeGreaterThan(0);
    expect(alive(helper)).toBe(false);
  });

  it('a stopped build still running after the grace period is killed', async () => {
    const { stop, result } = await startStubborn({ stopGraceMs: 300 });
    const started = Date.now();
    stop.abort();
    const outcome = await result;
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(outcome.ok).toBe(false);
    const helper = Number(/helper=(\d+)/u.exec(outcome.output)?.[1]);
    expect(alive(helper)).toBe(false);
  });

  it('a build that is not stopped reports its own result', async () => {
    const outcome = await createGuidedIo().build(
      { command: process.execPath, args: ['-e', "console.log('built')"] },
      process.cwd(),
      new AbortController().signal,
      { force: new AbortController().signal, stopGraceMs: 300 }
    );
    expect(outcome).toEqual({ ok: true, output: 'built\n' });
  });

  it('hands each output line to onOutput as it arrives, the last one without a newline too', async () => {
    const lines: string[] = [];
    const outcome = await createGuidedIo().build(
      {
        command: process.execPath,
        args: [
          '-e',
          "process.stdout.write('one\\ntw'); setTimeout(() => { process.stdout.write('o\\n'); process.stderr.write('warn\\n\\nlast'); }, 50)",
        ],
      },
      process.cwd(),
      new AbortController().signal,
      { stopGraceMs: 300, onOutput: (line) => lines.push(line) }
    );
    expect(outcome.ok).toBe(true);
    expect(lines).toEqual(['one', 'two', 'warn', 'last']);
  });
});
