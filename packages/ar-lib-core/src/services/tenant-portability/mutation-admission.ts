import { sqliteBoundaryClockParameter } from './sqlite-boundary-clock';
import type { DatabaseAdapter } from '../../db/adapter';

type Database = Pick<DatabaseAdapter, 'queryOne' | 'execute'>;
/** Bounded cross-store admission window measured from the persisted begin timestamp. */
export const TENANT_BACKUP_BOUNDARY_DEADLINE_MS = 5_000;
export const TENANT_BACKUP_LEGACY_BOUNDARY_DEADLINE_MS = 2_000;
export const TENANT_BACKUP_INTERMEDIATE_BOUNDARY_DEADLINE_MS = 15_000;
export const TENANT_BACKUP_LONG_BOUNDARY_DEADLINE_MS = 60_000;
/**
 * The admission windows a caller may ask for when it creates a boundary (the stored CHECK also
 * keeps the legacy 2 s). The window bounds how long tenant writers are refused if the exporter stops
 * mid-hold; a released or aborted boundary admits writers again at once.
 */
export const TENANT_BACKUP_SELECTABLE_BOUNDARY_DEADLINES_MS: readonly number[] = Object.freeze([
  TENANT_BACKUP_BOUNDARY_DEADLINE_MS,
  TENANT_BACKUP_INTERMEDIATE_BOUNDARY_DEADLINE_MS,
  TENANT_BACKUP_LONG_BOUNDARY_DEADLINE_MS,
]);
export function isSelectableTenantBackupBoundaryDeadline(value: unknown): value is number {
  return (
    typeof value === 'number' && TENANT_BACKUP_SELECTABLE_BOUNDARY_DEADLINES_MS.includes(value)
  );
}
/**
 * Legacy permit lease. SAML DR strict admission never treats age as proof that a writer stopped:
 * open requests and RPCs may still be active, so their permits require explicit completion.
 */
export const TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS = 20 * 60 * 1000;
export interface TenantMutationBoundary {
  id: string;
  tenant_id: string;
  operation_id: string;
  inventory_digest: string;
  state: 'draining' | 'held' | 'released' | 'aborted';
  created_at: number;
  deadline_at: number;
  held_at: number | null;
  released_at: number | null;
}

export const SELECT_MUTATION_BOUNDARY_COLUMNS_SQL = `boundary_id AS id, tenant_id, operation_id, inventory_digest, state, created_at, deadline_at, held_at, released_at`;

export function controlMutationPermitBoundaryId(permitId: string): string {
  return `permit:${permitId}`;
}

function validate(now: number, ...ids: string[]): void {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    now > Number.MAX_SAFE_INTEGER - TENANT_BACKUP_BOUNDARY_DEADLINE_MS ||
    ids.some((id) => !/^[A-Za-z0-9_.:-]{1,256}$/.test(id))
  )
    throw new Error('backup_mutation_admission_input');
}

/** Internal Control storage primitive. Callers authenticate tenant and permit capabilities. */
export class TenantBackupMutationAdmission {
  constructor(
    private readonly database: Database,
    private readonly environmentId = 'legacy',
    private readonly databaseClock = false,
    private readonly strictIncompletePermits = false
  ) {
    validate(0, environmentId);
  }

  /**
   * Retry uses the same privately held id. Never share a root permit between independent writers.
   * A background permit (cron work that can wait a round) is also refused while a backup export
   * notice for the tenant has not expired; other permits do not look at notices.
   */
  async acquire(
    tenantId: string,
    permitId: string,
    now: number,
    options: { background?: boolean } = {}
  ): Promise<boolean> {
    return this.acquireScope(tenantId, permitId, now, 'tenant', options.background === true);
  }

  /** A background environment permit is refused while any unexpired export notice exists. */
  async acquireEnvironment(
    permitId: string,
    now: number,
    options: { background?: boolean } = {}
  ): Promise<boolean> {
    return this.acquireScope(
      '__environment__',
      permitId,
      now,
      'environment',
      options.background === true
    );
  }

  private async acquireScope(
    tenantId: string,
    permitId: string,
    now: number,
    scope: 'tenant' | 'environment',
    background: boolean
  ): Promise<boolean> {
    validate(now, tenantId, permitId);
    const permitBoundaryId = controlMutationPermitBoundaryId(permitId);
    const clock = sqliteBoundaryClockParameter(this.databaseClock);
    await this.database.queryOne(
      `INSERT INTO control_backup_boundaries (
         boundary_id, environment_id, tenant_id, boundary_kind, scope, state,
         boundary_clock, resource_id, created_at, updated_at
       )
       SELECT ?, ?, ?, 'mutation_permit', ?, 'active', ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM control_backup_boundaries
           WHERE boundary_kind = 'mutation_boundary'
             AND environment_id = ?
             AND (? = 'environment' OR tenant_id = ?)
             AND state IN ('draining', 'held')
             AND deadline_at > ${clock}
        )${
          background
            ? `
          AND NOT EXISTS (
            SELECT 1 FROM control_backup_boundaries
             WHERE boundary_kind = 'export_notice'
               AND environment_id = ?
               AND (? = 'environment' OR tenant_id = ?)
               AND expires_at > ${clock}
          )`
            : ''
        }
       ON CONFLICT(boundary_id) DO NOTHING
       RETURNING boundary_id AS id`,
      [
        permitBoundaryId,
        this.environmentId,
        tenantId,
        scope,
        now,
        permitId,
        now,
        now,
        this.environmentId,
        scope,
        tenantId,
        now,
        ...(background ? [this.environmentId, scope, tenantId, now] : []),
      ]
    );
    return !!(await this.database.queryOne(
      `SELECT boundary_id AS id
         FROM control_backup_boundaries
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_permit'
          AND resource_id = ?
          AND tenant_id = ?
          AND environment_id = ?
          AND scope = ?
          AND completed_at IS NULL
          AND created_at <= ?`,
      [permitBoundaryId, permitId, tenantId, this.environmentId, scope, now]
    ));
  }

  /** Only the root writer may complete after all nested/deferred effects settle. */
  async complete(tenantId: string, permitId: string, now: number): Promise<void> {
    return this.completeScope(tenantId, permitId, now, 'tenant');
  }

  async completeEnvironment(permitId: string, now: number): Promise<void> {
    return this.completeScope('__environment__', permitId, now, 'environment');
  }

  private async completeScope(
    tenantId: string,
    permitId: string,
    now: number,
    scope: 'tenant' | 'environment'
  ): Promise<void> {
    validate(now, tenantId, permitId);
    const permitBoundaryId = controlMutationPermitBoundaryId(permitId);
    await this.database.execute(
      `INSERT INTO control_backup_boundaries (
         boundary_id, environment_id, tenant_id, boundary_kind, scope, state,
         boundary_clock, resource_id, completed_at, created_at, updated_at
       )
       VALUES (?, ?, ?, 'mutation_permit', ?, 'completed', ?, ?, ?, ?, ?)
       ON CONFLICT(boundary_id) DO UPDATE SET
         state = 'completed',
         completed_at = COALESCE(control_backup_boundaries.completed_at, excluded.completed_at),
         updated_at = excluded.updated_at
       WHERE control_backup_boundaries.boundary_kind = 'mutation_permit'
         AND control_backup_boundaries.tenant_id = excluded.tenant_id
         AND control_backup_boundaries.environment_id = excluded.environment_id
         AND control_backup_boundaries.scope = excluded.scope
         AND control_backup_boundaries.created_at <= excluded.completed_at`,
      [permitBoundaryId, this.environmentId, tenantId, scope, now, permitId, now, now, now]
    );
    await this.database.execute(
      `INSERT INTO control_backup_boundaries (
         boundary_id, environment_id, tenant_id, boundary_kind, scope, state,
         boundary_clock, resource_id, completed_at, created_at, updated_at
       )
       VALUES (?, ?, ?, 'mutation_permit', ?, 'completed', ?, ?, ?, ?, ?)
       ON CONFLICT(boundary_id) DO NOTHING`,
      [permitBoundaryId, this.environmentId, tenantId, scope, now, permitId, now, now, now]
    );
  }

  async begin(input: {
    id: string;
    tenantId: string;
    operationId: string;
    inventoryDigest: string;
    now: number;
  }): Promise<TenantMutationBoundary | null> {
    validate(input.now, input.id, input.tenantId, input.operationId);
    if (!/^[a-f0-9]{64}$/.test(input.inventoryDigest))
      throw new Error('backup_mutation_admission_input');
    const clock = sqliteBoundaryClockParameter(this.databaseClock);
    await this.database.execute(
      `UPDATE control_backup_boundaries
          SET state = 'aborted', updated_at = ?
        WHERE boundary_kind = 'mutation_boundary'
          AND tenant_id = ?
          AND environment_id = ?
          AND state IN ('draining', 'held')
          AND deadline_at <= ${clock}`,
      [input.now, input.tenantId, this.environmentId, input.now]
    );
    await this.database.execute(
      `UPDATE control_backup_boundaries
          SET state = 'draining',
              boundary_clock = ?,
              created_at = ?,
              deadline_at = ?,
              updated_at = ?
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND tenant_id = ?
          AND operation_id = ?
          AND inventory_digest = ?
          AND environment_id = ?
          AND state = 'aborted'
          AND held_at IS NULL
          AND released_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM control_backup_boundaries
             WHERE boundary_kind = 'mutation_boundary'
               AND tenant_id = ?
               AND environment_id = ?
               AND state IN ('draining', 'held')
          )`,
      [
        input.now,
        input.now,
        input.now + TENANT_BACKUP_BOUNDARY_DEADLINE_MS,
        input.now,
        input.id,
        input.tenantId,
        input.operationId,
        input.inventoryDigest,
        this.environmentId,
        input.tenantId,
        this.environmentId,
      ]
    );
    await this.database.queryOne(
      `INSERT INTO control_backup_boundaries (
         boundary_id, environment_id, tenant_id, boundary_kind, state,
         boundary_clock, operation_id, inventory_digest, created_at, deadline_at, updated_at
       )
       SELECT ?, ?, ?, 'mutation_boundary', 'draining', ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM control_backup_boundaries
           WHERE boundary_kind = 'mutation_boundary'
             AND tenant_id = ?
             AND environment_id = ?
             AND state IN ('draining', 'held')
        )
       ON CONFLICT(boundary_id) DO NOTHING
       RETURNING boundary_id AS id`,
      [
        input.id,
        this.environmentId,
        input.tenantId,
        input.now,
        input.operationId,
        input.inventoryDigest,
        input.now,
        input.now + TENANT_BACKUP_BOUNDARY_DEADLINE_MS,
        input.now,
        input.tenantId,
        this.environmentId,
      ]
    );
    return this.database.queryOne<TenantMutationBoundary>(
      `SELECT ${SELECT_MUTATION_BOUNDARY_COLUMNS_SQL}
         FROM control_backup_boundaries
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND tenant_id = ?
          AND operation_id = ?
          AND inventory_digest = ?
          AND environment_id = ?
          AND state IN ('draining', 'held')
          AND created_at <= ?
          AND deadline_at > ${clock}`,
      [
        input.id,
        input.tenantId,
        input.operationId,
        input.inventoryDigest,
        this.environmentId,
        input.now,
        input.now,
      ]
    );
  }

  /** A held SQL gate alone is not a cross-store snapshot: participant receipts are still required. */
  async hold(
    tenantId: string,
    boundaryId: string,
    now: number
  ): Promise<TenantMutationBoundary | null> {
    validate(now, tenantId, boundaryId);
    const clock = sqliteBoundaryClockParameter(this.databaseClock);
    return this.database.queryOne<TenantMutationBoundary>(
      `UPDATE control_backup_boundaries
          SET state = 'held',
              held_at = CASE WHEN state = 'draining' THEN ${clock} ELSE held_at END,
              updated_at = ?
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND tenant_id = ?
          AND environment_id = ?
          AND state IN ('draining', 'held')
          AND (state = 'draining' OR held_at IS NOT NULL)
          AND created_at <= ?
          AND deadline_at > ${clock}
          AND NOT EXISTS (
            SELECT 1 FROM control_backup_boundaries
             WHERE boundary_kind = 'mutation_permit'
               AND (
                 (environment_id = ? AND (tenant_id = ? OR scope = 'environment'))
                 OR (? != 'legacy' AND environment_id = 'legacy')
               )
               AND completed_at IS NULL
               ${this.strictIncompletePermits ? '' : `AND created_at > ${clock} - ${TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS}`}
          )
       RETURNING ${SELECT_MUTATION_BOUNDARY_COLUMNS_SQL}`,
      [
        now,
        now,
        boundaryId,
        tenantId,
        this.environmentId,
        now,
        now,
        this.environmentId,
        tenantId,
        this.environmentId,
        ...(this.strictIncompletePermits ? [] : [now]),
      ]
    );
  }

  async abort(tenantId: string, boundaryId: string, now: number): Promise<void> {
    validate(now, tenantId, boundaryId);
    await this.database.execute(
      `UPDATE control_backup_boundaries
          SET state = 'aborted', updated_at = ?
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND tenant_id = ?
          AND environment_id = ?
          AND state IN ('draining', 'held')
          AND created_at <= ?`,
      [now, boundaryId, tenantId, this.environmentId, now]
    );
  }
}
