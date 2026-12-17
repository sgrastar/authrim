/**
 * Worker configuration in the form the `cf` CLI deploys from.
 *
 * `cf deploy` does not read `wrangler.toml`; it evaluates a `cloudflare.config.ts`. Setup keeps one
 * source for a Worker's settings (`WranglerConfig`) and writes it in both forms. The cf form is a
 * JSON document per environment, read by a small fixed `cloudflare.config.ts` that selects the
 * environment with `--mode`. The binding, trigger and export objects are the plain values cf's own
 * `bindings.*`, `triggers.*` and `exports.*` helpers return (an object with a `type`), so the JSON
 * is validated by cf's schema when it is loaded.
 *
 * Two things differ in kind from the Wrangler form:
 * - Durable Objects are declared (`exports`), not described as a migration history. Every class a
 *   Worker has ever created must stay declared; a Worker deployed this way cannot go back to a
 *   `[[migrations]]` deploy.
 * - A custom build command is not part of this document. cf takes it from `wrangler.config.ts`.
 */

import { createHash } from 'node:crypto';
import type { UiWorkersWranglerOptions, WranglerConfig } from './wrangler.js';

export type CfBinding =
  | { type: 'text'; value: string }
  | { type: 'kv'; id: string }
  | { type: 'd1'; id: string; name: string }
  | { type: 'r2'; name: string }
  | { type: 'hyperdrive'; id: string }
  | { type: 'pipeline'; streamId: string }
  | { type: 'queue'; name: string }
  | { type: 'durable-object'; worker: string; exportName: string }
  | {
      type: 'worker';
      worker: string;
      exportName?: string;
      props?: Record<string, string | number | boolean>;
    }
  | {
      type: 'send-email';
      destinationAddress?: string;
      allowedDestinationAddresses?: string[];
      allowedSenderAddresses?: string[];
    }
  | { type: 'version-metadata' }
  | { type: 'worker-loader' }
  | { type: 'assets' };

export type CfTrigger =
  | { type: 'fetch'; pattern: string; zone?: string }
  | { type: 'scheduled'; schedule: string }
  | {
      type: 'queue';
      name: string;
      maxBatchSize?: number;
      maxBatchTimeout?: number;
      maxRetries?: number;
      deadLetterQueue?: string;
    };

export interface CfWorkerConfig {
  name: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  entrypoint: string;
  workersDev: boolean;
  /** How requests reach the static assets. Which files they are is a build setting. */
  assets?: { runWorkerFirst?: string[] };
  placement?: { mode: 'off' | 'smart' };
  limits?: { cpuMs?: number; subrequests?: number };
  domains?: string[];
  triggers?: CfTrigger[];
  env: Record<string, CfBinding>;
  exports?: Record<string, { type: 'durable-object'; storage: 'sqlite' }>;
  /**
   * cf overlays `unsafe.metadata` onto the Worker upload metadata, which is where a Durable Object
   * code update strategy travels (the shape `wrangler-migration` emits for it).
   */
  unsafe?: { metadata?: { code_update_strategy?: { mode: 'immediate' } } };
}

/** The document `cloudflare.config.ts` returns for one environment. */
export interface CfProjectConfig {
  worker: CfWorkerConfig;
  /**
   * The master `wrangler.toml` this document was converted with. A cf deployment refuses a
   * document whose TOML has since been regenerated without it (an older Setup, or a conversion
   * that failed and left an earlier copy behind).
   */
  generatedFrom?: { wranglerTomlSha256: string };
}

/** The digest `generatedFrom.wranglerTomlSha256` holds for a master `wrangler.toml`. */
export function cfConfigSourceDigest(wranglerToml: string): string {
  return createHash('sha256').update(wranglerToml, 'utf8').digest('hex');
}

/** File a package's `cloudflare.config.ts` reads for the environment given as `--mode`. */
export function cfEnvironmentConfigFileName(env: string): string {
  if (!CF_MODE_PATTERN.test(env)) throw new Error(`cf_config_invalid_environment_name:${env}`);
  // cf refuses this mode: it would collide with the `.local` suffix of the .env files it reads.
  if (env === 'local') throw new Error(`cf_config_reserved_environment_name:${env}`);
  return `cloudflare.${env}.json`;
}

const CF_MODE_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;

/**
 * Convert the settings Setup generates for a Worker into cf's Worker configuration.
 *
 * Throws instead of writing a configuration cf would read differently from the `wrangler.toml`
 * generated from the same settings.
 */
export function toCfWorkerConfig(config: WranglerConfig): CfWorkerConfig {
  // A Map, turned into an object with `Object.fromEntries`: assigning to a plain object would
  // lose a binding named `__proto__` instead of defining it.
  const bindings = new Map<string, CfBinding>();
  const bind = (name: string, binding: CfBinding): void => {
    if (bindings.has(name)) throw new Error(`cf_config_duplicate_binding:${name}`);
    bindings.set(name, binding);
  };

  for (const [name, value] of Object.entries(config.vars)) {
    // `toToml` leaves out empty values; keep both forms identical.
    if (!value) continue;
    // `toToml` writes the name as a bare key, where a dot would nest it under another name.
    if (!/^[A-Za-z0-9_-]+$/u.test(name)) throw new Error(`cf_config_unsupported_var_name:${name}`);
    bind(name, { type: 'text', value });
  }
  for (const kv of config.kv_namespaces ?? []) bind(kv.binding, { type: 'kv', id: kv.id });
  for (const db of config.d1_databases ?? []) {
    bind(db.binding, { type: 'd1', id: db.database_id, name: db.database_name });
  }
  for (const bucket of config.r2_buckets ?? []) {
    bind(bucket.binding, { type: 'r2', name: bucket.bucket_name });
  }
  for (const hyperdrive of config.hyperdrive ?? []) {
    bind(hyperdrive.binding, { type: 'hyperdrive', id: hyperdrive.id });
  }
  for (const pipeline of config.pipelines ?? []) {
    bind(pipeline.binding, { type: 'pipeline', streamId: pipeline.stream });
  }
  for (const producer of config.queues?.producers ?? []) {
    bind(producer.binding, { type: 'queue', name: producer.queue });
  }
  for (const binding of config.durable_objects?.bindings ?? []) {
    bind(binding.name, {
      type: 'durable-object',
      // `toToml` writes `script_name` only when it is not empty.
      worker: binding.script_name || config.name,
      exportName: binding.class_name,
    });
  }
  for (const service of config.services ?? []) {
    bind(service.binding, {
      type: 'worker',
      worker: service.service,
      ...(service.entrypoint ? { exportName: service.entrypoint } : {}),
      ...(service.props ? { props: { ...service.props } } : {}),
    });
  }
  for (const email of config.send_email ?? []) {
    const allowedDestinations = email.allowed_destination_addresses ?? [];
    if (email.destination_address && allowedDestinations.length > 0) {
      // cf accepts one or the other; Wrangler's form allows both.
      throw new Error(`cf_config_send_email_destination_conflict:${email.name}`);
    }
    bind(email.name, {
      type: 'send-email',
      ...(email.destination_address ? { destinationAddress: email.destination_address } : {}),
      ...(allowedDestinations.length > 0
        ? { allowedDestinationAddresses: [...allowedDestinations] }
        : {}),
      ...(email.allowed_sender_addresses?.length
        ? { allowedSenderAddresses: [...email.allowed_sender_addresses] }
        : {}),
    });
  }
  if (config.version_metadata) {
    bind(config.version_metadata.binding, { type: 'version-metadata' });
  }
  for (const loader of config.worker_loaders ?? []) {
    bind(loader.binding, { type: 'worker-loader' });
  }

  const domains: string[] = [];
  const triggers: CfTrigger[] = [];
  for (const route of config.routes ?? []) {
    if (route.custom_domain) {
      domains.push(route.pattern);
    } else {
      triggers.push({
        type: 'fetch',
        pattern: route.pattern,
        ...(route.zone_name ? { zone: route.zone_name } : {}),
      });
    }
  }
  for (const schedule of config.triggers?.crons ?? []) {
    triggers.push({ type: 'scheduled', schedule });
  }
  for (const consumer of config.queues?.consumers ?? []) {
    triggers.push({
      type: 'queue',
      name: consumer.queue,
      ...(consumer.max_batch_size !== undefined ? { maxBatchSize: consumer.max_batch_size } : {}),
      ...(consumer.max_batch_timeout !== undefined
        ? { maxBatchTimeout: consumer.max_batch_timeout }
        : {}),
      ...(consumer.max_retries !== undefined ? { maxRetries: consumer.max_retries } : {}),
      ...(consumer.dead_letter_queue ? { deadLetterQueue: consumer.dead_letter_queue } : {}),
    });
  }

  const exports = durableObjectExports(config);
  const placement = config.placement ? cfPlacement(config.placement.mode) : undefined;

  return {
    name: config.name,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: [...config.compatibility_flags],
    entrypoint: config.main,
    workersDev: config.workers_dev,
    ...(placement ? { placement } : {}),
    ...(config.limits
      ? {
          limits: {
            ...(config.limits.cpu_ms !== undefined ? { cpuMs: config.limits.cpu_ms } : {}),
            ...(config.limits.subrequests !== undefined
              ? { subrequests: config.limits.subrequests }
              : {}),
          },
        }
      : {}),
    ...(domains.length > 0 ? { domains } : {}),
    ...(triggers.length > 0 ? { triggers } : {}),
    env: Object.fromEntries(bindings),
    ...(exports ? { exports } : {}),
    ...(config.durable_objects?.code_update_strategy
      ? {
          unsafe: {
            metadata: { code_update_strategy: { ...config.durable_objects.code_update_strategy } },
          },
        }
      : {}),
  };
}

function cfPlacement(mode: string): { mode: 'off' | 'smart' } {
  if (mode !== 'off' && mode !== 'smart')
    throw new Error(`cf_config_unsupported_placement:${mode}`);
  return { mode };
}

/**
 * Declare the Durable Object classes of this Worker.
 *
 * The classes are the ones the migration history creates (Setup only ever generates
 * `new_sqlite_classes`). A configuration generated without the history declares nothing; cf
 * refuses to deploy that over a Worker that has classes, so it cannot remove any by omission.
 */
function durableObjectExports(config: WranglerConfig): CfWorkerConfig['exports'] | undefined {
  if (!config.migrations) return undefined;
  const classNames = new Set<string>();
  for (const migration of config.migrations) {
    for (const className of migration.new_sqlite_classes ?? []) classNames.add(className);
  }
  for (const binding of config.durable_objects?.bindings ?? []) {
    if (!binding.script_name && !classNames.has(binding.class_name)) {
      throw new Error(`cf_config_durable_object_class_not_declared:${binding.class_name}`);
    }
  }
  if (classNames.size === 0) return undefined;
  return Object.fromEntries(
    [...classNames].map((className) => [
      className,
      { type: 'durable-object' as const, storage: 'sqlite' as const },
    ])
  );
}

/** Where the SvelteKit Cloudflare adapter writes a UI Worker's script and static assets. */
export const UI_WORKER_ASSETS_DIRECTORY = '.svelte-kit/cloudflare';

/**
 * A UI Worker's settings in the cf form: the same Worker `generateUiWorkersWranglerConfig`
 * describes for Wrangler, from the same options. The assets directory is not part of it; cf
 * takes that from `wrangler.config.ts` (`cfWranglerBuildConfigSource`).
 */
export function toCfUiWorkerConfig(options: UiWorkersWranglerOptions): CfWorkerConfig {
  const { component, env, needsProxy, workersDev = true, routes = [], vars = {} } = options;
  const bindings = new Map<string, CfBinding>();
  const bind = (name: string, binding: CfBinding): void => {
    if (bindings.has(name)) throw new Error(`cf_config_duplicate_binding:${name}`);
    bindings.set(name, binding);
  };
  for (const [name, value] of Object.entries(vars)) {
    // The Wrangler form leaves out a variable without a value, too.
    if (typeof value !== 'string' || value.length === 0) continue;
    if (!/^[A-Za-z0-9_-]+$/u.test(name)) throw new Error(`cf_config_unsupported_var_name:${name}`);
    bind(name, { type: 'text', value });
  }
  if (needsProxy) {
    bind('AR_ROUTER', {
      type: 'worker',
      worker: `${env}-ar-router`,
      ...(component === 'ar-login-ui' ? { exportName: 'LoginUiBackendEntrypoint' } : {}),
    });
    if (component === 'ar-login-ui') {
      bind('LITE_TXN', {
        type: 'worker',
        worker: `${env}-ar-auth`,
        exportName: 'LiteTxnEntrypoint',
        props: { caller: 'ar-login-ui', environmentId: env, audience: 'authrim-lite-txn-v1' },
      });
    }
  }
  bind('ASSETS', { type: 'assets' });

  const domains: string[] = [];
  const triggers: CfTrigger[] = [];
  for (const route of routes) {
    if (route.custom_domain) {
      domains.push(route.pattern);
    } else {
      triggers.push({
        type: 'fetch',
        pattern: route.pattern,
        ...(route.zone_name ? { zone: route.zone_name } : {}),
      });
    }
  }
  return {
    name: `${env}-${component}`,
    compatibilityDate: '2024-01-01',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public', 'rpc'],
    entrypoint: `${UI_WORKER_ASSETS_DIRECTORY}/_worker.js`,
    workersDev,
    ...(component === 'ar-login-ui'
      ? { assets: { runWorkerFirst: ['/account', '/account/*'] } }
      : {}),
    ...(domains.length > 0 ? { domains } : {}),
    ...(triggers.length > 0 ? { triggers } : {}),
    env: Object.fromEntries(bindings),
  };
}

/**
 * Serialise one environment's configuration the way Setup stores it. `wranglerToml` is the master
 * TOML written from the same settings.
 */
export function serializeCfProjectConfig(config: WranglerConfig, wranglerToml?: string): string {
  const document: CfProjectConfig = {
    worker: toCfWorkerConfig(config),
    ...(wranglerToml === undefined
      ? {}
      : { generatedFrom: { wranglerTomlSha256: cfConfigSourceDigest(wranglerToml) } }),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * The `cloudflare.config.ts` of a Setup-managed Worker package. It holds no settings: it returns
 * the document Setup wrote for the environment named by `--mode`.
 */
export const CF_CONFIG_LOADER_SOURCE = `// Generated by @authrim/setup. Do not edit: settings live in cloudflare.<environment>.json.
import { readFileSync } from 'node:fs';
import { defineConfig, type CloudflareConfig } from 'cf/config';

export default defineConfig((ctx): CloudflareConfig => {
  const mode = ctx.mode ?? '';
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(mode)) {
    throw new Error('Select an Authrim environment with --mode <environment>.');
  }
  let document: string;
  try {
    document = readFileSync(new URL(\`./cloudflare.\${mode}.json\`, import.meta.url), 'utf8');
  } catch {
    throw new Error(\`No Authrim settings for environment "\${mode}" in this package.\`);
  }
  // The document also records what it was generated from; cf is given the Worker only.
  const { worker } = JSON.parse(document) as CloudflareConfig;
  return { worker };
});
`;

/**
 * The `wrangler.config.ts` that carries the build settings into a cf build: the custom build
 * command (Setup's managed-deploy guard), the static assets directory of a UI Worker, and what a
 * Wrangler deployment passes as `--minify` and `--upload-source-maps`. cf has no setting for
 * them; Wrangler, which cf builds with, reads this file.
 */
export function cfWranglerBuildConfigSource(build: {
  command?: string;
  assetsDirectory?: string;
  minify?: boolean;
  uploadSourceMaps?: boolean;
}): string {
  const own = [
    ...(build.command ? [`  build: { command: ${JSON.stringify(build.command)} },`] : []),
    ...(build.assetsDirectory
      ? [`  assetsDirectory: ${JSON.stringify(build.assetsDirectory)},`]
      : []),
  ].join('\n');
  return `// Generated by @authrim/setup. Do not edit.
import { defineWranglerConfig } from 'wrangler/experimental-config';

export default defineWranglerConfig(() => ({
${own}
  minify: ${build.minify === true},
  uploadSourceMaps: ${build.uploadSourceMaps === true},
  // A deployment needs no generated type declarations in the package.
  types: { generate: false },
}));
`;
}
