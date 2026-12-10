import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cfConfigSourceDigest, toCfWorkerConfig } from '../core/cf-worker-config.js';
import {
  cfBootstrapConfigFile,
  readCfWorkerDeployDocument,
  stageCfWorkerDeployFiles,
} from '../core/cf-worker-deploy.js';
import { getEnvironmentPaths } from '../core/paths.js';
import { bootstrapWranglerOptions, toToml } from '../core/wrangler.js';
import {
  BOOTSTRAP_WORKER_COMPONENTS,
  getMasterCfBootstrapConfigPath,
  writeBootstrapWorkerConfigs,
} from '../core/wrangler-sync.js';
import {
  archiveResourceIds,
  createArchiveTestConfig,
  generateArchiveTestWrangler,
} from './fixtures/log-archive.js';

let rootDir: string;
const packagesDir = () => join(rootDir, 'packages');
const envPaths = () => getEnvironmentPaths({ baseDir: rootDir, env: 'test' });
const bootstrapToml = (component: string) =>
  join(packagesDir(), component, 'wrangler.bootstrap.toml');

async function write(components: readonly (typeof BOOTSTRAP_WORKER_COMPONENTS)[number][]) {
  const config = createArchiveTestConfig('test');
  config.components.adminUi = false;
  await writeBootstrapWorkerConfigs({
    baseDir: rootDir,
    env: 'test',
    packagesDir: packagesDir(),
    config,
    resourceIds: archiveResourceIds(config, { d1: {}, kv: {} }),
    components,
  });
  return config;
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'authrim-cf-bootstrap-'));
  for (const component of BOOTSTRAP_WORKER_COMPONENTS) {
    await mkdir(join(packagesDir(), component, 'node_modules', 'wrangler'), { recursive: true });
    await writeFile(
      join(packagesDir(), component, 'node_modules', 'wrangler', 'package.json'),
      '{"name":"wrangler"}'
    );
  }
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe('the bootstrap configurations of a first deployment', () => {
  it('writes the TOML into the package and its cf form beside the master files', async () => {
    const config = await write(BOOTSTRAP_WORKER_COMPONENTS);

    for (const component of BOOTSTRAP_WORKER_COMPONENTS) {
      const expected = generateArchiveTestWrangler(
        component,
        config,
        archiveResourceIds(config, { d1: {}, kv: {} }),
        undefined,
        bootstrapWranglerOptions(component)
      );
      const toml = await readFile(bootstrapToml(component), 'utf8');
      expect(toml, component).toBe(toToml(expected, 'test'));
      expect(
        JSON.parse(await readFile(getMasterCfBootstrapConfigPath(envPaths(), component), 'utf8')),
        component
      ).toEqual({
        worker: toCfWorkerConfig(expected),
        generatedFrom: { wranglerTomlSha256: cfConfigSourceDigest(toml) },
      });
    }
  });

  it('leaves out the bindings whose targets a first deployment has not uploaded yet', async () => {
    const config = await write(['ar-auth']);
    const full = toCfWorkerConfig(
      generateArchiveTestWrangler('ar-auth', config, archiveResourceIds(config, { d1: {}, kv: {} }))
    );
    const bootstrap = await readCfWorkerDeployDocument({
      rootDir,
      env: 'test',
      component: 'ar-auth',
      bootstrapConfigFile: bootstrapToml('ar-auth'),
    });

    expect(Object.keys(full.env)).toContain('ACCOUNT_PROVISIONER');
    expect(Object.keys(bootstrap.worker.env)).not.toContain('ACCOUNT_PROVISIONER');
    expect(Object.keys(full.env).filter((name) => name !== 'ACCOUNT_PROVISIONER')).toEqual(
      Object.keys(bootstrap.worker.env)
    );
  });

  it('writes only the listed Workers whose package exists', async () => {
    await rm(join(packagesDir(), 'ar-vc'), { recursive: true });
    await write(['ar-auth', 'ar-vc']);

    expect(existsSync(bootstrapToml('ar-auth'))).toBe(true);
    expect(existsSync(bootstrapToml('ar-bridge'))).toBe(false);
    expect(existsSync(getMasterCfBootstrapConfigPath(envPaths(), 'ar-bridge'))).toBe(false);
    expect(existsSync(getMasterCfBootstrapConfigPath(envPaths(), 'ar-vc'))).toBe(false);
  });

  it('stages the bootstrap document as the settings cf reads', async () => {
    await write(['ar-auth']);
    const packageDir = join(packagesDir(), 'ar-auth');

    const { configFile } = await stageCfWorkerDeployFiles({
      rootDir,
      env: 'test',
      component: 'ar-auth',
      packageDir,
      bootstrapConfigFile: bootstrapToml('ar-auth'),
    });

    expect(configFile).toBe('cloudflare.test.json');
    const staged = JSON.parse(await readFile(join(packageDir, configFile), 'utf8'));
    expect(Object.keys(staged.worker.env)).not.toContain('ACCOUNT_PROVISIONER');
    expect(staged.worker.name).toBe('test-ar-auth');
  });

  it('refuses a cf form made from another bootstrap TOML, or none', async () => {
    await write(['ar-auth']);
    const input = {
      rootDir,
      env: 'test',
      component: 'ar-auth' as const,
      bootstrapConfigFile: bootstrapToml('ar-auth'),
    };
    await writeFile(bootstrapToml('ar-auth'), '# edited\n', { flag: 'a' });
    await expect(readCfWorkerDeployDocument(input)).rejects.toThrow(
      'cf_worker_config_stale:ar-auth'
    );

    await rm(getMasterCfBootstrapConfigPath(envPaths(), 'ar-auth'));
    await expect(readCfWorkerDeployDocument(input)).rejects.toThrow(
      'cf_worker_config_missing:ar-auth'
    );
  });

  it('accepts only the bootstrap file Setup writes, for a Worker that has one', () => {
    const packageDir = join(packagesDir(), 'ar-auth');
    expect(cfBootstrapConfigFile(packageDir, 'ar-auth', undefined)).toBeUndefined();
    expect(cfBootstrapConfigFile(packageDir, 'ar-auth', 'wrangler.bootstrap.toml')).toBe(
      bootstrapToml('ar-auth')
    );
    expect(cfBootstrapConfigFile(packageDir, 'ar-auth', bootstrapToml('ar-auth'))).toBe(
      bootstrapToml('ar-auth')
    );
    expect(() => cfBootstrapConfigFile(packageDir, 'ar-auth', 'wrangler.other.toml')).toThrow(
      'cf_worker_deploy_config_file_unsupported:ar-auth'
    );
    expect(() => cfBootstrapConfigFile(packageDir, 'ar-auth', bootstrapToml('ar-vc'))).toThrow(
      'cf_worker_deploy_config_file_unsupported:ar-auth'
    );
    expect(() =>
      cfBootstrapConfigFile(join(packagesDir(), 'ar-token'), 'ar-token', 'wrangler.bootstrap.toml')
    ).toThrow('cf_worker_deploy_config_file_unsupported:ar-token');
  });
});
