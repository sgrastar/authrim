/**
 * PR A0 follow-ups:
 * - the cf deployment path refuses `<env>-ar-lib-core` (fail closed) because cf cannot carry the
 *   immediate Durable Object code update strategy; every other Worker is not affected;
 * - every deploying or updating path makes the lock carry the token family id through one shared
 *   function that persists a generated id and keeps an existing one.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertCfCodeUpdateStrategy } from '../core/cf-worker-deploy.js';
import { toCfWorkerConfig } from '../core/cf-worker-config.js';
import { createLockFile, saveLockFile } from '../core/lock.js';
import { ensureLockTokenFamilyIdPersisted } from '../core/lock-token-family.js';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe('cf deployment of the shared Durable Object Worker', () => {
  const base = {
    name: 'test-ar-lib-core',
    compatibility_date: '2024-01-01',
    compatibility_flags: [] as string[],
    main: 'src/index.ts',
    workers_dev: true,
    vars: {},
    durable_objects: {
      bindings: [{ name: 'LOCAL', class_name: 'LocalStore', script_name: '' }],
      code_update_strategy: { mode: 'immediate' as const },
    },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['LocalStore'] }],
  };

  it('carries the immediate strategy into the cf document', () => {
    const document = toCfWorkerConfig(base as never);
    expect(document.unsafe).toEqual({
      metadata: { code_update_strategy: { mode: 'immediate' } },
    });
  });

  it('leaves a Worker without a strategy without one', () => {
    const { code_update_strategy: _omit, ...durableObjects } = base.durable_objects;
    expect(
      toCfWorkerConfig({ ...base, name: 'test-ar-token', durable_objects: durableObjects } as never)
        .unsafe
    ).toBeUndefined();
    expect(
      toCfWorkerConfig({ ...base, durable_objects: undefined } as never).unsafe
    ).toBeUndefined();
  });

  it('refuses ar-lib-core when the document about to be sent has no immediate strategy', () => {
    const withStrategy = { worker: toCfWorkerConfig(base as never) };
    expect(() => assertCfCodeUpdateStrategy('ar-lib-core', withStrategy as never)).not.toThrow();
    const stripped = { worker: { ...withStrategy.worker, unsafe: undefined } };
    expect(() => assertCfCodeUpdateStrategy('ar-lib-core', stripped as never)).toThrow(
      'cf_worker_code_update_strategy_missing:ar-lib-core'
    );
    const deferred = {
      worker: {
        ...withStrategy.worker,
        unsafe: { metadata: { code_update_strategy: { mode: 'deferred', max_delay: 300 } } },
      },
    };
    expect(() => assertCfCodeUpdateStrategy('ar-lib-core', deferred as never)).toThrow(
      'cf_worker_code_update_strategy_missing:ar-lib-core'
    );
  });

  it('does not ask other Workers for one', () => {
    expect(() =>
      assertCfCodeUpdateStrategy('ar-token', { worker: { name: 'x', env: {} } } as never)
    ).not.toThrow();
  });
});

describe('ensureLockTokenFamilyIdPersisted', () => {
  async function lockPath(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'authrim-family-'));
    dirs.push(dir);
    return join(dir, 'lock.json');
  }
  const baseLock = () => createLockFile('test', { d1: [], kv: [], queues: [], r2: [] });

  it('generates and saves an id when the lock has none, once', async () => {
    const path = await lockPath();
    const lock = await ensureLockTokenFamilyIdPersisted(baseLock(), path);
    expect(lock.tokenFamilyId).toMatch(/^[A-Za-z0-9_-]{22}$/u);
    const saved = JSON.parse(await readFile(path, 'utf8')) as { tokenFamilyId: string };
    expect(saved.tokenFamilyId).toBe(lock.tokenFamilyId);
    const again = await ensureLockTokenFamilyIdPersisted(lock, path);
    expect(again.tokenFamilyId).toBe(lock.tokenFamilyId);
  });

  it('keeps an existing id and writes nothing', async () => {
    const path = await lockPath();
    const existing = { ...baseLock(), tokenFamilyId: 'AAAAAAAAAAAAAAAAAAAAAA' };
    await saveLockFile(existing, path);
    const before = await readFile(path, 'utf8');
    const lock = await ensureLockTokenFamilyIdPersisted(existing, path);
    expect(lock.tokenFamilyId).toBe('AAAAAAAAAAAAAAAAAAAAAA');
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it('refuses an invalid existing list without printing it', async () => {
    await expect(
      ensureLockTokenFamilyIdPersisted({ ...baseLock(), tokenFamilyId: 'short' }, '/x')
    ).rejects.toThrow('token_family_id_invalid');
  });

  it('does not write on a dry run, and needs a path otherwise', async () => {
    const path = await lockPath();
    const lock = await ensureLockTokenFamilyIdPersisted(baseLock(), path, { dryRun: true });
    expect(lock.tokenFamilyId).toBeDefined();
    await expect(readFile(path, 'utf8')).rejects.toThrow();
    await expect(ensureLockTokenFamilyIdPersisted(baseLock(), undefined)).rejects.toThrow(
      'token_family_id_lock_path_required'
    );
  });
});

describe('CLI init resource ids carry the lock family id into the generated configurations', () => {
  const idA = 'AAAAAAAAAAAAAAAAAAAAAA';

  async function generate(baseDir: string, tokenFamilyId: string | undefined) {
    const { withLockTokenFamilyId } = await import('../core/lock-token-family.js');
    const { saveMasterWranglerConfigs, getMasterWranglerPath } =
      await import('../core/wrangler-sync.js');
    const { getEnvironmentPaths } = await import('../core/paths.js');
    const { createArchiveTestConfig: createDefaultConfig, archiveResourceIds } =
      await import('./fixtures/log-archive.js');
    const config = createDefaultConfig('test');
    config.components.adminUi = false;
    const ids = withLockTokenFamilyId(archiveResourceIds(config, { d1: {}, kv: {} }), {
      tokenFamilyId,
    });
    const result = await saveMasterWranglerConfigs(config, ids as never, {
      baseDir,
      env: 'test',
      components: ['ar-auth'],
      validateCapabilities: false,
    });
    const path = getMasterWranglerPath(getEnvironmentPaths({ baseDir, env: 'test' }), 'ar-auth');
    return { result, path };
  }

  it('writes the lock id, and a retry with the recovered id succeeds', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'authrim-init-family-'));
    dirs.push(baseDir);
    const { ensureLockTokenFamilyIdRecovered } = await import('../core/lock-token-family.js');
    const first = await generate(baseDir, idA);
    expect(first.result.success).toBe(true);
    expect(await readFile(first.path, 'utf-8')).toContain(`AUTHRIM_TOKEN_FAMILY_ID = "${idA}"`);
    // The lock was never saved: the retry recovers the id from the masters and emits the same one.
    const lock = await ensureLockTokenFamilyIdRecovered(
      createLockFile('test', { d1: [], kv: [], queues: [], r2: [] } as never),
      {
        baseDir,
        env: 'test',
      }
    );
    expect(lock.tokenFamilyId).toBe(idA);
    const retry = await generate(baseDir, lock.tokenFamilyId);
    expect(retry.result.success).toBe(true);
    // Dropping the id is the removal the append-only check refuses.
    const dropped = await generate(baseDir, undefined);
    expect(dropped.result.success).toBe(false);
    expect(dropped.result.errors.join()).toContain('token_family_id_mismatch');
    // Three configuration generations behind cold dynamic imports: slow on a busy runner.
  }, 60_000);
});
