import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setCfEntryForTesting } from '../core/cf-cli.js';
import {
  CF_CONFIG_LOADER_SOURCE,
  cfConfigSourceDigest,
  cfWranglerBuildConfigSource,
} from '../core/cf-worker-config.js';
import {
  cfPrebuildInvocation,
  cfWorkerCommandArgs,
  cfWorkerCommandInvocation,
  readCfWorkerDeployDocument,
  resolveWorkerDeployTool,
  stageCfWorkerDeployFiles,
  switchWorkerDeployTool,
  withNewEnvironmentWorkerDeploy,
} from '../core/cf-worker-deploy.js';
import { AuthrimLockSchema, loadLockFile, workerDeployToolOfLock } from '../core/lock.js';
import { MANAGED_WORKER_DEPLOY_BUILD_COMMAND } from '../core/managed-worker-deploy.js';
import { getEnvironmentPaths } from '../core/paths.js';

const TOML = 'main = "src/index.ts"\n\n[env.test]\nname = "test-ar-discovery"\n';
const WORKER = {
  name: 'test-ar-discovery',
  compatibilityDate: '2024-09-23',
  compatibilityFlags: ['nodejs_compat'],
  entrypoint: 'src/index.ts',
  workersDev: false,
  env: {
    ISSUER_URL: { type: 'text', value: 'https://issuer.example' },
    SETTINGS: { type: 'kv', id: 'kv-1' },
  },
};

let rootDir: string;
let packageDir: string;

async function writeMaster(
  input: { toml?: string | null; document?: unknown; digestOf?: string } = {}
): Promise<void> {
  const directory = getEnvironmentPaths({ baseDir: rootDir, env: 'test' }).wrangler;
  await mkdir(directory, { recursive: true });
  const toml = input.toml === undefined ? TOML : input.toml;
  if (toml !== null) await writeFile(join(directory, 'ar-discovery.toml'), toml);
  if (input.document !== null) {
    await writeFile(
      join(directory, 'ar-discovery.cf.json'),
      typeof input.document === 'string'
        ? input.document
        : JSON.stringify(
            input.document ?? {
              worker: WORKER,
              generatedFrom: { wranglerTomlSha256: cfConfigSourceDigest(input.digestOf ?? TOML) },
            }
          )
    );
  }
}

/** A workspace whose install hoists Wrangler to the root, as this repository's does. */
async function installHoistedWrangler(): Promise<string> {
  const installed = join(rootDir, 'node_modules', 'wrangler');
  await mkdir(installed, { recursive: true });
  await writeFile(join(installed, 'package.json'), JSON.stringify({ name: 'wrangler' }));
  return installed;
}

async function writeLock(extra: Record<string, unknown> = {}): Promise<string> {
  const path = getEnvironmentPaths({ baseDir: rootDir, env: 'test' }).lock;
  await mkdir(join(rootDir, '.authrim', 'test'), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      version: '1.0.0',
      env: 'test',
      createdAt: '2026-12-10T00:00:00.000Z',
      d1: {},
      kv: {},
      ...extra,
    })
  );
  return path;
}

const input = () => ({ rootDir, env: 'test', component: 'ar-discovery' as const });
const stage = (vars?: Record<string, string>) =>
  stageCfWorkerDeployFiles({ ...input(), packageDir, vars });

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'authrim-cf-deploy-'));
  packageDir = join(rootDir, 'packages', 'ar-discovery');
  await mkdir(packageDir, { recursive: true });
  await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: 'x' }));
  setCfEntryForTesting('/opt/cf/bin/cf');
});

afterEach(async () => {
  setCfEntryForTesting(null);
  await rm(rootDir, { recursive: true, force: true });
});

describe('the master cf document of a Worker', () => {
  it('is accepted when it was converted with the current master wrangler.toml', async () => {
    await writeMaster();
    await expect(readCfWorkerDeployDocument(input())).resolves.toMatchObject({ worker: WORKER });
  });

  it.each([
    ['no cf document', { document: null }, 'cf_worker_config_missing:ar-discovery'],
    ['no master wrangler.toml', { toml: null }, 'cf_worker_config_missing:ar-discovery'],
    ['a document that is not JSON', { document: '{' }, 'cf_worker_config_invalid:ar-discovery'],
    ['a document without a Worker', { document: {} }, 'cf_worker_config_invalid:ar-discovery'],
    ['a document that is null', { document: 'null' }, 'cf_worker_config_invalid:ar-discovery'],
    [
      'a Worker without bindings',
      { document: { worker: { name: 'test-ar-discovery' } } },
      'cf_worker_config_invalid:ar-discovery',
    ],
    [
      'a document converted with another wrangler.toml',
      { digestOf: 'main = "old.ts"\n' },
      'cf_worker_config_stale:ar-discovery',
    ],
    [
      'a document that does not say what it was converted with',
      { document: { worker: WORKER } },
      'cf_worker_config_stale:ar-discovery',
    ],
    [
      "another Worker's document",
      {
        document: {
          worker: { ...WORKER, name: 'prod-ar-discovery' },
          generatedFrom: { wranglerTomlSha256: cfConfigSourceDigest(TOML) },
        },
      },
      'cf_worker_config_name_mismatch:ar-discovery',
    ],
  ])('is refused for %s, and nothing is written', async (_name, master, error) => {
    await installHoistedWrangler();
    await writeMaster(master);
    await expect(readCfWorkerDeployDocument(input())).rejects.toThrow(error);
    await expect(stage()).rejects.toThrow(error);
    expect(existsSync(join(packageDir, 'cloudflare.config.ts'))).toBe(false);
    expect(existsSync(join(packageDir, 'cloudflare.test.json'))).toBe(false);
    expect(existsSync(join(packageDir, 'wrangler.config.ts'))).toBe(false);
    expect(existsSync(join(packageDir, 'node_modules'))).toBe(false);
  });
});

describe('staging a cf deployment', () => {
  it('writes the loader, the document and the build settings into the package', async () => {
    await installHoistedWrangler();
    await writeMaster();

    await expect(stage()).resolves.toEqual({ configFile: 'cloudflare.test.json' });

    expect(await readFile(join(packageDir, 'cloudflare.config.ts'), 'utf8')).toBe(
      CF_CONFIG_LOADER_SOURCE
    );
    expect(await readFile(join(packageDir, 'wrangler.config.ts'), 'utf8')).toBe(
      cfWranglerBuildConfigSource({
        command: MANAGED_WORKER_DEPLOY_BUILD_COMMAND,
        minify: true,
        uploadSourceMaps: true,
      })
    );
    expect(JSON.parse(await readFile(join(packageDir, 'cloudflare.test.json'), 'utf8'))).toEqual({
      worker: WORKER,
      generatedFrom: { wranglerTomlSha256: cfConfigSourceDigest(TOML) },
    });
  });

  it('replaces generated variables with the ones this deployment overrides', async () => {
    await installHoistedWrangler();
    await writeMaster();

    await stage({ ISSUER_URL: 'https://override.example', NEW_VAR: 'x' });

    const staged = JSON.parse(readFileSync(join(packageDir, 'cloudflare.test.json'), 'utf8'));
    expect(staged.worker.env).toEqual({
      ISSUER_URL: { type: 'text', value: 'https://override.example' },
      SETTINGS: { type: 'kv', id: 'kv-1' },
      NEW_VAR: { type: 'text', value: 'x' },
    });
    // The master copy is what the next deployment starts from again.
    const master = getEnvironmentPaths({ baseDir: rootDir, env: 'test' }).wrangler;
    expect(JSON.parse(readFileSync(join(master, 'ar-discovery.cf.json'), 'utf8')).worker).toEqual(
      WORKER
    );
  });

  it.each([
    [{ SETTINGS: 'x' }, 'cf_worker_config_var_replaces_binding:SETTINGS'],
    [{ 'A.B': 'x' }, 'cf_worker_config_unsupported_var_name:A.B'],
  ])('refuses the override %j', async (vars, error) => {
    await installHoistedWrangler();
    await writeMaster();
    await expect(stage(vars)).rejects.toThrow(error);
    expect(existsSync(join(packageDir, 'cloudflare.test.json'))).toBe(false);
  });

  it('keeps an own-named override that JSON would otherwise drop', async () => {
    await installHoistedWrangler();
    await writeMaster();
    await stage(JSON.parse('{"__proto__":"kept"}') as Record<string, string>);
    const text = readFileSync(join(packageDir, 'cloudflare.test.json'), 'utf8');
    expect(text).toContain('"__proto__"');
    expect(
      Object.getOwnPropertyDescriptor(JSON.parse(text).worker.env, '__proto__')?.value
    ).toEqual({ type: 'text', value: 'kept' });
  });

  it('links the hoisted Wrangler where cf looks for it', async () => {
    const installed = await installHoistedWrangler();
    await writeMaster();

    await stage();

    const local = join(packageDir, 'node_modules', 'wrangler');
    expect(lstatSync(local).isSymbolicLink()).toBe(true);
    expect(realpathSync(local)).toBe(realpathSync(installed));
    // A second deployment finds it and leaves it alone.
    await stage();
    expect(realpathSync(local)).toBe(realpathSync(installed));
  });

  it('replaces a link that leads nowhere', async () => {
    const installed = await installHoistedWrangler();
    await writeMaster();
    const local = join(packageDir, 'node_modules', 'wrangler');
    await mkdir(join(packageDir, 'node_modules'), { recursive: true });
    await symlink(join(rootDir, 'gone'), local, 'junction');

    await stage();

    expect(realpathSync(local)).toBe(realpathSync(installed));
  });

  it("leaves the package's own Wrangler alone", async () => {
    await installHoistedWrangler();
    await writeMaster();
    const local = join(packageDir, 'node_modules', 'wrangler');
    await mkdir(local, { recursive: true });
    await writeFile(join(local, 'package.json'), JSON.stringify({ name: 'wrangler' }));

    await stage();

    expect(lstatSync(local).isSymbolicLink()).toBe(false);
  });

  it('stops before writing anything when Wrangler is not installed', async () => {
    await writeMaster();
    // Resolution must not find the Wrangler of the repository these tests run in.
    const isolated = await mkdtemp(join(tmpdir(), 'authrim-cf-nowrangler-'));
    try {
      const isolatedPackage = join(isolated, 'packages', 'ar-discovery');
      await mkdir(isolatedPackage, { recursive: true });
      await writeFile(join(isolatedPackage, 'package.json'), JSON.stringify({ name: 'x' }));
      await expect(
        stageCfWorkerDeployFiles({ ...input(), packageDir: isolatedPackage })
      ).rejects.toThrow('cf_worker_build_tool_not_installed:ar-discovery');
      expect(existsSync(join(isolatedPackage, 'cloudflare.test.json'))).toBe(false);
    } finally {
      await rm(isolated, { recursive: true, force: true });
    }
  });
});

describe('cf Worker commands', () => {
  it('deploy an existing Build Output when asked to', () => {
    expect(cfWorkerCommandArgs('test', { kind: 'deploy', prebuilt: true })).toEqual([
      'deploy',
      '--prebuilt',
      '--mode',
      'test',
      '--provision=false',
    ]);
    expect(cfWorkerCommandArgs('test', { kind: 'versions create', prebuilt: true })).toEqual([
      'workers',
      'versions',
      'create',
      '--prebuilt',
      '--mode',
      'test',
    ]);
    expect(
      cfWorkerCommandArgs('test', { kind: 'triggers deploy', prebuilt: true, dryRun: true })
    ).toEqual(['workers', 'triggers', 'deploy', '--prebuilt', '--mode', 'test', '--dry-run']);
  });

  it('bundle a package with the program cf builds with, in the same mode', () => {
    const build = cfPrebuildInvocation('/repo/packages/ar-login-ui', 'test');
    expect(build.file).toBe(process.execPath);
    expect(build.args).toEqual([
      join('/repo/packages/ar-login-ui', 'node_modules', 'wrangler', 'bin', 'cf-wrangler.js'),
      'build',
      '--mode',
      'test',
    ]);
    expect(build.env).toMatchObject({ CF_DELEGATION: '1', NO_COLOR: '1' });
    expect(() => cfPrebuildInvocation('/repo/packages/ar-login-ui', 'local')).toThrow(
      'cf_config_reserved_environment_name:local'
    );
  });

  it('stand in for the Wrangler deployment commands', () => {
    expect(cfWorkerCommandArgs('test', { kind: 'deploy', secretsFile: '/tmp/s.json' })).toEqual([
      'deploy',
      '--mode',
      'test',
      '--provision=false',
      '--secrets-file',
      '/tmp/s.json',
    ]);
    expect(cfWorkerCommandArgs('test', { kind: 'deploy' })).toEqual([
      'deploy',
      '--mode',
      'test',
      '--provision=false',
    ]);
    expect(
      cfWorkerCommandArgs('test', { kind: 'versions create', secretsFile: '/tmp/s.json' })
    ).toEqual(['workers', 'versions', 'create', '--mode', 'test', '--secrets-file', '/tmp/s.json']);
    expect(cfWorkerCommandArgs('test', { kind: 'triggers deploy' })).toEqual([
      'workers',
      'triggers',
      'deploy',
      '--mode',
      'test',
    ]);
    expect(cfWorkerCommandArgs('test', { kind: 'triggers deploy', dryRun: true })).toEqual([
      'workers',
      'triggers',
      'deploy',
      '--mode',
      'test',
      '--dry-run',
    ]);
  });

  it('refuse an environment name cf could read as something else', () => {
    for (const env of ['--force', 'a b', 'Test', '../x', '']) {
      expect(() => cfWorkerCommandArgs(env, { kind: 'deploy' })).toThrow(
        'cf_config_invalid_environment_name'
      );
    }
  });

  it('start the pinned cf with the running Node and no hand-over to another cf', () => {
    const cf = cfWorkerCommandInvocation('test', { kind: 'deploy' }, { TICKET: 'x' });
    expect(cf.file).toBe(process.execPath);
    expect(cf.args).toEqual(['/opt/cf/bin/cf', 'deploy', '--mode', 'test', '--provision=false']);
    expect(cf.env).toMatchObject({ CF_DELEGATION: '1', NO_COLOR: '1', TICKET: 'x' });
  });

  it('never hand cf another Worker name than the one in the document', () => {
    // Windows reads environment names without regard to case, so every spelling goes.
    const names = ['CLOUDFLARE_CI_OVERRIDE_WORKER_NAME', 'cloudflare_ci_override_worker_name'];
    for (const name of names) process.env[name] = 'someone-elses-worker';
    try {
      const cf = cfWorkerCommandInvocation('test', { kind: 'deploy' });
      expect(
        Object.keys(cf.env).filter((name) => /^cloudflare_ci_override_worker_name$/iu.test(name))
      ).toEqual([]);
    } finally {
      for (const name of names) delete process.env[name];
    }
  });
});

describe('the CLI an environment deploys its core Workers with', () => {
  it('is Wrangler unless the lock records cf', async () => {
    expect(workerDeployToolOfLock(null)).toBe('wrangler');
    expect(workerDeployToolOfLock({})).toBe('wrangler');
    await expect(resolveWorkerDeployTool({ rootDir, env: 'test' })).resolves.toBe('wrangler');
    await writeLock();
    await expect(resolveWorkerDeployTool({ rootDir, env: 'test' })).resolves.toBe('wrangler');
    await writeLock({ workerDeploy: { tool: 'cf', switchedAt: '2026-12-10T00:00:00.000Z' } });
    await expect(resolveWorkerDeployTool({ rootDir, env: 'test' })).resolves.toBe('cf');
  });

  it('survives a lock being read and written again', () => {
    const parsed = AuthrimLockSchema.parse({
      env: 'test',
      createdAt: '2026-12-10T00:00:00.000Z',
      workerDeploy: { tool: 'cf', switchedAt: '2026-12-10T00:00:00.000Z' },
    });
    expect(parsed.workerDeploy).toEqual({ tool: 'cf', switchedAt: '2026-12-10T00:00:00.000Z' });
    expect(() =>
      AuthrimLockSchema.parse({
        env: 'test',
        createdAt: '2026-12-10T00:00:00.000Z',
        workerDeploy: { tool: 'other', switchedAt: '2026-12-10T00:00:00.000Z' },
      })
    ).toThrow();
  });
});

describe('switching the deploy tool', () => {
  const deployed = { workers: { 'ar-discovery': { name: 'test-ar-discovery' } } };
  const now = new Date('2026-12-10T01:02:03.000Z');

  it('records cf for a deployed environment and deploys nothing', async () => {
    const lockPath = await writeLock(deployed);
    await writeMaster();

    const result = await switchWorkerDeployTool({ baseDir: rootDir, env: 'test', tool: 'cf', now });

    expect(result).toEqual({ previous: 'wrangler', current: 'cf', changed: true, notReady: [] });
    const lock = await loadLockFile({ path: lockPath });
    expect(lock?.workerDeploy).toEqual({ tool: 'cf', switchedAt: '2026-12-10T01:02:03.000Z' });
    expect(lock?.workers).toEqual(deployed.workers);
    expect(existsSync(join(packageDir, 'cloudflare.test.json'))).toBe(false);
  });

  it('says which deployed Workers have no usable cf settings yet', async () => {
    await writeLock(deployed);
    await writeMaster({ digestOf: 'other' });

    const result = await switchWorkerDeployTool({ baseDir: rootDir, env: 'test', tool: 'cf', now });

    expect(result.changed).toBe(true);
    expect(result.notReady).toEqual([
      { component: 'ar-discovery', reason: 'cf_worker_config_stale:ar-discovery' },
    ]);
  });

  it('changes nothing when the tool is already recorded', async () => {
    const lockPath = await writeLock({
      ...deployed,
      workerDeploy: { tool: 'cf', switchedAt: '2026-12-01T00:00:00.000Z' },
    });
    await writeMaster();
    const before = readFileSync(lockPath, 'utf8');

    const result = await switchWorkerDeployTool({ baseDir: rootDir, env: 'test', tool: 'cf', now });

    expect(result).toMatchObject({ previous: 'cf', current: 'cf', changed: false });
    expect(readFileSync(lockPath, 'utf8')).toBe(before);
  });

  it('records a switch back to Wrangler', async () => {
    const lockPath = await writeLock({
      ...deployed,
      workerDeploy: { tool: 'cf', switchedAt: '2026-12-01T00:00:00.000Z' },
    });

    const result = await switchWorkerDeployTool({
      baseDir: rootDir,
      env: 'test',
      tool: 'wrangler',
      now,
    });

    expect(result).toEqual({ previous: 'cf', current: 'wrangler', changed: true, notReady: [] });
    expect((await loadLockFile({ path: lockPath }))?.workerDeploy).toEqual({
      tool: 'wrangler',
      switchedAt: '2026-12-10T01:02:03.000Z',
    });
  });

  it('refuses an environment that does not exist', async () => {
    await expect(
      switchWorkerDeployTool({ baseDir: rootDir, env: 'test', tool: 'cf' })
    ).rejects.toThrow('environment_not_found:test');
  });

  it('refuses an environment whose name cf does not accept as a mode', async () => {
    const path = getEnvironmentPaths({ baseDir: rootDir, env: 'local' }).lock;
    await mkdir(join(rootDir, '.authrim', 'local'), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        version: '1.0.0',
        env: 'local',
        createdAt: '2026-12-10T00:00:00.000Z',
        d1: {},
        kv: {},
        ...deployed,
      })
    );
    await expect(
      switchWorkerDeployTool({ baseDir: rootDir, env: 'local', tool: 'cf' })
    ).rejects.toThrow('cf_config_reserved_environment_name:local');
    expect((await loadLockFile({ path }))?.workerDeploy).toBeUndefined();
  });

  it('records cf for an environment that is not deployed yet', async () => {
    const lockPath = await writeLock();
    const result = await switchWorkerDeployTool({
      baseDir: rootDir,
      env: 'test',
      tool: 'cf',
      now: new Date('2026-12-10T05:00:00.000Z'),
    });
    // Nothing is deployed, so no Worker's settings can be behind: its first deployment
    // generates them and uses cf from the start.
    expect(result).toEqual({ previous: 'wrangler', current: 'cf', changed: true, notReady: [] });
    expect((await loadLockFile({ path: lockPath }))?.workerDeploy).toEqual({
      tool: 'cf',
      switchedAt: '2026-12-10T05:00:00.000Z',
    });
  });
});

describe('the deploy tool of a new environment', () => {
  const lock = () => ({ version: '1.0.0', env: 'test', d1: {}, kv: {} });
  const now = new Date('2026-12-10T08:00:00.000Z');

  it('records cf when cf can run here', () => {
    expect(
      withNewEnvironmentWorkerDeploy(lock(), { now, cli: 'cf', cfAvailable: () => true })
    ).toEqual({
      ...lock(),
      workerDeploy: { tool: 'cf', switchedAt: '2026-12-10T08:00:00.000Z' },
    });
  });

  it('keeps Wrangler where cf is not installed or the operator chose Wrangler', () => {
    const result = withNewEnvironmentWorkerDeploy(lock(), { now, cli: 'wrangler' });
    expect(result).toEqual(lock());
    expect(workerDeployToolOfLock(result)).toBe('wrangler');
  });

  it('keeps Wrangler for an environment name cf cannot take as a mode', () => {
    expect(
      withNewEnvironmentWorkerDeploy(
        { ...lock(), env: 'local' },
        { now, cli: 'cf', cfAvailable: () => true }
      )
    ).toEqual({ ...lock(), env: 'local' });
  });

  it('never changes a record that is already there', () => {
    const recorded = {
      ...lock(),
      workerDeploy: { tool: 'wrangler' as const, switchedAt: '2026-12-01T00:00:00.000Z' },
    };
    expect(
      withNewEnvironmentWorkerDeploy(recorded, { now, cli: 'cf', cfAvailable: () => true })
    ).toBe(recorded);
  });

  it('follows the CLI Setup signs in with when none is given', () => {
    setCfEntryForTesting('/opt/authrim-test/cf/bin/cf');
    const previous = process.env.AUTHRIM_CLOUDFLARE_CLI;
    try {
      process.env.AUTHRIM_CLOUDFLARE_CLI = 'wrangler';
      expect(withNewEnvironmentWorkerDeploy(lock(), { now })).toEqual(lock());
      process.env.AUTHRIM_CLOUDFLARE_CLI = 'cf';
      expect(
        workerDeployToolOfLock(
          withNewEnvironmentWorkerDeploy(lock(), { now, cfAvailable: () => true })
        )
      ).toBe('cf');
      // cf mode on the operator's own API token, without cf installed: the environment keeps Wrangler.
      expect(withNewEnvironmentWorkerDeploy(lock(), { now, cfAvailable: () => false })).toEqual(
        lock()
      );
    } finally {
      if (previous === undefined) delete process.env.AUTHRIM_CLOUDFLARE_CLI;
      else process.env.AUTHRIM_CLOUDFLARE_CLI = previous;
      setCfEntryForTesting(null);
    }
  });
});
