/**
 * Refresh token families on PostgreSQL: the refresh token store of the token, revocation and
 * introspection endpoints, with the answers of the Cloudflare rotator.
 *
 * A user holds at most one family per client (a unique key): a new grant reads the row, then
 * inserts its family while there is none or replaces exactly the family and revision it read, and
 * the earlier family's tokens then name a family that is no longer there (refused, nothing revoked).
 * Every other change is a compare-and-swap on the row's revision as well, so two rotations of the
 * same token cannot both succeed: the second reads the first's new version and is a replay, which
 * revokes the family, as the rotator does. The database clock decides expiry.
 */
import { randomUUID } from 'node:crypto';
import type {
  RefreshFamilyRpc,
  RefreshTokenFamiliesPort,
} from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type { PostgresQueryClient } from './postgres-transient-state';
import {
  DB_NOW_MS,
  FAMILIES_TABLE,
  REVOKED_FAMILY_RETENTION_MS,
  familyStoreUnavailable,
  readFamily,
  runRead,
  runWrite,
  toInteger,
  updateFamily,
  type FamilyLocator,
} from './postgres-refresh-families-record';
import {
  clampChange,
  isBoundedIdentifier,
  isLive,
  revokeIfCurrentChange,
  revokeIfFirstJtiChange,
  revokeLiveChange,
  rotateChange,
  settleChange,
} from './postgres-refresh-families-rules';
import {
  assertLifetimePolicy,
  createRefreshFamily,
  invalid,
  MIN_ROW_AGE_BEFORE_REMOVAL_MS,
  type FamilyRevocationEpochReader,
} from './postgres-refresh-families-create';

export {
  REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE,
  type FamilyRevocationEpochReader,
} from './postgres-refresh-families-create';

const TENANT = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const MAX_CLIENT_ID_LENGTH = 256;
const MAX_PRUNE_LIMIT = 10_000;

export class PostgresRefreshFamilyStore implements RefreshTokenFamiliesPort {
  constructor(
    private readonly db: PostgresQueryClient,
    private readonly options: { readRevocationEpoch?: FamilyRevocationEpochReader } = {}
  ) {}

  forFamily(input: { tenantId: string; clientId: string; jti: string }): RefreshFamilyRpc {
    const { tenantId, clientId } = input;
    if (typeof tenantId !== 'string' || !TENANT.test(tenantId)) invalid('tenantId is required');
    if (
      typeof clientId !== 'string' ||
      clientId.length === 0 ||
      clientId.length > MAX_CLIENT_ID_LENGTH
    ) {
      invalid('Invalid client');
    }
    if (!isBoundedIdentifier(input.jti)) invalid('Invalid refresh token');
    const db = this.db;
    const byUser = (userId: unknown): FamilyLocator => {
      if (!isBoundedIdentifier(userId)) invalid('Invalid user');
      return { by: 'user', tenantId, clientId, userId };
    };
    const byFamily = (familyId: string): FamilyLocator => ({
      by: 'family',
      tenantId,
      clientId,
      familyId,
    });
    const assertScope = (request: { tenantId?: unknown; clientId?: unknown }) => {
      if (request.tenantId !== tenantId) invalid('Tenant mismatch');
      if (request.clientId !== clientId) throw new Error('invalid_grant: Client ID mismatch');
    };

    return {
      createFamilyRpc: async (request) => {
        assertScope(request);
        return createRefreshFamily(db, this.options.readRevocationEpoch, request);
      },
      async validateRpc(userId, version, requestClientId, jti) {
        const { state, nowMs } = await readFamily(db, byUser(userId));
        if (!state || !isLive(state) || state.family.expires_at <= nowMs) return { valid: false };
        const family = state.family;
        if (family.version !== version || family.client_id !== requestClientId) {
          return { valid: false };
        }
        if (jti !== undefined && family.last_jti !== jti) return { valid: false };
        return { valid: true, family };
      },
      async getFamilyRpc(userId) {
        const { state } = await readFamily(db, byUser(userId));
        return state && isLive(state) ? state.family : null;
      },
      async rotateRpc(request) {
        assertScope(request);
        if (
          !Number.isSafeInteger(request.incomingVersion) ||
          !isBoundedIdentifier(request.incomingJti) ||
          (request.familyJti !== undefined && !isBoundedIdentifier(request.familyJti)) ||
          (request.requestedScope !== undefined && typeof request.requestedScope !== 'string')
        ) {
          invalid('Invalid refresh token rotation');
        }
        if (request.lifetime !== undefined) assertLifetimePolicy(request.lifetime);
        const newJti = `rt_${randomUUID()}`;
        return updateFamily(db, byUser(request.userId), (current, nowMs) =>
          rotateChange(current, request, nowMs, newJti)
        );
      },
      async revokeFamilyIfCurrentRpc(userId, lastJti, version, reason) {
        if (!isBoundedIdentifier(lastJti) || !Number.isSafeInteger(version) || version < 1) {
          invalid('Invalid family revocation');
        }
        return updateFamily(db, byUser(userId), (current, nowMs) =>
          revokeIfCurrentChange(
            current,
            { lastJti, version, reason: reason ?? 'grant_revoked' },
            nowMs
          )
        );
      },
      async revokeFamilyIfFirstJtiRpc(userId, firstJti, reason) {
        if (!isBoundedIdentifier(firstJti)) invalid('Invalid family revocation');
        return updateFamily(db, byUser(userId), (current, nowMs) =>
          revokeIfFirstJtiChange(
            current,
            { firstJti, reason: reason ?? 'manual_revocation' },
            nowMs
          )
        );
      },
      async clampLegacyFamilyBoundRpc(request) {
        if (
          !isBoundedIdentifier(request?.lastJti) ||
          !Number.isSafeInteger(request.version) ||
          request.version < 1 ||
          !Number.isSafeInteger(request.boundMs) ||
          request.boundMs < 1
        ) {
          invalid('Invalid legacy family bound clamp');
        }
        return updateFamily(db, byUser(request.userId), (current, nowMs) =>
          clampChange(current, request, nowMs)
        );
      },
      async settleFamilyObligationRpc(request) {
        if (
          !isBoundedIdentifier(request?.firstJti) ||
          (request.ownerHint !== undefined && !isBoundedIdentifier(request.ownerHint))
        ) {
          invalid('Invalid family obligation');
        }
        return updateFamily(db, byFamily(request.firstJti), (current, nowMs) =>
          settleChange(current, nowMs)
        );
      },
      async revokeByJtiRpc(jti, reason, familyJti) {
        if (
          !isBoundedIdentifier(jti) ||
          (familyJti !== undefined && !isBoundedIdentifier(familyJti))
        ) {
          invalid('Invalid token revocation');
        }
        const why = reason ?? 'token_revocation';
        if (familyJti !== undefined) {
          return updateFamily(db, byFamily(familyJti), (current, nowMs) =>
            revokeLiveChange(current, why, nowMs)
          );
        }
        // Without the token's family: the family issued with, or now ending in, this JWT ID.
        const found = await runRead<{ family_id: string }>(
          db,
          `SELECT family_id FROM ${FAMILIES_TABLE}
            WHERE tenant_id = $1 AND client_id = $2 AND (family_id = $3 OR last_jti = $3)
              AND revoked_at_ms IS NULL
            LIMIT 2`,
          [tenantId, clientId, jti]
        );
        if (found.length === 0) return false;
        if (found.length > 1) throw familyStoreUnavailable();
        return updateFamily(db, byFamily(found[0].family_id), (current, nowMs) =>
          revokeLiveChange(
            current && (current.family.first_jti === jti || current.family.last_jti === jti)
              ? current
              : undefined,
            why,
            nowMs
          )
        );
      },
    };
  }

  /**
   * Revokes every live family of the user (of one client, when given) in one statement. A family
   * rotated meanwhile is still revoked: the statement waits for that write and checks the row again.
   * Answers how many families this call revoked.
   */
  async revokeUserFamilies(input: {
    tenantId: string;
    userId: string;
    clientId?: string;
    reason: string;
  }): Promise<{ revoked: number }> {
    if (typeof input.tenantId !== 'string' || !TENANT.test(input.tenantId)) {
      invalid('tenantId is required');
    }
    if (!isBoundedIdentifier(input.userId)) invalid('Invalid user');
    if (
      input.clientId !== undefined &&
      (typeof input.clientId !== 'string' ||
        input.clientId.length === 0 ||
        input.clientId.length > MAX_CLIENT_ID_LENGTH)
    ) {
      invalid('Invalid client');
    }
    const reason = (typeof input.reason === 'string' && input.reason.trim()) || 'user_revocation';
    const writeId = randomUUID();
    const values: unknown[] = [input.tenantId, input.userId, reason.slice(0, 256), writeId];
    const clientFilter = input.clientId !== undefined ? 'AND client_id = $6' : '';
    if (input.clientId !== undefined)
      values.push(String(REVOKED_FAMILY_RETENTION_MS), input.clientId);
    else values.push(String(REVOKED_FAMILY_RETENTION_MS));
    for (let round = 0; round < 2; round++) {
      // The same write id every round: the rows this call marked are counted by it at the end.
      const written = await runWrite(
        this.db,
        `UPDATE ${FAMILIES_TABLE}
            SET revoked_at_ms = ${DB_NOW_MS}, revoked_reason = $3,
                delete_after_ms = ${DB_NOW_MS} + $5::bigint, last_write_id = $4,
                revision = revision + 1
          WHERE tenant_id = $1 AND user_id = $2 AND revoked_at_ms IS NULL ${clientFilter}`,
        values
      );
      if (written.kind === 'done') {
        const counted = await runRead<{ revoked: string | number }>(
          this.db,
          `SELECT CAST(COUNT(*) AS BIGINT) AS revoked FROM ${FAMILIES_TABLE}
            WHERE tenant_id = $1 AND user_id = $2 AND last_write_id = $3`,
          [input.tenantId, input.userId, writeId]
        );
        return { revoked: toInteger(counted[0]?.revoked) };
      }
      if (written.kind === 'rejected') break;
    }
    throw familyStoreUnavailable();
  }

  /**
   * Removes up to `limit` rows past their removal time. The outer test is evaluated again on a row
   * a concurrent write has just changed (READ COMMITTED re-checks updated rows), so a family that a
   * rotation or a new grant has just renewed is never removed.
   *
   * A row younger than `MIN_ROW_AGE_BEFORE_REMOVAL_MS` is kept even past its removal time (a short
   * lifetime, or a rotation under a shortened one, can put that time very close to its creation):
   * a creation's insertion that the server runs late does nothing only because the row is still
   * there, and would otherwise bring the family back at version 1 with its spent first token. A row
   * kept so stays ended: validation, rotation, clamping and settlement test the family's end
   * against the database clock, never by whether its row is still there.
   */
  async pruneExpired(input: { limit?: number } = {}): Promise<number> {
    const limit = input.limit ?? 1000;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PRUNE_LIMIT) {
      throw new Error('Invalid refresh family prune limit');
    }
    const written = await runWrite<{ family_id: string }>(
      this.db,
      `DELETE FROM ${FAMILIES_TABLE}
        WHERE (tenant_id, family_id) IN (
          SELECT tenant_id, family_id FROM ${FAMILIES_TABLE}
           WHERE delete_after_ms <= ${DB_NOW_MS}
             AND created_at_ms + $2::bigint <= ${DB_NOW_MS}
           ORDER BY delete_after_ms LIMIT $1
        ) AND delete_after_ms <= ${DB_NOW_MS}
          AND created_at_ms + $2::bigint <= ${DB_NOW_MS}
       RETURNING family_id`,
      [limit, String(MIN_ROW_AGE_BEFORE_REMOVAL_MS)]
    );
    if (written.kind !== 'done') throw familyStoreUnavailable();
    return written.rows.length;
  }
}
