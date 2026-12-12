import { generateId, getCurrentTimestamp } from '../base';
import type { DatabaseAdapter } from '../../db/adapter';
import type { TotpAlgorithm } from '../../utils/totp';

export type TotpCredentialStatus = 'pending' | 'active' | 'disabled';

export interface TotpCredential {
  id: string;
  tenant_id: string;
  user_id: string;
  secret_encrypted: string;
  secret_key_version: number;
  label: string | null;
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
  window: number;
  status: TotpCredentialStatus;
  last_used_time_step: number | null;
  created_at: number;
  activated_at: number | null;
  last_used_at: number | null;
}

export interface CreateTotpCredentialInput {
  id?: string;
  user_id: string;
  secret_encrypted: string;
  secret_key_version?: number;
  label?: string | null;
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
  window: number;
  status?: TotpCredentialStatus;
}

export interface TotpBackupCode {
  id: string;
  tenant_id: string;
  user_id: string;
  credential_id: string | null;
  code_hash: string;
  code_prefix: string;
  created_at: number;
  used_at: number | null;
}

export interface CreateTotpBackupCodeInput {
  id?: string;
  user_id: string;
  credential_id?: string | null;
  code_hash: string;
  code_prefix: string;
}

interface StoredBackupCodeEntry {
  id: string;
  code_hash: string;
  code_prefix: string;
  created_at: number;
  used_at: number | null;
}

interface TotpCredentialRow extends TotpCredential {
  backup_codes_json?: string | null;
  version?: number | string | null;
}

const MAX_CAS_ATTEMPTS = 5;

function requireTenantId(tenantId: string, context: string): string {
  const normalized = tenantId.trim();
  if (!normalized) {
    throw new Error(`${context} requires tenantId`);
  }
  return normalized;
}

function normalizeStatus(value: string): TotpCredentialStatus {
  return value === 'active' || value === 'disabled' ? value : 'pending';
}

function normalizeAlgorithm(value: string): TotpAlgorithm {
  return value === 'SHA256' ? 'SHA256' : 'SHA1';
}

export function parseTotpBackupCodesJson(raw: string | null | undefined): StoredBackupCodeEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const entries: StoredBackupCodeEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      if (
        typeof record.id === 'string' &&
        typeof record.code_hash === 'string' &&
        typeof record.code_prefix === 'string'
      ) {
        entries.push({
          id: record.id,
          code_hash: record.code_hash,
          code_prefix: record.code_prefix,
          created_at: Number(record.created_at ?? 0),
          used_at:
            record.used_at === null || record.used_at === undefined ? null : Number(record.used_at),
        });
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export class TotpCredentialRepository {
  protected readonly adapter: DatabaseAdapter;
  protected readonly tenantId: string;

  constructor(adapter: DatabaseAdapter, tenantId: string) {
    this.adapter = adapter;
    this.tenantId = requireTenantId(tenantId, 'TotpCredentialRepository');
  }

  async create(input: CreateTotpCredentialInput): Promise<TotpCredential> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();
    const status = input.status ?? 'pending';
    await this.adapter.execute(
      `INSERT INTO totp_credentials (
        id, tenant_id, user_id, secret_encrypted, secret_key_version, label,
        algorithm, digits, period, "window", status, last_used_time_step,
        backup_codes_json, version, created_at, activated_at, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', 1, ?, NULL, NULL)`,
      [
        id,
        this.tenantId,
        input.user_id,
        input.secret_encrypted,
        input.secret_key_version ?? 1,
        input.label ?? null,
        input.algorithm,
        input.digits,
        input.period,
        input.window,
        status,
        now,
      ]
    );
    return {
      id,
      tenant_id: this.tenantId,
      user_id: input.user_id,
      secret_encrypted: input.secret_encrypted,
      secret_key_version: input.secret_key_version ?? 1,
      label: input.label ?? null,
      algorithm: input.algorithm,
      digits: input.digits,
      period: input.period,
      window: input.window,
      status,
      last_used_time_step: null,
      created_at: now,
      activated_at: null,
      last_used_at: null,
    };
  }

  async findById(id: string): Promise<TotpCredential | null> {
    const row = await this.adapter.queryOne<TotpCredentialRow>(
      'SELECT * FROM totp_credentials WHERE tenant_id = ? AND id = ?',
      [this.tenantId, id]
    );
    return row ? this.rowToCredential(row) : null;
  }

  async findByUserId(userId: string): Promise<TotpCredential[]> {
    const rows = await this.adapter.query<TotpCredentialRow>(
      'SELECT * FROM totp_credentials WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC',
      [this.tenantId, userId]
    );
    return rows.map((row) => this.rowToCredential(row));
  }

  async findActiveByUserId(userId: string): Promise<TotpCredential[]> {
    const rows = await this.adapter.query<TotpCredentialRow>(
      `SELECT * FROM totp_credentials
       WHERE tenant_id = ? AND user_id = ? AND status = 'active'
       ORDER BY created_at DESC`,
      [this.tenantId, userId]
    );
    return rows.map((row) => this.rowToCredential(row));
  }

  async activate(id: string, userId: string, timeStep: number): Promise<TotpCredential | null> {
    const now = getCurrentTimestamp();
    await this.adapter.execute(
      `UPDATE totp_credentials
       SET status = 'active', activated_at = ?, last_used_at = ?, last_used_time_step = ?
       WHERE tenant_id = ? AND id = ? AND user_id = ? AND status = 'pending'`,
      [now, now, timeStep, this.tenantId, id, userId]
    );
    return this.findById(id);
  }

  async markUsed(id: string, userId: string, timeStep: number): Promise<boolean> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      `UPDATE totp_credentials
       SET last_used_at = ?, last_used_time_step = ?
       WHERE tenant_id = ? AND id = ? AND user_id = ? AND status = 'active'
         AND (last_used_time_step IS NULL OR last_used_time_step < ?)`,
      [now, timeStep, this.tenantId, id, userId, timeStep]
    );
    return result.rowsAffected > 0;
  }

  async rename(id: string, userId: string, label: string | null): Promise<TotpCredential | null> {
    await this.adapter.execute(
      'UPDATE totp_credentials SET label = ? WHERE tenant_id = ? AND id = ? AND user_id = ?',
      [label, this.tenantId, id, userId]
    );
    return this.findById(id);
  }

  /**
   * Deletes the credential (and its embedded `backup_codes_json`).
   * With `expectedStatus`, only while the credential still has that status.
   */
  async delete(
    id: string,
    userId: string,
    expectedStatus?: TotpCredential['status']
  ): Promise<boolean> {
    const condition = expectedStatus ? ' AND status = ?' : '';
    const credentialParams = expectedStatus
      ? [this.tenantId, id, userId, expectedStatus]
      : [this.tenantId, id, userId];
    const result = await this.adapter.execute(
      `DELETE FROM totp_credentials WHERE tenant_id = ? AND id = ? AND user_id = ?${condition}`,
      credentialParams
    );
    return result.rowsAffected > 0;
  }

  async deleteByUserId(userId: string): Promise<number> {
    const result = await this.adapter.execute(
      'DELETE FROM totp_credentials WHERE tenant_id = ? AND user_id = ?',
      [this.tenantId, userId]
    );
    return result.rowsAffected;
  }

  async replaceBackupCodes(
    userId: string,
    credentialId: string | null,
    codes: CreateTotpBackupCodeInput[]
  ): Promise<TotpBackupCode[]> {
    const now = getCurrentTimestamp();
    const entries: StoredBackupCodeEntry[] = codes.map((code) => ({
      id: code.id ?? generateId(),
      code_hash: code.code_hash,
      code_prefix: code.code_prefix,
      created_at: now,
      used_at: null,
    }));
    const encoded = JSON.stringify(entries);

    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const rows = await this.adapter.query<TotpCredentialRow>(
        'SELECT * FROM totp_credentials WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC',
        [this.tenantId, userId]
      );
      const target =
        (credentialId ? rows.find((row) => row.id === credentialId) : null) ??
        rows.find((row) => row.status === 'active') ??
        rows[0] ??
        null;
      if (!target) {
        return [];
      }

      const statements = rows.map((row) => {
        const currentVersion = Number(row.version ?? 1);
        const nextJson = row.id === target.id ? encoded : '[]';
        return {
          sql: `UPDATE totp_credentials
                   SET backup_codes_json = ?, version = ?
                 WHERE tenant_id = ? AND id = ? AND user_id = ? AND version = ?`,
          params: [nextJson, currentVersion + 1, this.tenantId, row.id, userId, currentVersion],
        };
      });
      const results = await this.adapter.batch(statements);
      if (results.length === statements.length && results.every((res) => res.rowsAffected === 1)) {
        return entries.map((entry) => ({
          id: entry.id,
          tenant_id: this.tenantId,
          user_id: userId,
          credential_id: target.id,
          code_hash: entry.code_hash,
          code_prefix: entry.code_prefix,
          created_at: entry.created_at,
          used_at: entry.used_at,
        }));
      }
    }
    throw new Error('totp_backup_codes_cas_conflict');
  }

  async listBackupCodes(userId: string): Promise<TotpBackupCode[]> {
    const rows = await this.adapter.query<TotpCredentialRow>(
      'SELECT * FROM totp_credentials WHERE tenant_id = ? AND user_id = ? ORDER BY created_at ASC',
      [this.tenantId, userId]
    );
    const result: TotpBackupCode[] = [];
    for (const row of rows) {
      for (const entry of parseTotpBackupCodesJson(row.backup_codes_json)) {
        result.push({
          id: entry.id,
          tenant_id: this.tenantId,
          user_id: userId,
          credential_id: row.id,
          code_hash: entry.code_hash,
          code_prefix: entry.code_prefix,
          created_at: entry.created_at,
          used_at: entry.used_at,
        });
      }
    }
    result.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
    return result;
  }

  async consumeBackupCode(userId: string, codeHash: string): Promise<TotpBackupCode | null> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const rows = await this.adapter.query<TotpCredentialRow>(
        'SELECT * FROM totp_credentials WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC',
        [this.tenantId, userId]
      );
      let targetRow: TotpCredentialRow | null = null;
      let targetEntries: StoredBackupCodeEntry[] = [];
      let matchedIndex = -1;

      for (const row of rows) {
        const entries = parseTotpBackupCodesJson(row.backup_codes_json);
        const idx = entries.findIndex(
          (entry) => entry.code_hash === codeHash && entry.used_at === null
        );
        if (idx !== -1) {
          targetRow = row;
          targetEntries = entries;
          matchedIndex = idx;
          break;
        }
      }
      if (!targetRow || matchedIndex === -1) {
        return null;
      }

      const now = getCurrentTimestamp();
      const matched = targetEntries[matchedIndex];
      const nextEntries = targetEntries.map((entry, index) =>
        index === matchedIndex ? { ...entry, used_at: now } : entry
      );
      const currentVersion = Number(targetRow.version ?? 1);
      const result = await this.adapter.execute(
        `UPDATE totp_credentials
            SET backup_codes_json = ?, version = ?
          WHERE tenant_id = ? AND id = ? AND user_id = ? AND version = ?`,
        [
          JSON.stringify(nextEntries),
          currentVersion + 1,
          this.tenantId,
          targetRow.id,
          userId,
          currentVersion,
        ]
      );
      if (result.rowsAffected === 1) {
        return {
          id: matched.id,
          tenant_id: this.tenantId,
          user_id: userId,
          credential_id: targetRow.id,
          code_hash: matched.code_hash,
          code_prefix: matched.code_prefix,
          created_at: matched.created_at,
          used_at: now,
        };
      }
    }
    return null;
  }

  private rowToCredential(row: TotpCredentialRow): TotpCredential {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      secret_encrypted: row.secret_encrypted,
      secret_key_version: Number(row.secret_key_version ?? 1),
      label: row.label ?? null,
      algorithm: normalizeAlgorithm(row.algorithm),
      digits: Number(row.digits),
      period: Number(row.period),
      window: Number(row.window),
      status: normalizeStatus(row.status),
      last_used_time_step:
        row.last_used_time_step === null || row.last_used_time_step === undefined
          ? null
          : Number(row.last_used_time_step),
      created_at: Number(row.created_at),
      activated_at:
        row.activated_at === null || row.activated_at === undefined
          ? null
          : Number(row.activated_at),
      last_used_at:
        row.last_used_at === null || row.last_used_at === undefined
          ? null
          : Number(row.last_used_at),
    };
  }
}
