import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import type { LogArchiveRecord } from '@authrim/ar-lib-logging/iceberg';

/** A negative answer is reused this long (one query per tenant, not one per scope or chunk). */
const NOT_DELETED_TTL_MS = 60_000;

/**
 * Whether a tenant is deleted. The platform tenant has no row and is never deleted; an unknown id
 * is not treated as deleted (the transfer behaves as before for it). A deleted tenant stays
 * deleted, so a positive answer is remembered for the run. A negative one is reused for a minute:
 * a tenant deleted in that minute is caught by its cold purge, whose pass counts only if its run
 * began after the registration, i.e. after this run's transfer has finished.
 */
export function createDeletedTenantCheck(
  core: DatabaseAdapter,
  now: () => number = Date.now
): DeletedTenantCheck {
  const deleted = new Set<string>();
  const liveUntil = new Map<string, number>();
  const unknown = (ids: readonly string[]) =>
    [...new Set(ids)].filter(
      (id) => id !== 'platform' && !deleted.has(id) && (liveUntil.get(id) ?? 0) <= now()
    );
  const check = (async (tenantId: string) => {
    if (tenantId === 'platform') return false;
    await check.prefetch([tenantId]);
    return deleted.has(tenantId);
  }) as DeletedTenantCheck;
  /** One query for all the ids whose answer is not known yet (a page of scopes costs one). */
  check.prefetch = async (tenantIds) => {
    const ids = unknown(tenantIds);
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const rows = await core.query<{ id: string }>(
        `SELECT id FROM tenants WHERE lifecycle_state='deleted' AND id IN (${chunk.map(() => '?').join(',')})`,
        chunk,
        { consistencyClass: 'primary_required' }
      );
      const gone = new Set(rows.map((row) => row.id));
      for (const id of chunk) {
        if (gone.has(id)) deleted.add(id);
        else liveUntil.set(id, now() + NOT_DELETED_TTL_MS);
      }
    }
  };
  return check;
}

export type DeletedTenantCheck = ((tenantId: string) => Promise<boolean>) & {
  prefetch(tenantIds: readonly string[]): Promise<void>;
};

/**
 * A deleted tenant's rows are never moved to the cold table: its cold purge is a one-time job, so
 * a row that arrived after it would stay. `readHotDay` yields nothing (the scope still counts as
 * done, so the day completes and the cursor moves on); `recheck` is asked right before every
 * append, so a tenant deleted while a chunk waits is stopped there too.
 */
export function excludeDeletedTenants<S>(
  isDeleted: (tenantId: string) => Promise<boolean>,
  tenantOf: (scope: S) => string,
  ports: {
    readHotDay: (
      scope: S,
      dayStartMs: number,
      deadline: number
    ) => AsyncGenerator<LogArchiveRecord[]>;
    recheck: (scope: S, rows: readonly LogArchiveRecord[]) => Promise<LogArchiveRecord[]>;
  }
) {
  return {
    readHotDay: async function* (scope: S, dayStartMs: number, deadline: number) {
      if (await isDeleted(tenantOf(scope))) return;
      yield* ports.readHotDay(scope, dayStartMs, deadline);
    },
    recheck: async (scope: S, rows: readonly LogArchiveRecord[]) =>
      (await isDeleted(tenantOf(scope))) ? [] : ports.recheck(scope, rows),
  };
}
