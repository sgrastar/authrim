import { describe, expect, it } from 'vitest';
import { resolveRuntimeIdentityMappingBinding } from '../identity-mapping-runtime-resolver';
import {
  parseStoredJsonArray,
  type StoredCompiledMappingSnapshot,
} from '../mapping-graph-snapshot';
import {
  restoredMappingSnapshotRow,
  runtimeMappingSnapshotMatches,
} from '../mapping-snapshot-equivalence';
import { openAdminDatabase, seedMapping, sqliteAdapter } from './identity-mapping-sqlite-fixture';

describe('persisted snapshot equivalence resolution', () => {
  it.each([
    'exact-active-row',
    'same-content',
    'tampered-bundle',
    'changed-policy',
    'different-tenant',
    'different-version',
    'forged-compilation',
  ])(
    'recognizes only the migrated tenant/version/hash after recompilation: %s',
    async (scenario) => {
      const db = openAdminDatabase();
      try {
        seedMapping(db, { owner: 'tenant-a', id: 'a' });
        const exactRow = ['exact-active-row', 'tampered-bundle', 'forged-compilation'].includes(
          scenario
        );
        const verRow = db
          .prepare(
            "SELECT compiled_snapshots_json FROM field_mapping_versions WHERE tenant_id='tenant-a' AND id='ver-a'"
          )
          .get() as { compiled_snapshots_json: string };
        let snapshots = parseStoredJsonArray<StoredCompiledMappingSnapshot>(
          verRow.compiled_snapshots_json
        );
        const migratedMetadata = JSON.stringify({
          dependencyGraphId:
            scenario === 'forged-compilation'
              ? 'dependency_graph_user_metadata'
              : 'graph_023_snap-a',
          graphMigration023: { previousSnapshotHash: 'legacy', snapshotHash: 'snapshot-a' },
        });
        snapshots[0] = {
          ...snapshots[0],
          lifecycle_state: exactRow ? 'active' : 'retired',
          metadata_json: migratedMetadata,
        };
        let activeSnapshotHash = 'snapshot-a';
        if (!exactRow) {
          activeSnapshotHash = scenario === 'changed-policy' ? 'changed' : 'snapshot-a';
          snapshots.push({
            id: 'new-snapshot',
            catalog_version_id: 'catalog-a',
            snapshot_hash: activeSnapshotHash,
            compatibility_range: null,
            artifact_ref: null,
            lifecycle_state: 'active',
            compiled_at: 2,
            activated_at: 100,
            expires_at: null,
            metadata_json: '{}',
          });
        }
        if (scenario === 'different-tenant') {
          seedMapping(db, { owner: 'other-tenant', id: 'other-tenant-map' });
          db.prepare(
            "UPDATE field_mapping_versions SET compiled_snapshots_json=? WHERE tenant_id='other-tenant' AND id='ver-other-tenant-map'"
          ).run(JSON.stringify([{ ...snapshots[0], lifecycle_state: 'active' }]));
          snapshots = snapshots.filter((snap) => snap.id !== 'snap-a');
        }
        if (scenario === 'different-version') {
          seedMapping(db, { owner: 'tenant-a', id: 'other' });
          db.prepare(
            "UPDATE field_mapping_versions SET compiled_snapshots_json=? WHERE tenant_id='tenant-a' AND id='ver-other'"
          ).run(JSON.stringify([{ ...snapshots[0], lifecycle_state: 'active' }]));
          snapshots = snapshots.filter((snap) => snap.id !== 'snap-a');
        }
        if (scenario === 'tampered-bundle') {
          const metadata = snapshots[0].metadata_json;
          const restored: unknown = JSON.parse(
            restoredMappingSnapshotRow(JSON.stringify({ metadata_json: ['text', metadata] }))
          );
          const restoredMetadata: unknown = Reflect.get(Object(restored), 'metadata_json');
          if (!Array.isArray(restoredMetadata) || typeof restoredMetadata[1] !== 'string')
            throw new Error('restored metadata missing');
          snapshots[0] = { ...snapshots[0], metadata_json: restoredMetadata[1] };
        }
        db.prepare(
          "UPDATE field_mapping_versions SET compiled_snapshots_json=?, compiled_snapshot_hash=? WHERE tenant_id='tenant-a' AND id='ver-a'"
        ).run(JSON.stringify(snapshots), activeSnapshotHash);

        const binding = await resolveRuntimeIdentityMappingBinding(sqliteAdapter(db), {
          tenantId: 'tenant-a',
          protocol: 'oidc',
          role: 'op',
          fieldMappingSetId: 'set-a',
          fieldMappingVersionId: 'ver-a',
        });
        expect(binding).not.toBeNull();
        if (!binding) throw new Error('binding missing');
        expect(runtimeMappingSnapshotMatches(binding, 'legacy')).toBe(
          scenario === 'exact-active-row'
        );
      } finally {
        db.close();
      }
    }
  );
});
