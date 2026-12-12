import type { DatabaseAdapter } from '../db/adapter';

export const OBJECT_CLASSES = [
  'admin_audit_detail',
  'event_log_detail',
  'pii_log_values',
  'webhook_delivery_payload',
  'operational_log_detail',
  'user_export',
  'user_import_input',
  'user_import_result',
  'admin_job_result',
  'directory_auth_evidence_export',
  'directory_auth_support_bundle',
  'approval_transport_detail',
  'dr_bundle',
] as const;

export type ObjectClass = (typeof OBJECT_CLASSES)[number];

export const OBJECT_REPRESENTATIONS = [
  'canonical_json',
  'csv_projection',
  'ndjson_projection',
  'zip_bundle',
] as const;

export type ObjectRepresentation = (typeof OBJECT_REPRESENTATIONS)[number];

export const OBJECT_KINDS = ['single', 'manifest', 'chunk'] as const;

export type ObjectKind = (typeof OBJECT_KINDS)[number];
export type ObjectCatalogBucketBinding =
  | 'EXPORT_ARTIFACTS'
  | 'IMPORT_ARTIFACTS'
  | 'SENSITIVE_DETAILS';

export interface ObjectCatalogLogicalRecord {
  id: string;
  publicArtifactId: string;
  tenantId: string;
  objectClass: ObjectClass;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
}

export interface ObjectCatalogPhysicalRecord {
  id: string;
  catalogId: string;
  representation: ObjectRepresentation;
  objectKind: ObjectKind;
  bucketBinding: ObjectCatalogBucketBinding;
  objectKey: string;
  chunkIndex?: number | null;
  keyVersion: number;
  checksumSha256?: string | null;
  totalBytes?: number | null;
  createdAt: number;
  deletedAt?: number | null;
}

export interface CreateObjectCatalogObjectInput {
  representation: ObjectRepresentation;
  objectKind: ObjectKind;
  bucketBinding: ObjectCatalogBucketBinding;
  objectKey: string;
  objectIndex?: number | null;
  keyVersion: number;
  checksumSha256?: string | null;
  totalBytes?: number | null;
}

export interface CreateObjectCatalogInput {
  id?: string;
  publicArtifactId?: string;
  tenantId: string;
  objectClass: ObjectClass;
  createdAt?: number;
  objects: CreateObjectCatalogObjectInput[];
}

export interface UpdateObjectCatalogObjectInput {
  tenantId: string;
  catalogId: string;
  representation?: ObjectRepresentation;
  objectIndex?: number;
  bucketBinding?: ObjectCatalogBucketBinding;
  objectKey?: string;
  keyVersion: number;
  checksumSha256?: string | null;
  totalBytes?: number | null;
  updatedAt?: number;
}

export interface ObjectCatalogLookupResult {
  logical: ObjectCatalogLogicalRecord;
  physical: ObjectCatalogPhysicalRecord;
}

export interface ObjectCatalogListResult {
  logical: ObjectCatalogLogicalRecord;
  physical: ObjectCatalogPhysicalRecord[];
}

export interface DeletedObjectCatalogPhysicalRecord {
  physicalId: string;
  catalogId: string;
  publicArtifactId: string;
  tenantId: string;
  objectClass: ObjectClass;
  bucketBinding: ObjectCatalogBucketBinding;
  objectKey: string;
  representation: ObjectRepresentation;
  objectKind: ObjectKind;
  chunkIndex: number | null;
  deletedAt: number;
}

export interface ObjectCatalogRepresentationEntry {
  id: string;
  representation: ObjectRepresentation;
  object_kind: ObjectKind;
  object_index: number;
  bucket_binding: ObjectCatalogBucketBinding;
  object_key: string;
  key_version: number;
  checksum_sha256: string | null;
  total_bytes: number | null;
  created_at: number;
  deleted_at: number | null;
}

interface RawObjectCatalogQueryRow {
  id?: string;
  catalog_id?: string;
  public_artifact_id: string;
  tenant_id: string;
  object_class: string;
  primary_bucket_binding?: string | null;
  primary_object_key?: string | null;
  representations_json?: string | null;
  created_at?: number;
  updated_at?: number;
  deleted_at?: number | null;
  catalog_created_at?: number;
  catalog_updated_at?: number;
  catalog_deleted_at?: number | null;
  // Flat mock fallback fields
  physical_id?: string;
  representation?: string;
  object_kind?: string;
  object_index?: number;
  bucket_binding?: ObjectCatalogBucketBinding;
  object_key?: string;
  key_version?: number;
  checksum_sha256?: string | null;
  total_bytes?: number | null;
  physical_created_at?: number;
  physical_deleted_at?: number | null;
}

export function generatePublicArtifactId(): string {
  return `oa_${crypto.randomUUID().replace(/-/g, '')}`;
}

function generateCatalogRowId(): string {
  return crypto.randomUUID();
}

export function parseObjectCatalogRepresentations(
  representationsJson: string | null | undefined
): ObjectCatalogRepresentationEntry[] {
  if (!representationsJson) {
    return [];
  }
  try {
    const parsed = JSON.parse(representationsJson) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const results: ObjectCatalogRepresentationEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        continue;
      }
      const entry = item as Partial<ObjectCatalogRepresentationEntry>;
      if (
        typeof entry.id !== 'string' ||
        typeof entry.representation !== 'string' ||
        !isObjectRepresentation(entry.representation) ||
        typeof entry.object_kind !== 'string' ||
        !isObjectKind(entry.object_kind) ||
        typeof entry.bucket_binding !== 'string' ||
        typeof entry.object_key !== 'string'
      ) {
        continue;
      }
      results.push({
        id: entry.id,
        representation: entry.representation,
        object_kind: entry.object_kind,
        object_index: typeof entry.object_index === 'number' ? entry.object_index : 0,
        bucket_binding: entry.bucket_binding as ObjectCatalogBucketBinding,
        object_key: entry.object_key,
        key_version: typeof entry.key_version === 'number' ? entry.key_version : 1,
        checksum_sha256: entry.checksum_sha256 ?? null,
        total_bytes: typeof entry.total_bytes === 'number' ? entry.total_bytes : null,
        created_at: typeof entry.created_at === 'number' ? entry.created_at : 0,
        deleted_at: typeof entry.deleted_at === 'number' ? entry.deleted_at : null,
      });
    }
    return results;
  } catch {
    return [];
  }
}

function extractRepresentationsFromRow(
  row: RawObjectCatalogQueryRow
): ObjectCatalogRepresentationEntry[] {
  if (typeof row.representations_json === 'string') {
    return parseObjectCatalogRepresentations(row.representations_json);
  }
  if (
    typeof row.representation === 'string' &&
    isObjectRepresentation(row.representation) &&
    typeof row.object_kind === 'string' &&
    isObjectKind(row.object_kind) &&
    typeof row.bucket_binding === 'string' &&
    typeof row.object_key === 'string'
  ) {
    return [
      {
        id: row.physical_id ?? generateCatalogRowId(),
        representation: row.representation,
        object_kind: row.object_kind,
        object_index: row.object_index ?? 0,
        bucket_binding: row.bucket_binding,
        object_key: row.object_key,
        key_version: row.key_version ?? 1,
        checksum_sha256: row.checksum_sha256 ?? null,
        total_bytes: row.total_bytes ?? null,
        created_at: row.physical_created_at ?? row.catalog_created_at ?? row.created_at ?? 0,
        deleted_at: row.physical_deleted_at ?? null,
      },
    ];
  }
  return [];
}

function toLogicalRecord(row: RawObjectCatalogQueryRow): ObjectCatalogLogicalRecord | null {
  const id = row.catalog_id ?? row.id;
  if (!id || !isObjectClass(row.object_class)) {
    return null;
  }
  return {
    id,
    publicArtifactId: row.public_artifact_id,
    tenantId: row.tenant_id,
    objectClass: row.object_class,
    createdAt: row.catalog_created_at ?? row.created_at ?? 0,
    updatedAt: row.catalog_updated_at ?? row.updated_at ?? 0,
    deletedAt: row.catalog_deleted_at ?? row.deleted_at ?? null,
  };
}

function toPhysicalRecord(
  catalogId: string,
  entry: ObjectCatalogRepresentationEntry
): ObjectCatalogPhysicalRecord {
  return {
    id: entry.id,
    catalogId,
    representation: entry.representation,
    objectKind: entry.object_kind,
    bucketBinding: entry.bucket_binding,
    objectKey: entry.object_key,
    chunkIndex: entry.object_index,
    keyVersion: entry.key_version,
    checksumSha256: entry.checksum_sha256,
    totalBytes: entry.total_bytes,
    createdAt: entry.created_at,
    deletedAt: entry.deleted_at,
  };
}

function selectPrimaryObject(entries: ObjectCatalogRepresentationEntry[]): {
  primaryBucketBinding: ObjectCatalogBucketBinding | null;
  primaryObjectKey: string | null;
} {
  const active = entries.find((entry) => entry.deleted_at === null) ?? entries[0] ?? null;
  return {
    primaryBucketBinding: active?.bucket_binding ?? null,
    primaryObjectKey: active?.object_key ?? null,
  };
}

export async function createObjectCatalogEntry(
  adapter: DatabaseAdapter,
  input: CreateObjectCatalogInput
): Promise<{ catalogId: string; publicArtifactId: string }> {
  const now = input.createdAt ?? Date.now();
  const catalogId = input.id ?? generateCatalogRowId();
  const publicArtifactId = input.publicArtifactId ?? generatePublicArtifactId();
  const representations: ObjectCatalogRepresentationEntry[] = input.objects.map((object) => ({
    id: generateCatalogRowId(),
    representation: object.representation,
    object_kind: object.objectKind,
    object_index: object.objectIndex ?? 0,
    bucket_binding: object.bucketBinding,
    object_key: object.objectKey,
    key_version: object.keyVersion,
    checksum_sha256: object.checksumSha256 ?? null,
    total_bytes: object.totalBytes ?? null,
    created_at: now,
    deleted_at: null,
  }));
  const { primaryBucketBinding, primaryObjectKey } = selectPrimaryObject(representations);

  await adapter.execute(
    `INSERT INTO object_catalog (
      id,
      public_artifact_id,
      tenant_id,
      object_class,
      primary_bucket_binding,
      primary_object_key,
      representations_json,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      catalogId,
      publicArtifactId,
      input.tenantId,
      input.objectClass,
      primaryBucketBinding,
      primaryObjectKey,
      JSON.stringify(representations),
      now,
      now,
    ]
  );

  return {
    catalogId,
    publicArtifactId,
  };
}

export async function upsertObjectCatalogRepresentation(
  adapter: DatabaseAdapter,
  input: {
    tenantId: string;
    catalogId: string;
    representation: ObjectRepresentation;
    objectKind: ObjectKind;
    objectIndex?: number;
    bucketBinding: ObjectCatalogBucketBinding;
    objectKey: string;
    keyVersion: number;
    checksumSha256?: string | null;
    totalBytes?: number | null;
    updatedAt?: number;
  }
): Promise<void> {
  const now = input.updatedAt ?? Date.now();
  const objectIndex = input.objectIndex ?? 0;
  const current = await adapter.queryOne<{ representations_json?: string | null }>(
    `SELECT representations_json
     FROM object_catalog
     WHERE id = ?
       AND tenant_id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [input.catalogId, input.tenantId]
  );
  if (!current) {
    return;
  }

  const representations = parseObjectCatalogRepresentations(current.representations_json);
  const targetIndex = representations.findIndex(
    (entry) =>
      entry.deleted_at === null &&
      entry.representation === input.representation &&
      entry.object_index === objectIndex
  );

  if (targetIndex >= 0) {
    representations[targetIndex] = {
      ...representations[targetIndex],
      object_kind: input.objectKind,
      bucket_binding: input.bucketBinding,
      object_key: input.objectKey,
      key_version: input.keyVersion,
      checksum_sha256: input.checksumSha256 ?? null,
      total_bytes: input.totalBytes ?? null,
    };
  } else {
    representations.push({
      id: generateCatalogRowId(),
      representation: input.representation,
      object_kind: input.objectKind,
      object_index: objectIndex,
      bucket_binding: input.bucketBinding,
      object_key: input.objectKey,
      key_version: input.keyVersion,
      checksum_sha256: input.checksumSha256 ?? null,
      total_bytes: input.totalBytes ?? null,
      created_at: now,
      deleted_at: null,
    });
  }

  const { primaryBucketBinding, primaryObjectKey } = selectPrimaryObject(representations);
  await adapter.execute(
    `UPDATE object_catalog
     SET primary_bucket_binding = ?,
         primary_object_key = ?,
         representations_json = ?,
         updated_at = ?
     WHERE id = ?
       AND tenant_id = ?
       AND deleted_at IS NULL`,
    [
      primaryBucketBinding,
      primaryObjectKey,
      JSON.stringify(representations),
      now,
      input.catalogId,
      input.tenantId,
    ]
  );
}

export async function updateObjectCatalogObject(
  adapter: DatabaseAdapter,
  input: UpdateObjectCatalogObjectInput
): Promise<void> {
  const now = input.updatedAt ?? Date.now();
  const representation = input.representation ?? 'canonical_json';
  const objectIndex = input.objectIndex ?? 0;

  const current = await adapter.queryOne<{ representations_json?: string | null }>(
    `SELECT representations_json
     FROM object_catalog
     WHERE id = ?
       AND tenant_id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [input.catalogId, input.tenantId]
  );
  if (!current) {
    return;
  }

  const representations = parseObjectCatalogRepresentations(current.representations_json);
  const targetIndex = representations.findIndex(
    (entry) =>
      entry.deleted_at === null &&
      entry.representation === representation &&
      entry.object_index === objectIndex
  );
  if (targetIndex >= 0) {
    const existing = representations[targetIndex];
    representations[targetIndex] = {
      ...existing,
      bucket_binding: input.bucketBinding ?? existing.bucket_binding,
      object_key: input.objectKey ?? existing.object_key,
      key_version: input.keyVersion,
      checksum_sha256: input.checksumSha256 ?? null,
      total_bytes: input.totalBytes ?? null,
    };
  }

  const { primaryBucketBinding, primaryObjectKey } = selectPrimaryObject(representations);
  await adapter.execute(
    `UPDATE object_catalog
     SET primary_bucket_binding = ?,
         primary_object_key = ?,
         representations_json = ?,
         updated_at = ?
     WHERE id = ?
       AND tenant_id = ?
       AND deleted_at IS NULL`,
    [
      primaryBucketBinding,
      primaryObjectKey,
      JSON.stringify(representations),
      now,
      input.catalogId,
      input.tenantId,
    ]
  );
}

export async function getObjectCatalogObjectRecord(
  adapter: DatabaseAdapter,
  tenantId: string,
  catalogId: string,
  representation: ObjectRepresentation = 'canonical_json',
  objectIndex: number = 0
): Promise<ObjectCatalogLookupResult | null> {
  const row = await adapter.queryOne<RawObjectCatalogQueryRow>(
    `SELECT
      oc.id AS catalog_id,
      oc.public_artifact_id,
      oc.tenant_id,
      oc.object_class,
      oc.primary_bucket_binding,
      oc.primary_object_key,
      oc.representations_json,
      oc.created_at AS catalog_created_at,
      oc.updated_at AS catalog_updated_at,
      oc.deleted_at AS catalog_deleted_at
    FROM object_catalog oc
    WHERE oc.tenant_id = ?
      AND oc.id = ?
      AND oc.deleted_at IS NULL
    LIMIT 1`,
    [tenantId, catalogId]
  );

  if (!row) {
    return null;
  }
  const logical = toLogicalRecord(row);
  if (!logical || logical.deletedAt !== null) {
    return null;
  }
  const matching = extractRepresentationsFromRow(row).find(
    (entry) =>
      entry.deleted_at === null &&
      entry.representation === representation &&
      entry.object_index === objectIndex
  );
  if (!matching) {
    return null;
  }

  return {
    logical,
    physical: toPhysicalRecord(logical.id, matching),
  };
}

export async function listObjectCatalogObjects(
  adapter: DatabaseAdapter,
  tenantId: string,
  catalogId: string,
  representation?: ObjectRepresentation
): Promise<ObjectCatalogListResult | null> {
  const rows = await adapter.query<RawObjectCatalogQueryRow>(
    `SELECT
      oc.id AS catalog_id,
      oc.public_artifact_id,
      oc.tenant_id,
      oc.object_class,
      oc.primary_bucket_binding,
      oc.primary_object_key,
      oc.representations_json,
      oc.created_at AS catalog_created_at,
      oc.updated_at AS catalog_updated_at,
      oc.deleted_at AS catalog_deleted_at
    FROM object_catalog oc
    WHERE oc.tenant_id = ?
      AND oc.id = ?
      AND oc.deleted_at IS NULL`,
    [tenantId, catalogId]
  );

  if (rows.length === 0) {
    return null;
  }

  const logical = toLogicalRecord(rows[0]);
  if (!logical || logical.deletedAt !== null) {
    return null;
  }

  const allEntries = rows.flatMap((row) => extractRepresentationsFromRow(row));
  const physical = allEntries
    .filter(
      (entry) =>
        entry.deleted_at === null &&
        (representation === undefined || entry.representation === representation)
    )
    .sort(
      (left, right) =>
        left.representation.localeCompare(right.representation) ||
        left.object_index - right.object_index
    )
    .map((entry) => toPhysicalRecord(logical.id, entry));

  if (physical.length === 0) {
    return null;
  }

  return {
    logical,
    physical,
  };
}

export async function getObjectCatalogObjectRecordByPublicArtifactId(
  adapter: DatabaseAdapter,
  tenantId: string,
  publicArtifactId: string,
  representation: ObjectRepresentation = 'canonical_json',
  objectIndex: number = 0
): Promise<ObjectCatalogLookupResult | null> {
  const row = await adapter.queryOne<RawObjectCatalogQueryRow>(
    `SELECT
      oc.id AS catalog_id,
      oc.public_artifact_id,
      oc.tenant_id,
      oc.object_class,
      oc.primary_bucket_binding,
      oc.primary_object_key,
      oc.representations_json,
      oc.created_at AS catalog_created_at,
      oc.updated_at AS catalog_updated_at,
      oc.deleted_at AS catalog_deleted_at
    FROM object_catalog oc
    WHERE oc.tenant_id = ?
      AND oc.public_artifact_id = ?
      AND oc.deleted_at IS NULL
    LIMIT 1`,
    [tenantId, publicArtifactId]
  );

  if (!row) {
    return null;
  }
  const logical = toLogicalRecord(row);
  if (!logical || logical.deletedAt !== null) {
    return null;
  }
  const matching = extractRepresentationsFromRow(row).find(
    (entry) =>
      entry.deleted_at === null &&
      entry.representation === representation &&
      entry.object_index === objectIndex
  );
  if (!matching) {
    return null;
  }

  return {
    logical,
    physical: toPhysicalRecord(logical.id, matching),
  };
}

export async function tombstoneObjectCatalogEntryForTenant(
  adapter: DatabaseAdapter,
  tenantId: string,
  catalogId: string,
  deletedAt: number = Date.now()
): Promise<void> {
  const current = await adapter.queryOne<{ representations_json?: string | null }>(
    `SELECT representations_json
     FROM object_catalog
     WHERE id = ?
       AND tenant_id = ?
     LIMIT 1`,
    [catalogId, tenantId]
  );

  if (current && typeof current.representations_json === 'string') {
    const tombstoned = parseObjectCatalogRepresentations(current.representations_json).map(
      (entry) => ({
        ...entry,
        deleted_at: entry.deleted_at ?? deletedAt,
      })
    );
    await adapter.execute(
      `UPDATE object_catalog
       SET deleted_at = COALESCE(deleted_at, ?),
           representations_json = ?,
           updated_at = ?
       WHERE id = ?
         AND tenant_id = ?`,
      [deletedAt, JSON.stringify(tombstoned), deletedAt, catalogId, tenantId]
    );
    return;
  }

  await adapter.execute(
    `UPDATE object_catalog
     SET deleted_at = COALESCE(deleted_at, ?),
         updated_at = ?
     WHERE id = ?
       AND tenant_id = ?`,
    [deletedAt, deletedAt, catalogId, tenantId]
  );
}

/**
 * System cleanup-plane API.
 *
 * This intentionally scans across tenants after rows have already been tombstoned by a
 * tenant-owned workflow. Do not use it for tenant-facing artifact reads or updates.
 */
export async function listDeletedObjectCatalogObjectsForSystemCleanup(
  adapter: DatabaseAdapter,
  options?: {
    bucketBinding?: ObjectCatalogBucketBinding;
    deletedBefore?: number;
    limit?: number;
  }
): Promise<DeletedObjectCatalogPhysicalRecord[]> {
  const params: unknown[] = [];
  const deletedBeforePredicate = options?.deletedBefore ? 'AND deleted_at <= ?' : '';
  if (options?.deletedBefore) {
    params.push(options.deletedBefore);
  }
  const limit =
    typeof options?.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit > 0
      ? Math.min(options.limit, 1000)
      : 100;

  const rows = await adapter.query<RawObjectCatalogQueryRow>(
    `SELECT
       id AS catalog_id,
       public_artifact_id,
       tenant_id,
       object_class,
       representations_json,
       deleted_at
     FROM object_catalog
     WHERE deleted_at IS NOT NULL
       ${deletedBeforePredicate}
     ORDER BY deleted_at ASC`,
    params
  );

  const expanded: DeletedObjectCatalogPhysicalRecord[] = [];
  for (const row of rows) {
    const catalogId = row.catalog_id ?? row.id;
    const rowDeletedAt = row.deleted_at ?? row.catalog_deleted_at ?? null;
    if (!catalogId || !isObjectClass(row.object_class)) {
      continue;
    }
    for (const entry of extractRepresentationsFromRow(row)) {
      const effectiveDeletedAt = entry.deleted_at ?? rowDeletedAt;
      if (effectiveDeletedAt === null) {
        continue;
      }
      if (options?.bucketBinding && entry.bucket_binding !== options.bucketBinding) {
        continue;
      }
      if (options?.deletedBefore && effectiveDeletedAt > options.deletedBefore) {
        continue;
      }
      expanded.push({
        physicalId: entry.id,
        catalogId,
        publicArtifactId: row.public_artifact_id,
        tenantId: row.tenant_id,
        objectClass: row.object_class,
        bucketBinding: entry.bucket_binding,
        objectKey: entry.object_key,
        representation: entry.representation,
        objectKind: entry.object_kind,
        chunkIndex: entry.object_index,
        deletedAt: effectiveDeletedAt,
      });
    }
  }

  return expanded
    .sort(
      (left, right) =>
        left.deletedAt - right.deletedAt || (left.chunkIndex ?? 0) - (right.chunkIndex ?? 0)
    )
    .slice(0, limit);
}

/**
 * System cleanup-plane API.
 *
 * Deletes physical catalog representations selected by listDeletedObjectCatalogObjectsForSystemCleanup().
 * Tenant-facing callers must not pass arbitrary IDs into this function.
 */
export async function purgeDeletedObjectCatalogObjectsForSystemCleanup(
  adapter: DatabaseAdapter,
  physicalIds: string[]
): Promise<number> {
  if (physicalIds.length === 0) {
    return 0;
  }

  const targetIds = new Set(physicalIds);
  const deletedCatalogs = await adapter.query<{
    id: string;
    representations_json?: string | null;
  }>(
    `SELECT id, representations_json
     FROM object_catalog
     WHERE deleted_at IS NOT NULL`,
    []
  );

  let purged = 0;
  for (const row of deletedCatalogs) {
    const entries = parseObjectCatalogRepresentations(row.representations_json);
    const remaining = entries.filter((entry) => !targetIds.has(entry.id));
    const removedCount = entries.length - remaining.length;
    if (removedCount === 0 && entries.length > 0) {
      continue;
    }
    purged += removedCount;
    if (remaining.length === 0) {
      await adapter.execute('DELETE FROM object_catalog WHERE id = ?', [row.id]);
    } else {
      const { primaryBucketBinding, primaryObjectKey } = selectPrimaryObject(remaining);
      await adapter.execute(
        `UPDATE object_catalog
         SET primary_bucket_binding = ?,
             primary_object_key = ?,
             representations_json = ?
         WHERE id = ?`,
        [primaryBucketBinding, primaryObjectKey, JSON.stringify(remaining), row.id]
      );
    }
  }

  return purged;
}

export function isObjectClass(value: string): value is ObjectClass {
  return (OBJECT_CLASSES as readonly string[]).includes(value);
}

export function isObjectRepresentation(value: string): value is ObjectRepresentation {
  return (OBJECT_REPRESENTATIONS as readonly string[]).includes(value);
}

export function isObjectKind(value: string): value is ObjectKind {
  return (OBJECT_KINDS as readonly string[]).includes(value);
}
