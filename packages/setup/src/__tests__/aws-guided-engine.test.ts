import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

describe('aws init registration', () => {
  it('is a subcommand with the documented options', () => {
    const program = new Command();
    registerAwsCommands(program);
    const init = program.commands
      .find((c) => c.name() === 'aws')
      ?.commands.find((c) => c.name() === 'init');
    expect(init?.options.map((option) => option.long).sort()).toEqual([
      '--ca-bundle',
      '--lang',
      '--name',
      '--source',
      '--web-adapter-layer-version',
      '--writes',
    ]);
  });
});
