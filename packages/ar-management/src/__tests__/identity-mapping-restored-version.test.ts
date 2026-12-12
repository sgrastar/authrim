import { describe, expect, it } from 'vitest';
import { resolveRuntimeIdentityMappingBinding } from '@authrim/ar-lib-core';
import {
  restoreMappingVersionRow,
  runtimeMappingSnapshotMatches,
} from '@authrim/ar-lib-core/services/mapping-snapshot-equivalence';
import { sqliteSnapshotRowInsert } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-row-codec';
import { IdentityMappingControlPlaneRepository } from '../identity-mapping-control-plane';
import { openAdminDatabase, sqliteAdapter } from './helpers/admin-authority-fixture';

describe('restored mapping version provenance', () => {
  it.each([false, true])(
    'never revives historical pins when the bundle omits every snapshot (deny changed to allow=%s)',
    async (changedAction) => {
      const source = openAdminDatabase();
      const target = openAdminDatabase();
      try {
        const tenantId = 'restored-version-tenant';
        const sourceAdapter = sqliteAdapter(source);
        const original = new IdentityMappingControlPlaneRepository(sourceAdapter);
        const catalog = await original.createCatalog(tenantId, {
          catalogKey: 'restored-fields',
          displayName: 'Restored fields',
          versionLabel: 'v1',
          entries: ['input', 'output'].map((name) => ({
            id: name,
            namespace: 'authrim.profile',
            path: `attributes.${name}`,
            valueType: 'string',
            cardinality: 'single',
            classification: 'internal',
            targetType: 'canonical',
          })),
        });
        const set = await original.createFieldMappingSet(tenantId, {
          fieldMappingKey: 'restore-pin',
          displayName: 'Restore pin',
        });
        const targetRef = {
          side: 'canonical',
          namespace: 'authrim.profile',
          path: 'attributes.output',
        };
        const version = await original.createFieldMappingVersion(tenantId, set.id, {
          versionLabel: 'v1',
          rules: [
            {
              ruleKey: 'policy',
              ruleKind: 'mapping',
              action: 'deny',
              targetRef,
              edges: [
                {
                  sourceRef: {
                    side: 'source',
                    namespace: 'authrim.profile',
                    path: 'attributes.input',
                  },
                  targetRef,
                },
              ],
              output: { edgeIndex: 0 },
            },
          ],
        });
        await original.publishFieldMappingVersion(tenantId, set.id, version.id);
        const pinned = await original.compileFieldMappingVersion(tenantId, set.id, version.id, {
          catalogVersionId: catalog.activeVersion.id,
        });
        if (changedAction) {
          // The attacker retains IDs and authoring/catalog hashes but changes unbound policy.
          const currentGraph = source
            .prepare('SELECT authoring_graph_json FROM field_mapping_versions WHERE id=?')
            .get(version.id) as { authoring_graph_json: string };
          const parsedGraph = JSON.parse(currentGraph.authoring_graph_json) as {
            rules: Array<Record<string, unknown>>;
          };
          parsedGraph.rules[0].action = 'allow';
          source
            .prepare('UPDATE field_mapping_versions SET authoring_graph_json=? WHERE id=?')
            .run(JSON.stringify(parsedGraph), version.id);
        }
        source
          .prepare(
            `UPDATE field_mapping_versions
                SET restore_id=?,
                    compiled_snapshots_json='[]',
                    dependency_graphs_json='[]',
                    active_snapshot_id=NULL,
                    compiled_snapshot_hash=NULL,
                    compiled_snapshot_state=NULL
              WHERE id=?`
          )
          .run('uploaded-restore-id', version.id);

        // The bundle contains its version and graph, with both snapshot datasets entirely empty.
        for (const table of [
          'schema_catalogs',
          'schema_catalog_versions',
          'field_mapping_sets',
          'field_mapping_versions',
        ]) {
          const rows = await sourceAdapter.query<Record<string, string | number | null>>(
            `SELECT * FROM ${table} WHERE tenant_id=?`,
            [tenantId]
          );
          for (const row of rows) {
            let rowJson = JSON.stringify(
              Object.fromEntries(
                Object.entries(row).map(([column, value]) => [
                  column,
                  value === null
                    ? ['null', null]
                    : [typeof value === 'number' ? 'integer' : 'text', String(value)],
                ])
              )
            );
            if (table === 'field_mapping_versions')
              rowJson = await restoreMappingVersionRow(
                { operation: { id: 'destination-owned-restore' } },
                rowJson
              );
            const insert = sqliteSnapshotRowInsert(table, Object.keys(row), rowJson);
            target.prepare(insert.sql).run(...insert.params);
          }
        }
        expect(
          target
            .prepare(
              'SELECT compiled_snapshots_json, dependency_graphs_json FROM field_mapping_versions'
            )
            .get()
        ).toEqual({
          compiled_snapshots_json: '[]',
          dependency_graphs_json: '[]',
        });
        expect(
          target.prepare('SELECT restore_id,field_mapping_hash FROM field_mapping_versions').get()
        ).toEqual({
          restore_id: 'destination-owned-restore',
          field_mapping_hash: version.fieldMappingHash,
        });

        const adapter = sqliteAdapter(target);
        const restored = new IdentityMappingControlPlaneRepository(adapter);
        const replacement = await restored.compileFieldMappingVersion(
          tenantId,
          set.id,
          version.id,
          {
            catalogVersionId: catalog.activeVersion.id,
          }
        );
        await restored.activateFieldMappingVersion(tenantId, set.id, version.id, {
          snapshotId: replacement.id,
          holderId: 'restore-test',
          activationScope: { protocol: 'oidc', role: 'op' },
        });
        const binding = await resolveRuntimeIdentityMappingBinding(adapter, {
          tenantId,
          protocol: 'oidc',
          role: 'op',
          fieldMappingSetId: set.id,
        });
        if (!binding) throw new Error('Restored graph was not loaded');
        expect(binding.fieldMappingSet.rules[0].action).toBe(changedAction ? 'allow' : 'deny');
        expect(runtimeMappingSnapshotMatches(binding, pinned.snapshotHash)).toBe(false);
        expect(runtimeMappingSnapshotMatches(binding, replacement.snapshotHash)).toBe(true);
        // Removing all snapshot history again must never remove the version's restore record.
        target.exec(
          `UPDATE field_mapping_versions
              SET compiled_snapshots_json='[]',
                  dependency_graphs_json='[]',
                  active_snapshot_id=NULL,
                  compiled_snapshot_hash=NULL,
                  compiled_snapshot_state=NULL`
        );
        const later = await restored.compileFieldMappingVersion(tenantId, set.id, version.id, {
          catalogVersionId: catalog.activeVersion.id,
        });
        expect(later.snapshotHash).not.toBe(pinned.snapshotHash);
        expect(later.snapshotHash).not.toBe(replacement.snapshotHash);
        const storedVersion = await adapter.queryOne<{ dependency_graphs_json: string }>(
          'SELECT dependency_graphs_json FROM field_mapping_versions WHERE id=?',
          [version.id]
        );
        const dependencyGraphs = storedVersion
          ? (JSON.parse(storedVersion.dependency_graphs_json) as Array<{ graph_json: string }>)
          : [];
        if (dependencyGraphs.length === 0) throw new Error('Compiled graph was not stored');
        const material: unknown = JSON.parse(dependencyGraphs[0].graph_json);
        expect(material).toMatchObject({
          restoreId: 'destination-owned-restore',
          restoredCompilationId: later.id,
        });
      } finally {
        source.close();
        target.close();
      }
    }
  );
});
