import { writeDeploymentArchiveFixture } from './fixtures/log-archive.js';
import {
  createFakeWorkersApi,
  TEST_ACCOUNT_ID,
  workersApiResult,
} from './fixtures/cloudflare-workers-api.js';
import { acquireDeployConfigLock } from '../core/lock.js';
import { getSecretNamesForWorker } from '../core/secrets.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execa } from 'execa';
import { setCfEntryForTesting } from '../core/cf-cli.js';
import { cfConfigSourceDigest } from '../core/cf-worker-config.js';
import { deployAll as deployAllCore, type DeployOptions } from '../core/deploy.js';
import type { WorkerScriptOwnershipGuard } from '../core/worker-script-ownership.js';

vi.mock('execa', () => ({ execa: vi.fn() }));

const CF_ENTRY = '/opt/authrim-test/cf/bin/cf';
const ownership: WorkerScriptOwnershipGuard = {
  assertBeforeMutation: async () => undefined,
  checkpointCommittedVersion: async () => undefined,
  captureAfterMutation: async () => 'test-script-tag',
  getEvidence: (workerName) => ({ workerName, state: 'owned', tag: 'test-script-tag' }),
};
const MIGRATIONS_TOML =
  '[[migrations]]\ntag = "v1"\nnew_sqlite_classes = [\n  "SessionStore",\n]\n';
/** The immediate Durable Object code update a retained ar-lib-core configuration must carry. */
const IMMEDIATE_CODE_UPDATE_TOML =
  '\n[env.test.durable_objects.code_update_strategy]\nmode = "immediate"\n';
const COMPONENTS = ['ar-lib-core', 'ar-token'] as const;
type DeployComponent = Parameters<typeof deployAllCore>[1][number];
const tempDirs: string[] = [];

/** One Worker that owns Durable Objects (always deployed directly) and one that is staged. */
function createRoot(components: readonly string[] = COMPONENTS): string {
  const dir = mkdtempSync(join(tmpdir(), 'authrim-cf-deploy-test-'));
  tempDirs.push(dir);
  for (const component of components) {
    const packageDir = join(dir, 'packages', component);
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, 'wrangler.toml'),
      `name = "test-${component}"\n\n${
        component === 'ar-lib-core' ? MIGRATIONS_TOML + IMMEDIATE_CODE_UPDATE_TOML : ''
      }`
    );
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({ name: `@authrim/${component}`, version: '1.0.0' })
    );
  }
  // The workspace install hoists Wrangler to the root; cf wants it in the package.
  mkdirSync(join(dir, 'node_modules', 'wrangler'), { recursive: true });
  writeFileSync(
    join(dir, 'node_modules', 'wrangler', 'package.json'),
    JSON.stringify({ name: 'wrangler' })
  );
  return dir;
}

/** The cf documents a generation with the current wrangler.toml files leaves in `.authrim`. */
function writeCfMasters(rootDir: string, components: readonly string[] = COMPONENTS): void {
  for (const component of components) {
    const master = join(rootDir, '.authrim', 'test', 'wrangler');
    writeFileSync(
      join(master, `${component}.cf.json`),
      JSON.stringify({
        worker: {
          name: `test-${component}`,
          env: { GENERATED: { type: 'text', value: 'g' } },
          // What the conversion of the generated configuration carries for the Durable Object Worker.
          ...(component === 'ar-lib-core'
            ? { unsafe: { metadata: { code_update_strategy: { mode: 'immediate' } } } }
            : {}),
        },
        generatedFrom: {
          wranglerTomlSha256: cfConfigSourceDigest(
            readFileSync(join(master, `${component}.toml`), 'utf8')
          ),
        },
      })
    );
  }
}

function recordWorkerDeployTool(rootDir: string, tool: 'cf' | 'wrangler'): void {
  const path = join(rootDir, '.authrim', 'test', 'lock.json');
  const lock = JSON.parse(readFileSync(path, 'utf8'));
  lock.workerDeploy = { tool, switchedAt: '2026-12-10T00:00:00.000Z' };
  writeFileSync(path, JSON.stringify(lock));
}

interface Call {
  component: string;
  program: string;
  command: string;
  env: Record<string, string | undefined>;
  options: Record<string, unknown>;
  /** The package's cf document when the command ran. */
  document?: { worker: { env: Record<string, unknown> } };
  stagedFiles: string[];
}

function installExecaMock(calls: Call[], behavior: { skipGuard?: boolean } = {}): void {
  const workersApi = createFakeWorkersApi((call) => {
    if (call.op === 'deployments.list') {
      const component = call.workerName.replace(/^test-/u, '');
      return workersApiResult({
        deployments: [
          {
            id: `baseline-${component}`,
            versions: [{ version_id: `old-${component}`, percentage: 100 }],
          },
        ],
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
    const component = basename(cwd);
    const isCf = args[0] === CF_ENTRY;
    const words = isCf ? args.slice(1) : args.slice(2);
    const documentPath = join(cwd, 'cloudflare.test.json');
    calls.push({
      component,
      program: isCf ? 'cf' : `${program} ${args.slice(0, 2).join(' ')}`,
      command: words.join(' '),
      env: { ...options.env },
      options: { ...options },
      document: existsSync(documentPath)
        ? JSON.parse(readFileSync(documentPath, 'utf8'))
        : undefined,
      stagedFiles: ['cloudflare.config.ts', 'wrangler.config.ts', 'node_modules/wrangler'].filter(
        (file) => existsSync(join(cwd, file))
      ),
    });
    // The build guard of a real cf build consumes the ticket exactly once.
    const ticket = options.env?.AUTHRIM_MANAGED_DEPLOY_TICKET;
    if (ticket && !behavior.skipGuard) {
      writeFileSync(join(dirname(ticket), 'consumed'), 'x', { flag: 'wx' });
    }
    const output = options.env?.WRANGLER_OUTPUT_FILE_DIRECTORY;
    if (output) {
      const versionUpload = words.includes('versions');
      writeFileSync(
        join(output, 'wrangler-output.ndjson'),
        `${JSON.stringify({
          type: versionUpload ? 'version-upload' : 'deploy',
          version_id: `${versionUpload ? 'new' : 'direct'}-${component}`,
        })}\n`
      );
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  }) as never);
}

async function deployAll(
  rootDir: string,
  overrides: Partial<DeployOptions> = {},
  prepare: (rootDir: string) => void = (dir) => {
    writeCfMasters(dir);
    recordWorkerDeployTool(dir, 'cf');
  },
  components: readonly DeployComponent[] = COMPONENTS
) {
  await writeDeploymentArchiveFixture(rootDir, 'test');
  prepare(rootDir);
  const ownershipLock = await acquireDeployConfigLock({
    baseDir: rootDir,
    env: 'test',
    operation: 'test-cf-deploy',
  });
  try {
    return await deployAllCore(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'staged',
        existingComponents: ['ar-control', 'ar-lib-core', 'ar-token'],
        lookupHmacSlots: ['A'],
        listWorkerSecretNames: async (component) =>
          new Set(getSecretNamesForWorker(component, { logArchive: true })),
        deployConfigLockProof: ownershipLock.proof,
        readAvailableDiskBytes: async () => 2 * 1024 * 1024 * 1024,
        workerScriptOwnership: ownership,
        readWorkerMigrationState: async () => ({ exists: true, migrationTag: 'v1' }),
        maxRetries: 1,
        retryDelayMs: 1,
        ...overrides,
      },
      [...components]
    );
  } finally {
    await ownershipLock.release();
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

describe('deploying the core Workers of an environment switched to cf', () => {
  it('runs every upload and trigger command through cf, each with its own build ticket', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls);

    const summary = await deployAll(rootDir);

    expect(summary.results.map((result) => [result.component, result.error])).toEqual([
      ['ar-lib-core', undefined],
      ['ar-token', undefined],
    ]);
    expect(calls.map((call) => `${call.program} | ${call.component} | ${call.command}`)).toEqual([
      // The Worker that owns the Durable Object classes goes first: a script cf deployed keeps
      // no migration tag that could show its classes are already there.
      'cf | ar-lib-core | deploy --mode test --provision=false',
      'cf | ar-token | workers versions create --mode test',
      'cf | ar-token | workers triggers deploy --mode test --dry-run',
      'cf | ar-token | workers triggers deploy --mode test',
    ]);
    const tickets = new Set<string | undefined>();
    for (const call of calls) {
      expect(call.env).toMatchObject({
        CF_DELEGATION: '1',
        AUTHRIM_MANAGED_DEPLOY_COMPONENT: call.component,
        AUTHRIM_MANAGED_DEPLOY_ENVIRONMENT: 'test',
        AUTHRIM_MANAGED_DEPLOY_WORKER_NAME: `test-${call.component}`,
        // What Wrangler reports to the guard for any cf build.
        AUTHRIM_MANAGED_DEPLOY_WRANGLER_COMMAND: 'deploy',
      });
      expect(call.options).toMatchObject({ extendEnv: false, stdin: 'ignore', reject: true });
      expect(call.stagedFiles).toEqual([
        'cloudflare.config.ts',
        'wrangler.config.ts',
        'node_modules/wrangler',
      ]);
      expect(call.document?.worker.env).toEqual({ GENERATED: { type: 'text', value: 'g' } });
      tickets.add(call.env.AUTHRIM_MANAGED_DEPLOY_TICKET);
    }
    expect(tickets.size).toBe(calls.length);
    expect(tickets.has(undefined)).toBe(false);
    expect(summary.results.map((result) => result.cloudflareVersionId)).toEqual([
      'direct-ar-lib-core',
      'new-ar-token',
    ]);
  });

  it('uploads a version with Wrangler when cf refuses a Worker last updated through the API', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls);
    const record = vi.mocked(execa).getMockImplementation()!;
    vi.mocked(execa).mockImplementation((async (...args: Parameters<typeof record>) => {
      const words = args[1] as string[];
      if (words[0] === CF_ENTRY && words.includes('versions')) {
        // Recorded like any other call, then refused the way cf does without a terminal.
        await record(...args);
        throw Object.assign(new Error('Command failed with exit code 1'), {
          exitCode: 1,
          stdout:
            'You are about to upload a Worker that was last updated via the script API.\n' +
            'Aborting the upload operation because of conflicts.',
          stderr: '',
        });
      }
      return record(...args);
    }) as never);
    // Set after the mock's own stubs: a name inherited from the caller's shell.
    vi.stubEnv('WRANGLER_CI_OVERRIDE_NAME', 'someone-elses-worker');
    const progress: string[] = [];

    const summary = await deployAll(rootDir, { onProgress: (line) => progress.push(line) });

    expect(summary.results.map((result) => [result.component, result.error])).toEqual([
      ['ar-lib-core', undefined],
      ['ar-token', undefined],
    ]);
    const tokenCalls = calls
      .filter((call) => call.component === 'ar-token')
      .map((call) => `${call.program} | ${call.command.split(' ').slice(0, 3).join(' ')}`);
    expect(tokenCalls.slice(0, 2)).toEqual([
      'cf | workers versions create',
      'pnpm exec wrangler | versions upload --minify',
    ]);
    // Wrangler must upload to the Worker that was checked, whatever the caller's shell names.
    const fallback = calls.find((call) => call.program === 'pnpm exec wrangler')!;
    expect('WRANGLER_CI_OVERRIDE_NAME' in fallback.env).toBe(true);
    expect(fallback.env.WRANGLER_CI_OVERRIDE_NAME).toBeUndefined();
    // Only the refused upload changes tool: the triggers still go through cf.
    expect(tokenCalls.slice(2)).toEqual([
      'cf | workers triggers deploy',
      'cf | workers triggers deploy',
    ]);
    expect(progress.some((line) => line.includes('uploading this version with Wrangler'))).toBe(
      true
    );
  });

  it('does not fall back to Wrangler for another cf failure', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls);
    const record = vi.mocked(execa).getMockImplementation()!;
    vi.mocked(execa).mockImplementation((async (...args: Parameters<typeof record>) => {
      const words = args[1] as string[];
      if (words[0] === CF_ENTRY && words.includes('versions')) {
        await record(...args);
        throw Object.assign(new Error('Command failed with exit code 1'), {
          exitCode: 1,
          stdout: 'Build failed',
          stderr: '',
        });
      }
      return record(...args);
    }) as never);

    const summary = await deployAll(rootDir);

    expect(summary.results.find((result) => result.component === 'ar-token')?.success).toBe(false);
    expect(calls.some((call) => call.program === 'pnpm exec wrangler')).toBe(false);
  });

  it('keeps deploying with Wrangler when the lock records nothing', async () => {
    const rootDir = createRoot();
    // Left by a cf deployment of another environment from the same checkout: Wrangler refuses
    // a package that holds a Build Output.
    const leftOutputs = COMPONENTS.map((component) =>
      join(rootDir, 'packages', component, '.cloudflare', 'output')
    );
    for (const output of leftOutputs) mkdirSync(join(output, 'v1'), { recursive: true });
    const calls: Call[] = [];
    const outputsSeen: boolean[] = [];
    installExecaMock(calls);
    const record = vi.mocked(execa).getMockImplementation()!;
    vi.mocked(execa).mockImplementation(((...args: Parameters<typeof record>) => {
      const cwd = String((args[2] as { cwd?: unknown } | undefined)?.cwd);
      outputsSeen.push(existsSync(join(cwd, '.cloudflare', 'output')));
      return record(...args);
    }) as never);

    const summary = await deployAll(rootDir, {}, () => undefined);

    expect(summary.failedCount).toBe(0);
    expect(new Set(calls.map((call) => call.program))).toEqual(new Set(['pnpm exec wrangler']));
    expect(outputsSeen.length).toBeGreaterThan(0);
    expect(outputsSeen.every((seen) => !seen)).toBe(true);
    expect(calls.some((call) => call.command.startsWith('versions upload --minify'))).toBe(true);
    for (const component of COMPONENTS) {
      expect(existsSync(join(rootDir, 'packages', component, 'cloudflare.config.ts'))).toBe(false);
    }
  });

  it('writes the variables this deployment overrides into the document cf reads', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls);

    const summary = await deployAll(rootDir, {
      varsByComponent: { 'ar-token': { GENERATED: 'replaced', EXTRA: 'x' } },
    });

    expect(summary.failedCount).toBe(0);
    const upload = calls.find((call) => call.command.startsWith('workers versions create'));
    expect(upload?.document?.worker.env).toEqual({
      GENERATED: { type: 'text', value: 'replaced' },
      EXTRA: { type: 'text', value: 'x' },
    });
    expect(upload?.command).not.toContain('--var');
    const direct = calls.find((call) => call.command.startsWith('deploy'));
    expect(direct?.document?.worker.env).toEqual({ GENERATED: { type: 'text', value: 'g' } });
  });

  it('stops before the first Worker when one of them has no usable cf document', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls);

    await expect(
      deployAll(rootDir, {}, (dir) => {
        writeCfMasters(dir, ['ar-lib-core']);
        recordWorkerDeployTool(dir, 'cf');
      })
    ).rejects.toThrow('cf_worker_deploy_not_ready:cf_worker_config_missing:ar-token');
    expect(calls).toEqual([]);
  });

  it('refuses a document converted with an older wrangler.toml', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls);

    await expect(
      deployAll(rootDir, {}, (dir) => {
        writeCfMasters(dir);
        recordWorkerDeployTool(dir, 'cf');
        const master = join(dir, '.authrim', 'test', 'wrangler', 'ar-token.toml');
        const changed = `${readFileSync(master, 'utf8')}\n# regenerated\n`;
        writeFileSync(master, changed);
        writeFileSync(join(dir, 'packages', 'ar-token', 'wrangler.toml'), changed);
      })
    ).rejects.toThrow('cf_worker_deploy_not_ready:cf_worker_config_stale:ar-token');
    expect(calls).toEqual([]);
  });

  it('fails a Worker whose build did not pass the managed-deploy guard', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls, { skipGuard: true });

    const summary = await deployAll(rootDir);

    // The command returned, so the Worker may be live, but nothing shows the guard checked the
    // build: the deployment is reported as unverifiable and the run stops there.
    expect(summary.results[0]).toMatchObject({
      component: 'ar-lib-core',
      success: false,
      error: 'Direct deployment state became unverifiable for test-ar-lib-core',
    });
    expect(calls.map((call) => call.command)).toEqual(['deploy --mode test --provision=false']);
  });

  it('refuses another configuration file, which cf cannot be given', async () => {
    const rootDir = createRoot();
    const calls: Call[] = [];
    installExecaMock(calls);
    for (const component of COMPONENTS) {
      writeFileSync(
        join(rootDir, 'packages', component, 'wrangler.bootstrap.toml'),
        readFileSync(join(rootDir, 'packages', component, 'wrangler.toml'), 'utf8')
      );
    }

    const summary = await deployAll(rootDir, {
      configFile: 'wrangler.bootstrap.toml',
      deploymentStrategy: 'direct',
    });

    expect(summary.successCount).toBe(0);
    expect(summary.results[0]?.error).toContain('cf_worker_deploy_config_file_unsupported');
    expect(calls).toEqual([]);
  });

  describe('a first deployment', () => {
    const FULL =
      'name = "test-ar-control"\n\n[[services]]\nbinding = "SMOKE_AR_AUTH"\nservice = "test-ar-auth"\n';
    const BOOTSTRAP = 'name = "test-ar-control"\n';
    const SECRETS = {
      RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
      TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
      SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
    };

    function createControlRoot(): string {
      const rootDir = createRoot(['ar-control']);
      const packageDir = join(rootDir, 'packages', 'ar-control');
      writeFileSync(join(packageDir, 'wrangler.toml'), FULL);
      writeFileSync(join(packageDir, 'wrangler.bootstrap.toml'), BOOTSTRAP);
      return rootDir;
    }

    /** What generating the bootstrap configuration leaves beside the master files. */
    function writeBootstrapMaster(rootDir: string, digestOf = BOOTSTRAP): void {
      writeFileSync(
        join(rootDir, '.authrim', 'test', 'wrangler', 'ar-control.bootstrap.cf.json'),
        JSON.stringify({
          worker: {
            name: 'test-ar-control',
            env: { BOOTSTRAP: { type: 'text', value: 'b' } },
          },
          generatedFrom: { wranglerTomlSha256: cfConfigSourceDigest(digestOf) },
        })
      );
    }

    const deployControl = (rootDir: string, prepare: (dir: string) => void) =>
      deployAll(
        rootDir,
        {
          deploymentStrategy: 'direct',
          existingComponents: [],
          automaticProvisioning: false,
          deferInitialControlSmokeBindingRestore: true,
          secrets: SECRETS,
        },
        (dir) => {
          writeCfMasters(dir, ['ar-control']);
          recordWorkerDeployTool(dir, 'cf');
          prepare(dir);
        },
        ['ar-control']
      );

    it('uploads the bootstrap configuration with cf', async () => {
      const rootDir = createControlRoot();
      const calls: Call[] = [];
      installExecaMock(calls);

      const summary = await deployControl(rootDir, writeBootstrapMaster);

      expect(summary.results.map((result) => [result.component, result.error])).toEqual([
        ['ar-control', undefined],
      ]);
      // The Worker does not exist yet, so its secrets go in with the upload.
      expect(calls.map((call) => `${call.program} | ${call.command}`)).toEqual([
        expect.stringMatching(
          /^cf \| deploy --mode test --provision=false --secrets-file \S+secrets\.json$/u
        ),
      ]);
      // The bootstrap document, not the full one whose bindings have no target yet.
      expect(calls[0]?.document?.worker.env).toEqual({ BOOTSTRAP: { type: 'text', value: 'b' } });
    });

    it('uploads a Worker from its bootstrap settings, then again from its full ones', async () => {
      // Deploying Management brings the Workers that call it along.
      const selected = [
        'ar-auth',
        'ar-management',
        'ar-plugin-runner',
        'ar-bridge',
        'ar-vc',
      ] as const;
      const rootDir = createRoot(selected);
      const authDir = join(rootDir, 'packages', 'ar-auth');
      writeFileSync(
        join(authDir, 'wrangler.toml'),
        'name = "test-ar-auth"\n\n[[services]]\nbinding = "ACCOUNT_PROVISIONER"\nservice = "test-ar-management"\n'
      );
      writeFileSync(join(authDir, 'wrangler.bootstrap.toml'), 'name = "test-ar-auth"\n');
      const calls: Call[] = [];
      installExecaMock(calls);

      const summary = await deployAll(
        rootDir,
        {
          deploymentStrategy: 'direct',
          existingComponents: ['ar-control', 'ar-lib-core'],
          // Neither Worker exists yet, so the secrets they require go in with their upload.
          secrets: {
            OBJECT_ENCRYPTION_ROOT_KEY: 'c'.repeat(64),
            LOG_ARCHIVE_CONTENT_HMAC_KEY: 'd'.repeat(64),
            LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
              schema_version: 1,
              current_version: 1,
              roots: { '1': 'c'.repeat(64) },
            }),
            LOG_ARCHIVE_CATALOG_READ_TOKEN: 'fixture-read-token',
            LOG_ARCHIVE_CATALOG_WRITE_TOKEN: 'fixture-write-token',
          },
        },
        (dir) => {
          writeCfMasters(dir, selected);
          recordWorkerDeployTool(dir, 'cf');
          writeFileSync(
            join(dir, '.authrim', 'test', 'wrangler', 'ar-auth.bootstrap.cf.json'),
            JSON.stringify({
              worker: { name: 'test-ar-auth', env: { BOOTSTRAP: { type: 'text', value: 'b' } } },
              generatedFrom: {
                // The archive fixture adds its variables to the file, as a generation would.
                wranglerTomlSha256: cfConfigSourceDigest(
                  readFileSync(join(authDir, 'wrangler.bootstrap.toml'), 'utf8')
                ),
              },
            })
          );
        },
        selected
      );

      expect(summary.results.filter((result) => result.error !== undefined)).toEqual([]);
      // Every cf command of a Worker reads the one `cloudflare.test.json` of its package, so
      // which settings it holds when the command runs is what decides the upload.
      const uploads = calls
        .filter(
          (call) =>
            call.command.startsWith('deploy ') &&
            (call.component === 'ar-auth' || call.component === 'ar-management')
        )
        .map(
          (call) => `${call.component}: ${Object.keys(call.document?.worker.env ?? {}).join(',')}`
        );
      expect(uploads).toEqual([
        'ar-auth: BOOTSTRAP',
        'ar-management: GENERATED',
        'ar-auth: GENERATED',
      ]);
      expect(calls.every((call) => call.program === 'cf')).toBe(true);
    });

    it('stops before the first upload when the bootstrap configuration has no cf form', async () => {
      const rootDir = createControlRoot();
      const calls: Call[] = [];
      installExecaMock(calls);

      await expect(deployControl(rootDir, () => undefined)).rejects.toThrow(
        'cf_worker_deploy_not_ready:cf_worker_config_missing:ar-control:bootstrap'
      );
      expect(calls).toEqual([]);
    });

    it('stops when the cf form was made from another bootstrap configuration', async () => {
      const rootDir = createControlRoot();
      const calls: Call[] = [];
      installExecaMock(calls);

      await expect(
        deployControl(rootDir, (dir) => writeBootstrapMaster(dir, `${BOOTSTRAP}# older\n`))
      ).rejects.toThrow('cf_worker_deploy_not_ready:cf_worker_config_stale:ar-control:bootstrap');
      expect(calls).toEqual([]);
    });
  });
});
