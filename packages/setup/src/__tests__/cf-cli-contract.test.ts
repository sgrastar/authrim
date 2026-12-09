/**
 * Contract test: every cf command path setup relies on exists in the pinned cf version.
 * Runs the real binary with `--help` only (no network, no account). A cf upgrade that renames or
 * drops one of these paths fails here instead of at a user's deploy.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { CF_COMMANDS } from '../core/cf-commands.js';
import { nodeSupportsCf, resolveCfEntry } from '../core/cf-cli.js';

const run = promisify(execFile);

// cf changes its help when it detects a coding agent; give it a plain environment.
const plainEnv = {
  HOME: process.env.HOME ?? '',
  PATH: process.env.PATH ?? '',
  DO_NOT_TRACK: '1',
  NO_COLOR: '1',
};

async function helpExitCode(command: readonly string[]): Promise<number> {
  try {
    await run(process.execPath, [resolveCfEntry(), ...command, '--help'], {
      env: plainEnv,
      timeout: 30_000,
    });
    return 0;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'number' ? code : -1;
  }
}

// cf is an optional dependency that is installed only on the Node.js versions it supports (CI's
// Node 22 is one). On a supported version a missing cf is a failure, not a skip.
describe.skipIf(!nodeSupportsCf())('pinned cf CLI', () => {
  it('has every command path setup uses', { timeout: 120_000 }, async () => {
    const results: { command: string; exitCode: number }[] = [];
    const queue = [...CF_COMMANDS];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          results.push({ command: next.join(' '), exitCode: await helpExitCode(next) });
        }
      })
    );
    expect(results.filter((result) => result.exitCode !== 0)).toEqual([]);
    expect(results).toHaveLength(CF_COMMANDS.length);
  });
});
