import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CF_CONFIG_LOADER_SOURCE,
  cfConfigSourceDigest,
  cfEnvironmentConfigFileName,
  cfWranglerBuildConfigSource,
  serializeCfProjectConfig,
  toCfUiWorkerConfig,
  toCfWorkerConfig,
} from '../core/cf-worker-config.js';
import { generateUiWorkersWranglerConfig, type WranglerConfig } from '../core/wrangler.js';
import { WORKER_COMPONENTS } from '../core/naming.js';
import { getEnvironmentPaths } from '../core/paths.js';
import {
  archiveResourceIds,
  createArchiveTestConfig,
  generateArchiveTestWrangler,
  selectScheduledArchive,
} from './fixtures/log-archive.js';

vi.mock('../core/cloudflare.js', () => ({ getWorkersSubdomain: async () => null }));

const base = (): WranglerConfig => ({
  name: 'test-ar-x',
  main: 'src/index.ts',
  compatibility_date: '2024-09-23',
  compatibility_flags: ['nodejs_compat'],
  workers_dev: false,
  vars: {},
});

describe('toCfWorkerConfig', () => {
  // The expected document is what `cf migrate` (cf 1.0.0) produces from the TOML `toToml` writes
  // for the same settings; the two were compared for every Worker of three real environments.
  it('converts every setting Setup generates', () => {
    const config: WranglerConfig = {
      ...base(),
      placement: { mode: 'smart' },
      limits: { cpu_ms: 30000, subrequests: 500 },
      version_metadata: { binding: 'VER' },
      worker_loaders: [{ binding: 'LOADER' }],
      kv_namespaces: [{ binding: 'KV', id: 'kv-id', preview_id: 'ignored' }],
      d1_databases: [{ binding: 'DB', database_name: 'db-name', database_id: 'db-id' }],
      hyperdrive: [{ binding: 'HD', id: 'hd-id' }],
      r2_buckets: [{ binding: 'R2', bucket_name: 'bucket' }],
      pipelines: [{ binding: 'PL', stream: 'stream-id' }],
      durable_objects: {
        bindings: [
          { name: 'LOCAL', class_name: 'LocalStore' },
          { name: 'REMOTE', class_name: 'RemoteStore', script_name: 'test-ar-lib-core' },
        ],
      },
      migrations: [
        { tag: 'v1', new_sqlite_classes: ['LocalStore'] },
        { tag: 'v2', new_sqlite_classes: ['UnboundStore'] },
        { tag: 'v3' },
      ],
      vars: { A: 'one', EMPTY: '' },
      routes: [
        { pattern: 'login.example.com', custom_domain: true },
        { pattern: '*.example.com/*', zone_name: 'example.com' },
        { pattern: 'plain.example.com/*' },
      ],
      triggers: { crons: ['*/5 * * * *'] },
      queues: {
        producers: [{ queue: 'q', binding: 'Q_OUT' }],
        consumers: [
          {
            queue: 'q',
            max_batch_size: 10,
            max_batch_timeout: 5,
            max_retries: 3,
            dead_letter_queue: 'dlq',
          },
          { queue: 'q2', max_retries: 0 },
        ],
      },
      services: [
        { binding: 'SVC', service: 'test-ar-auth', entrypoint: 'Entry', props: { n: 2, ok: true } },
        { binding: 'PLAIN', service: 'test-ar-router' },
      ],
      send_email: [
        { name: 'MAIL_ANY' },
        { name: 'MAIL_ONE', destination_address: 'ops@example.com' },
        {
          name: 'MAIL_LIST',
          allowed_destination_addresses: ['a@example.com'],
          allowed_sender_addresses: ['no-reply@example.com'],
        },
      ],
    };

    expect(toCfWorkerConfig(config)).toEqual({
      name: 'test-ar-x',
      compatibilityDate: '2024-09-23',
      compatibilityFlags: ['nodejs_compat'],
      entrypoint: 'src/index.ts',
      workersDev: false,
      placement: { mode: 'smart' },
      limits: { cpuMs: 30000, subrequests: 500 },
      domains: ['login.example.com'],
      triggers: [
        { type: 'fetch', pattern: '*.example.com/*', zone: 'example.com' },
        { type: 'fetch', pattern: 'plain.example.com/*' },
        { type: 'scheduled', schedule: '*/5 * * * *' },
        {
          type: 'queue',
          name: 'q',
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          deadLetterQueue: 'dlq',
        },
        { type: 'queue', name: 'q2', maxRetries: 0 },
      ],
      env: {
        A: { type: 'text', value: 'one' },
        KV: { type: 'kv', id: 'kv-id' },
        DB: { type: 'd1', id: 'db-id', name: 'db-name' },
        R2: { type: 'r2', name: 'bucket' },
        HD: { type: 'hyperdrive', id: 'hd-id' },
        PL: { type: 'pipeline', streamId: 'stream-id' },
        Q_OUT: { type: 'queue', name: 'q' },
        LOCAL: { type: 'durable-object', worker: 'test-ar-x', exportName: 'LocalStore' },
        REMOTE: { type: 'durable-object', worker: 'test-ar-lib-core', exportName: 'RemoteStore' },
        SVC: {
          type: 'worker',
          worker: 'test-ar-auth',
          exportName: 'Entry',
          props: { n: 2, ok: true },
        },
        PLAIN: { type: 'worker', worker: 'test-ar-router' },
        MAIL_ANY: { type: 'send-email' },
        MAIL_ONE: { type: 'send-email', destinationAddress: 'ops@example.com' },
        MAIL_LIST: {
          type: 'send-email',
          allowedDestinationAddresses: ['a@example.com'],
          allowedSenderAddresses: ['no-reply@example.com'],
        },
        VER: { type: 'version-metadata' },
        LOADER: { type: 'worker-loader' },
      },
      exports: {
        LocalStore: { type: 'durable-object', storage: 'sqlite' },
        UnboundStore: { type: 'durable-object', storage: 'sqlite' },
      },
    });
  });

  it('leaves optional sections out of a minimal Worker', () => {
    expect(toCfWorkerConfig(base())).toEqual({
      name: 'test-ar-x',
      compatibilityDate: '2024-09-23',
      compatibilityFlags: ['nodejs_compat'],
      entrypoint: 'src/index.ts',
      workersDev: false,
      env: {},
    });
  });

  it('reads an empty script name as this Worker, as the TOML does', () => {
    const converted = toCfWorkerConfig({
      ...base(),
      durable_objects: { bindings: [{ name: 'LOCAL', class_name: 'LocalStore', script_name: '' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['LocalStore'] }],
    });
    expect(converted.env.LOCAL).toMatchObject({ worker: 'test-ar-x' });
    expect(() =>
      toCfWorkerConfig({
        ...base(),
        durable_objects: { bindings: [{ name: 'LOCAL', class_name: 'Missing', script_name: '' }] },
        migrations: [{ tag: 'v1', new_sqlite_classes: ['LocalStore'] }],
      })
    ).toThrow('cf_config_durable_object_class_not_declared:Missing');
  });

  it('declares no Durable Object when the history was left out', () => {
    const converted = toCfWorkerConfig({
      ...base(),
      durable_objects: { bindings: [{ name: 'LOCAL', class_name: 'LocalStore' }] },
    });
    expect(converted.exports).toBeUndefined();
    expect(converted.env.LOCAL).toEqual({
      type: 'durable-object',
      worker: 'test-ar-x',
      exportName: 'LocalStore',
    });
  });

  it.each([
    [
      'a local class the history never creates',
      {
        durable_objects: { bindings: [{ name: 'LOCAL', class_name: 'Missing' }] },
        migrations: [{ tag: 'v1', new_sqlite_classes: ['Other'] }],
      },
      'cf_config_durable_object_class_not_declared:Missing',
    ],
    [
      'two bindings with one name',
      {
        vars: { DB: 'x' },
        d1_databases: [{ binding: 'DB', database_name: 'n', database_id: 'i' }],
      },
      'cf_config_duplicate_binding:DB',
    ],
    [
      'a binding named like an Object.prototype member twice',
      { vars: { toString: 'x' }, kv_namespaces: [{ binding: 'toString', id: 'i' }] },
      'cf_config_duplicate_binding:toString',
    ],
    [
      'a variable name TOML would nest',
      { vars: { 'A.B': 'x' } },
      'cf_config_unsupported_var_name:A.B',
    ],
    [
      'both forms of an email destination',
      {
        send_email: [
          {
            name: 'MAIL',
            destination_address: 'a@example.com',
            allowed_destination_addresses: ['b@example.com'],
          },
        ],
      },
      'cf_config_send_email_destination_conflict:MAIL',
    ],
    [
      'a placement cf has no word for',
      { placement: { mode: 'targeted' } },
      'cf_config_unsupported_placement:targeted',
    ],
  ])('refuses %s', (_name, extra, message) => {
    expect(() => toCfWorkerConfig({ ...base(), ...extra } as WranglerConfig)).toThrow(message);
  });

  it('converts every Worker of a generated environment', () => {
    const config = createArchiveTestConfig('test');
    config.components.adminUi = false;
    for (const component of WORKER_COMPONENTS) {
      const generated = generateArchiveTestWrangler(component, config, { d1: {}, kv: {} });
      const converted = toCfWorkerConfig(generated);
      const expectedBindings =
        Object.values(generated.vars).filter(Boolean).length +
        (generated.kv_namespaces?.length ?? 0) +
        (generated.d1_databases?.length ?? 0) +
        (generated.r2_buckets?.length ?? 0) +
        (generated.hyperdrive?.length ?? 0) +
        (generated.pipelines?.length ?? 0) +
        (generated.queues?.producers?.length ?? 0) +
        (generated.durable_objects?.bindings.length ?? 0) +
        (generated.services?.length ?? 0) +
        (generated.send_email?.length ?? 0) +
        (generated.worker_loaders?.length ?? 0) +
        (generated.version_metadata ? 1 : 0);
      expect(Object.keys(converted.env), component).toHaveLength(expectedBindings);
      expect(converted.name).toBe(generated.name);
      // The build command is not part of the document; cf takes it from wrangler.config.ts.
      expect(JSON.stringify(converted)).not.toContain('guard-managed-worker-deploy');
    }
  });

  it('keeps a binding or class named __proto__ as a real entry', () => {
    const converted = toCfWorkerConfig({
      ...base(),
      hyperdrive: [{ binding: '__proto__', id: 'hd-id' }],
      migrations: [{ tag: 'v1', new_sqlite_classes: ['__proto__'] }],
    });
    expect(Object.hasOwn(converted.env, '__proto__')).toBe(true);
    expect(Object.hasOwn(converted.exports!, '__proto__')).toBe(true);
    const text = serializeCfProjectConfig({
      ...base(),
      hyperdrive: [{ binding: '__proto__', id: 'hd-id' }],
    });
    expect(text).toContain('"__proto__": {');
    expect(() =>
      toCfWorkerConfig({
        ...base(),
        hyperdrive: [{ binding: '__proto__', id: 'a' }],
        kv_namespaces: [{ binding: '__proto__', id: 'b' }],
      })
    ).toThrow('cf_config_duplicate_binding:__proto__');
  });

  it('serialises one environment as a document with the Worker under `worker`', () => {
    const text = serializeCfProjectConfig({ ...base(), vars: { A: 'say "hi"' } });
    expect(text.endsWith('\n')).toBe(true);
    expect(JSON.parse(text)).toEqual({
      worker: toCfWorkerConfig({ ...base(), vars: { A: 'say "hi"' } }),
    });
  });
});

describe('cf configuration files', () => {
  it('names the environment file and refuses names that could leave the package', () => {
    expect(cfEnvironmentConfigFileName('test-2')).toBe('cloudflare.test-2.json');
    for (const bad of ['', '../x', 'a/b', 'A', '-a', 'a.b']) {
      expect(() => cfEnvironmentConfigFileName(bad)).toThrow('cf_config_invalid_environment_name');
    }
  });

  it('writes a loader that holds no settings and checks the mode before reading', () => {
    expect(CF_CONFIG_LOADER_SOURCE).toContain("from 'cf/config'");
    expect(CF_CONFIG_LOADER_SOURCE).toContain('`./cloudflare.${mode}.json`');
    expect(CF_CONFIG_LOADER_SOURCE.indexOf('.test(mode)')).toBeLessThan(
      CF_CONFIG_LOADER_SOURCE.indexOf('readFileSync(')
    );
    // The same rule as `cfEnvironmentConfigFileName`.
    expect(CF_CONFIG_LOADER_SOURCE).toContain('/^[a-z0-9][a-z0-9-]*$/u');
    // What the document records about its origin is not handed to cf.
    expect(CF_CONFIG_LOADER_SOURCE).toContain('return { worker };');
  });

  it('records which wrangler.toml a document was converted with', () => {
    const stored = JSON.parse(serializeCfProjectConfig(base(), 'name = "x"\n'));
    expect(stored.generatedFrom).toEqual({
      wranglerTomlSha256: cfConfigSourceDigest('name = "x"\n'),
    });
    expect(cfConfigSourceDigest('name = "x"\n')).toMatch(/^[0-9a-f]{64}$/u);
    expect(cfConfigSourceDigest('name = "y"\n')).not.toBe(cfConfigSourceDigest('name = "x"\n'));
    expect(JSON.parse(serializeCfProjectConfig(base()))).not.toHaveProperty('generatedFrom');
  });

  it('quotes the build command in the Wrangler build file', () => {
    const source = cfWranglerBuildConfigSource({
      command: 'node "../../scripts/guard.mjs" `x` ${y}',
    });
    expect(source).toContain("from 'wrangler/experimental-config'");
    expect(source).toContain(
      `build: { command: ${JSON.stringify('node "../../scripts/guard.mjs" `x` ${y}')} }`
    );
    expect(source).toContain('minify: false,');
    expect(source).toContain('uploadSourceMaps: false,');
  });

  it('carries the bundling flags of a Wrangler deployment in the build file', () => {
    const source = cfWranglerBuildConfigSource({
      command: 'node guard.mjs',
      minify: true,
      uploadSourceMaps: true,
    });
    expect(source).toContain('minify: true,');
    expect(source).toContain('uploadSourceMaps: true,');
    expect(source).toContain('types: { generate: false },');
  });
});

describe('UI Worker settings in the cf form', () => {
  const loginUi = {
    component: 'ar-login-ui' as const,
    env: 'test',
    needsProxy: true,
    workersDev: false,
    routes: [{ pattern: 'login.example.com', custom_domain: true }],
    vars: { PUBLIC_API_BASE_URL: 'https://example.com', API_BACKEND_URL: '__DISABLED__' },
  };

  it('describes the Login UI as `cf migrate` converts its generated wrangler.toml', () => {
    // The expectation is what cf 1.0.0's own converter wrote for the TOML of these options.
    expect(toCfUiWorkerConfig(loginUi)).toEqual({
      name: 'test-ar-login-ui',
      compatibilityDate: '2024-01-01',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public', 'rpc'],
      entrypoint: '.svelte-kit/cloudflare/_worker.js',
      workersDev: false,
      assets: { runWorkerFirst: ['/account', '/account/*'] },
      domains: ['login.example.com'],
      env: {
        PUBLIC_API_BASE_URL: { type: 'text', value: 'https://example.com' },
        API_BACKEND_URL: { type: 'text', value: '__DISABLED__' },
        AR_ROUTER: {
          type: 'worker',
          worker: 'test-ar-router',
          exportName: 'LoginUiBackendEntrypoint',
        },
        LITE_TXN: {
          type: 'worker',
          worker: 'test-ar-auth',
          exportName: 'LiteTxnEntrypoint',
          props: { caller: 'ar-login-ui', environmentId: 'test', audience: 'authrim-lite-txn-v1' },
        },
        ASSETS: { type: 'assets' },
      },
    });
  });

  it('binds nothing but the assets for an Admin UI that reaches its API directly', () => {
    expect(
      toCfUiWorkerConfig({
        component: 'ar-admin-ui',
        env: 'test',
        needsProxy: false,
        vars: { API_BACKEND_URL: 'https://api.example.com', UNSET: undefined, EMPTY: '' },
        routes: [{ pattern: 'example.com/admin/*', zone_name: 'example.com' }],
      })
    ).toEqual({
      name: 'test-ar-admin-ui',
      compatibilityDate: '2024-01-01',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public', 'rpc'],
      entrypoint: '.svelte-kit/cloudflare/_worker.js',
      workersDev: true,
      triggers: [{ type: 'fetch', pattern: 'example.com/admin/*', zone: 'example.com' }],
      env: {
        API_BACKEND_URL: { type: 'text', value: 'https://api.example.com' },
        ASSETS: { type: 'assets' },
      },
    });
  });

  it('says the same as the Wrangler form about every value both carry', () => {
    for (const options of [
      loginUi,
      { ...loginUi, component: 'ar-admin-ui' as const },
      { ...loginUi, needsProxy: false },
    ]) {
      const toml = generateUiWorkersWranglerConfig(options);
      const cf = toCfUiWorkerConfig(options);
      expect(toml).toContain(`name = "${cf.name}"`);
      expect(toml).toContain(`compatibility_date = "${cf.compatibilityDate}"`);
      expect(toml).toContain(
        `compatibility_flags = [${cf.compatibilityFlags.map((flag) => `"${flag}"`).join(', ')}]`
      );
      expect(toml).toContain(`main = "${cf.entrypoint}"`);
      expect(toml).toContain(`workers_dev = ${cf.workersDev}`);
      expect(toml.includes('run_worker_first')).toBe(cf.assets !== undefined);
      for (const [name, binding] of Object.entries(cf.env)) {
        if (binding.type === 'text') {
          expect(toml).toContain(`${name} = ${JSON.stringify(binding.value)}`);
        } else if (binding.type === 'worker') {
          expect(toml).toContain(`binding = "${name}"\nservice = "${binding.worker}"`);
          if (binding.exportName) expect(toml).toContain(`entrypoint = "${binding.exportName}"`);
        }
      }
      // No service binding of the TOML is missing from the cf form.
      expect(toml.match(/\[\[services\]\]/gu)?.length ?? 0).toBe(
        Object.values(cf.env).filter((binding) => binding.type === 'worker').length
      );
    }
  });

  it('refuses a variable that would replace a binding', () => {
    expect(() => toCfUiWorkerConfig({ ...loginUi, vars: { ASSETS: 'x' } })).toThrow(
      'cf_config_duplicate_binding:ASSETS'
    );
    expect(() => toCfUiWorkerConfig({ ...loginUi, vars: { 'A B': 'x' } })).toThrow(
      'cf_config_unsupported_var_name:A B'
    );
  });

  it('names the assets directory in the build file, without a build command', () => {
    const source = cfWranglerBuildConfigSource({
      assetsDirectory: '.svelte-kit/cloudflare',
      minify: true,
      uploadSourceMaps: true,
    });
    expect(source).toContain('assetsDirectory: ".svelte-kit/cloudflare"');
    expect(source).not.toContain('build:');
    expect(source).toContain('minify: true');
  });
});

describe('saveMasterWranglerConfigs', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('stores the cf form beside each master TOML and reports only the TOML files', async () => {
    const { saveMasterWranglerConfigs, getMasterCfConfigPath, getMasterWranglerPath } =
      await import('../core/wrangler-sync.js');
    dir = await mkdtemp(join(tmpdir(), 'authrim-cf-config-'));
    const config = createArchiveTestConfig('test');
    config.components.adminUi = false;
    selectScheduledArchive(config);
    const envPaths = getEnvironmentPaths({ baseDir: dir, env: 'test' });
    // A copy from an earlier run of a component that is generated again.
    await mkdir(envPaths.wrangler, { recursive: true });
    await writeFile(getMasterCfConfigPath(envPaths, 'ar-discovery'), '{"stale":true}\n');

    const result = await saveMasterWranglerConfigs(
      config,
      archiveResourceIds(config, { d1: {}, kv: {} }),
      { baseDir: dir, env: 'test', validateCapabilities: false, components: ['ar-discovery'] }
    );

    expect(result.errors).toEqual([]);
    expect(result.files).toEqual([getMasterWranglerPath(envPaths, 'ar-discovery')]);
    const stored = JSON.parse(
      await readFile(getMasterCfConfigPath(envPaths, 'ar-discovery'), 'utf8')
    );
    expect(stored).toEqual({
      worker: toCfWorkerConfig(
        generateArchiveTestWrangler('ar-discovery', config, { d1: {}, kv: {} })
      ),
      // The TOML written in the same run: a cf deployment refuses any other.
      generatedFrom: {
        wranglerTomlSha256: cfConfigSourceDigest(
          await readFile(getMasterWranglerPath(envPaths, 'ar-discovery'), 'utf8')
        ),
      },
    });
  });

  it('writes nothing in a dry run', async () => {
    const { saveMasterWranglerConfigs, getMasterCfConfigPath } =
      await import('../core/wrangler-sync.js');
    dir = await mkdtemp(join(tmpdir(), 'authrim-cf-config-'));
    const envPaths = getEnvironmentPaths({ baseDir: dir, env: 'test' });
    const config = createArchiveTestConfig('test');
    config.components.adminUi = false;
    selectScheduledArchive(config);
    await saveMasterWranglerConfigs(config, archiveResourceIds(config, { d1: {}, kv: {} }), {
      baseDir: dir,
      env: 'test',
      dryRun: true,
      validateCapabilities: false,
      components: ['ar-discovery'],
    });
    expect(existsSync(getMasterCfConfigPath(envPaths, 'ar-discovery'))).toBe(false);
  });
});
