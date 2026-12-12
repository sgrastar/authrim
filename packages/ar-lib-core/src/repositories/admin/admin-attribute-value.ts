/**
 * Admin Attribute Value Repository
 *
 * Repository for Admin attribute values stored in DB_ADMIN.
 * Manages attribute value assignments to Admin users.
 */

import type { DatabaseAdapter } from '../../db/adapter';
import { requireTenantId } from '../tenant';
import { BaseRepository, type BaseEntity, generateId, getCurrentTimestamp } from '../base';

/**
 * Admin attribute value entity
 */
export interface AdminAttributeValueEntity extends BaseEntity {
  tenant_id: string;
  admin_user_id: string;
  admin_attribute_id: string;
  value: string;
  value_index: number;
  source: string;
  expires_at: number | null;
  assigned_by: string | null;
}

/**
 * Admin attribute value (API model)
 */
export interface AdminAttributeValue {
  id: string;
  tenant_id: string;
  admin_user_id: string;
  admin_attribute_id: string;
  attribute_name?: string;
  value: string;
  value_index: number;
  source: string;
  expires_at: number | null;
  assigned_by: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * Admin attribute value create input
 */
export interface AdminAttributeValueCreateInput {
  tenant_id?: string;
  admin_user_id: string;
  admin_attribute_id: string;
  value: string;
  value_index?: number;
  source?: string;
  expires_at?: number;
  assigned_by?: string;
}

/**
 * Admin Attribute Value Repository
 */
export class AdminAttributeValueRepository extends BaseRepository<AdminAttributeValueEntity> {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, {
      tableName: 'admin_user_attributes',
      primaryKey: 'id',
      softDelete: false,
      allowedFields: [
        'tenant_id',
        'record_kind',
        'admin_user_id',
        'admin_attribute_id',
        'attribute_value',
        'value_index',
        'source',
        'expires_at',
        'assigned_by',
      ],
    });
  }

  /**
   * Set attribute value for an Admin user
   */
  async setAttributeValue(input: AdminAttributeValueCreateInput): Promise<AdminAttributeValue> {
    const now = getCurrentTimestamp();
    const tenantId = requireTenantId(input.tenant_id, 'Repository create');
    const valueIndex = input.value_index ?? 0;
    const source = input.source ?? 'manual';
    const expiresAt = input.expires_at ?? null;
    const assignedBy = input.assigned_by ?? null;
    const existing = await this.adapter.queryOne<Record<string, unknown>>(
      `SELECT * FROM admin_user_attributes
       WHERE record_kind = 'assignment'
         AND admin_user_id = ? AND admin_attribute_id = ? AND value_index = ?`,
      [input.admin_user_id, input.admin_attribute_id, valueIndex]
    );

    if (existing) {
      await this.adapter.execute(
        `UPDATE admin_user_attributes
         SET tenant_id = ?, attribute_value = ?, source = ?, expires_at = ?, assigned_by = ?, updated_at = ?
         WHERE record_kind = 'assignment'
           AND admin_user_id = ? AND admin_attribute_id = ? AND value_index = ?`,
        [
          tenantId,
          input.value,
          source,
          expiresAt,
          assignedBy,
          now,
          input.admin_user_id,
          input.admin_attribute_id,
          valueIndex,
        ]
      );

      return this.rowToValue({
        ...existing,
        tenant_id: tenantId,
        attribute_value: input.value,
        value_index: valueIndex,
        source,
        expires_at: expiresAt,
        assigned_by: assignedBy,
        updated_at: now,
      });
    }

    const entity: AdminAttributeValueEntity = {
      id: generateId(),
      tenant_id: tenantId,
      admin_user_id: input.admin_user_id,
      admin_attribute_id: input.admin_attribute_id,
      value: input.value,
      value_index: valueIndex,
      source,
      expires_at: expiresAt,
      assigned_by: assignedBy,
      created_at: now,
      updated_at: now,
    };

    await this.adapter.execute(
      `INSERT INTO admin_user_attributes (
        id, tenant_id, record_kind, admin_user_id, admin_attribute_id, attribute_value,
        value_index, source, expires_at, assigned_by, created_at, updated_at
      ) VALUES (?, ?, 'assignment', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entity.id,
        entity.tenant_id,
        entity.admin_user_id,
        entity.admin_attribute_id,
        entity.value,
        entity.value_index,
        entity.source,
        entity.expires_at,
        entity.assigned_by,
        entity.created_at,
        entity.updated_at,
      ]
    );

    return this.entityToValue(entity);
  }

  /**
   * Get all attribute values for an Admin user
   */
  async getAttributesByUser(adminUserId: string): Promise<AdminAttributeValue[]> {
    const now = getCurrentTimestamp();
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT val.*, def.name AS attribute_name
         FROM admin_user_attributes val
         LEFT JOIN admin_user_attributes def
           ON def.id = val.admin_attribute_id AND def.record_kind = 'definition'
        WHERE val.record_kind = 'assignment'
          AND val.admin_user_id = ?
          AND (val.expires_at IS NULL OR val.expires_at > ?)
        ORDER BY val.admin_attribute_id, val.value_index`,
      [adminUserId, now]
    );
    return rows.map((row) => this.rowToValue(row));
  }

  /**
   * Get specific attribute value for an Admin user
   */
  async getAttributeValue(
    adminUserId: string,
    attributeId: string,
    valueIndex: number = 0
  ): Promise<AdminAttributeValue | null> {
    const now = getCurrentTimestamp();
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      `SELECT val.*, def.name AS attribute_name
         FROM admin_user_attributes val
         LEFT JOIN admin_user_attributes def
           ON def.id = val.admin_attribute_id AND def.record_kind = 'definition'
        WHERE val.record_kind = 'assignment'
          AND val.admin_user_id = ? AND val.admin_attribute_id = ? AND val.value_index = ?
          AND (val.expires_at IS NULL OR val.expires_at > ?)`,
      [adminUserId, attributeId, valueIndex, now]
    );
    return row ? this.rowToValue(row) : null;
  }

  /**
   * Get Admin users by attribute value
   */
  async getUsersByAttributeValue(
    tenantId: string,
    attributeId: string,
    value: string
  ): Promise<string[]> {
    const now = getCurrentTimestamp();
    const rows = await this.adapter.query<{ admin_user_id: string }>(
      `SELECT DISTINCT val.admin_user_id
         FROM admin_user_attributes val
         LEFT JOIN admin_user_attributes def
           ON def.id = val.admin_attribute_id AND def.record_kind = 'definition'
        WHERE val.record_kind = 'assignment'
          AND val.tenant_id = ?
          AND (val.admin_attribute_id = ? OR def.name = ?)
          AND val.attribute_value = ?
          AND (val.expires_at IS NULL OR val.expires_at > ?)`,
      [tenantId, attributeId, attributeId, value, now]
    );
    return rows.map((row) => row.admin_user_id);
  }

  /**
   * Delete attribute value
   */
  async deleteAttributeValue(
    adminUserId: string,
    attributeId: string,
    valueIndex: number = 0
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      `DELETE FROM admin_user_attributes
       WHERE record_kind = 'assignment'
         AND admin_user_id = ? AND admin_attribute_id = ? AND value_index = ?`,
      [adminUserId, attributeId, valueIndex]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Delete all attribute values for an Admin user
   */
  async deleteAllByUser(adminUserId: string): Promise<number> {
    const result = await this.adapter.execute(
      "DELETE FROM admin_user_attributes WHERE record_kind = 'assignment' AND admin_user_id = ?",
      [adminUserId]
    );
    return result.rowsAffected;
  }

  /**
   * Delete all values for a specific attribute (for all users)
   */
  async deleteAllByAttribute(attributeId: string): Promise<number> {
    const result = await this.adapter.execute(
      "DELETE FROM admin_user_attributes WHERE record_kind = 'assignment' AND admin_attribute_id = ?",
      [attributeId]
    );
    return result.rowsAffected;
  }

  /**
   * Cleanup expired attribute values
   */
  async cleanupExpiredValues(): Promise<number> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      "DELETE FROM admin_user_attributes WHERE record_kind = 'assignment' AND expires_at IS NOT NULL AND expires_at <= ?",
      [now]
    );
    return result.rowsAffected;
  }

  /**
   * Convert database row to AdminAttributeValue
   */
  private rowToValue(row: Record<string, unknown>): AdminAttributeValue {
    return {
      id: row.id as string,
      tenant_id: row.tenant_id as string,
      admin_user_id: row.admin_user_id as string,
      admin_attribute_id: row.admin_attribute_id as string,
      ...(typeof row.attribute_name === 'string' ? { attribute_name: row.attribute_name } : {}),
      value: (row.attribute_value ?? row.value) as string,
      value_index: Number(row.value_index ?? 0),
      source: row.source as string,
      expires_at:
        row.expires_at !== null && row.expires_at !== undefined ? Number(row.expires_at) : null,
      assigned_by: (row.assigned_by as string | null) ?? null,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  /**
   * Convert entity to AdminAttributeValue
   */
  private entityToValue(entity: AdminAttributeValueEntity): AdminAttributeValue {
    return {
      id: entity.id,
      tenant_id: entity.tenant_id,
      admin_user_id: entity.admin_user_id,
      admin_attribute_id: entity.admin_attribute_id,
      value: entity.value,
      value_index: entity.value_index,
      source: entity.source,
      expires_at: entity.expires_at,
      assigned_by: entity.assigned_by,
      created_at: entity.created_at,
      updated_at: entity.updated_at,
    };
  }
}
