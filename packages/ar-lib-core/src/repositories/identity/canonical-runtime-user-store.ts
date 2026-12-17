import type { AccountRegistrationPendingMark } from '../../services/account-registration-pending-mark';
import type { AccountRegistrationState } from '../../services/guest-lifecycle';
import type { DatabaseAdapter } from '../../db/adapter';
import {
  recordCanonicalLastLogin,
  recordLastLoginStatement,
} from '../../db/protected-identity-mutations';
import type { AccountAuthenticationLifecycle } from '../../durable-objects/SessionRevocationStore';
import { CanonicalIdentityRepository, type JsonObject } from './canonical-identity';
import {
  recordedLifecycleOperation,
  recordedLifecycleVersion,
} from '../../services/account-lifecycle/decide';
import {
  CanonicalRuntimeUserProjectionRepository,
  CanonicalSensitiveValueResolver,
  type CanonicalRuntimeUserProjection,
  type CanonicalRuntimeUserProjectionOptions,
  type CanonicalSensitiveUserField,
} from './canonical-runtime-user-projection';
import {
  CanonicalRuntimeUserWriter,
  type CanonicalUserClaimSourceHook,
  type CanonicalRuntimeUserWriteInput,
  type CanonicalRuntimeUserWriteResult,
} from './canonical-runtime-user-writer';

export interface CanonicalRuntimeUserStoreOptions {
  coreAdapter: DatabaseAdapter;
  piiAdapter: DatabaseAdapter;
  tenantId: string;
  /** See `CanonicalUserClaimSourceHook`; only the writers that have the runtime `env` pass it. */
  onClaimSourceWritten?: CanonicalUserClaimSourceHook;
}

export interface CanonicalRuntimeUserCreateInput {
  userId: string;
  /** A sign-up's account made before it is proven: marked with it (only when it is created). */
  registrationPending?: AccountRegistrationPendingMark;
  email?: string | null;
  name?: string | null;
  active?: boolean;
  emailVerified?: boolean;
  phoneNumberVerified?: boolean;
  userType?: string;
  registrationState?: AccountRegistrationState;
  sourceRef?: string | null;
  externalId?: string | null;
  passwordHash?: string | null;
  customAttributesJson?: string | null;
  addressJson?: string | null;
  piiFields?: Partial<Record<CanonicalSensitiveUserField, boolean>>;
  sensitiveValues?: Partial<Record<CanonicalSensitiveUserField, unknown>>;
  inlineProfileFields?: Record<string, string | number | boolean | null>;
  metadata?: JsonObject;
}

export interface CanonicalOtpLoginUser {
  id: string;
  email: string;
  name: string | null;
  active: 0 | 1;
  email_verified: 0 | 1;
  account_type: string;
  created_at: string;
}

export interface CanonicalAccountAuthenticationState {
  userId: string;
  accountType: string;
  lifecycle: AccountAuthenticationLifecycle;
  sourceVersionMs: number;
  /** The lifecycle version and operation the account records (metadata_json), when any. */
  lifecycleVersionMs?: number | null;
  lifecycleOperationId?: string | null;
}

export interface CanonicalAuthenticationResponseUser {
  id: string;
  email: string | null;
  name: string | null;
  emailVerified: 0 | 1;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: number | null;
}

export async function markOtpLoginEmailVerified(
  coreAdapter: DatabaseAdapter,
  tenantId: string,
  userId: string,
  timestamp = Date.now()
): Promise<boolean> {
  const result = await coreAdapter.execute(
    `UPDATE contact_points
        SET verification_state = 'verified', updated_at = ?
      WHERE tenant_id = ?
        AND contact_type = 'email'
        AND lifecycle_state = 'active'
        AND verification_state <> 'verified'
        AND (
          account_id IN (
            SELECT id
              FROM identity_accounts
             WHERE tenant_id = ? AND user_id = ?
          ) OR
          subject_id IN (
            SELECT primary_subject_id
              FROM identity_accounts
             WHERE tenant_id = ? AND user_id = ?
          )
        )`,
    [timestamp, tenantId, tenantId, userId, tenantId, userId]
  );
  return result.success;
}

interface CanonicalOtpLoginUserRow {
  id: string;
  account_type: string;
  account_lifecycle_state: string;
  subject_lifecycle_state: string;
  directory_publication_state: string;
  display_name: string | null;
  email_verified: number;
  created_at: number;
}

interface CanonicalAccountAuthenticationStateRow {
  user_id: string;
  account_type: string;
  account_lifecycle_state: string;
  subject_lifecycle_state: string;
  directory_publication_state: string;
  account_updated_at: number | string;
  subject_updated_at: number | string;
  account_metadata_json?: string | null;
}

/** Normalize seconds, milliseconds, microseconds or nanoseconds to the canonical ISO form. */
export function runtimeTimestampToIso(value: number | string): string {
  // PostgreSQL int8 values are strings by default; validate before numeric/date coercion.
  const numeric = typeof value === 'string' ? Number(value) : value;
  if (typeof value === 'string' && (!/^-?\d+$/.test(value) || !Number.isSafeInteger(numeric))) {
    throw new Error('canonical_account_authentication_timestamp_invalid');
  }
  const absolute = Math.abs(numeric);
  const milliseconds =
    absolute < 100_000_000_000
      ? numeric * 1000
      : absolute < 100_000_000_000_000
        ? numeric
        : absolute < 100_000_000_000_000_000
          ? numeric / 1000
          : numeric / 1_000_000;
  return new Date(milliseconds).toISOString();
}

function runtimeTimestampToMilliseconds(value: number | string): number {
  const parsed = Date.parse(runtimeTimestampToIso(value));
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error('canonical_account_authentication_timestamp_invalid');
  }
  return parsed;
}

function toAccountAuthenticationLifecycle(
  row: CanonicalAccountAuthenticationStateRow
): AccountAuthenticationLifecycle {
  if (
    row.account_lifecycle_state === 'active' &&
    row.subject_lifecycle_state === 'active' &&
    row.directory_publication_state === 'active'
  ) {
    return 'active';
  }
  const candidate =
    row.account_lifecycle_state !== 'active'
      ? row.account_lifecycle_state
      : row.subject_lifecycle_state !== 'active'
        ? row.subject_lifecycle_state
        : 'inactive';
  if (
    candidate === 'suspended' ||
    candidate === 'locked' ||
    candidate === 'deleting' ||
    candidate === 'deleted'
  ) {
    return candidate;
  }
  return 'inactive';
}

export async function findCanonicalAccountAuthenticationState(
  coreAdapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<CanonicalAccountAuthenticationState | null> {
  const row = await coreAdapter.queryOne<CanonicalAccountAuthenticationStateRow>(
    `SELECT account.user_id AS user_id,
            account.account_type AS account_type,
            account.lifecycle_state AS account_lifecycle_state,
            subject.lifecycle_state AS subject_lifecycle_state,
            account.directory_publication_state AS directory_publication_state,
            account.updated_at AS account_updated_at,
            subject.updated_at AS subject_updated_at,
            account.metadata_json AS account_metadata_json
       FROM identity_accounts account
       JOIN identity_subjects subject
         ON subject.id = account.primary_subject_id
        AND subject.tenant_id = account.tenant_id
      WHERE account.tenant_id = ?
        AND account.user_id = ?
      LIMIT 1`,
    [tenantId, userId]
  );
  if (!row) return null;
  const metadata = parseJsonObject(row.account_metadata_json ?? null);
  return {
    userId: row.user_id,
    accountType: row.account_type,
    lifecycle: toAccountAuthenticationLifecycle(row),
    lifecycleVersionMs: recordedLifecycleVersion(metadata),
    lifecycleOperationId: recordedLifecycleOperation(metadata),
    sourceVersionMs: Math.max(
      runtimeTimestampToMilliseconds(row.account_updated_at),
      runtimeTimestampToMilliseconds(row.subject_updated_at)
    ),
  };
}

function parseJsonObject(value: string | null | undefined): JsonObject {
  if (!value) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as JsonObject)
      : {};
  } catch {
    return {};
  }
}

function accountTypeToRuntimeUserType(accountType: string): string {
  if (accountType === 'admin') {
    return 'admin';
  }
  if (accountType === 'service_account') {
    return 'm2m';
  }
  return 'end_user';
}

function normalizeEmail(email: string | null | undefined): string | null {
  const normalized = email?.trim().toLowerCase();
  return normalized || null;
}

function toCreateInput(input: CanonicalRuntimeUserCreateInput): CanonicalRuntimeUserWriteInput {
  const email = normalizeEmail(input.email);
  return {
    userId: input.userId,
    tenantId: '',
    active: input.active ?? true,
    emailVerified: input.emailVerified ?? false,
    phoneNumberVerified: input.phoneNumberVerified ?? false,
    userType: input.userType ?? 'end_user',
    registrationState: input.registrationState,
    sourceRef: input.sourceRef ?? null,
    externalId: input.externalId,
    passwordHash: input.passwordHash,
    customAttributesJson: input.customAttributesJson,
    addressJson: input.addressJson,
    piiFields: {
      email: email !== null,
      name: input.name !== undefined && input.name !== null,
      ...(input.piiFields ?? {}),
    },
    sensitiveValues: {
      ...(email !== null ? { email } : {}),
      ...(input.name !== undefined && input.name !== null ? { name: input.name } : {}),
      ...(input.sensitiveValues ?? {}),
    },
    inlineProfileFields: input.inlineProfileFields,
    registrationPending: input.registrationPending,
  };
}

/**
 * Canonical runtime-user facade for protocol surfaces.
 *
 * This keeps runtime protocol code off users_core/users_pii while preserving the existing
 * PII/non-PII split: graph rows live in core, sensitive values live in the PII database.
 */
export class CanonicalRuntimeUserStore {
  private readonly repository: CanonicalIdentityRepository;
  private readonly projection: CanonicalRuntimeUserProjectionRepository;
  private readonly writer: CanonicalRuntimeUserWriter;

  constructor(private readonly options: CanonicalRuntimeUserStoreOptions) {
    this.repository = new CanonicalIdentityRepository(options.coreAdapter, options.tenantId);
    this.projection = new CanonicalRuntimeUserProjectionRepository(
      options.coreAdapter,
      options.tenantId,
      new CanonicalSensitiveValueResolver(options.piiAdapter)
    );
    this.writer = new CanonicalRuntimeUserWriter(
      this.repository,
      options.piiAdapter,
      options.onClaimSourceWritten
    );
  }

  async findById(
    userId: string,
    options?: CanonicalRuntimeUserProjectionOptions
  ): Promise<CanonicalRuntimeUserProjection | null> {
    return this.projection.findByLegacyUserId(userId, options);
  }

  async findAccountAuthenticationState(
    userId: string
  ): Promise<CanonicalAccountAuthenticationState | null> {
    return findCanonicalAccountAuthenticationState(
      this.options.coreAdapter,
      this.options.tenantId,
      userId
    );
  }

  async findAuthenticationResponseUser(
    userId: string
  ): Promise<CanonicalAuthenticationResponseUser> {
    const [piiRow, account] = await Promise.all([
      this.options.piiAdapter.queryOne<{ email: string | null; display_name: string | null }>(
        `SELECT email, display_name
           FROM account_pii_records
          WHERE tenant_id = ?
            AND user_id = ?
            AND lifecycle_state = 'active'
          LIMIT 1`,
        [this.options.tenantId, userId]
      ),
      this.options.coreAdapter.queryOne<{
        created_at: number;
        updated_at: number;
        metadata_json: string | null;
        email_verified: number;
      }>(
        `SELECT account.created_at,
                account.updated_at,
                account.metadata_json,
                COALESCE((
                  SELECT CASE WHEN contact.verification_state = 'verified' THEN 1 ELSE 0 END
                    FROM contact_points contact
                   WHERE contact.tenant_id = account.tenant_id
                     AND (contact.account_id = account.id OR contact.subject_id = account.primary_subject_id)
                     AND contact.contact_type = 'email'
                     AND contact.lifecycle_state = 'active'
                   LIMIT 1
                ), 0) AS email_verified
           FROM identity_accounts account
          WHERE account.tenant_id = ? AND account.user_id = ?
          LIMIT 1`,
        [this.options.tenantId, userId]
      ),
    ]);
    if (!account) throw new Error('canonical_authentication_response_user_not_found');
    const metadata = parseJsonObject(account.metadata_json);
    return {
      id: userId,
      email: typeof piiRow?.email === 'string' ? piiRow.email : null,
      name: typeof piiRow?.display_name === 'string' ? piiRow.display_name : null,
      emailVerified: account.email_verified ? 1 : 0,
      createdAt: runtimeTimestampToIso(account.created_at),
      updatedAt: runtimeTimestampToIso(account.updated_at),
      lastLoginAt:
        typeof metadata.last_login_at === 'number' && Number.isFinite(metadata.last_login_at)
          ? metadata.last_login_at
          : null,
    };
  }

  async findByEmail(
    email: string,
    options?: { includeInactive?: boolean }
  ): Promise<CanonicalRuntimeUserProjection | null> {
    const normalized = normalizeEmail(email);
    if (!normalized) {
      return null;
    }
    const row = await this.options.piiAdapter.queryOne<{ user_id: string }>(
      `SELECT user_id
         FROM account_pii_records
        WHERE tenant_id = ?
          AND email = ?
          AND lifecycle_state = 'active'
        LIMIT 1`,
      [this.options.tenantId, normalized]
    );
    if (!row) {
      return null;
    }
    return this.findById(row.user_id, options);
  }

  /**
   * Read only the Core fields needed after an OTP identifier route has already bound the
   * request email to a canonical account. The trusted email comes from that route/challenge,
   * so this avoids a second PII lookup and the full runtime-user projection fan-out.
   */
  async findForOtpLogin(
    userId: string,
    trustedEmail: string,
    options?: { includeInactive?: boolean }
  ): Promise<CanonicalOtpLoginUser | null> {
    const email = normalizeEmail(trustedEmail);
    if (!email) {
      return null;
    }
    const row = await this.options.coreAdapter.queryOne<CanonicalOtpLoginUserRow>(
      `SELECT account.user_id AS id,
              account.account_type AS account_type,
              account.lifecycle_state AS account_lifecycle_state,
              subject.lifecycle_state AS subject_lifecycle_state,
              account.directory_publication_state AS directory_publication_state,
              account.created_at AS created_at,
              COALESCE(subject.display_label, account.display_label) AS display_name,
              COALESCE(
                (
                  SELECT CASE WHEN contact.verification_state = 'verified' THEN 1 ELSE 0 END
                    FROM contact_points contact
                   WHERE contact.tenant_id = account.tenant_id
                     AND contact.subject_id = subject.id
                     AND contact.contact_type = 'email'
                     AND contact.lifecycle_state = 'active'
                   LIMIT 1
                ),
                (
                  SELECT CASE WHEN contact.verification_state = 'verified' THEN 1 ELSE 0 END
                    FROM contact_points contact
                   WHERE contact.tenant_id = account.tenant_id
                     AND contact.account_id = account.id
                     AND contact.contact_type = 'email'
                     AND contact.lifecycle_state = 'active'
                   LIMIT 1
                ),
                0
              ) AS email_verified
         FROM identity_accounts account
         JOIN identity_subjects subject
           ON subject.id = account.primary_subject_id
          AND subject.tenant_id = account.tenant_id
        WHERE account.tenant_id = ?
          AND account.user_id = ?
        LIMIT 1`,
      [this.options.tenantId, userId]
    );
    if (!row) {
      return null;
    }
    const active =
      row.account_lifecycle_state === 'active' &&
      row.subject_lifecycle_state === 'active' &&
      row.directory_publication_state === 'active';
    if (!active && !options?.includeInactive) {
      return null;
    }
    return {
      id: row.id,
      email,
      name: row.display_name,
      active: active ? 1 : 0,
      email_verified: row.email_verified ? 1 : 0,
      account_type: row.account_type,
      created_at: runtimeTimestampToIso(row.created_at),
    };
  }

  async findByPreferredUsername(
    preferredUsername: string,
    options?: { includeInactive?: boolean }
  ): Promise<CanonicalRuntimeUserProjection | null> {
    const normalized = preferredUsername.trim().toLowerCase();
    if (!normalized) {
      return null;
    }
    const row = await this.options.piiAdapter.queryOne<{ user_id: string }>(
      `SELECT user_id
         FROM account_pii_records
        WHERE tenant_id = ?
          AND LOWER(preferred_username) = ?
          AND lifecycle_state = 'active'
        LIMIT 1`,
      [this.options.tenantId, normalized]
    );
    if (!row) {
      return null;
    }
    return this.findById(row.user_id, options);
  }

  async syncUser(
    input: CanonicalRuntimeUserCreateInput,
    options: { keepExistingLifecycle?: true } = {}
  ): Promise<CanonicalRuntimeUserWriteResult | null> {
    const writeInput = toCreateInput(input);
    return this.writer.syncFromRuntimeUser({
      ...writeInput,
      tenantId: this.options.tenantId,
      ...(options.keepExistingLifecycle ? { keepExistingLifecycle: true } : {}),
    });
  }

  /** Whether an existing user has a profile that `updateProfileFields` can write. */
  async hasProfile(userId: string): Promise<boolean> {
    return this.writer.hasProfile(userId);
  }

  /** Write only the given profile fields of an existing user (see the writer). */
  async updateProfileFields(
    userId: string,
    values: Partial<Record<CanonicalSensitiveUserField, string>>
  ): Promise<boolean> {
    return this.writer.updateProfileFields({ userId, tenantId: this.options.tenantId, values });
  }

  async deleteUser(userId: string): Promise<boolean> {
    return this.writer.deleteRuntimeUser(userId);
  }

  async markEmailVerified(userId: string): Promise<boolean> {
    const user = await this.findById(userId, { includeInactive: true });
    if (!user) {
      return false;
    }
    await this.writer.syncFromRuntimeUser({
      userId,
      tenantId: this.options.tenantId,
      active: user.active === 1,
      emailVerified: true,
      userType: accountTypeToRuntimeUserType(user.account_type),
      externalId: user.external_id,
      passwordHash: user.password_hash,
      piiFields: {
        email: user.email !== null,
      },
      sensitiveValues: {
        ...(user.email !== null ? { email: user.email } : {}),
      },
    });
    return true;
  }

  async touchLastLogin(userId: string, timestamp = Date.now()): Promise<boolean> {
    const account = await this.repository.findAccountByLegacyUserId(userId, {
      includeInactive: true,
    });
    if (!account) return false;
    return recordCanonicalLastLogin(this.options.coreAdapter, {
      tenantId: this.options.tenantId,
      userId,
      accountId: account.id,
      observedAtMs: timestamp,
      operationId: `last-login:${userId}:${timestamp}`,
    });
  }

  async markEmailVerifiedAndTouchLastLogin(
    userId: string,
    timestamp = Date.now()
  ): Promise<boolean> {
    const account = await this.repository.findAccountByLegacyUserId(userId, {
      includeInactive: true,
    });
    if (!account) {
      return false;
    }
    const dialect = this.options.coreAdapter.getType();
    if (dialect !== 'd1' && dialect !== 'postgres')
      throw new Error('protected_email_verification_capability_required');
    const loginStatement = recordLastLoginStatement(dialect, {
      tenantId: this.options.tenantId,
      userId,
      accountId: account.id,
      observedAtMs: timestamp,
      operationId: `verified-last-login:${userId}:${timestamp}`,
    });
    const results = await this.options.coreAdapter.batch([
      {
        sql: `UPDATE contact_points
                 SET verification_state = 'verified', updated_at = ?
               WHERE tenant_id = ?
                 AND contact_type = 'email'
                 AND lifecycle_state = 'active'
                 AND (
                   account_id = ? OR
                   subject_id = ?
                 )`,
        params: [timestamp, this.options.tenantId, account.id, account.primary_subject_id],
      },
      loginStatement,
    ]);
    return results.length === 2 && results[1].success && results[1].rowsAffected > 0;
  }

  /**
   * Mark only the routed account's active email contact as verified.
   *
   * OTP login already resolved the account route and stores last-login state in the
   * user-scoped session revocation DO. Keeping this as one portable DatabaseAdapter statement
   * avoids re-reading the account and rewriting its complete metadata document.
   */
  async markEmailVerifiedForOtpLogin(userId: string, timestamp = Date.now()): Promise<boolean> {
    return markOtpLoginEmailVerified(
      this.options.coreAdapter,
      this.options.tenantId,
      userId,
      timestamp
    );
  }
}
