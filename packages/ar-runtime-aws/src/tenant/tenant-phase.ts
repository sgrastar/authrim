/**
 * The tenant runtime's preparation phase, read from the Admin database's coordination rows
 * (written by environment maintenance only) through the SELECT-only settings reader.
 *
 * - No row yet: `bootstrapping`.
 * - A row that cannot be read, or that is malformed: TENANT_PHASE_UNAVAILABLE. Callers treat that
 *   as "not enabled" (fail closed); it is never cached.
 * - A phase read successfully is kept for `cacheTtlMs` (default 5 s, as the configuration store).
 *   Concurrent reads share one query.
 */
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  readTenantRuntimeBootstrapPhase,
  type TenantRuntimeBootstrapPhase,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { CONFIG_KV_CACHE_TTL_MS } from '../config-kv';
import { keepSqlState } from '../logging/diagnostics';

export type TenantPhase = TenantRuntimeBootstrapPhase;

/** Tenant routes answer this (503) until the phase is `enabled`. */
export const TENANT_BOOTSTRAP_INCOMPLETE = 'tenant_bootstrap_incomplete';
/** The phase row could not be read or is malformed. */
export const TENANT_PHASE_UNAVAILABLE = 'tenant_phase_unavailable';
export const DEFAULT_TENANT_PHASE_CACHE_TTL_MS = CONFIG_KV_CACHE_TTL_MS;

export interface TenantPhaseReader {
  /** The current phase; throws TENANT_PHASE_UNAVAILABLE when it cannot be read. */
  read(this: void): Promise<TenantPhase>;
}

/** One uncached read. No row: `bootstrapping`. Any failure: TENANT_PHASE_UNAVAILABLE. */
export async function readTenantPhase(db: DatabaseAdapter, tenantId: string): Promise<TenantPhase> {
  try {
    const row = await readTenantRuntimeBootstrapPhase(db, tenantId);
    return row ? row.phase : 'bootstrapping';
  } catch (error) {
    throw keepSqlState(new Error(TENANT_PHASE_UNAVAILABLE), error);
  }
}

export function createTenantPhaseReader(input: {
  db: DatabaseAdapter;
  tenantId: string;
  cacheTtlMs?: number;
  now?: () => number;
}): TenantPhaseReader {
  const ttl = input.cacheTtlMs ?? DEFAULT_TENANT_PHASE_CACHE_TTL_MS;
  if (!Number.isSafeInteger(ttl) || ttl < 0) throw new Error('tenant_phase_cache_ttl_invalid');
  const now = input.now ?? (() => Date.now());
  let cached: { phase: TenantPhase; until: number } | undefined;
  let pending: Promise<TenantPhase> | undefined;
  return {
    read() {
      if (cached && now() < cached.until) return Promise.resolve(cached.phase);
      pending ??= readTenantPhase(input.db, input.tenantId)
        .then((phase) => {
          cached = { phase, until: now() + ttl };
          return phase;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
  };
}

/**
 * Whether tenant routes may be served: only at `enabled`; an unreadable phase is not enabled, and
 * `onUnavailable` is told why.
 */
export async function isTenantEnabled(
  reader: TenantPhaseReader,
  onUnavailable?: (error: unknown) => void
): Promise<boolean> {
  try {
    return (await reader.read()) === 'enabled';
  } catch (error) {
    onUnavailable?.(error);
    return false;
  }
}
