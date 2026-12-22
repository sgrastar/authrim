import { parseIcebergJson, stringifyIcebergJson } from 'icebird/src/json.js';
import { applyUpdates, checkRequirements } from 'icebird/src/write/commit.js';
import { LOG_ARCHIVE_ICEBERG_SCHEMA } from './schema.js';
import {
  IcebergCatalogConflictError,
  type IcebergCommit,
  type IcebergTableMetadata,
} from './types.js';

export class IcebergCatalogProtocolError extends Error {}

export interface CreateScheduledLogArchiveTableMetadataInput {
  tableUuid: string;
  location: string;
  storageGeneration: string;
  lastUpdatedMs?: number;
}

/**
 * Constructs the initial empty Iceberg v2 table metadata for an unpartitioned scheduled log archive
 * table before its first export batch is committed.
 */
export function createEmptyScheduledLogArchiveTableMetadata(
  input: CreateScheduledLogArchiveTableMetadataInput
): IcebergTableMetadata {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(input.tableUuid)) {
    throw new IcebergCatalogProtocolError('Invalid Iceberg table UUID');
  }
  const location = input.location.replace(/\/$/u, '');
  const lastUpdatedMs = input.lastUpdatedMs ?? 0;
  if (!Number.isSafeInteger(lastUpdatedMs) || lastUpdatedMs < 0) {
    throw new IcebergCatalogProtocolError('Invalid Iceberg table timestamp');
  }
  const lastColumnId = LOG_ARCHIVE_ICEBERG_SCHEMA.fields.reduce(
    (max, field) => (field.id > max ? field.id : max),
    0
  );
  return {
    'format-version': 2,
    'table-uuid': input.tableUuid,
    location,
    'last-sequence-number': 0,
    'last-updated-ms': lastUpdatedMs,
    'last-column-id': lastColumnId,
    'current-schema-id': LOG_ARCHIVE_ICEBERG_SCHEMA['schema-id'],
    schemas: [structuredClone(LOG_ARCHIVE_ICEBERG_SCHEMA)],
    'default-spec-id': 0,
    'partition-specs': [{ 'spec-id': 0, fields: [] }],
    'last-partition-id': 999,
    'default-sort-order-id': 0,
    'sort-orders': [{ 'order-id': 0, fields: [] }],
    properties: {
      'authrim.storage-generation': input.storageGeneration,
    },
    snapshots: [],
    'snapshot-log': [],
    'metadata-log': [],
    refs: {},
  };
}

/**
 * Checks optimistic-CAS requirements and applies an Iceberg v2 metadata commit cleanly without a
 * separate REST catalog service. Requirement mismatches throw `IcebergCatalogConflictError`.
 */
export function applyLogArchiveIcebergCommit(
  current: IcebergTableMetadata,
  commit: IcebergCommit
): IcebergTableMetadata {
  const base = structuredClone(current);
  try {
    checkRequirements(base, commit.requirements);
  } catch (error) {
    throw new IcebergCatalogConflictError(
      error instanceof Error ? error.message : 'Iceberg table requirement failed'
    );
  }
  const standardUpdates = commit.updates.filter(
    (item): item is Exclude<typeof item, { action: 'remove-snapshot-ref' }> =>
      item.action !== 'remove-snapshot-ref'
  );
  const updated = applyUpdates(base, standardUpdates);
  for (const item of commit.updates) {
    if (item.action === 'remove-snapshot-ref' && updated.refs) {
      delete updated.refs[item['ref-name']];
    }
  }
  return updated;
}

export function serializeLogArchiveTableMetadata(metadata: IcebergTableMetadata): string {
  return stringifyIcebergJson(metadata);
}

export function parseLogArchiveTableMetadata(text: string): IcebergTableMetadata {
  let parsed: unknown;
  try {
    parsed = parseIcebergJson(text);
  } catch {
    throw new IcebergCatalogProtocolError('Malformed Iceberg table metadata JSON');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !('format-version' in parsed) ||
    parsed['format-version'] !== 2 ||
    !('table-uuid' in parsed) ||
    typeof parsed['table-uuid'] !== 'string' ||
    !('location' in parsed) ||
    typeof parsed.location !== 'string'
  ) {
    throw new IcebergCatalogProtocolError('Unsupported Iceberg table metadata payload');
  }
  return parsed as IcebergTableMetadata;
}
