import { LOG_ARCHIVE_COLD_FIELDS } from './tenant-bucket.js';
import type { IcebergTableMetadata } from './types.js';

/** Iceberg partition field ids start at 1000; these are the cold table's two fixed fields. */
export const LOG_ARCHIVE_COLD_PARTITION_FIELD_IDS = Object.freeze({
  tenantBucket: 1000,
  eventDay: 1001,
});

const FIELD_ID = {
  tenant_key: 4,
  event_at: 7,
  tenant_bucket: 21,
} as const;

/** Iceberg schema of the cold table (all hot columns plus `tenant_bucket`; `event_at` is a timestamptz). */
export const LOG_ARCHIVE_COLD_ICEBERG_SCHEMA = {
  type: 'struct' as const,
  'schema-id': 0,
  'identifier-field-ids': [3, 4, 5],
  fields: LOG_ARCHIVE_COLD_FIELDS.map((field) => ({ ...field })),
};

/** identity(tenant_bucket) x day(event_at). */
export const LOG_ARCHIVE_COLD_PARTITION_SPEC = {
  'spec-id': 0,
  fields: [
    {
      'field-id': LOG_ARCHIVE_COLD_PARTITION_FIELD_IDS.tenantBucket,
      'source-id': FIELD_ID.tenant_bucket,
      name: 'tenant_bucket',
      transform: 'identity',
    },
    {
      'field-id': LOG_ARCHIVE_COLD_PARTITION_FIELD_IDS.eventDay,
      'source-id': FIELD_ID.event_at,
      name: 'event_day',
      transform: 'day',
    },
  ],
};

/** Rows are written sorted by tenant_key then event_at so Parquet statistics isolate tenants. */
export const LOG_ARCHIVE_COLD_WRITE_ORDER = {
  'order-id': 1,
  fields: [
    {
      'source-id': FIELD_ID.tenant_key,
      transform: 'identity',
      direction: 'asc',
      'null-order': 'nulls-first',
    },
    {
      'source-id': FIELD_ID.event_at,
      transform: 'identity',
      direction: 'asc',
      'null-order': 'nulls-first',
    },
  ],
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strictly validates a cold table: exact column set (names, ids, types, nullability) and a default
 * partition spec of identity(tenant_bucket) x day(event_at). Anything else is refused, so a table
 * created by someone else (or by a future incompatible version) is never written to.
 */
export function inspectLogArchiveColdTable(value: unknown): IcebergTableMetadata {
  if (
    !isObject(value) ||
    value['format-version'] !== 2 ||
    typeof value['table-uuid'] !== 'string' ||
    typeof value.location !== 'string' ||
    !Array.isArray(value.schemas) ||
    !Array.isArray(value['partition-specs']) ||
    !Number.isSafeInteger(value['last-sequence-number']) ||
    !Number.isSafeInteger(value['current-schema-id']) ||
    !Number.isSafeInteger(value['default-spec-id'])
  )
    throw new Error('Unsupported cold archive Iceberg table');
  const schema = value.schemas.find(
    (item: unknown) => isObject(item) && item['schema-id'] === value['current-schema-id']
  ) as Record<string, unknown> | undefined;
  const spec = value['partition-specs'].find(
    (item: unknown) => isObject(item) && item['spec-id'] === value['default-spec-id']
  ) as Record<string, unknown> | undefined;
  if (!schema || schema.type !== 'struct' || !Array.isArray(schema.fields) || !spec)
    throw new Error('Missing cold archive schema or spec');
  if (schema.fields.length !== LOG_ARCHIVE_COLD_FIELDS.length)
    throw new Error('Unexpected cold archive columns');
  for (const expected of LOG_ARCHIVE_COLD_FIELDS) {
    const actual: unknown = schema.fields.find(
      (field: unknown) => isObject(field) && field.id === expected.id
    );
    if (
      !isObject(actual) ||
      actual.name !== expected.name ||
      actual.type !== expected.type ||
      actual.required !== expected.required
    )
      throw new Error('Cold archive field identity mismatch');
  }
  const fields = spec.fields;
  if (!Array.isArray(fields) || fields.length !== LOG_ARCHIVE_COLD_PARTITION_SPEC.fields.length)
    throw new Error('Cold archive requires identity(tenant_bucket) x day(event_at) partitioning');
  LOG_ARCHIVE_COLD_PARTITION_SPEC.fields.forEach((expected, index) => {
    const actual: unknown = fields[index];
    if (
      !isObject(actual) ||
      actual['source-id'] !== expected['source-id'] ||
      actual.transform !== expected.transform ||
      actual.name !== expected.name ||
      actual['field-id'] !== expected['field-id']
    )
      throw new Error('Cold archive requires identity(tenant_bucket) x day(event_at) partitioning');
  });
  if (value['default-sort-order-id'] !== LOG_ARCHIVE_COLD_WRITE_ORDER['order-id'])
    throw new Error('Cold archive requires the tenant_key, event_at write order');
  const order = Array.isArray(value['sort-orders'])
    ? (value['sort-orders'].find(
        (item: unknown) => isObject(item) && item['order-id'] === value['default-sort-order-id']
      ) as Record<string, unknown> | undefined)
    : undefined;
  const orderFields: unknown = order?.fields;
  if (
    !order ||
    !Array.isArray(orderFields) ||
    orderFields.length !== LOG_ARCHIVE_COLD_WRITE_ORDER.fields.length
  )
    throw new Error('Cold archive requires the tenant_key, event_at write order');
  LOG_ARCHIVE_COLD_WRITE_ORDER.fields.forEach((expected, index) => {
    const actual: unknown = orderFields[index];
    if (
      !isObject(actual) ||
      actual['source-id'] !== expected['source-id'] ||
      actual.transform !== expected.transform ||
      actual.direction !== expected.direction ||
      actual['null-order'] !== expected['null-order']
    )
      throw new Error('Cold archive requires the tenant_key, event_at write order');
  });
  return value as unknown as IcebergTableMetadata;
}
