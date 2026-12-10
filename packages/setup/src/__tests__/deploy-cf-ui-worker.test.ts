import { writeDeploymentArchiveFixture } from './fixtures/log-archive.js';
import {
  createFakeWorkersApi,
  TEST_ACCOUNT_ID,
  workersApiResult,
} from './fixtures/cloudflare-workers-api.js';
import { acquireDeployConfigLock } from '../core/lock.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execa } from 'execa';
import { setCfEntryForTesting } from '../core/cf-cli.js';
import { deployUiWorkerComponent } from '../core/deploy.js';
import type { WorkerScriptOwnershipGuard } from '../core/worker-script-ownership.js';

vi.mock('execa', () => ({ execa: vi.fn() }));

const CF_ENTRY = '/opt/authrim-test/cf/bin/cf';
const ownership: WorkerScriptOwnershipGuard = {
  assertBeforeMutation: async () => undefined,
  checkpointCommittedVersion: async () => undefined,
  captureAfterMutation: async () => 'test-script-tag',
  getEvidence: (workerName) => ({ workerName, state: 'owned', tag: 'test-script-tag' }),
};
const tempDirs: string[] = [];

function createRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'authrim-cf-ui-deploy-test-'));
  tempDirs.push(dir);
  const packageDir = join(dir, 'packages', 'ar-login-ui');
  mkdirSync(join(packageDir, '.svelte-kit', 'cloudflare'), { recursive: true });
  writeFileSync(join(packageDir, '.svelte-kit', 'cloudflare', '_worker.js'), 'export default {};');
  writeFileSync(
    join(packageDir, 'package.json'),
    JSON.stringify({ name: '@authrim/ar-login-ui', version: '1.0.0', scripts: { build: 'x' } })
  );
  // The workspace install hoists Wrangler to the root; cf wants it in the package.
  mkdirSync(join(dir, 'node_modules', 'wrangler'), { recursive: true });
  writeFileSync(
    join(dir, 'node_modules', 'wrangler', 'package.json'),
    JSON.stringify({ name: 'wrangler' })
  );
  return dir;
}

function recordWorkerDeployTool(rootDir: string, tool: 'cf' | 'wrangler'): void {
  const path = join(rootDir, '.authrim', 'test', 'lock.json');
  const lock = JSON.parse(readFileSync(path, 'utf8'));
  lock.workerDeploy = { tool, switchedAt: '2026-12-10T00:00:00.000Z' };
  writeFileSync(path, JSON.stringify(lock));
}

interface Call {
  /** `build` (the UI build), `prebuild` (Wrangler's bundler), `cf` or `wrangler`. */
  program: string;
  command: string;
  env: Record<string, string | undefined>;
  options: Record<string, unknown>;
  /** Whether a Build Output was in the package when the command started. */
  buildOutput: boolean;
  document?: { worker: Record<string, unknown> };
  buildSettings?: string;
}

function installExecaMock(
  calls: Call[],
  behavior: { existing?: boolean; prebuildWritesNothing?: boolean } = {}
): void {
  const workersApi = createFakeWorkersApi((call) => {
    if (call.op === 'deployments.list') {
      return workersApiResult({
        deployments:
          behavior.existing === false
            ? []
            : [{ id: 'baseline', versions: [{ version_id: 'old-ui', percentage: 100 }] }],
      });
    }
    return undefined;
  });
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', TEST_ACCOUNT_ID);
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
  vi.stubGlobal('fetch', workersApi.fetch);
  vi.mocked(execa).mockImplementation((async (
    program: string,
    args: string[],
    options: { cwd?: unknown; env?: Record<string, string | undefined> } = {}
  ) => {
    const cwd = String(options.cwd);
    const outputConfig = join(cwd, '.cloudflare', 'output', 'v1', 'config.json');
    const isCf = args[0] === CF_ENTRY;
    const isPrebuild = String(args[0]).endsWith(join('wrangler', 'bin', 'cf-wrangler.js'));
    const isBuild = program === 'pnpm' && args[0] === 'run';
    const documentPath = join(cwd, 'cloudflare.test.json');
    const settingsPath = join(cwd, 'wrangler.config.ts');
    calls.push({
      program: isCf ? 'cf' : isPrebuild ? 'prebuild' : isBuild ? 'build' : 'wrangler',
      command: (isCf || isPrebuild ? args.slice(1) : isBuild ? args : args.slice(2)).join(' '),
      env: { ...options.env },
      options: { ...options },
      buildOutput: existsSync(outputConfig),
      document: existsSync(documentPath)
        ? JSON.parse(readFileSync(documentPath, 'utf8'))
        : undefined,
      buildSettings: existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : undefined,
    });
    if (isPrebuild && !behavior.prebuildWritesNothing) {
      mkdirSync(join(cwd, '.cloudflare', 'output', 'v1'), { recursive: true });
      writeFileSync(outputConfig, '{}');
    }
    const output = options.env?.WRANGLER_OUTPUT_FILE_DIRECTORY;
    if (output) {
      const versionUpload = args.includes('versions');
      writeFileSync(
        join(output, 'wrangler-output.ndjson'),
        `${JSON.stringify({
          type: versionUpload ? 'version-upload' : 'deploy',
          version_id: versionUpload ? 'new-ui' : 'direct-ui',
        })}\n`
      );
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  }) as never);
}

async function deployLoginUi(rootDir: string, tool: 'cf' | 'wrangler' | null = 'cf') {
  await writeDeploymentArchiveFixture(rootDir, 'test');
  if (tool) recordWorkerDeployTool(rootDir, tool);
  const lock = await acquireDeployConfigLock({
    baseDir: rootDir,
    env: 'test',
    operation: 'test-cf-ui-deploy',
  });
  try {
    return await deployUiWorkerComponent('ar-login-ui', {
      env: 'test',
      rootDir,
      serviceBindingName: 'AR_ROUTER',
      workersDev: false,
      routes: [{ pattern: 'login.example.com', custom_domain: true }],
      uiEnvConfig: { PUBLIC_API_BASE_URL: 'https://example.com' },
      deployConfigLockProof: lock.proof,
      readAvailableDiskBytes: async () => 2 * 1024 * 1024 * 1024,
      workerScriptOwnership: ownership,
      maxRetries: 1,
      retryDelayMs: 1,
    });
  } finally {
    await lock.release();
  }
}

beforeEach(() => {
  vi.mocked(execa).mockReset();
  setCfEntryForTesting(CF_ENTRY);
});

afterEach(() => {
  setCfEntryForTesting(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('deploying a UI Worker of an environment switched to cf', () => {
  it('bundles the built UI once and deploys that Build Output with cf', async () => {
    const rootDir = createRoot();
    // What an earlier deployment left in the package must not be what this one deploys.
    const stale = join(rootDir, 'packages', 'ar-login-ui', '.cloudflare', 'output', 'v1');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'config.json'), '{"stale":true}');
    const calls: Call[] = [];
    installExecaMock(calls);

    const result = await deployLoginUi(rootDir);

    expect(result).toMatchObject({ success: true, cloudflareVersionId: 'new-ui' });
    expect(calls.map((call) => `${call.program} | ${call.command}`)).toEqual([
      'build | run build',
      'prebuild | build --mode test',
      'cf | workers versions create --prebuilt --mode test',
      'cf | workers triggers deploy --prebuilt --mode test --dry-run',
      'cf | workers triggers deploy --prebuilt --mode test',
    ]);
    const [build, prebuild, ...cfCalls] = calls;
    // The adapter lays the output out for Workers only when it finds the Wrangler settings.
    expect(existsSync(join(rootDir, 'packages', 'ar-login-ui', 'wrangler.toml'))).toBe(true);
    expect(build!.document).toBeUndefined();
    expect(prebuild!.buildOutput).toBe(false);
    expect(prebuild!.options).toMatchObject({ extendEnv: false, stdin: 'ignore' });
    expect(prebuild!.buildSettings).toContain('assetsDirectory: ".svelte-kit/cloudflare"');
    expect(prebuild!.buildSettings).toContain('minify: true');
    expect(prebuild!.buildSettings).not.toContain('build:');
    expect(prebuild!.document?.worker).toMatchObject({
      name: 'test-ar-login-ui',
      entrypoint: '.svelte-kit/cloudflare/_worker.js',
      workersDev: false,
      assets: { runWorkerFirst: ['/account', '/account/*'] },
      domains: ['login.example.com'],
      env: {
        PUBLIC_API_BASE_URL: { type: 'text', value: 'https://example.com' },
        AR_ROUTER: {
          type: 'worker',
          worker: 'test-ar-router',
          exportName: 'LoginUiBackendEntrypoint',
        },
        LITE_TXN: { type: 'worker', worker: 'test-ar-auth', exportName: 'LiteTxnEntrypoint' },
        ASSETS: { type: 'assets' },
      },
    });
    for (const call of cfCalls) {
      expect(call.buildOutput).toBe(true);
      expect(call.env).toMatchObject({ CF_DELEGATION: '1' });
      expect(call.options).toMatchObject({ extendEnv: false, stdin: 'ignore', reject: true });
    }
  });

  it('deploys a Worker that has no active deployment yet with cf deploy', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls, { existing: false });

    const result = await deployLoginUi(rootDir);

    expect(result).toMatchObject({ success: true, cloudflareVersionId: 'direct-ui' });
    expect(calls.map((call) => `${call.program} | ${call.command}`)).toEqual([
      'build | run build',
      'prebuild | build --mode test',
      'cf | deploy --prebuilt --mode test --provision=false',
    ]);
  });

  it('stops before any upload when the bundler leaves no Build Output', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls, { prebuildWritesNothing: true });

    const result = await deployLoginUi(rootDir);

    expect(result).toMatchObject({
      success: false,
      error: 'cf_ui_worker_build_output_missing:ar-login-ui',
    });
    expect(calls.map((call) => call.program)).toEqual(['build', 'prebuild']);
  });

  it('keeps deploying with Wrangler when the lock records nothing', async () => {
    const rootDir = createRoot();
    // Left by a cf deployment of another environment from the same checkout: Wrangler refuses
    // a package that holds a Build Output.
    const left = join(rootDir, 'packages', 'ar-login-ui', '.cloudflare', 'output', 'v1');
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, 'config.json'), '{}');
    const calls: Call[] = [];
    installExecaMock(calls);

    const result = await deployLoginUi(rootDir, null);

    expect(result).toMatchObject({ success: true, cloudflareVersionId: 'new-ui' });
    expect(calls.map((call) => `${call.program} | ${call.command}`)).toEqual([
      'build | run build',
      'wrangler | versions upload --minify --upload-source-maps --config wrangler.toml',
      'wrangler | triggers deploy --dry-run --config wrangler.toml',
      'wrangler | triggers deploy --config wrangler.toml',
    ]);
    expect(calls.every((call) => call.document === undefined)).toBe(true);
    expect(calls.map((call) => call.buildOutput)).toEqual([false, false, false, false]);
  });
});
