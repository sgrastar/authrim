import { describe, expect, it } from 'vitest';
import {
  createObjectCatalogEntry,
  getObjectCatalogObjectRecordByPublicArtifactId,
  getObjectCatalogObjectRecord,
  listObjectCatalogObjects,
  listDeletedObjectCatalogObjectsForSystemCleanup,
  OBJECT_CLASSES,
  OBJECT_KINDS,
  OBJECT_REPRESENTATIONS,
  purgeDeletedObjectCatalogObjectsForSystemCleanup,
  generatePublicArtifactId,
  isObjectClass,
  isObjectKind,
  isObjectRepresentation,
  tombstoneObjectCatalogEntryForTenant,
} from '../object-catalog.ts';

describe('object-catalog helpers', () => {
  it('generates opaque public artifact identifiers', () => {
    const artifactId = generatePublicArtifactId();
    expect(artifactId).toMatch(/^oa_[0-9a-f]{32}$/);
  });

  it('validates known object classes', () => {
    for (const value of OBJECT_CLASSES) {
      expect(isObjectClass(value)).toBe(true);
    }
    expect(isObjectClass('unknown')).toBe(false);
  });

  it('validates known representations and kinds', () => {
    for (const value of OBJECT_REPRESENTATIONS) {
      expect(isObjectRepresentation(value)).toBe(true);
    }
    for (const value of OBJECT_KINDS) {
      expect(isObjectKind(value)).toBe(true);
    }
    expect(isObjectRepresentation('random')).toBe(false);
    expect(isObjectKind('blob')).toBe(false);
  });

  it('creates and resolves logical and physical object catalog records', async () => {
    const state = {
      logical: [] as Array<Record<string, unknown>>,
    };
    const adapter = {
      execute: async (sql: string, params: unknown[]) => {
        if (sql.includes('INSERT INTO object_catalog')) {
          state.logical.push({
            id: params[0],
            public_artifact_id: params[1],
            tenant_id: params[2],
            object_class: params[3],
            primary_bucket_binding: params[4],
            primary_object_key: params[5],
            representations_json: params[6],
            created_at: params[7],
            updated_at: params[8],
            deleted_at: null,
          });
        } else if (sql.includes('UPDATE object_catalog') && sql.includes('deleted_at = COALESCE')) {
          if (sql.includes('representations_json = ?')) {
            const deletedAt = params[0] as number;
            const representationsJson = params[1] as string;
            const updatedAt = params[2] as number;
            const catalogId = params[3];
            const tenantId = params[4];
            state.logical = state.logical.map((row) =>
              row.id === catalogId && row.tenant_id === tenantId
                ? {
                    ...row,
                    deleted_at: row.deleted_at ?? deletedAt,
                    representations_json: representationsJson,
                    updated_at: updatedAt,
                  }
                : row
            );
          } else {
            const deletedAt = params[0] as number;
            const updatedAt = params[1] as number;
            const catalogId = params[2];
            const tenantId = params[3];
            state.logical = state.logical.map((row) =>
              row.id === catalogId && row.tenant_id === tenantId
                ? { ...row, deleted_at: row.deleted_at ?? deletedAt, updated_at: updatedAt }
                : row
            );
          }
        } else if (sql.includes('UPDATE object_catalog')) {
          const primaryBucket = params[0];
          const primaryKey = params[1];
          const representationsJson = params[2];
          const catalogId = params[params.length - 1];
          state.logical = state.logical.map((row) =>
            row.id === catalogId
              ? {
                  ...row,
                  primary_bucket_binding: primaryBucket,
                  primary_object_key: primaryKey,
                  representations_json: representationsJson,
                }
              : row
          );
        } else if (sql.includes('DELETE FROM object_catalog')) {
          const catalogId = params[0];
          state.logical = state.logical.filter((row) => row.id !== catalogId);
        }
        return { rowsAffected: 1 };
      },
      queryOne: async (sql: string, params: unknown[]) => {
        if (sql.includes('SELECT representations_json')) {
          const catalogId = params[0];
          const tenantId = params[1];
          const row = state.logical.find(
            (item) => item.id === catalogId && item.tenant_id === tenantId
          );
          return row ? { representations_json: row.representations_json } : null;
        }
        const tenantId = params[0];
        const identifier = params[1];
        const logical =
          state.logical.find(
            (row) => row.id === identifier && row.tenant_id === tenantId && row.deleted_at === null
          ) ??
          state.logical.find(
            (row) =>
              row.public_artifact_id === identifier &&
              row.tenant_id === tenantId &&
              row.deleted_at === null
          );
        if (!logical) {
          return null;
        }
        return {
          catalog_id: logical.id,
          public_artifact_id: logical.public_artifact_id,
          tenant_id: logical.tenant_id,
          object_class: logical.object_class,
          primary_bucket_binding: logical.primary_bucket_binding,
          primary_object_key: logical.primary_object_key,
          representations_json: logical.representations_json,
          catalog_created_at: logical.created_at,
          catalog_updated_at: logical.updated_at,
          catalog_deleted_at: logical.deleted_at,
        };
      },
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('WHERE deleted_at IS NOT NULL')) {
          return state.logical
            .filter((row) => row.deleted_at !== null)
            .map((row) => ({
              id: row.id,
              catalog_id: row.id,
              public_artifact_id: row.public_artifact_id,
              tenant_id: row.tenant_id,
              object_class: row.object_class,
              representations_json: row.representations_json,
              deleted_at: row.deleted_at,
            }));
        }

        const tenantId = params?.[0];
        const catalogId = params?.[1];
        return state.logical
          .filter(
            (row) => row.id === catalogId && row.tenant_id === tenantId && row.deleted_at === null
          )
          .map((logical) => ({
            catalog_id: logical.id,
            public_artifact_id: logical.public_artifact_id,
            tenant_id: logical.tenant_id,
            object_class: logical.object_class,
            primary_bucket_binding: logical.primary_bucket_binding,
            primary_object_key: logical.primary_object_key,
            representations_json: logical.representations_json,
            catalog_created_at: logical.created_at,
            catalog_updated_at: logical.updated_at,
            catalog_deleted_at: logical.deleted_at,
          }));
      },
    } as Parameters<typeof createObjectCatalogEntry>[0];

    const { catalogId, publicArtifactId } = await createObjectCatalogEntry(adapter, {
      tenantId: 'tenant-1',
      objectClass: 'user_export',
      objects: [
        {
          representation: 'canonical_json',
          objectKind: 'single',
          bucketBinding: 'EXPORT_ARTIFACTS',
          objectKey: 'exports/tenant-1/report.json',
          keyVersion: 1,
          checksumSha256: 'abc123',
          totalBytes: 128,
        },
      ],
    });

    const record = await getObjectCatalogObjectRecord(adapter, 'tenant-1', catalogId);
    expect(record).not.toBeNull();
    expect(record?.logical.publicArtifactId).toBe(publicArtifactId);
    expect(record?.logical.objectClass).toBe('user_export');
    expect(record?.physical.bucketBinding).toBe('EXPORT_ARTIFACTS');
    expect(record?.physical.objectKey).toBe('exports/tenant-1/report.json');

    const byPublicId = await getObjectCatalogObjectRecordByPublicArtifactId(
      adapter,
      'tenant-1',
      publicArtifactId
    );
    expect(byPublicId?.logical.id).toBe(catalogId);

    const byTenantPublicId = await getObjectCatalogObjectRecordByPublicArtifactId(
      adapter,
      'tenant-1',
      publicArtifactId,
      'canonical_json',
      0
    );
    expect(byTenantPublicId?.logical.id).toBe(catalogId);

    const wrongTenantPublicId = await getObjectCatalogObjectRecordByPublicArtifactId(
      adapter,
      'tenant-2',
      publicArtifactId,
      'canonical_json',
      0
    );
    expect(wrongTenantPublicId).toBeNull();

    const listed = await listObjectCatalogObjects(adapter, 'tenant-1', catalogId);
    expect(listed?.logical.publicArtifactId).toBe(publicArtifactId);
    expect(listed?.physical).toHaveLength(1);

    await tombstoneObjectCatalogEntryForTenant(adapter, 'tenant-1', catalogId, 1_700_000_123_000);
    const deleted = await listDeletedObjectCatalogObjectsForSystemCleanup(adapter);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.catalogId).toBe(catalogId);
    expect(deleted[0]?.objectKey).toBe('exports/tenant-1/report.json');

    const purged = await purgeDeletedObjectCatalogObjectsForSystemCleanup(adapter, [
      deleted[0].physicalId,
    ]);
    expect(purged).toBe(1);
    expect(await listDeletedObjectCatalogObjectsForSystemCleanup(adapter)).toHaveLength(0);
    expect(state.logical).toHaveLength(0);
  });
});
