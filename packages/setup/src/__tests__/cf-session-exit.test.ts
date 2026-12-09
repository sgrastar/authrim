import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeCfSession,
  ensureCfSession,
  registerCfSessionExitRelease,
  releaseCfSession,
  releaseCfSessionSync,
  resetCfSessionForTesting,
  retainCfSession,
  SESSION_ACCOUNT_PERMISSIONS,
  SESSION_ZONE_PERMISSIONS,
  type CfSessionDependencies,
} from '../core/cf-session.js';

type ExitTarget = Parameters<typeof registerCfSessionExitRelease>[2];

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TOKEN_VALUE = 'secret-value-1';
const SESSION_NAME = `authrim-setup-session-${ACCOUNT.slice(0, 8)}-${Date.UTC(2026, 11, 9)}-deadbeef`;

const groups = [
  ...SESSION_ACCOUNT_PERMISSIONS.map((name, index) => ({
    id: `a${index}`,
    name,
    scopes: ['com.cloudflare.api.account'],
  })),
  ...SESSION_ZONE_PERMISSIONS.map((name, index) => ({
    id: `z${index}`,
    name,
    scopes: ['com.cloudflare.api.account.zone'],
  })),
];

interface Harness {
  deps: CfSessionDependencies;
  asyncDeletes: string[][];
  syncRuns: { args: string[]; accountId: string }[];
  /** Tokens the account holds, as `accounts tokens list` returns them to the sync runner. */
  listed: { id: string; name: string }[];
  /** Holds `accounts tokens create` open until called. */
  holdCreate: boolean;
  createStarted: Promise<void>;
}

function harness(): Harness {
  let createStartedResolve!: () => void;
  const h: Harness = {
    deps: {} as CfSessionDependencies,
    asyncDeletes: [],
    syncRuns: [],
    listed: [],
    holdCreate: false,
    createStarted: new Promise((resolveStarted) => {
      createStartedResolve = resolveStarted;
    }),
  };
  h.deps = {
    schedule: () => () => undefined,
    now: () => Date.UTC(2026, 11, 9),
    randomSuffix: () => 'deadbeef',
    runCf: vi.fn(async (args: readonly string[]) => {
      h.asyncDeletes.push([...args]);
      return { stdout: '', stderr: '' };
    }) as unknown as CfSessionDependencies['runCf'],
    runCfJson: vi.fn(async (args: readonly string[]) => {
      const command = args.slice(0, 4).join(' ');
      if (args[0] === 'whoami') {
        return {
          authenticated: true,
          accounts: [{ id: ACCOUNT }],
          scopes: ['account_api_tokens:create'],
        };
      }
      if (command === 'accounts tokens permission-groups list') return groups;
      if (command.startsWith('accounts tokens list')) return [];
      if (command.startsWith('accounts tokens create')) {
        createStartedResolve();
        if (h.holdCreate) return new Promise(() => undefined);
        return { id: 'token-1', value: TOKEN_VALUE };
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    }) as unknown as CfSessionDependencies['runCfJson'],
    sleepSync: () => undefined,
    runCfSync: (args, options) => {
      expect(options.timeoutMs).toBeGreaterThan(0);
      h.syncRuns.push({ args: [...args], accountId: options.accountId });
      if (args[2] === 'list') return JSON.stringify(h.listed);
      return '';
    },
  };
  return h;
}

let env: typeof process.env;

beforeEach(() => {
  resetCfSessionForTesting();
  env = { AUTHRIM_CLOUDFLARE_CLI: 'cf' };
});

afterEach(() => {
  resetCfSessionForTesting();
});

describe('exit release (unit)', () => {
  it('does not delete again on exit after a command that ended normally', async () => {
    const h = harness();
    const target = new EventEmitter();
    registerCfSessionExitRelease(env, h.deps, target as unknown as ExitTarget);
    await ensureCfSession(env, h.deps);
    await releaseCfSession({}, env, h.deps);
    target.emit('exit', 0);
    expect(h.asyncDeletes).toHaveLength(1);
    expect(h.syncRuns).toEqual([]);
  });

  it('deletes the token synchronously on an exit that skipped the release', async () => {
    const h = harness();
    const target = new EventEmitter();
    registerCfSessionExitRelease(env, h.deps, target as unknown as ExitTarget);
    await ensureCfSession(env, h.deps);
    target.emit('exit', 1);
    // No await between the emit and this check: the delete ran inside the listener.
    expect(h.syncRuns).toEqual([
      {
        args: ['accounts', 'tokens', 'delete', 'token-1', '--force', '--profile', 'authrim-setup'],
        accountId: ACCOUNT,
      },
    ]);
    expect(activeCfSession()).toBeNull();
    expect(JSON.stringify(h.syncRuns)).not.toContain(TOKEN_VALUE);
    // A second exit event (or a later release) does nothing more.
    releaseCfSessionSync(env, h.deps);
    await releaseCfSession({}, env, h.deps);
    expect(h.syncRuns).toHaveLength(1);
    expect(h.asyncDeletes).toEqual([]);
  });

  it('finishes a release whose delete had not completed when the process exits', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    h.deps.runCf = vi.fn(
      () => new Promise(() => undefined)
    ) as unknown as CfSessionDependencies['runCf'];
    void releaseCfSession({}, env, h.deps);
    await Promise.resolve();
    releaseCfSessionSync(env, h.deps);
    expect(h.syncRuns.map((run) => run.args[3])).toEqual(['token-1']);
  });

  it('finds and deletes a token whose first mint was still in flight', async () => {
    const h = harness();
    h.holdCreate = true;
    void ensureCfSession(env, h.deps);
    await h.createStarted;
    const name = `authrim-setup-session-${ACCOUNT.slice(0, 8)}-${Date.UTC(2026, 11, 9)}-deadbeef`;
    h.listed = [
      { id: 'other', name: 'unrelated' },
      { id: 'token-new', name },
    ];
    releaseCfSessionSync(env, h.deps);
    expect(h.syncRuns.map((run) => run.args.slice(0, 4).join(' '))).toEqual([
      'accounts tokens list --page',
      'accounts tokens delete token-new',
    ]);
  });

  it('deletes the current token and the one a refresh was minting', async () => {
    const h = harness();
    let now = Date.UTC(2026, 11, 9);
    h.deps.now = () => now;
    await ensureCfSession(env, h.deps);
    now += 5 * 60 * 60 * 1000;
    h.holdCreate = true;
    h.createStarted = new Promise((resolveStarted) => {
      const original = h.deps.runCfJson;
      h.deps.runCfJson = ((args: readonly string[], options?: unknown) => {
        if (args.slice(0, 3).join(' ') === 'accounts tokens create') resolveStarted();
        return original(args, options as never);
      }) as CfSessionDependencies['runCfJson'];
    });
    void ensureCfSession(env, h.deps);
    await h.createStarted;
    h.listed = [
      { id: 'token-2', name: `authrim-setup-session-${ACCOUNT.slice(0, 8)}-${now}-deadbeef` },
    ];
    releaseCfSessionSync(env, h.deps);
    expect(h.syncRuns.filter((run) => run.args[2] === 'delete').map((run) => run.args[3])).toEqual([
      'token-1',
      'token-2',
    ]);
  });

  it('deletes nothing when the in-flight mint never reached Cloudflare', async () => {
    const h = harness();
    h.holdCreate = true;
    void ensureCfSession(env, h.deps);
    await h.createStarted;
    const waits: number[] = [];
    h.deps.sleepSync = (ms) => waits.push(ms);
    releaseCfSessionSync(env, h.deps);
    // Listed once more after a short wait, in case the create was still landing.
    expect(h.syncRuns.map((run) => run.args[2])).toEqual(['list', 'list']);
    expect(waits).toEqual([2_000]);
  });

  it('deletes a token that shows up only when listing again', async () => {
    const h = harness();
    h.holdCreate = true;
    void ensureCfSession(env, h.deps);
    await h.createStarted;
    h.deps.sleepSync = () => {
      h.listed = [
        {
          id: 'token-late',
          name: `authrim-setup-session-${ACCOUNT.slice(0, 8)}-${Date.UTC(2026, 11, 9)}-deadbeef`,
        },
      ];
    };
    releaseCfSessionSync(env, h.deps);
    expect(h.syncRuns.map((run) => run.args.slice(2, 4).join(' '))).toEqual([
      'list --page',
      'list --page',
      'delete token-late',
    ]);
  });

  it('deletes a token created by a mint that failed afterwards', async () => {
    const h = harness();
    const target = new EventEmitter();
    registerCfSessionExitRelease(env, h.deps, target as unknown as ExitTarget);
    // Cloudflare created the token, but cf's reply never arrived.
    const runCfJson = h.deps.runCfJson;
    h.deps.runCfJson = (async (args: readonly string[], options?: never) => {
      if (args[2] === 'create') throw new Error('the reply was lost');
      return runCfJson(args, options);
    }) as unknown as CfSessionDependencies['runCfJson'];
    await expect(ensureCfSession(env, h.deps)).rejects.toThrow('the reply was lost');
    expect(activeCfSession()).toBeNull();
    h.listed = [
      {
        id: 'token-1',
        name: `authrim-setup-session-${ACCOUNT.slice(0, 8)}-${Date.UTC(2026, 11, 9)}-deadbeef`,
      },
    ];
    target.emit('exit', 1);
    expect(h.syncRuns.map((run) => run.args.slice(2, 4).join(' '))).toEqual([
      'list --page',
      'delete token-1',
    ]);
  });

  it('finds a token still waiting to take effect by its name', async () => {
    const h = harness();
    let effectiveCalled!: () => void;
    const checking = new Promise<void>((resolveChecking) => {
      effectiveCalled = resolveChecking;
    });
    h.deps.tokenEffective = () => {
      effectiveCalled();
      return new Promise(() => undefined);
    };
    void ensureCfSession(env, h.deps);
    await checking;
    h.listed = [{ id: 'token-1', name: SESSION_NAME }];
    releaseCfSessionSync(env, h.deps);
    expect(h.syncRuns.map((run) => run.args.slice(2, 4).join(' '))).toEqual([
      'list --page',
      'delete token-1',
    ]);
  });

  it('does not look for a token that never took effect and was deleted', async () => {
    const h = harness();
    h.deps.tokenEffective = async () => false;
    h.deps.sleep = async () => undefined;
    await expect(ensureCfSession(env, h.deps)).rejects.toThrow('did not put');
    expect(h.asyncDeletes.map((args) => args[3])).toEqual(['token-1']);
    const waits: number[] = [];
    h.deps.sleepSync = (ms) => waits.push(ms);
    releaseCfSessionSync(env, h.deps);
    expect(h.syncRuns).toEqual([]);
    expect(waits).toEqual([]);
  });

  it('keeps looking for a token that never took effect when its delete failed', async () => {
    const h = harness();
    h.deps.tokenEffective = async () => false;
    h.deps.sleep = async () => undefined;
    h.deps.runCf = vi.fn(async () => {
      throw new Error('network');
    }) as unknown as CfSessionDependencies['runCf'];
    await expect(ensureCfSession(env, h.deps)).rejects.toThrow('did not put');
    h.listed = [{ id: 'token-1', name: SESSION_NAME }];
    releaseCfSessionSync(env, h.deps);
    expect(h.syncRuns.map((run) => run.args.slice(2, 4).join(' '))).toEqual([
      'list --page',
      'delete token-1',
    ]);
  });

  it('does not look up a mint that reached the session', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    releaseCfSessionSync(env, h.deps);
    expect(h.syncRuns.map((run) => run.args[2])).toEqual(['delete']);
  });

  it('leaves the session the Web UI retained to its own shutdown', async () => {
    const h = harness();
    const target = new EventEmitter();
    registerCfSessionExitRelease(env, h.deps, target as unknown as ExitTarget);
    await ensureCfSession(env, h.deps);
    retainCfSession();
    await releaseCfSession({}, env, h.deps);
    target.emit('exit', 0);
    expect(h.syncRuns).toEqual([]);
    expect(h.asyncDeletes).toEqual([]);
    expect(activeCfSession()).not.toBeNull();
  });

  it('registers one exit listener per process and does nothing without a session', () => {
    const h = harness();
    const target = new EventEmitter();
    registerCfSessionExitRelease(env, h.deps, target as unknown as ExitTarget);
    registerCfSessionExitRelease(env, h.deps, target as unknown as ExitTarget);
    expect(target.listenerCount('exit')).toBe(1);
    target.emit('exit', 1);
    expect(h.syncRuns).toEqual([]);
  });

  it('never throws from the exit listener', async () => {
    const h = harness();
    h.deps.runCfSync = () => {
      throw new Error('spawn failed');
    };
    await ensureCfSession(env, h.deps);
    expect(() => releaseCfSessionSync(env, h.deps)).not.toThrow();
  });
});

// A real child process: the session is minted through a fake cf entry, then the process ends
// without commander's postAction. The fake logs every call it gets.
describe('exit release (process)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const sessionModule = pathToFileURL(resolve(here, '../core/cf-session.ts')).href;
  const cliModule = pathToFileURL(resolve(here, '../core/cf-cli.ts')).href;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'authrim-cf-exit-test-'));
    writeFileSync(
      join(dir, 'fake-cf.mjs'),
      `import { appendFileSync, readdirSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CF_LOG, JSON.stringify({
  args,
  cwd: process.cwd(),
  cwdEntries: readdirSync(process.cwd()),
  account: process.env.CLOUDFLARE_ACCOUNT_ID ?? null,
  telemetry: process.env.CF_SEND_TELEMETRY ?? null,
  overriding: ${JSON.stringify(['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CF_API_KEY', 'CLOUDFLARE_EMAIL', 'CF_EMAIL'])}
    .filter((name) => process.env[name] !== undefined),
}) + '\\n');
const command = args.slice(0, 4).join(' ');
const out = (value) => process.stdout.write(JSON.stringify(value));
if (args[0] === 'whoami') out({ authenticated: true, accounts: [{ id: '${ACCOUNT}' }], scopes: ['account_api_tokens:create'] });
else if (command === 'accounts tokens permission-groups list') out(JSON.parse(process.env.FAKE_CF_GROUPS));
else if (command.startsWith('accounts tokens list')) out([]);
else if (command.startsWith('accounts tokens create')) out({ id: 'token-1', value: '${TOKEN_VALUE}' });
`
    );
    writeFileSync(
      join(dir, 'driver.mts'),
      `const cli = await import(${JSON.stringify(cliModule)});
const session = await import(${JSON.stringify(sessionModule)});
cli.setCfEntryForTesting(${JSON.stringify(join(dir, 'fake-cf.mjs'))});
// The session token's effect probe (a D1 list): answered here, never sent to Cloudflare.
globalThis.fetch = async () => new Response('{}', { status: 200 });
session.registerCfSessionExitRelease();
await session.ensureCfSession();
const mode = process.env.DRIVER_MODE;
if (mode === 'released') {
  await session.releaseCfSession();
  process.exit(0);
} else if (mode === 'retained') {
  session.retainCfSession();
  process.exit(0);
} else if (mode === 'throw') {
  throw new Error('command failed');
} else {
  process.exit(1);
}
`
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(mode: string) {
    const log = join(dir, 'calls.jsonl');
    const parent: Record<string, string | undefined> = { ...process.env };
    for (const name of [
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_ACCOUNT_ID',
      'CF_SEND_TELEMETRY',
      'DO_NOT_TRACK',
    ]) {
      delete parent[name];
    }
    const result = spawnSync(process.execPath, ['--import', 'tsx', join(dir, 'driver.mts')], {
      cwd: resolve(here, '../..'),
      env: {
        ...parent,
        AUTHRIM_CLOUDFLARE_CLI: 'cf',
        FAKE_CF_LOG: log,
        FAKE_CF_GROUPS: JSON.stringify(groups),
        DRIVER_MODE: mode,
      },
      encoding: 'utf8',
      timeout: 60_000,
    });
    const calls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            args: string[];
            cwd: string;
            cwdEntries: string[];
            account: string | null;
            telemetry: string | null;
            overriding: string[];
          }
      );
    const deletes = calls.filter(
      (call) => call.args.slice(0, 3).join(' ') === 'accounts tokens delete'
    );
    return { result, calls, deletes, raw: readFileSync(log, 'utf8') };
  }

  it('deletes the token when the command calls process.exit(1)', () => {
    const { result, deletes, raw } = run('exit1');
    expect(result.status).toBe(1);
    expect(deletes).toHaveLength(1);
    const [call] = deletes;
    expect(call.args).toEqual([
      'accounts',
      'tokens',
      'delete',
      'token-1',
      '--force',
      '--profile',
      'authrim-setup',
    ]);
    expect(call.account).toBe(ACCOUNT);
    expect(call.overriding).toEqual([]);
    expect(call.telemetry).toBe('false');
    expect(call.cwdEntries).toEqual([]);
    expect(call.cwd).toContain('authrim-cf-exit-');
    // The token value reaches neither a cf child's argv nor the command's output.
    expect(raw).not.toContain(TOKEN_VALUE);
    expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN_VALUE);
  }, 60_000);

  it('deletes the token when the command throws', () => {
    const { result, deletes, raw } = run('throw');
    expect(result.status).not.toBe(0);
    expect(deletes.map((call) => call.args[3])).toEqual(['token-1']);
    expect(raw).not.toContain(TOKEN_VALUE);
    expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN_VALUE);
  }, 60_000);

  it('deletes once after a command that released normally', () => {
    const { result, deletes } = run('released');
    expect(result.status).toBe(0);
    expect(deletes).toHaveLength(1);
  }, 60_000);

  it('keeps the session the Web UI retained', () => {
    const { result, deletes } = run('retained');
    expect(result.status).toBe(0);
    expect(deletes).toEqual([]);
  }, 60_000);
});
