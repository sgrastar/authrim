/**
 * A fresh environment's admin audit log store (deployment secret field `adminAuditLogStore`).
 *
 * The encrypted admin audit records live in the Admin database only: the log store in scheduled
 * mode with `AUTHRIM_LOG_ARCHIVE_HOT_ONLY=enabled` (no remote archive, no export, no retention
 * GC). Its keys, storage generation and activation time are generated once by the maintenance
 * bootstrap on the first initialise and pinned in the runtime secret. They must never change:
 * new keys would leave the stored records unreadable, a new generation would orphan them.
 *
 * Composed into the admin Env (admin-env.ts) as the log store's environment, together with
 * `ADMIN_SETTINGS_AUDIT_CO_COMMIT=enabled`, so a settings change commits with its audit record.
 */
import { randomBytes } from 'node:crypto';
import { resolveLogIcebergConfig } from '@authrim/ar-lib-core/services/log-iceberg-config';
import { createLogIcebergKeyResolver } from '@authrim/ar-lib-core/services/log-iceberg-keys';

export interface AwsAdminAuditLogStore {
  /** AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION. */
  storageGeneration: string;
  /** AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT (ISO 8601, milliseconds, UTC). */
  activatedAt: string;
  /** LOG_ARCHIVE_ROOT_KEYRING (JSON: schema_version 1, current_version, roots). */
  rootKeyring: string;
  /** OBJECT_ENCRYPTION_ROOT_KEY: the keyring's current root (64 hex). */
  rootKey: string;
  /** OBJECT_ENCRYPTION_KEY_VERSION: the keyring's current version. */
  keyVersion: string;
  /** LOG_ARCHIVE_CONTENT_HMAC_KEY (64 hex). */
  contentHmacKey: string;
}

const KEYS = [
  'activatedAt',
  'contentHmacKey',
  'keyVersion',
  'rootKey',
  'rootKeyring',
  'storageGeneration',
] as const;

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function invalid(): never {
  throw new Error('aws_admin_audit_log_store_invalid');
}

/** The log store environment the admin Env composes from the stored fields. */
export function awsAdminAuditLogStoreEnv(store: AwsAdminAuditLogStore) {
  return {
    AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled' as const,
    AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
    AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: store.storageGeneration,
    AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
    AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: store.activatedAt,
    LOG_ARCHIVE_ROOT_KEYRING: store.rootKeyring,
    OBJECT_ENCRYPTION_ROOT_KEY: store.rootKey,
    OBJECT_ENCRYPTION_KEY_VERSION: store.keyVersion,
    LOG_ARCHIVE_CONTENT_HMAC_KEY: store.contentHmacKey,
  };
}

/**
 * Exact keys, and a store the log store itself accepts: a hot-only scheduled configuration and a
 * keyring whose current root is the stored root key at the stored version. Anything else fails
 * closed with one code, never naming a value.
 */
export function parseAwsAdminAuditLogStore(value: unknown): AwsAdminAuditLogStore {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== KEYS.join(',')
  )
    invalid();
  const store = value as Record<string, unknown>;
  if (KEYS.some((key) => typeof store[key] !== 'string')) invalid();
  const parsed = store as unknown as AwsAdminAuditLogStore;
  try {
    const env = awsAdminAuditLogStoreEnv(parsed);
    const config = resolveLogIcebergConfig(env);
    if (config.mode !== 'scheduled' || !config.hotOnly) invalid();
    createLogIcebergKeyResolver(env)();
  } catch {
    invalid();
  }
  return { ...parsed };
}

/**
 * A new store: 256-bit root and content HMAC keys from the CSPRNG, key version 1, a random
 * storage generation, activated now. Called once, by the bootstrap's first initialise.
 */
export function generateAwsAdminAuditLogStore(now: number = Date.now()): AwsAdminAuditLogStore {
  const rootKey = hex(randomBytes(32));
  return parseAwsAdminAuditLogStore({
    storageGeneration: `aws-admin-audit-${hex(randomBytes(12))}`,
    activatedAt: new Date(now).toISOString(),
    rootKeyring: JSON.stringify({ schema_version: 1, current_version: 1, roots: { 1: rootKey } }),
    rootKey,
    keyVersion: '1',
    contentHmacKey: hex(randomBytes(32)),
  });
}
