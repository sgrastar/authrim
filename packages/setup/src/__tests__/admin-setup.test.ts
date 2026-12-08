import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execa: vi.fn(), fetch: vi.fn() }));
vi.mock('execa', () => ({ execa: mocks.execa }));

import {
  completeInitialSetup,
  displaySetupInstructions,
  getFullSetupUrl,
  storeSetupToken,
} from '../core/admin.js';
import {
  apiError,
  createFakeCloudflareApi,
  setTestCloudflareCredentials,
  TEST_ACCOUNT_ID,
} from './fixtures/cloudflare-d1-api.js';

const CONFIG_NAMESPACE_ID = 'prod-authrim-config-id';
const WORKER_TOML = [
  'name = "ar-auth"',
  '',
  '[[env.staging.kv_namespaces]]',
  'binding = "AUTHRIM_CONFIG"',
  'id = "staging-authrim-config-id"',
  '',
  '[[env.prod.kv_namespaces]]',
  'binding = "SETTINGS"',
  'id = "prod-settings-id"',
  '',
  '[[env.prod.kv_namespaces]]',
  'binding = "AUTHRIM_CONFIG"',
  `id = "${CONFIG_NAMESPACE_ID}"`,
  '',
].join('\n');

function useKvApi(options: Parameters<typeof createFakeCloudflareApi>[0] = {}) {
  const api = createFakeCloudflareApi(options);
  mocks.fetch.mockImplementation(api.fetch);
  return api;
}

const token = 'A'.repeat(43);
const originalCwd = process.cwd();
let root: string;

async function writeToken(path: string, value = token): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'setup_token.txt'), value);
}

async function writeWorker(base = root, content = WORKER_TOML): Promise<string> {
  const worker = join(base, 'packages', 'ar-auth');
  await mkdir(worker, { recursive: true });
  await writeFile(join(worker, 'wrangler.toml'), content);
  return worker;
}

let restoreCredentials: () => void = () => undefined;

describe('initial admin setup', () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'authrim-admin-setup-')));
    process.chdir(root);
    mocks.execa.mockReset();
    mocks.execa.mockResolvedValue({ stdout: '' });
    mocks.fetch.mockReset();
    vi.stubGlobal('fetch', mocks.fetch);
    restoreCredentials = setTestCloudflareCredentials();
  });

  afterEach(async () => {
    restoreCredentials();
    vi.unstubAllGlobals();
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  });

  it('validates environment names before running commands', async () => {
    await expect(storeSetupToken({ env: 'Prod!', baseDir: root })).rejects.toThrow(
      'Invalid environment name'
    );
    expect(mocks.execa).not.toHaveBeenCalled();
  });

  it('reports all supported token locations when key generation has not run', async () => {
    const result = await storeSetupToken({ env: 'prod', baseDir: root });
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('.authrim-keys');
    expect(result.error).toContain('.authrim/prod/keys');
    expect(result.error).toContain('.keys/prod');
  });

  it.each(['short', `${'A'.repeat(42)}=`, 'A'.repeat(44)])(
    'rejects malformed setup token %s',
    async (value) => {
      await writeToken(join(root, '.authrim-keys', 'prod'), value);
      const result = await storeSetupToken({ env: 'prod', baseDir: root, keysBaseDir: root });
      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid setup token format');
    }
  );

  it('reports a missing ar-auth deployment after reading a valid external token', async () => {
    await writeToken(join(root, '.authrim-keys', 'prod'));
    const progress: string[] = [];
    const result = await storeSetupToken({
      env: 'prod',
      baseDir: root,
      keysBaseDir: root,
      onProgress: (message) => progress.push(message),
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Cannot find ar-auth package');
    expect(progress.some((line) => line.includes('Checking for ar-auth'))).toBe(true);
  });

  it('skips token storage when setup is already complete', async () => {
    await writeToken(join(root, '.authrim-keys', 'prod'));
    await writeWorker();
    const api = useKvApi({ kv: new Map([[`${CONFIG_NAMESPACE_ID}/setup:completed`, 'true']]) });
    await expect(
      storeSetupToken({ env: 'prod', baseDir: root, keysBaseDir: root })
    ).resolves.toEqual({ success: true, alreadyCompleted: true });
    expect(api.callsOf('kv-get')).toHaveLength(1);
    expect(api.callsOf('kv-put')).toHaveLength(0);
    expect(mocks.execa).not.toHaveBeenCalled();
  });

  it('continues after completion lookup failure and stores the token in the env AUTHRIM_CONFIG namespace', async () => {
    await writeToken(join(root, '.authrim-keys', 'prod'));
    await writeWorker();
    const api = useKvApi({ onKvGet: () => apiError(403, 10000, 'read denied') });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const result = await storeSetupToken({
      env: 'prod',
      baseDir: root,
      keysBaseDir: root,
      ttlSeconds: 120,
    });
    vi.useRealTimers();
    expect(result).toEqual({
      success: true,
      setupUrl: `/admin-init-setup?token=${token}`,
      expiresAt: '2026-01-01T00:02:00.000Z',
    });
    const [put] = api.callsOf('kv-put');
    expect(put?.url.toString()).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${TEST_ACCOUNT_ID}/storage/kv/namespaces/` +
        `${CONFIG_NAMESPACE_ID}/values/setup%3Atoken?expiration_ttl=120`
    );
    expect(put?.rawBody).toBe(token);
    expect(put?.headers['content-type']).toBe('text/plain');
    expect(mocks.execa).not.toHaveBeenCalled();
  });

  it('fails clearly when the env section has no AUTHRIM_CONFIG namespace', async () => {
    await writeToken(join(root, '.authrim-keys', 'prod'));
    await writeWorker(
      root,
      WORKER_TOML.replace('binding = "AUTHRIM_CONFIG"\nid = "prod', 'binding = "OTHER"\nid = "prod')
    );
    useKvApi();
    const result = await storeSetupToken({ env: 'prod', baseDir: root, keysBaseDir: root });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Cannot find the AUTHRIM_CONFIG KV namespace ID in [env.prod]');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('sanitizes command failures into a setup result', async () => {
    await writeToken(join(root, '.authrim-keys', 'prod'));
    await writeWorker();
    useKvApi({ onKvPut: () => apiError(403, 10001, 'KV denied') });
    await expect(
      storeSetupToken({ env: 'prod', baseDir: root, keysBaseDir: root })
    ).resolves.toEqual({
      success: false,
      error: 'Failed to store setup token: HTTP status 403: KV denied [code: 10001]',
    });
  });

  it('supports explicit, legacy, internal, and authrim-subdirectory token locations', async () => {
    const scenarios = [
      { tokenDir: join(root, 'custom', 'prod'), options: { keysDir: join(root, 'custom') } },
      { tokenDir: join(root, '.keys', 'prod'), options: { legacy: true } },
      { tokenDir: join(root, '.authrim', 'prod', 'keys'), options: {} },
      { tokenDir: join(root, 'authrim', '.authrim', 'prod', 'keys'), options: {} },
    ];
    useKvApi({ kv: new Map([[`${CONFIG_NAMESPACE_ID}/setup:completed`, 'true']]) });
    for (const scenario of scenarios) {
      await writeToken(scenario.tokenDir);
      await writeWorker();
      await expect(
        storeSetupToken({ env: 'prod', baseDir: root, ...scenario.options })
      ).resolves.toMatchObject({ success: true, alreadyCompleted: true });
      await rm(scenario.tokenDir, { recursive: true, force: true });
    }
  });

  it('builds a validated full URL and strips trailing slashes', () => {
    expect(getFullSetupUrl('https://admin.example.com///', token)).toBe(
      `https://admin.example.com/admin-init-setup?token=${token}`
    );
    expect(() => getFullSetupUrl('https://admin.example.com', 'invalid')).toThrow(
      'Invalid setup token format'
    );
  });

  it('renders plain and colored setup instructions through the supplied output', () => {
    const plain: string[] = [];
    displaySetupInstructions('https://admin.example/setup', {
      color: false,
      onOutput: (line) => plain.push(line),
    });
    expect(plain.join('\n')).toContain('https://admin.example/setup');
    expect(plain.join('\n')).not.toContain('\x1b[');
    const colored: string[] = [];
    displaySetupInstructions('url', { onOutput: (line) => colored.push(line) });
    expect(colored.join('\n')).toContain('\x1b[1m');
  });

  it('completes setup with full URL or propagates already-complete state', async () => {
    await writeToken(join(root, '.authrim-keys', 'prod'));
    await writeWorker();
    const api = useKvApi();
    await expect(
      completeInitialSetup({
        env: 'prod',
        baseUrl: 'https://admin.example.com/',
        baseDir: root,
        keysBaseDir: root,
      })
    ).resolves.toMatchObject({
      success: true,
      setupUrl: `https://admin.example.com/admin-init-setup?token=${token}`,
    });

    api.kv.set(`${CONFIG_NAMESPACE_ID}/setup:completed`, 'true');
    await expect(
      completeInitialSetup({
        env: 'prod',
        baseUrl: 'https://admin.example.com',
        baseDir: root,
        keysBaseDir: root,
      })
    ).resolves.toEqual({ success: true, alreadyCompleted: true });
  });
});
