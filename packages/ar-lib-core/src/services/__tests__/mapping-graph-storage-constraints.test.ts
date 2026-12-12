import { describe, expect, it } from 'vitest';
import {
  assertStoredAuthoringGraphInvariants,
  parseStoredAuthoringGraph,
} from '../mapping-graph-snapshot';
import { openAdminDatabase, seedMapping } from './identity-mapping-sqlite-fixture';

describe('persisted mapping input constraints', () => {
  it.each(['version', 'set'])(
    'cascades version and graph removal when deleting its %s',
    (parent) => {
      const db = openAdminDatabase();
      try {
        seedMapping(db, { owner: 'tenant-a', id: 'a' });
        db.exec('PRAGMA foreign_keys=ON');
        const table = parent === 'version' ? 'field_mapping_versions' : 'field_mapping_sets';
        const id = parent === 'version' ? 'ver-a' : 'set-a';
        db.prepare(`DELETE FROM ${table} WHERE tenant_id=? AND id=?`).run('tenant-a', id);
        expect(
          db
            .prepare('SELECT count(*) AS count FROM field_mapping_versions WHERE tenant_id=?')
            .get('tenant-a')
        ).toEqual({ count: 0 });
      } finally {
        db.close();
      }
    }
  );

  it.each(['edge', 'step', 'tenant'])(
    'refuses imported cross-owner %s references on authoring graph validation',
    (reference) => {
      const db = openAdminDatabase();
      try {
        seedMapping(db, { owner: 'tenant-a', id: 'a' });
        const ownerB = reference === 'tenant' ? 'tenant-b' : 'tenant-a';
        seedMapping(db, { owner: ownerB, id: 'b' });
        const rowA = db
          .prepare(
            "SELECT authoring_graph_json FROM field_mapping_versions WHERE tenant_id='tenant-a' AND id='ver-a'"
          )
          .get() as { authoring_graph_json: string };
        const rowB = db
          .prepare(
            'SELECT authoring_graph_json FROM field_mapping_versions WHERE tenant_id=? AND id=?'
          )
          .get(ownerB, 'ver-b') as { authoring_graph_json: string };
        const baseGraph = parseStoredAuthoringGraph(rowA.authoring_graph_json);
        const otherGraph = parseStoredAuthoringGraph(rowB.authoring_graph_json);
        if (reference !== 'tenant') {
          baseGraph.rules.push({ ...otherGraph.rules[0], rule_key: 'rule-b' });
        }
        expect(() => assertStoredAuthoringGraphInvariants(baseGraph)).not.toThrow();

        const edge = reference === 'step' ? null : 'edge-b-0';
        const step = reference === 'step' ? 'transform-b' : null;

        const withInsertedInput = structuredClone(baseGraph);
        withInsertedInput.rules[0].steps[0].inputs.push({
          position: 1,
          edge_id: edge,
          input_step_id: step,
          name: null,
        });
        expect(() => assertStoredAuthoringGraphInvariants(withInsertedInput)).toThrow(
          'same tenant and rule'
        );

        const withUpdatedInput = structuredClone(baseGraph);
        withUpdatedInput.rules[0].steps[0].inputs[0] = {
          position: 0,
          edge_id: edge,
          input_step_id: step,
          name: null,
        };
        expect(() => assertStoredAuthoringGraphInvariants(withUpdatedInput)).toThrow(
          'same tenant and rule'
        );
      } finally {
        db.close();
      }
    }
  );
});
