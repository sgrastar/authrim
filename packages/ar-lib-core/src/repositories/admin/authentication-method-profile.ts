import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { generateId, getCurrentTimestamp } from '../base';

export const AUTHENTICATION_METHOD_PROFILE_LIMIT = 50;

export interface AuthenticationMethodProfile {
  id: string;
  name: string;
  values: Record<string, unknown>;
  version: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface AuthenticationMethodProfileInput {
  name: string;
  values: Record<string, unknown>;
}

export type AuthenticationMethodProfileCreateResult =
  | { status: 'created'; profile: AuthenticationMethodProfile }
  | { status: 'name_taken' }
  | { status: 'limit_reached' };

export type AuthenticationMethodProfileUpdateResult =
  | { status: 'updated'; profile: AuthenticationMethodProfile }
  | { status: 'not_found' }
  | { status: 'name_taken' }
  | { status: 'conflict'; currentVersion: number };

export type NamedProfileDocKind = 'authentication_method_profile' | 'session_profile';

const nameKey = (name: string) => name.trim().toLowerCase();
const isUniqueViolation = (error: unknown) => {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  ) {
    return true;
  }
  return (
    error instanceof Error &&
    /UNIQUE constraint|duplicate key value violates unique constraint/i.test(error.message)
  );
};

function fromRow(row: Record<string, unknown>): AuthenticationMethodProfile {
  return {
    id: String(row.id),
    name: String(row.name),
    values: JSON.parse(String(row.document_json)) as Record<string, unknown>,
    version: Number(row.revision),
    created_by: typeof row.created_by === 'string' ? row.created_by : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

/**
 * Named profiles of a tenant kept in `settings_documents` (`scope_kind = 'tenant'`,
 * `doc_kind IN ('authentication_method_profile', 'session_profile')`).
 *
 * The same table holds the tenant's changes to the platform's profiles (a row with
 * `base_profile_id`). Those are never profiles of the tenant: `list`, `find`, `update`, `delete`
 * and the limit only ever see the tenant's own rows (no base), and an override is reached through
 * its platform profile's id alone (`findOverride` …), so its own id cannot be named to get round
 * the platform's switches or lock.
 */
export class NamedProfileRepository {
  constructor(
    private readonly adapter: DatabaseAdapter,
    private readonly docKind: NamedProfileDocKind
  ) {}

  async list(tenantId: string): Promise<AuthenticationMethodProfile[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT * FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ? AND base_profile_id IS NULL
        ORDER BY updated_at DESC, id ASC LIMIT ?`,
      [this.docKind, tenantId, AUTHENTICATION_METHOD_PROFILE_LIMIT]
    );
    return rows.map(fromRow);
  }

  async find(tenantId: string, id: string): Promise<AuthenticationMethodProfile | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      `SELECT * FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ? AND id = ?
          AND base_profile_id IS NULL`,
      [this.docKind, tenantId, id]
    );
    return row ? fromRow(row) : null;
  }

  async create(
    tenantId: string,
    input: AuthenticationMethodProfileInput,
    createdBy: string | null,
    now: number = getCurrentTimestamp()
  ): Promise<AuthenticationMethodProfileCreateResult> {
    const id = generateId();
    const statement = this.createStatement(tenantId, id, input, createdBy, now);
    try {
      const result = await this.adapter.execute(statement.sql, statement.params);
      if (result.rowsAffected === 0) return { status: 'limit_reached' };
    } catch (error) {
      if (isUniqueViolation(error)) return { status: 'name_taken' };
      throw error;
    }
    const profile = await this.find(tenantId, id);
    if (!profile) throw new Error(`${this.docKind}_row_missing_after_insert`);
    return { status: 'created', profile };
  }

  async update(
    tenantId: string,
    id: string,
    input: AuthenticationMethodProfileInput,
    expectedVersion: number,
    now: number = getCurrentTimestamp()
  ): Promise<AuthenticationMethodProfileUpdateResult> {
    const statement = this.updateStatement(tenantId, id, input, expectedVersion, now);
    try {
      const result = await this.adapter.execute(statement.sql, statement.params);
      if (result.rowsAffected === 0) {
        const current = await this.find(tenantId, id);
        return current
          ? { status: 'conflict', currentVersion: current.version }
          : { status: 'not_found' };
      }
    } catch (error) {
      if (isUniqueViolation(error)) return { status: 'name_taken' };
      throw error;
    }
    const profile = await this.find(tenantId, id);
    if (!profile) return { status: 'not_found' };
    return {
      status: 'updated',
      profile: {
        ...profile,
        name: input.name,
        values: input.values,
        version: expectedVersion + 1,
        updated_at: now,
      },
    };
  }

  async delete(tenantId: string, id: string): Promise<boolean> {
    const statement = this.deleteStatement(tenantId, id);
    const result = await this.adapter.execute(statement.sql, statement.params);
    return result.rowsAffected > 0;
  }

  /** The tenant's change to a platform profile (a full copy made then), or null. */
  async findOverride(tenantId: string, baseId: string): Promise<ProfileOverride | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      `SELECT * FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ? AND base_profile_id = ?`,
      [this.docKind, tenantId, baseId]
    );
    return row ? overrideFromRow(row) : null;
  }

  /** The platform profiles a tenant has changed, by platform id. */
  async listOverrides(tenantId: string): Promise<ProfileOverride[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT * FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ?
          AND base_profile_id IS NOT NULL
        ORDER BY updated_at DESC, id ASC`,
      [this.docKind, tenantId]
    );
    return rows.map(overrideFromRow);
  }

  /**
   * Makes or changes the tenant's copy of a platform profile. `expectedVersion` is the copy's
   * version (null: there is none yet); a copy made or changed meanwhile is a conflict. The name is
   * the platform profile's (overrides are not named apart, and do not count toward the limit).
   */
  async saveOverride(
    tenantId: string,
    base: { id: string; name: string; version: number },
    values: Record<string, unknown>,
    expectedVersion: number | null,
    actor: string | null,
    now: number = getCurrentTimestamp()
  ): Promise<OverrideSaveResult> {
    const statement =
      expectedVersion === null
        ? this.createOverrideStatement(tenantId, generateId(), base, values, actor, now)
        : this.updateOverrideStatement(tenantId, base, values, expectedVersion, now);
    if (expectedVersion === null) {
      try {
        await this.adapter.execute(statement.sql, statement.params);
      } catch (error) {
        if (isUniqueViolation(error)) {
          const current = await this.findOverride(tenantId, base.id);
          return { status: 'conflict', currentVersion: current?.version ?? null };
        }
        throw error;
      }
    } else {
      const result = await this.adapter.execute(statement.sql, statement.params);
      if (result.rowsAffected === 0) {
        const current = await this.findOverride(tenantId, base.id);
        return { status: 'conflict', currentVersion: current?.version ?? null };
      }
    }
    const saved = await this.findOverride(tenantId, base.id);
    if (!saved) throw new Error(`${this.docKind}_override_missing_after_save`);
    return { status: 'saved', override: saved };
  }

  /** Removes the tenant's copy (the platform profile applies again). False when there was none. */
  async deleteOverride(tenantId: string, baseId: string): Promise<boolean> {
    const statement = this.deleteOverrideStatement(tenantId, baseId);
    const result = await this.adapter.execute(statement.sql, statement.params);
    return result.rowsAffected > 0;
  }

  // The changes above as statements, for a caller that commits one with other rows in a batch of
  // its own. A statement that does not apply (the limit is reached, the row is gone or has moved
  // on) writes no row; a name or copy that is already there breaks a unique index. The caller
  // decides what either means (`createRefusal`, `find`, `findIdByName`, `findOverride`).

  /** `create` as a statement: writes the profile `id`, or no row once the limit is reached. */
  createStatement(
    tenantId: string,
    id: string,
    input: AuthenticationMethodProfileInput,
    createdBy: string | null,
    now: number
  ): PreparedStatement {
    const key = nameKey(input.name);
    return {
      sql: `INSERT INTO settings_documents (
           id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
           name, name_key, base_profile_id, document_json, revision, status,
           created_by, created_at, updated_at
         )
         SELECT ?, ?, 'tenant', ?, ?, ?, ?, ?, NULL, ?, 1, 'active', ?, ?, ?
          WHERE (
            SELECT COUNT(*) FROM settings_documents
             WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ?
               AND base_profile_id IS NULL
          ) < ?`,
      params: [
        id,
        this.docKind,
        tenantId,
        tenantId,
        `named:${key}`,
        input.name,
        key,
        JSON.stringify(input.values),
        createdBy,
        now,
        now,
        this.docKind,
        tenantId,
        AUTHENTICATION_METHOD_PROFILE_LIMIT,
      ],
    };
  }

  /** `update` as a statement: writes no row unless the profile is at `expectedVersion`. */
  updateStatement(
    tenantId: string,
    id: string,
    input: AuthenticationMethodProfileInput,
    expectedVersion: number,
    now: number
  ): PreparedStatement {
    const key = nameKey(input.name);
    return {
      sql: `UPDATE settings_documents
            SET category_or_key = ?, name = ?, name_key = ?, document_json = ?,
                revision = revision + 1, updated_at = ?
          WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ? AND id = ?
            AND revision = ? AND base_profile_id IS NULL`,
      params: [
        `named:${key}`,
        input.name,
        key,
        JSON.stringify(input.values),
        now,
        this.docKind,
        tenantId,
        id,
        expectedVersion,
      ],
    };
  }

  /** `delete` as a statement. */
  deleteStatement(tenantId: string, id: string): PreparedStatement {
    return {
      sql: `DELETE FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ? AND id = ?
          AND base_profile_id IS NULL`,
      params: [this.docKind, tenantId, id],
    };
  }

  /** `saveOverride` with no expected version, as a statement: the tenant's first copy, `id`. */
  createOverrideStatement(
    tenantId: string,
    id: string,
    base: { id: string; name: string; version: number },
    values: Record<string, unknown>,
    actor: string | null,
    now: number
  ): PreparedStatement {
    return {
      sql: `INSERT INTO settings_documents (
             id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
             name, name_key, base_profile_id, base_version, document_json,
             revision, status, created_by, created_at, updated_at
           )
           VALUES (?, ?, 'tenant', ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?)`,
      params: [
        id,
        this.docKind,
        tenantId,
        tenantId,
        `override:${base.id}`,
        base.name,
        nameKey(base.name),
        base.id,
        base.version,
        JSON.stringify(values),
        actor,
        now,
        now,
      ],
    };
  }

  /** `saveOverride` of a copy at `expectedVersion`, as a statement. */
  updateOverrideStatement(
    tenantId: string,
    base: { id: string; name: string },
    values: Record<string, unknown>,
    expectedVersion: number,
    now: number,
    /** The copy's own id: one removed and made again in between is then not written over. */
    id?: string
  ): PreparedStatement {
    return {
      sql: `UPDATE settings_documents
            SET document_json = ?, name = ?, name_key = ?, revision = revision + 1, updated_at = ?
          WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ?
            AND base_profile_id = ? AND revision = ?${id === undefined ? '' : ' AND id = ?'}`,
      params: [
        JSON.stringify(values),
        base.name,
        nameKey(base.name),
        now,
        this.docKind,
        tenantId,
        base.id,
        expectedVersion,
        ...(id === undefined ? [] : [id]),
      ],
    };
  }

  /** `deleteOverride` as a statement. */
  deleteOverrideStatement(tenantId: string, baseId: string): PreparedStatement {
    return {
      sql: `DELETE FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ? AND base_profile_id = ?`,
      params: [this.docKind, tenantId, baseId],
    };
  }

  /** The id of the tenant's own profile of that name, or null. */
  async findIdByName(tenantId: string, name: string): Promise<string | null> {
    const row = await this.adapter.queryOne<{ id: string }>(
      `SELECT id FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ? AND name_key = ?
          AND base_profile_id IS NULL`,
      [this.docKind, tenantId, nameKey(name)]
    );
    return row ? String(row.id) : null;
  }

  /** Why a new profile of that name cannot be made now, in the order `create` answers; else null. */
  async createRefusal(
    tenantId: string,
    name: string
  ): Promise<'limit_reached' | 'name_taken' | null> {
    const row = await this.adapter.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND tenant_id = ?
          AND base_profile_id IS NULL`,
      [this.docKind, tenantId]
    );
    if (Number(row?.count ?? 0) >= AUTHENTICATION_METHOD_PROFILE_LIMIT) return 'limit_reached';
    return (await this.findIdByName(tenantId, name)) === null ? null : 'name_taken';
  }

  /** How many tenants have changed a platform profile (for what turning a switch off affects). */
  async countOverridingTenants(baseId: string): Promise<number> {
    const row = await this.adapter.queryOne<{ count: number }>(
      `SELECT COUNT(DISTINCT tenant_id) AS count
         FROM settings_documents
        WHERE doc_kind = ? AND scope_kind = 'tenant' AND base_profile_id = ?`,
      [this.docKind, baseId]
    );
    return Number(row?.count ?? 0);
  }
}

/** A tenant's change to a platform profile: a full copy of its values, made from `baseVersion`. */
export interface ProfileOverride {
  id: string;
  baseProfileId: string;
  baseVersion: number;
  values: Record<string, unknown>;
  version: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export type OverrideSaveResult =
  | { status: 'saved'; override: ProfileOverride }
  | { status: 'conflict'; currentVersion: number | null };

function overrideFromRow(row: Record<string, unknown>): ProfileOverride {
  return {
    id: String(row.id),
    baseProfileId: String(row.base_profile_id),
    baseVersion: Number(row.base_version ?? 0),
    values: JSON.parse(String(row.document_json)) as Record<string, unknown>,
    version: Number(row.revision),
    created_by: typeof row.created_by === 'string' ? row.created_by : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

export class AuthenticationMethodProfileRepository extends NamedProfileRepository {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, 'authentication_method_profile');
  }
}

/** Session profiles: how long a session lasts and whether single sign-on is on, by name. */
export class SessionProfileRepository extends NamedProfileRepository {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, 'session_profile');
  }
}
