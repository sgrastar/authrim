import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getEnvironmentPaths } from '../core/paths.js';
import {
  archiveResourceIds,
  createArchiveTestConfig,
  selectScheduledArchive,
} from './fixtures/log-archive.js';

vi.mock('../core/cloudflare.js', () => ({ getWorkersSubdomain: async () => null }));
vi.mock('../core/cf-worker-config.js', () => ({
  serializeCfProjectConfig: () => {
    throw new Error('cf_config_duplicate_binding:DB');
  },
}));

describe('saveMasterWranglerConfigs when a setting has no cf form', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('still saves the TOML when the older cf copy cannot be removed', async () => {
    const { saveMasterWranglerConfigs, getMasterCfConfigPath, getMasterWranglerPath } =
      await import('../core/wrangler-sync.js');
    dir = await mkdtemp(join(tmpdir(), 'authrim-cf-config-'));
    const config = createArchiveTestConfig('test');
    config.components.adminUi = false;
    selectScheduledArchive(config);
    const envPaths = getEnvironmentPaths({ baseDir: dir, env: 'test' });
    // A directory where the file belongs: `rm` without `recursive` fails on it.
    await mkdir(getMasterCfConfigPath(envPaths, 'ar-discovery'), { recursive: true });

    const result = await saveMasterWranglerConfigs(
      config,
      archiveResourceIds(config, { d1: {}, kv: {} }),
      { baseDir: dir, env: 'test', validateCapabilities: false, components: ['ar-discovery'] }
    );

    expect(result).toMatchObject({ success: true, errors: [] });
    expect(result.files).toEqual([getMasterWranglerPath(envPaths, 'ar-discovery')]);
  });

  it('still saves the TOML, removes an older cf copy and says why', async () => {
    const { saveMasterWranglerConfigs, getMasterCfConfigPath, getMasterWranglerPath } =
      await import('../core/wrangler-sync.js');
    dir = await mkdtemp(join(tmpdir(), 'authrim-cf-config-'));
    const config = createArchiveTestConfig('test');
    config.components.adminUi = false;
    selectScheduledArchive(config);
    const envPaths = getEnvironmentPaths({ baseDir: dir, env: 'test' });
    await mkdir(envPaths.wrangler, { recursive: true });
    const cfPath = getMasterCfConfigPath(envPaths, 'ar-discovery');
    await writeFile(cfPath, '{"stale":true}\n');
    const progress: string[] = [];

    const result = await saveMasterWranglerConfigs(
      config,
      archiveResourceIds(config, { d1: {}, kv: {} }),
      {
        baseDir: dir,
        env: 'test',
        validateCapabilities: false,
        components: ['ar-discovery'],
        onProgress: (message) => progress.push(message),
      }
    );

    expect(result).toMatchObject({ success: true, errors: [] });
    expect(existsSync(getMasterWranglerPath(envPaths, 'ar-discovery'))).toBe(true);
    expect(existsSync(cfPath)).toBe(false);
    expect(progress).toContain(
      '  ar-discovery: cf configuration not written (cf_config_duplicate_binding:DB)'
    );
  });

  it('fails the generation for an environment that deploys with cf', async () => {
    const { saveMasterWranglerConfigs, getMasterCfConfigPath } =
      await import('../core/wrangler-sync.js');
    dir = await mkdtemp(join(tmpdir(), 'authrim-cf-config-'));
    const config = createArchiveTestConfig('test');
    config.components.adminUi = false;
    selectScheduledArchive(config);
    const envPaths = getEnvironmentPaths({ baseDir: dir, env: 'test' });
    await mkdir(envPaths.wrangler, { recursive: true });
    await writeFile(
      envPaths.lock,
      JSON.stringify({
        version: '1.0.0',
        env: 'test',
        createdAt: '2026-12-10T00:00:00.000Z',
        d1: {},
        kv: {},
        workerDeploy: { tool: 'cf', switchedAt: '2026-12-10T00:00:00.000Z' },
      })
    );
    const cfPath = getMasterCfConfigPath(envPaths, 'ar-discovery');
    await writeFile(cfPath, '{"stale":true}\n');

    const result = await saveMasterWranglerConfigs(
      config,
      archiveResourceIds(config, { d1: {}, kv: {} }),
      { baseDir: dir, env: 'test', validateCapabilities: false, components: ['ar-discovery'] }
    );

    expect(result.success).toBe(false);
    expect(result.errors).toEqual(['ar-discovery: cf_config_duplicate_binding:DB']);
    // The earlier copy is gone either way: it would name another TOML than the one just written.
    expect(existsSync(cfPath)).toBe(false);
  });

  it('fails the generation for a new environment that will deploy with cf', async () => {
    const { saveMasterWranglerConfigs } = await import('../core/wrangler-sync.js');
    dir = await mkdtemp(join(tmpdir(), 'authrim-cf-config-'));
    const config = createArchiveTestConfig('test');
    config.components.adminUi = false;
    selectScheduledArchive(config);
    const input = {
      baseDir: dir,
      env: 'test',
      validateCapabilities: false,
      components: ['ar-discovery' as const],
    };
    const resources = archiveResourceIds(config, { d1: {}, kv: {} });

    // No lock yet: a new environment's lock is saved after its settings, so the caller says
    // which tool it is about to record.
    const result = await saveMasterWranglerConfigs(config, resources, {
      ...input,
      workerDeployTool: 'cf',
    });
    expect(result.success).toBe(false);
    expect(result.errors).toEqual(['ar-discovery: cf_config_duplicate_binding:DB']);

    const wrangler = await saveMasterWranglerConfigs(config, resources, {
      ...input,
      workerDeployTool: 'wrangler',
    });
    expect(wrangler).toMatchObject({ success: true, errors: [] });
  });
});
