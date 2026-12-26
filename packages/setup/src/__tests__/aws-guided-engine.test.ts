import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAwsCommands } from '../cli/commands/aws.js';
import { createGuidedEngine, readEngineResult } from '../cli/commands/aws-guided-engine.js';

const STUB = `
const [command, ...args] = process.argv.slice(2);
const emit = (event) => process.stderr.write(JSON.stringify(event) + '\\n');
if (command === 'run') {
  emit({ stage: 'bootstrap', status: 'running' });
  process.stderr.write('not json, dropped\\n');
  emit({ stage: 'complete', status: 'complete' });
}
if (command === 'blocked') {
  process.stdout.write(JSON.stringify({ status: 'blocked', code: 'aws_setup_access_denied' }) + '\\n');
  process.exitCode = 2;
} else if (command === 'garbage') {
  process.stdout.write('SECRET-NOT-JSON\\n');
} else {
  process.stdout.write(JSON.stringify({ status: 'ok', argv: args, cwd: process.cwd(), tty: process.stdout.isTTY === true }) + '\\n');
}
`;

describe('guided engine runner', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'authrim-guided-engine-'));
    await mkdir(join(root, 'packages/ar-runtime-aws/scripts'), { recursive: true });
    await writeFile(join(root, 'packages/ar-runtime-aws/scripts/setup-guided.mjs'), STUB);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('passes the subcommand and arguments as argv in the source root and reads the JSON line', async () => {
    const engine = createGuidedEngine(root);
    const events: unknown[] = [];
    const result = await engine.run(
      'run',
      ['--name', 'prod', '--mfa-serial', 's', '--mfa-code', '482915'],
      {
        onProgress: (event) => events.push(event),
      }
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.argv).toEqual([
        '--name',
        'prod',
        '--mfa-serial',
        's',
        '--mfa-code',
        '482915',
      ]);
      expect(String(result.value.cwd)).toContain('authrim-guided-engine-');
      expect(result.value.tty).toBe(false);
    }
    expect(events).toEqual([
      { stage: 'bootstrap', status: 'running' },
      { stage: 'complete', status: 'complete' },
    ]);
  });

  it('returns a blocked code, and never echoes output that is not a result', async () => {
    const engine = createGuidedEngine(root);
    expect(await engine.run('blocked', [])).toEqual({ ok: false, code: 'aws_setup_access_denied' });
    expect(await engine.run('garbage', [])).toEqual({
      ok: false,
      code: 'aws_setup_process_failed',
    });
  });

  it('does not start a subcommand when the signal is already aborted', async () => {
    const engine = createGuidedEngine(root);
    const controller = new AbortController();
    controller.abort();
    expect(await engine.run('run', [], { signal: controller.signal })).toEqual({
      ok: false,
      code: 'interrupted',
    });
  });

  it('reports a missing engine script by code', async () => {
    const engine = createGuidedEngine(join(root, 'nowhere'));
    expect(await engine.run('status', [])).toEqual({ ok: false, code: 'aws_setup_source_missing' });
  });

  it('parses the last JSON line only', () => {
    expect(readEngineResult('{"a":1}\n{"status":"ok"}\n', 0)).toEqual({
      ok: true,
      value: { status: 'ok' },
    });
    expect(readEngineResult('{"status":"ok"}\n', 1)).toEqual({
      ok: false,
      code: 'aws_setup_process_failed',
    });
  });
});

describe('guided engine runner: addresses that do not answer as declared', () => {
  const blocked = (addresses: unknown) =>
    readEngineResult(
      JSON.stringify({ status: 'blocked', code: 'aws_setup_guided_address_mismatch', addresses }),
      2
    );

  it('carries the well-formed addresses of a refusal and drops anything else', () => {
    const good = { url: 'https://id.example.com/login', expected: 'served', statusCode: 404 };
    expect(
      blocked([
        { ...good, more: 'x' },
        { ...good, url: 'http://id.example.com/login' },
        { ...good, url: 'https://id.example.com/login?token=x' },
        { ...good, expected: 'other' },
        { ...good, statusCode: '404' },
        null,
        'text',
      ])
    ).toEqual({ ok: false, code: 'aws_setup_guided_address_mismatch', addresses: [good] });
  });

  it('marks the address a run gave up waiting for, and only with a true mark', () => {
    const address = { url: 'https://id.example.com/authorize', expected: 'served', statusCode: 0 };
    expect(blocked([{ ...address, waiting: true }])).toMatchObject({
      addresses: [{ ...address, waiting: true }],
    });
    expect(blocked([{ ...address, waiting: 'yes' }])).toMatchObject({ addresses: [address] });
  });

  it('is only the code when the refusal lists none', () => {
    for (const addresses of [undefined, [], 'text'])
      expect(blocked(addresses)).toEqual({
        ok: false,
        code: 'aws_setup_guided_address_mismatch',
      });
  });
});

describe('aws init registration', () => {
  it('is a subcommand with the documented options', () => {
    const program = new Command();
    registerAwsCommands(program);
    const init = program.commands
      .find((c) => c.name() === 'aws')
      ?.commands.find((c) => c.name() === 'init');
    expect(init?.options.map((option) => option.long).sort()).toEqual([
      '--ca-bundle',
      '--issuer-host',
      '--lang',
      '--login-host',
      '--name',
      '--ses-from-address',
      '--ses-from-name',
      '--source',
      '--web-adapter-layer-version',
      '--writes',
    ]);
  });
});

describe('guided engine runner: interrupts', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'authrim-guided-interrupt-'));
    await mkdir(join(root, 'packages/ar-runtime-aws/scripts'), { recursive: true });
    await writeFile(join(root, 'packages/ar-runtime-aws/scripts/setup-guided.mjs'), '// stub\n');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function fakeSpawner() {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
      pid: 4242,
    });
    const spawnProcess = vi.fn(() => child);
    const interrupt = () => listeners.forEach((listener) => listener());
    const listeners = new Set<() => void>();
    const interrupts = {
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const close = (line: unknown, code = 2) => {
      child.stdout.write(`${JSON.stringify(line)}\n`);
      child.emit('close', code);
    };
    return { child, spawnProcess, interrupt, interrupts, close, listeners };
  }
  const started = (f: { spawnProcess: { mock: { calls: unknown[] } } }) =>
    vi.waitFor(() => expect(f.spawnProcess.mock.calls.length).toBeGreaterThan(0));
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('spawns the engine in its own process group with piped output', async () => {
    const f = fakeSpawner();
    const engine = createGuidedEngine(root, { spawnProcess: f.spawnProcess as never });
    const pending = engine.run('status', ['--name', 'prod'], { interrupts: f.interrupts });
    await started(f);
    const options = (
      f.spawnProcess.mock.calls[0] as unknown as [string, string[], Record<string, unknown>]
    )[2];
    expect(options).toMatchObject({
      detached: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    f.close({ status: 'status' }, 0);
    expect(await pending).toEqual({ ok: true, value: { status: 'status' } });
  });

  it('forwards exactly one SIGINT per interrupt and waits for the engine result', async () => {
    const f = fakeSpawner();
    const engine = createGuidedEngine(root, { spawnProcess: f.spawnProcess as never });
    let done = false;
    const pending = engine.run('run', [], { interrupts: f.interrupts }).then((result) => {
      done = true;
      return result;
    });
    await started(f);
    f.interrupt();
    await started(f);
    expect(f.child.kill.mock.calls).toEqual([['SIGINT']]);
    expect(done).toBe(false);
    f.close({ status: 'blocked', code: 'aws_setup_guided_interrupted' });
    expect(await pending).toEqual({ ok: false, code: 'interrupted' });
    expect(f.listeners.size).toBe(0);
  });

  it('forwards a second signal for a second interrupt and reports the forced stop', async () => {
    const f = fakeSpawner();
    const engine = createGuidedEngine(root, { spawnProcess: f.spawnProcess as never });
    const pending = engine.run('run', [], { interrupts: f.interrupts });
    await started(f);
    f.interrupt();
    f.interrupt();
    expect(f.child.kill.mock.calls).toEqual([['SIGINT'], ['SIGINT']]);
    f.close({ status: 'blocked', code: 'aws_setup_guided_interrupted_forced' }, 130);
    expect(await pending).toEqual({ ok: false, code: 'aws_setup_guided_interrupted_forced' });
  });

  it('does not wait longer than the engine grace period plus a margin', async () => {
    const f = fakeSpawner();
    const engine = createGuidedEngine(root, {
      spawnProcess: f.spawnProcess as never,
      interruptWaitMs: 20,
    });
    const pending = engine.run('run', [], { interrupts: f.interrupts });
    await started(f);
    f.interrupt();
    expect(await pending).toEqual({ ok: false, code: 'aws_setup_guided_interrupted_forced' });
    expect(f.child.kill.mock.calls).toEqual([['SIGINT'], ['SIGKILL']]);
  });

  it('signals the engine when this process exits for any other reason', async () => {
    const f = fakeSpawner();
    const before = process.listeners('exit');
    const engine = createGuidedEngine(root, { spawnProcess: f.spawnProcess as never });
    const pending = engine.run('run', [], { interrupts: f.interrupts });
    await started(f);
    const added = process.listeners('exit').filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);
    (added[0] as () => void)();
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM']]);
    f.close({ status: 'ok' }, 0);
    await pending;
    expect(process.listeners('exit').filter((listener) => !before.includes(listener))).toHaveLength(
      0
    );
  });

  it('falls back to the abort signal as the single interrupt', async () => {
    const f = fakeSpawner();
    const controller = new AbortController();
    const engine = createGuidedEngine(root, { spawnProcess: f.spawnProcess as never });
    const pending = engine.run('run', [], { signal: controller.signal });
    await started(f);
    controller.abort();
    expect(f.child.kill.mock.calls).toEqual([['SIGINT']]);
    f.close({ status: 'blocked', code: 'aws_setup_guided_interrupted' });
    expect(await pending).toEqual({ ok: false, code: 'interrupted' });
  });
});
