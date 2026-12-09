/**
 * KV-shaped adapter for the `SETTINGS` / `AUTHRIM_CONFIG` bindings on the AWS runtime.
 *
 * Every key is classified with the reviewed runtime key table from ar-lib-core and routed by class:
 * P (persistent settings) is read per tenant from an injected loader and cached by revision for a
 * short time, T (transient) goes to the transient key store, C (cache) is never stored, and J, S
 * and unknown keys are refused. P is read-only here: AWS does not accept P writes yet.
 *
 * Not wired into bootstrap yet; this file only defines the adapter and its input types.
 */
import {
  classifyRuntimeKvKey,
  runtimeKvKeyTenantId,
} from '@authrim/ar-lib-core/services/tenant-portability/runtime-kv-key-classes';
import type { RuntimeKvClass } from '@authrim/ar-lib-core/services/tenant-portability/runtime-kv-key-classes';
import type { TransientStateStore } from './storage/state-ports';

/** How long a tenant's persistent settings stay cached before the loader is asked again. */
export const CONFIG_KV_CACHE_TTL_MS = 5_000;
/** Upper bound on tenants held in the cache; the oldest loaded entry is dropped first. */
export const CONFIG_KV_CACHE_MAX_TENANTS = 256;

export type ConfigKvBinding = 'SETTINGS' | 'AUTHRIM_CONFIG';

/** One tenant's persistent settings as restored in the database, tagged with a revision. */
export interface TenantConfigSnapshot {
  revision: string;
  /** Full KV key to stored string value. */
  values: ReadonlyMap<string, string>;
}

/** Reads only the requested tenant's settings. Must not load other tenants. */
export type TenantConfigLoader = (tenantId: string) => Promise<TenantConfigSnapshot>;

export type ConfigKvTransientStore = Pick<TransientStateStore, 'putKey' | 'getKey' | 'deleteKey'>;

export interface ConfigKvOptions {
  binding: ConfigKvBinding;
  loadTenantConfig: TenantConfigLoader;
  transient: ConfigKvTransientStore;
  /**
   * Tenant used for keys that carry no tenant id (platform-wide keys). When absent such P and T
   * keys are refused instead of being guessed into a tenant.
   */
  platformTenantId?: string;
  now?: () => number;
  cacheTtlMs?: number;
  maxCachedTenants?: number;
}

export type ConfigKvGetType = 'text' | 'json' | { type: 'text' | 'json' };

export interface ConfigKvNamespace {
  get(key: string, type?: 'text' | { type: 'text' }): Promise<string | null>;
  get<T = unknown>(key: string, type: 'json' | { type: 'json' }): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Always rejects. Enumeration has no tenant in its prefix contract here, and an empty answer
   * would hide stored settings; callers that list keys are outside what this adapter serves.
   */
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<never>;
}

interface CacheEntry {
  revision: string;
  values: ReadonlyMap<string, string>;
  loadedAt: number;
}

function readMode(type: ConfigKvGetType | undefined): 'text' | 'json' {
  const mode = typeof type === 'object' && type !== null ? type.type : type;
  if (mode === undefined || mode === 'text') return 'text';
  if (mode === 'json') return 'json';
  throw new Error(`Config KV get type is not supported: ${String(mode)}`);
}

export function createConfigKv(options: ConfigKvOptions): ConfigKvNamespace {
  const now = options.now ?? Date.now;
  const ttlMs = options.cacheTtlMs ?? CONFIG_KV_CACHE_TTL_MS;
  const maxTenants = options.maxCachedTenants ?? CONFIG_KV_CACHE_MAX_TENANTS;
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<CacheEntry>>();

  function route(key: string): { runtimeClass: RuntimeKvClass; tenantId: string | null } {
    const classified = classifyRuntimeKvKey(options.binding, key);
    if (classified.kind !== 'known') {
      throw new Error(`Config KV key is not in the runtime key table for ${options.binding}`);
    }
    const { runtimeClass, row } = classified;
    if (runtimeClass === 'J' || runtimeClass === 'S') {
      throw new Error(`Config KV key class ${runtimeClass} is not served by the AWS runtime`);
    }
    return { runtimeClass, tenantId: runtimeKvKeyTenantId(row, key) };
  }

  function scopeTenant(tenantId: string | null, runtimeClass: RuntimeKvClass): string {
    const scope = tenantId ?? options.platformTenantId;
    if (!scope) {
      throw new Error(`Config KV ${runtimeClass} key carries no tenant id and no platform tenant`);
    }
    return scope;
  }

  async function loadTenant(tenantId: string): Promise<CacheEntry> {
    const cached = cache.get(tenantId);
    if (cached && now() - cached.loadedAt < ttlMs) return cached;
    const pending = inFlight.get(tenantId);
    if (pending) return pending;
    const load = (async () => {
      const snapshot = await options.loadTenantConfig(tenantId);
      const entry: CacheEntry = {
        revision: snapshot.revision,
        values: snapshot.values,
        loadedAt: now(),
      };
      cache.delete(tenantId);
      cache.set(tenantId, entry);
      while (cache.size > maxTenants) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return entry;
    })().finally(() => inFlight.delete(tenantId));
    inFlight.set(tenantId, load);
    return load;
  }

  async function getText(key: string): Promise<string | null> {
    const { runtimeClass, tenantId } = route(key);
    if (runtimeClass === 'C') return null;
    const scope = scopeTenant(tenantId, runtimeClass);
    if (runtimeClass === 'T') return options.transient.getKey({ tenantId: scope, key });
    const entry = await loadTenant(scope);
    return entry.values.get(key) ?? null;
  }

  async function get(key: string, type?: ConfigKvGetType): Promise<unknown> {
    const mode = readMode(type);
    const text = await getText(key);
    if (text === null) return null;
    return mode === 'json' ? JSON.parse(text) : text;
  }

  return {
    get: get as ConfigKvNamespace['get'],
    async put(key, value, putOptions) {
      const { runtimeClass, tenantId } = route(key);
      if (runtimeClass === 'C') return;
      if (runtimeClass === 'P') {
        throw new Error('Config KV does not accept writes to persistent settings on AWS yet');
      }
      const ttlSeconds = putOptions?.expirationTtl;
      if (!Number.isSafeInteger(ttlSeconds) || !ttlSeconds || ttlSeconds <= 0) {
        throw new Error('Config KV transient state requires a positive expirationTtl');
      }
      const scope = scopeTenant(tenantId, runtimeClass);
      await options.transient.putKey({ tenantId: scope, key, value, ttlMs: ttlSeconds * 1000 });
    },
    async list() {
      throw new Error('Config KV does not support listing keys on the AWS runtime');
    },
    async delete(key) {
      const { runtimeClass, tenantId } = route(key);
      if (runtimeClass === 'C') return;
      if (runtimeClass === 'P') {
        throw new Error('Config KV does not accept deletes of persistent settings on AWS yet');
      }
      await options.transient.deleteKey({ tenantId: scopeTenant(tenantId, runtimeClass), key });
    },
  };
}
