/**
 * Attribute Verification Repository
 *
 * Repository for storing VC verification records.
 * Implements data minimization - raw VCs are NOT stored,
 * only verification results (boolean/enum) are persisted.
 */

import type { DatabaseAdapter } from '../../db/adapter';
import {
  BaseRepository,
  type BaseEntity,
  type FilterCondition,
  type PaginationOptions,
  type PaginationResult,
  generateId,
  getCurrentTimestamp,
} from '../base';

/**
 * Verification result status
 */
export type VerificationResultStatus = 'verified' | 'failed' | 'expired';

/**
 * Attribute Verification entity
 */
export interface AttributeVerification extends BaseEntity {
  tenant_id: string;
  user_id: string | null;
  vp_request_id: string | null;
  issuer_did: string;
  credential_type: string;
  format: string;
  verification_result: VerificationResultStatus;
  holder_binding_verified: boolean;
  issuer_trusted: boolean;
  status_valid: boolean;
  mapped_attribute_ids: string | null; // JSON array
  verified_at: number;
  expires_at: number | null;
  credential_profile_id: string | null;
  credential_profile_version_id: string | null;
  mapping_version_id: string | null;
  mapping_snapshot_hash: string | null;
  policy_version: string | null;
  evidence_fingerprint: string | null;
  status_checked_at: number | null;
  status_fresh_until: number | null;
  revalidate_after: number | null;
  invalidated_at: number | null;
  invalidation_reason: string | null;
}

/**
 * Input for creating an attribute verification
 */
export interface CreateAttributeVerificationInput {
  id?: string;
  tenant_id: string;
  user_id?: string | null;
  vp_request_id?: string | null;
  issuer_did: string;
  credential_type: string;
  format: string;
  verification_result: VerificationResultStatus;
  holder_binding_verified: boolean;
  issuer_trusted: boolean;
  status_valid: boolean;
  mapped_attribute_ids?: string[];
  expires_at?: number | null;
  credential_profile_id?: string | null;
  credential_profile_version_id?: string | null;
  mapping_version_id?: string | null;
  mapping_snapshot_hash?: string | null;
  policy_version?: string | null;
  evidence_fingerprint?: string | null;
  status_checked_at?: number | null;
  status_fresh_until?: number | null;
  revalidate_after?: number | null;
}

/**
 * Filter options for attribute verifications
 */
export interface AttributeVerificationFilterOptions {
  tenant_id?: string;
  user_id?: string;
  vp_request_id?: string;
  verification_result?: VerificationResultStatus;
  issuer_did?: string;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeVerificationRow(row: AttributeVerification): AttributeVerification {
  const raw = row as unknown as Record<string, unknown>;
  return {
    ...row,
    holder_binding_verified:
      raw.holder_binding_verified === true || Number(raw.holder_binding_verified) === 1,
    issuer_trusted: raw.issuer_trusted === true || Number(raw.issuer_trusted) === 1,
    status_valid: raw.status_valid === true || Number(raw.status_valid) === 1,
    verified_at: toNullableNumber(raw.verified_at) ?? 0,
    expires_at: toNullableNumber(raw.expires_at),
    status_checked_at: toNullableNumber(raw.status_checked_at),
    status_fresh_until: toNullableNumber(raw.status_fresh_until),
    revalidate_after: toNullableNumber(raw.revalidate_after),
    invalidated_at: toNullableNumber(raw.invalidated_at),
    created_at: toNullableNumber(raw.created_at) ?? 0,
    updated_at: toNullableNumber(raw.updated_at) ?? 0,
  };
}

/**
 * Attribute Verification Repository
 */
export class AttributeVerificationRepository extends BaseRepository<AttributeVerification> {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, {
      tableName: 'subject_verifications',
      primaryKey: 'id',
      softDelete: false,
      allowedFields: [
        'record_kind',
        'tenant_id',
        'user_id',
        'vp_request_id',
        'issuer_did',
        'credential_type',
        'format',
        'verification_result',
        'holder_binding_verified',
        'issuer_trusted',
        'status_valid',
        'mapped_attribute_ids',
        'verified_at',
        'expires_at',
        'credential_profile_id',
        'credential_profile_version_id',
        'mapping_version_id',
        'mapping_snapshot_hash',
        'policy_version',
        'evidence_fingerprint',
        'status_checked_at',
        'status_fresh_until',
        'revalidate_after',
        'invalidated_at',
        'invalidation_reason',
      ],
    });
  }

  override async findById(id: string): Promise<AttributeVerification | null> {
    const row = await this.adapter.queryOne<AttributeVerification>(
      `SELECT * FROM subject_verifications WHERE id = ? AND record_kind = 'attribute_verification'`,
      [id]
    );
    return row ? normalizeVerificationRow(row) : null;
  }

  override async findAll(
    conditions?: FilterCondition[],
    options?: PaginationOptions
  ): Promise<PaginationResult<AttributeVerification>> {
    const scopedConditions: FilterCondition[] = [
      { field: 'record_kind', operator: 'eq', value: 'attribute_verification' },
      ...(conditions ?? []).filter((cond) => cond.field !== 'record_kind'),
    ];
    const page = await super.findAll(scopedConditions, options);
    return {
      ...page,
      items: page.items.map(normalizeVerificationRow),
    };
  }

  override async delete(id: string): Promise<boolean> {
    const result = await this.adapter.execute(
      `DELETE FROM subject_verifications WHERE id = ? AND record_kind = 'attribute_verification'`,
      [id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Create a new attribute verification record
   */
  async createVerification(
    input: CreateAttributeVerificationInput
  ): Promise<AttributeVerification> {
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();

    const verification: AttributeVerification = {
      id,
      tenant_id: input.tenant_id,
      user_id: input.user_id ?? null,
      vp_request_id: input.vp_request_id ?? null,
      issuer_did: input.issuer_did,
      credential_type: input.credential_type,
      format: input.format,
      verification_result: input.verification_result,
      holder_binding_verified: input.holder_binding_verified,
      issuer_trusted: input.issuer_trusted,
      status_valid: input.status_valid,
      mapped_attribute_ids: input.mapped_attribute_ids
        ? JSON.stringify(input.mapped_attribute_ids)
        : null,
      verified_at: now,
      expires_at: input.expires_at ?? null,
      credential_profile_id: input.credential_profile_id ?? null,
      credential_profile_version_id: input.credential_profile_version_id ?? null,
      mapping_version_id: input.mapping_version_id ?? null,
      mapping_snapshot_hash: input.mapping_snapshot_hash ?? null,
      policy_version: input.policy_version ?? null,
      evidence_fingerprint: input.evidence_fingerprint ?? null,
      status_checked_at: input.status_checked_at ?? null,
      status_fresh_until: input.status_fresh_until ?? null,
      revalidate_after: input.revalidate_after ?? null,
      invalidated_at: null,
      invalidation_reason: null,
      created_at: now,
      updated_at: now,
    };

    const sql = `
      INSERT INTO subject_verifications (
        id, record_kind, tenant_id, user_id, vp_request_id, issuer_did, credential_type,
        format, verification_result, holder_binding_verified, issuer_trusted,
        status_valid, mapped_attribute_ids, verified_at, expires_at,
        credential_profile_id, credential_profile_version_id, mapping_version_id,
        mapping_snapshot_hash, policy_version, evidence_fingerprint, status_checked_at,
        status_fresh_until, revalidate_after, invalidated_at, invalidation_reason,
        created_at, updated_at
      ) VALUES (?, 'attribute_verification', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    await this.adapter.execute(sql, [
      verification.id,
      verification.tenant_id,
      verification.user_id,
      verification.vp_request_id,
      verification.issuer_did,
      verification.credential_type,
      verification.format,
      verification.verification_result,
      verification.holder_binding_verified ? 1 : 0,
      verification.issuer_trusted ? 1 : 0,
      verification.status_valid ? 1 : 0,
      verification.mapped_attribute_ids,
      String(verification.verified_at),
      verification.expires_at === null ? null : String(verification.expires_at),
      verification.credential_profile_id,
      verification.credential_profile_version_id,
      verification.mapping_version_id,
      verification.mapping_snapshot_hash,
      verification.policy_version,
      verification.evidence_fingerprint,
      verification.status_checked_at,
      verification.status_fresh_until,
      verification.revalidate_after,
      verification.invalidated_at,
      verification.invalidation_reason,
      verification.created_at,
      verification.updated_at,
    ]);

    return verification;
  }

  async invalidateVerification(
    tenantId: string,
    verificationId: string,
    reason: string
  ): Promise<boolean> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      `UPDATE subject_verifications
          SET invalidated_at = ?, invalidation_reason = ?, status_valid = 0, updated_at = ?
        WHERE tenant_id = ? AND record_kind = 'attribute_verification' AND id = ? AND invalidated_at IS NULL`,
      [now, reason.slice(0, 200), now, tenantId, verificationId]
    );
    return result.rowsAffected > 0;
  }

  async invalidateStaleForUser(tenantId: string, userId: string, now: number): Promise<number> {
    const result = await this.adapter.execute(
      `UPDATE subject_verifications
          SET invalidated_at = ?, invalidation_reason = 'evidence_stale',
              status_valid = 0, updated_at = ?
        WHERE tenant_id = ? AND record_kind = 'attribute_verification' AND user_id = ? AND invalidated_at IS NULL
          AND (verification_result <> 'verified' OR holder_binding_verified <> 1
            OR issuer_trusted <> 1 OR status_valid <> 1
            OR (expires_at IS NOT NULL AND (CASE WHEN expires_at <> '' THEN CAST(expires_at AS BIGINT) ELSE NULL END) <= ?)
            OR (revalidate_after IS NOT NULL AND revalidate_after <= ?)
            OR (status_fresh_until IS NOT NULL AND status_fresh_until <= ?))`,
      [now, now, tenantId, userId, now, now, now]
    );
    return result.rowsAffected;
  }

  async invalidateUntrustedForUser(tenantId: string, userId: string, now: number): Promise<number> {
    const result = await this.adapter.execute(
      `UPDATE subject_verifications
          SET invalidated_at = ?, invalidation_reason = 'issuer_trust_changed',
              issuer_trusted = 0, updated_at = ?
        WHERE tenant_id = ? AND record_kind = 'attribute_verification' AND user_id = ? AND invalidated_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM trusted_issuers ti
             WHERE ti.tenant_id = subject_verifications.tenant_id
               AND ti.issuer_did = subject_verifications.issuer_did
               AND ti.status = 'active'
          )`,
      [now, now, tenantId, userId]
    );
    return result.rowsAffected;
  }

  /**
   * Find verifications by user
   */
  async findByUser(
    tenantId: string,
    userId: string,
    options?: PaginationOptions
  ): Promise<PaginationResult<AttributeVerification>> {
    return this.findAll(
      [
        { field: 'tenant_id', operator: 'eq', value: tenantId },
        { field: 'user_id', operator: 'eq', value: userId },
      ],
      options
    );
  }

  /**
   * Find verification by VP request ID
   */
  async findByVPRequestId(
    tenantId: string,
    vpRequestId: string
  ): Promise<AttributeVerification | null> {
    const row = await this.adapter.queryOne<AttributeVerification>(
      `SELECT * FROM subject_verifications
        WHERE tenant_id = ? AND record_kind = 'attribute_verification' AND vp_request_id = ?`,
      [tenantId, vpRequestId]
    );
    return row ? normalizeVerificationRow(row) : null;
  }

  /**
   * Link verification to a user (called after user login association)
   */
  async linkToUser(tenantId: string, verificationId: string, userId: string): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE subject_verifications
          SET user_id = ?, updated_at = ?
        WHERE tenant_id = ? AND record_kind = 'attribute_verification' AND id = ?`,
      [userId, getCurrentTimestamp(), tenantId, verificationId]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Update mapped attribute IDs
   */
  async updateMappedAttributeIds(
    tenantId: string,
    verificationId: string,
    attributeIds: string[]
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE subject_verifications
          SET mapped_attribute_ids = ?, updated_at = ?
        WHERE tenant_id = ? AND record_kind = 'attribute_verification' AND id = ?`,
      [JSON.stringify(attributeIds), getCurrentTimestamp(), tenantId, verificationId]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Search verifications with filters
   */
  async searchVerifications(
    filters: AttributeVerificationFilterOptions,
    options?: PaginationOptions
  ): Promise<PaginationResult<AttributeVerification>> {
    const conditions: FilterCondition[] = [];

    if (filters.tenant_id) {
      conditions.push({ field: 'tenant_id', operator: 'eq', value: filters.tenant_id });
    }
    if (filters.user_id) {
      conditions.push({ field: 'user_id', operator: 'eq', value: filters.user_id });
    }
    if (filters.vp_request_id) {
      conditions.push({ field: 'vp_request_id', operator: 'eq', value: filters.vp_request_id });
    }
    if (filters.verification_result) {
      conditions.push({
        field: 'verification_result',
        operator: 'eq',
        value: filters.verification_result,
      });
    }
    if (filters.issuer_did) {
      conditions.push({ field: 'issuer_did', operator: 'eq', value: filters.issuer_did });
    }

    return this.findAll(conditions, options);
  }

  /**
   * Get verification statistics for a tenant
   */
  async getStats(tenantId: string): Promise<{
    total: number;
    verified: number;
    failed: number;
    expired: number;
  }> {
    const results = await this.adapter.query<{
      verification_result: string;
      count: number | string;
    }>(
      `SELECT verification_result, COUNT(*) as count
       FROM subject_verifications
       WHERE tenant_id = ? AND record_kind = 'attribute_verification'
       GROUP BY verification_result`,
      [tenantId]
    );

    const stats = { total: 0, verified: 0, failed: 0, expired: 0 };
    for (const row of results) {
      const count = Number(row.count);
      stats.total += count;
      if (row.verification_result === 'verified') stats.verified = count;
      else if (row.verification_result === 'failed') stats.failed = count;
      else if (row.verification_result === 'expired') stats.expired = count;
    }
    return stats;
  }

  /**
   * Delete all verifications for a user (account deletion)
   */
  async deleteAllForUser(tenantId: string, userId: string): Promise<number> {
    const result = await this.adapter.execute(
      `DELETE FROM subject_verifications
        WHERE tenant_id = ? AND record_kind = 'attribute_verification' AND user_id = ?`,
      [tenantId, userId]
    );
    return result.rowsAffected;
  }

  /**
   * Parse mapped attribute IDs JSON
   */
  parseMappedAttributeIds(verification: AttributeVerification): string[] {
    if (!verification.mapped_attribute_ids) {
      return [];
    }
    try {
      return JSON.parse(verification.mapped_attribute_ids) as string[];
    } catch {
      return [];
    }
  }
}
