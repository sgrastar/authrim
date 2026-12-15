/**
 * User Anonymization Service
 *
 * Provides anonymized user ID management for audit logging.
 * Uses random UUID + mapping table (NOT HMAC) for true anonymization.
 *
 * Key design decisions:
 * - Random UUID: When mapping is deleted, event logs become truly anonymous
 * - HMAC (used in Logger.userIdHash only): Can be reversed with the key, so it's "pseudonymization"
 * - Conflict handling: SELECT → INSERT → unique-race retry → re-SELECT pattern
 */

import { ensureDatabaseAdapter, type DatabaseAdapter, type DatabaseSource } from '../../db';
import type { UserAnonymizationMap } from './types';
import { forgetCachedAnonymizedUserId } from './anonymized-user-id-cache';
import { executeWithActiveAccountPiiAnchor } from '../../repositories/pii/account-pii-record';

function isUniqueConstraintError(error: unknown): boolean {
  return (
    String(error).includes('UNIQUE constraint') ||
    (error instanceof Error && /duplicate key/iu.test(error.message))
  );
}

function parsePurgeCoordinationRow(
  tenantId: string,
  row: {
    state_key: string;
    correlation_id: string | null;
    value_json: string | Record<string, unknown> | null;
    updated_at: number;
  } | null
): PendingPIILogPurge | null {
  if (!row || !row.correlation_id || !row.value_json) return null;
  let parsed: Record<string, unknown>;
  if (typeof row.value_json === 'string') {
    try {
      const value = JSON.parse(row.value_json) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      parsed = value as Record<string, unknown>;
    } catch {
      return null;
    }
  } else {
    parsed = row.value_json;
  }
  if (typeof parsed.old_anonymized_user_id !== 'string') return null;
  return {
    id: row.correlation_id,
    tenant_id: tenantId,
    user_id: row.state_key,
    old_anonymized_user_id: parsed.old_anonymized_user_id,
    new_anonymized_user_id:
      typeof parsed.new_anonymized_user_id === 'string' ? parsed.new_anonymized_user_id : null,
    created_at: Number(row.updated_at),
  };
}

/**
 * Anonymization service interface.
 */
export interface IAnonymizationService {
  /**
   * Get or create anonymized user ID for the given real user ID.
   * Uses conflict-safe upsert pattern.
   *
   * @param tenantId - Tenant identifier
   * @param userId - Real user ID
   * @returns Anonymized user ID (random UUID)
   */
  getAnonymizedUserId(tenantId: string, userId: string): Promise<string>;

  /**
   * Delete anonymization mapping for a user (GDPR "right to be forgotten").
   * After deletion, event logs become truly anonymous.
   *
   * @param tenantId - Tenant identifier
   * @param userId - Real user ID
   * @returns True if mapping was deleted, false if not found
   */
  deleteMapping(tenantId: string, userId: string): Promise<boolean>;

  /**
   * Get real user ID from anonymized ID (admin use only).
   * Returns null if mapping doesn't exist (user was deleted).
   *
   * @param tenantId - Tenant identifier
   * @param anonymizedUserId - Anonymized user ID
   * @returns Real user ID or null if not found
   */
  getRealUserId(tenantId: string, anonymizedUserId: string): Promise<string | null>;
}

export interface PendingPIILogPurge {
  id: string;
  tenant_id: string;
  user_id: string;
  old_anonymized_user_id: string;
  new_anonymized_user_id: string | null;
  created_at: number;
}

/**
 * Adapter-backed anonymization service.
 */
export class AnonymizationService implements IAnonymizationService {
  private readonly piiAdapter: DatabaseAdapter;

  constructor(piiDb: DatabaseSource) {
    this.piiAdapter = ensureDatabaseAdapter(piiDb, 'audit-pii-anonymization');
  }

  async findAnonymizedUserId(tenantId: string, userId: string): Promise<string | null> {
    const found = await this.piiAdapter.queryOne<{ anonymized_user_id: string }>(
      `SELECT anonymized_user_id FROM pii_erasure_tombstones
        WHERE tenant_id = ? AND erasure_kind = 'anonymization_map' AND record_id = ?`,
      [tenantId, userId]
    );
    return found?.anonymized_user_id ?? null;
  }

  /**
   * The subject's anonymized id, created when missing. It takes the same anchored path as
   * `getAnonymizedUserIdUnlessErased`, so no mapping is ever re-created for an erased subject:
   * that case throws `audit_subject_erased`.
   */
  async getAnonymizedUserId(tenantId: string, userId: string): Promise<string> {
    const anonymized = await this.getAnonymizedUserIdUnlessErased(tenantId, userId);
    if (!anonymized) throw new Error('audit_subject_erased');
    return anonymized;
  }

  async getAnonymizedUserIdUnlessErased(tenantId: string, userId: string): Promise<string | null> {
    const existing = await this.findAnonymizedUserId(tenantId, userId);
    if (existing) {
      return existing;
    }

    const now = Date.now();
    try {
      // K1: the mapping is created in one batch with the subject's PII anchor, so it is never
      // written once the account's PII is frozen for deletion (the anchor refuses and the batch
      // rolls back). The marker guard still covers retention tombstones and guests.
      await executeWithActiveAccountPiiAnchor(this.piiAdapter, { tenantId, userId, now }, [
        {
          sql: `INSERT INTO pii_erasure_tombstones (
                  tenant_id, erasure_kind, record_id, user_id, anonymized_user_id, created_at, updated_at
                )
                SELECT ?, 'anonymization_map', ?, ?, ?, ?, ?
                 WHERE NOT EXISTS (
                   SELECT 1 FROM pii_erasure_tombstones
                    WHERE tenant_id = ?
                      AND user_id = ?
                      AND erasure_kind IN ('tombstone', 'account_marker', 'guest_marker')
                 )`,
          params: [tenantId, userId, userId, crypto.randomUUID(), now, now, tenantId, userId],
        },
      ]);
    } catch (error) {
      if (error instanceof Error && error.message === 'account_pii_erasure_mutation_blocked') {
        return null;
      }
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
    }

    return this.findAnonymizedUserId(tenantId, userId);
  }

  /** Rotate the live mapping and retain the old subject in a restartable business operation. */
  async preparePIILogPurge(tenantId: string, userId: string): Promise<PendingPIILogPurge> {
    const load = async () =>
      parsePurgeCoordinationRow(
        tenantId,
        await this.piiAdapter.queryOne<{
          state_key: string;
          correlation_id: string | null;
          value_json: string | Record<string, unknown> | null;
          updated_at: number;
        }>(
          `SELECT state_key, correlation_id, value_json, updated_at
             FROM pii_coordination_state
            WHERE scope_id = ? AND namespace = 'pii_log_purge' AND state_key = ?`,
          [tenantId, userId],
          { consistencyClass: 'primary_required' }
        )
      );
    const existing = await load();
    if (existing) return existing;

    const currentMap = await this.piiAdapter.queryOne<{ anonymized_user_id: string }>(
      `SELECT anonymized_user_id FROM pii_erasure_tombstones
        WHERE tenant_id = ? AND erasure_kind = 'anonymization_map' AND record_id = ?`,
      [tenantId, userId],
      { consistencyClass: 'primary_required' }
    );
    if (!currentMap?.anonymized_user_id) {
      throw new Error('pii_purge_subject_mapping_missing');
    }
    const tombstoned = await this.piiAdapter.queryOne<{ found: number }>(
      `SELECT 1 AS found FROM pii_erasure_tombstones
        WHERE tenant_id = ? AND user_id = ?
          AND erasure_kind IN ('tombstone', 'account_marker', 'guest_marker')
        LIMIT 1`,
      [tenantId, userId],
      { consistencyClass: 'primary_required' }
    );

    const id = crypto.randomUUID();
    const next = tombstoned ? null : crypto.randomUUID();
    const now = Date.now();
    const valueJson = JSON.stringify({
      old_anonymized_user_id: currentMap.anonymized_user_id,
      new_anonymized_user_id: next,
    });

    try {
      await this.piiAdapter.batch([
        {
          sql: `INSERT INTO pii_coordination_state (
                  scope_id, namespace, state_key, epoch_or_version, correlation_id, value_json, updated_at
                )
                SELECT ?, 'pii_log_purge', ?, 1, ?, ?, ?
                 WHERE EXISTS (
                   SELECT 1 FROM pii_erasure_tombstones m
                    WHERE m.tenant_id = ? AND m.erasure_kind = 'anonymization_map'
                      AND m.record_id = ? AND m.anonymized_user_id = ?
                 )
                   AND NOT EXISTS (
                     SELECT 1 FROM pii_coordination_state p
                      WHERE p.scope_id = ? AND p.namespace = 'pii_log_purge' AND p.state_key = ?
                   )`,
          params: [
            tenantId,
            userId,
            id,
            valueJson,
            now,
            tenantId,
            userId,
            currentMap.anonymized_user_id,
            tenantId,
            userId,
          ],
        },
        ...(next
          ? [
              {
                sql: `UPDATE pii_erasure_tombstones
                         SET anonymized_user_id = ?, updated_at = ?
                       WHERE tenant_id = ? AND erasure_kind = 'anonymization_map'
                         AND record_id = ? AND anonymized_user_id = ?
                         AND NOT EXISTS (
                           SELECT 1 FROM pii_erasure_tombstones t
                            WHERE t.tenant_id = ? AND t.user_id = ?
                              AND t.erasure_kind IN ('tombstone', 'account_marker', 'guest_marker')
                         )
                         AND EXISTS (
                           SELECT 1 FROM pii_coordination_state p
                            WHERE p.scope_id = ? AND p.namespace = 'pii_log_purge'
                              AND p.state_key = ? AND p.correlation_id = ?
                         )`,
                params: [
                  next,
                  now,
                  tenantId,
                  userId,
                  currentMap.anonymized_user_id,
                  tenantId,
                  userId,
                  tenantId,
                  userId,
                  id,
                ],
              },
            ]
          : []),
      ]);
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
    }
    const operation = await load();
    if (!operation) throw new Error('pii_purge_subject_mapping_missing');
    forgetCachedAnonymizedUserId(tenantId, userId);
    return operation;
  }

  /** Read only the already-authorized intent. Missing is a skip, never a new rotation. */
  async loadPendingPIILogPurge(
    tenantId: string,
    userId: string,
    expectedOperationId: string
  ): Promise<PendingPIILogPurge | null> {
    return parsePurgeCoordinationRow(
      tenantId,
      await this.piiAdapter.queryOne<{
        state_key: string;
        correlation_id: string | null;
        value_json: string | Record<string, unknown> | null;
        updated_at: number;
      }>(
        `SELECT state_key, correlation_id, value_json, updated_at
           FROM pii_coordination_state
          WHERE scope_id = ? AND namespace = 'pii_log_purge'
            AND state_key = ? AND correlation_id = ?`,
        [tenantId, userId, expectedOperationId],
        { consistencyClass: 'primary_required' }
      )
    );
  }

  /** Completion removes the temporary real-user link, preserving the replacement live mapping. */
  async completePIILogPurge(tenantId: string, userId: string, operationId: string): Promise<void> {
    await this.piiAdapter.execute(
      `DELETE FROM pii_coordination_state
        WHERE scope_id = ? AND namespace = 'pii_log_purge'
          AND state_key = ? AND correlation_id = ?`,
      [tenantId, userId, operationId]
    );
    forgetCachedAnonymizedUserId(tenantId, userId);
  }

  /**
   * Delete anonymization mapping (GDPR "right to be forgotten").
   */
  async deleteMapping(tenantId: string, userId: string): Promise<boolean> {
    const result = await this.piiAdapter.execute(
      `DELETE FROM pii_erasure_tombstones
        WHERE tenant_id = ? AND erasure_kind = 'anonymization_map' AND record_id = ?`,
      [tenantId, userId]
    );
    forgetCachedAnonymizedUserId(tenantId, userId);

    return result.rowsAffected > 0;
  }

  /**
   * Get real user ID from anonymized ID (admin use only).
   */
  async getRealUserId(tenantId: string, anonymizedUserId: string): Promise<string | null> {
    const mapping = await this.piiAdapter.queryOne<{ user_id: string }>(
      `SELECT user_id FROM pii_erasure_tombstones
        WHERE tenant_id = ? AND erasure_kind = 'anonymization_map' AND anonymized_user_id = ?`,
      [tenantId, anonymizedUserId]
    );

    return mapping?.user_id ?? null;
  }
}

export function deleteAnonymizationMappingStatement(
  tenantId: string,
  userId: string
): { sql: string; params: unknown[] } {
  return {
    sql: `DELETE FROM pii_erasure_tombstones
           WHERE tenant_id = ? AND erasure_kind = 'anonymization_map' AND record_id = ?`,
    params: [tenantId, userId],
  };
}

/**
 * Create an anonymization service instance.
 *
 * @param piiDb - Database source for the PII audit plane
 * @returns Anonymization service
 */
export function createAnonymizationService(piiDb: DatabaseSource): IAnonymizationService {
  return new AnonymizationService(piiDb);
}

// =============================================================================
// Batch Operations (for migration and admin tools)
// =============================================================================

/**
 * Batch get anonymized user IDs.
 * Efficient for bulk operations.
 *
 * @param piiDb - Database source for the PII audit plane
 * @param tenantId - Tenant identifier
 * @param userIds - List of real user IDs
 * @returns Map of userId -> anonymizedUserId
 */
export async function batchGetAnonymizedUserIds(
  piiDb: DatabaseSource,
  tenantId: string,
  userIds: string[]
): Promise<Map<string, string>> {
  if (userIds.length === 0) {
    return new Map();
  }

  const service = new AnonymizationService(piiDb);
  const result = new Map<string, string>();

  // Process in parallel with concurrency limit
  const BATCH_SIZE = 50;
  for (let i = 0; i < userIds.length; i += BATCH_SIZE) {
    const batch = userIds.slice(i, i + BATCH_SIZE);
    const promises = batch.map(async (userId) => {
      const anonymizedId = await service.getAnonymizedUserId(tenantId, userId);
      result.set(userId, anonymizedId);
    });
    await Promise.all(promises);
  }

  return result;
}

/**
 * List all anonymization mappings for a tenant (admin use only).
 *
 * @param piiDb - Database source for the PII audit plane
 * @param tenantId - Tenant identifier
 * @param limit - Max number of results (default: 100)
 * @param offset - Offset for pagination (default: 0)
 * @returns List of anonymization mappings
 */
export async function listAnonymizationMappings(
  piiDb: DatabaseSource,
  tenantId: string,
  limit: number = 100,
  offset: number = 0
): Promise<UserAnonymizationMap[]> {
  const adapter = ensureDatabaseAdapter(piiDb, 'audit-pii-anonymization');
  const results = await adapter.query<{
    record_id: string;
    tenant_id: string;
    user_id: string;
    anonymized_user_id: string;
    created_at: number;
  }>(
    `SELECT record_id, tenant_id, user_id, anonymized_user_id, created_at
     FROM pii_erasure_tombstones
     WHERE tenant_id = ? AND erasure_kind = 'anonymization_map'
     ORDER BY created_at DESC
     LIMIT ? OFFSET ?`,
    [tenantId, limit, offset]
  );

  return results.map((row) => ({
    id: row.record_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    anonymizedUserId: row.anonymized_user_id,
    createdAt: row.created_at,
  }));
}
