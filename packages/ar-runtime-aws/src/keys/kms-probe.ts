/**
 * A readiness probe of the sealed signing-key state: it proves that this runtime can still reach
 * KMS and that KMS still accepts the stored data key, which the warm key path never does (it serves
 * the opened state from memory).
 *
 * The probe reads the tenant's current row and asks the data key port to unwrap the envelope's
 * wrapped key under the envelope's own context, on every uncached call, whatever the opened-state
 * cache holds. The whole operation, the read included, is bounded by a time limit and an abort signal,
 * and the plaintext key is wiped at once. Any failure surfaces as the single error `signing_keys_unavailable`.
 *
 * The result is remembered per tenant: a success for a while, a failure for a shorter while (so a
 * broken dependency is retried soon without a probe per request). Probes of one tenant that run at
 * the same time share one call.
 */
import {
  KEY_MANAGER_STATE_DATA_KEY_PURPOSE,
  parseKeyManagerStateEnvelope,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import type { AbortableKeyStateDataKeyPort } from './kms-data-keys';
import type { KeyStateStore } from './key-state-store';

export const DEFAULT_KMS_PROBE_TIMEOUT_MS = 2_000;
export const DEFAULT_KMS_PROBE_SUCCESS_TTL_MS = 30_000;
export const DEFAULT_KMS_PROBE_FAILURE_TTL_MS = 5_000;
export const KMS_PROBE_UNAVAILABLE = 'signing_keys_unavailable';

export interface KmsProbe {
  /** Resolves when KMS opened the tenant's stored data key; throws `signing_keys_unavailable`. */
  probe(tenantId: string): Promise<void>;
}

export interface KmsProbeOptions {
  store: KeyStateStore;
  dataKeys: AbortableKeyStateDataKeyPort;
  timeoutMs?: number;
  successTtlMs?: number;
  failureTtlMs?: number;
  now?: () => number;
}

function positiveInteger(value: number | undefined, fallback: number, code: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) throw new Error(code);
  return resolved;
}

function unavailable(): Error {
  return new Error(KMS_PROBE_UNAVAILABLE);
}

export function createKmsProbe(options: KmsProbeOptions): KmsProbe {
  const now = options.now ?? (() => Date.now());
  const timeoutMs = positiveInteger(
    options.timeoutMs,
    DEFAULT_KMS_PROBE_TIMEOUT_MS,
    'kms_probe_timeout_invalid'
  );
  if (timeoutMs < 1) throw new Error('kms_probe_timeout_invalid');
  const successTtl = positiveInteger(
    options.successTtlMs,
    DEFAULT_KMS_PROBE_SUCCESS_TTL_MS,
    'kms_probe_ttl_invalid'
  );
  const failureTtl = positiveInteger(
    options.failureTtlMs,
    DEFAULT_KMS_PROBE_FAILURE_TTL_MS,
    'kms_probe_ttl_invalid'
  );
  const results = new Map<string, { ok: boolean; until: number }>();
  const running = new Map<string, Promise<void>>();

  async function readAndUnwrap(tenantId: string, signal: AbortSignal): Promise<void> {
    const row = await options.store.read(tenantId);
    if (!row) throw unavailable();
    const envelope = parseKeyManagerStateEnvelope(row.envelope);
    if (envelope.tenantId !== tenantId || envelope.revision !== row.revision) throw unavailable();
    const unwrap = options.dataKeys.unwrapDataKey({
      wrapped: envelope.wrappedDataKey,
      keyId: envelope.keyId,
      context: { purpose: KEY_MANAGER_STATE_DATA_KEY_PURPOSE, tenant: envelope.tenantId },
      signal,
    });
    // The probe never needs the key bytes: wipe them whenever the call ends, whatever the order
    // of abort and resolution, and never leave an unhandled rejection.
    void unwrap.then(
      (key) => {
        if (key instanceof Uint8Array) key.fill(0);
      },
      () => undefined
    );
    const key = await unwrap;
    if (!(key instanceof Uint8Array)) throw unavailable();
  }

  /** The time limit covers the whole operation, the read of the stored row included. */
  async function unwrapOnce(tenantId: string): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(unavailable());
      }, timeoutMs);
    });
    try {
      await Promise.race([readAndUnwrap(tenantId, controller.signal), timedOut]);
    } catch {
      throw unavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  function run(tenantId: string): Promise<void> {
    const started = (async () => {
      let ok = false;
      try {
        await unwrapOnce(tenantId);
        ok = true;
      } catch {
        ok = false;
      }
      results.set(tenantId, { ok, until: now() + (ok ? successTtl : failureTtl) });
      if (!ok) throw unavailable();
    })().finally(() => {
      running.delete(tenantId);
    });
    running.set(tenantId, started);
    return started;
  }

  return {
    probe(tenantId) {
      const known = results.get(tenantId);
      if (known && now() < known.until)
        return known.ok ? Promise.resolve() : Promise.reject(unavailable());
      return running.get(tenantId) ?? run(tenantId);
    },
  };
}
