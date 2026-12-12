/** Metadata-owned projection jobs use durable per-shard acknowledgements and bounded fan-out. */
import {
  ensureDatabaseAdapter,
  listEnvironmentTenantDefaultStores,
  projectStatementConsentGeneration,
  statementConsentProjectionJobKey,
  type DatabaseAdapter,
  type Env,
  type StatementConsentProjection,
} from '@authrim/ar-lib-core';
import { tenantCoreStores } from './compliance/tenant-stores';

const DEFAULT_PAGE_SIZE = 4;
const DEFAULT_TENANT_PAGE_SIZE = 32;
const CURSOR_KEY = 'jobs:statement-consent-projection:tenant-cursor';

interface ProjectionStore {
  bindingRef: string;
  adapter: DatabaseAdapter;
  /** Trusted registry identity, including physical route generations. */
  identity?: unknown;
}

interface RawProjectionJobRow {
  state_key: string;
  statement_id: string;
  definition_generation: number | string;
  closed_generation: number | string;
  mode: 'enforced' | 'closed';
  value_json: string | null;
  cursor_binding_ref: string | null;
}

function encodeTargetsValueJson(targets: string): string {
  return JSON.stringify({ targets });
}

function decodeTargetsValueJson(valueJson: string | null): string | null {
  if (typeof valueJson !== 'string' || !valueJson.trim()) return null;
  try {
    const parsed = JSON.parse(valueJson) as { targets?: unknown };
    return typeof parsed.targets === 'string' ? parsed.targets : null;
  } catch {
    return null;
  }
}

/** Exposed for real multi-database fault tests; callers resolve stores from the trusted registry. */
export async function projectStatementConsentJobPage(
  metadata: DatabaseAdapter,
  tenantId: string,
  stores: readonly ProjectionStore[],
  pageSize: number
): Promise<void> {
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > DEFAULT_TENANT_PAGE_SIZE ||
    !stores.length
  )
    throw new Error('statement_consent_projection_page_invalid');
  const ordered = [...stores].sort((a, b) => a.bindingRef.localeCompare(b.bindingRef));
  if (new Set(ordered.map((store) => store.bindingRef)).size !== ordered.length)
    throw new Error('statement_consent_projection_targets_invalid');
  const targets = JSON.stringify(
    ordered.map((store) => [store.bindingRef, store.identity ?? null])
  );
  const encodedTargets = encodeTargetsValueJson(targets);
  const jobs = await metadata.query<RawProjectionJobRow>(
    `SELECT state_key,
            lease_owner AS statement_id,
            epoch_or_version AS definition_generation,
            fencing_token AS fencing_token_alias,
            fencing_token AS closed_generation,
            status AS mode,
            value_json,
            correlation_id AS cursor_binding_ref
       FROM core_coordination_state
      WHERE scope_id = ?
        AND namespace = 'schema_metadata'
        AND lease_owner IS NOT NULL
      ORDER BY updated_at, lease_owner
      LIMIT ?`,
    [tenantId, pageSize]
  );
  for (const raw of jobs) {
    const job: StatementConsentProjection = {
      statement_id: raw.statement_id,
      definition_generation: Number(raw.definition_generation),
      closed_generation: Number(raw.closed_generation),
      mode: raw.mode,
    };
    const stateKey = statementConsentProjectionJobKey(job.statement_id);
    const key = [tenantId, stateKey, job.definition_generation, job.closed_generation];
    // Rotate pending work even when one shard fails, so it cannot starve later statements.
    const touched = await metadata.execute(
      `UPDATE core_coordination_state
          SET updated_at = ?
        WHERE scope_id = ?
          AND namespace = 'schema_metadata'
          AND state_key = ?
          AND epoch_or_version = ?
          AND fencing_token = ?`,
      [Date.now(), ...key]
    );
    if (touched.rowsAffected !== 1) continue;
    let cursor = raw.cursor_binding_ref;
    const currentTargets = decodeTargetsValueJson(raw.value_json);
    if (currentTargets !== targets) {
      const reset = await metadata.execute(
        `UPDATE core_coordination_state
            SET value_json = ?,
                correlation_id = NULL
          WHERE scope_id = ?
            AND namespace = 'schema_metadata'
            AND state_key = ?
            AND epoch_or_version = ?
            AND fencing_token = ?
            AND COALESCE(value_json, '') = ?`,
        [encodedTargets, ...key, raw.value_json ?? '']
      );
      if (reset.rowsAffected !== 1) continue;
      cursor = null;
    }
    const pending = ordered.filter(
      (store) => cursor === null || store.bindingRef.localeCompare(cursor) > 0
    );
    for (const store of pending.slice(0, pageSize)) {
      await projectStatementConsentGeneration(store.adapter, tenantId, job);
      const acknowledged = await metadata.execute(
        `UPDATE core_coordination_state
            SET correlation_id = ?,
                updated_at = ?
          WHERE scope_id = ?
            AND namespace = 'schema_metadata'
            AND state_key = ?
            AND epoch_or_version = ?
            AND fencing_token = ?
            AND value_json = ?
            AND COALESCE(correlation_id, '') = ?`,
        [store.bindingRef, Date.now(), ...key, encodedTargets, cursor ?? '']
      );
      if (acknowledged.rowsAffected !== 1) return;
      cursor = store.bindingRef;
    }
    if (pending.length <= pageSize) {
      await metadata.execute(
        `DELETE FROM core_coordination_state
          WHERE scope_id = ?
            AND namespace = 'schema_metadata'
            AND state_key = ?
            AND epoch_or_version = ?
            AND fencing_token = ?
            AND value_json = ?
            AND COALESCE(correlation_id, '') = ?`,
        [...key, encodedTargets, cursor ?? '']
      );
    }
  }
}

async function pageSize(env: Env, name: string, fallback: number): Promise<number> {
  const raw: unknown =
    Reflect.get(env, name) ?? (await env.KV?.get(name.toLowerCase())) ?? fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > DEFAULT_TENANT_PAGE_SIZE)
    throw new Error('statement_consent_projection_page_invalid');
  return value;
}

export async function processStatementConsentProjectionJobs(
  env: Env,
  log: { warn(message: string, meta?: Record<string, unknown>): void }
): Promise<void> {
  const size = await pageSize(env, 'STATEMENT_CONSENT_PROJECTION_PAGE_SIZE', DEFAULT_PAGE_SIZE);
  const run = async (metadata: DatabaseAdapter, tenantId: string, stores: ProjectionStore[]) => {
    try {
      await projectStatementConsentJobPage(metadata, tenantId, stores, size);
    } catch (error) {
      log.warn('Statement consent projection remains pending', {
        tenantId,
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
    }
  };
  const tenantPageSize = await pageSize(
    env,
    'STATEMENT_CONSENT_PROJECTION_TENANT_PAGE_SIZE',
    DEFAULT_TENANT_PAGE_SIZE
  );
  const cursorStore = env.AUTHRIM_CONFIG ?? env.KV;
  if (!cursorStore) throw new Error('statement_consent_projection_directory_unavailable');
  const afterTenantId = (await cursorStore.get(CURSOR_KEY)) ?? '';
  // Explicit nonrouted deployments keep every tenant in the one Core binding.
  if (!env.TENANT_RUNTIME_REGISTRY) {
    const metadata = ensureDatabaseAdapter(env.DB, 'statement-consent-projection-metadata');
    const tenants = await metadata.query<{ tenant_id: string }>(
      `SELECT DISTINCT scope_id AS tenant_id
         FROM core_coordination_state
        WHERE namespace = 'schema_metadata'
          AND lease_owner IS NOT NULL
          AND scope_id > ?
        ORDER BY scope_id
        LIMIT ?`,
      [afterTenantId, tenantPageSize]
    );
    for (const tenant of tenants)
      await run(metadata, tenant.tenant_id, [{ bindingRef: 'tenant-default', adapter: metadata }]);
    await cursorStore.put(
      CURSOR_KEY,
      tenants.length === tenantPageSize ? tenants[tenants.length - 1].tenant_id : ''
    );
    return;
  }
  // The directory takes an absent cursor as undefined; an empty string is an invalid cursor.
  const tenants = await listEnvironmentTenantDefaultStores(env, {
    limit: tenantPageSize,
    afterTenantId: afterTenantId || undefined,
  });
  for (const tenant of tenants) {
    const metadata = ensureDatabaseAdapter(
      tenant.store.source,
      'statement-consent-projection-metadata'
    );
    try {
      const stores = await tenantCoreStores(env, tenant.tenantId, {
        accountsOfRoutedTenant: true,
        purpose: 'statement-consent-projection',
      });
      await run(metadata, tenant.tenantId, stores);
    } catch (error) {
      log.warn('Statement consent projection store resolution remains pending', {
        tenantId: tenant.tenantId,
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
    }
  }
  await cursorStore.put(
    CURSOR_KEY,
    tenants.length === tenantPageSize ? tenants[tenants.length - 1].tenantId : ''
  );
}
