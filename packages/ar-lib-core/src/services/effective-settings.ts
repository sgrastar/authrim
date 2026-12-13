/**
 * Effective settings for runtime workers.
 *
 * Resolves a category the way the Settings API shows it: the client's value, else the tenant's,
 * else the platform's (where the category has those scopes), else the environment variable, else
 * the built-in default.
 */

import {
  ALL_CATEGORY_META,
  isCategoryAvailableAtScope,
  settingsParentScopes,
  type CategoryName,
} from '../types/settings/catalog';
import {
  defaultProfileLayerFrom,
  isDefaultLayerCategory,
  layerResolvedSettings,
  layerTenantDocument,
  withLegacyMethodSwitches,
  type DefaultLayerCategory,
  type DefaultProfileLayer,
} from './default-profile-layer';
import {
  createSettingsManager,
  type SettingScope,
  type SettingSource,
  type SettingsManager,
} from '../utils/settings-manager';

export interface EffectiveSettingsEnv {
  SETTINGS?: KVNamespace;
}

export interface EffectiveSettingsTarget {
  tenantId: string;
  /** The client, for categories that can be set per client. */
  clientId?: string;
  /**
   * Read the settings documents without the per-isolate cache, for admin responses that must
   * show a value just saved.
   */
  fresh?: boolean;
}

const RUNTIME_CACHE_TTL_MS = 60_000;
/** What a scope id may look like inside a settings key (see settings-manager). */
const SETTINGS_KEY_PART = /^[a-zA-Z0-9_-]{1,128}$/;
const managers = new WeakMap<object, SettingsManager>();
const freshManagers = new WeakMap<object, SettingsManager>();

/**
 * Optional on the `SETTINGS` binding: a store that is itself the strongly consistent settings
 * source (not an eventually consistent copy such as Cloudflare KV) may ask runtime reads to cache
 * its documents for less than the default minute, down to 0 (read on every call). Only shorter is
 * honoured; a binding without it (Cloudflare KV) keeps the default.
 */
export interface SettingsRuntimeCachePolicy {
  readonly runtimeCacheTtlMs?: number;
}

function runtimeCacheTtl(env: EffectiveSettingsEnv): number {
  const asked = (env.SETTINGS as Partial<SettingsRuntimeCachePolicy> | undefined)
    ?.runtimeCacheTtlMs;
  return typeof asked === 'number' &&
    Number.isSafeInteger(asked) &&
    asked >= 0 &&
    asked < RUNTIME_CACHE_TTL_MS
    ? asked
    : RUNTIME_CACHE_TTL_MS;
}

/** The manager for runtime reads (documents cached briefly), or for admin views (`fresh`). */
function managerFor(env: EffectiveSettingsEnv, fresh = false): SettingsManager {
  const key = env.SETTINGS ?? env;
  const cache = fresh ? freshManagers : managers;
  let manager = cache.get(key);
  if (!manager) {
    manager = createSettingsManager({
      env: env as unknown as Record<string, string | undefined>,
      kv: env.SETTINGS ?? null,
      cacheTTL: fresh ? 0 : runtimeCacheTtl(env),
      // A settings document that exists but cannot be read must not silently become defaults.
      strictReads: true,
    });
    for (const meta of Object.values(ALL_CATEGORY_META)) {
      manager.registerCategory(meta);
    }
    cache.set(key, manager);
  }
  return manager;
}

/** The effective values of one category for a tenant, or for one of its clients. */
export async function resolveEffectiveSettings(
  env: EffectiveSettingsEnv,
  category: CategoryName,
  target: EffectiveSettingsTarget
): Promise<Record<string, unknown>> {
  return (await resolveEffectiveSettingsWithSources(env, category, target)).values;
}

/** Like resolveEffectiveSettings, with where each value came from ('default' when unset). */
export async function resolveEffectiveSettingsWithSources(
  env: EffectiveSettingsEnv,
  category: CategoryName,
  target: EffectiveSettingsTarget
): Promise<{ values: Record<string, unknown>; sources: Record<string, SettingSource> }> {
  // Client settings are stored under the client id, so an id that cannot be part of a settings
  // key (such as a URL-shaped JWT bearer issuer) has none: use the tenant's.
  const clientId =
    target.clientId && SETTINGS_KEY_PART.test(target.clientId) ? target.clientId : undefined;
  const scope: SettingScope =
    clientId && isCategoryAvailableAtScope(category, 'client')
      ? { type: 'client', id: clientId, tenantId: target.tenantId }
      : { type: 'tenant', id: target.tenantId };
  const { values, sources } = await managerFor(env, target.fresh === true).getAll(category, scope, {
    parents: settingsParentScopes(category, scope),
  });
  if (!isDefaultLayerCategory(category)) return { values, sources };
  // A Default profile's settings: the tenant's value only where the platform lets it apply.
  const layer = await readDefaultProfileLayer(env, category, { fresh: target.fresh === true });
  // A tenant's older single method switches stand for the uses it sets nothing for.
  const own =
    category === 'authentication-methods' && scope.type === 'tenant'
      ? withLegacyMethodSwitches({ values, sources })
      : { values, sources };
  return layerResolvedSettings(own, layer, scope.type === 'client' ? 'client' : 'tenant');
}

/**
 * What the platform holds for one category of a Default profile (default-profile-layer.ts): its
 * values and whether the tenants' own values apply. A document that cannot be read is thrown, as
 * the tenant's would be: a locked Default is not read as unlocked.
 */
export async function readDefaultProfileLayer(
  env: EffectiveSettingsEnv,
  category: DefaultLayerCategory,
  options: Pick<EffectiveSettingsTarget, 'fresh'> = {}
): Promise<DefaultProfileLayer> {
  const [platform, profiles] = await Promise.all([
    resolvePlatformSettingsWithSources(env, category, options),
    resolvePlatformSettingsWithSources(env, 'profiles', options),
  ]);
  return defaultProfileLayerFrom(category, platform, profiles);
}

/**
 * A tenant's raw settings document (as read from KV) with the platform layer of its Default
 * under it; other categories are returned as they are. For readers that parse the document
 * themselves. A layer that cannot be read is thrown: the reader treats it as it treats an
 * unreadable document of the tenant's.
 */
export async function layerTenantSettingsDocument(
  env: EffectiveSettingsEnv,
  category: string,
  document: Record<string, unknown>,
  options: Pick<EffectiveSettingsTarget, 'fresh'> = {}
): Promise<Record<string, unknown>> {
  if (!isDefaultLayerCategory(category)) return document;
  return layerTenantDocument(document, await readDefaultProfileLayer(env, category, options));
}

/**
 * The effective values of one category for the whole platform (for settings that only the
 * platform can set): the platform's value, else the environment variable, else the built-in
 * default; with where each value came from.
 */
export async function resolvePlatformSettingsWithSources(
  env: EffectiveSettingsEnv,
  category: CategoryName,
  options: Pick<EffectiveSettingsTarget, 'fresh'> = {}
): Promise<{
  values: Record<string, unknown>;
  sources: Record<string, SettingSource>;
  /** The settings the platform has locked in the category (enforced: lockable and listed). */
  locked: string[];
}> {
  const { values, sources, locked } = await managerFor(env, options.fresh === true).getAll(
    category,
    {
      type: 'platform',
    }
  );
  return { values, sources, locked };
}
