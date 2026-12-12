import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const timedExeca = vi.hoisted(() => vi.fn());
vi.mock('../core/timed-execa.js', () => ({ execa: timedExeca }));

import {
  CF_VERSION,
  CfCliError,
  cfChildEnv,
  cfCommandPath,
  cfErrorDetail,
  cloudflareCli,
  maskCfDetail,
  nodeSupportsCf,
  setCfEntryForTesting,
  runCf,
  runCfJson,
  cfInstalled,
  cfNotInstalledMessage,
} from '../core/cf-cli.js';

const ENTRY = '/repo/node_modules/cf/bin/cf';

beforeEach(() => {
  setCfEntryForTesting(ENTRY);
});

afterEach(() => {
  timedExeca.mockReset();
  setCfEntryForTesting(null);
});

describe('cloudflareCli', () => {
  it('defaults to cf whether or not cf is installed', () => {
    expect(cloudflareCli({})).toBe('cf');
    expect(cloudflareCli({ AUTHRIM_CLOUDFLARE_CLI: ' ' })).toBe('cf');
  });

  it('uses Wrangler only on an explicit choice, and accepts only wrangler or cf', () => {
    expect(cloudflareCli({ AUTHRIM_CLOUDFLARE_CLI: 'wrangler' })).toBe('wrangler');
    expect(cloudflareCli({ AUTHRIM_CLOUDFLARE_CLI: 'CF' })).toBe('cf');
    expect(() => cloudflareCli({ AUTHRIM_CLOUDFLARE_CLI: 'npx' })).toThrow(
      'AUTHRIM_CLOUDFLARE_CLI must be "wrangler" or "cf"'
    );
  });

  it('says what to change when cf cannot run', () => {
    expect(cfNotInstalledMessage('24.11.1')).toBe(
      'cf_cli_not_installed: the cf CLI needs Node.js ^22.23.0 || ^24.22.0 || ^26.12.0 and this is Node.js 24.11.1; run Setup on a supported Node.js, or set AUTHRIM_CLOUDFLARE_CLI=wrangler to sign in with Wrangler instead'
    );
    expect(cfNotInstalledMessage('22.23.5')).toContain('the cf CLI is not installed');
  });

  it('reports cf as not installed on a Node.js version it does not support', () => {
    setCfEntryForTesting('/opt/cf/bin/cf.js');
    expect(nodeSupportsCf('v22.12.0')).toBe(false);
    expect(cfInstalled()).toBe(nodeSupportsCf());
  });
});

describe('CF_VERSION', () => {
  it('matches the cf version pinned in package.json', async () => {
    const { readFile } = await import('node:fs/promises');
    const manifest = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8')
    ) as { optionalDependencies?: Record<string, string> };
    expect(manifest.optionalDependencies?.cf).toBe(CF_VERSION);
  });
});

describe('cfChildEnv', () => {
  it('turns telemetry and styling off unless the operator chose telemetry', () => {
    expect(cfChildEnv({ PATH: '/bin' })).toMatchObject({
      PATH: '/bin',
      CF_SEND_TELEMETRY: 'false',
      NO_COLOR: '1',
      CF_DELEGATION: '1',
    });
    expect(cfChildEnv({ CF_SEND_TELEMETRY: 'true' }).CF_SEND_TELEMETRY).toBe('true');
    expect(cfChildEnv({ DO_NOT_TRACK: '1' }).CF_SEND_TELEMETRY).toBeUndefined();
    expect(cfChildEnv({}, { CLOUDFLARE_AUTH_PROFILE: 'x' }).CLOUDFLARE_AUTH_PROFILE).toBe('x');
    // The pinned cf must run: extra env cannot turn delegation back on.
    expect(cfChildEnv({ CF_DELEGATION: '' }, { CF_DELEGATION: '' }).CF_DELEGATION).toBe('1');
  });
});

describe('nodeSupportsCf', () => {
  it('follows the pinned cf engines range', () => {
    expect(nodeSupportsCf('22.23.0')).toBe(true);
    expect(nodeSupportsCf('v24.22.1')).toBe(true);
    expect(nodeSupportsCf('26.12.0')).toBe(true);
    expect(nodeSupportsCf('22.12.0')).toBe(false);
    expect(nodeSupportsCf('24.11.1')).toBe(false);
    expect(nodeSupportsCf('23.9.0')).toBe(false);
    expect(nodeSupportsCf('not-a-version')).toBe(false);
  });
});

describe('maskCfDetail', () => {
  it('hides argument values, values after = and given secrets, keeping command words', () => {
    const args = ['d1', 'raw', 'core-db-id', '--sql=SELECT 1', '--account-id', 'abc123'];
    expect(
      maskCfDetail(
        "d1 raw: expects a UUID (got 'core-db-id'); account abc123; SELECT 1; token s3cr3t",
        args,
        ['s3cr3t']
      )
    ).toBe("d1 raw: expects a UUID (got '<value>'); account <value>; <value>; token <value>");
  });
});

describe('maskCfDetail edge cases', () => {
  it('always masks given secrets, also one that starts with - or is short', () => {
    expect(
      maskCfDetail(
        'bad -valid_base64url_token and ab',
        ['whoami'],
        ['-valid_base64url_token', 'ab']
      )
    ).toBe('bad <value> and <value>');
  });

  it('masks a value cf re-spaced or wrapped', () => {
    const args = ['d1', 'raw', 'db', '--sql', 'SELECT  secret_column\nFROM table'];
    expect(maskCfDetail('rejected SELECT secret_column FROM table here', args)).toBe(
      'rejected <value> here'
    );
    expect(maskCfDetail('token abc def ghi', ['whoami'], ['abcdefghi'])).toBe('token <value>');
  });

  it('keeps command words and flag names, masks a value that starts with -', () => {
    expect(
      maskCfDetail('accounts list --account-id -xyz123 failed', [
        'accounts',
        'list',
        '--account-id',
        '-xyz123',
      ])
    ).toBe('accounts list --account-id <value> failed');
  });
});

describe('maskCfDetail with long input', () => {
  it('masks a very long secret without building a pattern from it', () => {
    const secret = 'A'.repeat(16_384) + 'B'.repeat(16_384);
    const started = Date.now();
    expect(
      maskCfDetail(`Request rejected ${secret} end`, ['workers', 'secrets', 'bulk-edit'], [secret])
    ).toBe('Request rejected <value> end');
    expect(maskCfDetail('Request rejected', ['whoami'], [secret])).toBe('Request rejected');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('runCf masking order', () => {
  it('masks a long secret before shortening the text', async () => {
    const secret = 'S'.repeat(532);
    timedExeca.mockResolvedValueOnce({
      exitCode: 1,
      stdout: '',
      stderr: `┌ Error\n│ invalid value ${secret}\n└\n`,
    });
    const failure = runCf(['workers', 'secrets', 'bulk-edit'], { input: secret });
    await expect(failure).rejects.toThrow(
      'cf workers secrets bulk-edit failed (exit): invalid value <value>'
    );
    await failure.catch((error: unknown) => {
      expect((error as Error).message).not.toContain('SSS');
    });
  });
});

describe('cfCommandPath', () => {
  it('names the longest known path and nothing else', () => {
    expect(cfCommandPath(['accounts', 'subscriptions', 'get', '--account-id', 'abc'])).toBe(
      'accounts subscriptions get'
    );
    expect(cfCommandPath(['accounts', 'list'])).toBe('accounts list');
    expect(cfCommandPath(['d1', 'raw', 'db-id', '--batch', '@file'])).toBe('d1 raw');
    expect(cfCommandPath(['tail', 'worker'])).toBeNull();
  });
});

describe('cfErrorDetail', () => {
  it('keeps the error box and drops hints, prompts and agent notices', () => {
    const stderr = [
      '',
      '\u001b[31m┌ APIError\u001b[0m',
      '│ [6003] Invalid request headers',
      '│ 400 Bad Request · HTTP /accounts',
      '└',
      '',
      '→ Ask the user: "Would you like me to deploy it that way?"',
      '→ To continue without logging in, rerun this command with `--temporary-account`.',
    ].join('\n');
    expect(cfErrorDetail(stderr)).toBe(
      'APIError: [6003] Invalid request headers 400 Bad Request · HTTP /accounts'
    );
    expect(cfErrorDetail('┌ Error\n│ Auth profile "x" not found.\n└\n')).toBe(
      'Auth profile "x" not found.'
    );
    expect(
      cfErrorDetail('? Continue?\n  (non-interactive; pass --force to confirm)\nAborted.')
    ).toBe('');
  });
});

describe('runCf', () => {
  it('starts the pinned entry with Node, closes stdin and passes setup defaults', async () => {
    timedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: '{"ok":true}', stderr: '' });
    await expect(runCf(['accounts', 'list'], { cwd: '/repo' })).resolves.toEqual({
      stdout: '{"ok":true}',
      stderr: '',
    });
    const [file, args, options] = timedExeca.mock.calls[0];
    expect(file).toBe(process.execPath);
    expect(args).toEqual([ENTRY, 'accounts', 'list']);
    expect(options).toMatchObject({
      cwd: '/repo',
      stdin: 'ignore',
      reject: false,
      extendEnv: false,
      timeout: 60_000,
    });
    expect(options.env).toMatchObject({ NO_COLOR: '1' });
    expect(options).not.toHaveProperty('input');
  });

  it('removes the variables it is asked to, but never the delegation guard', async () => {
    timedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' });
    const before = process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_API_TOKEN = 'operator-token';
    try {
      await runCf(['whoami'], { unsetEnv: ['CLOUDFLARE_API_TOKEN', 'CF_DELEGATION'] });
    } finally {
      if (before === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
      else process.env.CLOUDFLARE_API_TOKEN = before;
    }
    const childEnv = timedExeca.mock.calls[0][2].env;
    expect(childEnv).not.toHaveProperty('CLOUDFLARE_API_TOKEN');
    expect(childEnv.CF_DELEGATION).toBe('1');
  });

  it('sends input on stdin when given', async () => {
    timedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' });
    await runCf(['workers', 'secrets', 'bulk-edit'], { input: '{"A":"b"}', timeout: 5 });
    const options = timedExeca.mock.calls[0][2];
    expect(options).toMatchObject({ input: '{"A":"b"}', timeout: 5 });
    expect(options).not.toHaveProperty('stdin');
  });

  it('masks argument values that cf echoes in its error text', async () => {
    timedExeca.mockResolvedValueOnce({
      exitCode: 1,
      stdout: '',
      stderr: "┌ Error\n│ expects a UUID (got 'secret-database-id')\n└\n",
    });
    await expect(runCf(['d1', 'raw', 'secret-database-id'])).rejects.toThrow(
      "cf d1 raw failed (exit): expects a UUID (got '<value>')"
    );
    timedExeca.mockResolvedValueOnce({
      exitCode: 0,
      stdout: '{"error":"bad value s3cr3t"}',
      stderr: '',
    });
    await expect(
      runCfJson(['workers', 'secrets', 'bulk-edit'], { input: 's3cr3t' })
    ).rejects.toThrow('cf workers secrets bulk-edit failed (error_result): bad value <value>');
  });

  it('fails without argument values in the message', async () => {
    timedExeca.mockResolvedValueOnce({
      exitCode: 1,
      stdout: '',
      stderr: '┌ Error\n│ Not found\n└\n→ hint',
    });
    const failure = runCf(['d1', 'raw', 'secret-database-id', '--sql', 'SELECT token']);
    await expect(failure).rejects.toThrow('cf d1 raw failed (exit): Not found');
    await failure.catch((error: unknown) => {
      expect(error).toBeInstanceOf(CfCliError);
      expect(String((error as Error).message)).not.toMatch(/secret-database-id|SELECT|token/u);
      expect(error).toMatchObject({ reason: 'exit', exitCode: 1, command: 'd1 raw' });
    });
  });

  it('treats a timeout as a failure even when the child exited 0', async () => {
    timedExeca.mockResolvedValueOnce({ exitCode: 0, timedOut: true, stdout: '{}', stderr: '' });
    await expect(runCf(['zones', 'list'])).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('reports a spawn error without its message', async () => {
    timedExeca.mockRejectedValueOnce(new Error('spawn ENOENT /secret/path'));
    await expect(runCf(['whoami'])).rejects.toMatchObject({
      reason: 'spawn',
      message: 'cf whoami failed (spawn)',
    });
  });
});

describe('runCfJson', () => {
  it('parses the JSON result', async () => {
    timedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: '[{"id":"a"}]', stderr: '' });
    await expect(runCfJson(['accounts', 'list'])).resolves.toEqual([{ id: 'a' }]);
  });

  it('treats an error field as a failure even with exit code 0', async () => {
    timedExeca.mockResolvedValueOnce({
      exitCode: 0,
      stdout: '{"error":"Not logged in","profile":{"source":"default"}}',
      stderr: '',
    });
    await expect(runCfJson(['whoami', '--json'])).rejects.toMatchObject({
      reason: 'error_result',
      message: 'cf whoami failed (error_result): Not logged in',
    });
  });

  it('accepts a null error field and rejects output that is not JSON', async () => {
    timedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: '{"error":null,"a":1}', stderr: '' });
    await expect(runCfJson(['whoami'])).resolves.toEqual({ error: null, a: 1 });
    timedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: 'Logged in as x', stderr: '' });
    await expect(runCfJson(['whoami'])).rejects.toMatchObject({ reason: 'invalid_json' });
  });
});
