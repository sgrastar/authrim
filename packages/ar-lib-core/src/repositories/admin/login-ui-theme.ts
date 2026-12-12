/**
 * Login UI Theme Repository
 *
 * Saved Login UI themes of a tenant: named sets of appearance settings (see LOGIN_UI_THEME_KEYS)
 * that an admin keeps, edits and applies. A theme only holds values; what the Login UI shows is
 * the tenant's login-ui settings document, which "apply" writes.
 *
 * Every read and write is keyed by the tenant, so another tenant's theme is never found. Names are
 * unique per tenant ignoring case (name_key); a tenant holds at most LOGIN_UI_THEME_LIMIT themes,
 * checked by the INSERT itself so that two requests cannot both take the last place.
 */

import type { DatabaseAdapter } from '../../db/adapter';
import { generateId, getCurrentTimestamp } from '../base';

/** Most themes one tenant may keep. */
export const LOGIN_UI_THEME_LIMIT = 50;

export interface LoginUITheme {
  id: string;
  name: string;
  values: Record<string, unknown>;
  version: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

/** A theme as the list shows it: its look's template and palette, not all of its values. */
export interface LoginUIThemeSummary {
  id: string;
  name: string;
  template: string | null;
  palette: string | null;
  version: number;
  updated_at: number;
}

export interface LoginUIThemeInput {
  name: string;
  values: Record<string, unknown>;
}

export type LoginUIThemeCreateResult =
  | { status: 'created'; theme: LoginUITheme }
  | { status: 'name_taken' }
  | { status: 'limit_reached' };

export type LoginUIThemeUpdateResult =
  | { status: 'updated'; theme: LoginUITheme }
  | { status: 'not_found' }
  | { status: 'name_taken' }
  | { status: 'conflict'; currentVersion: number };

/** The key names are compared by: trimmed, lower-cased. */
export function loginUIThemeNameKey(name: string): string {
  return name.trim().toLowerCase();
}

function isUniqueViolation(error: unknown): boolean {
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
}

function parseValues(raw: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // The column is CHECKed as JSON; an unreadable value reads as an empty theme.
  }
  return {};
}

function toTheme(row: Record<string, unknown>): LoginUITheme {
  return {
    id: String(row.id),
    name: String(row.name),
    values: parseValues(row.document_json),
    version: Number(row.revision),
    created_by: typeof row.created_by === 'string' ? row.created_by : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

export class LoginUIThemeRepository {
  constructor(private readonly adapter: DatabaseAdapter) {}

  /** The tenant's themes, last updated first, with summary fields extracted from document_json. */
  async list(tenantId: string): Promise<LoginUIThemeSummary[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT id, name, revision, updated_at, document_json
         FROM settings_documents
        WHERE doc_kind = 'login_ui_theme' AND scope_kind = 'tenant' AND tenant_id = ?
        ORDER BY updated_at DESC, id ASC LIMIT ?`,
      [tenantId, LOGIN_UI_THEME_LIMIT]
    );
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    return rows.map((row) => {
      const values = parseValues(row.document_json);
      return {
        id: String(row.id),
        name: String(row.name),
        template: text(values['login-ui.template']),
        palette: text(values['login-ui.palette']),
        version: Number(row.revision),
        updated_at: Number(row.updated_at),
      };
    });
  }

  async find(tenantId: string, id: string): Promise<LoginUITheme | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      `SELECT * FROM settings_documents
        WHERE doc_kind = 'login_ui_theme' AND scope_kind = 'tenant' AND tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? toTheme(row) : null;
  }

  async create(
    tenantId: string,
    input: LoginUIThemeInput,
    createdBy: string | null,
    now: number = getCurrentTimestamp()
  ): Promise<LoginUIThemeCreateResult> {
    const id = generateId();
    const key = loginUIThemeNameKey(input.name);
    try {
      const result = await this.adapter.execute(
        `INSERT INTO settings_documents (
           id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
           name, name_key, base_profile_id, document_json, revision,
           created_by, created_at, updated_at
         )
         SELECT ?, 'login_ui_theme', 'tenant', ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?
          WHERE (
            SELECT COUNT(*) FROM settings_documents
             WHERE doc_kind = 'login_ui_theme' AND scope_kind = 'tenant' AND tenant_id = ?
          ) < ?`,
        [
          id,
          tenantId,
          tenantId,
          key,
          input.name,
          key,
          JSON.stringify(input.values),
          createdBy,
          now,
          now,
          tenantId,
          LOGIN_UI_THEME_LIMIT,
        ]
      );
      if (result.rowsAffected === 0) return { status: 'limit_reached' };
    } catch (error) {
      if (isUniqueViolation(error)) return { status: 'name_taken' };
      throw error;
    }
    const theme = await this.find(tenantId, id);
    if (!theme) throw new Error('login_ui_theme_missing_after_insert');
    return { status: 'created', theme };
  }

  /** Replace a theme's name and values when its version is still `expectedVersion`. */
  async update(
    tenantId: string,
    id: string,
    input: LoginUIThemeInput,
    expectedVersion: number,
    now: number = getCurrentTimestamp()
  ): Promise<LoginUIThemeUpdateResult> {
    const key = loginUIThemeNameKey(input.name);
    try {
      const result = await this.adapter.execute(
        `UPDATE settings_documents
            SET category_or_key = ?, name = ?, name_key = ?, document_json = ?,
                revision = revision + 1, updated_at = ?
          WHERE doc_kind = 'login_ui_theme'
            AND scope_kind = 'tenant'
            AND tenant_id = ?
            AND id = ?
            AND revision = ?`,
        [key, input.name, key, JSON.stringify(input.values), now, tenantId, id, expectedVersion]
      );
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
    // Answered with what this update wrote: a later update, saved between the two statements,
    // must not be taken for it (its version would let this caller overwrite it unseen).
    const theme = await this.find(tenantId, id);
    if (!theme) return { status: 'not_found' };
    return {
      status: 'updated',
      theme: {
        ...theme,
        name: input.name,
        values: input.values,
        version: expectedVersion + 1,
        updated_at: now,
      },
    };
  }

  async delete(tenantId: string, id: string): Promise<boolean> {
    const result = await this.adapter.execute(
      `DELETE FROM settings_documents
        WHERE doc_kind = 'login_ui_theme' AND scope_kind = 'tenant' AND tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return result.rowsAffected > 0;
  }
}
