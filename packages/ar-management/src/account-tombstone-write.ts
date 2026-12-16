/**
 * What a deletion writes into the deleted account's tombstone, decided before the deletion
 * changes anything: the keyed fingerprint of its email and how long the record is kept (the
 * tenant's setting, or the deletion request's own period where the API accepts one); and the
 * write itself, safe to repeat.
 */
import {
  createTombstoneEmailIndexForDeletion,
  isValidTombstoneRetentionDays,
  resolveAccountTombstonePolicy,
  TombstoneRepository,
  type DatabaseAdapter,
  type Env,
  type PreparedStatement,
  type Tombstone,
} from '@authrim/ar-lib-core';

export interface PreparedAccountTombstone {
  emailBlindIndex: string | null;
  retentionDays: number;
}

export class TombstoneRetentionDaysInvalidError extends Error {
  constructor() {
    super('tombstone_retention_days_invalid');
    this.name = 'TombstoneRetentionDaysInvalidError';
  }
}

export async function prepareAccountTombstone(
  env: Env,
  input: { tenantId: string; email: string | null | undefined; retentionDays?: unknown }
): Promise<PreparedAccountTombstone> {
  if (input.retentionDays !== undefined && !isValidTombstoneRetentionDays(input.retentionDays)) {
    throw new TombstoneRetentionDaysInvalidError();
  }
  const [policy, emailBlindIndex] = await Promise.all([
    input.retentionDays === undefined
      ? resolveAccountTombstonePolicy(env, input.tenantId)
      : Promise.resolve(null),
    createTombstoneEmailIndexForDeletion(env, input.email),
  ]);
  return {
    emailBlindIndex,
    retentionDays: input.retentionDays ?? policy!.retentionDays,
  };
}

export interface AccountTombstoneWrite {
  tenantId: string;
  userId: string;
  prepared: PreparedAccountTombstone;
  deletedBy: string;
  reason: string;
  metadata: Record<string, unknown>;
  /**
   * When the retention period starts (the account deletion runner's base, spec §5 step 6: Core
   * `deleted_at`, or the legacy fallbacks); omitted: now.
   */
  retentionBaseMs?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A newer value from the incoming row (`excluded`) wins; else the stored one stays. */
const NEWER = (column: string) =>
  `${column} = CASE WHEN excluded.deleted_at > pii_erasure_tombstones.deleted_at
      THEN excluded.${column} ELSE pii_erasure_tombstones.${column} END`;

/**
 * Writes the deletion's tombstone into `pii_erasure_tombstones` (`erasure_kind = 'tombstone'`).
 * The user's record (`record_id` = the user's id) always describes its latest deletion, so that
 * the account's own lookups by id find it:
 * - none yet (or removed by the retention task meanwhile): it is created;
 * - the same address (or none to keep): it is refreshed to this deletion, its retention never
 *   shortened (a retried deletion lands here too, a few seconds later);
 * - another address (the PII was erased, the account given a new email, then deleted): the earlier
 *   address moves to a record of its own (`<user id>#<end of its index>`), keeping its deadline,
 *   and the user's record takes this deletion.
 * Both statements are one batch and compare against the stored rows, not a copy read before, so a
 * concurrent deletion or cleanup cannot lose the record or shorten its retention.
 */
export async function writeAccountTombstone(
  adapter: DatabaseAdapter,
  input: AccountTombstoneWrite
): Promise<Tombstone> {
  const now = Date.now();
  const index = input.prepared.emailBlindIndex;
  const retentionUntil = (input.retentionBaseMs ?? now) + input.prepared.retentionDays * DAY_MS;
  const metadata = JSON.stringify(input.metadata);
  const statements: PreparedStatement[] = [];
  if (index) {
    statements.push({
      sql: `INSERT INTO pii_erasure_tombstones (
          tenant_id, erasure_kind, record_id, user_id, email_blind_index, deleted_at, deleted_by,
          deletion_reason, retention_until, deletion_metadata_json, created_at, updated_at
        )
        SELECT tenant_id, 'tombstone',
               ? || '#' || substr(email_blind_index, length(email_blind_index) - 15),
               user_id, email_blind_index, deleted_at, deleted_by,
               deletion_reason, retention_until, deletion_metadata_json, created_at, ?
          FROM pii_erasure_tombstones
         WHERE tenant_id = ? AND erasure_kind = 'tombstone' AND record_id = ?
           AND email_blind_index IS NOT NULL AND email_blind_index <> ?
        ON CONFLICT (tenant_id, erasure_kind, record_id) DO UPDATE SET
          retention_until = CASE
            WHEN excluded.retention_until > pii_erasure_tombstones.retention_until
              THEN excluded.retention_until
            ELSE pii_erasure_tombstones.retention_until
          END,
          ${NEWER('deleted_by')},
          ${NEWER('deletion_reason')},
          ${NEWER('deletion_metadata_json')},
          ${NEWER('deleted_at')},
          updated_at = excluded.updated_at`,
      params: [input.userId, now, input.tenantId, input.userId, index],
    });
  }
  statements.push({
    sql: `INSERT INTO pii_erasure_tombstones (
        tenant_id, erasure_kind, record_id, user_id, email_blind_index, deleted_at, deleted_by,
        deletion_reason, retention_until, deletion_metadata_json, created_at, updated_at
      ) VALUES (?, 'tombstone', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, erasure_kind, record_id) DO UPDATE SET
        retention_until = CASE
          WHEN (excluded.email_blind_index IS NULL
                OR excluded.email_blind_index = pii_erasure_tombstones.email_blind_index)
               AND pii_erasure_tombstones.retention_until > excluded.retention_until
            THEN pii_erasure_tombstones.retention_until
          ELSE excluded.retention_until
        END,
        email_blind_index = COALESCE(excluded.email_blind_index, pii_erasure_tombstones.email_blind_index),
        deleted_at = excluded.deleted_at,
        deleted_by = excluded.deleted_by,
        deletion_reason = excluded.deletion_reason,
        deletion_metadata_json = excluded.deletion_metadata_json,
        updated_at = excluded.updated_at`,
    params: [
      input.tenantId,
      input.userId,
      input.userId,
      index,
      now,
      input.deletedBy,
      input.reason,
      retentionUntil,
      metadata,
      now,
      now,
    ],
  });
  await adapter.batch(statements);
  // The upsert leaves the row in place (a failed batch throws); read it back for what was kept.
  // The record is written by now, so a failed read must not stop the deletion: what was written
  // stands in (the stored retention may be longer).
  let stored: Tombstone | null = null;
  try {
    stored = await new TombstoneRepository(adapter).findByUserId(
      input.tenantId,
      input.userId,
      adapter
    );
  } catch {
    stored = null;
  }
  return (
    stored ?? {
      id: input.userId,
      tenant_id: input.tenantId,
      email_blind_index: index,
      deleted_at: now,
      deleted_by: input.deletedBy,
      deletion_reason: input.reason,
      retention_until: retentionUntil,
      deletion_metadata: metadata,
      created_at: now,
      updated_at: now,
    }
  );
}
