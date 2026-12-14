import { CF_VERSION } from '../core/cf-cli.js';
import { readdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeCfSession,
  BOOTSTRAP_TICKET_PERMISSION,
  buildBootstrapTicketPolicy,
  buildSessionPolicy,
  cfProfileTokenAccount,
  cfBootstrapUnavailableReason,
  cfProfileTokenOps,
  CfSessionError,
  cfSessionDeferredByCommand,
  cleanupStaleSessionTokens,
  commandUsesCloudflare,
  ensureCfSession,
  mintBootstrapTicket,
  PROFILE_OVERRIDING_ENV,
  readCfWorkersPlan,
  releaseCfSession,
  resetCfSessionForTesting,
  retainCfSession,
  SESSION_ACCOUNT_PERMISSIONS,
  SESSION_EFFECTIVE_DELAYS_MS,
  sessionTokenEffective,
  SESSION_REFRESH_RETRY_MS,
  SESSION_TTL_MS,
  SESSION_ZONE_PERMISSIONS,
  sessionTokenCreatedAt,
  type CfSessionDependencies,
} from '../core/cf-session.js';
import type { CfRunOptions } from '../core/cf-cli.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const START = Date.UTC(2026, 11, 8, 3, 0, 0);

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
  { id: 'tokens-write', name: 'Account API Tokens Write', scopes: ['com.cloudflare.api.account'] },
];

interface Harness {
  deps: CfSessionDependencies;
  calls: { args: string[]; options: CfRunOptions }[];
  policies: string[];
  advance: (ms: number) => void;
  tokens: { id: string; name: string; expires_on?: string }[];
  whoami: Record<string, unknown> | Error;
  timers: { run: () => void; delayMs: number; cancelled: boolean }[];
}

function harness(): Harness {
  let now = START;
  let minted = 0;
  const h: Harness = {
    calls: [],
    policies: [],
    tokens: [],
    whoami: {
      authenticated: true,
      email: 'operator@example.com',
      accounts: [{ id: ACCOUNT, name: 'Main' }],
      scopes: ['account:read', 'account_api_tokens:create'],
    },
    advance: (ms) => {
      now += ms;
    },
    deps: {} as CfSessionDependencies,
    timers: [],
  };
  h.deps = {
    schedule: (run, delayMs) => {
      const timer = { run, delayMs, cancelled: false };
      h.timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    now: () => now,
    randomSuffix: () => 'deadbeef',
    runCf: vi.fn(async (args: readonly string[], options?: unknown) => {
      h.calls.push({ args: [...args], options });
      return { stdout: '', stderr: '' };
    }),
    runCfJson: vi.fn(async (args: readonly string[], options?: unknown) => {
      h.calls.push({ args: [...args], options });
      const command = args.slice(0, 4).join(' ');
      const policiesAt = args.indexOf('--policies');
      if (policiesAt >= 0) h.policies.push(args[policiesAt + 1]);
      if (args[0] === 'whoami') {
        if (h.whoami instanceof Error) throw h.whoami;
        return h.whoami;
      }
      if (command === 'accounts tokens permission-groups list') return groups;
      if (command.startsWith('accounts tokens list')) {
        const page = Number(args[args.indexOf('--page') + 1]);
        return page === 1 ? h.tokens : [];
      }
      if (command.startsWith('accounts tokens create')) {
        minted++;
        return { id: `token-${minted}`, value: `secret-value-${minted}`, name: 'x' };
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    }) as unknown as CfSessionDependencies['runCfJson'],
  };
  return h;
}

function commands(h: Harness): string[] {
  return h.calls.map((call) =>
    call.args
      .filter((arg) => !arg.startsWith('/'))
      .slice(0, 4)
      .join(' ')
  );
}

let env: typeof process.env;

beforeEach(() => {
  resetCfSessionForTesting();
  env = { AUTHRIM_CLOUDFLARE_CLI: 'cf' };
});

afterEach(() => {
  resetCfSessionForTesting();
});

describe('ensureCfSession', () => {
  it('does nothing in Wrangler mode or when the operator set an API token', async () => {
    const h = harness();
    await expect(
      ensureCfSession({ AUTHRIM_CLOUDFLARE_CLI: 'wrangler' }, h.deps)
    ).resolves.toBeNull();
    await expect(
      ensureCfSession({ AUTHRIM_CLOUDFLARE_CLI: 'cf', CLOUDFLARE_API_TOKEN: 'operator' }, h.deps)
    ).resolves.toBeNull();
    expect(h.calls).toEqual([]);
  });

  it('mints a session token as the OAuth profile and runs setup in token mode', async () => {
    const h = harness();
    const token = await ensureCfSession(env, h.deps);
    expect(token).toMatchObject({
      id: 'token-1',
      accountId: ACCOUNT,
      expiresAt: START + SESSION_TTL_MS,
    });
    expect(env.CLOUDFLARE_API_TOKEN).toBe('secret-value-1');
    expect(env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT);
    expect(commands(h)).toEqual([
      'whoami --json --profile authrim-setup',
      'accounts tokens list --page',
      'accounts tokens permission-groups list',
      'accounts tokens create --name',
    ]);
    const create = h.calls.at(-1)!;
    expect(create.args).toEqual([
      'accounts',
      'tokens',
      'create',
      '--name',
      `authrim-setup-session-01234567-${START}-deadbeef`,
      '--expires-on',
      '2026-12-08T09:00:00Z',
      '--policies',
      // The JSON itself: cf 1.0 does not read `@path` in an argument value.
      h.policies[0],
      '--profile',
      'authrim-setup',
    ]);
    expect(Array.isArray(JSON.parse(h.policies[0]))).toBe(true);
    // Every call runs as the OAuth profile: no credential from the environment or a `.env` file.
    for (const call of h.calls) {
      expect(call.options.unsetEnv).toEqual(PROFILE_OVERRIDING_ENV);
      expect(call.options.unsetEnv).toEqual(
        expect.arrayContaining(['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'CLOUDFLARE_API_KEY'])
      );
      expect(call.options.cwd).toBeTruthy();
      expect(readdirSync(call.options.cwd!)).toEqual([]);
      expect(call.options.cwd).not.toBe(process.cwd());
    }
    expect(create.options).toMatchObject({ env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT } });
    expect(JSON.stringify(h.calls)).not.toContain('secret-value');
    expect(activeCfSession()).toEqual({
      id: 'token-1',
      accountId: ACCOUNT,
      expiresAt: START + SESSION_TTL_MS,
    });
  });

  it('uses the profile named by AUTHRIM_CF_PROFILE', async () => {
    const h = harness();
    env.AUTHRIM_CF_PROFILE = 'team-setup';
    await ensureCfSession(env, h.deps);
    for (const call of h.calls) expect(call.args.slice(-2)).toEqual(['--profile', 'team-setup']);
  });

  it('reuses a fresh session and replaces one close to expiry', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    h.advance(SESSION_TTL_MS - 3 * 60 * 60 * 1000);
    await expect(ensureCfSession(env, h.deps)).resolves.toMatchObject({ id: 'token-1' });
    h.advance(2 * 60 * 60 * 1000);
    const before = h.calls.length;
    await expect(ensureCfSession(env, h.deps)).resolves.toMatchObject({ id: 'token-2' });
    expect(env.CLOUDFLARE_API_TOKEN).toBe('secret-value-2');
    // No new sign-in check. The old token is left to expire: a Wrangler child may still use it.
    expect(commands({ ...h, calls: h.calls.slice(before) })).toEqual([
      'accounts tokens permission-groups list',
      'accounts tokens create --name',
    ]);
  });

  it('refreshes on a timer before the token runs low, and stops on release', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].delayMs).toBe(SESSION_TTL_MS - 2 * 60 * 60 * 1000);
    h.advance(h.timers[0].delayMs);
    h.timers[0].run();
    await vi.waitFor(() => expect(env.CLOUDFLARE_API_TOKEN).toBe('secret-value-2'));
    expect(h.timers).toHaveLength(2);
    await releaseCfSession({}, env, h.deps);
    expect(h.timers[1].cancelled).toBe(true);
  });

  it('retries a failed timed refresh later', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    h.advance(h.timers[0].delayMs);
    const failing = h.deps.runCfJson;
    h.deps.runCfJson = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof h.deps.runCfJson;
    h.timers[0].run();
    await vi.waitFor(() => expect(h.timers).toHaveLength(2));
    expect(h.timers[1].delayMs).toBe(SESSION_REFRESH_RETRY_MS);
    h.deps.runCfJson = failing;
    h.timers[1].run();
    await vi.waitFor(() => expect(env.CLOUDFLARE_API_TOKEN).toBe('secret-value-2'));
  });

  it('waits for a refresh in flight before releasing, and deletes its token', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    h.advance(h.timers[0].delayMs);
    h.timers[0].run();
    await releaseCfSession({}, env, h.deps);
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(activeCfSession()).toBeNull();
    expect(commands(h)).toContain('accounts tokens delete token-2');
    expect(h.timers.at(-1)!.cancelled).toBe(true);
  });

  it('shares one mint between concurrent callers', async () => {
    const h = harness();
    const [first, second] = await Promise.all([
      ensureCfSession(env, h.deps),
      ensureCfSession(env, h.deps),
    ]);
    expect(first).toBe(second);
    expect(
      commands(h).filter((command) => command.startsWith('accounts tokens create'))
    ).toHaveLength(1);
  });

  it('steps aside when the operator replaces the token', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    env.CLOUDFLARE_API_TOKEN = 'operator-token';
    await expect(ensureCfSession(env, h.deps)).resolves.toBeNull();
    expect(activeCfSession()).toBeNull();
  });

  it('reports a missing sign-in, account choice and token scope clearly', async () => {
    const h = harness();
    h.whoami = Object.assign(new Error('cf whoami failed'), { reason: 'error_result' });
    await expect(ensureCfSession(env, h.deps)).rejects.toMatchObject({
      code: 'cf_not_logged_in',
      message: expect.stringContaining(`npx cf@${CF_VERSION} auth create authrim-setup`),
    });

    h.whoami = { authenticated: false, accounts: [], scopes: [] };
    await expect(ensureCfSession(env, h.deps)).rejects.toMatchObject({ code: 'cf_not_logged_in' });

    h.whoami = {
      authenticated: true,
      accounts: [{ id: ACCOUNT }, { id: 'f'.repeat(32) }],
      scopes: ['account_api_tokens:create'],
    };
    await expect(ensureCfSession(env, h.deps)).rejects.toMatchObject({
      code: 'cf_account_ambiguous',
    });
    await expect(
      ensureCfSession({ ...env, CLOUDFLARE_ACCOUNT_ID: 'e'.repeat(32) }, h.deps)
    ).rejects.toMatchObject({ code: 'cf_account_not_found' });

    h.whoami = { authenticated: true, accounts: [{ id: ACCOUNT }], scopes: ['account:read'] };
    await expect(ensureCfSession(env, h.deps)).rejects.toMatchObject({
      code: 'cf_token_scope_missing',
      message: expect.stringContaining('Account API Token Provisioning'),
    });
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
  });

  it('accepts CLOUDFLARE_ACCOUNT_ID when the profile has several accounts', async () => {
    const h = harness();
    h.whoami = {
      authenticated: true,
      accounts: [{ id: ACCOUNT }, { id: 'f'.repeat(32) }],
      scopes: ['account_api_tokens:create'],
    };
    env.CLOUDFLARE_ACCOUNT_ID = 'f'.repeat(32);
    await expect(ensureCfSession(env, h.deps)).resolves.toMatchObject({
      accountId: 'f'.repeat(32),
    });
  });

  it('rejects a create result without a token value', async () => {
    const h = harness();
    h.deps.runCfJson = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'whoami') return h.whoami;
      if (args[2] === 'permission-groups') return groups;
      if (args[2] === 'list') return [];
      return { id: 'token-x' };
    }) as unknown as CfSessionDependencies['runCfJson'];
    await expect(ensureCfSession(env, h.deps)).rejects.toBeInstanceOf(CfSessionError);
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
  });
});

describe('releaseCfSession', () => {
  it('deletes the token and restores the environment', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    await releaseCfSession({}, env, h.deps);
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(env.CLOUDFLARE_ACCOUNT_ID).toBeUndefined();
    expect(h.calls.at(-1)!.args.slice(0, 5)).toEqual([
      'accounts',
      'tokens',
      'delete',
      'token-1',
      '--force',
    ]);
    await releaseCfSession({}, env, h.deps);
    expect(commands(h).filter((command) => command.includes('delete'))).toHaveLength(1);
  });

  it('puts back an account ID the operator had set', async () => {
    const h = harness();
    env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT;
    await ensureCfSession(env, h.deps);
    await releaseCfSession({}, env, h.deps);
    expect(env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT);
  });

  it('still clears the environment when the delete fails', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    h.deps.runCf = vi.fn(async () => {
      throw new Error('network');
    }) as unknown as CfSessionDependencies['runCf'];
    await expect(releaseCfSession({}, env, h.deps)).resolves.toBeUndefined();
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
  });
});

describe('retainCfSession', () => {
  it('keeps the session past a plain release until a forced one', async () => {
    const h = harness();
    await ensureCfSession(env, h.deps);
    retainCfSession();
    await releaseCfSession({}, env, h.deps);
    expect(activeCfSession()).not.toBeNull();
    expect(env.CLOUDFLARE_API_TOKEN).toBe('secret-value-1');
    await releaseCfSession({ force: true }, env, h.deps);
    expect(activeCfSession()).toBeNull();
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
  });
});

describe('commandUsesCloudflare', () => {
  it('skips local-only commands and the init plan', () => {
    expect(commandUsesCloudflare(['config'], {})).toBe(false);
    expect(commandUsesCloudflare(['download'], {})).toBe(false);
    expect(commandUsesCloudflare(['worker-deploy-tool'], { use: 'cf' })).toBe(false);
    expect(commandUsesCloudflare(['init'], { dryRun: true })).toBe(false);
    expect(commandUsesCloudflare(['local', 'init'], {})).toBe(false);
    expect(commandUsesCloudflare(['local', 'up'], {})).toBe(false);
    expect(commandUsesCloudflare(['aws', 'check'], {})).toBe(false);
    expect(commandUsesCloudflare(['init'], {})).toBe(true);
    expect(commandUsesCloudflare(['deploy'], { dryRun: true })).toBe(true);
    expect(commandUsesCloudflare(['admin', 'recover-second-factor'], {})).toBe(true);
    expect(commandUsesCloudflare(['update'], {})).toBe(true);
  });
});

describe('cfSessionDeferredByCommand', () => {
  it('defers only plain init, which may open the Web UI for an AWS-only operator', () => {
    expect(cfSessionDeferredByCommand(['init'], {})).toBe(true);
    expect(cfSessionDeferredByCommand(['init'], { env: 'prod', lang: 'ja' })).toBe(true);
    // The CLI setup, a saved configuration and every other command keep the session up front.
    expect(cfSessionDeferredByCommand(['init'], { cli: true })).toBe(false);
    expect(cfSessionDeferredByCommand(['init'], { config: 'authrim-config.json' })).toBe(false);
    expect(cfSessionDeferredByCommand(['init'], { dryRun: true })).toBe(false);
    expect(cfSessionDeferredByCommand(['manage'], {})).toBe(false);
    expect(cfSessionDeferredByCommand(['deploy'], {})).toBe(false);
    expect(cfSessionDeferredByCommand(['local', 'init'], {})).toBe(false);
    expect(cfSessionDeferredByCommand(['aws', 'init'], {})).toBe(false);
  });
});

describe('cleanupStaleSessionTokens', () => {
  it('lists expired tokens too (the API leaves them out by default)', async () => {
    const h = harness();
    await cleanupStaleSessionTokens(ACCOUNT, env, h.deps);
    const list = h.calls.find((call) => call.args[2] === 'list')!;
    expect(list.args).toContain('--include-expired');
  });

  it('deletes expired or old session tokens of this account and keeps the rest', async () => {
    const h = harness();
    const name = (createdAt: number) => `authrim-setup-session-01234567-${createdAt}-0000abcd`;
    h.tokens = [
      { id: 'old', name: name(START - SESSION_TTL_MS - 1) },
      { id: 'expired', name: name(START - 1000), expires_on: new Date(START - 1).toISOString() },
      { id: 'young', name: name(START - 1000), expires_on: new Date(START + 1000).toISOString() },
      {
        id: 'other-account',
        name: `authrim-setup-session-ffffffff-${START - SESSION_TTL_MS - 1}-0000abcd`,
      },
      { id: 'child', name: 'authrim-prod-01234567-control-d1' },
    ];
    await expect(cleanupStaleSessionTokens(ACCOUNT, env, h.deps)).resolves.toBe(2);
    const deleted = h.calls.filter((call) => call.args[2] === 'delete').map((call) => call.args[3]);
    expect(deleted).toEqual(['old', 'expired']);
  });

  it('reads further pages only while a page is full', async () => {
    const h = harness();
    const full = Array.from({ length: 50 }, (_, index) => ({
      id: `t${index}`,
      name: `other-${index}`,
    }));
    let pages = 0;
    h.deps.runCfJson = vi.fn(async () => {
      pages++;
      return pages === 1 ? full : [];
    }) as unknown as CfSessionDependencies['runCfJson'];
    await cleanupStaleSessionTokens(ACCOUNT, env, h.deps);
    expect(pages).toBe(2);
  });
});

describe('session helpers', () => {
  it('reads the creation time only from session token names', () => {
    expect(sessionTokenCreatedAt(`authrim-setup-session-01234567-${START}-deadbeef`, ACCOUNT)).toBe(
      START
    );
    expect(
      sessionTokenCreatedAt(`authrim-setup-session-01234567-${START}-nothex!!`, ACCOUNT)
    ).toBeNull();
    expect(sessionTokenCreatedAt('authrim-prod-01234567-bootstrap', ACCOUNT)).toBeNull();
  });

  it('builds the policy on the account and its zones, and names missing groups', () => {
    const policy = buildSessionPolicy(groups, ACCOUNT) as {
      permission_groups: { id: string }[];
      resources: Record<string, unknown>;
    }[];
    expect(policy[0].resources).toEqual({ [`com.cloudflare.api.account.${ACCOUNT}`]: '*' });
    expect(policy[1].resources).toEqual({
      [`com.cloudflare.api.account.${ACCOUNT}`]: { 'com.cloudflare.api.account.zone.*': '*' },
    });
    expect(policy[0].permission_groups).toHaveLength(SESSION_ACCOUNT_PERMISSIONS.length);
    expect(policy[1].permission_groups).toHaveLength(SESSION_ZONE_PERMISSIONS.length);
    expect(() =>
      buildSessionPolicy(
        groups.filter((group) => group.name !== 'DNS Write'),
        ACCOUNT
      )
    ).toThrow('Cloudflare permission groups not found: DNS Write');
  });
});

describe('readCfWorkersPlan', () => {
  function plan(result: unknown | Error) {
    const h = harness();
    h.deps.runCfJson = vi.fn(async (args: readonly string[], options?: unknown) => {
      h.calls.push({ args: [...args], options });
      if (result instanceof Error) throw result;
      return result;
    }) as unknown as CfSessionDependencies['runCfJson'];
    return h;
  }

  it('reads the Workers plan from the subscriptions as the OAuth profile', async () => {
    const h = plan([{ rate_plan: { id: 'r2_paid' } }, { rate_plan: { id: 'workers_paid' } }]);
    await expect(readCfWorkersPlan(ACCOUNT, env, h.deps)).resolves.toBe('paid');
    expect(h.calls[0].args).toEqual([
      'accounts',
      'subscriptions',
      'get',
      '--profile',
      'authrim-setup',
    ]);
    expect(h.calls[0].options).toMatchObject({
      unsetEnv: PROFILE_OVERRIDING_ENV,
      env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
    });
    await expect(
      readCfWorkersPlan(ACCOUNT, env, plan([{ rate_plan: { id: 'r2_paid' } }]).deps)
    ).resolves.toBe('free');
  });

  it('is unknown outside cf mode, without an account, or when the read fails', async () => {
    const h = plan([{ rate_plan: { id: 'workers_paid' } }]);
    await expect(
      readCfWorkersPlan(ACCOUNT, { AUTHRIM_CLOUDFLARE_CLI: 'wrangler' }, h.deps)
    ).resolves.toBe('unknown');
    await expect(readCfWorkersPlan(undefined, env, h.deps)).resolves.toBe('unknown');
    expect(h.calls).toEqual([]);
    await expect(readCfWorkersPlan(ACCOUNT, env, plan(new Error('403')).deps)).resolves.toBe(
      'unknown'
    );
    await expect(readCfWorkersPlan(ACCOUNT, env, plan({ result: [] }).deps)).resolves.toBe(
      'unknown'
    );
  });
});

describe('session token activation', () => {
  it('waits until the new token is in effect before putting it in the environment', async () => {
    const h = harness();
    const sleeps: number[] = [];
    let checks = 0;
    h.deps.sleep = async (delayMs) => {
      sleeps.push(delayMs);
      // Nothing may see the token while it is not in effect yet.
      expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    };
    h.deps.tokenEffective = vi.fn(async (token: string, accountId: string) => {
      expect(token).toBe('secret-value-1');
      expect(accountId).toBe(ACCOUNT);
      return ++checks >= 3;
    });
    await expect(ensureCfSession(env, h.deps)).resolves.toMatchObject({ id: 'token-1' });
    expect(sleeps).toEqual(SESSION_EFFECTIVE_DELAYS_MS.slice(0, 2));
    expect(env.CLOUDFLARE_API_TOKEN).toBe('secret-value-1');
  });

  it('checks a token with a D1 list read the session permissions allow', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 401 }));
    await expect(
      sessionTokenEffective('secret', ACCOUNT, fetcher as unknown as typeof fetch)
    ).resolves.toBe(false);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, { headers: unknown }];
    expect(url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database?per_page=10`
    );
    expect(init.headers).toEqual({ Authorization: 'Bearer secret' });
    expect(SESSION_ACCOUNT_PERMISSIONS).toContain('D1 Write');
    fetcher.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await expect(
      sessionTokenEffective('secret', ACCOUNT, fetcher as unknown as typeof fetch)
    ).resolves.toBe(true);
    fetcher.mockRejectedValueOnce(new Error('offline'));
    await expect(
      sessionTokenEffective('secret', ACCOUNT, fetcher as unknown as typeof fetch)
    ).resolves.toBe(false);
  });

  it('deletes a token that never takes effect and reports it', async () => {
    const h = harness();
    h.deps.sleep = async () => undefined;
    h.deps.tokenEffective = vi.fn(async () => false);
    await expect(ensureCfSession(env, h.deps)).rejects.toMatchObject({
      code: 'cf_session_token_invalid',
    });
    expect(h.deps.tokenEffective).toHaveBeenCalledTimes(SESSION_EFFECTIVE_DELAYS_MS.length + 1);
    expect(commands(h)).toContain('accounts tokens delete token-1');
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(activeCfSession()).toBeNull();
  });
});

describe('bootstrap tickets and profile token operations', () => {
  it('keeps every API token permission out of the session token', () => {
    // An OAuth session cannot grant them, so asking for one fails the whole session mint.
    expect(SESSION_ACCOUNT_PERMISSIONS.filter((name) => /API Tokens/u.test(name))).toEqual([]);
    const policy = buildSessionPolicy(groups, ACCOUNT) as { permission_groups: { id: string }[] }[];
    expect(policy.flatMap((entry) => entry.permission_groups)).not.toContainEqual({
      id: 'tokens-write',
    });
  });

  it('grants a ticket only Account Settings Read on the account', () => {
    const ticketGroup = groups.find((group) => group.name === BOOTSTRAP_TICKET_PERMISSION)!;
    expect(buildBootstrapTicketPolicy(groups, ACCOUNT)).toEqual([
      {
        effect: 'allow',
        permission_groups: [{ id: ticketGroup.id }],
        resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: '*' },
      },
    ]);
    expect(() =>
      buildBootstrapTicketPolicy(
        groups.filter((group) => group.name !== BOOTSTRAP_TICKET_PERMISSION),
        ACCOUNT
      )
    ).toThrow('Cloudflare permission groups not found: Account Settings Read');
  });

  it('mints a ticket under the given name and lifetime, or under a session name', async () => {
    const h = harness();
    const named = await mintBootstrapTicket(
      ACCOUNT,
      { name: 'authrim-prod-01234567-bootstrap', ttlMs: 60_000 },
      env,
      h.deps
    );
    expect(named).toEqual({
      id: 'token-1',
      value: 'secret-value-1',
      accountId: ACCOUNT,
      expiresAt: START + 60_000,
    });
    const create = h.calls.find((call) => call.args[2] === 'create')!;
    expect(create.args).toContain('authrim-prod-01234567-bootstrap');
    expect(create.args).toContain(new Date(START + 60_000).toISOString().replace('.000Z', 'Z'));
    expect(create.args.join(' ')).not.toContain('secret-value');
    expect(JSON.parse(h.policies[0])).toEqual(buildBootstrapTicketPolicy(groups, ACCOUNT));

    await mintBootstrapTicket(ACCOUNT, { ttlMs: 60_000 }, env, h.deps);
    const second = h.calls.filter((call) => call.args[2] === 'create')[1];
    const name = second.args[second.args.indexOf('--name') + 1];
    expect(sessionTokenCreatedAt(name, ACCOUNT)).toBe(START);
  });

  it('runs token operations as the profile, on the account, without an env credential', async () => {
    const h = harness();
    const ops = cfProfileTokenOps(ACCOUNT, { ...env, CLOUDFLARE_API_TOKEN: 'operator' }, h.deps);
    const policies = [{ effect: 'allow', permission_groups: [{ id: 'g' }], resources: {} }];
    await ops.create({ name: 'child', policies });
    await ops.remove('0123456789abcdef0123456789abcdef');
    const create = h.calls.find((call) => call.args[2] === 'create')!;
    expect(create.args).toEqual([
      'accounts',
      'tokens',
      'create',
      '--name',
      'child',
      '--policies',
      JSON.stringify(policies),
      '--profile',
      'authrim-setup',
    ]);
    // Child tokens are created without an expiry, like the HTTP authority creates them.
    expect(create.args).not.toContain('--expires-on');
    expect(JSON.parse(h.policies[0])).toEqual(policies);
    const remove = h.calls.find((call) => call.args[2] === 'delete')!;
    expect(remove.args).toContain('--force');
    for (const call of h.calls) {
      expect(call.options.env).toEqual({ CLOUDFLARE_ACCOUNT_ID: ACCOUNT });
      expect(call.options.unsetEnv).toEqual(PROFILE_OVERRIDING_ENV);
    }
  });

  it("reads a list page with cf's result_info from stderr", async () => {
    const h = harness();
    h.deps.runCf = vi.fn(async (args: readonly string[]) => {
      h.calls.push({ args: [...args], options: {} });
      return {
        stdout: JSON.stringify([{ id: 'a' }]),
        stderr: 'notice\nresult_info: {"page":2,"per_page":50,"count":1,"total_count":51}\n',
      };
    }) as unknown as CfSessionDependencies['runCf'];
    const ops = cfProfileTokenOps(ACCOUNT, env, h.deps);
    await expect(ops.listPage(2, 50)).resolves.toEqual({
      result: [{ id: 'a' }],
      resultInfo: { page: 2, per_page: 50, count: 1, total_count: 51 },
    });
    expect(h.calls[0].args.slice(0, 7)).toEqual([
      'accounts',
      'tokens',
      'list',
      '--page',
      '2',
      '--per-page',
      '50',
    ]);

    h.deps.runCf = vi.fn(async () => ({
      stdout: '[]',
      stderr: '',
    })) as unknown as CfSessionDependencies['runCf'];
    await expect(cfProfileTokenOps(ACCOUNT, env, h.deps).listPage(1, 50)).resolves.toEqual({
      result: [],
      resultInfo: null,
    });
    h.deps.runCf = vi.fn(async () => ({
      stdout: 'not json',
      stderr: '',
    })) as unknown as CfSessionDependencies['runCf'];
    await expect(cfProfileTokenOps(ACCOUNT, env, h.deps).listPage(1, 50)).rejects.toMatchObject({
      reason: 'invalid_json',
    });
  });

  it("reports the profile account only while setup's own session is in use", async () => {
    expect(cfProfileTokenAccount(env)).toBeNull();
    const h = harness();
    await ensureCfSession(env, h.deps);
    expect(cfProfileTokenAccount(env)).toBe(ACCOUNT);
    env.CLOUDFLARE_API_TOKEN = 'operator-token';
    expect(cfProfileTokenAccount(env)).toBeNull();
    expect(cfProfileTokenAccount({ ...env, AUTHRIM_CLOUDFLARE_CLI: 'wrangler' })).toBeNull();
  });

  it('says why setup cannot issue one-time tokens itself', async () => {
    const installed = () => true;
    const supported = '22.23.5';
    expect(cfBootstrapUnavailableReason(env, supported, installed)).toBe('not_signed_in');
    expect(cfBootstrapUnavailableReason(env, '24.11.1', installed)).toBe('node_unsupported');
    expect(cfBootstrapUnavailableReason(env, supported, () => false)).toBe('cf_not_installed');
    expect(
      cfBootstrapUnavailableReason(
        { ...env, AUTHRIM_CLOUDFLARE_CLI: 'wrangler' },
        '24.11.1',
        () => false
      )
    ).toBe('wrangler_selected');
    const h = harness();
    await ensureCfSession(env, h.deps);
    expect(cfBootstrapUnavailableReason(env, supported, installed)).toBeNull();
    env.CLOUDFLARE_API_TOKEN = 'operator-token';
    expect(cfBootstrapUnavailableReason(env, supported, installed)).toBe('operator_token');
  });
});
