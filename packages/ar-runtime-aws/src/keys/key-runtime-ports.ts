/**
 * `KeyRuntimePorts` for an AWS runtime: each tenant's sealed key state is read from its core
 * database (key-state-store.ts) and opened with KMS, then served by the shared state ports
 * (`createKeyRuntimePortsFromState`).
 *
 * The opened state is cached per tenant for `cacheTtlMs`. After that the row is read again; when
 * its revision and the envelope's revision and digest are the ones cached, the cached state is
 * kept without a KMS call, otherwise the envelope is opened (one KMS Decrypt) and replaces it.
 * Concurrent reads of one tenant share one load. A row whose `epoch_or_version` differs from its
 * envelope's revision, or any open failure, throws and drops the cached state: nothing is served
 * past the TTL from a row that can no longer be validated. A missing row means no keys (`null`).
 *
 * Not wired into any runtime yet: OIDC on AWS is a later stage.
 */
import type { KeyRuntimePorts, KeyRuntimeSecret } from '@authrim/ar-lib-core';
import {
  openKeyManagerState,
  parseKeyManagerStateEnvelope,
  type KeyStateDataKeyPort,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import {
  createKeyRuntimePortsFromState,
  type LoadedKeyManagerState,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-ports';
import { KeyStateRowMismatchError, type KeyStateStore } from './key-state-store';

export const DEFAULT_KEY_STATE_CACHE_TTL_MS = 30_000;
export const DEFAULT_KEY_STATE_CACHE_MAX_TENANTS = 256;

export type AwsKeyRuntimePortsOptions = (
  | { store: KeyStateStore; storeFor?: never }
  | { storeFor: (tenantId: string) => KeyStateStore; store?: never }
) & {
  dataKeys: KeyStateDataKeyPort;
  cacheTtlMs?: number;
  /** Tenants whose opened state is kept; the least recently used is dropped beyond it. */
  maxCachedTenants?: number;
  now?: () => number;
  /**
   * `exclude_request_object_encryption` drops request object encryption keys from the `oidc`
   * public set (see `withoutRequestObjectEncryptionKeys`); `none` (default) serves them.
   */
  publicSetFilter?: 'none' | 'exclude_request_object_encryption';
};

interface CacheEntry {
  state: LoadedKeyManagerState;
  revision: number;
  digest: string;
  /** The whole envelope that was authenticated, so any changed byte is opened again. */
  sealed: string;
  validatedAt: number;
}

/** The stored state is older than, or differs at the same revision from, one already accepted. */
export class KeyStateRegressionError extends Error {
  constructor() {
    super('aws_signing_keys_state_regression');
    this.name = 'KeyStateRegressionError';
  }
}

export function createAwsKeyRuntimePorts(options: AwsKeyRuntimePortsOptions): KeyRuntimePorts {
  const now = options.now ?? (() => Date.now());
  const ttl = options.cacheTtlMs ?? DEFAULT_KEY_STATE_CACHE_TTL_MS;
  const maxTenants = options.maxCachedTenants ?? DEFAULT_KEY_STATE_CACHE_MAX_TENANTS;
  if (!Number.isSafeInteger(ttl) || ttl < 0) throw new Error('key_state_cache_ttl_invalid');
  if (!Number.isSafeInteger(maxTenants) || maxTenants < 1)
    throw new Error('key_state_cache_size_invalid');
  const fixedStore = options.store;
  if (!options.storeFor && !fixedStore) throw new Error('key_state_store_required');
  const storeFor =
    options.storeFor ??
    ((): KeyStateStore => {
      if (!fixedStore) throw new Error('key_state_store_required');
      return fixedStore;
    });
  // A Map keeps insertion order: re-inserting on use makes its first key the least recently used.
  const cache = new Map<string, CacheEntry>();
  const loading = new Map<string, Promise<LoadedKeyManagerState | null>>();
  // The newest state accepted per tenant, kept apart from the opened-state cache so a failed
  // read, a vanished row or a cache eviction cannot lower it. Small entries, a wider bound.
  const floors = new Map<string, { revision: number; digest: string }>();
  const maxFloors = maxTenants * 64;
  // A floor dropped at this bound is the same loss as a process restart: the tenant was not
  // read while thousands of others were.

  function acceptFloor(tenantId: string, revision: number, digest: string): void {
    floors.delete(tenantId);
    floors.set(tenantId, { revision, digest });
    while (floors.size > maxFloors) floors.delete(floors.keys().next().value as string);
  }

  function remember(tenantId: string, entry: CacheEntry): void {
    cache.delete(tenantId);
    cache.set(tenantId, entry);
    while (cache.size > maxTenants) {
      const oldest = cache.keys().next().value as string;
      cache.delete(oldest);
    }
  }

  async function refresh(tenantId: string): Promise<LoadedKeyManagerState | null> {
    const cached = cache.get(tenantId);
    try {
      const row = await storeFor(tenantId).read(tenantId);
      const floor = floors.get(tenantId);
      if (!row) {
        cache.delete(tenantId);
        // Key state is never removed once written: a row that vanished is a regression too.
        if (floor) throw new KeyStateRegressionError();
        return null;
      }
      const envelope = parseKeyManagerStateEnvelope(row.envelope);
      if (envelope.revision !== row.revision || envelope.tenantId !== tenantId)
        throw new KeyStateRowMismatchError();
      const sealed = JSON.stringify(envelope);
      if (cached && cached.sealed === sealed) {
        // Keep this tenant's floor as recently used as its cache entry.
        acceptFloor(tenantId, cached.revision, cached.digest);
        remember(tenantId, { ...cached, validatedAt: now() });
        return cached.state;
      }
      // Revisions only grow. An older row, or other content at the accepted revision, is a
      // replay: refuse it and keep the accepted revision so later reads refuse it too.
      if (
        floor &&
        (envelope.revision < floor.revision ||
          (envelope.revision === floor.revision && envelope.digest !== floor.digest))
      )
        throw new KeyStateRegressionError();
      const opened = await openKeyManagerState({
        tenantId,
        envelope,
        dataKeys: options.dataKeys,
      });
      const state: LoadedKeyManagerState = {
        snapshot: opened.snapshot,
        revision: String(opened.revision),
        digest: opened.digest,
      };
      acceptFloor(tenantId, opened.revision, opened.digest);
      remember(tenantId, {
        state,
        revision: opened.revision,
        digest: opened.digest,
        sealed,
        validatedAt: now(),
      });
      return state;
    } catch (error) {
      // Nothing is served after a failed read. The floor stays; a process restart is what
      // accepts a deliberately restored older state.
      cache.delete(tenantId);
      throw error;
    }
  }

  async function load(tenantId: string): Promise<LoadedKeyManagerState | null> {
    const cached = cache.get(tenantId);
    if (cached && now() - cached.validatedAt < ttl) {
      acceptFloor(tenantId, cached.revision, cached.digest);
      remember(tenantId, cached);
      return cached.state;
    }
    const pending = loading.get(tenantId);
    if (pending) return pending;
    const started = refresh(tenantId).finally(() => {
      loading.delete(tenantId);
    });
    loading.set(tenantId, started);
    return started;
  }

  const ports = withSecretUpdatedAt(createKeyRuntimePortsFromState(load, { now }), load);
  return options.publicSetFilter === 'exclude_request_object_encryption'
    ? withoutRequestObjectEncryptionKeys(ports)
    : ports;
}

/**
 * The ports with `getSecret` answering from one read of the state, with the secret's `updatedAt`
 * as the state records it: a caller that checks a secret's history (the consent IP salt) needs
 * it, and reading it in a second load could pair it with another revision.
 */
function withSecretUpdatedAt(
  ports: KeyRuntimePorts,
  load: (tenantId: string) => Promise<LoadedKeyManagerState | null>
): KeyRuntimePorts {
  return {
    ...ports,
    async getSecret({ tenantId, secretRef }): Promise<KeyRuntimeSecret | null> {
      const state = await load(tenantId);
      if (!state) return null;
      const secrets = state.snapshot.rsa.secrets;
      if (!Object.hasOwn(secrets, secretRef)) return null;
      const secret = secrets[secretRef];
      return {
        secretRef: secret.secretRef,
        active: { ...secret.active },
        ...(secret.previous ? { previous: { ...secret.previous } } : {}),
        updatedAt: secret.updatedAt,
        revision: state.revision,
        digest: state.digest,
      };
    },
  };
}

/**
 * The ports with request object encryption keys removed from the `oidc` public set: every JWK
 * whose `use` is `enc` (the state always marks those keys so). Signing keys, the `rsa-signing`
 * set, secrets and the set's revision and digest are passed through unchanged.
 */
export function withoutRequestObjectEncryptionKeys(ports: KeyRuntimePorts): KeyRuntimePorts {
  return {
    ...ports,
    async getPublicKeys(input) {
      const result = await ports.getPublicKeys(input);
      if (input.set !== 'oidc') return result;
      return { ...result, keys: result.keys.filter((jwk) => jwk.use !== 'enc') };
    },
  };
}
