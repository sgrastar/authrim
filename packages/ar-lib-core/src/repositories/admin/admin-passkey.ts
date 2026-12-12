/**
 * Admin Passkey Repository
 *
 * Repository for Admin WebAuthn/Passkey credentials stored in DB_ADMIN.
 * Enables passwordless authentication for admin accounts.
 */

import type { DatabaseAdapter } from '../../db/adapter';
import { dbInteger } from '../../utils/db-row-values';
import { BaseRepository, type BaseEntity, generateId, getCurrentTimestamp } from '../base';
import type { AdminPasskey, AdminPasskeyCreateInput } from '../../types/admin-user';

/**
 * Admin passkey entity (extends BaseEntity for repository compatibility)
 */
interface AdminPasskeyEntity extends BaseEntity {
  admin_user_id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  device_name: string | null;
  transports_json: string | null;
  attestation_type: string | null;
  aaguid: string | null;
  last_used_at: number | null;
}

/**
 * Admin Passkey Repository
 */
/** A first-passkey insert found that the admin registered a passkey meanwhile. */
export class AdminPasskeyNotFirstError extends Error {
  constructor() {
    super('admin_passkey_not_first');
    this.name = 'AdminPasskeyNotFirstError';
  }
}

export class AdminPasskeyRepository extends BaseRepository<AdminPasskeyEntity> {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, {
      tableName: 'admin_credentials',
      primaryKey: 'id',
      softDelete: false, // Passkeys are hard deleted
      allowedFields: [
        'tenant_id',
        'admin_user_id',
        'factor_role',
        'status',
        'credential_id',
        'public_key',
        'counter',
        'device_name',
        'transports_json',
        'attestation_type',
        'aaguid',
        'last_used_at',
      ],
    });
  }

  /**
   * Create a new Admin passkey
   *
   * @param input - Passkey creation input
   * @returns Created passkey
   */
  async createPasskey(
    input: AdminPasskeyCreateInput,
    options: {
      /**
       * Insert only while the admin has no passkey (the first registration, which needs no
       * step-up). Throws `AdminPasskeyNotFirstError` when one appeared meanwhile.
       */
      onlyIfFirst?: boolean;
    } = {}
  ): Promise<AdminPasskey> {
    const id = generateId();
    const now = getCurrentTimestamp();

    const passkey: AdminPasskeyEntity = {
      id,
      admin_user_id: input.admin_user_id,
      credential_id: input.credential_id,
      public_key: input.public_key,
      counter: input.counter ?? 0,
      device_name: input.device_name ?? null,
      transports_json: input.transports ? JSON.stringify(input.transports) : null,
      attestation_type: input.attestation_type ?? null,
      aaguid: input.aaguid ?? null,
      created_at: now,
      updated_at: now,
      last_used_at: null,
    };

    // A credential registered as a step-up second factor never becomes a sign-in passkey.
    const sql = `
      INSERT INTO admin_credentials (
        id, tenant_id, admin_user_id, factor_role, status,
        credential_id, public_key, counter,
        device_name, transports_json, attestation_type, aaguid,
        created_at, updated_at, last_used_at
      )
      SELECT ?,
             COALESCE((SELECT tenant_id FROM admin_users WHERE id = ?), 'default'),
             ?, 'primary_passkey', 'active',
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM admin_credentials
         WHERE credential_id = ?
           AND factor_role IN ('second_factor_webauthn', 'second_factor_keyring', 'second_factor_totp')
      )
      ${options.onlyIfFirst ? "AND NOT EXISTS (SELECT 1 FROM admin_credentials WHERE admin_user_id = ? AND factor_role = 'primary_passkey' AND status = 'active')" : ''}
    `;

    const result = await this.adapter.execute(sql, [
      passkey.id,
      passkey.admin_user_id,
      passkey.admin_user_id,
      passkey.credential_id,
      passkey.public_key,
      passkey.counter,
      passkey.device_name,
      passkey.transports_json,
      passkey.attestation_type,
      passkey.aaguid,
      passkey.created_at,
      passkey.updated_at,
      passkey.last_used_at,
      passkey.credential_id,
      ...(options.onlyIfFirst ? [passkey.admin_user_id] : []),
    ]);
    if (result.rowsAffected === 0) {
      if (options.onlyIfFirst && (await this.getPasskeysByUser(input.admin_user_id)).length > 0) {
        throw new AdminPasskeyNotFirstError();
      }
      throw new Error('Credential is registered as an admin second factor');
    }

    return this.entityToPasskey(passkey);
  }

  /**
   * Find passkey by credential ID (for authentication)
   *
   * @param credentialId - Base64url-encoded credential ID
   * @returns Passkey or null
   */
  async findByCredentialId(credentialId: string): Promise<AdminPasskey | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      "SELECT * FROM admin_credentials WHERE credential_id = ? AND factor_role = 'primary_passkey' AND status = 'active'",
      [credentialId]
    );
    return row ? this.rowToPasskey(row) : null;
  }

  /**
   * Get passkey by ID
   *
   * @param id - Passkey ID
   * @returns Passkey or null
   */
  async getPasskey(id: string): Promise<AdminPasskey | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      "SELECT * FROM admin_credentials WHERE id = ? AND factor_role = 'primary_passkey' AND status = 'active'",
      [id]
    );
    return row ? this.rowToPasskey(row) : null;
  }

  /**
   * Get all passkeys for an Admin user
   *
   * @param adminUserId - Admin user ID
   * @returns List of passkeys
   */
  async getPasskeysByUser(adminUserId: string): Promise<AdminPasskey[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      "SELECT * FROM admin_credentials WHERE admin_user_id = ? AND factor_role = 'primary_passkey' AND status = 'active' ORDER BY created_at DESC",
      [adminUserId]
    );
    return rows.map((row) => this.rowToPasskey(row));
  }

  /**
   * Update passkey counter (after successful authentication).
   * Updates only `counter` and `last_used_at` so standby `read_only` mode column grants hold.
   *
   * @param id - Passkey ID
   * @param newCounter - New counter value (must be greater than previous)
   * @returns True if updated
   */
  async updateCounter(id: string, newCounter: number): Promise<boolean> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      "UPDATE admin_credentials SET counter = ?, last_used_at = ? WHERE id = ? AND factor_role = 'primary_passkey' AND status = 'active' AND counter < ?",
      [newCounter, now, id, newCounter]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Update passkey device name
   *
   * @param id - Passkey ID
   * @param deviceName - New device name
   * @returns True if updated
   */
  async updateDeviceName(id: string, deviceName: string): Promise<boolean> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      "UPDATE admin_credentials SET device_name = ?, updated_at = ? WHERE id = ? AND factor_role = 'primary_passkey' AND status = 'active'",
      [deviceName, now, id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Delete a passkey
   *
   * @param id - Passkey ID
   * @returns True if deleted
   */
  async deletePasskey(id: string): Promise<boolean> {
    const result = await this.adapter.execute(
      "DELETE FROM admin_credentials WHERE id = ? AND factor_role = 'primary_passkey'",
      [id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Delete a passkey only when the Admin user has another passkey.
   *
   * Keeps the last-key lockout check in the DELETE statement so concurrent
   * delete requests cannot both pass a separate count check.
   */
  async deletePasskeyIfUserHasAnother(id: string, adminUserId: string): Promise<boolean> {
    const result = await this.adapter.execute(
      `DELETE FROM admin_credentials
        WHERE id = ?
          AND admin_user_id = ?
          AND factor_role = 'primary_passkey'
          AND status = 'active'
          AND EXISTS (
            SELECT 1 FROM admin_credentials
             WHERE admin_user_id = ?
               AND factor_role = 'primary_passkey'
               AND status = 'active'
               AND id <> ?
             LIMIT 1
          )`,
      [id, adminUserId, adminUserId, id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Delete all passkeys for an Admin user
   *
   * @param adminUserId - Admin user ID
   * @returns Number of deleted passkeys
   */
  async deleteAllByUser(adminUserId: string): Promise<number> {
    const result = await this.adapter.execute(
      "DELETE FROM admin_credentials WHERE admin_user_id = ? AND factor_role = 'primary_passkey'",
      [adminUserId]
    );
    return result.rowsAffected;
  }

  /**
   * Count passkeys for an Admin user
   *
   * @param adminUserId - Admin user ID
   * @returns Number of passkeys
   */
  async countByUser(adminUserId: string): Promise<number> {
    const result = await this.adapter.queryOne<{ count: number | string }>(
      "SELECT COUNT(*) as count FROM admin_credentials WHERE admin_user_id = ? AND factor_role = 'primary_passkey' AND status = 'active'",
      [adminUserId]
    );
    return Number(result?.count ?? 0);
  }

  /**
   * Check if a credential ID is already registered, as a sign-in passkey or as a step-up second
   * factor (which can never also be a passkey)
   *
   * @param credentialId - Credential ID to check
   * @returns True if exists
   */
  async credentialExists(credentialId: string): Promise<boolean> {
    const result = await this.adapter.queryOne<{ id: string }>(
      'SELECT id FROM admin_credentials WHERE credential_id = ? LIMIT 1',
      [credentialId]
    );
    return result !== null;
  }

  /**
   * Map database row to AdminPasskey
   */
  private rowToPasskey(row: Record<string, unknown>): AdminPasskey {
    let transports: string[] | null = null;
    if (row.transports_json) {
      try {
        transports = JSON.parse(row.transports_json as string);
      } catch {
        transports = null;
      }
    }

    return {
      id: row.id as string,
      admin_user_id: row.admin_user_id as string,
      credential_id: row.credential_id as string,
      public_key: row.public_key as string,
      counter: dbInteger(row.counter as number) ?? 0,
      device_name: row.device_name as string | null,
      transports,
      attestation_type: row.attestation_type as string | null,
      aaguid: row.aaguid as string | null,
      created_at: dbInteger(row.created_at as number),
      last_used_at: dbInteger(row.last_used_at as number | null),
    };
  }

  /**
   * Convert entity to AdminPasskey type
   */
  private entityToPasskey(entity: AdminPasskeyEntity): AdminPasskey {
    let transports: string[] | null = null;
    if (entity.transports_json) {
      try {
        transports = JSON.parse(entity.transports_json);
      } catch {
        transports = null;
      }
    }

    return {
      id: entity.id,
      admin_user_id: entity.admin_user_id,
      credential_id: entity.credential_id,
      public_key: entity.public_key,
      counter: entity.counter,
      device_name: entity.device_name,
      transports,
      attestation_type: entity.attestation_type,
      aaguid: entity.aaguid,
      created_at: entity.created_at,
      last_used_at: entity.last_used_at,
    };
  }
}
