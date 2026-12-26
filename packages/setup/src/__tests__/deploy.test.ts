import { writeDeploymentArchiveFixture } from './fixtures/log-archive.js';
import {
  createFakeWorkersApi,
  TEST_ACCOUNT_ID,
  workerNotFound,
  workersApiError,
  workersApiResult,
  type FakeWorkersApi,
} from './fixtures/cloudflare-workers-api.js';
import { textResponse } from './fixtures/cloudflare-d1-api.js';
import { LOG_ARCHIVE_PRODUCER_COMPONENTS } from '../core/log-archive-config.js';
import { getSecretNamesForWorker } from '../core/secrets.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execa } from 'execa';
import {
  buildApiPackages,
  buildUiWorkerBuildEnv,
  assertLoginUiBuildClientId,
  cleanupLegacyStaticSecrets,
  deployAll as deployAllCore,
  deployAllPhaseName,
  deployUiWorkerComponent as deployUiWorkerComponentCore,
  deployUiWorkerBindingTargets as deployUiWorkerBindingTargetsCore,
  deployWorker as deployWorkerCore,
  deployWorkerGradually as deployWorkerGraduallyCore,
  findNodeEngineMismatches,
  hasBlockingDeploymentFailures,
  isLocalDiskExhaustionError,
  listDeployedWorkerSecretNames,
  loadDeploySecretsFromKeys,
  nodeVersionSatisfiesEngine,
  reconcileWorkerCronTriggers,
  resolveExistingWorkerComponents,
  resolveWorkerDeploymentScope,
  resolveMissingUiWorkerBindingTargets,
  updateLockWithDeployments,
  type DeployOptions,
  type WorkerDeploymentLeaseCoordinator,
} from '../core/deploy.js';
import type { WorkerScriptOwnershipGuard } from '../core/worker-script-ownership.js';
import { CORE_WORKER_COMPONENTS, type WorkerComponent } from '../core/naming.js';
import type { SetupWorkerDeploymentLease } from '../core/worker-deployment-lease.js';
import {
  acquireDeployConfigLock,
  AuthrimLockSchema,
  type DeployConfigLock,
  type DeployConfigLockProof,
} from '../core/lock.js';

vi.mock('execa', () => ({
  execa: vi.fn(),
}));

const tempDirs: string[] = [];
const TEST_CLOUDFLARE_VERSION_ID = '77777777-7777-4777-8777-777777777777';
const TEST_CLOUDFLARE_SCRIPT_TAG = 'test-worker-script-immutable-tag';
const testWorkerScriptOwnership: WorkerScriptOwnershipGuard = {
  assertBeforeMutation: async () => undefined,
  checkpointCommittedVersion: async () => undefined,
  captureAfterMutation: async () => TEST_CLOUDFLARE_SCRIPT_TAG,
  getEvidence: (workerName) => ({
    workerName,
    state: 'owned',
    tag: TEST_CLOUDFLARE_SCRIPT_TAG,
  }),
};

async function withArchiveFixture<T>(
  options: DeployOptions,
  targets: readonly WorkerComponent[],
  operation: (prepared: DeployOptions) => Promise<T>
): Promise<T> {
  const producers = targets.filter(
    (component) =>
      LOG_ARCHIVE_PRODUCER_COMPONENTS.includes(component) &&
      existsSync(join(options.rootDir, 'packages', component, 'wrangler.toml'))
  );
  if (!/^[a-z][a-z0-9-]{0,31}$/u.test(options.env) || producers.length === 0)
    return operation(options);
  await writeDeploymentArchiveFixture(options.rootDir, options.env);
  const ownership =
    options.deployConfigLockProof || options.dryRun
      ? undefined
      : await acquireDeployConfigLock({
          baseDir: options.rootDir,
          env: options.env,
          operation: 'test-new-archive-deploy',
        });
  try {
    const result = await operation({
      readAvailableDiskBytes: async () => 2 * 1024 * 1024 * 1024,
      deploymentStrategy: 'direct',
      ...(!options.listWorkerSecretNames ? { lookupHmacSlots: ['A'] as const } : {}),
      listWorkerSecretNames: async (component) =>
        new Set(getSecretNamesForWorker(component, { logArchive: true })),
      ...options,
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
        ...options.secrets,
      },
      existingComponents: options.existingComponents
        ? [
            ...new Set([
              ...options.existingComponents,
              ...(targets.includes('ar-control') ? [] : ['ar-control' as const]),
            ]),
          ]
        : [...CORE_WORKER_COMPONENTS],
      deployConfigLockProof: options.deployConfigLockProof ?? ownership?.proof,
      workerScriptOwnership: options.workerScriptOwnership ?? testWorkerScriptOwnership,
    });
    return result;
  } finally {
    await ownership?.release();
  }
}

const deployWorker = (
  ...[component, options]: Parameters<typeof deployWorkerCore>
): ReturnType<typeof deployWorkerCore> =>
  withArchiveFixture(options, [component], (prepared) =>
    deployWorkerCore(component, {
      ...prepared,
      workerScriptOwnership: prepared.workerScriptOwnership ?? testWorkerScriptOwnership,
    })
  );

const deployWorkerGradually = (
  ...[component, options, gradual]: Parameters<typeof deployWorkerGraduallyCore>
): ReturnType<typeof deployWorkerGraduallyCore> =>
  withArchiveFixture(options, [component], (prepared) =>
    deployWorkerGraduallyCore(
      component,
      {
        ...prepared,
        workerScriptOwnership: prepared.workerScriptOwnership ?? testWorkerScriptOwnership,
      },
      gradual
    )
  );

const deployAll = (
  ...[options, components]: Parameters<typeof deployAllCore>
): ReturnType<typeof deployAllCore> =>
  withArchiveFixture(options, components ?? CORE_WORKER_COMPONENTS, (prepared) =>
    deployAllCore(
      {
        ...prepared,
        workerScriptOwnership: prepared.workerScriptOwnership ?? testWorkerScriptOwnership,
      },
      components
    )
  );

const deployUiWorkerComponent = (
  ...[component, options]: Parameters<typeof deployUiWorkerComponentCore>
): ReturnType<typeof deployUiWorkerComponentCore> =>
  deployUiWorkerComponentCore(component, {
    readAvailableDiskBytes: async () => 2 * 1024 * 1024 * 1024,
    ...options,
    workerScriptOwnership: testWorkerScriptOwnership,
  });

const deployUiWorkerBindingTargets = (
  ...[options, targets]: Parameters<typeof deployUiWorkerBindingTargetsCore>
): ReturnType<typeof deployUiWorkerBindingTargetsCore> =>
  deployUiWorkerBindingTargetsCore(
    {
      readAvailableDiskBytes: async () => 2 * 1024 * 1024 * 1024,
      ...options,
      workerScriptOwnership: testWorkerScriptOwnership,
    },
    targets
  );

function createTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'authrim-deploy-test-'));
  tempDirs.push(dir);
  return dir;
}

/** The immediate Durable Object code update a retained ar-lib-core configuration must carry. */
const IMMEDIATE_CODE_UPDATE_TOML =
  '\n[env.test.durable_objects.code_update_strategy]\nmode = "immediate"\n';

function createWorkerPackage(rootDir: string, component: string, version: string): void {
  const packageDir = join(rootDir, 'packages', component);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, 'wrangler.toml'),
    `name = "test-${component}"\n${component === 'ar-lib-core' ? IMMEDIATE_CODE_UPDATE_TOML : ''}`
  );
  writeFileSync(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: `@authrim/${component}`,
      version,
    })
  );
}

function createWorkerPackageWithCrons(
  rootDir: string,
  component: string,
  version: string,
  crons: readonly string[]
): void {
  createWorkerPackage(rootDir, component, version);
  writeFileSync(
    join(rootDir, 'packages', component, 'wrangler.toml'),
    [
      `name = "test-${component}"`,
      '',
      '[env.test]',
      `name = "test-${component}"`,
      '',
      '[env.test.triggers]',
      `crons = [${crons.map((cron) => JSON.stringify(cron)).join(', ')}]`,
      '',
    ].join('\n')
  );
}

function createManagedWorkerPackage(
  rootDir: string,
  component: string,
  version: string,
  databaseId = '11111111-1111-4111-8111-111111111111'
): void {
  createWorkerPackage(rootDir, component, version);
  writeFileSync(
    join(rootDir, 'packages', component, 'wrangler.toml'),
    [
      'main = "src/index.ts"',
      'compatibility_date = "2026-08-30"',
      '',
      '[build]',
      'command = "node ../../scripts/guard-managed-worker-deploy.mjs"',
      '',
      '[env.test]',
      `name = "test-${component}"`,
      '',
      '[[env.test.d1_databases]]',
      'binding = "DB"',
      'database_name = "test-core"',
      `database_id = "${databaseId}"`,
      '',
    ].join('\n') + (component === 'ar-lib-core' ? IMMEDIATE_CODE_UPDATE_TOML : '')
  );
}

function consumeManagedDeployTicket(options: { env?: Record<string, string> } | undefined): void {
  const ticketPath = options?.env?.AUTHRIM_MANAGED_DEPLOY_TICKET;
  if (ticketPath) {
    writeFileSync(join(dirname(ticketPath), 'consumed'), 'used', { mode: 0o600 });
  }
}

function createUiPackage(rootDir: string, component: string): void {
  const packageDir = join(rootDir, 'packages', component);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: `@authrim/${component}`,
      version: '1.0.0',
      scripts: { build: 'echo build' },
    })
  );
}

async function acquireManagedDeployProof(rootDir: string, env = 'test'): Promise<DeployConfigLock> {
  await writeDeploymentArchiveFixture(rootDir, env);
  mkdirSync(join(rootDir, '.authrim', env), { recursive: true });
  return acquireDeployConfigLock({ baseDir: rootDir, env, operation: 'deploy-test' });
}

/** A version of a Worker that forwards to ar-bridge, with or without its binding's props. */
function versionOfCaller(id: string | undefined, marked: boolean) {
  return workersApiResult({
    id,
    resources: {
      bindings: marked
        ? [{ type: 'plain_text', name: 'EXTERNAL_IDP_CALLER_PROPS', text: 'v1' }]
        : [],
    },
  });
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function successfulCommandResult(): Awaited<ReturnType<typeof execa>> {
  return {
    exitCode: 0,
    stdout: JSON.stringify({ type: 'deploy', version_id: TEST_CLOUDFLARE_VERSION_ID }),
    stderr: '',
  } as Awaited<ReturnType<typeof execa>>;
}

function commandError(message: string): Error & { stderr: string; exitCode: number } {
  return Object.assign(new Error(message), {
    stderr: message,
    exitCode: 1,
  });
}

/** The `<version-id>@<percentage>%` specs of a deployment-create request. */
function trafficSpecsOf(call: { body?: unknown }): string[] {
  const versions = (call.body as { versions?: Array<{ version_id: string; percentage: number }> })
    .versions;
  return (versions ?? []).map((version) => `${version.version_id}@${version.percentage}%`);
}

function expectOptimizedWorkerUpload(args: readonly string[]): void {
  expect(args.filter((argument) => argument === '--minify')).toHaveLength(1);
  expect(args.filter((argument) => argument === '--upload-source-maps')).toHaveLength(1);
}

function fakeDeploymentLeaseCoordinator(calls: string[]): WorkerDeploymentLeaseCoordinator {
  const nextLease = (
    lease: SetupWorkerDeploymentLease,
    changes: Partial<SetupWorkerDeploymentLease> = {}
  ): SetupWorkerDeploymentLease => ({ ...lease, ...changes });
  return {
    acquire: async ({ workerScriptName, expectedSourceVersionId }) => {
      calls.push(`acquire:${workerScriptName}:${expectedSourceVersionId}`);
      return {
        environmentId: 'test',
        workerScriptName,
        operationId: 'op-test-deploy',
        fencingToken: 1,
        leaseExpiresAt: 1_000,
        expectedSourceVersionId,
        mutationStarted: false,
      };
    },
    renew: async (lease) => {
      calls.push(`renew:${lease.workerScriptName}:${lease.fencingToken}`);
      return nextLease(lease, { fencingToken: lease.fencingToken + 1 });
    },
    assertCurrent: async (lease) => {
      calls.push(`assert:${lease.workerScriptName}:${lease.fencingToken}`);
    },
    markMutationStarted: async (lease, deploymentId) => {
      calls.push(`start:${lease.workerScriptName}:${deploymentId}`);
      return nextLease(lease, { mutationStarted: true });
    },
    release: async (lease) => {
      calls.push(`release:${lease.workerScriptName}:${lease.fencingToken}`);
    },
    complete: async (success, errorCode) => {
      calls.push(`complete:${success}:${errorCode ?? ''}`);
    },
  };
}

let workersApi: FakeWorkersApi;

beforeEach(() => {
  vi.mocked(execa).mockReset();
  vi.mocked(execa).mockResolvedValue(successfulCommandResult());
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', TEST_ACCOUNT_ID);
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
  workersApi = createFakeWorkersApi();
  vi.stubGlobal('fetch', workersApi.fetch);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('buildUiWorkerBuildEnv', () => {
  it('strips leaked PUBLIC_* values and injects the runtime API base URL', () => {
    const result = buildUiWorkerBuildEnv(
      {
        KEEP_ME: '1',
        PUBLIC_API_BASE_URL: 'https://stale.example.com',
        PUBLIC_AUTHRIM_ISSUER: 'https://stale-issuer.example.com',
      },
      {
        apiBaseUrl: 'https://api.example.com',
        preferPackageEnv: false,
      }
    );

    expect(result.KEEP_ME).toBe('1');
    expect(result.PUBLIC_API_BASE_URL).toBe('https://api.example.com');
    expect(result.PUBLIC_AUTHRIM_ISSUER).toBeUndefined();
  });

  it('prefers package-local env files over shell PUBLIC_* variables', () => {
    const result = buildUiWorkerBuildEnv(
      {
        PUBLIC_API_BASE_URL: 'https://shell.example.com',
        PUBLIC_LOGIN_UI_CLIENT_ID: 'client-from-shell',
      },
      {
        apiBaseUrl: 'https://api.example.com',
        preferPackageEnv: true,
      }
    );

    expect(result.PUBLIC_API_BASE_URL).toBeUndefined();
    expect(result.PUBLIC_LOGIN_UI_CLIENT_ID).toBeUndefined();
  });
});

describe('deployAllPhaseName', () => {
  it('names a single-Worker call after that Worker, so update lists ar-control apart', () => {
    expect(deployAllPhaseName({}, ['ar-control'])).toBe('Deploying ar-control');
    expect(deployAllPhaseName({}, ['ar-auth', 'ar-token'])).toBe('Deploying API Workers');
    expect(deployAllPhaseName({})).toBe('Deploying API Workers');
    expect(deployAllPhaseName({ dryRun: true }, ['ar-control'])).toBe(
      'Planning ar-control deployment (dry run)'
    );
    expect(deployAllPhaseName({ dryRun: true })).toBe('Planning Worker deployment (dry run)');
  });
});

describe('hasBlockingDeploymentFailures', () => {
  const successfulState = {
    workerFailedCount: 0,
    migrationsSuccess: true,
    initialTenantSuccess: true,
    initialNotificationProviderSuccess: true,
    initialAdminRolesSuccess: true,
    setupMachineAccessSuccess: true,
    setupMachineAccessCleanupSuccess: true,
    adminUiBffMachineAccessSuccess: true,
    defaultCanonicalCatalogSeedSuccess: true,
    runtimeProfileSeedSuccess: true,
    uiWorkersSuccess: true,
  };

  it('accepts a fully successful deployment', () => {
    expect(hasBlockingDeploymentFailures(successfulState)).toBe(false);
  });

  it('rejects a deployment with any Worker failure', () => {
    expect(
      hasBlockingDeploymentFailures({
        ...successfulState,
        workerFailedCount: 1,
      })
    ).toBe(true);
  });

  it.each([
    'migrationsSuccess',
    'initialTenantSuccess',
    'initialNotificationProviderSuccess',
    'initialAdminRolesSuccess',
    'setupMachineAccessSuccess',
    'setupMachineAccessCleanupSuccess',
    'adminUiBffMachineAccessSuccess',
    'defaultCanonicalCatalogSeedSuccess',
    'runtimeProfileSeedSuccess',
    'uiWorkersSuccess',
  ] as const)('rejects a deployment when %s is false', (key) => {
    expect(
      hasBlockingDeploymentFailures({
        ...successfulState,
        [key]: false,
      })
    ).toBe(true);
  });
});

describe('buildApiPackages', () => {
  it('detects an incompatible Node.js engine before starting the build', async () => {
    const rootDir = createTempRoot();
    const packageDir = join(rootDir, 'packages', 'ar-agent-access');
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(rootDir, 'package.json'),
      JSON.stringify({ name: 'authrim', engines: { node: '>=22.0.0' } })
    );
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({
        name: '@authrim/ar-agent-access',
        engines: { node: '>=99.0.0' },
      })
    );

    const progressMessages: string[] = [];
    const result = await buildApiPackages({
      rootDir,
      components: ['ar-agent-access'],
      onProgress: (message) => progressMessages.push(message),
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('@authrim/ar-agent-access');
    expect(result.error).toContain('>=99.0.0');
    expect(progressMessages).toContain('Checking Node.js version requirements...');
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  it('supports the Node.js engine range syntax used by workspace packages', () => {
    const rootDir = createTempRoot();
    const packageDir = join(rootDir, 'packages', 'ar-agent-access');
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(rootDir, 'package.json'),
      JSON.stringify({ name: 'authrim', engines: { node: '>=22.0.0' } })
    );
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({
        name: '@authrim/ar-agent-access',
        engines: { node: '^22.18.0 || >=24.11.0' },
      })
    );

    expect(nodeVersionSatisfiesEngine('22.17.0', '^22.18.0 || >=24.11.0')).toBe(false);
    expect(nodeVersionSatisfiesEngine('22.23.2', '^22.18.0 || >=24.11.0')).toBe(true);
    expect(nodeVersionSatisfiesEngine('24.11.1', '^22.18.0 || >=24.11.0')).toBe(true);
    expect(findNodeEngineMismatches(rootDir, undefined, '22.17.0')).toEqual([
      { packageName: '@authrim/ar-agent-access', requirement: '^22.18.0 || >=24.11.0' },
    ]);
  });

  it('builds only the requested worker component when components are specified', async () => {
    const rootDir = createTempRoot();
    mkdirSync(join(rootDir, 'node_modules'), { recursive: true });

    const progressMessages: string[] = [];
    const result = await buildApiPackages({
      rootDir,
      components: ['ar-auth'],
      onProgress: (message) => progressMessages.push(message),
      readAvailableDiskBytes: async () => 2 * 1024 * 1024 * 1024,
    });

    expect(result.success).toBe(true);
    expect(progressMessages).toContain('Building ar-auth...');
    expect(vi.mocked(execa)).toHaveBeenCalledWith(
      'pnpm',
      ['exec', 'turbo', 'run', 'build', '--filter=@authrim/ar-auth'],
      expect.objectContaining({ cwd: rootDir })
    );
  });

  it('stops before turbo when local disk space is insufficient', async () => {
    const rootDir = createTempRoot();
    mkdirSync(join(rootDir, 'node_modules'), { recursive: true });

    const result = await buildApiPackages({
      rootDir,
      components: ['ar-auth'],
      readAvailableDiskBytes: async () => 144 * 1024 * 1024,
    });

    expect(result).toMatchObject({
      success: false,
      errorCode: 'insufficient_local_disk_space',
      error: expect.stringContaining('144 MiB available'),
    });
    expect(
      vi
        .mocked(execa)
        .mock.calls.some(([command, args]) => command === 'pnpm' && args.includes('turbo'))
    ).toBe(false);
  });

  it('stops before Worker mutations when the build consumes the remaining disk reserve', async () => {
    const rootDir = createTempRoot();
    mkdirSync(join(rootDir, 'node_modules'), { recursive: true });
    const observations = [2 * 1024 * 1024 * 1024, 144 * 1024 * 1024];

    const result = await buildApiPackages({
      rootDir,
      components: ['ar-auth'],
      readAvailableDiskBytes: async () => observations.shift() ?? 0,
    });

    expect(result).toMatchObject({
      success: false,
      errorCode: 'insufficient_local_disk_space',
      error: expect.stringContaining('Worker deployment'),
    });
    expect(
      vi
        .mocked(execa)
        .mock.calls.some(([command, args]) => command === 'pnpm' && args.includes('turbo'))
    ).toBe(true);
  });
});

describe('isLocalDiskExhaustionError', () => {
  it.each([
    'ENOSPC: write failed',
    'no space left on device',
    'Insufficient local disk space for package build',
    'insufficient_local_disk_space',
  ])('recognizes %s', (message) => {
    expect(isLocalDiskExhaustionError(new Error(message))).toBe(true);
  });

  it('does not classify an ordinary Wrangler failure as disk exhaustion', () => {
    expect(isLocalDiskExhaustionError(new Error('authentication failed'))).toBe(false);
  });
});

describe('deployWorker', () => {
  it('rejects invalid environment names before attempting deployment', async () => {
    const result = await deployWorker('ar-auth', {
      env: 'Prod!',
      rootDir: '/tmp/does-not-matter',
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Invalid environment name');
  });

  it('supports dry runs when the package and wrangler config are present', async () => {
    const rootDir = createTempRoot();
    const packageDir = join(rootDir, 'packages', 'ar-auth');
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, 'wrangler.toml'), 'name = "test-ar-auth"\n');
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({
        name: '@authrim/ar-auth',
        version: '9.9.9',
      })
    );

    const progressMessages: string[] = [];
    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      dryRun: true,
      onProgress: (message) => progressMessages.push(message),
    });

    expect(result.success).toBe(true);
    expect(result.version).toBe('9.9.9');
    expect(progressMessages).toContain('Deploying test-ar-auth...');
    expect(progressMessages).toContain('  [DRY RUN] Would deploy ar-auth with --env test');
  });

  it('requires an issued workspace capability for a managed environment', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    mkdirSync(join(rootDir, '.authrim', 'test'), { recursive: true });

    await expect(
      deployWorkerCore('ar-auth', { env: 'test', rootDir, deploymentStrategy: 'direct' })
    ).rejects.toThrow('managed_worker_deploy_config_lock_proof_required:test');
    expect(execa).not.toHaveBeenCalled();
  });

  it('rejects forged, cross-environment, and cross-workspace capabilities', async () => {
    const rootDir = createTempRoot();
    const otherRootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const fakeProof = {
      assertOwned: vi.fn(async () => undefined),
    } as unknown as DeployConfigLockProof;

    await expect(
      deployWorker('ar-auth', {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        deployConfigLockProof: fakeProof,
      })
    ).rejects.toThrow('deploy_config_lock_proof_invalid');

    const wrongEnvironment = await acquireManagedDeployProof(rootDir, 'scaleout');
    try {
      await expect(
        deployWorker('ar-auth', {
          env: 'test',
          rootDir,
          deploymentStrategy: 'direct',
          deployConfigLockProof: wrongEnvironment.proof,
        })
      ).rejects.toThrow('deploy_config_lock_proof_environment_mismatch');
    } finally {
      await wrongEnvironment.release();
    }

    const wrongWorkspace = await acquireManagedDeployProof(otherRootDir, 'test');
    try {
      await expect(
        deployWorker('ar-auth', {
          env: 'test',
          rootDir,
          deploymentStrategy: 'direct',
          deployConfigLockProof: wrongWorkspace.proof,
        })
      ).rejects.toThrow('deploy_config_lock_proof_workspace_mismatch');
    } finally {
      await wrongWorkspace.release();
    }
    expect(execa).not.toHaveBeenCalled();
  });

  it('rejects released capability before configuration refresh or provider mutation', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    await deployConfigLock.release();

    await expect(
      deployWorker('ar-auth', {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        deployConfigLockProof: deployConfigLock.proof,
      })
    ).rejects.toThrow('deploy_config_lock_proof_released');
    expect(execa).not.toHaveBeenCalled();
  });

  it('revalidates the same capability after generated configuration refresh', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);

    await expect(
      deployWorker('ar-auth', {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        deployConfigLockProof: deployConfigLock.proof,
        beforeWorkerMutations: () => deployConfigLock.release(),
      })
    ).rejects.toThrow('deploy_config_lock_proof_released');
    expect(execa).not.toHaveBeenCalled();
  });

  it('does not allow managed proof enforcement to be downgraded after entry', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    const options: DeployOptions = {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      existingComponents: ['ar-auth'],
      secrets: {
        OBJECT_ENCRYPTION_ROOT_KEY: 'c'.repeat(64),
        LOG_ARCHIVE_CONTENT_HMAC_KEY: 'd'.repeat(64),
        LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
          schema_version: 1,
          current_version: 1,
          roots: { '1': 'c'.repeat(64) },
        }),
      },
      deployConfigLockProof: deployConfigLock.proof,
      workerScriptOwnership: testWorkerScriptOwnership,
      beforeWorkerMutations: async () => {
        options.dryRun = true;
        options.deployConfigLockProof = undefined;
      },
    };

    try {
      await expect(deployWorkerCore('ar-auth', options)).rejects.toThrow(
        'managed_worker_deploy_config_lock_proof_changed:test'
      );
      expect(execa).not.toHaveBeenCalled();
    } finally {
      await deployConfigLock.release();
    }
  });

  it('does not replay when capability ownership is lost after direct deploy returns', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    let deployCalls = 0;
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      if (args.includes('deploy')) {
        deployCalls++;
        await deployConfigLock.release();
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      sleep: async () => undefined,
      deployConfigLockProof: deployConfigLock.proof,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        trafficCommitted: true,
        error: 'Direct deployment state became unverifiable for test-ar-auth',
      })
    );
    expect(deployCalls).toBe(1);
  });

  it('passes only the Worker allow-list through a temporary secrets file and cleans it up', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    let secretFilePath: string | undefined;
    let uploadedSecrets: Record<string, string> | undefined;
    let secretFileMode: number | undefined;

    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = args ?? [];
      const secretsFileIndex = commandArgs.indexOf('--secrets-file');
      expect(secretsFileIndex).toBeGreaterThan(-1);
      secretFilePath = commandArgs[secretsFileIndex + 1];
      uploadedSecrets = JSON.parse(readFileSync(secretFilePath, 'utf-8')) as Record<string, string>;
      secretFileMode = statSync(secretFilePath).mode & 0o777;
      expect(commandArgs).not.toContain('flow-secret');
      expect(commandArgs).not.toContain('logging-secret');
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      secrets: {
        FLOW_RUNTIME_HMAC_SECRET: 'flow-secret',
        PLUGIN_ENCRYPTION_KEY: 'plugin-secret',
        LOGGING_CURSOR_HMAC_SECRET: 'logging-secret',
      },
    });

    expect(result.success).toBe(true);
    expect(uploadedSecrets).toEqual({
      FLOW_RUNTIME_HMAC_SECRET: 'flow-secret',
      OBJECT_ENCRYPTION_ROOT_KEY: 'c'.repeat(64),
      LOG_ARCHIVE_CONTENT_HMAC_KEY: 'd'.repeat(64),
      LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
        schema_version: 1,
        current_version: 1,
        roots: { '1': 'c'.repeat(64) },
      }),
    });
    expect(secretFileMode).toBe(0o600);
    expect(secretFilePath).toBeDefined();
    expect(existsSync(secretFilePath!)).toBe(false);
    expect(vi.mocked(execa)).toHaveBeenCalledWith(
      'pnpm',
      expect.arrayContaining([
        'exec',
        'wrangler',
        'deploy',
        '--minify',
        '--upload-source-maps',
        '--config',
        'wrangler.toml',
        '--env',
        'test',
        '--secrets-file',
      ]),
      expect.objectContaining({ cwd: join(rootDir, 'packages', 'ar-auth') })
    );
  });

  it('records the exact Cloudflare version ID reported by a direct deployment', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const versionId = 'direct-version-1';

    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      if ((args ?? []).includes('deploy')) {
        const outputDirectory = options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY;
        expect(typeof outputDirectory).toBe('string');
        writeFileSync(
          join(String(outputDirectory), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'deploy', version_id: versionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: versionId })
    );
  });

  it('fails closed without replaying an ambiguous Cloudflare 503 deployment', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-25T00:00:00.000Z'));
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const sleep = vi.fn(async () => undefined);
    let deployAttempts = 0;
    vi.mocked(execa).mockImplementation(async (_command, _args) => {
      deployAttempts++;
      throw commandError('503 Service Unavailable');
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      retryDelayMs: 2,
      random: () => 0.5,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        error: 'Direct deployment outcome is ambiguous for test-ar-auth',
      })
    );
    expect(deployAttempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('adopts the active version and retries only triggers after a partial trigger deployment', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-25T00:00:00.000Z'));
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-router', '1.0.0');
    const activeVersionId = 'router-version-after-partial-trigger-failure';
    const sleep = vi.fn(async () => undefined);
    let deployAttempts = 0;
    let triggerAttempts = 0;

    workersApi.handle = (call) =>
      call.op === 'deployments.list'
        ? workersApiResult({
            deployments: [
              {
                id: 'router-deployment-after-trigger-failure',
                versions: [{ version_id: activeVersionId, percentage: 100 }],
              },
            ],
          })
        : undefined;
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('triggers') && commandArgs.includes('deploy')) {
        triggerAttempts++;
        if (triggerAttempts === 1) {
          throw commandError(
            'Some triggers failed to deploy for test-ar-router:\n' +
              '  - A request to the Cloudflare API (/accounts/account/workers/scripts/test-ar-router/domains/records) failed.'
          );
        }
        return successfulCommandResult();
      }
      if (commandArgs.includes('deploy')) {
        deployAttempts++;
        throw commandError(
          'Some triggers failed to deploy for test-ar-router:\n' +
            '  - A request to the Cloudflare API (/accounts/account/workers/scripts/test-ar-router/domains/records) failed.'
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-router', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      retryDelayMs: 2,
      random: () => 0.5,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        cloudflareVersionId: activeVersionId,
      })
    );
    expect(deployAttempts).toBe(1);
    expect(triggerAttempts).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('adopts a freshly uploaded Worker whose post-upload readback said it does not exist', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-discovery', '1.0.0');
    const activeVersionId = 'discovery-version-after-readback-lag';
    const sleep = vi.fn(async () => undefined);
    let deployAttempts = 0;
    let listAttempts = 0;
    let triggerAttempts = 0;
    const notFound =
      '✘ [ERROR] A request to the Cloudflare API (/accounts/account/workers/workers/test-ar-discovery) failed.\n' +
      '\n' +
      '  This Worker does not exist on your account. [code: 10007]\n';

    workersApi.handle = (call) => {
      if (call.op !== 'deployments.list') return undefined;
      listAttempts++;
      // The same propagation lag can hit the deployments read right after the upload.
      if (listAttempts === 1) return workerNotFound();
      return workersApiResult({
        deployments: [
          {
            id: 'discovery-deployment',
            versions: [{ version_id: activeVersionId, percentage: 100 }],
          },
        ],
      });
    };
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('triggers') && commandArgs.includes('deploy')) {
        triggerAttempts++;
        return successfulCommandResult();
      }
      if (commandArgs.includes('deploy')) {
        deployAttempts++;
        throw Object.assign(new Error(notFound), {
          exitCode: 1,
          stderr: notFound,
          stdout:
            'Total Upload: 1628.46 KiB / gzip: 458.50 KiB\nUploaded test-ar-discovery (3.04 sec)\n',
        });
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-discovery', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      retryDelayMs: 2,
      random: () => 0.5,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: activeVersionId })
    );
    expect(deployAttempts).toBe(1);
    expect(listAttempts).toBe(2);
    expect(triggerAttempts).toBe(1);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('waits out a not-yet-visible Worker when the trigger retry itself reports it missing', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-discovery', '1.0.0');
    const activeVersionId = 'discovery-version-after-trigger-lag';
    const sleep = vi.fn(async () => undefined);
    let deployAttempts = 0;
    let triggerAttempts = 0;
    const notFound = 'This Worker does not exist on your account. [code: 10007]';

    workersApi.handle = (call) =>
      call.op === 'deployments.list'
        ? workersApiResult({
            deployments: [
              {
                id: 'discovery-deployment',
                versions: [{ version_id: activeVersionId, percentage: 100 }],
              },
            ],
          })
        : undefined;
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('triggers') && commandArgs.includes('deploy')) {
        if (commandArgs.includes('--dry-run')) return successfulCommandResult();
        triggerAttempts++;
        if (triggerAttempts === 1) throw commandError(notFound);
        return successfulCommandResult();
      }
      if (commandArgs.includes('deploy')) {
        deployAttempts++;
        throw Object.assign(new Error(notFound), {
          exitCode: 1,
          stderr: notFound,
          stdout: 'Uploaded test-ar-discovery (3.04 sec)\n',
        });
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-discovery', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      retryDelayMs: 2,
      random: () => 0.5,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: activeVersionId })
    );
    expect(deployAttempts).toBe(1);
    expect(triggerAttempts).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('keeps the Uploaded line visible to recovery when the parent lowers WRANGLER_LOG', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-discovery', '1.0.0');
    const previous = process.env.WRANGLER_LOG;
    process.env.WRANGLER_LOG = 'warn';
    try {
      const envs: Array<Record<string, string> | undefined> = [];
      vi.mocked(execa).mockImplementation(async (_command, args, options) => {
        const commandArgs = [...(args ?? [])];
        if (commandArgs.includes('deploy') && !commandArgs.includes('triggers')) {
          envs.push((options as { env?: Record<string, string> } | undefined)?.env);
        }
        return successfulCommandResult();
      });

      const result = await deployWorker('ar-discovery', {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
      });

      expect(result.success).toBe(true);
      expect(envs).toHaveLength(1);
      expect(envs[0]).toEqual(expect.objectContaining({ WRANGLER_LOG: 'log' }));
    } finally {
      if (previous === undefined) delete process.env.WRANGLER_LOG;
      else process.env.WRANGLER_LOG = previous;
    }
  });

  it('waits out an empty deployment list on a freshly uploaded Worker', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-discovery', '1.0.0');
    const activeVersionId = 'discovery-version-after-empty-list';
    const sleep = vi.fn(async () => undefined);
    let listAttempts = 0;
    const notFound = 'This Worker does not exist on your account. [code: 10007]';

    workersApi.handle = (call) => {
      if (call.op !== 'deployments.list') return undefined;
      listAttempts++;
      // The Worker is visible now, but its deployment list has not caught up yet.
      if (listAttempts <= 2) return workersApiResult({ deployments: [] });
      return workersApiResult({
        deployments: [
          {
            id: 'discovery-deployment',
            versions: [{ version_id: activeVersionId, percentage: 100 }],
          },
        ],
      });
    };
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('triggers') && commandArgs.includes('deploy')) {
        return successfulCommandResult();
      }
      if (commandArgs.includes('deploy')) {
        throw Object.assign(new Error(notFound), {
          exitCode: 1,
          stderr: notFound,
          stdout: 'Uploaded test-ar-discovery (3.04 sec)\n',
        });
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-discovery', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 1,
      retryDelayMs: 2,
      random: () => 0.5,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: activeVersionId })
    );
    expect(listAttempts).toBe(3);
    // 1 s then 2 s: the wait is a time budget, not the deployment retry count (1 here).
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000]);
  });

  it('gives up on a freshly uploaded Worker that never becomes visible', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-discovery', '1.0.0');
    const sleep = vi.fn(async () => undefined);
    let deployAttempts = 0;
    const notFound = 'This Worker does not exist on your account. [code: 10007]';

    workersApi.handle = (call) => (call.op === 'deployments.list' ? workerNotFound() : undefined);
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('deploy')) {
        deployAttempts++;
        throw Object.assign(new Error(notFound), {
          exitCode: 1,
          stderr: notFound,
          stdout: 'Uploaded test-ar-discovery (3.04 sec)\n',
        });
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-discovery', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      retryDelayMs: 2,
      random: () => 0.5,
      sleep,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Partial trigger deployment recovery failed');
    // The upload is live, so the Worker upload is never replayed.
    expect(deployAttempts).toBe(1);
    const waited = sleep.mock.calls.reduce((total, [ms]) => total + (ms as number), 0);
    expect(waited).toBeLessThanOrEqual(90_000);
    expect(waited).toBeGreaterThan(60_000);
  });

  it('counts slow reads against the visibility budget, not only the sleeps', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-19T12:00:00.000Z'));
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-discovery', '1.0.0');
    const sleep = vi.fn(async (ms: number) => {
      vi.advanceTimersByTime(ms);
    });
    const notFound = 'This Worker does not exist on your account. [code: 10007]';

    workersApi.handle = (call) => {
      if (call.op !== 'deployments.list') return undefined;
      // Each read of the not-yet-visible Worker takes 20 s of wall-clock time. Move the clock
      // without firing timers, so the request's own timeout does not end the read.
      vi.setSystemTime(Date.now() + 20_000);
      return workerNotFound();
    };
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('deploy')) {
        throw Object.assign(new Error(notFound), {
          exitCode: 1,
          stderr: notFound,
          stdout: 'Uploaded test-ar-discovery (3.04 sec)\n',
        });
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-discovery', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 1,
      retryDelayMs: 1000,
      random: () => 0.5,
      sleep,
    });

    expect(result.success).toBe(false);
    // Reads of 20 s + sleeps of 1, 2, 4 s: the fourth read ends at 87 s, and the next 8 s wait
    // would pass the 90 s budget, so recovery stops there.
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000]);
  });

  it('still fails closed when a Worker is reported missing before any upload', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-discovery', '1.0.0');
    let deployAttempts = 0;
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('deploy')) {
        deployAttempts++;
        throw commandError('This Worker does not exist on your account. [code: 10007]');
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-discovery', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      retryDelayMs: 1,
      sleep: async () => undefined,
    });

    expect(result.success).toBe(false);
    expect(deployAttempts).toBe(1);
  });

  it('checkpoints fresh ownership before retrying triggers after a partial deployment', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-router', '1.0.0');
    const activeVersionId = '11111111-1111-4111-8111-111111111111';
    const events: string[] = [];
    let deployAttempts = 0;
    let triggerAttempts = 0;
    let ownershipState: 'absent' | 'pending' | 'owned' = 'absent';
    const ownership: WorkerScriptOwnershipGuard = {
      assertBeforeMutation: async () => {
        events.push(`assert:${ownershipState}`);
        if (deployAttempts > 0 && ownershipState !== 'owned') {
          throw new Error('worker_script_fresh_name_conflict:test-ar-router');
        }
      },
      checkpointCommittedVersion: async (_workerName, versionId) => {
        expect(versionId).toBe(activeVersionId);
        events.push('checkpoint');
        ownershipState = 'pending';
      },
      captureAfterMutation: async () => {
        events.push('capture');
        ownershipState = 'owned';
        return TEST_CLOUDFLARE_SCRIPT_TAG;
      },
      getEvidence: (workerName) =>
        ownershipState === 'owned'
          ? { workerName, state: 'owned', tag: TEST_CLOUDFLARE_SCRIPT_TAG }
          : { workerName, state: 'absent' },
    };

    workersApi.handle = (call) =>
      call.op === 'deployments.list'
        ? workersApiResult({
            deployments: [
              {
                id: 'router-deployment-after-trigger-failure',
                versions: [{ version_id: activeVersionId, percentage: 100 }],
              },
            ],
          })
        : undefined;
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('triggers') && commandArgs.includes('deploy')) {
        triggerAttempts++;
        return successfulCommandResult();
      }
      if (commandArgs.includes('deploy')) {
        deployAttempts++;
        throw commandError(
          'Some triggers failed to deploy for test-ar-router:\n' +
            '  - A request to the Cloudflare API (/accounts/account/workers/scripts/test-ar-router/domains/records) failed.'
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorkerCore('ar-router', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 1,
      workerScriptOwnership: ownership,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        cloudflareVersionId: activeVersionId,
        cloudflareScriptTag: TEST_CLOUDFLARE_SCRIPT_TAG,
      })
    );
    expect(deployAttempts).toBe(1);
    expect(triggerAttempts).toBe(1);
    expect(events).toEqual([
      'assert:absent',
      'assert:absent',
      'checkpoint',
      'capture',
      'assert:owned',
      'checkpoint',
      'capture',
    ]);
  });

  it('reconciles and retries a transient Wrangler authentication code 10000 failure', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const sleep = vi.fn(async () => undefined);
    let deployAttempts = 0;
    workersApi.handle = (call) => (call.op === 'deployments.list' ? workerNotFound() : undefined);
    vi.mocked(execa).mockImplementation(async () => {
      deployAttempts++;
      if (deployAttempts === 1) {
        throw commandError('Authentication error [code: 10000]');
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      // Keep the synthetic deadline well ahead of wall-clock execution so the assertion does
      // not depend on whether a 1 ms retry window elapsed between the failure and throttle check.
      retryDelayMs: 60_000,
      random: () => 0.5,
      sleep,
    });

    expect(result.success).toBe(true);
    expect(deployAttempts).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('rechecks immutable ownership before a retried provider mutation', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    let deployAttempts = 0;
    let ownershipChecks = 0;
    const racedOwnership: WorkerScriptOwnershipGuard = {
      ...testWorkerScriptOwnership,
      assertBeforeMutation: async () => {
        ownershipChecks++;
        if (ownershipChecks >= 3) {
          throw new Error('worker_script_immutable_tag_mismatch:test-ar-auth:tag-a:tag-b');
        }
      },
    };
    vi.mocked(execa).mockImplementation(async () => {
      deployAttempts++;
      throw commandError('Authentication error [code: 10000]');
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      retryDelayMs: 1,
      sleep: async () => undefined,
      workerScriptOwnership: racedOwnership,
    });

    expect(result).toMatchObject({
      success: false,
      error: 'worker_script_immutable_tag_mismatch:test-ar-auth:tag-a:tag-b',
    });
    expect(deployAttempts).toBe(1);
    expect(ownershipChecks).toBe(3);
  });

  it('journals a fresh direct version before tag readback and can be retried safely', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const checkpointCommittedVersion = vi.fn(async () => undefined);
    const firstOwnership: WorkerScriptOwnershipGuard = {
      ...testWorkerScriptOwnership,
      checkpointCommittedVersion,
      captureAfterMutation: async () => {
        throw new Error(
          'worker_script_identity_readback_timeout:test-ar-auth:temporary inventory outage'
        );
      },
      getEvidence: (workerName) => ({ workerName, state: 'absent' }),
    };

    const first = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      workerScriptOwnership: firstOwnership,
    });
    expect(first).toMatchObject({
      success: false,
      trafficCommitted: true,
      cloudflareVersionId: TEST_CLOUDFLARE_VERSION_ID,
    });
    expect(checkpointCommittedVersion).toHaveBeenCalledWith(
      'test-ar-auth',
      TEST_CLOUDFLARE_VERSION_ID
    );

    const recovered = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      existingComponents: ['ar-auth'],
      workerScriptOwnership: testWorkerScriptOwnership,
    });
    expect(recovered).toMatchObject({
      success: true,
      cloudflareVersionId: TEST_CLOUDFLARE_VERSION_ID,
      cloudflareScriptTag: TEST_CLOUDFLARE_SCRIPT_TAG,
    });
  });

  it('adopts structured direct-deploy output after a lost 503 response without replaying', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    writeFileSync(
      join(rootDir, 'packages', 'ar-auth', 'wrangler.toml'),
      'name = "test-ar-auth"\n\n[[migrations]]\ntag = "v1"\nnew_classes = ["Store"]\n'
    );
    const versionId = '33333333-3333-4333-8333-333333333333';
    let deployAttempts = 0;

    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('deploy') && !commandArgs.includes('deployments')) {
        deployAttempts++;
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'deploy', version_id: versionId })}\n`
        );
        throw commandError('503 Service Unavailable');
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      existingComponents: ['ar-auth'],
      maxRetries: 3,
      sleep: async () => undefined,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        cloudflareVersionId: versionId,
      })
    );
    expect(deployAttempts).toBe(1);
  });

  it('fails closed when a lost direct-deploy response changed remote state without a version ID', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const sleep = vi.fn(async () => undefined);
    let deployAttempts = 0;

    workersApi.handle = (call) =>
      call.op === 'deployments.list'
        ? workersApiResult({
            deployments: [
              {
                id: 'deployment-after-response-loss',
                versions: [{ version_id: 'version-after-response-loss', percentage: 100 }],
              },
            ],
          })
        : undefined;
    vi.mocked(execa).mockImplementation(async () => {
      deployAttempts++;
      throw commandError('503 Service Unavailable');
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      retryDelayMs: 1,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        error: 'Direct deployment outcome is ambiguous for test-ar-auth',
      })
    );
    expect(deployAttempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not replay an existing Durable Object migration deploy when its outcome is unknown', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    writeFileSync(
      join(rootDir, 'packages', 'ar-auth', 'wrangler.toml'),
      'name = "test-ar-auth"\n\n[[migrations]]\ntag = "v1"\nnew_classes = ["Store"]\n'
    );
    const sleep = vi.fn(async () => undefined);
    let deployAttempts = 0;
    vi.mocked(execa).mockImplementation(async () => {
      deployAttempts++;
      throw commandError('503 Service Unavailable');
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'staged',
      existingComponents: ['ar-auth'],
      maxRetries: 3,
      retryDelayMs: 1,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        error: 'Direct deployment outcome is ambiguous for test-ar-auth',
      })
    );
    expect(deployAttempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not replay a leased Durable Object migration after an ambiguous response', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    writeFileSync(
      join(rootDir, 'packages', 'ar-auth', 'wrangler.toml'),
      'name = "test-ar-auth"\n\n[[migrations]]\ntag = "v1"\nnew_classes = ["Store"]\n'
    );
    const sleep = vi.fn(async () => undefined);
    const leaseCalls: string[] = [];
    let deployAttempts = 0;
    let trafficReads = 0;
    workersApi.handle = (call) => {
      if (call.op !== 'deployments.list') return undefined;
      trafficReads++;
      return workersApiResult({
        deployments: [
          {
            id: 'deployment-source',
            versions: [{ version_id: 'version-source', percentage: 100 }],
          },
        ],
      });
    };
    vi.mocked(execa).mockImplementation(async () => {
      deployAttempts++;
      if (deployAttempts === 1) {
        throw commandError('503 Service Unavailable');
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'staged',
      existingComponents: ['ar-auth'],
      deploymentLease: {
        controlDatabaseId: '11111111-1111-1111-1111-111111111111',
        environmentId: 'test',
        actorId: 'setup:test',
        required: true,
        coordinator: fakeDeploymentLeaseCoordinator(leaseCalls),
      },
      maxRetries: 3,
      retryDelayMs: 1,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        error: 'Direct deployment outcome is ambiguous for test-ar-auth',
      })
    );
    expect(deployAttempts).toBe(1);
    expect(trafficReads).toBe(2);
    expect(sleep).not.toHaveBeenCalled();
    expect(leaseCalls).toContain('acquire:test-ar-auth:version-source');
  });

  it('retries traffic promotion while an uploaded Worker version becomes visible', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-26T00:00:00.000Z'));
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const versionId = '22222222-2222-4222-8222-222222222222';
    const sleep = vi.fn(async () => undefined);
    let uploadAttempts = 0;
    let promotionAttempts = 0;

    workersApi.handle = (call) => {
      if (call.op !== 'deployments.create') return undefined;
      promotionAttempts++;
      return promotionAttempts === 1
        ? workersApiError(
            404,
            100146,
            'The requested Worker version could not be found, please check the ID'
          )
        : undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        uploadAttempts++;
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: versionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'staged',
      existingComponents: ['ar-auth'],
      maxRetries: 3,
      retryDelayMs: 2,
      random: () => 0.5,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: versionId })
    );
    expect(uploadAttempts).toBe(1);
    expect(promotionAttempts).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: 'committed, visible at once',
      committed: true,
      staleReads: 0,
      maxRetries: 3,
      failure: '503',
      expectedPromotions: 1,
    },
    {
      name: 'committed, readback lagging',
      committed: true,
      staleReads: 2,
      maxRetries: 3,
      failure: '503',
      expectedPromotions: 1,
    },
    {
      name: 'committed, unreadable 2xx on the only attempt',
      committed: true,
      staleReads: 0,
      maxRetries: 1,
      failure: 'unreadable',
      expectedPromotions: 1,
    },
    {
      name: 'not committed',
      committed: false,
      staleReads: 0,
      maxRetries: 3,
      failure: '503',
      expectedPromotions: 2,
    },
    {
      name: 'not committed, unreadable 2xx',
      committed: false,
      staleReads: 0,
      maxRetries: 3,
      failure: 'unreadable',
      expectedPromotions: 2,
    },
  ])(
    'reads the active traffic before a promotion whose outcome is unknown is resent ($name)',
    async ({ committed, staleReads, maxRetries, failure, expectedPromotions }) => {
      const rootDir = createTempRoot();
      createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
      const versionId = '33333333-3333-4333-8333-333333333333';
      let promotionAttempts = 0;
      let readsAfterPromotion = 0;

      workersApi.handle = (call) => {
        if (call.op === 'deployments.create') {
          promotionAttempts++;
          if (promotionAttempts > 1) return undefined;
          // The first POST commits on Cloudflare (when `committed`) but its response is lost.
          return failure === '503'
            ? workersApiError(503, 10013, 'Service unavailable')
            : textResponse('{"success":tr', 200);
        }
        if (call.op === 'deployments.list') {
          if (promotionAttempts >= 1) readsAfterPromotion++;
          const visible = committed && promotionAttempts >= 1 && readsAfterPromotion > staleReads;
          return workersApiResult({
            deployments: [
              {
                id: 'active',
                versions: [{ version_id: visible ? versionId : 'old-ar-auth', percentage: 100 }],
              },
            ],
          });
        }
        return undefined;
      };
      vi.mocked(execa).mockImplementation(async (_command, args, options) => {
        const commandArgs = [...(args ?? [])];
        if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
          writeFileSync(
            join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
            `${JSON.stringify({ type: 'version-upload', version_id: versionId })}\n`
          );
        }
        return successfulCommandResult();
      });

      const result = await deployWorker('ar-auth', {
        env: 'test',
        rootDir,
        deploymentStrategy: 'staged',
        existingComponents: ['ar-auth'],
        maxRetries,
        retryDelayMs: 0,
        sleep: async () => undefined,
      });

      expect(result).toEqual(
        expect.objectContaining({ success: true, cloudflareVersionId: versionId })
      );
      expect(promotionAttempts).toBe(expectedPromotions);
    }
  );

  it('waits for a rate-limited reconciliation read before confirming a promotion', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const versionId = '44444444-4444-4444-8444-444444444444';
    const sleep = vi.fn(async () => undefined);
    let promotionAttempts = 0;
    let readsAfterPromotion = 0;

    workersApi.handle = (call) => {
      if (call.op === 'deployments.create') {
        promotionAttempts++;
        return workersApiError(503, 10013, 'Service unavailable');
      }
      if (call.op === 'deployments.list') {
        if (promotionAttempts === 0) {
          return workersApiResult({
            deployments: [
              { id: 'old', versions: [{ version_id: 'old-ar-auth', percentage: 100 }] },
            ],
          });
        }
        readsAfterPromotion++;
        if (readsAfterPromotion === 1) {
          return workersApiError(429, 971, 'Please wait and consider throttling', '7');
        }
        return workersApiResult({
          deployments: [{ id: 'new', versions: [{ version_id: versionId, percentage: 100 }] }],
        });
      }
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: versionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'staged',
      existingComponents: ['ar-auth'],
      maxRetries: 3,
      retryDelayMs: 0,
      maxRetryDelayMs: 60_000,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: versionId })
    );
    expect(promotionAttempts).toBe(1);
    expect(readsAfterPromotion).toBe(2);
    const delays = (sleep.mock.calls as unknown as Array<[number]>).map(([delayMs]) => delayMs);
    expect(delays.some((delayMs) => delayMs >= 7_000)).toBe(true);
  });

  it('verifies an uploaded version D1 binding contract before staged promotion', async () => {
    const rootDir = createTempRoot();
    const databaseId = '11111111-1111-4111-8111-111111111111';
    createManagedWorkerPackage(rootDir, 'ar-auth', '1.0.0', databaseId);
    const versionId = '22222222-2222-4222-8222-222222222222';
    const commands: string[][] = [];
    const events: string[] = [];

    workersApi.handle = (call) => {
      commands.push([call.op]);
      if (call.op === 'versions.view') {
        events.push('binding-readback');
        expect(call.versionId).toBe(versionId);
        return workersApiResult({
          id: versionId,
          resources: { bindings: [{ name: 'DB', type: 'd1', id: databaseId }] },
        });
      }
      if (call.op === 'deployments.create') events.push('promote');
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      commands.push(commandArgs);
      if (commandArgs.includes('upload')) {
        events.push('upload');
        consumeManagedDeployTicket(options);
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: versionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'staged',
      existingComponents: ['ar-auth'],
      workerScriptOwnership: {
        ...testWorkerScriptOwnership,
        checkpointCommittedVersion: async () => {
          events.push('checkpoint-version');
        },
        captureAfterMutation: async () => {
          events.push('capture-tag');
          return TEST_CLOUDFLARE_SCRIPT_TAG;
        },
      },
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: versionId })
    );
    const viewIndex = commands.findIndex((args) => args.includes('versions.view'));
    const promoteIndex = commands.findIndex((args) => args.includes('deployments.create'));
    expect(viewIndex).toBeGreaterThan(-1);
    expect(promoteIndex).toBeGreaterThan(viewIndex);
    expect(events.indexOf('checkpoint-version')).toBeLessThan(events.indexOf('capture-tag'));
    expect(events.indexOf('capture-tag')).toBeLessThan(events.indexOf('binding-readback'));
    expect(workersApi.callsOf('versions.view')[0]?.url.pathname).toBe(
      `/client/v4/accounts/${TEST_ACCOUNT_ID}/workers/scripts/test-ar-auth/versions/${versionId}`
    );
  });

  it('retries an empty uploaded-version binding readback before staged promotion', async () => {
    const rootDir = createTempRoot();
    const databaseId = '11111111-1111-4111-8111-111111111111';
    createManagedWorkerPackage(rootDir, 'ar-auth', '1.0.0', databaseId);
    const versionId = '22222222-2222-4222-8222-222222222222';
    let viewAttempts = 0;

    workersApi.handle = (call) => {
      if (call.op !== 'versions.view') return undefined;
      viewAttempts++;
      return workersApiResult(
        viewAttempts === 1
          ? null
          : { id: versionId, resources: { bindings: [{ name: 'DB', type: 'd1', id: databaseId }] } }
      );
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('upload')) {
        consumeManagedDeployTicket(options);
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: versionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'staged',
      existingComponents: ['ar-auth'],
      maxRetries: 2,
      retryDelayMs: 0,
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: versionId })
    );
    expect(viewAttempts).toBe(2);
  });

  it.each([
    { label: 'missing', bindings: [], mismatch: 'DB' },
    {
      label: 'wrong database ID',
      bindings: [{ name: 'DB', type: 'd1', id: '99999999-9999-4999-8999-999999999999' }],
      mismatch: 'DB',
    },
    {
      label: 'unexpected extra',
      bindings: [
        { name: 'DB', type: 'd1', id: '11111111-1111-4111-8111-111111111111' },
        { name: 'EXTRA_DB', type: 'd1', id: '88888888-8888-4888-8888-888888888888' },
      ],
      mismatch: 'EXTRA_DB',
    },
  ])('blocks staged promotion for a $label D1 binding', async ({ bindings, mismatch }) => {
    const rootDir = createTempRoot();
    createManagedWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const versionId = '22222222-2222-4222-8222-222222222222';

    workersApi.handle = (call) =>
      call.op === 'versions.view'
        ? workersApiResult({ id: versionId, resources: { bindings } })
        : undefined;
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('upload')) {
        consumeManagedDeployTicket(options);
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: versionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'staged',
      existingComponents: ['ar-auth'],
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        error: `worker_version_d1_binding_mismatch:${mismatch}`,
      })
    );
    expect(result.trafficCommitted).toBeUndefined();
    expect(workersApi.callsOf('deployments.create')).toHaveLength(0);
  });

  it('reports direct deployment binding mismatch as already traffic-committed', async () => {
    const rootDir = createTempRoot();
    createManagedWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const versionId = '33333333-3333-4333-8333-333333333333';

    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('deploy') && !commandArgs.includes('versions')) {
        consumeManagedDeployTicket(options);
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'deploy', version_id: versionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        trafficCommitted: true,
        cloudflareVersionId: versionId,
        error: 'worker_version_d1_binding_mismatch:DB',
      })
    );
  });

  it('does not retry deterministic Cloudflare 400 failures', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const sleep = vi.fn(async () => undefined);
    vi.mocked(execa).mockRejectedValue(commandError('400 Invalid service binding'));

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'direct',
      maxRetries: 3,
      retryDelayMs: 1,
      sleep,
    });

    expect(result.success).toBe(false);
    expect(vi.mocked(execa)).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('uses direct deploy for Workers that contain Durable Object migrations', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    writeFileSync(
      join(rootDir, 'packages', 'ar-auth', 'wrangler.toml'),
      'name = "test-ar-auth"\n\n[[migrations]]\ntag = "v1"\nnew_classes = ["Store"]\n'
    );

    const result = await deployWorker('ar-auth', {
      env: 'test',
      rootDir,
      deploymentStrategy: 'staged',
      existingComponents: ['ar-auth'],
    });

    expect(result.success).toBe(true);
    const wranglerArgs = vi.mocked(execa).mock.calls[0]?.[1] ?? [];
    expect(wranglerArgs).toContain('deploy');
    expect(wranglerArgs).not.toContain('versions');
  });
});

describe('loadDeploySecretsFromKeys', () => {
  it('loads secrets for missing dependency Workers during a fresh individual deploy', async () => {
    const keysDir = createTempRoot();
    writeFileSync(join(keysDir, 'object_encryption_root_key.txt'), 'core-secret');
    writeFileSync(join(keysDir, 'flow_runtime_hmac_secret.txt'), 'auth-secret');

    await expect(loadDeploySecretsFromKeys(keysDir, ['ar-auth'])).resolves.toMatchObject({
      OBJECT_ENCRYPTION_ROOT_KEY: 'core-secret',
      FLOW_RUNTIME_HMAC_SECRET: 'auth-secret',
    });
  });

  it('loads the same profile-contract secret for Management and VC deployment', async () => {
    const keysDir = createTempRoot();
    writeFileSync(join(keysDir, 'vc_profile_contract_hmac_secret.txt'), 'shared-contract-secret');
    writeFileSync(join(keysDir, 'vc_evidence_hmac_secret.txt'), 'evidence-secret');

    await expect(
      loadDeploySecretsFromKeys(keysDir, ['ar-management', 'ar-vc'])
    ).resolves.toMatchObject({
      VC_PROFILE_CONTRACT_HMAC_SECRET: 'shared-contract-secret',
      VC_EVIDENCE_HMAC_SECRET: 'evidence-secret',
    });
  });
});

describe('cleanupLegacyStaticSecrets', () => {
  it('requires the workspace capability before managed secret cleanup', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    mkdirSync(join(rootDir, '.authrim', 'test'), { recursive: true });

    await expect(cleanupLegacyStaticSecrets({ env: 'test', rootDir }, ['ar-auth'])).rejects.toThrow(
      'managed_worker_deploy_config_lock_proof_required:test'
    );
    expect(execa).not.toHaveBeenCalled();
  });

  it('deletes only retired secret names that still exist on successfully deployed workers', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    workersApi.handle = (call) => {
      if (call.op === 'deployments.list') {
        return workersApiResult({
          deployments: [
            {
              id: 'cleanup-deployment',
              versions: [{ version_id: 'cleanup-v2', percentage: 100 }],
            },
          ],
        });
      }
      if (call.op === 'secrets.list') {
        return workersApiResult([
          { name: 'ADMIN_API_SECRET', type: 'secret_text' },
          { name: 'KEY_MANAGER_SECRET', type: 'secret_text' },
          { name: 'OTP_HMAC_SECRET', type: 'secret_text' },
        ]);
      }
      return undefined;
    };

    await expect(
      cleanupLegacyStaticSecrets({ env: 'test', rootDir }, ['ar-auth'])
    ).resolves.toEqual({ failures: [], activeVersionIds: { 'ar-auth': 'cleanup-v2' } });

    expect(execa).not.toHaveBeenCalled();
    const [bulkCall, ...otherBulkCalls] = workersApi.callsOf('secrets.bulk');
    expect(otherBulkCalls).toHaveLength(0);
    expect(bulkCall?.method).toBe('PATCH');
    expect(bulkCall?.url.pathname).toBe(
      `/client/v4/accounts/${TEST_ACCOUNT_ID}/workers/scripts/test-ar-auth/secrets-bulk`
    );
    expect(bulkCall?.headers['content-type']).toBe('application/merge-patch+json');
    expect(bulkCall?.body).toEqual({
      secrets: { ADMIN_API_SECRET: null, KEY_MANAGER_SECRET: null },
    });

    const [listCall] = workersApi.callsOf('secrets.list');
    expect(listCall?.url.pathname).toBe(
      `/client/v4/accounts/${TEST_ACCOUNT_ID}/workers/scripts/test-ar-auth/secrets`
    );
  });

  it('reconciles the active version when a previous secret-bulk response was lost', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    const activeVersionId = 'cleanup-response-lost-version';

    workersApi.handle = (call) =>
      call.op === 'deployments.list'
        ? workersApiResult({
            deployments: [
              {
                id: 'cleanup-response-lost-deployment',
                versions: [{ version_id: activeVersionId, percentage: 100 }],
              },
            ],
          })
        : undefined;

    try {
      await expect(
        cleanupLegacyStaticSecrets(
          { env: 'test', rootDir, deployConfigLockProof: deployConfigLock.proof },
          ['ar-auth']
        )
      ).resolves.toEqual({
        failures: [],
        activeVersionIds: { 'ar-auth': activeVersionId },
      });
      expect(workersApi.callsOf('secrets.bulk')).toHaveLength(0);
    } finally {
      await deployConfigLock.release();
    }
  });

  it('reports a clear failure when the secret list response is not an array', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    workersApi.handle = (call) =>
      call.op === 'secrets.list' ? workersApiResult({ secrets: [] }) : undefined;

    await expect(
      cleanupLegacyStaticSecrets({ env: 'test', rootDir }, ['ar-auth'])
    ).resolves.toEqual({
      failures: [
        {
          component: 'ar-auth',
          error: 'Cloudflare secret list returned a non-array response',
        },
      ],
      activeVersionIds: {},
    });
  });

  it('defers shared KeyManager and VersionManager cleanup during a partial rollout', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-lib-core', '1.0.0');

    await expect(
      cleanupLegacyStaticSecrets({ env: 'test', rootDir }, ['ar-lib-core'])
    ).resolves.toEqual({ failures: [], activeVersionIds: {} });
    expect(execa).not.toHaveBeenCalled();
    expect(workersApi.calls).toHaveLength(0);
  });

  it('cleans shared provider secrets after the full former-caller cohort succeeds', async () => {
    const rootDir = createTempRoot();
    const components = ['ar-lib-core', 'ar-auth', 'ar-token', 'ar-management'] as const;
    for (const component of components) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }
    workersApi.handle = (call) => {
      const component = call.workerName.replace(/^test-/u, '');
      if (call.op === 'deployments.list') {
        return workersApiResult({
          deployments: [
            {
              id: `${component}-cleanup-deployment`,
              versions: [{ version_id: `${component}-cleanup-v2`, percentage: 100 }],
            },
          ],
        });
      }
      if (call.op === 'secrets.list') {
        return workersApiResult(
          component === 'ar-lib-core'
            ? [
                { name: 'KEY_MANAGER_SECRET', type: 'secret_text' },
                { name: 'VERSION_MANAGER_SECRET', type: 'secret_text' },
              ]
            : [{ name: 'KEY_MANAGER_SECRET', type: 'secret_text' }]
        );
      }
      return undefined;
    };

    const result = await cleanupLegacyStaticSecrets({ env: 'test', rootDir }, components);

    expect(result.failures).toEqual([]);
    expect(result.activeVersionIds['ar-lib-core']).toBe('ar-lib-core-cleanup-v2');
    expect(
      workersApi.callsOf('secrets.bulk').some((call) => call.workerName === 'test-ar-lib-core')
    ).toBe(true);
  });
});

describe('resolveExistingWorkerComponents', () => {
  it('uses Cloudflare deployment state instead of trusting a local lock entry', async () => {
    const rootDir = createTempRoot();
    workersApi.handle = (call) =>
      call.op === 'deployments.list'
        ? workersApiResult({
            deployments: call.workerName === 'test-ar-auth' ? [{ id: 'active-auth' }] : [],
          })
        : undefined;

    await expect(
      resolveExistingWorkerComponents({ env: 'test', rootDir, concurrency: 2 }, [
        'ar-auth',
        'ar-token',
      ])
    ).resolves.toEqual(['ar-auth']);
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  it('treats only a confirmed not-found response as absent and fails closed otherwise', async () => {
    const rootDir = createTempRoot();
    workersApi.handle = () => workerNotFound();
    await expect(
      resolveExistingWorkerComponents({ env: 'test', rootDir }, ['ar-auth'])
    ).resolves.toEqual([]);

    workersApi.handle = () => workersApiError(403, 10000, 'Authentication error');
    await expect(
      resolveExistingWorkerComponents({ env: 'test', rootDir }, ['ar-auth'])
    ).rejects.toThrow('Authentication error');
  });

  it('does not treat a successful but malformed deployment list as an absent Worker', async () => {
    const rootDir = createTempRoot();
    workersApi.handle = (call) =>
      call.op === 'deployments.list' ? workersApiResult({ deployments: null }) : undefined;

    await expect(
      resolveExistingWorkerComponents({ env: 'test', rootDir }, ['ar-auth'])
    ).rejects.toThrow('invalid deployment JSON');
  });

  it('sends the dedicated Workers token as the Authorization header and keeps it out of errors', async () => {
    const rootDir = createTempRoot();
    vi.stubEnv('CLOUDFLARE_WORKERS_API_TOKEN', ' dedicated-workers-token ');
    workersApi.handle = (call) =>
      call.op === 'deployments.list'
        ? workersApiResult({ deployments: [{ id: 'active-auth' }] })
        : undefined;

    await expect(
      resolveExistingWorkerComponents({ env: 'test', rootDir }, ['ar-auth'])
    ).resolves.toEqual(['ar-auth']);
    const [listCall] = workersApi.callsOf('deployments.list');
    expect(listCall?.headers.authorization).toBe('Bearer dedicated-workers-token');
    expect(listCall?.url.pathname).toContain(`/accounts/${TEST_ACCOUNT_ID}/`);
    expect(listCall?.url.href).not.toContain('dedicated-workers-token');

    workersApi.handle = () => workersApiError(403, 10000, 'Authentication error');
    const failure = await resolveExistingWorkerComponents({ env: 'test', rootDir }, [
      'ar-auth',
    ]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).not.toContain('dedicated-workers-token');
    expect(JSON.stringify(failure)).not.toContain('dedicated-workers-token');
  });

  it('uses the operator credential when no dedicated Workers token is configured', async () => {
    const rootDir = createTempRoot();
    vi.stubEnv('CLOUDFLARE_WORKERS_API_TOKEN', '');

    await resolveExistingWorkerComponents({ env: 'test', rootDir }, ['ar-auth']);
    expect(workersApi.callsOf('deployments.list')[0]?.headers.authorization).toBe(
      'Bearer test-token'
    );
  });

  it('verifies an exact locked Worker version when deployment inventory is empty', async () => {
    const rootDir = createTempRoot();
    const expectedVersionId = '11111111-1111-4111-8111-111111111111';
    vi.stubEnv('CLOUDFLARE_WORKERS_API_TOKEN', 'dedicated-workers-token');

    await expect(
      resolveExistingWorkerComponents(
        {
          env: 'test',
          rootDir,
          expectedWorkerVersionIds: { 'ar-auth': expectedVersionId },
        },
        ['ar-auth']
      )
    ).resolves.toEqual(['ar-auth']);
    const [viewCall] = workersApi.callsOf('versions.view');
    expect(viewCall).toMatchObject({ workerName: 'test-ar-auth', versionId: expectedVersionId });
    expect(viewCall?.headers.authorization).toBe('Bearer dedicated-workers-token');
  });

  it('fails closed when exact locked Worker version verification is malformed or mismatched', async () => {
    const rootDir = createTempRoot();
    const options = {
      env: 'test',
      rootDir,
      expectedWorkerVersionIds: { 'ar-auth': '11111111-1111-4111-8111-111111111111' },
    };
    workersApi.handle = (call) =>
      call.op === 'versions.view' ? workersApiResult({ id: 'different-version' }) : undefined;
    await expect(resolveExistingWorkerComponents(options, ['ar-auth'])).rejects.toThrow(
      'invalid or mismatched version JSON'
    );

    workersApi.handle = (call) =>
      call.op === 'versions.view' ? workersApiResult(null) : undefined;
    await expect(resolveExistingWorkerComponents(options, ['ar-auth'])).rejects.toThrow(
      'invalid or mismatched version JSON'
    );
  });

  it('treats an exact locked Worker version as absent only after confirmed not-found readback', async () => {
    const rootDir = createTempRoot();
    const options = {
      env: 'test',
      rootDir,
      expectedWorkerVersionIds: { 'ar-auth': '11111111-1111-4111-8111-111111111111' },
    };
    workersApi.handle = (call) =>
      call.op === 'versions.view'
        ? workersApiError(404, 10007, 'Worker version not found')
        : undefined;
    await expect(resolveExistingWorkerComponents(options, ['ar-auth'])).resolves.toEqual([]);

    workersApi.handle = (call) =>
      call.op === 'versions.view' ? workersApiError(403, 10000, 'Authentication error') : undefined;
    await expect(resolveExistingWorkerComponents(options, ['ar-auth'])).rejects.toThrow(
      'Authentication error'
    );
  });

  it('uses exact locked UI versions before deciding placeholder binding targets are missing', async () => {
    const rootDir = createTempRoot();
    const loginVersionId = '11111111-1111-4111-8111-111111111111';
    const adminVersionId = '22222222-2222-4222-8222-222222222222';

    await expect(
      resolveMissingUiWorkerBindingTargets(
        {
          env: 'test',
          rootDir,
          expectedWorkerVersionIds: {
            'ar-login-ui': loginVersionId,
            'ar-admin-ui': adminVersionId,
          },
        },
        { loginUi: true, adminUi: true }
      )
    ).resolves.toEqual({ loginUi: false, adminUi: false });
    expect(
      workersApi
        .callsOf('versions.view')
        .map((call) => `${call.workerName}:${call.versionId}`)
        .sort()
    ).toEqual([`test-ar-admin-ui:${adminVersionId}`, `test-ar-login-ui:${loginVersionId}`]);
  });
});

describe('deployWorkerGradually', () => {
  it('uses the exact baseline and uploaded version IDs for staged traffic splits', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const oldVersionId = '11111111-1111-4111-8111-111111111111';
    const newVersionId = '22222222-2222-4222-8222-222222222222';
    const trafficCommands: string[][] = [];
    const sleep = vi.fn(async () => undefined);
    const healthCheck = vi.fn(async () => ({ success: true }));
    let secretFilePath: string | undefined;

    workersApi.handle = async (call) => {
      if (call.op === 'deployments.list')
        return workersApiResult({
          deployments: [
            {
              versions: [{ version_id: oldVersionId, percentage: 100 }],
            },
          ],
        });
      if (call.op === 'deployments.create') {
        trafficCommands.push(trafficSpecsOf(call));
      }
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        expectOptimizedWorkerUpload(commandArgs);
        const outputDirectory = options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY;
        expect(outputDirectory).toBeTypeOf('string');
        const secretsFileIndex = commandArgs.indexOf('--secrets-file');
        expect(secretsFileIndex).toBeGreaterThan(-1);
        secretFilePath = commandArgs[secretsFileIndex + 1];
        expect(JSON.parse(readFileSync(secretFilePath, 'utf-8'))).toEqual({
          FLOW_RUNTIME_HMAC_SECRET: 'flow-secret',
          OBJECT_ENCRYPTION_ROOT_KEY: 'c'.repeat(64),
          LOG_ARCHIVE_CONTENT_HMAC_KEY: 'd'.repeat(64),
          LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
            schema_version: 1,
            current_version: 1,
            roots: { '1': 'c'.repeat(64) },
          }),
        });
        writeFileSync(
          join(String(outputDirectory), 'wrangler-output.ndjson'),
          `${JSON.stringify({
            type: 'version-upload',
            version: 1,
            worker_name: 'test-ar-auth',
            version_id: newVersionId,
          })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorkerGradually(
      'ar-auth',
      {
        env: 'test',
        rootDir,
        existingComponents: ['ar-auth'],
        secrets: { FLOW_RUNTIME_HMAC_SECRET: 'flow-secret' },
        sleep,
      },
      {
        stages: [10, 100],
        stabilizationDelayMs: 1,
        stageWaitMs: 1,
        healthCheck,
      }
    );

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        cloudflareVersionId: newVersionId,
      })
    );
    expect(trafficCommands).toEqual([
      [`${oldVersionId}@90%`, `${newVersionId}@10%`],
      [`${newVersionId}@100%`],
    ]);
    expect(workersApi.callsOf('deployments.create')[0]?.body).toEqual({
      strategy: 'percentage',
      versions: [
        { version_id: oldVersionId, percentage: 90 },
        { version_id: newVersionId, percentage: 10 },
      ],
      annotations: {},
      code_update_strategy: { mode: 'deferred', max_delay: 300 },
    });
    expect(healthCheck).toHaveBeenCalledTimes(2);
    expect(healthCheck).toHaveBeenNthCalledWith(1, 10);
    expect(healthCheck).toHaveBeenNthCalledWith(2, 100);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(secretFilePath).toBeDefined();
    expect(existsSync(secretFilePath!)).toBe(false);
  });

  it('rolls traffic back to the exact baseline version when a health check fails', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const oldVersionId = '33333333-3333-4333-8333-333333333333';
    const newVersionId = '44444444-4444-4444-8444-444444444444';
    const trafficCommands: string[][] = [];
    const sleep = vi.fn(async () => undefined);

    workersApi.handle = async (call) => {
      if (call.op === 'deployments.list')
        return workersApiResult({
          deployments: [
            {
              versions: [{ version_id: oldVersionId, percentage: 100 }],
            },
          ],
        });
      if (call.op === 'deployments.create') {
        trafficCommands.push(trafficSpecsOf(call));
      }
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        const outputDirectory = options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY;
        writeFileSync(
          join(String(outputDirectory), 'wrangler-output.ndjson'),
          `${JSON.stringify({
            type: 'version-upload',
            version: 1,
            worker_name: 'test-ar-auth',
            version_id: newVersionId,
          })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorkerGradually(
      'ar-auth',
      {
        env: 'test',
        rootDir,
        existingComponents: ['ar-auth'],
        sleep,
      },
      {
        stages: [10, 100],
        stabilizationDelayMs: 1,
        healthCheck: async () => ({ success: false, error: 'HTTP 503' }),
      }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('Health check failed at 10%: HTTP 503');
    expect(trafficCommands).toHaveLength(2);
    expect(trafficCommands[0]).toEqual(
      expect.arrayContaining([`${oldVersionId}@90%`, `${newVersionId}@10%`])
    );
    expect(trafficCommands[1]).toEqual([`${oldVersionId}@100%`]);
    expect(trafficCommands[1]).not.toContain(`${newVersionId}@100%`);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it('checks the final 100% stage and rolls back before applying real triggers', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const oldVersionId = '55555555-5555-4555-8555-555555555555';
    const newVersionId = '66666666-6666-4666-8666-666666666666';
    const trafficCommands: string[][] = [];
    const triggerCommands: string[][] = [];

    workersApi.handle = async (call) => {
      if (call.op === 'deployments.list')
        return workersApiResult({
          deployments: [{ versions: [{ version_id: oldVersionId, percentage: 100 }] }],
        });
      if (call.op === 'deployments.create') {
        trafficCommands.push(trafficSpecsOf(call));
      }
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: newVersionId })}\n`
        );
      } else if (commandArgs.includes('triggers')) {
        triggerCommands.push(commandArgs);
      }
      return successfulCommandResult();
    });

    const result = await deployWorkerGradually(
      'ar-auth',
      { env: 'test', rootDir, sleep: async () => undefined },
      {
        stages: [100],
        stabilizationDelayMs: 1,
        healthCheck: async () => ({ success: false, error: 'final probe failed' }),
      }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('Health check failed at 100%');
    expect(trafficCommands).toHaveLength(2);
    expect(trafficCommands[0]).toContain(`${newVersionId}@100%`);
    expect(trafficCommands[1]).toContain(`${oldVersionId}@100%`);
    expect(triggerCommands).toHaveLength(1);
    expect(triggerCommands[0]).toContain('--dry-run');
    expect(triggerCommands[0]).not.toContain('--minify');
    expect(triggerCommands[0]).not.toContain('--upload-source-maps');
  });

  it('reports committed traffic without unsafe rollback when final trigger sync fails', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const oldVersionId = '77777777-7777-4777-8777-777777777777';
    const newVersionId = '88888888-8888-4888-8888-888888888888';
    const trafficCommands: string[][] = [];

    workersApi.handle = async (call) => {
      if (call.op === 'deployments.list')
        return workersApiResult({
          deployments: [{ versions: [{ version_id: oldVersionId, percentage: 100 }] }],
        });
      if (call.op === 'deployments.create') {
        trafficCommands.push(trafficSpecsOf(call));
      }
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: newVersionId })}\n`
        );
      } else if (commandArgs.includes('triggers') && !commandArgs.includes('--dry-run')) {
        throw commandError('400 invalid route');
      }
      return successfulCommandResult();
    });

    const result = await deployWorkerGradually(
      'ar-auth',
      { env: 'test', rootDir, sleep: async () => undefined },
      {
        stages: [100],
        stabilizationDelayMs: 0,
        healthCheck: async () => ({ success: true }),
      }
    );

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        trafficCommitted: true,
        cloudflareVersionId: newVersionId,
      })
    );
    expect(result.error).toContain('trigger synchronization failed');
    expect(trafficCommands).toHaveLength(1);
    expect(trafficCommands[0]).toContain(`${newVersionId}@100%`);
  });

  it('does not attempt gradual rollback after capability loss following traffic promotion', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    const oldVersionId = '91919191-9191-4191-8191-919191919191';
    const newVersionId = '92929292-9292-4292-8292-929292929292';
    const trafficCommands: string[][] = [];

    workersApi.handle = async (call) => {
      if (call.op === 'deployments.list')
        return workersApiResult({
          deployments: [
            {
              id: 'baseline-deployment',
              versions: [{ version_id: oldVersionId, percentage: 100 }],
            },
          ],
        });
      if (call.op === 'deployments.create') {
        trafficCommands.push(trafficSpecsOf(call));
        await deployConfigLock.release();
      }
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...args];
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: newVersionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    const result = await deployWorkerGradually(
      'ar-auth',
      {
        env: 'test',
        rootDir,
        sleep: async () => undefined,
        deployConfigLockProof: deployConfigLock.proof,
      },
      { stages: [100], stabilizationDelayMs: 0 }
    );

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        trafficCommitted: true,
        cloudflareVersionId: newVersionId,
      })
    );
    expect(result.error).toContain('rollback skipped because the deploy-config lock was lost');
    expect(trafficCommands).toHaveLength(1);
    expect(trafficCommands[0]).toContain(`${newVersionId}@100%`);
    expect(trafficCommands[0]).not.toContain(`${oldVersionId}@100%`);
  });
});

describe('deployUiWorkerComponent', () => {
  it('fails closed when reused Login UI output was built for another OAuth client', () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    const outputDirectory = join(
      rootDir,
      'packages',
      'ar-login-ui',
      '.svelte-kit',
      'cloudflare',
      '_app',
      'immutable',
      'chunks'
    );
    mkdirSync(outputDirectory, { recursive: true });
    writeFileSync(join(outputDirectory, 'client.js'), 'const clientId="login-ui";');

    expect(() =>
      assertLoginUiBuildClientId(join(rootDir, 'packages', 'ar-login-ui'), 'client-123')
    ).toThrow('login_ui_build_client_id_mismatch');
  });

  it('accepts Login UI output containing the configured OAuth client', () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    const outputDirectory = join(rootDir, 'packages', 'ar-login-ui', '.svelte-kit', 'cloudflare');
    mkdirSync(outputDirectory, { recursive: true });
    writeFileSync(join(outputDirectory, '_worker.js'), 'const clientId="client-123";');

    expect(() =>
      assertLoginUiBuildClientId(join(rootDir, 'packages', 'ar-login-ui'), 'client-123')
    ).not.toThrow();
  });

  it('fails closed before upload when UI Static Assets contain a source map', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    const publicChunkDirectory = join(
      rootDir,
      'packages',
      'ar-login-ui',
      '.svelte-kit',
      'cloudflare',
      '_app',
      'immutable',
      'chunks'
    );
    mkdirSync(publicChunkDirectory, { recursive: true });
    writeFileSync(join(publicChunkDirectory, 'client.js.map'), '{"version":3}');

    const result = await deployUiWorkerComponent('ar-login-ui', {
      env: 'test',
      rootDir,
      skipBuild: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        error: 'ui_public_source_maps_forbidden:1',
      })
    );
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  it('stops before UI provider mutation when the workspace capability is lost during build', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      if (args.includes('build')) {
        await deployConfigLock.release();
      }
      return successfulCommandResult();
    });

    const result = await deployUiWorkerComponent('ar-login-ui', {
      env: 'test',
      rootDir,
      deployConfigLockProof: deployConfigLock.proof,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        error: 'deploy_config_lock_proof_released',
      })
    );
    expect(
      vi
        .mocked(execa)
        .mock.calls.some(([, args]) => args.includes('wrangler') && args.includes('deploy'))
    ).toBe(false);
  });

  it('reports committed ambiguity without retry when the UI capability is lost after deploy', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    let providerDeployCalls = 0;
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      if (args.includes('wrangler') && args.includes('deploy')) {
        providerDeployCalls++;
        await deployConfigLock.release();
      }
      return successfulCommandResult();
    });

    const result = await deployUiWorkerComponent('ar-login-ui', {
      env: 'test',
      rootDir,
      skipBuild: true,
      maxRetries: 3,
      sleep: async () => undefined,
      deployConfigLockProof: deployConfigLock.proof,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        trafficCommitted: true,
        error: 'managed_worker_deploy_config_lock_proof_lost_after_mutation',
      })
    );
    expect(providerDeployCalls).toBe(1);
  });

  it('checkpoints a response-lost placeholder deploy and converges safely on retry', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    const committedVersionId = '81818181-8181-4181-8181-818181818181';
    const retryVersionId = '82828282-8282-4282-8282-828282828282';
    const scriptTag = 'ui-placeholder-immutable-script-tag';
    let deploymentListCalls = 0;
    let directDeployCalls = 0;
    let captureCalls = 0;
    const checkpointCommittedVersion = vi.fn(async () => undefined);
    const workerScriptOwnership: WorkerScriptOwnershipGuard = {
      assertBeforeMutation: async () => undefined,
      checkpointCommittedVersion,
      captureAfterMutation: async () => {
        captureCalls++;
        if (captureCalls === 1) {
          throw new Error('worker_script_tag_visibility_timeout');
        }
        return scriptTag;
      },
      getEvidence: (workerName) => ({ workerName, state: 'fresh' }),
    };

    workersApi.handle = (call) => {
      if (call.op !== 'deployments.list') return undefined;
      deploymentListCalls++;
      return workersApiResult({
        deployments: deploymentListCalls === 1 ? [] : [{ id: 'existing-ui-deployment' }],
      });
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (
        commandArgs[0] === 'exec' &&
        commandArgs[1] === 'wrangler' &&
        commandArgs[2] === 'deploy'
      ) {
        directDeployCalls++;
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'deploy', version_id: committedVersionId })}\n`
        );
        throw new Error('socket hang up after provider commit');
      }
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: retryVersionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    let firstAttempt!: Awaited<ReturnType<typeof deployUiWorkerBindingTargetsCore>>;
    let retryAttempt!: Awaited<ReturnType<typeof deployUiWorkerBindingTargetsCore>>;
    try {
      firstAttempt = await deployUiWorkerBindingTargetsCore(
        {
          env: 'test',
          rootDir,
          deployConfigLockProof: deployConfigLock.proof,
          workerScriptOwnership,
          maxRetries: 3,
          sleep: async () => undefined,
          readAvailableDiskBytes: async () => 2 * 1024 * 1024 * 1024,
        },
        { loginUi: true, adminUi: false }
      );
      retryAttempt = await deployUiWorkerBindingTargetsCore(
        {
          env: 'test',
          rootDir,
          deployConfigLockProof: deployConfigLock.proof,
          workerScriptOwnership,
          maxRetries: 3,
          sleep: async () => undefined,
          readAvailableDiskBytes: async () => 2 * 1024 * 1024 * 1024,
        },
        { loginUi: true, adminUi: false }
      );
    } finally {
      await deployConfigLock.release();
    }

    expect(firstAttempt.results[0]).toEqual(
      expect.objectContaining({
        success: false,
        trafficCommitted: true,
        cloudflareVersionId: committedVersionId,
        error: 'worker_script_tag_visibility_timeout',
      })
    );
    expect(retryAttempt.results[0]).toEqual(
      expect.objectContaining({
        success: true,
        cloudflareVersionId: retryVersionId,
        cloudflareScriptTag: scriptTag,
      })
    );
    expect(checkpointCommittedVersion.mock.calls).toEqual([
      ['test-ar-login-ui', committedVersionId],
      ['test-ar-login-ui', retryVersionId],
    ]);
    expect(directDeployCalls).toBe(1);
  });

  it('adopts a freshly uploaded UI Worker whose post-upload readback said it does not exist', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    const activeVersionId = 'login-ui-version-after-readback-lag';
    const sleep = vi.fn(async () => undefined);
    let directDeployCalls = 0;
    let listAttempts = 0;
    let triggerCalls = 0;
    const notFound =
      '✘ [ERROR] A request to the Cloudflare API (/accounts/account/workers/workers/test-ar-login-ui) failed.\n' +
      '  This Worker does not exist on your account. [code: 10007]\n';
    let deploymentReads = 0;
    workersApi.handle = (call) => {
      if (call.op !== 'deployments.list') return undefined;
      deploymentReads++;
      // Read 1 is the pre-deploy existence check: the Worker is genuinely absent before the
      // upload. Reads 2+ are the recovery's deployment readback.
      if (deploymentReads === 1) return workerNotFound();
      listAttempts++;
      if (listAttempts === 1) return workerNotFound();
      return workersApiResult({
        deployments: [
          {
            id: 'login-ui-deployment',
            created_on: '2026-12-01T00:00:00Z',
            versions: [{ version_id: activeVersionId, percentage: 100 }],
          },
          {
            id: 'older-login-ui-deployment',
            created_on: '2026-11-01T00:00:00Z',
            versions: [{ version_id: 'older-login-ui-version', percentage: 100 }],
          },
        ],
      });
    };
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('triggers') && commandArgs.includes('deploy')) {
        triggerCalls++;
        return successfulCommandResult();
      }
      if (
        commandArgs[0] === 'exec' &&
        commandArgs[1] === 'wrangler' &&
        commandArgs[2] === 'deploy'
      ) {
        directDeployCalls++;
        return {
          exitCode: 1,
          stdout: 'Uploaded test-ar-login-ui (2.10 sec)\n',
          stderr: notFound,
        } as Awaited<ReturnType<typeof execa>>;
      }
      return successfulCommandResult();
    });

    const result = await deployUiWorkerComponent('ar-login-ui', {
      env: 'test',
      rootDir,
      skipBuild: true,
      maxRetries: 3,
      retryDelayMs: 2,
      sleep,
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: activeVersionId })
    );
    expect(directDeployCalls).toBe(1);
    expect(listAttempts).toBe(2);
    expect(triggerCalls).toBe(1);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('reports the live UI upload and its version when post-readback recovery fails', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    const activeVersionId = 'login-ui-version-recovery-fails';
    let directDeployCalls = 0;
    const notFound = 'This Worker does not exist on your account. [code: 10007]';
    let deploymentReads = 0;
    workersApi.handle = (call) => {
      if (call.op !== 'deployments.list') return undefined;
      deploymentReads++;
      if (deploymentReads === 1) return workerNotFound();
      return workersApiResult({
        deployments: [
          {
            id: 'login-ui-deployment',
            versions: [{ version_id: activeVersionId, percentage: 100 }],
          },
        ],
      });
    };
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('triggers') && commandArgs.includes('deploy')) {
        throw commandError('Route pattern conflicts with an existing route [code: 10020]');
      }
      if (
        commandArgs[0] === 'exec' &&
        commandArgs[1] === 'wrangler' &&
        commandArgs[2] === 'deploy'
      ) {
        directDeployCalls++;
        return {
          exitCode: 1,
          stdout: 'Uploaded test-ar-login-ui (2.10 sec)\n',
          stderr: notFound,
        } as Awaited<ReturnType<typeof execa>>;
      }
      return successfulCommandResult();
    });

    const result = await deployUiWorkerComponent('ar-login-ui', {
      env: 'test',
      rootDir,
      skipBuild: true,
      maxRetries: 3,
      retryDelayMs: 1,
      sleep: async () => undefined,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        trafficCommitted: true,
        cloudflareVersionId: activeVersionId,
      })
    );
    expect(result.error).toContain('Partial trigger deployment recovery failed');
    expect(directDeployCalls).toBe(1);
  });

  it('does not replay an ambiguous fresh UI deploy without a structured version ID', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    let directDeployCalls = 0;
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = [...(args ?? [])];
      if (
        commandArgs[0] === 'exec' &&
        commandArgs[1] === 'wrangler' &&
        commandArgs[2] === 'deploy'
      ) {
        directDeployCalls++;
        throw new Error('socket hang up without structured output');
      }
      return successfulCommandResult();
    });

    const result = await deployUiWorkerComponent('ar-login-ui', {
      env: 'test',
      rootDir,
      skipBuild: true,
      maxRetries: 3,
      sleep: async () => undefined,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        error: 'Direct UI deployment outcome is ambiguous for test-ar-login-ui',
      })
    );
    expect(result.trafficCommitted).toBeUndefined();
    expect(directDeployCalls).toBe(1);
  });

  it('deploys Admin UI BFF secrets in one temporary secrets file and cleans it up', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-admin-ui');
    const adminUiBffSecrets = {
      ADMIN_UI_BFF_CLIENT_ID: 'authrim-admin-ui-bff',
      ADMIN_UI_BFF_KEY_ID: 'bff-key-1',
      ADMIN_UI_BFF_PRIVATE_KEY_PEM: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----',
      ADMIN_UI_BFF_SCOPES: 'admin-ui:proxy',
    };
    let secretFilePath: string | undefined;
    let uploadedSecrets: Record<string, string> | undefined;
    let secretFileMode: number | undefined;

    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const commandArgs = args ?? [];
      if (commandArgs.includes('deploy')) {
        expectOptimizedWorkerUpload(commandArgs);
        const secretsFileIndex = commandArgs.indexOf('--secrets-file');
        expect(secretsFileIndex).toBeGreaterThan(-1);
        secretFilePath = commandArgs[secretsFileIndex + 1];
        uploadedSecrets = JSON.parse(readFileSync(secretFilePath, 'utf-8')) as Record<
          string,
          string
        >;
        secretFileMode = statSync(secretFilePath).mode & 0o777;
      }
      return successfulCommandResult();
    });

    const result = await deployUiWorkerComponent('ar-admin-ui', {
      env: 'test',
      rootDir,
      adminUiBffSecrets,
    });

    expect(result.success).toBe(true);
    expect(uploadedSecrets).toEqual(adminUiBffSecrets);
    expect(secretFileMode).toBe(0o600);
    expect(secretFilePath).toBeDefined();
    expect(existsSync(secretFilePath!)).toBe(false);

    const deployCalls = vi.mocked(execa).mock.calls.filter(([, args]) => args?.includes('deploy'));
    expect(deployCalls).toHaveLength(1);
    expect(deployCalls[0]).toEqual([
      'pnpm',
      expect.arrayContaining([
        'exec',
        'wrangler',
        'deploy',
        '--config',
        'wrangler.toml',
        '--secrets-file',
      ]),
      expect.objectContaining({ cwd: join(rootDir, 'packages', 'ar-admin-ui') }),
    ]);
    expect(
      vi
        .mocked(execa)
        .mock.calls.some(([, args]) =>
          args?.some((argument, index) => argument === 'secret' && args[index + 1] === 'put')
        )
    ).toBe(false);
  });

  it('uploads Static Assets as a version and explicitly promotes existing UI Workers', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    const versionId = '99999999-9999-4999-8999-999999999999';
    const wranglerCommands: string[][] = [];
    workersApi.handle = (call) =>
      call.op === 'deployments.list'
        ? workersApiResult({ deployments: [{ id: 'existing-deployment' }] })
        : undefined;

    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        expectOptimizedWorkerUpload(commandArgs);
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: versionId })}\n`
        );
      }
      if (commandArgs.includes('wrangler')) {
        wranglerCommands.push(commandArgs);
      }
      return successfulCommandResult();
    });

    const result = await deployUiWorkerComponent('ar-login-ui', {
      env: 'test',
      rootDir,
    });

    expect(result).toEqual(
      expect.objectContaining({ success: true, cloudflareVersionId: versionId })
    );
    expect(
      wranglerCommands.some((args) => args.includes('versions') && args.includes('upload'))
    ).toBe(true);
    const promotions = workersApi.callsOf('deployments.create');
    expect(promotions).toHaveLength(1);
    expect(promotions[0]?.workerName).toBe('test-ar-login-ui');
    expect(trafficSpecsOf(promotions[0]!)).toEqual([`${versionId}@100%`]);
    expect(
      wranglerCommands.some((args) => args.includes('versions') && args.includes('deploy'))
    ).toBe(false);
    const triggerDeployCommands = wranglerCommands.filter(
      (args) => args.includes('triggers') && args.includes('deploy')
    );
    expect(triggerDeployCommands).toHaveLength(2);
    for (const command of triggerDeployCommands) {
      expect(command).not.toContain('--minify');
      expect(command).not.toContain('--upload-source-maps');
    }
    expect(wranglerCommands.some((args) => args[2] === 'wrangler' && args[3] === 'deploy')).toBe(
      false
    );
  });
});

describe('deployUiWorkerBindingTargets', () => {
  it('requires the workspace capability before creating managed placeholder Workers', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    mkdirSync(join(rootDir, '.authrim', 'test'), { recursive: true });

    await expect(
      deployUiWorkerBindingTargets({ env: 'test', rootDir }, { loginUi: true, adminUi: false })
    ).rejects.toThrow('managed_worker_deploy_config_lock_proof_required:test');
    expect(execa).not.toHaveBeenCalled();
  });

  it('pre-deploys UI Workers without service bindings or custom routes before router deploy', async () => {
    const rootDir = createTempRoot();
    createUiPackage(rootDir, 'ar-login-ui');
    createUiPackage(rootDir, 'ar-admin-ui');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    vi.mocked(execa).mockImplementation(
      async () =>
        ({
          exitCode: 0,
          stdout: JSON.stringify({
            type: 'deploy',
            version_id: TEST_CLOUDFLARE_VERSION_ID,
          }),
          stderr: '',
        }) as Awaited<ReturnType<typeof execa>>
    );

    const result = await deployUiWorkerBindingTargets(
      {
        env: 'test',
        rootDir,
        apiBaseUrl: 'https://test.example.com',
        deployConfigLockProof: deployConfigLock.proof,
      },
      {
        loginUi: true,
        adminUi: true,
      }
    );
    await deployConfigLock.release();

    expect(result.failedCount).toBe(0);
    const loginWrangler = readFileSync(
      join(rootDir, 'packages', 'ar-login-ui', 'wrangler.toml'),
      'utf-8'
    );
    const adminWrangler = readFileSync(
      join(rootDir, 'packages', 'ar-admin-ui', 'wrangler.toml'),
      'utf-8'
    );

    expect(loginWrangler).toContain('name = "test-ar-login-ui"');
    expect(loginWrangler).toContain('workers_dev = true');
    expect(loginWrangler).not.toContain('[[services]]');
    expect(loginWrangler).not.toContain('[[routes]]');
    expect(adminWrangler).toContain('name = "test-ar-admin-ui"');
    expect(adminWrangler).toContain('workers_dev = true');
    expect(adminWrangler).not.toContain('[[services]]');
    expect(adminWrangler).not.toContain('[[routes]]');
  });
});

describe('updateLockWithDeployments', () => {
  const sourceLock = () =>
    AuthrimLockSchema.parse({
      version: '1.0.0',
      productVersion: '1.0.0',
      createdAt: '2026-08-31T00:00:00.000Z',
      env: 'test',
      d1: {},
      kv: {},
      workers: {
        'ar-control': {
          name: 'test-ar-control',
          version: '1.0.0',
          deployedAt: '2026-08-31T00:00:00.000Z',
          cloudflareVersionId: '00000000-0000-4000-8000-000000000001',
        },
      },
    });

  it('does not advance a Worker whose post-traffic reconciliation failed', () => {
    const lock = sourceLock();
    const updated = updateLockWithDeployments(lock, [
      {
        component: 'ar-control',
        workerName: 'test-ar-control',
        success: false,
        trafficCommitted: true,
        error: 'trigger synchronization failed',
        version: '1.1.0',
        deployedAt: '2026-08-31T00:01:00.000Z',
        cloudflareVersionId: '00000000-0000-4000-8000-000000000002',
        cloudflareScriptTag: TEST_CLOUDFLARE_SCRIPT_TAG,
      },
    ]);
    expect(updated.workers?.['ar-control']).toEqual(lock.workers?.['ar-control']);
  });

  it('persists exact successful versions and rejects incomplete evidence', () => {
    const lock = sourceLock();
    const updated = updateLockWithDeployments(lock, [
      {
        component: 'ar-control',
        workerName: 'test-ar-control',
        success: true,
        version: '1.1.0',
        deployedAt: '2026-08-31T00:01:00.000Z',
        cloudflareVersionId: '00000000-0000-4000-8000-000000000002',
        cloudflareScriptTag: TEST_CLOUDFLARE_SCRIPT_TAG,
      },
    ]);
    expect(updated.workers?.['ar-control']).toMatchObject({
      version: '1.1.0',
      cloudflareVersionId: '00000000-0000-4000-8000-000000000002',
      cloudflareScriptTag: TEST_CLOUDFLARE_SCRIPT_TAG,
    });
    expect(() =>
      updateLockWithDeployments(lock, [
        {
          component: 'ar-control',
          workerName: 'test-ar-control',
          success: true,
          version: '1.1.0',
          deployedAt: '2026-08-31T00:01:00.000Z',
        },
      ])
    ).toThrow('worker_deployment_exact_version_unavailable:ar-control');
  });
});

describe('reconcileWorkerCronTriggers', () => {
  const managementCrons = ['* * * * *', '*/2 * * * *', '*/5 * * * *', '0 */6 * * *'] as const;

  it('accepts an exact provider schedule set without mutating the Worker', async () => {
    const rootDir = createTempRoot();
    createWorkerPackageWithCrons(rootDir, 'ar-management', '1.0.0', managementCrons);
    const readWorkerCronTriggers = vi.fn().mockResolvedValue([...managementCrons].reverse());

    await reconcileWorkerCronTriggers(
      {
        env: 'test',
        rootDir,
        cloudflareAccountId: '11111111111111111111111111111111',
        readWorkerCronTriggers,
        workerScriptOwnership: testWorkerScriptOwnership,
      },
      ['ar-management']
    );

    expect(readWorkerCronTriggers).toHaveBeenCalledWith(
      'test-ar-management',
      '11111111111111111111111111111111'
    );
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  it('reapplies missing schedules and requires an exact provider readback', async () => {
    const rootDir = createTempRoot();
    createWorkerPackageWithCrons(rootDir, 'ar-management', '1.0.0', managementCrons);
    const readWorkerCronTriggers = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([...managementCrons]);

    await reconcileWorkerCronTriggers(
      {
        env: 'test',
        rootDir,
        readWorkerCronTriggers,
        workerScriptOwnership: testWorkerScriptOwnership,
      },
      ['ar-management']
    );

    expect(readWorkerCronTriggers).toHaveBeenCalledTimes(2);
    expect(vi.mocked(execa)).toHaveBeenCalledOnce();
    expect(vi.mocked(execa).mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(['triggers', 'deploy', '--config', 'wrangler.toml', '--env', 'test'])
    );
  });

  it('fails the resume when provider schedules remain inconsistent after repair', async () => {
    const rootDir = createTempRoot();
    createWorkerPackageWithCrons(rootDir, 'ar-management', '1.0.0', managementCrons);
    const readWorkerCronTriggers = vi.fn().mockResolvedValue([]);

    await expect(
      reconcileWorkerCronTriggers(
        {
          env: 'test',
          rootDir,
          readWorkerCronTriggers,
          workerScriptOwnership: testWorkerScriptOwnership,
        },
        ['ar-management']
      )
    ).rejects.toThrow('worker_cron_reconciliation_failed:ar-management');
    expect(readWorkerCronTriggers).toHaveBeenCalledTimes(5);
    expect(vi.mocked(execa)).toHaveBeenCalledOnce();
  });
});

describe('resolveWorkerDeploymentScope', () => {
  it.each(['pipeline', 'scheduled'])(
    'checks existing Control for %s archive dependencies',
    (mode) => {
      const rootDir = createTempRoot();
      createWorkerPackage(rootDir, 'ar-lib-core', '1.0.0');
      writeFileSync(
        join(rootDir, 'packages/ar-lib-core/wrangler.toml'),
        `[env.test.vars]\nAUTHRIM_LOG_ARCHIVE_MODE = "${mode}"\n`
      );
      const scope = resolveWorkerDeploymentScope({ rootDir, env: 'test' }, ['ar-discovery']);
      expect(scope).toEqual(expect.arrayContaining(['ar-discovery', 'ar-lib-core', 'ar-control']));
      expect(scope).toHaveLength(3);
    }
  );

  it('retains the static dependency scope without generated archive configuration', () => {
    const scope = resolveWorkerDeploymentScope({ rootDir: createTempRoot(), env: 'test' }, [
      'ar-discovery',
    ]);
    expect(scope).toEqual(expect.arrayContaining(['ar-discovery', 'ar-lib-core']));
    expect(scope).toHaveLength(2);
  });
});

describe('deployAll', () => {
  it.each([
    [
      'an existing Worker that holds neither the key nor receives it',
      ['ar-async'],
      {},
      ['A'],
      [],
      'required_worker_secrets_missing:ar-async.LOOKUP_HMAC_KEY_SLOT_A',
    ],
    [
      'a new Worker that does not receive the key',
      [],
      {},
      ['A'],
      [],
      'required_worker_secrets_missing:ar-async.LOOKUP_HMAC_KEY_SLOT_A',
    ],
    [
      "an existing Worker while Control's key state is unknown, whatever it holds",
      ['ar-async'],
      {},
      undefined,
      ['LOOKUP_HMAC_KEY_SLOT_A', 'LOOKUP_HMAC_KEY_SLOT_B'],
      'required_worker_secrets_missing:ar-async.lookup_hmac_slots_unknown',
    ],
    [
      'a blank key value, even with a working key on the Worker',
      ['ar-async'],
      { LOOKUP_HMAC_KEY_SLOT_A: '   ' },
      ['A'],
      ['LOOKUP_HMAC_KEY_SLOT_A'],
      'deploy_secret_value_blank:LOOKUP_HMAC_KEY_SLOT_A',
    ],
  ] as const)(
    'refuses %s before any Worker command starts',
    async (_label, existing, secrets, slots, onWorker, error) => {
      const rootDir = createTempRoot();
      createWorkerPackage(rootDir, 'ar-async', '1.0.0');
      const listWorkerSecretNames = vi.fn(async () => new Set<string>(onWorker));

      await expect(
        deployAll(
          {
            env: 'test',
            rootDir,
            deploymentStrategy: 'direct',
            existingComponents: [...existing],
            secrets: { ...secrets },
            ...(slots ? { lookupHmacSlots: [...slots] } : {}),
            listWorkerSecretNames,
            readAvailableDiskBytes: async () => 100 * 1024 * 1024 * 1024,
          },
          ['ar-async']
        )
      ).rejects.toThrow(error);
      expect(vi.mocked(execa)).not.toHaveBeenCalled();
    }
  );

  it('rejects insufficient disk capacity before any Worker command starts', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-bridge', '1.0.0');

    await expect(
      deployAll(
        {
          env: 'test',
          rootDir,
          deploymentStrategy: 'direct',
          readAvailableDiskBytes: async () => 144 * 1024 * 1024,
        },
        ['ar-bridge']
      )
    ).rejects.toMatchObject({ code: 'insufficient_local_disk_space' });
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  it('stops scheduling independent Workers after local disk exhaustion', async () => {
    const rootDir = createTempRoot();
    for (const component of ['ar-bridge', 'ar-userinfo', 'ar-vc']) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }
    const deployedComponents: string[] = [];
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      if (args.includes('deploy')) {
        const component = basename(String(options?.cwd));
        deployedComponents.push(component);
        if (component === 'ar-bridge') {
          throw commandError('ENOSPC: no space left on device, write');
        }
      }
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        concurrency: 1,
        maxRetries: 0,
      },
      ['ar-bridge', 'ar-userinfo', 'ar-vc']
    );

    expect(deployedComponents).toEqual(['ar-bridge']);
    expect(summary.failedCount).toBe(3);
    expect(summary.results.find((result) => result.component === 'ar-bridge')?.error).toContain(
      'no space left on device'
    );
    expect(summary.results.find((result) => result.component === 'ar-userinfo')?.error).toContain(
      'local disk space was exhausted'
    );
    expect(summary.results.find((result) => result.component === 'ar-vc')?.error).toContain(
      'local disk space was exhausted'
    );
  });

  it('does not issue staged rollback after the workspace capability is lost post-promotion', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-lib-core', '1.0.0');
    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    const oldVersionId = '93939393-9393-4393-8393-939393939393';
    const newVersionId = '94949494-9494-4494-8494-949494949494';
    const trafficCommands: string[][] = [];

    workersApi.handle = async (call) => {
      if (call.op === 'deployments.list') {
        return workersApiResult({
          deployments: [
            {
              id: 'staged-baseline',
              versions: [{ version_id: oldVersionId, percentage: 100 }],
            },
          ],
        });
      }
      if (call.op === 'deployments.create') {
        trafficCommands.push(trafficSpecsOf(call));
        await deployConfigLock.release();
      }
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...args];
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: newVersionId })}\n`
        );
      }
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'staged',
        existingComponents: ['ar-lib-core'],
        maxRetries: 3,
        sleep: async () => undefined,
        deployConfigLockProof: deployConfigLock.proof,
      },
      ['ar-lib-core']
    );

    expect(summary.results[0]).toEqual(
      expect.objectContaining({ success: false, trafficCommitted: true })
    );
    expect(summary.results[0].error).toContain(
      'rollback skipped because the deploy-config lock was lost'
    );
    expect(trafficCommands).toHaveLength(1);
    expect(trafficCommands[0]).toContain(`${newVersionId}@100%`);
    expect(trafficCommands[0]).not.toContain(`${oldVersionId}@100%`);
  });

  it('holds the shared Control DB lease around every existing Worker mutation', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-lib-core', '1.0.0');
    const leaseCalls: string[] = [];
    const commandCalls: string[] = [];
    workersApi.handle = (call) => {
      commandCalls.push(call.op);
      return call.op === 'deployments.list'
        ? workersApiResult({
            deployments: [
              {
                id: 'deployment-source',
                versions: [{ version_id: 'version-source', percentage: 100 }],
              },
            ],
          })
        : undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      commandCalls.push(args.join(' '));
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        existingComponents: ['ar-lib-core'],
        deploymentLease: {
          controlDatabaseId: '11111111-1111-1111-1111-111111111111',
          environmentId: 'test',
          actorId: 'setup:test',
          required: true,
          coordinator: fakeDeploymentLeaseCoordinator(leaseCalls),
        },
        beforeWorkerMutations: async () => {
          leaseCalls.push('refresh-generated-bindings');
        },
      },
      ['ar-lib-core']
    );

    expect(summary.failedCount).toBe(0);
    expect(commandCalls.filter((command) => command === 'deployments.list')).toHaveLength(2);
    expect(commandCalls.some((command) => command.includes('wrangler deploy'))).toBe(true);
    expect(leaseCalls).toEqual([
      'refresh-generated-bindings',
      'acquire:test-ar-lib-core:version-source',
      'renew:test-ar-lib-core:1',
      'start:test-ar-lib-core:deployment-source',
      'assert:test-ar-lib-core:2',
      'release:test-ar-lib-core:2',
      'complete:true:',
    ]);
  });

  it('refreshes package configuration before choosing the deployment strategy and baseline', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-lib-core', '1.0.0');
    const commandCalls: string[] = [];
    workersApi.handle = (call) => {
      commandCalls.push(call.op);
      return call.op === 'deployments.list'
        ? workersApiResult({
            deployments: [
              {
                id: 'deployment-source',
                versions: [{ version_id: 'version-source', percentage: 100 }],
              },
            ],
          })
        : undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      commandCalls.push(args.join(' '));
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'staged',
        existingComponents: ['ar-lib-core'],
        deploymentLease: {
          controlDatabaseId: '11111111-1111-1111-1111-111111111111',
          environmentId: 'test',
          actorId: 'setup:test',
          required: true,
          coordinator: fakeDeploymentLeaseCoordinator([]),
        },
        beforeWorkerMutations: async () => {
          writeFileSync(
            join(rootDir, 'packages', 'ar-lib-core', 'wrangler.toml'),
            'name = "test-ar-lib-core"\n\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["SessionStore"]\n' +
              IMMEDIATE_CODE_UPDATE_TOML
          );
          await writeDeploymentArchiveFixture(rootDir, 'test', { refreshMaster: true });
        },
      },
      ['ar-lib-core']
    );

    expect(summary.failedCount).toBe(0);
    expect(commandCalls.some((command) => command.includes('wrangler deploy'))).toBe(true);
    expect(commandCalls.some((command) => command.includes('versions upload'))).toBe(false);
  });

  it('fails closed when a managed environment package config drifts from its generated master', async () => {
    const rootDir = createTempRoot();
    createManagedWorkerPackage(rootDir, 'ar-lib-core', '1.0.0');
    const masterDir = join(rootDir, '.authrim', 'test', 'wrangler');
    mkdirSync(masterDir, { recursive: true });
    writeFileSync(join(rootDir, '.authrim', 'test', 'config.json'), '{}');
    writeFileSync(
      join(masterDir, 'ar-lib-core.toml'),
      readFileSync(join(rootDir, 'packages', 'ar-lib-core', 'wrangler.toml'), 'utf8').replace(
        'test-ar-lib-core',
        'test-ar-lib-core-generated'
      )
    );

    const deployConfigLock = await acquireManagedDeployProof(rootDir);
    try {
      const summary = await deployAll(
        {
          env: 'test',
          rootDir,
          deploymentStrategy: 'direct',
          existingComponents: [],
          deployConfigLockProof: deployConfigLock.proof,
        },
        ['ar-lib-core']
      );

      expect(summary.failedCount).toBe(1);
      expect(summary.results[0].error).toContain('managed_worker_deploy_config_mismatch');
      expect(execa).not.toHaveBeenCalled();
    } finally {
      await deployConfigLock.release();
    }
  });

  it('refuses to upload ar-lib-core from a retained configuration without the immediate strategy', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-lib-core', '1.0.0');
    writeFileSync(
      join(rootDir, 'packages', 'ar-lib-core', 'wrangler.toml'),
      'name = "test-ar-lib-core"\n\n[env.test]\nname = "test-ar-lib-core"\n'
    );

    const summary = await deployAll(
      { env: 'test', rootDir, deploymentStrategy: 'direct', existingComponents: [] },
      ['ar-lib-core']
    );

    expect(summary.failedCount).toBe(1);
    expect(summary.results[0].error).toContain('wrangler_code_update_strategy_missing:ar-lib-core');
    expect(execa).not.toHaveBeenCalled();
  });

  it('leases an absent Worker during a non-bootstrap deployment', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-lib-core', '1.0.0');
    const leaseCalls: string[] = [];
    workersApi.handle = (call) =>
      call.op === 'deployments.list' ? workersApiError(404, 10007, 'Worker not found') : undefined;

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        existingComponents: [],
        deploymentLease: {
          controlDatabaseId: '11111111-1111-1111-1111-111111111111',
          environmentId: 'test',
          actorId: 'setup:test',
          required: true,
          coordinator: fakeDeploymentLeaseCoordinator(leaseCalls),
        },
      },
      ['ar-lib-core']
    );

    expect(summary.failedCount).toBe(0);
    expect(leaseCalls).toEqual([
      'acquire:test-ar-lib-core:__absent__',
      'renew:test-ar-lib-core:1',
      'start:test-ar-lib-core:undefined',
      'assert:test-ar-lib-core:2',
      'release:test-ar-lib-core:2',
      'complete:true:',
    ]);
  });

  it('keeps every core Worker in the deployment plan', async () => {
    const rootDir = createTempRoot();
    for (const component of CORE_WORKER_COMPONENTS) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }

    const summary = await deployAll({ env: 'test', rootDir, dryRun: true });

    expect(summary.failedCount).toBe(0);
    expect(summary.results.map((result) => result.component).sort()).toEqual(
      [...CORE_WORKER_COMPONENTS].sort()
    );
    expect(summary.results.map((result) => result.component)).toContain('ar-agent-access');
  });

  it('fails before mutation when a fresh Control Worker lacks baseline split tokens', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-control', '1.0.0');

    await expect(deployAll({ env: 'test', rootDir }, ['ar-control'])).rejects.toThrow(
      'control_plane_baseline_secrets_missing:RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A,TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID,SMOKE_RPC_SIGNING_JWK_SLOT_A,CLOUDFLARE_D1_API_TOKEN,CLOUDFLARE_WORKERS_API_TOKEN'
    );
    expect(execa).not.toHaveBeenCalled();
  });

  it('allows a fresh Control Worker with baseline split tokens and no optional plugin tokens', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-control', '1.0.0');
    vi.mocked(execa).mockResolvedValue(successfulCommandResult());

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        secrets: {
          RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
          SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          CLOUDFLARE_D1_API_TOKEN: 'd1-token',
          CLOUDFLARE_WORKERS_API_TOKEN: 'workers-token',
        },
      },
      ['ar-control']
    );

    expect(summary.successCount).toBe(1);
    expect(summary.failedCount).toBe(0);
  });

  it('allows a fresh Control Worker without Cloudflare tokens when Automatic provisioning is off', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-control', '1.0.0');
    vi.mocked(execa).mockResolvedValue(successfulCommandResult());

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        automaticProvisioning: false,
        secrets: {
          RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
          SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
        },
      },
      ['ar-control']
    );

    expect(summary.successCount).toBe(1);
    expect(summary.failedCount).toBe(0);
  });

  it('repairs a missing transitive dependency even when the requested Worker already exists', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-plugin-runner', '1.0.0');
    createWorkerPackage(rootDir, 'ar-bridge', '1.0.0');
    createWorkerPackage(rootDir, 'ar-vc', '1.0.0');
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    const started: string[] = [];
    vi.mocked(execa).mockImplementation(async (_command, _args, options) => {
      started.push(basename(String(options?.cwd)));
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        existingComponents: ['ar-lib-core', 'ar-auth'],
        deploymentStrategy: 'auto',
      },
      ['ar-auth']
    );

    // ar-vc is a dependency too: ar-auth binds VC_ISSUER for the wallet sign-in.
    expect(summary.successCount).toBe(4);
    expect(summary.results.map((result) => result.component).sort()).toEqual([
      'ar-auth',
      'ar-bridge',
      'ar-plugin-runner',
      'ar-vc',
    ]);
    expect(started.at(-1)).toBe('ar-auth');
    expect(new Set(started)).toEqual(
      new Set(['ar-plugin-runner', 'ar-bridge', 'ar-vc', 'ar-auth'])
    );
  });

  it('runs the first-deploy dependency DAG with a maximum concurrency of two', async () => {
    const rootDir = createTempRoot();
    const selected = [
      'ar-lib-core',
      'ar-userinfo',
      'ar-bridge',
      'ar-auth',
      'ar-management',
      'ar-token',
      'ar-router',
    ] as const;
    for (const component of selected) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }

    const releases = new Map(
      selected.map((component) => [component, createDeferred<Awaited<ReturnType<typeof execa>>>()])
    );
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;

    vi.mocked(execa).mockImplementation(async (_command, _args, options) => {
      const component = basename(String(options?.cwd));
      const release = releases.get(component as (typeof selected)[number]);
      expect(release).toBeDefined();
      started.push(component);
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        return await release!.promise;
      } finally {
        active--;
      }
    });

    const deployment = deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        concurrency: 2,
      },
      [...selected]
    );

    await vi.waitFor(() => expect(started).toEqual(['ar-lib-core']));
    releases.get('ar-lib-core')!.resolve(successfulCommandResult());

    await vi.waitFor(() => {
      expect(started[0]).toBe('ar-lib-core');
      expect(new Set(started.slice(1))).toEqual(new Set(['ar-bridge', 'ar-token']));
    });
    expect(maxActive).toBe(2);

    // ar-auth is unlocked as soon as ar-bridge completes, even while ar-token is still running.
    releases.get('ar-bridge')!.resolve(successfulCommandResult());
    await vi.waitFor(() => expect(started).toContain('ar-auth'));
    expect(started).not.toContain('ar-management');

    releases.get('ar-auth')!.resolve(successfulCommandResult());
    await vi.waitFor(() => expect(started).toContain('ar-management'));

    expect(started).not.toContain('ar-userinfo');
    releases.get('ar-management')!.resolve(successfulCommandResult());
    await vi.waitFor(() => expect(started).toContain('ar-userinfo'));
    releases.get('ar-userinfo')!.resolve(successfulCommandResult());
    expect(started).not.toContain('ar-router');
    releases.get('ar-token')!.resolve(successfulCommandResult());
    await vi.waitFor(() => expect(started.at(-1)).toBe('ar-router'));
    releases.get('ar-router')!.resolve(successfulCommandResult());

    const summary = await deployment;
    expect(summary.successCount).toBe(selected.length);
    expect(summary.failedCount).toBe(0);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(started.at(-1)).toBe('ar-router');
  });

  it('bootstraps Auth, Bridge and VC, deploys Management, then restores full bindings', async () => {
    const rootDir = createTempRoot();
    const selected = [
      'ar-lib-core',
      'ar-control',
      'ar-plugin-runner',
      'ar-bridge',
      'ar-auth',
      'ar-management',
      'ar-vc',
    ] as const;
    for (const component of selected) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }
    const authDirectory = join(rootDir, 'packages', 'ar-auth');
    const bootstrapPath = join(authDirectory, 'wrangler.bootstrap.toml');
    const bridgeDirectory = join(rootDir, 'packages', 'ar-bridge');
    const bridgeBootstrapPath = join(bridgeDirectory, 'wrangler.bootstrap.toml');
    writeFileSync(
      join(authDirectory, 'wrangler.toml'),
      'name = "test-ar-auth"\n\n[[services]]\nbinding = "ACCOUNT_PROVISIONER"\nservice = "test-ar-management"\n'
    );
    writeFileSync(bootstrapPath, 'name = "test-ar-auth"\n');
    writeFileSync(
      join(bridgeDirectory, 'wrangler.toml'),
      'name = "test-ar-bridge"\n\n[[services]]\nbinding = "EXTERNAL_IDP_ACCOUNT_PROVISIONER"\nservice = "test-ar-management"\n'
    );
    writeFileSync(bridgeBootstrapPath, 'name = "test-ar-bridge"\n');
    const vcDirectory = join(rootDir, 'packages', 'ar-vc');
    const vcBootstrapPath = join(vcDirectory, 'wrangler.bootstrap.toml');
    writeFileSync(
      join(vcDirectory, 'wrangler.toml'),
      'name = "test-ar-vc"\n\n[[services]]\nbinding = "ADMIN_CREDENTIAL_ELIGIBILITY"\nservice = "test-ar-management"\n'
    );
    writeFileSync(vcBootstrapPath, 'name = "test-ar-vc"\n');

    const mutations: Array<{
      component: string;
      bootstrap: 'auth' | 'bridge' | 'vc' | false;
      args: string[];
    }> = [];
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      mutations.push({
        component: basename(String(options?.cwd)),
        bootstrap: commandArgs.includes(bootstrapPath)
          ? 'auth'
          : commandArgs.includes(bridgeBootstrapPath)
            ? 'bridge'
            : commandArgs.includes(vcBootstrapPath)
              ? 'vc'
              : false,
        args: commandArgs,
      });
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        concurrency: 2,
        existingComponents: ['ar-auth', 'ar-bridge'],
        secrets: {
          RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
          SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          CLOUDFLARE_D1_API_TOKEN: 'd1-token',
          CLOUDFLARE_WORKERS_API_TOKEN: 'workers-token',
        },
      },
      [...selected]
    );

    expect(summary.failedCount).toBe(0);
    const authMutations = mutations.filter(({ component }) => component === 'ar-auth');
    expect(authMutations.map(({ component, bootstrap }) => ({ component, bootstrap }))).toEqual([
      { component: 'ar-auth', bootstrap: 'auth' },
      { component: 'ar-auth', bootstrap: false },
    ]);
    const bridgeMutations = mutations.filter(({ component }) => component === 'ar-bridge');
    expect(bridgeMutations.map(({ component, bootstrap }) => ({ component, bootstrap }))).toEqual([
      { component: 'ar-bridge', bootstrap: 'bridge' },
      { component: 'ar-bridge', bootstrap: false },
    ]);
    for (const mutation of mutations) {
      expectOptimizedWorkerUpload(mutation.args);
    }
    const managementIndex = mutations.findIndex(({ component }) => component === 'ar-management');
    expect(managementIndex).toBeGreaterThan(
      mutations.findIndex(
        ({ component, bootstrap }) => component === 'ar-auth' && bootstrap === 'auth'
      )
    );
    expect(managementIndex).toBeLessThan(
      mutations.findIndex(({ component, bootstrap }) => component === 'ar-auth' && !bootstrap)
    );
    expect(managementIndex).toBeGreaterThan(
      mutations.findIndex(
        ({ component, bootstrap }) => component === 'ar-bridge' && bootstrap === 'bridge'
      )
    );
    expect(managementIndex).toBeLessThan(
      mutations.findIndex(({ component, bootstrap }) => component === 'ar-bridge' && !bootstrap)
    );
    const vcMutations = mutations.filter(({ component }) => component === 'ar-vc');
    expect(vcMutations.map(({ component, bootstrap }) => ({ component, bootstrap }))).toEqual([
      { component: 'ar-vc', bootstrap: 'vc' },
      { component: 'ar-vc', bootstrap: false },
    ]);
    expect(managementIndex).toBeGreaterThan(
      mutations.findIndex(({ component, bootstrap }) => component === 'ar-vc' && bootstrap === 'vc')
    );
    expect(managementIndex).toBeLessThan(
      mutations.findIndex(({ component, bootstrap }) => component === 'ar-vc' && !bootstrap)
    );
  });

  it('refuses a VC-only deployment while Management is known to be absent', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-vc', '1.0.0');
    writeFileSync(
      join(rootDir, 'packages', 'ar-vc', 'wrangler.toml'),
      'name = "test-ar-vc"\n\n[[services]]\nbinding = "ADMIN_CREDENTIAL_ELIGIBILITY"\nservice = "test-ar-management"\n'
    );

    await expect(
      deployAll(
        { env: 'test', rootDir, deploymentStrategy: 'direct', existingComponents: ['ar-lib-core'] },
        ['ar-vc']
      )
    ).rejects.toThrow('vc_deploy_requires_management');
    expect(execa).not.toHaveBeenCalled();
  });

  it('deploys VC with full bindings when Management already exists', async () => {
    const rootDir = createTempRoot();
    const selected = [
      'ar-lib-core',
      'ar-control',
      'ar-plugin-runner',
      'ar-bridge',
      'ar-auth',
      'ar-management',
      'ar-vc',
    ] as const;
    for (const component of selected) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }
    const vcDirectory = join(rootDir, 'packages', 'ar-vc');
    const vcBootstrapPath = join(vcDirectory, 'wrangler.bootstrap.toml');
    writeFileSync(
      join(vcDirectory, 'wrangler.toml'),
      'name = "test-ar-vc"\n\n[[services]]\nbinding = "ADMIN_CREDENTIAL_ELIGIBILITY"\nservice = "test-ar-management"\n'
    );
    writeFileSync(vcBootstrapPath, 'name = "test-ar-vc"\n');
    const vcArgs: string[][] = [];
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      if (basename(String(options?.cwd)) === 'ar-vc') vcArgs.push([...(args ?? [])]);
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        concurrency: 2,
        existingComponents: [...selected],
      },
      [...selected]
    );

    expect(summary.failedCount).toBe(0);
    expect(vcArgs).toHaveLength(1);
    expect(vcArgs[0]).not.toContain(vcBootstrapPath);
  });

  it('bootstraps Control on an initial deployment, then restores bindings', async () => {
    const rootDir = createTempRoot();
    const selected = [...CORE_WORKER_COMPONENTS];
    for (const component of selected) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }
    const controlDirectory = join(rootDir, 'packages', 'ar-control');
    const controlBootstrapPath = join(controlDirectory, 'wrangler.bootstrap.toml');
    writeFileSync(
      join(controlDirectory, 'wrangler.toml'),
      'name = "test-ar-control"\n\n[[services]]\nbinding = "SMOKE_AR_AUTH"\nservice = "test-ar-auth"\n'
    );
    writeFileSync(controlBootstrapPath, 'name = "test-ar-control"\n');

    const mutations: Array<{ component: string; config: string | undefined }> = [];
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const configIndex = (args ?? []).indexOf('--config');
      mutations.push({
        component: basename(String(options?.cwd)),
        config: configIndex >= 0 ? args?.[configIndex + 1] : undefined,
      });
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        concurrency: 2,
        existingComponents: [],
        automaticProvisioning: false,
        secrets: {
          RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
          SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          // Every Worker deploys here, so the Lookup HMAC key its consumers require is distributed.
          LOOKUP_HMAC_KEY_SLOT_A: 'lookup-key-a',
          // ... and the token keys the policy service requires.
          OBJECT_ENCRYPTION_ROOT_KEY: 'c'.repeat(64),
          PUBLIC_JWK_JSON: '{"kty":"RSA"}',
        },
      },
      selected
    );

    expect(summary.failedCount).toBe(0);
    expect(mutations.filter(({ component }) => component === 'ar-control')).toEqual([
      { component: 'ar-control', config: controlBootstrapPath },
      { component: 'ar-control', config: 'wrangler.toml' },
    ]);
    expect(mutations.every(({ config }) => config !== undefined)).toBe(true);
  });

  it('keeps a Control-only initial deployment on the bootstrap config for credential setup', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-control', '1.0.0');
    const controlDirectory = join(rootDir, 'packages', 'ar-control');
    const controlBootstrapPath = join(controlDirectory, 'wrangler.bootstrap.toml');
    writeFileSync(
      join(controlDirectory, 'wrangler.toml'),
      'name = "test-ar-control"\n\n[[services]]\nbinding = "SMOKE_AR_AUTH"\nservice = "test-ar-auth"\n'
    );
    writeFileSync(controlBootstrapPath, 'name = "test-ar-control"\n');

    const configs: Array<string | undefined> = [];
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const configIndex = (args ?? []).indexOf('--config');
      configs.push(configIndex >= 0 ? args?.[configIndex + 1] : undefined);
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        existingComponents: [],
        automaticProvisioning: false,
        deferInitialControlSmokeBindingRestore: true,
        secrets: {
          RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
          SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
        },
      },
      ['ar-control']
    );

    expect(summary.failedCount).toBe(0);
    expect(summary.successCount).toBe(1);
    expect(configs).toEqual([controlBootstrapPath]);
  });

  it('retries an incomplete Control-only bootstrap without restoring unavailable smoke bindings', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-control', '1.0.0');
    const controlDirectory = join(rootDir, 'packages', 'ar-control');
    const controlBootstrapPath = join(controlDirectory, 'wrangler.bootstrap.toml');
    writeFileSync(
      join(controlDirectory, 'wrangler.toml'),
      'name = "test-ar-control"\n\n[[services]]\nbinding = "SMOKE_AR_AUTH"\nservice = "test-ar-auth"\n'
    );
    writeFileSync(controlBootstrapPath, 'name = "test-ar-control"\n');

    const configs: Array<string | undefined> = [];
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const configIndex = (args ?? []).indexOf('--config');
      configs.push(configIndex >= 0 ? args?.[configIndex + 1] : undefined);
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        existingComponents: ['ar-control'],
        automaticProvisioning: false,
        deferInitialControlSmokeBindingRestore: true,
        secrets: {
          RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
          SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
        },
      },
      ['ar-control']
    );

    expect(summary.failedCount).toBe(0);
    expect(configs).toEqual([controlBootstrapPath]);
  });

  it('rejects deferred Control smoke restoration outside the initial Control-only contract', async () => {
    const rootDir = createTempRoot();
    for (const component of ['ar-control', 'ar-auth'] as const) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }
    const controlDirectory = join(rootDir, 'packages', 'ar-control');
    writeFileSync(
      join(controlDirectory, 'wrangler.toml'),
      'name = "test-ar-control"\n\n[[services]]\nbinding = "SMOKE_AR_AUTH"\nservice = "test-ar-auth"\n'
    );
    writeFileSync(join(controlDirectory, 'wrangler.bootstrap.toml'), 'name = "test-ar-control"\n');

    await expect(
      deployAll(
        {
          env: 'test',
          rootDir,
          deploymentStrategy: 'direct',
          existingComponents: [],
          automaticProvisioning: false,
          deferInitialControlSmokeBindingRestore: true,
          secrets: {
            RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
            TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
            SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          },
        },
        ['ar-control', 'ar-auth']
      )
    ).rejects.toThrow('initial_control_bootstrap_only_contract_invalid');
    expect(execa).not.toHaveBeenCalled();
  });

  it('keeps the full Control config when every smoke target already exists', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-control', '1.0.0');
    const controlDirectory = join(rootDir, 'packages', 'ar-control');
    const controlBootstrapPath = join(controlDirectory, 'wrangler.bootstrap.toml');
    writeFileSync(
      join(controlDirectory, 'wrangler.toml'),
      'name = "test-ar-control"\n\n[[services]]\nbinding = "SMOKE_AR_AUTH"\nservice = "test-ar-auth"\n'
    );
    writeFileSync(controlBootstrapPath, 'name = "test-ar-control"\n');

    const configs: Array<string | undefined> = [];
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const configIndex = (args ?? []).indexOf('--config');
      configs.push(configIndex >= 0 ? args?.[configIndex + 1] : undefined);
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        existingComponents: [...CORE_WORKER_COMPONENTS],
        automaticProvisioning: false,
        secrets: {
          RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
          SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
        },
      },
      ['ar-control']
    );

    expect(summary.failedCount).toBe(0);
    expect(configs).toEqual(['wrangler.toml']);
    expect(configs).not.toContain(controlBootstrapPath);
  });

  it('reuses the Control bootstrap config while missing smoke targets are deployed', async () => {
    const rootDir = createTempRoot();
    const selected = [...CORE_WORKER_COMPONENTS];
    for (const component of selected) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }
    const controlDirectory = join(rootDir, 'packages', 'ar-control');
    const controlBootstrapPath = join(controlDirectory, 'wrangler.bootstrap.toml');
    writeFileSync(
      join(controlDirectory, 'wrangler.toml'),
      'name = "test-ar-control"\n\n[[services]]\nbinding = "SMOKE_AR_AUTH"\nservice = "test-ar-auth"\n'
    );
    writeFileSync(controlBootstrapPath, 'name = "test-ar-control"\n');

    const mutations: Array<{ component: string; config: string | undefined }> = [];
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const configIndex = (args ?? []).indexOf('--config');
      mutations.push({
        component: basename(String(options?.cwd)),
        config: configIndex >= 0 ? args?.[configIndex + 1] : undefined,
      });
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        concurrency: 2,
        existingComponents: ['ar-control'],
        automaticProvisioning: false,
        secrets: {
          RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
          SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          // Every Worker deploys here, so the Lookup HMAC key its consumers require is distributed.
          LOOKUP_HMAC_KEY_SLOT_A: 'lookup-key-a',
          // ... and the token keys the policy service requires.
          OBJECT_ENCRYPTION_ROOT_KEY: 'c'.repeat(64),
          PUBLIC_JWK_JSON: '{"kty":"RSA"}',
        },
      },
      selected
    );

    expect(summary.failedCount).toBe(0);
    expect(mutations.filter(({ component }) => component === 'ar-control')).toEqual([
      { component: 'ar-control', config: controlBootstrapPath },
      { component: 'ar-control', config: 'wrangler.toml' },
    ]);
  });

  it('fails safe to the full Control config when the existing inventory is unknown', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-control', '1.0.0');
    const controlDirectory = join(rootDir, 'packages', 'ar-control');
    writeFileSync(
      join(controlDirectory, 'wrangler.toml'),
      'name = "test-ar-control"\n\n[[services]]\nbinding = "SMOKE_AR_AUTH"\nservice = "test-ar-auth"\n'
    );
    writeFileSync(join(controlDirectory, 'wrangler.bootstrap.toml'), 'name = "test-ar-control"\n');

    const configs: Array<string | undefined> = [];
    vi.mocked(execa).mockImplementation(async (_command, args) => {
      const configIndex = (args ?? []).indexOf('--config');
      configs.push(configIndex >= 0 ? args?.[configIndex + 1] : undefined);
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        automaticProvisioning: false,
        secrets: {
          RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
          TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key',
          SMOKE_RPC_SIGNING_JWK_SLOT_A: '{"kty":"OKP"}',
        },
      },
      ['ar-control']
    );

    expect(summary.failedCount).toBe(0);
    expect(configs).toEqual(['wrangler.toml']);
  });

  it('waits for the VC service-binding target before deploying management', async () => {
    const rootDir = createTempRoot();
    const selected = ['ar-lib-core', 'ar-bridge', 'ar-auth', 'ar-vc', 'ar-management'] as const;
    for (const component of selected) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }

    const releases = new Map(
      selected.map((component) => [component, createDeferred<Awaited<ReturnType<typeof execa>>>()])
    );
    const started: string[] = [];
    vi.mocked(execa).mockImplementation(async (_command, _args, options) => {
      const component = basename(String(options?.cwd));
      started.push(component);
      return releases.get(component as (typeof selected)[number])!.promise;
    });

    const deployment = deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'direct',
        concurrency: 2,
      },
      [...selected]
    );

    await vi.waitFor(() => expect(started).toEqual(['ar-lib-core']));
    releases.get('ar-lib-core')!.resolve(successfulCommandResult());
    await vi.waitFor(() => {
      expect(started[0]).toBe('ar-lib-core');
      expect(started.slice(1)).toHaveLength(2);
      expect(new Set(started.slice(1))).toEqual(new Set(['ar-bridge', 'ar-vc']));
    });

    // ar-auth binds VC_ISSUER (the wallet sign-in), so it waits for ar-vc as well as ar-bridge.
    releases.get('ar-bridge')!.resolve(successfulCommandResult());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).not.toContain('ar-auth');

    releases.get('ar-vc')!.resolve(successfulCommandResult());
    await vi.waitFor(() => expect(started).toContain('ar-auth'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).not.toContain('ar-management');

    releases.get('ar-auth')!.resolve(successfulCommandResult());
    await vi.waitFor(() => expect(started.at(-1)).toBe('ar-management'));
    releases.get('ar-management')!.resolve(successfulCommandResult());

    const summary = await deployment;
    expect(summary.failedCount).toBe(0);
  });

  describe('ar-bridge and the Workers that forward to it', () => {
    const CALLERS = ['ar-auth', 'ar-management', 'ar-router'] as const;
    const NEW_VERSION = '00000000-0000-4000-8000-000000000001';

    /** The live versions of the callers; `marked` are those whose binding has the props. */
    function live(marked: readonly string[], components: readonly string[], regenerated = true) {
      const rootDir = createTempRoot();
      const promoted: string[] = [];
      for (const component of components) {
        createWorkerPackage(rootDir, component, '1.0.0');
        if (regenerated)
          writeFileSync(
            join(rootDir, 'packages', component, 'wrangler.toml'),
            `name = "test-${component}"\n[env.test.vars]\nEXTERNAL_IDP_CALLER_PROPS = "v1"\n${
              component === 'ar-lib-core' ? IMMEDIATE_CODE_UPDATE_TOML : ''
            }`
          );
      }
      workersApi.handle = (call) => {
        const component = call.workerName.replace(/^test-/u, '');
        if (call.op === 'deployments.create') promoted.push(component);
        if (call.op === 'deployments.list')
          return workersApiResult({
            deployments: [
              { id: 'live', versions: [{ version_id: `old-${component}`, percentage: 100 }] },
            ],
          });
        if (call.op === 'versions.view')
          return versionOfCaller(call.versionId, marked.includes(component));
        return undefined;
      };
      vi.mocked(execa).mockImplementation(async (_command, args, options) => {
        if ((args ?? []).includes('upload'))
          writeFileSync(
            join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
            `${JSON.stringify({ type: 'version-upload', version_id: NEW_VERSION })}\n`
          );
        return successfulCommandResult();
      });
      const options = {
        env: 'test',
        rootDir,
        deploymentStrategy: 'staged' as const,
        existingComponents: CORE_WORKER_COMPONENTS,
      };
      return { options, promoted };
    }

    it('promotes the callers before ar-bridge while they cannot identify themselves', async () => {
      const { options, promoted } = live([], CORE_WORKER_COMPONENTS);
      const summary = await deployAll(options, [...CORE_WORKER_COMPONENTS]);
      expect(summary.failedCount).toBe(0);
      expect(promoted).toHaveLength(CORE_WORKER_COMPONENTS.length);
      for (const caller of CALLERS)
        expect(promoted.indexOf(caller), caller).toBeLessThan(promoted.indexOf('ar-bridge'));
    });

    it.each([
      ['deployAll', []],
      ['deployWorker', []],
      ['deployWorkerGradually', []],
      ['deployAll', ['ar-auth', 'ar-management']],
    ])('refuses ar-bridge alone with %s while only %j have the props', async (how, marked) => {
      const { options, promoted } = live(marked, ['ar-bridge']);
      const left = CALLERS.filter((caller) => !marked.includes(caller)).sort();
      const attempt = async () => {
        if (how === 'deployAll') return deployAll(options, ['ar-bridge']);
        if (how === 'deployWorker') return deployWorker('ar-bridge', options);
        return deployWorkerGradually('ar-bridge', options, { stages: [100] } as never);
      };
      const refused = (await attempt().catch((error: unknown) => error)) as Error;
      expect(refused).toBeInstanceOf(Error);
      const code = /^bridge_deploy_requires_callers:([^:]+):/u.exec(refused.message)?.[1];
      expect(code?.split(',').sort()).toEqual(left);
      expect(promoted).toEqual([]);
      expect(execa).not.toHaveBeenCalled();
    });

    it('deploys ar-bridge alone once every caller has the props', async () => {
      const { options, promoted } = live(CALLERS, ['ar-bridge']);
      expect((await deployAll(options, ['ar-bridge'])).failedCount).toBe(0);
      expect(promoted).toEqual(['ar-bridge']);
    });

    it('refuses callers whose settings were not generated again', async () => {
      const { options, promoted } = live([], CORE_WORKER_COMPONENTS, false);
      await expect(deployAll(options, [...CORE_WORKER_COMPONENTS])).rejects.toThrow(
        'bridge_deploy_requires_regenerated_callers:ar-router,ar-auth,ar-management'
      );
      expect(promoted).toEqual([]);
    });
  });

  it('uploads every staged version before promoting in dependency order and applying triggers', async () => {
    const rootDir = createTempRoot();
    const selected = ['ar-lib-core', 'ar-bridge', 'ar-auth', 'ar-management', 'ar-router'] as const;
    for (const component of selected) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }

    const versionIds = new Map(
      selected.map((component, index) => [
        component,
        `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      ])
    );
    const commandEvents: Array<{
      component: string;
      kind: 'upload' | 'trigger-validation' | 'promote' | 'triggers';
      args: string[];
    }> = [];

    workersApi.handle = (call) => {
      const component = call.workerName.replace(/^test-/u, '');
      if (call.op === 'deployments.create') {
        commandEvents.push({ component, kind: 'promote', args: trafficSpecsOf(call) });
      } else if (call.op === 'deployments.list') {
        return workersApiResult({
          deployments: [
            {
              id: `baseline-${component}`,
              versions: [{ version_id: `old-${component}`, percentage: 100 }],
            },
          ],
        });
      } else if (call.op === 'versions.view') {
        return versionOfCaller(call.versionId, true);
      }
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      const component = basename(String(options?.cwd));
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        commandEvents.push({ component, kind: 'upload', args: commandArgs });
        const outputDirectory = options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY;
        expect(outputDirectory).toBeTypeOf('string');
        writeFileSync(
          join(String(outputDirectory), 'wrangler-output.ndjson'),
          `${JSON.stringify({
            type: 'version-upload',
            version: 1,
            worker_name: `test-${component}`,
            version_id: versionIds.get(component as (typeof selected)[number]),
          })}\n`
        );
      } else if (commandArgs.includes('triggers')) {
        commandEvents.push({
          component,
          kind: commandArgs.includes('--dry-run') ? 'trigger-validation' : 'triggers',
          args: commandArgs,
        });
      }
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'staged',
        existingComponents: CORE_WORKER_COMPONENTS,
        concurrency: 2,
      },
      [...selected]
    );

    expect(summary.successCount).toBe(selected.length);
    expect(summary.failedCount).toBe(0);
    const lastUploadIndex = commandEvents.findLastIndex((event) => event.kind === 'upload');
    const firstPromotionIndex = commandEvents.findIndex((event) => event.kind === 'promote');
    expect(lastUploadIndex).toBeGreaterThanOrEqual(0);
    expect(firstPromotionIndex).toBeGreaterThan(lastUploadIndex);
    const lastValidationIndex = commandEvents.findLastIndex(
      (event) => event.kind === 'trigger-validation'
    );
    const firstTriggerIndex = commandEvents.findIndex((event) => event.kind === 'triggers');
    const lastPromotionIndex = commandEvents.findLastIndex((event) => event.kind === 'promote');
    expect(firstPromotionIndex).toBeGreaterThan(lastValidationIndex);
    expect(firstTriggerIndex).toBeGreaterThan(lastPromotionIndex);

    expect(commandEvents.filter((event) => event.kind === 'upload')).toHaveLength(selected.length);
    for (const event of commandEvents.filter((candidate) => candidate.kind === 'upload')) {
      expectOptimizedWorkerUpload(event.args);
    }
    expect(
      commandEvents.filter((event) => event.kind === 'promote').map((event) => event.component)
    ).toEqual([...selected]);
    expect(
      commandEvents.filter((event) => event.kind === 'triggers').map((event) => event.component)
    ).toEqual([...selected]);

    for (const event of commandEvents.filter((candidate) => candidate.kind === 'promote')) {
      expect(event.args).toEqual([
        `${versionIds.get(event.component as (typeof selected)[number])}@100%`,
      ]);
    }
    for (const event of commandEvents.filter((candidate) => candidate.kind === 'triggers')) {
      expect(event.args).not.toContain('--minify');
      expect(event.args).not.toContain('--upload-source-maps');
    }
  });

  it('does not promote any staged version when one upload fails', async () => {
    const rootDir = createTempRoot();
    const selected = ['ar-auth', 'ar-token'] as const;
    for (const component of selected) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }

    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = args ?? [];
      const component = basename(String(options?.cwd));
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        if (component === 'ar-auth') {
          throw commandError('400 Invalid Worker module');
        }
        const outputDirectory = options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY;
        writeFileSync(
          join(String(outputDirectory), 'wrangler-output.ndjson'),
          `${JSON.stringify({
            type: 'version-upload',
            version: 1,
            worker_name: `test-${component}`,
            version_id: '00000000-0000-4000-8000-000000000001',
          })}\n`
        );
      }
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        deploymentStrategy: 'staged',
        existingComponents: ['ar-lib-core', 'ar-plugin-runner', 'ar-bridge', 'ar-vc', ...selected],
        concurrency: 2,
      },
      [...selected]
    );

    expect(summary.successCount).toBe(0);
    expect(summary.failedCount).toBe(selected.length);
    expect(workersApi.callsOf('deployments.create')).toHaveLength(0);
    expect(vi.mocked(execa).mock.calls.some(([, args]) => args?.includes('triggers'))).toBe(false);
  });

  it('rolls back already-started staged promotions and never applies real triggers on failure', async () => {
    const rootDir = createTempRoot();
    const selected = ['ar-lib-core', 'ar-token'] as const;
    for (const component of selected) {
      createWorkerPackage(rootDir, component, '1.0.0');
    }
    const trafficCommands: Array<{ component: string; args: string[] }> = [];
    const realTriggers: string[] = [];

    workersApi.handle = (call) => {
      const component = call.workerName.replace(/^test-/u, '');
      if (call.op === 'deployments.list') {
        return workersApiResult({
          deployments: [{ versions: [{ version_id: `old-${component}`, percentage: 100 }] }],
        });
      }
      if (call.op === 'deployments.create') {
        const specs = trafficSpecsOf(call);
        trafficCommands.push({ component, args: specs });
        if (component === 'ar-token' && specs.includes('new-ar-token@100%')) {
          return workersApiError(400, 10021, 'invalid deployment');
        }
      }
      return undefined;
    };
    vi.mocked(execa).mockImplementation(async (_command, args, options) => {
      const commandArgs = [...(args ?? [])];
      const component = basename(String(options?.cwd));
      if (commandArgs.includes('versions') && commandArgs.includes('upload')) {
        writeFileSync(
          join(String(options?.env?.WRANGLER_OUTPUT_FILE_DIRECTORY), 'wrangler-output.ndjson'),
          `${JSON.stringify({ type: 'version-upload', version_id: `new-${component}` })}\n`
        );
      } else if (commandArgs.includes('triggers') && !commandArgs.includes('--dry-run')) {
        realTriggers.push(component);
      }
      return successfulCommandResult();
    });

    const summary = await deployAll(
      {
        env: 'test',
        rootDir,
        existingComponents: CORE_WORKER_COMPONENTS,
        deploymentStrategy: 'staged',
        concurrency: 2,
      },
      [...selected]
    );

    expect(summary.successCount).toBe(0);
    expect(summary.failedCount).toBe(2);
    expect(realTriggers).toEqual([]);
    expect(
      trafficCommands.map(({ component, args }) => [
        component,
        args.find((argument) => argument.endsWith('%')),
      ])
    ).toEqual([
      ['ar-lib-core', 'new-ar-lib-core@100%'],
      ['ar-token', 'new-ar-token@100%'],
      ['ar-token', 'old-ar-token@100%'],
      ['ar-lib-core', 'old-ar-lib-core@100%'],
    ]);
    expect(summary.results.every((result) => result.error?.includes('Rolled back'))).toBe(true);
  });

  it('skips dependent Workers after a critical Worker fails', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-lib-core', '1.0.0');
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    vi.mocked(execa).mockRejectedValue(new Error('invalid D1 binding'));

    const result = await deployAll(
      {
        env: 'test',
        rootDir,
        maxRetries: 1,
        retryDelayMs: 1,
      },
      ['ar-lib-core', 'ar-auth']
    );

    expect(result.failedCount).toBe(2);
    expect(result.results.map((item) => item.component)).toEqual(['ar-lib-core', 'ar-auth']);
    expect(result.results[1]).toEqual(
      expect.objectContaining({
        success: false,
        error: 'Skipped because dependency ar-lib-core failed',
      })
    );
    expect(vi.mocked(execa)).toHaveBeenCalledTimes(1);
  });
});

describe('Worker REST calls in the deploy retry', () => {
  it('waits for the Cloudflare Retry-After before retrying a rate-limited Worker read', async () => {
    const rootDir = createTempRoot();
    const sleep = vi.fn(async () => undefined);
    let listCalls = 0;
    workersApi.handle = (call) => {
      if (call.op !== 'secrets.list') return undefined;
      listCalls++;
      return listCalls === 1
        ? workersApiError(429, 971, 'Please wait and consider throttling', '7')
        : workersApiResult([{ name: 'OTP_HMAC_SECRET', type: 'secret_text' }]);
    };

    await expect(
      listDeployedWorkerSecretNames(
        { env: 'test', rootDir, sleep, maxRetries: 2, maxRetryDelayMs: 60_000 },
        'ar-auth'
      )
    ).resolves.toEqual(new Set(['OTP_HMAC_SECRET']));
    expect(listCalls).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    const [[delayMs]] = sleep.mock.calls as unknown as [[number]];
    expect(delayMs).toBeGreaterThan(6_000);
    expect(delayMs).toBeLessThanOrEqual(7_000);
  });

  it('resends a failed Worker mutation only through the deploy retry, never inside the REST layer', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    let bulkCalls = 0;
    workersApi.handle = (call) => {
      if (call.op === 'secrets.list') {
        return workersApiResult([{ name: 'ADMIN_API_SECRET', type: 'secret_text' }]);
      }
      if (call.op === 'secrets.bulk') {
        bulkCalls++;
        return bulkCalls === 1 ? workersApiError(503, 7010, 'Service unavailable') : undefined;
      }
      if (call.op === 'deployments.list') {
        return workersApiResult({
          deployments: [
            { id: 'cleanup', versions: [{ version_id: 'cleanup-v2', percentage: 100 }] },
          ],
        });
      }
      return undefined;
    };

    await expect(
      cleanupLegacyStaticSecrets(
        { env: 'test', rootDir, maxRetries: 2, retryDelayMs: 0, sleep: async () => undefined },
        ['ar-auth']
      )
    ).resolves.toEqual({ failures: [], activeVersionIds: { 'ar-auth': 'cleanup-v2' } });
    // One send per deploy attempt: the 503 is retried by the deploy retry, not by the transport.
    expect(bulkCalls).toBe(2);
  });

  it('does not resend a secret delete whose outcome is unknown once the names are gone', async () => {
    const rootDir = createTempRoot();
    createWorkerPackage(rootDir, 'ar-auth', '1.0.0');
    let bulkCalls = 0;
    workersApi.handle = (call) => {
      if (call.op === 'secrets.list') {
        // The first delete committed even though its response was lost.
        return workersApiResult(
          bulkCalls === 0 ? [{ name: 'ADMIN_API_SECRET', type: 'secret_text' }] : []
        );
      }
      if (call.op === 'secrets.bulk') {
        bulkCalls++;
        return new Promise(() => undefined);
      }
      if (call.op === 'deployments.list') {
        return workersApiResult({
          deployments: [
            { id: 'cleanup', versions: [{ version_id: 'cleanup-v2', percentage: 100 }] },
          ],
        });
      }
      return undefined;
    };

    await expect(
      cleanupLegacyStaticSecrets(
        { env: 'test', rootDir, maxRetries: 3, retryDelayMs: 0, sleep: async () => undefined },
        ['ar-auth']
      )
    ).resolves.toEqual({ failures: [], activeVersionIds: { 'ar-auth': 'cleanup-v2' } });
    expect(bulkCalls).toBe(1);
  });

  it('cancels an in-flight Worker REST call with the deployment signal', async () => {
    const rootDir = createTempRoot();
    const controller = new AbortController();
    const reason = new Error('Deployment cancelled by the operator');
    workersApi.handle = () => {
      controller.abort(reason);
      return new Promise(() => undefined);
    };

    await expect(
      listDeployedWorkerSecretNames(
        { env: 'test', rootDir, signal: controller.signal, maxRetries: 3 },
        'ar-auth'
      )
    ).rejects.toBe(reason);
    expect(workersApi.calls).toHaveLength(1);
    expect(workersApi.calls[0]?.signal?.aborted).toBe(true);
  });
});
