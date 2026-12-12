/**
 * Admin Session Repository
 *
 * Repository for Admin session data stored in DB_ADMIN.
 * Admin sessions are stored in D1 instead of Durable Objects for:
 * - Simpler management (fewer admin users)
 * - Direct SQL queries for security monitoring
 * - Easy invalidation of all sessions for a user
 */

import type { DatabaseAdapter } from '../../db/adapter';
import { dbFlag, dbInteger } from '../../utils/db-row-values';
import { requireTenantId } from '../tenant';
import { BaseRepository, type BaseEntity, generateId, getCurrentTimestamp } from '../base';
import type { AdminSession, AdminSessionCreateInput } from '../../types/admin-user';

/**
 * Admin session entity (extends BaseEntity for repository compatibility)
 */
interface AdminSessionEntity extends BaseEntity {
  tenant_id: string;
  admin_user_id: string;
  ip_address: string | null;
  user_agent: string | null;
  expires_at: number;
  last_activity_at: number | null;
  mfa_verified: boolean;
  mfa_verified_at: number | null;
  passkey_verified_at: number | null;
  passkey_credential_id: string | null;
}

/**
 * Admin Session Repository
 */
export class AdminSessionRepository extends BaseRepository<AdminSessionEntity> {
  private readonly tenantId: string;

  constructor(adapter: DatabaseAdapter, tenantId: string) {
    super(adapter, {
      tableName: 'admin_sessions',
      primaryKey: 'id',
      softDelete: false, // Sessions are hard deleted
      allowedFields: [
        'tenant_id',
        'admin_user_id',
        'ip_address',
        'user_agent',
        'expires_at',
        'last_activity_at',
        'mfa_verified',
        'mfa_verified_at',
      ],
    });
    this.tenantId = requireTenantId(tenantId, 'AdminSessionRepository');
  }

  /**
   * Create a new Admin session
   *
   * @param input - Session creation input
   * @returns Created session
   */
  async createSession(input: AdminSessionCreateInput): Promise<AdminSession> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();

    const session: AdminSessionEntity = {
      id,
      tenant_id: requireTenantId(input.tenant_id, 'Repository create'),
      admin_user_id: input.admin_user_id,
      ip_address: input.ip_address ?? null,
      user_agent: input.user_agent ?? null,
      created_at: now,
      expires_at: input.expires_at,
      last_activity_at: now,
      updated_at: now,
      mfa_verified: input.mfa_verified ?? false,
      mfa_verified_at: input.mfa_verified ? now : null,
      passkey_verified_at: input.passkey_credential_id ? now : null,
      passkey_credential_id: input.passkey_credential_id ?? null,
    };

    if (session.tenant_id !== this.tenantId) {
      throw new Error('AdminSessionRepository cannot create a session for another tenant');
    }

    const sql = `
      INSERT INTO admin_sessions (
        id, tenant_id, admin_user_id, ip_address, user_agent,
        created_at, expires_at, last_activity_at, mfa_verified, mfa_verified_at,
        passkey_verified_at, passkey_credential_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    await this.adapter.execute(sql, [
      session.id,
      session.tenant_id,
      session.admin_user_id,
      session.ip_address,
      session.user_agent,
      session.created_at,
      session.expires_at,
      session.last_activity_at,
      session.mfa_verified ? 1 : 0,
      session.mfa_verified_at,
      session.passkey_verified_at,
      session.passkey_credential_id,
    ]);

    return this.entityToSession(session);
  }

  /**
   * Get session by ID
   *
   * @param id - Session ID
   * @returns Session or null (excludes expired sessions)
   */
  async getSession(id: string): Promise<AdminSession | null> {
    const now = getCurrentTimestamp();
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      'SELECT * FROM admin_sessions WHERE tenant_id = ? AND id = ? AND expires_at > ?',
      [this.tenantId, id, now]
    );
    return row ? this.rowToSession(row) : null;
  }

  /**
   * Get session by ID (including expired)
   *
   * @param id - Session ID
   * @returns Session or null
   */
  async getSessionIncludingExpired(id: string): Promise<AdminSession | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      'SELECT * FROM admin_sessions WHERE tenant_id = ? AND id = ?',
      [this.tenantId, id]
    );
    return row ? this.rowToSession(row) : null;
  }

  /**
   * Record a passkey verification for a live session. Call it only after verifying a passkey
   * assertion with user verification, bound to this session: the recorded time is what
   * fresh-auth checks trust.
   *
   * @returns True if the session was live and updated
   */
  async recordPasskeyVerification(
    id: string,
    credentialId: string,
    verifiedAt: number = getCurrentTimestamp()
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE admin_sessions SET passkey_verified_at = ?, passkey_credential_id = ?
        WHERE tenant_id = ? AND id = ? AND expires_at > ?`,
      [verifiedAt, credentialId, this.tenantId, id, verifiedAt]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Record a verified second factor on a live session. Only the second-factor verification path
   * calls this; the generic update cannot write these columns. The factor must still be the
   * admin's and active in the same statement, so a revocation that cleared it is not undone.
   *
   * @returns False when the session no longer exists or has expired, or the factor was revoked
   */
  async recordSecondFactorVerification(
    id: string,
    factor: { adminUserId: string; secondFactorId: string },
    verifiedAt: number = getCurrentTimestamp()
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE admin_sessions SET second_factor_id = ?, second_factor_verified_at = ?
        WHERE tenant_id = ? AND id = ? AND admin_user_id = ? AND expires_at > ?
          AND EXISTS (
            SELECT 1 FROM admin_credentials
             WHERE id = ? AND admin_user_id = ?
               AND factor_role IN ('second_factor_webauthn', 'second_factor_keyring', 'second_factor_totp')
               AND status = 'active' AND revoked_at IS NULL
          )`,
      [
        factor.secondFactorId,
        verifiedAt,
        this.tenantId,
        id,
        factor.adminUserId,
        verifiedAt,
        factor.secondFactorId,
        factor.adminUserId,
      ]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Update session activity timestamp
   *
   * @param id - Session ID
   * @returns True if updated
   */
  async updateActivity(id: string): Promise<boolean> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      'UPDATE admin_sessions SET last_activity_at = ? WHERE tenant_id = ? AND id = ?',
      [now, this.tenantId, id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Extend session expiration
   *
   * @param id - Session ID
   * @param newExpiresAt - New expiration timestamp
   * @returns True if updated
   */
  async extendSession(id: string, newExpiresAt: number): Promise<boolean> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      'UPDATE admin_sessions SET expires_at = ?, last_activity_at = ? WHERE tenant_id = ? AND id = ?',
      [newExpiresAt, now, this.tenantId, id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Delete/revoke a session
   *
   * @param id - Session ID
   * @returns True if deleted
   */
  async deleteSession(id: string): Promise<boolean> {
    const result = await this.adapter.execute(
      'DELETE FROM admin_sessions WHERE tenant_id = ? AND id = ?',
      [this.tenantId, id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Delete all sessions for an Admin user
   *
   * @param adminUserId - Admin user ID
   * @returns Number of deleted sessions
   */
  async deleteAllByUser(adminUserId: string): Promise<number> {
    const result = await this.adapter.execute(
      'DELETE FROM admin_sessions WHERE tenant_id = ? AND admin_user_id = ?',
      [this.tenantId, adminUserId]
    );
    return result.rowsAffected;
  }

  /**
   * Delete all sessions for an Admin user except one
   *
   * @param adminUserId - Admin user ID
   * @param exceptSessionId - Session ID to keep
   * @returns Number of deleted sessions
   */
  async deleteAllByUserExcept(adminUserId: string, exceptSessionId: string): Promise<number> {
    const result = await this.adapter.execute(
      'DELETE FROM admin_sessions WHERE tenant_id = ? AND admin_user_id = ? AND id != ?',
      [this.tenantId, adminUserId, exceptSessionId]
    );
    return result.rowsAffected;
  }

  /**
   * Get all active sessions for an Admin user
   *
   * @param adminUserId - Admin user ID
   * @returns List of active sessions
   */
  async getSessionsByUser(adminUserId: string): Promise<AdminSession[]> {
    const now = getCurrentTimestamp();
    const rows = await this.adapter.query<Record<string, unknown>>(
      'SELECT * FROM admin_sessions WHERE tenant_id = ? AND admin_user_id = ? AND expires_at > ? ORDER BY created_at DESC',
      [this.tenantId, adminUserId, now]
    );
    return rows.map((row) => this.rowToSession(row));
  }

  /**
   * Count active sessions for an Admin user
   *
   * @param adminUserId - Admin user ID
   * @returns Number of active sessions
   */
  async countSessionsByUser(adminUserId: string): Promise<number> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.queryOne<{ count: number }>(
      'SELECT COUNT(*) as count FROM admin_sessions WHERE tenant_id = ? AND admin_user_id = ? AND expires_at > ?',
      [this.tenantId, adminUserId, now]
    );
    return result?.count ?? 0;
  }

  /**
   * Delete all expired sessions
   *
   * @returns Number of deleted sessions
   */
  async cleanupExpiredSessions(): Promise<number> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      'DELETE FROM admin_sessions WHERE tenant_id = ? AND expires_at <= ?',
      [this.tenantId, now]
    );
    return result.rowsAffected;
  }

  /**
   * Get sessions by IP address (for security monitoring)
   *
   * @param ipAddress - IP address
   * @param limit - Maximum results
   * @returns List of sessions
   */
  async getSessionsByIp(ipAddress: string, limit: number = 100): Promise<AdminSession[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      'SELECT * FROM admin_sessions WHERE tenant_id = ? AND ip_address = ? ORDER BY created_at DESC LIMIT ?',
      [this.tenantId, ipAddress, limit]
    );
    return rows.map((row) => this.rowToSession(row));
  }

  /**
   * Map database row to AdminSession
   */
  private rowToSession(row: Record<string, unknown>): AdminSession {
    return {
      id: row.id as string,
      tenant_id: row.tenant_id as string,
      admin_user_id: row.admin_user_id as string,
      ip_address: row.ip_address as string | null,
      user_agent: row.user_agent as string | null,
      created_at: dbInteger(row.created_at as number),
      expires_at: dbInteger(row.expires_at as number),
      last_activity_at: dbInteger(row.last_activity_at as number | null),
      mfa_verified: dbFlag(row.mfa_verified),
      mfa_verified_at: dbInteger(row.mfa_verified_at as number | null),
      passkey_verified_at: dbInteger(row.passkey_verified_at as number | null | undefined) ?? null,
      passkey_credential_id: (row.passkey_credential_id as string | null | undefined) ?? null,
    };
  }

  /**
   * Convert entity to AdminSession type
   */
  private entityToSession(entity: AdminSessionEntity): AdminSession {
    return {
      id: entity.id,
      tenant_id: entity.tenant_id,
      admin_user_id: entity.admin_user_id,
      ip_address: entity.ip_address,
      user_agent: entity.user_agent,
      created_at: entity.created_at,
      expires_at: entity.expires_at,
      last_activity_at: entity.last_activity_at,
      mfa_verified: entity.mfa_verified,
      mfa_verified_at: entity.mfa_verified_at,
      passkey_verified_at: entity.passkey_verified_at,
      passkey_credential_id: entity.passkey_credential_id,
    };
  }
}
