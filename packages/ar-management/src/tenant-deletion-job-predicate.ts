/**
 * "This tenant has an active deletion job": the one predicate shared by everything that must not
 * take a tenant out of its deletion path (starting a second deletion, `set-default`, the lifecycle
 * commands that reactivate it) and by the job itself.
 *
 * RULE: an active deletion job wins; reactivation yields. Everything that would bring the tenant
 * back (the lifecycle commands, and the validation job that completes them) carries this guard in
 * the statement that does it, so no reactivation can race a deletion; deletion itself does not
 * need to look at reactivation jobs, because those end (terminally) when they find it active.
 *
 * The jobs are kept in DB_ADMIN (`admin_jobs`), the tenant inventory in the platform database:
 * the guards below are SQL for DB_ADMIN only, and cannot be part of a statement that writes
 * `tenants`. A command that writes the tenant reads the tenant first, evaluates the guard in
 * DB_ADMIN second, and writes only at the tenant version (`updated_at`) it read; one that
 * reactivates the tenant evaluates the guard again after its write and undoes the write when a
 * deletion is active. A deletion is accepted by moving the tenant (and so its version) BEFORE
 * its job is kept, and the job acts only on a tenant it finds `deleting`, and only when no other
 * deletion job of the tenant has the better claim (tenant-deletion-jobs.ts).
 *
 * A deletion job (`admin_jobs.job_type = 'tenants/delete'`) names its target in
 * `admin_jobs.tenant_key` (`admin_jobs.tenant_id` is the tenant the request came through, not
 * the target), and in `config.tenant_id` for the code that runs it.
 *
 * Active is `pending` (queued or waiting for its retry) or `processing`, whatever its age: a job
 * whose worker died (no touch for `TENANT_DELETE_JOB_STALE_SECONDS`) is put back to `pending` by
 * the next run (one more attempt; `failed` when it has none left) and then acts again, so until
 * then it still holds the tenant. A `failed` or `completed` job is not active. A stuck deletion
 * is abandoned by waiting for its attempts to run out (`failed`), and then cancelling it
 * (`POST /api/admin/tenants/:id/deletion/cancel`): while its route is still quarantined, resume
 * refuses (`tenant_deletion_failed_use_cancel`), because resume never touches the route.
 */
/**
 * "A deletion job of this tenant" (one `?`: the target tenant). The job's own columns say it,
 * with no JSON read in SQL: `tenant_key` is the target tenant, `control_operation_id` the
 * deletion operation the job belongs to (its own id, or the one it adopted), and `current_step`
 * the cancel stage (`cancelling`, `cancelled`) once an operator cancels it. `config` and
 * `progress` carry the same values for the code that reads a job.
 */
export const TENANT_DELETE_JOB_OF_TENANT_SQL = "job_type = 'tenants/delete' AND tenant_key = ?";

/**
 * `error_message` of a failed deletion job that an operator cancelled. The status stays `failed`
 * (no new status value); the cancelled job is never adopted by a later deletion and no longer
 * blocks the tenant's reactivation.
 */
export const TENANT_DELETION_CANCELLED_ERROR = 'tenant_deletion_cancelled';

/**
 * A cancel marks its jobs `cancelling` with a `cancelling_at` lease. A repeat may take the mark
 * over only once that is older than this (longer than a request can live), so a slow request and
 * its repeat never run the route publication at the same time.
 */
export const TENANT_DELETION_CANCEL_LEASE_SECONDS = 120;

export const TENANT_DELETE_JOB_STALE_SECONDS = 6 * 60 * 60;

/**
 * "The tenant's last write is older than a request can live", read from its version
 * (`tenants.updated_at`). The version follows the clock but may run ahead of it (it only moves
 * forward, and some writers stored larger values): one ahead of the clock tells no time, and is
 * taken as old, so a tenant left `deleting` with no job can always be recovered.
 */
export function tenantLastWriteOlderThanLease(updatedAt: number, nowSeconds: number): boolean {
  const version = Number(updatedAt);
  return (
    version <= nowSeconds - TENANT_DELETION_CANCEL_LEASE_SECONDS ||
    version > nowSeconds + TENANT_DELETION_CANCEL_LEASE_SECONDS
  );
}

export interface ActiveTenantDeleteJobGuard {
  /** A `SELECT 1 …` to use as `EXISTS (…)` / `NOT EXISTS (…)`; `?` placeholders are in `params`. */
  sql: string;
  params: unknown[];
}

export function activeTenantDeleteJobGuard(targetTenantId: string): ActiveTenantDeleteJobGuard {
  return {
    sql: `SELECT 1 FROM admin_jobs
           WHERE job_type = 'tenants/delete'
             AND tenant_key = ?
             AND (status = 'pending' OR status = 'processing')`,
    params: [targetTenantId],
  };
}

/**
 * "A deletion of this tenant was accepted at or after `sinceSeconds`", whatever that deletion's
 * status is now (`created_at` of a `tenants/delete` job is its acceptance time, wall-clock seconds; the command's
 * side is the `accepted_at` the lifecycle command recorded in its job's config, also wall-clock
 * seconds: never the job's `created_at`, which is the tenant's version and can run ahead).
 *
 * RULE: a deletion accepted after a reactivation command supersedes that command, even if the
 * deletion later failed and left the tenant in the state the command started from (a failed
 * deletion leaves it `suspended`, which an old `resume` would otherwise match again). The operator
 * sends a new command. Used by the validation job that completes a command, with the command's
 * own acceptance time (`job.created_at`).
 *
 * `>=` is intended: a deletion accepted earlier in the same second and still active would have
 * refused the command at acceptance, so the only false positive is one that was accepted and had
 * already failed before the command in that same second, which is acceptable.
 */
export function tenantDeleteAcceptedSinceGuard(
  targetTenantId: string,
  sinceSeconds: number
): ActiveTenantDeleteJobGuard {
  return {
    sql: `SELECT 1 FROM admin_jobs
           WHERE job_type = 'tenants/delete'
             AND tenant_key = ?
             AND created_at >= ?`,
    params: [targetTenantId, sinceSeconds],
  };
}
