/**
 * Issued Credential Repository
 *
 * Repository for tracking credentials issued by Authrim.
 * Note: Raw credential content is NOT stored - only metadata.
 */

import type { DatabaseAdapter } from '../../db/adapter';
import {
  BaseRepository,
  type BaseEntity,
  type PaginationOptions,
  type PaginationResult,
  generateId,
  getCurrentTimestamp,
} from '../base';

/**
 * Credential status
 *
 * `pending`: recorded before signing (issuance state machine); never presented as valid. It only
 * ever moves to `active` through `updateStatusIfCurrent`, or to `revoked`.
 */
export type CredentialStatus = 'pending' | 'active' | 'revoked' | 'suspended' | 'deferred';

/**
 * How a credential was issued. NULL on rows written before core migration 010 (legacy: the path
 * cannot be told). `end_user_haip` rows always carry the wallet, claims and policy fields below.
 */
export type CredentialIssuanceMode = 'pre_authorized' | 'admin_haip' | 'end_user_haip';

/** The issuance description stored with a credential (core migration 010). */
export interface CredentialIssuanceRecord {
  credentialConfigurationId: string;
  issuanceMode: CredentialIssuanceMode;
  walletClientId?: string | null;
  walletInstanceKeyThumbprint?: string | null;
  walletLabel?: string | null;
  /** Names of the claims the credential carries */
  includedClaims?: readonly string[] | null;
  /** Keyed digest of the included claims and the key generation it was made with */
  claimsDigest?: string | null;
  claimsDigestKeyGeneration?: number | null;
  /** Revision of the issuance setting the decision was made under */
  policyRevision?: number | null;
  consentId?: string | null;
  /** Account lifecycle version at issuance (orders the credential against suspensions) */
  accountLifecycleVersion?: number | null;
  /** Epoch seconds at which eligibility must be evaluated again (e.g. a role assignment expires) */
  reevaluateAt?: number | null;
}

/** The issuance columns of `issued_credentials`, in the order of `credentialIssuanceRecordValues`. */
export const ISSUANCE_RECORD_COLUMNS = [
  'credential_configuration_id',
  'issuance_mode',
  'wallet_client_id',
  'wallet_instance_key_thumbprint',
  'wallet_label',
  'included_claims',
  'claims_digest',
  'claims_digest_key_generation',
  'policy_revision',
  'consent_id',
  'account_lifecycle_version',
  'reevaluate_at',
] as const;

/** Fields `end_user_haip` rows must have (mirrors the CHECK of core migration 010). */
const END_USER_HAIP_REQUIRED: readonly (keyof CredentialIssuanceRecord)[] = [
  'walletClientId',
  'walletInstanceKeyThumbprint',
  'includedClaims',
  'claimsDigest',
  'claimsDigestKeyGeneration',
  'policyRevision',
  'consentId',
];

/** Throws when an `end_user_haip` record lacks a field the database would refuse it without. */
export function assertCredentialIssuanceRecord(record: CredentialIssuanceRecord): void {
  if (!record.credentialConfigurationId) throw new Error('credential_issuance_record_invalid');
  if (record.issuanceMode !== 'end_user_haip') return;
  for (const field of END_USER_HAIP_REQUIRED) {
    const value = record[field];
    if (value === undefined || value === null || value === '') {
      throw new Error('credential_issuance_record_invalid');
    }
  }
}

/** Column values for an issuance record, in `ISSUANCE_RECORD_COLUMNS` order. */
export function credentialIssuanceRecordValues(
  record: CredentialIssuanceRecord | undefined
): (string | number | null)[] {
  if (!record) return ISSUANCE_RECORD_COLUMNS.map(() => null);
  assertCredentialIssuanceRecord(record);
  return [
    record.credentialConfigurationId,
    record.issuanceMode,
    record.walletClientId ?? null,
    record.walletInstanceKeyThumbprint ?? null,
    record.walletLabel ?? null,
    record.includedClaims ? JSON.stringify(record.includedClaims) : null,
    record.claimsDigest ?? null,
    record.claimsDigestKeyGeneration ?? null,
    record.policyRevision ?? null,
    record.consentId ?? null,
    record.accountLifecycleVersion ?? null,
    record.reevaluateAt ?? null,
  ];
}

/**
 * Issued Credential entity
 */
export interface IssuedCredential extends BaseEntity {
  internal_id: string;
  tenant_id: string;
  user_id: string;
  credential_type: string;
  format: string;
  claims: string; // JSON - metadata only, not raw claims
  status: CredentialStatus;
  status_list_id: string | null;
  status_list_internal_id: string | null;
  status_list_index: number | null;
  holder_binding: string | null; // JSON - holder public key
  expires_at: number | null;
  /** Issuance description (core migration 010); NULL on legacy rows */
  credential_configuration_id?: string | null;
  issuance_mode?: CredentialIssuanceMode | null;
  wallet_client_id?: string | null;
  wallet_instance_key_thumbprint?: string | null;
  wallet_label?: string | null;
  /** JSON array of claim names */
  included_claims?: string | null;
  claims_digest?: string | null;
  claims_digest_key_generation?: number | null;
  policy_revision?: number | null;
  consent_id?: string | null;
  account_lifecycle_version?: number | null;
  reevaluate_at?: number | null;
}

/**
 * Input for creating an issued credential record
 */
export interface CreateIssuedCredentialInput {
  id?: string;
  internal_id?: string;
  tenant_id: string;
  user_id: string;
  credential_type: string;
  format: string;
  claims?: Record<string, unknown>;
  status?: CredentialStatus;
  status_list_id?: string | null;
  status_list_internal_id?: string | null;
  status_list_index?: number | null;
  holder_binding?: object | null;
  expires_at?: number | null;
}

/**
 * Input for updating an issued credential
 */
export interface UpdateIssuedCredentialInput {
  status?: CredentialStatus;
  claims?: Record<string, unknown>;
}

/**
 * Filter options for issued credentials
 */
export interface IssuedCredentialFilterOptions {
  tenant_id?: string;
  user_id?: string;
  credential_type?: string;
  status?: CredentialStatus;
}

/**
 * Issued Credential Repository
 */
/** An end-user credential as the revocation worker needs it (policy re-evaluation) */
export interface EndUserCredentialReview {
  /** issued_credentials.public_id */
  id: string;
  userId: string;
  status: CredentialStatus;
  policyRevision: number | null;
  /** Parsed `included_claims`; null when absent or not a JSON array of strings */
  includedClaims: string[] | null;
  claimsDigest: string | null;
  claimsDigestKeyGeneration: number | null;
  accountLifecycleVersion: number | null;
  /** Epoch seconds */
  reevaluateAt: number | null;
}

/** An end-user credential as its holder sees it (account API): no digest, key or claim values. */
export interface EndUserHolderCredentialRow {
  /** issued_credentials.public_id */
  id: string;
  status: CredentialStatus;
  walletLabel: string | null;
  /** Names only; null when the record has none usable. */
  claimNames: string[] | null;
  /** Epoch milliseconds. */
  issuedAt: number;
  /** Epoch seconds. */
  expiresAt: number | null;
  revokedReason: string | null;
}

export interface EndUserCredentialReviewPage {
  items: EndUserCredentialReview[];
  /** Pass as `after` for the next page; null on the last page */
  nextCursor: string | null;
}

export interface EndUserCredentialPageOptions {
  /** Keyset cursor: the `nextCursor` of the previous page (a public id) */
  after?: string | null;
  /** 1..500 (default 100) */
  limit?: number;
}

const MAX_REVIEW_PAGE = 500;
const DEFAULT_REVIEW_PAGE = 100;

interface EndUserReviewRow {
  public_id: string;
  user_id: string;
  status: CredentialStatus;
  policy_revision: number | null;
  included_claims: string | null;
  claims_digest: string | null;
  claims_digest_key_generation: number | null;
  account_lifecycle_version: number | null;
  reevaluate_at: number | null;
}

const REVIEW_COLUMNS = `public_id, user_id, status, policy_revision, included_claims, claims_digest,
            claims_digest_key_generation, account_lifecycle_version, reevaluate_at`;

function parseIncludedClaims(value: string | null): string[] | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((name) => typeof name === 'string')
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function toReview(row: EndUserReviewRow): EndUserCredentialReview {
  return {
    id: row.public_id,
    userId: row.user_id,
    status: row.status,
    policyRevision: row.policy_revision ?? null,
    includedClaims: parseIncludedClaims(row.included_claims ?? null),
    claimsDigest: row.claims_digest ?? null,
    claimsDigestKeyGeneration: row.claims_digest_key_generation ?? null,
    accountLifecycleVersion: row.account_lifecycle_version ?? null,
    reevaluateAt: row.reevaluate_at ?? null,
  };
}

export class IssuedCredentialRepository extends BaseRepository<IssuedCredential> {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, {
      tableName: 'issued_credentials',
      primaryKey: 'internal_id',
      softDelete: false,
      allowedFields: [
        'tenant_id',
        'public_id',
        'user_id',
        'credential_type',
        'format',
        'claims',
        'status',
        'status_list_id',
        'status_list_internal_id',
        'status_list_index',
        'holder_binding',
        'expires_at',
      ],
    });
  }

  private selectColumns(): string {
    return `internal_id, public_id AS id, tenant_id, user_id, credential_type, format, claims,
            status, status_list_id, status_list_internal_id, status_list_index, holder_binding,
            expires_at, created_at, updated_at, ${ISSUANCE_RECORD_COLUMNS.join(', ')}`;
  }

  /**
   * End-user HAIP credentials of one user and configuration, optionally limited to some
   * statuses. Every condition is in the query: another user's, another configuration's or another
   * issuance path's credential is never returned.
   */
  async findOwnedEndUserCredentials(
    tenantId: string,
    userId: string,
    credentialConfigurationId: string,
    statuses?: readonly CredentialStatus[]
  ): Promise<IssuedCredential[]> {
    const statusSql = statuses?.length
      ? ` AND status IN (${statuses.map(() => '?').join(', ')})`
      : '';
    return this.adapter.query<IssuedCredential>(
      `SELECT ${this.selectColumns()} FROM issued_credentials
        WHERE tenant_id = ? AND user_id = ? AND credential_configuration_id = ?
          AND issuance_mode = 'end_user_haip'${statusSql}
        ORDER BY created_at DESC`,
      [tenantId, userId, credentialConfigurationId, ...(statuses ?? [])]
    );
  }

  /**
   * The user's own end-user HAIP credentials for the account page: active, suspended and revoked
   * ones (a pending row is mid-issuance and is not shown), newest first. Every owner condition is
   * in the query, so another user's, another configuration's or an administrator-mode credential
   * of the same user id is never returned.
   */
  async listEndUserCredentialsForHolder(
    tenantId: string,
    userId: string,
    credentialConfigurationId: string,
    limit = 50
  ): Promise<EndUserHolderCredentialRow[]> {
    const rows = await this.adapter.query<{
      public_id: string;
      status: CredentialStatus;
      wallet_label: string | null;
      included_claims: string | null;
      created_at: number;
      expires_at: number | null;
      revoked_reason: string | null;
    }>(
      `SELECT public_id, status, wallet_label, included_claims, created_at, expires_at,
              revoked_reason
         FROM issued_credentials
        WHERE tenant_id = ? AND user_id = ? AND credential_configuration_id = ?
          AND issuance_mode = 'end_user_haip' AND status IN ('active', 'suspended', 'revoked')
          -- A reservation that was never activated (the pending row an issuance that failed
          -- compensates to revoked) records no reason; every revocation of an issued credential
          -- (replaced, the holder, policy, an account change, an administrator) does.
          AND (status <> 'revoked' OR revoked_reason IS NOT NULL)
        ORDER BY created_at DESC, public_id DESC LIMIT ?`,
      [
        tenantId,
        userId,
        credentialConfigurationId,
        Math.min(Math.max(Math.trunc(limit) || 50, 1), 200),
      ]
    );
    return rows.map((row) => ({
      id: row.public_id,
      status: row.status,
      walletLabel: row.wallet_label ?? null,
      claimNames: parseIncludedClaims(row.included_claims ?? null),
      issuedAt: Number(row.created_at),
      expiresAt:
        row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
      revokedReason: row.revoked_reason ?? null,
    }));
  }

  /**
   * One page of a tenant's end-user HAIP credentials whose status is in `statuses` (and, when
   * given, whose policy revision is below `policyRevisionBelow`; a row without a revision never
   * matches it). Keyset-paged by public id, which is unique per tenant.
   */
  async findEndUserCredentialsForReview(
    tenantId: string,
    criteria: {
      statuses: readonly CredentialStatus[];
      policyRevisionBelow?: number;
      /** Only credentials issued to this wallet client. */
      walletClientId?: string;
      /** Only credentials created at or before this time (epoch milliseconds). */
      createdAtOrBefore?: number;
      /** Only this user's credentials. */
      userId?: string;
    },
    page: EndUserCredentialPageOptions = {}
  ): Promise<EndUserCredentialReviewPage> {
    if (criteria.statuses.length === 0) return { items: [], nextCursor: null };
    const conditions = [
      'tenant_id = ?',
      "issuance_mode = 'end_user_haip'",
      `status IN (${criteria.statuses.map(() => '?').join(', ')})`,
    ];
    const params: unknown[] = [tenantId, ...criteria.statuses];
    if (criteria.policyRevisionBelow !== undefined) {
      conditions.push('policy_revision < ?');
      params.push(criteria.policyRevisionBelow);
    }
    if (criteria.walletClientId !== undefined) {
      conditions.push('wallet_client_id = ?');
      params.push(criteria.walletClientId);
    }
    if (criteria.createdAtOrBefore !== undefined) {
      conditions.push('created_at <= ?');
      params.push(criteria.createdAtOrBefore);
    }
    if (criteria.userId !== undefined) {
      conditions.push('user_id = ?');
      params.push(criteria.userId);
    }
    return this.reviewPage(conditions, params, page);
  }

  /**
   * The wallet clients holding a tenant's end-user HAIP credentials in `statuses`, with how many
   * each holds, sorted by client id and capped at `limit` (1..500).
   */
  async countEndUserCredentialsByWallet(
    tenantId: string,
    statuses: readonly CredentialStatus[],
    limit = 200,
    createdAtOrBefore?: number
  ): Promise<{ clientId: string; credentialCount: number }[]> {
    if (statuses.length === 0) return [];
    const capped = Math.min(Math.max(Math.trunc(limit) || 1, 1), MAX_REVIEW_PAGE);
    const rows = await this.adapter.query<{ client_id: string; credential_count: number | string }>(
      `SELECT wallet_client_id AS client_id, COUNT(*) AS credential_count FROM issued_credentials
        WHERE tenant_id = ? AND issuance_mode = 'end_user_haip' AND wallet_client_id IS NOT NULL
          AND status IN (${statuses.map(() => '?').join(', ')})
          ${createdAtOrBefore === undefined ? '' : 'AND created_at <= ?'}
        GROUP BY wallet_client_id ORDER BY wallet_client_id ASC LIMIT ?`,
      [
        tenantId,
        ...statuses,
        ...(createdAtOrBefore === undefined ? [] : [createdAtOrBefore]),
        capped,
      ]
    );
    return rows.map((row) => ({
      clientId: row.client_id,
      credentialCount: Number(row.credential_count),
    }));
  }

  /** How many end-user HAIP credentials of one wallet client are in `statuses`. */
  async countEndUserCredentialsOfWallet(
    tenantId: string,
    walletClientId: string,
    statuses: readonly CredentialStatus[],
    createdAtOrBefore?: number
  ): Promise<number> {
    if (statuses.length === 0) return 0;
    const row = await this.adapter.queryOne<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM issued_credentials
        WHERE tenant_id = ? AND issuance_mode = 'end_user_haip' AND wallet_client_id = ?
          AND status IN (${statuses.map(() => '?').join(', ')})
          ${createdAtOrBefore === undefined ? '' : 'AND created_at <= ?'}`,
      [
        tenantId,
        walletClientId,
        ...statuses,
        ...(createdAtOrBefore === undefined ? [] : [createdAtOrBefore]),
      ]
    );
    return Number(row?.n ?? 0);
  }

  /**
   * One page of a tenant's end-user HAIP credentials due for re-evaluation
   * (`reevaluate_at <= nowSeconds`, epoch seconds). Same paging as
   * `findEndUserCredentialsForReview`.
   */
  async findEndUserCredentialsDueForReevaluation(
    tenantId: string,
    nowSeconds: number,
    page: EndUserCredentialPageOptions = {}
  ): Promise<EndUserCredentialReviewPage> {
    return this.reviewPage(
      ['tenant_id = ?', "issuance_mode = 'end_user_haip'", 'reevaluate_at <= ?'],
      [tenantId, nowSeconds],
      page
    );
  }

  private async reviewPage(
    conditions: string[],
    params: unknown[],
    page: EndUserCredentialPageOptions
  ): Promise<EndUserCredentialReviewPage> {
    const limit = Math.min(
      Math.max(Math.trunc(page.limit ?? DEFAULT_REVIEW_PAGE) || DEFAULT_REVIEW_PAGE, 1),
      MAX_REVIEW_PAGE
    );
    if (page.after) {
      conditions.push('public_id > ?');
      params.push(page.after);
    }
    const rows = await this.adapter.query<EndUserReviewRow>(
      `SELECT ${REVIEW_COLUMNS} FROM issued_credentials
        WHERE ${conditions.join(' AND ')}
        ORDER BY public_id ASC LIMIT ?`,
      [...params, limit + 1]
    );
    const pageRows = rows.slice(0, limit);
    return {
      items: pageRows.map(toReview),
      nextCursor: rows.length > limit ? pageRows[pageRows.length - 1].public_id : null,
    };
  }

  /**
   * Sets (or clears, with null) `reevaluate_at` of an end-user HAIP credential, only while it
   * still has the value the caller read (`ifCurrent`, null meaning unset). Returns whether a row
   * changed.
   */
  async setEndUserCredentialReevaluateAt(
    tenantId: string,
    publicId: string,
    value: number | null,
    options: { ifCurrent: number | null }
  ): Promise<boolean> {
    const currentSql = options.ifCurrent === null ? 'reevaluate_at IS NULL' : 'reevaluate_at = ?';
    const result = await this.adapter.execute(
      `UPDATE issued_credentials SET reevaluate_at = ?, updated_at = ?
        WHERE tenant_id = ? AND public_id = ? AND issuance_mode = 'end_user_haip'
          AND ${currentSql}`,
      [
        value,
        getCurrentTimestamp(),
        tenantId,
        publicId,
        ...(options.ifCurrent === null ? [] : [options.ifCurrent]),
      ]
    );
    return result.rowsAffected === 1;
  }

  /** One end-user HAIP credential by public id, only if it belongs to the user and configuration. */
  async findOwnedEndUserCredential(
    tenantId: string,
    userId: string,
    credentialConfigurationId: string,
    publicId: string
  ): Promise<IssuedCredential | null> {
    return this.adapter.queryOne<IssuedCredential>(
      `SELECT ${this.selectColumns()} FROM issued_credentials
        WHERE tenant_id = ? AND public_id = ? AND user_id = ? AND credential_configuration_id = ?
          AND issuance_mode = 'end_user_haip'`,
      [tenantId, publicId, userId, credentialConfigurationId]
    );
  }

  /**
   * Create a new issued credential record
   */
  async createCredential(input: CreateIssuedCredentialInput): Promise<IssuedCredential> {
    const internalId = input.internal_id ?? generateId();
    const id = input.id ?? generateId();
    const now = getCurrentTimestamp();

    const credential: IssuedCredential = {
      id,
      internal_id: internalId,
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      credential_type: input.credential_type,
      format: input.format,
      claims: input.claims ? JSON.stringify(input.claims) : '{}',
      status: input.status ?? 'active',
      status_list_id: input.status_list_id ?? null,
      status_list_internal_id: input.status_list_internal_id ?? null,
      status_list_index: input.status_list_index ?? null,
      holder_binding: input.holder_binding ? JSON.stringify(input.holder_binding) : null,
      expires_at: input.expires_at ?? null,
      created_at: now,
      updated_at: now,
    };

    const sql = `
      INSERT INTO issued_credentials (
        internal_id, public_id, tenant_id, user_id, credential_type, format, claims,
        status, status_list_id, status_list_internal_id, status_list_index, holder_binding, expires_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    await this.adapter.execute(sql, [
      credential.internal_id,
      credential.id,
      credential.tenant_id,
      credential.user_id,
      credential.credential_type,
      credential.format,
      credential.claims,
      credential.status,
      credential.status_list_id,
      credential.status_list_internal_id,
      credential.status_list_index,
      credential.holder_binding,
      credential.expires_at,
      credential.created_at,
      credential.updated_at,
    ]);

    return credential;
  }

  /**
   * Find credential by ID and user (ownership verification)
   */
  async findByIdForTenant(tenantId: string, id: string): Promise<IssuedCredential | null> {
    return this.adapter.queryOne<IssuedCredential>(
      `SELECT ${this.selectColumns()} FROM issued_credentials WHERE tenant_id = ? AND public_id = ?`,
      [tenantId, id]
    );
  }

  /**
   * Find credential by tenant, ID, and user (ownership verification)
   */
  async findByIdAndUser(
    tenantId: string,
    id: string,
    userId: string
  ): Promise<IssuedCredential | null> {
    return this.adapter.queryOne<IssuedCredential>(
      `SELECT ${this.selectColumns()} FROM issued_credentials WHERE tenant_id = ? AND public_id = ? AND user_id = ?`,
      [tenantId, id, userId]
    );
  }

  /**
   * Find deferred credential by transaction ID and user
   */
  async findDeferredByIdAndUser(
    tenantId: string,
    transactionId: string,
    userId: string
  ): Promise<IssuedCredential | null> {
    return this.adapter.queryOne<IssuedCredential>(
      `SELECT ${this.selectColumns()} FROM issued_credentials
       WHERE tenant_id = ? AND public_id = ? AND status = 'deferred' AND user_id = ?`,
      [tenantId, transactionId, userId]
    );
  }

  /**
   * Find credentials by user
   */
  async findByUser(
    tenantId: string,
    userId: string,
    options?: PaginationOptions
  ): Promise<PaginationResult<IssuedCredential>> {
    return this.searchCredentials({ tenant_id: tenantId, user_id: userId }, options);
  }

  /**
   * Update credential status
   */
  async updateStatus(tenantId: string, id: string, status: CredentialStatus): Promise<boolean> {
    const result = await this.adapter.execute(
      'UPDATE issued_credentials SET status = ?, updated_at = ? WHERE tenant_id = ? AND public_id = ?',
      [status, getCurrentTimestamp(), tenantId, id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Compare-and-set status change: applies only while the row still has `expected`, so a
   * revocation that happened meanwhile is never overwritten. Returns whether a row changed.
   */
  async updateStatusIfCurrent(
    tenantId: string,
    id: string,
    expected: CredentialStatus,
    next: CredentialStatus
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      'UPDATE issued_credentials SET status = ?, updated_at = ? WHERE tenant_id = ? AND public_id = ? AND status = ?',
      [next, getCurrentTimestamp(), tenantId, id, expected]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Update credential claims (for deferred issuance)
   */
  async updateClaims(
    tenantId: string,
    id: string,
    claims: Record<string, unknown>
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      'UPDATE issued_credentials SET claims = ?, updated_at = ? WHERE tenant_id = ? AND public_id = ?',
      [JSON.stringify(claims), getCurrentTimestamp(), tenantId, id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Revoke a credential
   */
  async revoke(tenantId: string, id: string): Promise<boolean> {
    return this.updateStatus(tenantId, id, 'revoked');
  }

  /**
   * Search credentials with filters
   */
  async searchCredentials(
    filters: IssuedCredentialFilterOptions,
    options?: PaginationOptions
  ): Promise<PaginationResult<IssuedCredential>> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (filters.tenant_id) {
      conditions.push('tenant_id = ?');
      values.push(filters.tenant_id);
    }
    if (filters.user_id) {
      conditions.push('user_id = ?');
      values.push(filters.user_id);
    }
    if (filters.credential_type) {
      conditions.push('credential_type = ?');
      values.push(filters.credential_type);
    }
    if (filters.status) {
      conditions.push('status = ?');
      values.push(filters.status);
    }

    const page = Math.max(1, options?.page ?? 1);
    const limit = Math.min(100, Math.max(1, options?.limit ?? 20));
    const offset = (page - 1) * limit;
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countResult = await this.adapter.queryOne<{ count: number }>(
      `SELECT COUNT(*) as count FROM issued_credentials ${whereSql}`,
      values
    );
    const total = countResult?.count ?? 0;
    const items = await this.adapter.query<IssuedCredential>(
      `SELECT ${this.selectColumns()}
       FROM issued_credentials
       ${whereSql}
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
      [...values, limit, offset]
    );
    const totalPages = Math.ceil(total / limit);
    return {
      items,
      total,
      page,
      limit,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    };
  }

  /**
   * Get credential statistics for a tenant
   */
  async getStats(tenantId: string): Promise<{
    total: number;
    active: number;
    revoked: number;
    suspended: number;
    deferred: number;
  }> {
    const results = await this.adapter.query<{ status: string; count: number }>(
      `SELECT status, COUNT(*) as count
       FROM issued_credentials
       WHERE tenant_id = ?
       GROUP BY status`,
      [tenantId]
    );

    const stats = { total: 0, active: 0, revoked: 0, suspended: 0, deferred: 0 };
    for (const row of results) {
      const count = row.count;
      stats.total += count;
      if (row.status === 'active') stats.active = count;
      else if (row.status === 'revoked') stats.revoked = count;
      else if (row.status === 'suspended') stats.suspended = count;
      else if (row.status === 'deferred') stats.deferred = count;
    }
    return stats;
  }

  /**
   * Find credentials by status list index (for status list updates)
   */
  async findByStatusListIndex(
    tenantId: string,
    statusListId: string,
    index: number
  ): Promise<IssuedCredential | null> {
    return this.adapter.queryOne<IssuedCredential>(
      `SELECT ${this.selectColumns()}
       FROM issued_credentials
       WHERE tenant_id = ? AND status_list_id = ? AND status_list_index = ?`,
      [tenantId, statusListId, index]
    );
  }

  /**
   * Get next available status list index
   */
  async getNextStatusListIndex(tenantId: string): Promise<number> {
    const result = await this.adapter.queryOne<{ max_index: number | null }>(
      'SELECT MAX(status_list_index) as max_index FROM issued_credentials WHERE tenant_id = ?',
      [tenantId]
    );
    return (result?.max_index ?? -1) + 1;
  }

  /**
   * Parse claims JSON
   */
  parseClaims(credential: IssuedCredential): Record<string, unknown> {
    try {
      return JSON.parse(credential.claims) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  /**
   * Parse holder binding JSON
   */
  parseHolderBinding(credential: IssuedCredential): object | null {
    if (!credential.holder_binding) {
      return null;
    }
    try {
      return JSON.parse(credential.holder_binding) as object;
    } catch {
      return null;
    }
  }
}
