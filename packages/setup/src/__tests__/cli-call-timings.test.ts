import { afterEach, describe, expect, it, vi } from 'vitest';

const baseExeca = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: baseExeca }));

import {
  formatPhaseTimingReport,
  MAX_CLI_CALLS,
  PhaseTimingRecorder,
  startPhaseTimings,
} from '../core/phase-timings.js';
import { describeCliCall, execa } from '../core/timed-execa.js';

function clock(start = 0) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('PhaseTimingRecorder CLI calls', () => {
  it('records each call with its outcome and reports a running one as unfinished', () => {
    const time = clock(100);
    const recorder = new PhaseTimingRecorder('update', 'test', time.now);
    time.advance(50);
    const upload = recorder.beginCliCall({
      tool: 'wrangler',
      command: 'versions upload',
      flags: [],
      component: 'ar-token',
    });
    time.advance(2000);
    upload.end('ok');
    upload.end('failed');
    const view = recorder.beginCliCall({
      tool: 'wrangler',
      command: 'versions view',
      flags: ['--json'],
      component: null,
    });
    time.advance(300);

    const report = recorder.report();
    expect(report.cliCalls).toEqual([
      {
        tool: 'wrangler',
        command: 'versions upload',
        flags: [],
        component: 'ar-token',
        startMs: 50,
        durationMs: 2000,
        outcome: 'ok',
      },
      {
        tool: 'wrangler',
        command: 'versions view',
        flags: ['--json'],
        component: null,
        startMs: 2050,
        durationMs: 300,
        outcome: 'unfinished',
      },
    ]);
    expect(report.cliCallsDropped).toBe(0);
    view.end('ok');
  });

  it('keeps at most MAX_CLI_CALLS calls and counts the rest', () => {
    const recorder = new PhaseTimingRecorder('update', 'test', () => 0);
    for (let index = 0; index < MAX_CLI_CALLS + 3; index++) {
      recorder
        .beginCliCall({ tool: 'wrangler', command: 'whoami', flags: [], component: null })
        .end('ok');
    }
    const report = recorder.report();
    expect(report.cliCalls).toHaveLength(MAX_CLI_CALLS);
    expect(report.cliCallsDropped).toBe(3);
  });

  it('summarises the calls by command, largest total first', () => {
    const time = clock();
    const recorder = new PhaseTimingRecorder('update', 'test', time.now);
    const run = (command: string, ms: number, outcome: 'ok' | 'failed' = 'ok') => {
      const call = recorder.beginCliCall({ tool: 'wrangler', command, flags: [], component: null });
      time.advance(ms);
      call.end(outcome);
    };
    run('whoami', 1000);
    run('versions upload', 20_000);
    run('versions upload', 30_000, 'failed');
    run('whoami', 1000);

    const lines = formatPhaseTimingReport(recorder.report());
    const start = lines.findIndex((line) => line.startsWith('  CLI calls:'));
    expect(lines[start]).toBe('  CLI calls: 4, 52.0s in all (parallel calls overlap)');
    expect(lines[start + 1]).toMatch(
      /^ {4}wrangler versions upload +50\.0s {2}×2, max 30\.0s, 1 not ok$/u
    );
    expect(lines[start + 2]).toMatch(/^ {4}wrangler whoami +2\.0s {2}×2, max 1\.0s$/u);
  });

  it('prints no CLI section for a report without calls (also an older saved report)', () => {
    const recorder = new PhaseTimingRecorder('deploy', null, () => 0);
    const report = recorder.report();
    expect(formatPhaseTimingReport(report).some((line) => line.includes('CLI calls'))).toBe(false);
    const older = { ...report } as Partial<typeof report>;
    delete older.cliCalls;
    delete older.cliCallsDropped;
    expect(() => formatPhaseTimingReport(older as typeof report)).not.toThrow();
  });
});

describe('describeCliCall', () => {
  it('keeps the subcommand, listed flag names and the component, never argument values', () => {
    const call = describeCliCall(
      'npx',
      [
        'wrangler',
        'd1',
        'execute',
        'test-authrim-core-db',
        '--remote',
        '--command',
        "SELECT secret FROM keys WHERE id = 'x'",
        '--yes',
        '--json',
      ],
      {}
    );
    expect(call).toEqual({
      tool: 'wrangler',
      command: 'd1 execute',
      flags: ['--command', '--json', '--remote'],
      component: null,
    });
    expect(JSON.stringify(call)).not.toMatch(/test-authrim-core-db|SELECT|secret/u);
  });

  it('tells the Worker from the package folder or the --name Worker', () => {
    expect(
      describeCliCall('pnpm', ['exec', 'wrangler', 'deploy', '--config', 'wrangler.toml'], {
        cwd: '/repo/packages/ar-token',
      })
    ).toMatchObject({ command: 'deploy', component: 'ar-token' });
    expect(
      describeCliCall('pnpm', ['exec', 'wrangler', 'versions', 'list', '--name', 'test-ar-vc'], {})
    ).toMatchObject({ command: 'versions list', component: 'ar-vc' });
    expect(
      describeCliCall('pnpm', ['exec', 'wrangler', 'delete', '--name', 'not-a-worker'], {})
    ).toMatchObject({ command: 'delete', component: null });
  });

  it('records only known components, never a folder or Worker name the user chose', () => {
    expect(
      describeCliCall('npx', ['wrangler', 'whoami'], { cwd: '/work/ar-private-customer' })
    ).toMatchObject({ component: null });
    expect(
      describeCliCall('npx', ['wrangler', 'delete', '--name', 'ar-customer-ar-control'], {})
    ).toMatchObject({ component: 'ar-control' });
    expect(
      describeCliCall('npx', ['wrangler', 'delete', '--name', 'prod-ar-lib-core'], {})
    ).toMatchObject({ component: 'ar-lib-core' });
    expect(
      describeCliCall('npx', ['wrangler', 'delete', '--name', 'ar-customer-thing'], {})
    ).toMatchObject({ component: null });
  });

  it('matches the longest known subcommand and marks unknown ones', () => {
    expect(
      describeCliCall('npx', ['wrangler', 'versions', 'secret', 'bulk', '--name', 'x'], {})
    ).toMatchObject({ command: 'versions secret bulk' });
    expect(describeCliCall('npx', ['wrangler', '--version'], {})).toMatchObject({
      command: '--version',
      flags: ['--version'],
    });
    expect(describeCliCall('npx', ['wrangler', 'tail', 'some-worker'], {})).toMatchObject({
      command: '(other)',
    });
    expect(describeCliCall('/usr/local/bin/cf', ['d1', 'list'], {})).toMatchObject({
      tool: 'cf',
      command: 'd1 list',
    });
    expect(
      describeCliCall(
        '/usr/local/bin/node',
        ['/repo/node_modules/cf/bin/cf', 'accounts', 'subscriptions', 'get', '--account-id', 'x'],
        {}
      )
    ).toEqual({ tool: 'cf', command: 'accounts subscriptions get', flags: [], component: null });
    expect(describeCliCall('/usr/local/bin/node', ['/repo/scripts/build.js'], {})).toBeNull();
  });

  it('leaves programs that are not a Cloudflare CLI alone', () => {
    expect(describeCliCall('pnpm', ['install'], {})).toBeNull();
    expect(describeCliCall('pnpm', ['exec', 'turbo', 'run', 'build'], {})).toBeNull();
    expect(describeCliCall('npx', ['degit', 'x'], {})).toBeNull();
    expect(describeCliCall('npx', 'wrangler', {})).toBeNull();
  });
});

describe('timed execa', () => {
  afterEach(() => {
    baseExeca.mockReset();
  });

  function timed() {
    return startPhaseTimings({ command: 'update', env: null, write: () => undefined });
  }

  it('returns the child unchanged and records how each Wrangler run ended', async () => {
    const { recorder, finish } = timed();
    const okChild = Promise.resolve({ exitCode: 0, stdout: 'ok' });
    baseExeca.mockReturnValueOnce(okChild);
    expect(execa('npx', ['wrangler', 'whoami'])).toBe(okChild);
    await okChild;

    baseExeca.mockReturnValueOnce(Promise.resolve({ exitCode: 1, failed: true }));
    await execa('pnpm', ['exec', 'wrangler', 'secret', 'list'], { reject: false });

    const timeout = Object.assign(new Error('timed out'), { timedOut: true });
    baseExeca.mockReturnValueOnce(Promise.reject(timeout));
    await expect(execa('npx', ['wrangler', 'd1', 'list'], { timeout: 1 })).rejects.toBe(timeout);

    const failure = new Error('exit 1');
    baseExeca.mockReturnValueOnce(Promise.reject(failure));
    await expect(execa('npx', ['wrangler', 'kv', 'key', 'get', 'k'])).rejects.toBe(failure);

    baseExeca.mockReturnValueOnce(Promise.resolve({ exitCode: 0 }));
    await execa('pnpm', ['install']);
    await Promise.resolve();

    expect(recorder.report().cliCalls.map((call) => [call.command, call.outcome])).toEqual([
      ['whoami', 'ok'],
      ['secret list', 'failed'],
      ['d1 list', 'timeout'],
      ['kv key get', 'failed'],
    ]);
    expect(baseExeca).toHaveBeenLastCalledWith('pnpm', ['install']);
    finish();
  });

  it('passes the arguments through and records a call that throws at once as failed', () => {
    const { recorder, finish } = timed();
    const thrown = new Error('spawn failed');
    baseExeca.mockImplementationOnce(() => {
      throw thrown;
    });
    expect(() => execa('npx', ['wrangler', 'deploy'], { cwd: '/repo/packages/ar-auth' })).toThrow(
      thrown
    );
    expect(baseExeca).toHaveBeenCalledWith('npx', ['wrangler', 'deploy'], {
      cwd: '/repo/packages/ar-auth',
    });
    expect(recorder.report().cliCalls).toMatchObject([
      { command: 'deploy', component: 'ar-auth', outcome: 'failed' },
    ]);
    finish();
  });

  it('records nothing when no command is being timed', async () => {
    baseExeca.mockReturnValueOnce(Promise.resolve({ exitCode: 0 }));
    await execa('npx', ['wrangler', 'whoami']);
    const { recorder, finish } = timed();
    expect(recorder.report().cliCalls).toEqual([]);
    finish();
  });
});
