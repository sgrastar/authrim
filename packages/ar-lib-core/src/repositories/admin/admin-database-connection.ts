import type { DatabaseAdapter } from '../../db/adapter';
import { BaseRepository, type BaseEntity, generateId, getCurrentTimestamp } from '../base';
import type { AdminResourceStatus } from './admin-storage-destination';

export type DatabaseConnectionProvider = 'd1' | 'hyperdrive' | 'postgres' | 'mysql' | 'custom';

interface AdminDatabaseConnectionEntity extends BaseEntity {
  name: string;
  display_name: string;
  description: string | null;
  provider: DatabaseConnectionProvider;
  config_json: string;
  credential_encrypted: string | null;
  credential_key_version: number | null;
  credential_updated_at: number | null;
  credential_updated_by: string | null;
  status: AdminResourceStatus;
  usages_json?: string;
  created_by: string | null;
  updated_by: string | null;
  is_active: boolean | number;
}

interface AdminDatabaseConnectionUsageStoredEntry {
  id: string;
  connection_id?: string;
  purpose: string;
  resource_type: string;
  resource_id: string;
  tenant_id: string | null;
  metadata_json?: string;
  metadata?: Record<string, unknown>;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  is_active?: boolean | number;
}

export interface AdminDatabaseConnection {
  id: string;
  name: string;
  display_name: string;
  description: string | null;
  provider: DatabaseConnectionProvider;
  config: Record<string, unknown>;
  has_credential: boolean;
  credential_key_version: number | null;
  credential_updated_at: number | null;
  credential_updated_by: string | null;
  status: AdminResourceStatus;
  created_by: string | null;
  updated_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface AdminDatabaseConnectionWithCredential extends AdminDatabaseConnection {
  credential_encrypted: string | null;
}

export interface AdminDatabaseConnectionUsage {
  id: string;
  connection_id: string;
  purpose: string;
  resource_type: string;
  resource_id: string;
  tenant_id: string | null;
  metadata: Record<string, unknown>;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface AdminDatabaseConnectionCreateInput {
  name: string;
  display_name?: string;
  description?: string | null;
  provider: DatabaseConnectionProvider;
  config?: Record<string, unknown>;
  credential_encrypted?: string | null;
  credential_key_version?: number | null;
  credential_updated_by?: string | null;
  status?: AdminResourceStatus;
  created_by?: string | null;
}

export interface AdminDatabaseConnectionUpdateInput {
  display_name?: string;
  description?: string | null;
  config?: Record<string, unknown>;
  status?: AdminResourceStatus;
  updated_by?: string | null;
}

function parseConfig(configJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(configJson) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function entityToConnection(entity: AdminDatabaseConnectionEntity): AdminDatabaseConnection {
  return {
    id: entity.id,
    name: entity.name,
    display_name: entity.display_name,
    description: entity.description,
    provider: entity.provider,
    config: parseConfig(entity.config_json),
    has_credential: !!entity.credential_encrypted,
    credential_key_version: entity.credential_key_version,
    credential_updated_at: entity.credential_updated_at,
    credential_updated_by: entity.credential_updated_by,
    status: entity.status,
    created_by: entity.created_by,
    updated_by: entity.updated_by,
    created_at: entity.created_at,
    updated_at: entity.updated_at,
  };
}

function parseUsagesJson(
  usagesJson: string | null | undefined
): AdminDatabaseConnectionUsageStoredEntry[] {
  if (!usagesJson) return [];
  try {
    const parsed = JSON.parse(usagesJson) as unknown;
    return Array.isArray(parsed)
      ? (parsed.filter(
          (item) => item && typeof item === 'object' && !Array.isArray(item)
        ) as AdminDatabaseConnectionUsageStoredEntry[])
      : [];
  } catch {
    return [];
  }
}

function entityToUsage(
  connectionId: string,
  entity: AdminDatabaseConnectionUsageStoredEntry
): AdminDatabaseConnectionUsage {
  const metadata =
    typeof entity.metadata_json === 'string'
      ? parseConfig(entity.metadata_json)
      : entity.metadata && typeof entity.metadata === 'object' && !Array.isArray(entity.metadata)
        ? entity.metadata
        : {};
  return {
    id: entity.id,
    connection_id: entity.connection_id ?? connectionId,
    purpose: entity.purpose,
    resource_type: entity.resource_type,
    resource_id: entity.resource_id,
    tenant_id: entity.tenant_id ?? null,
    metadata,
    created_by: entity.created_by ?? null,
    created_at: entity.created_at,
    updated_at: entity.updated_at,
  };
}

export class AdminDatabaseConnectionRepository extends BaseRepository<AdminDatabaseConnectionEntity> {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, {
      tableName: 'external_database_connections',
      primaryKey: 'id',
      softDelete: true,
      softDeleteField: 'is_active',
      allowedFields: ['name', 'display_name', 'provider', 'status', 'created_by', 'updated_by'],
    });
  }

  async createConnection(
    input: AdminDatabaseConnectionCreateInput
  ): Promise<AdminDatabaseConnection> {
    const now = getCurrentTimestamp();
    const id = generateId();
    const credentialUpdatedAt = input.credential_encrypted ? now : null;

    await this.adapter.execute(
      `INSERT INTO external_database_connections (
         id, name, display_name, description, provider, config_json,
         credential_encrypted, credential_key_version, credential_updated_at, credential_updated_by,
         status, is_active, usages_json, created_by, updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '[]', ?, ?, ?, ?)`,
      [
        id,
        input.name,
        input.display_name ?? input.name,
        input.description ?? null,
        input.provider,
        JSON.stringify(input.config ?? {}),
        input.credential_encrypted ?? null,
        input.credential_key_version ?? null,
        credentialUpdatedAt,
        input.credential_updated_by ?? null,
        input.status ?? 'active',
        input.created_by ?? null,
        input.created_by ?? null,
        now,
        now,
      ]
    );

    const created = await this.getConnection(id);
    if (!created) {
      throw new Error('Failed to create database connection');
    }
    return created;
  }

  async listConnections(): Promise<AdminDatabaseConnection[]> {
    const rows = await this.adapter.query<AdminDatabaseConnectionEntity>(
      `SELECT * FROM external_database_connections WHERE is_active = 1 ORDER BY name ASC`
    );
    return rows.map(entityToConnection);
  }

  async getConnection(id: string): Promise<AdminDatabaseConnection | null> {
    const row = await this.findById(id);
    return row ? entityToConnection(row) : null;
  }

  async getConnectionWithCredential(
    id: string
  ): Promise<AdminDatabaseConnectionWithCredential | null> {
    const row = await this.findById(id);
    if (!row) {
      return null;
    }
    return {
      ...entityToConnection(row),
      credential_encrypted: row.credential_encrypted,
    };
  }

  async updateConnection(
    id: string,
    input: AdminDatabaseConnectionUpdateInput
  ): Promise<AdminDatabaseConnection | null> {
    const updates: string[] = [];
    const values: unknown[] = [];

    if (input.display_name !== undefined) {
      updates.push('display_name = ?');
      values.push(input.display_name);
    }
    if (input.description !== undefined) {
      updates.push('description = ?');
      values.push(input.description);
    }
    if (input.config !== undefined) {
      updates.push('config_json = ?');
      values.push(JSON.stringify(input.config));
    }
    if (input.status !== undefined) {
      updates.push('status = ?');
      values.push(input.status);
    }
    if (input.updated_by !== undefined) {
      updates.push('updated_by = ?');
      values.push(input.updated_by);
    }

    if (updates.length === 0) {
      return this.getConnection(id);
    }

    updates.push('updated_at = ?');
    values.push(getCurrentTimestamp(), id);

    await this.adapter.execute(
      `UPDATE external_database_connections SET ${updates.join(', ')} WHERE id = ? AND is_active = 1`,
      values
    );
    return this.getConnection(id);
  }

  async updateCredential(
    id: string,
    input: { credential_encrypted: string; key_version: number; updated_by?: string | null }
  ): Promise<AdminDatabaseConnection | null> {
    const now = getCurrentTimestamp();
    await this.adapter.execute(
      `UPDATE external_database_connections
          SET credential_encrypted = ?,
              credential_key_version = ?,
              credential_updated_at = ?,
              credential_updated_by = ?,
              updated_by = ?,
              updated_at = ?
        WHERE id = ? AND is_active = 1`,
      [
        input.credential_encrypted,
        input.key_version,
        now,
        input.updated_by ?? null,
        input.updated_by ?? null,
        now,
        id,
      ]
    );
    return this.getConnection(id);
  }

  async deleteConnection(id: string, updatedBy?: string | null): Promise<boolean> {
    const usageCount = await this.countActiveUsage(id);
    if (usageCount > 0) {
      throw new Error('database_connection_in_use');
    }
    const result = await this.adapter.execute(
      `UPDATE external_database_connections
          SET is_active = 0, updated_by = ?, updated_at = ?
        WHERE id = ? AND is_active = 1`,
      [updatedBy ?? null, getCurrentTimestamp(), id]
    );
    return result.rowsAffected > 0;
  }

  async listUsage(connectionId: string): Promise<AdminDatabaseConnectionUsage[]> {
    const row = await this.adapter.queryOne<{ usages_json?: string | null }>(
      `SELECT usages_json FROM external_database_connections WHERE id = ? LIMIT 1`,
      [connectionId]
    );
    return parseUsagesJson(row?.usages_json)
      .filter(
        (entry) =>
          entry.is_active === undefined || entry.is_active === 1 || entry.is_active === true
      )
      .sort(
        (a, b) =>
          a.purpose.localeCompare(b.purpose) ||
          a.resource_type.localeCompare(b.resource_type) ||
          a.resource_id.localeCompare(b.resource_id)
      )
      .map((entry) => entityToUsage(connectionId, entry));
  }

  async countActiveUsage(connectionId: string): Promise<number> {
    const usages = await this.listUsage(connectionId);
    return usages.length;
  }
}
