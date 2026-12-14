/**
 * The tenant alias directory (`lookup_tenant_aliases` and its `lookup_bucket_counters`), as a port
 * the Admin API writes through, independent of where the Lookup database lives.
 *
 * - The lifecycle rules (which transition is allowed, which lifecycle columns a state has, the
 *   canonical route projection) and the SQL are shared here, so every implementation applies the
 *   same rules with the same statements.
 * - Two implementations: ar-management's binding-routed one (the default, unchanged: a signed
 *   shard registry names one Lookup binding per virtual bucket), and createSqlLookupAliasDirectory
 *   below, over one DatabaseAdapter that holds every bucket. A runtime that supplies the port in its
 *   Env (`LOOKUP_ALIAS_DIRECTORY`) gets the latter; nothing in the handlers depends on which.
 *
 * Portable SQL only: no engine-specific statement, no SELECT ... FOR UPDATE. Concurrency rests on
 * the table's primary key and unique partial index (the upsert's arbiter) and on conditional
 * counter updates, as on Cloudflare.
 */
import type { DatabaseAdapter } from '../../db/adapter';
import {
  validateTenantAliasRouteProjection,
  type TenantAliasRouteProjection,
} from '../control-plane/control-plane-contracts';
import type { LookupAliasIndex } from './blind-index';

export type LookupAliasLifecycle = 'pending' | 'active' | 'disabled';

/** One alias as the writer prepared it (its blind index and the projection it will carry). */
export interface PreparedLookupAlias {
  index: LookupAliasIndex;
  projectionJson: string;
  /** At most one live tenant may own the value (tenant code, slug, invitation, custom domain). */
  uniqueOwner: boolean;
  /** A disabled row may be prepared again (discovery aliases). */
  reusable: boolean;
}

export interface LookupAliasWrite {
  tenantId: string;
  routeProjection: TenantAliasRouteProjection;
  now?: number;
  aliases: readonly PreparedLookupAlias[];
  state: LookupAliasLifecycle;
  activeRouteMigration: boolean;
}

/** What the Admin API needs of the tenant alias directory. */
export interface LookupAliasDirectoryPort {
  /** The route projection a discovery alias of this tenant carries. */
  discoveryRouteProjection(tenantId: string): Promise<TenantAliasRouteProjection>;
  /** Reads what a write reads and writes nothing; throws when a write could not proceed yet. */
  assertWritable(): Promise<void>;
  /**
   * Moves each alias to `state`, checking every alias's transition before the first write.
   * Errors: `tenant_alias_not_prepared`, `tenant_alias_lifecycle_terminal`,
   * `tenant_alias_transition_invalid`, `tenant_alias_already_owned`, ... (see assertLookupAliasTransition).
   */
  writeAliases(write: LookupAliasWrite): Promise<void>;
  /**
   * Activates each alias only where it is live (`pending` or already `active`), by a write that
   * is conditional on that state in the Lookup database itself: an alias that is `disabled` (or
   * has no row) when the write runs stays as it is, however stale the caller's reasons. No
   * re-preparation ever. Errors as writeAliases for a projection that changed, a missing
   * publication counter, or a read-back that holds neither the activated row nor a disabled one.
   * For a caller that must never revive a disabled alias (the audited client follow-up).
   */
  activateLiveAliases(activation: LookupAliasActivation): Promise<void>;
}

export type LookupAliasActivation = Pick<
  LookupAliasWrite,
  'tenantId' | 'routeProjection' | 'now' | 'aliases'
>;

export interface LookupAliasRow {
  tenant_id: string;
  route_schema_version: number | string;
  route_projection_json: string;
  tenant_lifecycle_state: string;
  runtime_route_status: string;
  lifecycle_state: string;
}

/** The statements every implementation runs (same text on every engine). */
export const LOOKUP_ALIAS_SQL = {
  liveOwners: `SELECT tenant_id, route_schema_version, route_projection_json,
                  tenant_lifecycle_state, runtime_route_status, lifecycle_state
             FROM lookup_tenant_aliases
            WHERE virtual_bucket = ? AND alias_kind = ? AND alias_sha256_digest = ?
              AND lifecycle_state <> 'disabled'
            LIMIT 2`,
  existing: `SELECT tenant_id, route_schema_version, route_projection_json,
                tenant_lifecycle_state, runtime_route_status, lifecycle_state
           FROM lookup_tenant_aliases
          WHERE virtual_bucket = ? AND alias_kind = ? AND alias_sha256_digest = ?
            AND tenant_id = ?
          LIMIT 1`,
  publicationCounter: `SELECT 1 AS present FROM lookup_bucket_counters WHERE virtual_bucket = ?`,
  upsert: `INSERT INTO lookup_tenant_aliases (
           virtual_bucket, alias_kind, alias_sha256_digest, tenant_id,
           route_schema_version, route_projection_json, tenant_lifecycle_state,
           runtime_route_status, lifecycle_state, created_at, updated_at, disabled_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(virtual_bucket, alias_kind, alias_sha256_digest, tenant_id) DO UPDATE SET
           route_schema_version = excluded.route_schema_version,
           route_projection_json = excluded.route_projection_json,
           tenant_lifecycle_state = excluded.tenant_lifecycle_state,
           runtime_route_status = excluded.runtime_route_status,
           lifecycle_state = excluded.lifecycle_state,
           disabled_at = CASE
             WHEN excluded.lifecycle_state = 'disabled'
             THEN COALESCE(lookup_tenant_aliases.disabled_at, excluded.updated_at)
             ELSE NULL
           END,
           updated_at = excluded.updated_at`,
  counterActivate: `UPDATE lookup_bucket_counters
                  SET estimated_active_alias_count = estimated_active_alias_count + 1,
                      reconciliation_cursor = 'alias-batch',
                      reconciliation_error_code = NULL,
                      updated_at = ?,
                      successful_route_publication_count = successful_route_publication_count + 1,
                      publication_counter_updated_at = CASE
                        WHEN publication_counter_updated_at >= ? THEN publication_counter_updated_at
                        ELSE ?
                      END
                WHERE virtual_bucket = ?
                  AND NOT EXISTS (
                    SELECT 1 FROM lookup_tenant_aliases
                     WHERE virtual_bucket = ? AND alias_kind = ?
                       AND alias_sha256_digest = ? AND tenant_id = ?
                       AND lifecycle_state = 'active'
                  )`,
  counterDeactivate: `UPDATE lookup_bucket_counters
                  SET estimated_active_alias_count = CASE
                        WHEN estimated_active_alias_count > 0
                        THEN estimated_active_alias_count - 1
                        ELSE 0
                      END,
                      reconciliation_cursor = 'alias-batch',
                      reconciliation_error_code = NULL,
                      updated_at = ?
                WHERE virtual_bucket = ?
                  AND EXISTS (
                    SELECT 1 FROM lookup_tenant_aliases
                     WHERE virtual_bucket = ? AND alias_kind = ?
                       AND alias_sha256_digest = ? AND tenant_id = ?
                       AND lifecycle_state = 'active'
                  )`,
} as const;

/**
 * The statements of activateLiveAliases only (no existing operation runs them): the counter moves
 * only while the alias is `pending` with the projection being activated, and the alias becomes
 * `active` only while it is `pending` or `active` with that projection. A `disabled` alias (or no
 * row) matches neither, so the write is a no-op there by construction.
 */
export const LOOKUP_ALIAS_LIVE_ACTIVATION_SQL = {
  counterActivateIfPending: `UPDATE lookup_bucket_counters
                  SET estimated_active_alias_count = estimated_active_alias_count + 1,
                      reconciliation_cursor = 'alias-batch',
                      reconciliation_error_code = NULL,
                      updated_at = ?,
                      successful_route_publication_count = successful_route_publication_count + 1,
                      publication_counter_updated_at = CASE
                        WHEN publication_counter_updated_at >= ? THEN publication_counter_updated_at
                        ELSE ?
                      END
                WHERE virtual_bucket = ?
                  AND EXISTS (
                    SELECT 1 FROM lookup_tenant_aliases
                     WHERE virtual_bucket = ? AND alias_kind = ?
                       AND alias_sha256_digest = ? AND tenant_id = ?
                       AND lifecycle_state = 'pending' AND route_projection_json = ?
                  )`,
  activateIfLive: `UPDATE lookup_tenant_aliases
                SET tenant_lifecycle_state = 'active',
                    runtime_route_status = 'active',
                    lifecycle_state = 'active',
                    disabled_at = NULL,
                    updated_at = ?
              WHERE virtual_bucket = ? AND alias_kind = ? AND alias_sha256_digest = ?
                AND tenant_id = ? AND lifecycle_state IN ('pending', 'active')
                AND route_projection_json = ?`,
} as const;

export const LOOKUP_ALIAS_LIVE_ACTIVATION_PARAMS = {
  counterActivateIfPending: (
    index: LookupAliasIndex,
    tenantId: string,
    projectionJson: string,
    now: number
  ) => [
    now,
    now,
    now,
    index.virtualBucket,
    index.virtualBucket,
    index.aliasKind,
    index.digest,
    tenantId,
    projectionJson,
  ],
  activateIfLive: (
    index: LookupAliasIndex,
    tenantId: string,
    projectionJson: string,
    now: number
  ) => [now, index.virtualBucket, index.aliasKind, index.digest, tenantId, projectionJson],
} as const;

/**
 * Which aliases of a live activation need a write: those whose row is `pending` or `active` (a
 * projection that changed throws, as an activation does). No row, or `disabled`: none.
 */
export function lookupAliasLiveActivationTarget(
  existing: LookupAliasRow | null,
  projection: TenantAliasRouteProjection,
  projectionJson: string,
  reusable: boolean
): boolean {
  if (!existing || existing.lifecycle_state === 'disabled') return false;
  assertLookupAliasTransition(existing, 'active', projection, projectionJson, false, reusable);
  return true;
}

/** A live activation's read-back: the activated row, or a row disabled meanwhile (left so). */
export function lookupAliasLiveActivationReflected(
  reflected: LookupAliasRow | null,
  activation: Pick<LookupAliasActivation, 'tenantId' | 'routeProjection'>,
  projectionJson: string
): boolean {
  return (
    lookupAliasReflected(
      reflected,
      { ...activation, state: 'active', activeRouteMigration: false },
      projectionJson
    ) ||
    (reflected !== null &&
      reflected.tenant_id === activation.tenantId &&
      reflected.lifecycle_state === 'disabled')
  );
}

/** The bound parameters of each statement, in the order the SQL above names them. */
export const LOOKUP_ALIAS_PARAMS = {
  key: (index: LookupAliasIndex) => [index.virtualBucket, index.aliasKind, index.digest],
  existing: (index: LookupAliasIndex, tenantId: string) => [
    index.virtualBucket,
    index.aliasKind,
    index.digest,
    tenantId,
  ],
  upsert: (
    index: LookupAliasIndex,
    write: Pick<
      LookupAliasWrite,
      'tenantId' | 'routeProjection' | 'state' | 'activeRouteMigration'
    >,
    projectionJson: string,
    now: number
  ) => {
    const columns = lookupAliasLifecycleColumns(write.state, write.activeRouteMigration);
    return [
      index.virtualBucket,
      index.aliasKind,
      index.digest,
      write.tenantId,
      write.routeProjection.schemaVersion,
      projectionJson,
      columns.tenantLifecycleState,
      columns.runtimeRouteStatus,
      write.state,
      now,
      now,
      write.state === 'disabled' ? now : null,
    ];
  },
  counterActivate: (index: LookupAliasIndex, tenantId: string, now: number) => [
    now,
    now,
    now,
    index.virtualBucket,
    index.virtualBucket,
    index.aliasKind,
    index.digest,
    tenantId,
  ],
  counterDeactivate: (index: LookupAliasIndex, tenantId: string, now: number) => [
    now,
    index.virtualBucket,
    index.virtualBucket,
    index.aliasKind,
    index.digest,
    tenantId,
  ],
} as const;

export function lookupAliasLifecycleColumns(
  state: LookupAliasLifecycle,
  activeRouteMigration: boolean
): {
  tenantLifecycleState: 'creating' | 'active' | 'disabled';
  runtimeRouteStatus: 'pending' | 'active' | 'disabled';
} {
  switch (state) {
    case 'pending':
      return {
        tenantLifecycleState: activeRouteMigration ? 'active' : 'creating',
        runtimeRouteStatus: 'pending',
      };
    case 'active':
      return { tenantLifecycleState: 'active', runtimeRouteStatus: 'active' };
    case 'disabled':
      return { tenantLifecycleState: 'disabled', runtimeRouteStatus: 'disabled' };
  }
}

export function lookupAliasNumeric(value: number | string, code: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(code);
  return parsed;
}

export function canonicalTenantAliasRouteProjection(
  value: TenantAliasRouteProjection
): TenantAliasRouteProjection {
  const validated = validateTenantAliasRouteProjection(value);
  return {
    schemaVersion: validated.schemaVersion,
    tenantRouteGeneration: validated.tenantRouteGeneration,
    residencyPolicyId: validated.residencyPolicyId,
    target: {
      dataRole: 'tenant_core/default',
      residencyPartition: validated.target.residencyPartition,
      shardId: validated.target.shardId,
      bindingRef: validated.target.bindingRef,
      requiredBindingRouteGeneration: validated.target.requiredBindingRouteGeneration,
    },
  };
}

function decodeExistingProjection(value: string): TenantAliasRouteProjection {
  if (typeof value !== 'string' || value.length > 16_384) {
    throw new Error('tenant_alias_projection_invalid');
  }
  try {
    return canonicalTenantAliasRouteProjection(JSON.parse(value) as TenantAliasRouteProjection);
  } catch {
    throw new Error('tenant_alias_projection_invalid');
  }
}

export function assertLookupAliasTransition(
  existing: LookupAliasRow | null,
  state: LookupAliasLifecycle,
  projection: TenantAliasRouteProjection,
  projectionJson: string,
  activeRouteMigration: boolean,
  reusable: boolean
): void {
  if (!existing) {
    if (state !== 'pending') throw new Error('tenant_alias_not_prepared');
    return;
  }
  if (existing.lifecycle_state === 'disabled') {
    if (reusable && (state === 'pending' || state === 'disabled')) return;
    throw new Error('tenant_alias_lifecycle_terminal');
  }
  const existingGeneration = lookupAliasNumeric(
    existing.route_schema_version,
    'tenant_alias_route_schema_version_invalid'
  );
  const existingProjection = decodeExistingProjection(existing.route_projection_json);
  if (existingGeneration !== existingProjection.schemaVersion) {
    throw new Error('tenant_alias_route_schema_version_invalid');
  }
  if (state === 'pending') {
    const initialRetry =
      existing.lifecycle_state === 'pending' &&
      projection.schemaVersion >= existingGeneration &&
      projection.tenantRouteGeneration >= existingProjection.tenantRouteGeneration &&
      (projection.tenantRouteGeneration > existingProjection.tenantRouteGeneration ||
        existing.route_projection_json === projectionJson);
    const placementMigration =
      activeRouteMigration &&
      existing.lifecycle_state === 'active' &&
      projection.schemaVersion >= existingGeneration &&
      projection.tenantRouteGeneration > existingProjection.tenantRouteGeneration;
    if (!initialRetry && !placementMigration) {
      throw new Error('tenant_alias_transition_invalid');
    }
    return;
  }
  if (existing.route_projection_json !== projectionJson) {
    throw new Error('tenant_alias_projection_changed_during_activation');
  }
  if (state === 'active' && !['pending', 'active'].includes(existing.lifecycle_state)) {
    throw new Error('tenant_alias_transition_invalid');
  }
}

/** Whether a row read back after the write holds exactly what was written. */
export function lookupAliasReflected(
  reflected: LookupAliasRow | null,
  write: Pick<LookupAliasWrite, 'tenantId' | 'routeProjection' | 'state' | 'activeRouteMigration'>,
  projectionJson: string
): boolean {
  const columns = lookupAliasLifecycleColumns(write.state, write.activeRouteMigration);
  return (
    reflected !== null &&
    reflected.tenant_id === write.tenantId &&
    lookupAliasNumeric(
      reflected.route_schema_version,
      'tenant_alias_route_schema_version_invalid'
    ) === write.routeProjection.schemaVersion &&
    reflected.route_projection_json === projectionJson &&
    reflected.tenant_lifecycle_state === columns.tenantLifecycleState &&
    reflected.runtime_route_status === columns.runtimeRouteStatus &&
    reflected.lifecycle_state === write.state
  );
}

/**
 * The SQL-backed port's first statement of every alias batch: an UPDATE of the bucket's counter
 * row that changes nothing (`updated_at` to itself), only to take that row's write lock before the
 * batch reads the alias state. The binding-routed implementation does not run it.
 */
const SQL_COUNTER_ROW_CLAIM = `UPDATE lookup_bucket_counters SET updated_at = updated_at
                                WHERE virtual_bucket = ?`;

export interface SqlLookupAliasDirectoryInput {
  /** The one Lookup database every virtual bucket of this deployment lives in. */
  database: DatabaseAdapter;
  /** The route projection a tenant's discovery aliases carry in this deployment. */
  routeProjection(tenantId: string): TenantAliasRouteProjection;
}

/**
 * The port over one DatabaseAdapter holding every virtual bucket: the same reads, transition
 * checks, statements and read-back as the binding-routed implementation, each alias's counter
 * update and upsert in one atomic batch.
 */
export function createSqlLookupAliasDirectory(
  input: SqlLookupAliasDirectoryInput
): LookupAliasDirectoryPort {
  const db = input.database;
  return {
    async discoveryRouteProjection(tenantId) {
      return canonicalTenantAliasRouteProjection(input.routeProjection(tenantId));
    },
    async assertWritable() {
      await db.query('SELECT 1 AS present FROM lookup_bucket_counters LIMIT 1', [], {
        consistencyClass: 'primary_required',
      });
    },
    async writeAliases(write) {
      const now = write.now ?? Math.floor(Date.now() / 1000);
      if (!Number.isSafeInteger(now) || now < 1) throw new Error('tenant_alias_timestamp_invalid');
      const projection = canonicalTenantAliasRouteProjection(write.routeProjection);
      const read = { consistencyClass: 'primary_required' } as const;
      // Every alias's transition is checked before the first write.
      for (const { index, projectionJson, uniqueOwner, reusable } of write.aliases) {
        if (uniqueOwner) {
          const live = await db.query<LookupAliasRow>(
            LOOKUP_ALIAS_SQL.liveOwners,
            LOOKUP_ALIAS_PARAMS.key(index),
            read
          );
          if (live.length > 1) throw new Error('tenant_alias_live_owner_ambiguous');
          if (live[0] && live[0].tenant_id !== write.tenantId) {
            throw new Error('tenant_alias_already_owned');
          }
        }
        const existing = await db.queryOne<LookupAliasRow>(
          LOOKUP_ALIAS_SQL.existing,
          LOOKUP_ALIAS_PARAMS.existing(index, write.tenantId),
          read
        );
        assertLookupAliasTransition(
          existing,
          write.state,
          projection,
          projectionJson,
          write.activeRouteMigration,
          reusable
        );
      }
      for (const { index, projectionJson } of write.aliases) {
        if (write.state === 'active') {
          const counter = await db.queryOne<{ present: number | string }>(
            LOOKUP_ALIAS_SQL.publicationCounter,
            [index.virtualBucket],
            read
          );
          if (Number(counter?.present) !== 1) {
            throw new Error('tenant_alias_publication_counter_missing');
          }
        }
        // The counter changes by one only when this batch moves the alias into or out of
        // `active`, which its counter statement decides by reading the alias row. Two batches for
        // the same bucket must therefore not both read the alias as it was before either wrote:
        //
        // - PostgreSQL (READ COMMITTED): each statement reads a snapshot taken when it starts, and
        //   an UPDATE that finds its row locked waits, then re-checks only that row; the counter
        //   statement's EXISTS / NOT EXISTS over the alias row is not re-read. So the batch first
        //   claims the bucket's counter row (SQL_COUNTER_ROW_CLAIM): a second batch for the bucket
        //   waits there until the first commits. Its counter statement then starts after that
        //   commit, with a snapshot that holds the first batch's alias change, and no other alias
        //   write of the bucket can commit before it does (every one claims the same row first).
        //   The counter thus moves exactly when this batch's own upsert changes the alias's
        //   `active` state, never twice for one transition. No SELECT ... FOR UPDATE.
        // - SQLite: one writer for the whole database. The claim is the batch's first statement
        //   and a write, so the batch's write lock is held before anything is read; the order
        //   changes nothing there, and the same statements run.
        //
        // A bucket without a counter row has nothing to claim or count (an activation is refused
        // above; a disable then changes no counter).
        await db.batch([
          { sql: SQL_COUNTER_ROW_CLAIM, params: [index.virtualBucket] },
          write.state === 'active'
            ? {
                sql: LOOKUP_ALIAS_SQL.counterActivate,
                params: LOOKUP_ALIAS_PARAMS.counterActivate(index, write.tenantId, now),
              }
            : {
                sql: LOOKUP_ALIAS_SQL.counterDeactivate,
                params: LOOKUP_ALIAS_PARAMS.counterDeactivate(index, write.tenantId, now),
              },
          {
            sql: LOOKUP_ALIAS_SQL.upsert,
            params: LOOKUP_ALIAS_PARAMS.upsert(index, write, projectionJson, now),
            expectedRowsAffected: 1,
          },
        ]);
        const reflected = await db.queryOne<LookupAliasRow>(
          LOOKUP_ALIAS_SQL.existing,
          LOOKUP_ALIAS_PARAMS.existing(index, write.tenantId),
          read
        );
        if (!lookupAliasReflected(reflected, write, projectionJson)) {
          throw new Error('tenant_alias_reflection_failed');
        }
      }
    },
    async activateLiveAliases(activation) {
      const now = activation.now ?? Math.floor(Date.now() / 1000);
      if (!Number.isSafeInteger(now) || now < 1) throw new Error('tenant_alias_timestamp_invalid');
      const projection = canonicalTenantAliasRouteProjection(activation.routeProjection);
      const live = { ...activation, routeProjection: projection };
      const read = { consistencyClass: 'primary_required' } as const;
      const targets: PreparedLookupAlias[] = [];
      for (const alias of activation.aliases) {
        const existing = await db.queryOne<LookupAliasRow>(
          LOOKUP_ALIAS_SQL.existing,
          LOOKUP_ALIAS_PARAMS.existing(alias.index, activation.tenantId),
          read
        );
        if (
          lookupAliasLiveActivationTarget(
            existing,
            projection,
            alias.projectionJson,
            alias.reusable
          )
        )
          targets.push(alias);
      }
      for (const { index, projectionJson } of targets) {
        const counter = await db.queryOne<{ present: number | string }>(
          LOOKUP_ALIAS_SQL.publicationCounter,
          [index.virtualBucket],
          read
        );
        if (Number(counter?.present) !== 1) {
          throw new Error('tenant_alias_publication_counter_missing');
        }
        // The bucket's counter row is claimed first, for the reason given in writeAliases; then
        // both statements are conditional on the alias's state as it is now, so an alias disabled
        // since the read above is neither counted nor activated.
        await db.batch([
          { sql: SQL_COUNTER_ROW_CLAIM, params: [index.virtualBucket] },
          {
            sql: LOOKUP_ALIAS_LIVE_ACTIVATION_SQL.counterActivateIfPending,
            params: LOOKUP_ALIAS_LIVE_ACTIVATION_PARAMS.counterActivateIfPending(
              index,
              activation.tenantId,
              projectionJson,
              now
            ),
          },
          {
            sql: LOOKUP_ALIAS_LIVE_ACTIVATION_SQL.activateIfLive,
            params: LOOKUP_ALIAS_LIVE_ACTIVATION_PARAMS.activateIfLive(
              index,
              activation.tenantId,
              projectionJson,
              now
            ),
          },
        ]);
        const reflected = await db.queryOne<LookupAliasRow>(
          LOOKUP_ALIAS_SQL.existing,
          LOOKUP_ALIAS_PARAMS.existing(index, activation.tenantId),
          read
        );
        if (!lookupAliasLiveActivationReflected(reflected, live, projectionJson)) {
          throw new Error('tenant_alias_reflection_failed');
        }
      }
    },
  };
}
