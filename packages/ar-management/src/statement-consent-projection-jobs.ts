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

export interface ProjectionStore {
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

export interface ProjectionJobPageOptions {
  /**
   * What happens to a finished job's row. `delete` (the default) removes it. `clear`, for a
   * database role that may not delete from this table, empties the columns that make it a job: a
   * row without `lease_owner` is no job, and without `correlation_id` it is not taken for a consent
   * guard either (ensureStatementConsentTenantGuard). The next change of the statement fills the
   * same row again (enqueueStatementConsentProjection).
   */
  completion?: 'delete' | 'clear';
  /** Asked before each job: true leaves it, and the rest, for a later call. */
  stop?: () => boolean;
  /** Called before each job that is tried. */
  onJob?: () => void;
}

/** Exposed for real multi-database fault tests; callers resolve stores from the trusted registry. */
export async function projectStatementConsentJobPage(
  metadata: DatabaseAdapter,
  tenantId: string,
  stores: readonly ProjectionStore[],
  pageSize: number,
  options: ProjectionJobPageOptions = {}
): Promise<{ completed: number; stopped: boolean }> {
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
  // A deleted row takes no late write of another worker; a cleared one must refuse it by itself.
  const clear = options.completion === 'clear';
  const stillJob = clear ? '\n          AND lease_owner IS NOT NULL' : '';
  let completed = 0;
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
    if (options.stop?.()) return { completed, stopped: true };
    options.onJob?.();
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
          AND fencing_token = ?${stillJob}`,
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
            AND COALESCE(value_json, '') = ?${stillJob}`,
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
            AND COALESCE(correlation_id, '') = ?${stillJob}`,
        [store.bindingRef, Date.now(), ...key, encodedTargets, cursor ?? '']
      );
      if (acknowledged.rowsAffected !== 1) return { completed, stopped: false };
      cursor = store.bindingRef;
    }
    if (pending.length <= pageSize) {
      const finished = await metadata.execute(
        `${
          clear
            ? `UPDATE core_coordination_state
            SET lease_owner = NULL,
                correlation_id = NULL,
                value_json = NULL`
            : 'DELETE FROM core_coordination_state'
        }
          WHERE scope_id = ?
            AND namespace = 'schema_metadata'
            AND state_key = ?
            AND epoch_or_version = ?
            AND fencing_token = ?
            AND value_json = ?
            AND COALESCE(correlation_id, '') = ?${stillJob}`,
        [...key, encodedTargets, cursor ?? '']
      );
      completed += finished.rowsAffected;
    }
  }
  return { completed, stopped: false };
}

/** A tenant a pass visits: its metadata database, and its account stores when they are needed. */
export interface ProjectionTenant {
  tenantId: string;
  metadata: DatabaseAdapter;
  stores(): Promise<ProjectionStore[]>;
}

export interface ProjectionPassInput {
  /** Jobs per tenant. */
  pageSize: number;
  tenantPageSize: number;
  /** The last tenant visited; empty: from the first. */
  cursor: { get(): Promise<string | null>; put(value: string): Promise<unknown> };
  /** One page of tenants in the order of their IDs, past `after`. */
  tenants(after: string, limit: number): Promise<ProjectionTenant[]>;
  /** Asked before each tenant and each job; a tenant it cuts short is visited again first. */
  stop?: () => boolean;
  /** Called before each job that is tried. */
  onJob?: () => void;
  completion?: ProjectionJobPageOptions['completion'];
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface ProjectionPassResult {
  /** Jobs finished. */
  completed: number;
  /** Tenants whose jobs could not all be projected; they stay for a later pass. */
  failed: number;
  stopped: boolean;
  /** The pass reached the last tenant: the next one starts from the first. */
  lastPage: boolean;
}

/** One page of tenants, each on its own: one that fails does not hold up the others. */
export async function runStatementConsentProjectionPass(
  input: ProjectionPassInput
): Promise<ProjectionPassResult> {
  const after = (await input.cursor.get()) ?? '';
  const tenants = await input.tenants(after, input.tenantPageSize);
  let completed = 0;
  let failed = 0;
  let visited = after;
  for (const tenant of tenants) {
    let stopped = input.stop?.() ?? false;
    if (!stopped) {
      let stores: ProjectionStore[] | null = null;
      try {
        stores = await tenant.stores();
        const page = await projectStatementConsentJobPage(
          tenant.metadata,
          tenant.tenantId,
          stores,
          input.pageSize,
          { completion: input.completion, stop: input.stop, onJob: input.onJob }
        );
        completed += page.completed;
        stopped = page.stopped;
      } catch (error) {
        failed += 1;
        input.log.warn(
          stores
            ? 'Statement consent projection remains pending'
            : 'Statement consent projection store resolution remains pending',
          {
            tenantId: tenant.tenantId,
            errorType: error instanceof Error ? error.name : 'Unknown',
          }
        );
      }
    }
    if (stopped) {
      await input.cursor.put(visited);
      return { completed, failed, stopped: true, lastPage: false };
    }
    visited = tenant.tenantId;
  }
  const lastPage = tenants.length !== input.tenantPageSize;
  await input.cursor.put(lastPage ? '' : visited);
  return { completed, failed, stopped: false, lastPage };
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
  const tenantPageSize = await pageSize(
    env,
    'STATEMENT_CONSENT_PROJECTION_TENANT_PAGE_SIZE',
    DEFAULT_TENANT_PAGE_SIZE
  );
  const cursorStore = env.AUTHRIM_CONFIG ?? env.KV;
  if (!cursorStore) throw new Error('statement_consent_projection_directory_unavailable');
  await runStatementConsentProjectionPass({
    pageSize: size,
    tenantPageSize,
    cursor: {
      get: () => cursorStore.get(CURSOR_KEY),
      put: (value) => cursorStore.put(CURSOR_KEY, value),
    },
    tenants: (after, limit) =>
      env.TENANT_RUNTIME_REGISTRY
        ? registryTenants(env, after, limit)
        : // Explicit nonrouted deployments keep every tenant in the one Core binding.
          pendingTenants(env, after, limit),
    log,
  });
}

async function pendingTenants(env: Env, after: string, limit: number): Promise<ProjectionTenant[]> {
  const metadata = ensureDatabaseAdapter(env.DB, 'statement-consent-projection-metadata');
  const tenants = await metadata.query<{ tenant_id: string }>(
    `SELECT DISTINCT scope_id AS tenant_id
         FROM core_coordination_state
        WHERE namespace = 'schema_metadata'
          AND lease_owner IS NOT NULL
          AND scope_id > ?
        ORDER BY scope_id
        LIMIT ?`,
    [after, limit]
  );
  return tenants.map((tenant) => ({
    tenantId: tenant.tenant_id,
    metadata,
    stores: async () => [{ bindingRef: 'tenant-default', adapter: metadata }],
  }));
}

async function registryTenants(
  env: Env,
  after: string,
  limit: number
): Promise<ProjectionTenant[]> {
  // The directory takes an absent cursor as undefined; an empty string is an invalid cursor.
  const tenants = await listEnvironmentTenantDefaultStores(env, {
    limit,
    afterTenantId: after || undefined,
  });
  return tenants.map((tenant) => ({
    tenantId: tenant.tenantId,
    metadata: ensureDatabaseAdapter(tenant.store.source, 'statement-consent-projection-metadata'),
    stores: () =>
      tenantCoreStores(env, tenant.tenantId, {
        accountsOfRoutedTenant: true,
        purpose: 'statement-consent-projection',
      }),
  }));
}
