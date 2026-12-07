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
    const clock = sqliteBoundaryClockParameter(this.databaseClock);
    await this.database.queryOne(
      `INSERT INTO tenant_backup_mutation_permits(id,tenant_id,created_at,environment_id,scope)
       SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM tenant_backup_mutation_boundaries
         WHERE environment_id=? AND (?='environment' OR tenant_id=?)
         AND state IN ('draining','held') AND deadline_at>${clock})${
           background
             ? `
         AND NOT EXISTS (SELECT 1 FROM tenant_backup_export_notices
           WHERE environment_id=? AND (?='environment' OR tenant_id=?) AND expires_at>${clock})`
             : ''
         }
       ON CONFLICT(id) DO NOTHING RETURNING id`,
      [
        permitId,
        tenantId,
        now,
        this.environmentId,
        scope,
        this.environmentId,
        scope,
        tenantId,
        now,
        ...(background ? [this.environmentId, scope, tenantId, now] : []),
      ]
    );
    return !!(await this.database.queryOne(
      `SELECT id FROM tenant_backup_mutation_permits WHERE id=? AND tenant_id=? AND environment_id=? AND scope=? AND completed_at IS NULL AND created_at<=?`,
      [permitId, tenantId, this.environmentId, scope, now]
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
    await this.database.execute(
      `INSERT INTO tenant_backup_mutation_permits(id,tenant_id,created_at,environment_id,scope,completed_at)
       VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET completed_at=COALESCE(tenant_backup_mutation_permits.completed_at,excluded.completed_at)
       WHERE tenant_backup_mutation_permits.tenant_id=excluded.tenant_id
         AND tenant_backup_mutation_permits.environment_id=excluded.environment_id
         AND tenant_backup_mutation_permits.scope=excluded.scope AND tenant_backup_mutation_permits.created_at<=excluded.completed_at`,
      [permitId, tenantId, now, this.environmentId, scope, now]
    );
    // A writer that lost the reply of its acquisition closes the permit it could not see. When the
    // acquisition is still on its way, this closed record makes it find the permit already
    // completed, so it cannot open a permit no writer will ever close.
    await this.database.execute(
      `INSERT INTO tenant_backup_mutation_permits(id,tenant_id,created_at,completed_at,environment_id,scope)
       VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      [permitId, tenantId, now, now, this.environmentId, scope]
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
    await this.database.execute(
      `UPDATE tenant_backup_mutation_boundaries SET state='aborted' WHERE tenant_id=? AND environment_id=? AND state IN ('draining','held') AND deadline_at<=${sqliteBoundaryClockParameter(this.databaseClock)}`,
      [input.tenantId, this.environmentId, input.now]
    );
    // The boundary id is deterministic, so a retry after a failed admission meets its own aborted
    // row. Re-arm it only if it was never held (no participant can have started a snapshot under
    // it) and the tenant has no other active boundary.
    await this.database.execute(
      `UPDATE tenant_backup_mutation_boundaries SET state='draining',created_at=?,deadline_at=?
       WHERE id=? AND tenant_id=? AND operation_id=? AND inventory_digest=? AND environment_id=?
       AND state='aborted' AND held_at IS NULL AND released_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM tenant_backup_mutation_boundaries
         WHERE tenant_id=? AND environment_id=? AND state IN ('draining','held'))`,
      [
        input.now,
        input.now + TENANT_BACKUP_BOUNDARY_DEADLINE_MS,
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
      `INSERT INTO tenant_backup_mutation_boundaries(id,tenant_id,operation_id,inventory_digest,state,created_at,deadline_at,environment_id)
       SELECT ?,?,?,?,'draining',?,?,? WHERE NOT EXISTS (SELECT 1 FROM tenant_backup_mutation_boundaries
         WHERE tenant_id=? AND environment_id=? AND state IN ('draining','held')) ON CONFLICT(id) DO NOTHING RETURNING id`,
      [
        input.id,
        input.tenantId,
        input.operationId,
        input.inventoryDigest,
        input.now,
        input.now + TENANT_BACKUP_BOUNDARY_DEADLINE_MS,
        this.environmentId,
        input.tenantId,
        this.environmentId,
      ]
    );
    return this.database.queryOne<TenantMutationBoundary>(
      `SELECT * FROM tenant_backup_mutation_boundaries WHERE id=? AND tenant_id=? AND operation_id=? AND inventory_digest=? AND environment_id=?
       AND state IN ('draining','held') AND created_at<=? AND deadline_at>${sqliteBoundaryClockParameter(this.databaseClock)}`,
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
    return this.database.queryOne<TenantMutationBoundary>(
      `UPDATE tenant_backup_mutation_boundaries SET state='held',
         held_at=CASE WHEN state='draining' THEN ${sqliteBoundaryClockParameter(this.databaseClock)} ELSE held_at END
       WHERE id=? AND tenant_id=? AND environment_id=?
       AND state IN ('draining','held') AND (state='draining' OR held_at IS NOT NULL)
       AND created_at<=? AND deadline_at>${sqliteBoundaryClockParameter(this.databaseClock)}
       AND NOT EXISTS (SELECT 1 FROM tenant_backup_mutation_permits WHERE ((environment_id=? AND (tenant_id=? OR scope='environment')) OR (?!='legacy' AND environment_id='legacy')) AND completed_at IS NULL
         ${this.strictIncompletePermits ? '' : `AND created_at>${sqliteBoundaryClockParameter(this.databaseClock)}-${TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS}`})
       RETURNING *`,
      [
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
      `UPDATE tenant_backup_mutation_boundaries SET state='aborted' WHERE id=? AND tenant_id=? AND environment_id=? AND state IN ('draining','held') AND created_at<=?`,
      [boundaryId, tenantId, this.environmentId, now]
    );
  }
}
