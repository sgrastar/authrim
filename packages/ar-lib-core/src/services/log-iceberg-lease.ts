import type { DatabaseAdapter } from '../db/adapter';

// The authoritative clock is the same Admin database used by every guarded write.
export const LOG_ICEBERG_DB_NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000)";
/** The same database clock on PostgreSQL (epoch milliseconds read on the database server). */
export const LOG_ICEBERG_POSTGRES_DB_NOW =
  'CAST(EXTRACT(EPOCH FROM clock_timestamp())*1000 AS BIGINT)';
/**
 * The database clock as SQL for the engine of `adapter`. A restore hold or a lease is compared
 * against this one clock so that an isolate with a skewed clock cannot write past it; it is never
 * replaced by application time. D1/SQLite keep `LOG_ICEBERG_DB_NOW` byte for byte; an engine that
 * is neither fails on its first statement (strftime is unknown there), never on a silent fallback.
 */
export function logIcebergDbNow(adapter: Pick<DatabaseAdapter, 'getType'>): string {
  return /postgres|hyperdrive/u.test(adapter.getType())
    ? LOG_ICEBERG_POSTGRES_DB_NOW
    : LOG_ICEBERG_DB_NOW;
}
export class LogIcebergTableLease {
  readonly token = crypto.randomUUID();
  readonly taskId: string;
  /**
   * @param dbNow The database clock as SQL. The remote archive's callers keep the D1/SQLite
   * default; the hot-only store passes `logIcebergDbNow(admin)` so the lease also runs on
   * PostgreSQL.
   */
  constructor(
    readonly admin: DatabaseAdapter,
    tableUuid: string,
    readonly dbNow: string = LOG_ICEBERG_DB_NOW
  ) {
    this.taskId = `log_iceberg:${tableUuid}`;
  }
  get predicate(): string {
    return `EXISTS(SELECT 1 FROM admin_coordination_state WHERE scope_id='__platform__' AND namespace='scheduled_task_lease' AND state_key=? AND lease_owner=? AND lease_expires_at>${this.dbNow})`;
  }
  get params(): string[] {
    return [this.taskId, this.token];
  }
  async acquire(): Promise<boolean> {
    try {
      await this.admin.execute(
        `INSERT INTO admin_coordination_state(scope_id,namespace,state_key,lease_owner,lease_expires_at,updated_at)
        VALUES('__platform__','scheduled_task_lease',?,?,${this.dbNow}+60000,${this.dbNow})
        ON CONFLICT(scope_id,namespace,state_key) DO UPDATE SET lease_owner=excluded.lease_owner,lease_expires_at=excluded.lease_expires_at,updated_at=excluded.updated_at
        WHERE admin_coordination_state.lease_expires_at<=${this.dbNow}`,
        this.params
      );
    } catch (error) {
      // A lost reply is reconciled with the SAME private token, never a new lease.
      if (!(await this.isActive())) throw error;
    }
    return this.isActive();
  }
  async isActive(): Promise<boolean> {
    return Boolean(
      await this.admin.queryOne<{ active: number }>(
        `SELECT 1 AS active WHERE ${this.predicate}`,
        this.params,
        { consistencyClass: 'primary_required' }
      )
    );
  }
  async assert(): Promise<void> {
    if (!(await this.isActive())) throw new Error('log_iceberg_stale_fence');
  }
  async release(): Promise<void> {
    await this.admin.execute(
      `DELETE FROM admin_coordination_state WHERE scope_id='__platform__' AND namespace='scheduled_task_lease' AND state_key=? AND lease_owner=?`,
      this.params
    );
  }
}
