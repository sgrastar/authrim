/**
 * The persistent configuration a new environment's tenant runtime serves through its
 * `AUTHRIM_CONFIG` binding (config-kv.ts, class P keys): the configuration documents environment
 * maintenance stored in the Admin database's coordination rows, read through the SELECT-only
 * settings reader.
 *
 * Only the keys listed in `keysFor` are read, each as one row of the tenant; nothing else is ever
 * served, and the documents of other tenants are never read. The snapshot's revision is the
 * highest row version (`0` when none is stored), so any write advances it. A row that cannot be
 * read or is malformed fails the whole load (never read as absent).
 */
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { readTenantRuntimeConfigKv } from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { buildRegionShardConfigKvKey } from '@authrim/ar-lib-core/utils/region-sharding';
import type { TenantConfigLoader, TenantConfigSnapshot } from '../config-kv';

/** The configuration keys the tenant runtime serves: today its region shard configuration. */
export function tenantRuntimeConfigKeys(tenantId: string): readonly string[] {
  return [buildRegionShardConfigKvKey(tenantId)];
}

export function createTenantRuntimeConfigLoader(
  db: DatabaseAdapter,
  keysFor: (tenantId: string) => readonly string[] = tenantRuntimeConfigKeys
): TenantConfigLoader {
  return async (tenantId: string): Promise<TenantConfigSnapshot> => {
    const keys = keysFor(tenantId);
    const rows = await Promise.all(keys.map((key) => readTenantRuntimeConfigKv(db, tenantId, key)));
    const values = new Map<string, string>();
    let revision = 0;
    rows.forEach((row, index) => {
      if (!row) return;
      values.set(keys[index], JSON.stringify(row.value));
      revision = Math.max(revision, row.version);
    });
    return { revision: String(revision), values };
  };
}
