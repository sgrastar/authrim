import {
  SELECT_MUTATION_BOUNDARY_COLUMNS_SQL,
  TENANT_BACKUP_BOUNDARY_DEADLINE_MS,
  TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS,
  TenantBackupMutationAdmission,
  isSelectableTenantBackupBoundaryDeadline,
  type TenantMutationBoundary,
} from '@authrim/ar-lib-core/services/tenant-portability/mutation-admission';
import {
  TenantBackupBoundaryReceipts,
  type BackupBoundaryParticipant,
} from '@authrim/ar-lib-core/services/tenant-portability/boundary-receipts';
import { sqliteBoundaryClockParameter } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-boundary-clock';
import type {
  TenantBackupBoundaryRequest,
  TenantBackupBoundaryResponse,
} from '@authrim/ar-lib-core/services/tenant-portability/boundary-rpc-contract';
import { controlBackupIdentity } from './tenant-backup-mutation-permits';
import type { ControlEnv } from './types';

function participant(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    Object.keys(item).length === 2 &&
    [item.resourceId, item.snapshotId].every(
      (id) => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(id)
    )
  );
}
function request(value: unknown): TenantBackupBoundaryRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('invalid_backup_boundary_request');
  const body = value as Record<string, unknown>;
  const list =
    body.action === 'admit' ||
    body.action === 'plan' ||
    body.action === 'readReleased' ||
    body.action === 'acknowledgeAll' ||
    body.action === 'acknowledgeAllAndRelease';
  const ack = body.action === 'acknowledge';
  // Only admit may name the admission window of the boundary it creates.
  const namesWindow = body.action === 'admit' && Object.hasOwn(body, 'deadlineMs');
  if (
    typeof body.action !== 'string' ||
    ![
      'begin',
      'admit',
      'hold',
      'release',
      'abort',
      'assertHeld',
      'plan',
      'readReleased',
      'acknowledge',
      'acknowledgeAll',
      'acknowledgeAllAndRelease',
    ].includes(String(body.action)) ||
    Object.keys(body).length !== (list || ack ? 6 : 5) + (namesWindow ? 1 : 0) ||
    (namesWindow && !isSelectableTenantBackupBoundaryDeadline(body.deadlineMs)) ||
    typeof body.tenantId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,128}$/.test(body.tenantId) ||
    typeof body.operationId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(body.operationId) ||
    typeof body.boundaryId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(body.boundaryId) ||
    typeof body.inventoryDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(body.inventoryDigest) ||
    (list &&
      (!Array.isArray(body.participants) ||
        body.participants.length < 1 ||
        body.participants.length > 64 ||
        !body.participants.every(participant))) ||
    (ack && !participant(body.participant))
  )
    throw new Error('invalid_backup_boundary_request');
  return body as TenantBackupBoundaryRequest;
}

/** Pause between hold attempts while admitted writers drain, bounded by the boundary deadline. */
export const TENANT_BACKUP_BOUNDARY_DRAIN_RETRY_MS = 250;

/** Stop waiting while at least half of the admission window is left for participant snapshots. */
export function tenantBackupBoundaryDrainMinRemainingMs(windowMs: number): number {
  return windowMs / 2;
}
/** The same for the default 5 s window. */
export const TENANT_BACKUP_BOUNDARY_DRAIN_MIN_REMAINING_MS =
  tenantBackupBoundaryDrainMinRemainingMs(TENANT_BACKUP_BOUNDARY_DEADLINE_MS);

/** Clock and sleep for the drain wait. Deterministic storage tests omit it (single attempt). */
export interface TenantBackupBoundaryDrainWait {
  now(): number;
  sleep(ms: number): Promise<void>;
}

async function admitBoundaryBatch(input: {
  database: ControlEnv['CONTROL_DB'];
  environmentId: string;
  tenantId: string;
  boundaryId: string;
  operationId: string;
  inventoryDigest: string;
  participants: readonly BackupBoundaryParticipant[];
  /** Admission window of a boundary this call creates or re-arms. */
  deadlineMs: number;
  now: number;
  databaseClock: boolean;
  strictIncompletePermits: boolean;
  drainWait?: TenantBackupBoundaryDrainWait;
}): Promise<TenantMutationBoundary | null> {
  const clock = sqliteBoundaryClockParameter(input.databaseClock);
  const participantsJson = JSON.stringify(
    input.participants
      .map(({ resourceId, snapshotId }) => ({ resourceId, snapshotId }))
      .sort((left, right) => left.resourceId.localeCompare(right.resourceId))
  );
  const holdStatement = (now: number) =>
    input.database
      .prepare(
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
            AND created_at <= ${clock}
            AND deadline_at > ${clock}
            AND participants_json = ?
            AND NOT EXISTS (
              SELECT 1 FROM control_backup_boundaries
               WHERE boundary_kind = 'mutation_permit'
                 AND (
                   (environment_id = ? AND (tenant_id = ? OR scope = 'environment'))
                   OR (? <> 'legacy' AND environment_id = 'legacy')
                 )
                 AND completed_at IS NULL
                 ${input.strictIncompletePermits ? '' : `AND created_at > ${clock} - ${TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS}`}
            )
         RETURNING ${SELECT_MUTATION_BOUNDARY_COLUMNS_SQL}`
      )
      .bind(
        now,
        now,
        input.boundaryId,
        input.tenantId,
        input.environmentId,
        now,
        now,
        // A re-armed boundary keeps the plan of its first attempt: hold only on the same plan.
        participantsJson,
        input.environmentId,
        input.tenantId,
        input.environmentId,
        ...(input.strictIncompletePermits ? [] : [now])
      );
  const results = await input.database.batch([
    input.database
      .prepare(
        `UPDATE control_backup_boundaries
            SET state = 'aborted', updated_at = ?
          WHERE boundary_kind = 'mutation_boundary'
            AND tenant_id = ?
            AND environment_id = ?
            AND state IN ('draining', 'held')
            AND deadline_at <= ${clock}`
      )
      .bind(input.now, input.tenantId, input.environmentId, input.now),
    // The boundary id is deterministic, so a retry after a failed admission meets its own aborted
    // row. Re-arm it only if it was never held (no participant can have started a snapshot under
    // it) and the tenant has no other active boundary.
    input.database
      .prepare(
        `UPDATE control_backup_boundaries
            SET state = 'draining',
                boundary_clock = ${clock},
                created_at = ${clock},
                deadline_at = ${clock} + ?,
                updated_at = ?
          WHERE boundary_id = ?
            AND boundary_kind = 'mutation_boundary'
            AND tenant_id = ?
            AND environment_id = ?
            AND operation_id = ?
            AND inventory_digest = ?
            AND state = 'aborted'
            AND held_at IS NULL
            AND released_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM control_backup_boundaries
               WHERE boundary_kind = 'mutation_boundary'
                 AND tenant_id = ?
                 AND environment_id = ?
                 AND state IN ('draining', 'held')
            )`
      )
      .bind(
        input.now,
        input.now,
        input.now,
        input.deadlineMs,
        input.now,
        input.boundaryId,
        input.tenantId,
        input.environmentId,
        input.operationId,
        input.inventoryDigest,
        input.tenantId,
        input.environmentId
      ),
    input.database
      .prepare(
        `WITH boundary_clock(now_ms) AS (SELECT ${clock})
         INSERT INTO control_backup_boundaries (
           boundary_id, environment_id, tenant_id, boundary_kind, state,
           boundary_clock, operation_id, inventory_digest, created_at, deadline_at, updated_at
         )
         SELECT ?, ?, ?, 'mutation_boundary', 'draining', now_ms, ?, ?, now_ms, now_ms + ?, now_ms
           FROM boundary_clock
          WHERE NOT EXISTS (
            SELECT 1 FROM control_backup_boundaries
             WHERE boundary_kind = 'mutation_boundary'
               AND tenant_id = ?
               AND environment_id = ?
               AND state IN ('draining', 'held')
          )
         ON CONFLICT(boundary_id) DO NOTHING
         RETURNING boundary_id AS id`
      )
      .bind(
        input.now,
        input.boundaryId,
        input.environmentId,
        input.tenantId,
        input.operationId,
        input.inventoryDigest,
        input.deadlineMs,
        input.tenantId,
        input.environmentId
      ),
    input.database
      .prepare(
        `UPDATE control_backup_boundaries
            SET participants_json = ?,
                participant_count = ?,
                updated_at = ?
          WHERE boundary_id = ?
            AND boundary_kind = 'mutation_boundary'
            AND environment_id = ?
            AND tenant_id = ?
            AND operation_id = ?
            AND inventory_digest = ?
            AND state = 'draining'
            AND created_at <= ${clock}
            AND deadline_at > ${clock}
            AND participants_json IS NULL
         RETURNING boundary_id`
      )
      .bind(
        participantsJson,
        input.participants.length,
        input.now,
        input.boundaryId,
        input.environmentId,
        input.tenantId,
        input.operationId,
        input.inventoryDigest,
        input.now,
        input.now
      ),
    holdStatement(input.now),
  ]);
  const held = results[4]?.results?.[0] as TenantMutationBoundary | undefined;
  if (held) return held;
  // Tell a boundary that can never be held again apart from writers still draining: the caller
  // retries contention indefinitely, so a terminal attempt must fail with its own code.
  const own = await input.database
    .prepare(
      `SELECT state, held_at, participants_json
         FROM control_backup_boundaries
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND tenant_id = ?
          AND environment_id = ?
          AND operation_id = ?
          AND inventory_digest = ?`
    )
    .bind(
      input.boundaryId,
      input.tenantId,
      input.environmentId,
      input.operationId,
      input.inventoryDigest
    )
    .first<{ state: string; held_at: number | null; participants_json: string | null }>();
  if (
    own &&
    (own.state === 'released' ||
      (own.state === 'aborted' && own.held_at !== null) ||
      (own.participants_json !== null && own.participants_json !== participantsJson))
  )
    throw new Error('backup_boundary_terminal');
  const wait = input.drainWait;
  if (!wait) return null;
  // New writers are already refused while the boundary drains, so only writers admitted before it
  // remain. Retry the hold alone until they finish, while enough of the window is left for the
  // participants to start their snapshots after the hold.
  const draining = await input.database
    .prepare(
      `SELECT created_at, deadline_at
         FROM control_backup_boundaries
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND tenant_id = ?
          AND environment_id = ?
          AND operation_id = ?
          AND inventory_digest = ?
          AND state = 'draining'`
    )
    .bind(
      input.boundaryId,
      input.tenantId,
      input.environmentId,
      input.operationId,
      input.inventoryDigest
    )
    .first<{ created_at: number; deadline_at: number }>();
  if (
    !draining ||
    !Number.isSafeInteger(draining.created_at) ||
    !Number.isSafeInteger(draining.deadline_at)
  )
    return null;
  // The row's own window: an attempt re-armed by another request keeps the window it was given.
  const windowMs = draining.deadline_at - draining.created_at;
  if (!(windowMs > 0)) return null;
  const minRemainingMs = tenantBackupBoundaryDrainMinRemainingMs(windowMs);
  const maxAttempts = Math.ceil(windowMs / TENANT_BACKUP_BOUNDARY_DRAIN_RETRY_MS);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const remainingAfterSleep =
      draining.deadline_at - (wait.now() + TENANT_BACKUP_BOUNDARY_DRAIN_RETRY_MS);
    if (remainingAfterSleep < minRemainingMs) break;
    await wait.sleep(TENANT_BACKUP_BOUNDARY_DRAIN_RETRY_MS);
    const retried = await holdStatement(wait.now()).first<TenantMutationBoundary>();
    if (retried) return retried;
  }
  return null;
}

/** Entry point must authenticate service-binding props before calling this storage executor. */
export async function controlTenantBackupBoundary(input: {
  database: ControlEnv['CONTROL_DB'];
  environmentId: string;
  caller: string;
  request: unknown;
  /** Deterministic storage-test clock. Production entrypoints omit this field. */
  now?: number;
  /** Opt-in SAML DR requires explicit completion of every admitted writer. */
  strictIncompletePermits?: boolean;
  /** Drain-wait clock for storage tests. Production uses the wall clock; a fixed `now` alone
   * keeps admission to a single attempt. */
  drainWait?: TenantBackupBoundaryDrainWait;
}): Promise<TenantBackupBoundaryResponse> {
  const parsed = request(input.request);
  const now = input.now ?? Date.now();
  const databaseClock = input.now === undefined;
  const tenant = await controlBackupIdentity(
    'authrim-mutation-tenant-v1',
    input.environmentId,
    parsed.tenantId
  );
  const boundaryId = await controlBackupIdentity(
    'authrim-backup-boundary-rpc-v1',
    input.environmentId,
    input.caller,
    parsed.boundaryId
  );
  const database = {
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return input.database
        .prepare(sql)
        .bind(...params)
        .first<T>();
    },
    async execute(sql: string, params: unknown[] = []) {
      const result = await input.database
        .prepare(sql)
        .bind(...params)
        .run();
      return { success: result.success, rowsAffected: result.meta.changes ?? 0 };
    },
  };
  const admission = new TenantBackupMutationAdmission(
    database,
    input.environmentId,
    databaseClock,
    input.strictIncompletePermits === true
  );
  const receipts = new TenantBackupBoundaryReceipts(database, databaseClock);
  const identity = {
    environmentId: input.environmentId,
    tenantId: tenant,
    boundaryId,
    operationId: parsed.operationId,
    inventoryDigest: parsed.inventoryDigest,
  };
  let boundary: TenantBackupBoundaryResponse['boundary'] = null;
  let accepted = false;
  switch (parsed.action) {
    case 'admit': {
      const registered = await input.database
        .prepare(
          `SELECT tenant_id
             FROM control_tenant_shard_assignments
            WHERE environment_id = ? AND record_kind = 'placement_policy' AND tenant_id = ?`
        )
        .bind(input.environmentId, parsed.tenantId)
        .first();
      if (!registered) throw new Error('invalid_backup_mutation_tenant');
      boundary = await admitBoundaryBatch({
        database: input.database,
        environmentId: input.environmentId,
        tenantId: tenant,
        boundaryId,
        operationId: parsed.operationId,
        inventoryDigest: parsed.inventoryDigest,
        participants: parsed.participants,
        deadlineMs:
          parsed.action === 'admit' && parsed.deadlineMs !== undefined
            ? parsed.deadlineMs
            : TENANT_BACKUP_BOUNDARY_DEADLINE_MS,
        now,
        databaseClock,
        strictIncompletePermits: input.strictIncompletePermits === true,
        drainWait:
          input.drainWait ??
          (databaseClock
            ? {
                now: () => Date.now(),
                sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
              }
            : undefined),
      });
      break;
    }
    case 'begin': {
      const registered = await input.database
        .prepare(
          `SELECT tenant_id
             FROM control_tenant_shard_assignments
            WHERE environment_id = ? AND record_kind = 'placement_policy' AND tenant_id = ?`
        )
        .bind(input.environmentId, parsed.tenantId)
        .first();
      if (!registered) throw new Error('invalid_backup_mutation_tenant');
      boundary = await admission.begin({
        id: boundaryId,
        tenantId: tenant,
        operationId: parsed.operationId,
        inventoryDigest: parsed.inventoryDigest,
        now,
      });
      break;
    }
    case 'plan':
      accepted = await receipts.plan(identity, parsed.participants, now);
      break;
    case 'hold': {
      // Do not let a different operation/digest hold an existing caller-scoped boundary.
      const matching = await database.queryOne(
        `SELECT boundary_id AS id
           FROM control_backup_boundaries
          WHERE boundary_id = ?
            AND boundary_kind = 'mutation_boundary'
            AND tenant_id = ?
            AND environment_id = ?
            AND operation_id = ?
            AND inventory_digest = ?`,
        [boundaryId, tenant, input.environmentId, parsed.operationId, parsed.inventoryDigest]
      );
      if (matching) boundary = await admission.hold(tenant, boundaryId, now);
      break;
    }
    case 'acknowledge':
      accepted = await receipts.acknowledge(identity, parsed.participant, now);
      break;
    case 'acknowledgeAll':
      accepted = await receipts.acknowledgeAll(identity, parsed.participants, now);
      break;
    case 'release':
      boundary = await receipts.release(identity, now);
      break;
    case 'acknowledgeAllAndRelease': {
      // One batch: receipts, release (same conditions as the separate calls), released row.
      const statements = receipts.acknowledgeAllAndReleaseStatements(
        identity,
        parsed.participants,
        now
      );
      const results = await input.database.batch(
        statements.map(({ sql, params }) => input.database.prepare(sql).bind(...params))
      );
      boundary = (results[2]?.results?.[0] as TenantMutationBoundary | undefined) ?? null;
      break;
    }
    case 'abort':
      await receipts.abort(identity, now);
      accepted = true;
      break;
    case 'assertHeld':
      await receipts.assertHeld(identity, now);
      accepted = true;
      break;
    case 'readReleased':
      boundary = await receipts.readReleased(identity, parsed.participants, now);
      break;
  }
  if (boundary)
    return {
      environmentId: input.environmentId,
      boundary: { ...boundary, id: parsed.boundaryId, tenant_id: parsed.tenantId },
      accepted: true,
    };
  return { environmentId: input.environmentId, boundary: null, accepted };
}
