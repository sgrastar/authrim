import { LOG_ARCHIVE_FIELDS } from './schema.js';

/**
 * Number of tenant buckets in the cold (re-clustered) log archive. Fixed: the bucket is part of
 * every cold partition value, so changing it would orphan existing data.
 */
export const LOG_ARCHIVE_TENANT_BUCKET_COUNT = 32;

/** Opaque tenant keys are `t_` plus url-safe base64; anything else never reaches a query. */
const TENANT_KEY_PATTERN = /^t_[A-Za-z0-9_-]{1,64}$/u;

export function isLogArchiveTenantKey(value: unknown): value is string {
  return typeof value === 'string' && TENANT_KEY_PATTERN.test(value);
}

/**
 * Deterministic bucket of a tenant: first 4 bytes of SHA-256(tenant_key), big-endian, modulo
 * {@link LOG_ARCHIVE_TENANT_BUCKET_COUNT}. Derived (not stored) so that writer and reader always
 * agree. Throws for a value that is not an opaque tenant key.
 */
export async function logArchiveTenantBucket(tenantKey: string): Promise<number> {
  if (!isLogArchiveTenantKey(tenantKey)) throw new Error('Invalid log archive tenant key');
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tenantKey))
  );
  const value = new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0, false);
  return value % LOG_ARCHIVE_TENANT_BUCKET_COUNT;
}

/**
 * Columns of the cold table: the hot columns plus the partition column. The hot Pipeline schema is
 * deliberately unchanged (adding a column would change its schema digest). `event_at` keeps its
 * field id but is a `timestamptz` here (Iceberg's `day` transform rejects `long`); the
 * re-clustering writer converts the hot epoch-millisecond value. Field id 21 is reserved for
 * `tenant_bucket`; never reuse it.
 */
export interface LogArchiveColdField {
  readonly id: number;
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
}
export const LOG_ARCHIVE_COLD_FIELDS: readonly LogArchiveColdField[] = [
  ...LOG_ARCHIVE_FIELDS.map(
    (field): LogArchiveColdField =>
      field.name === 'event_at' ? { ...field, type: 'timestamptz' } : field
  ),
  { id: 21, name: 'tenant_bucket', type: 'int', required: true },
];

/** Cold partition: identity(tenant_bucket) x day(event_at); rows are written sorted by tenant_key. */
export const LOG_ARCHIVE_COLD_PARTITION = Object.freeze({
  bucketField: 'tenant_bucket',
  timeField: 'event_at',
  timeTransform: 'day',
  sortBy: ['tenant_key', 'event_at'] as const,
});
