import { describe, expect, it } from 'vitest';
import { evaluateMappingRule } from '@authrim/ar-lib-field-mapping/authoring';
import { loadRuntimeMappingGraph } from '../identity-mapping-runtime-resolver';
import { parseStoredAuthoringGraph } from '../mapping-graph-snapshot';
import { openAdminDatabase, seedMapping, sqliteAdapter } from './identity-mapping-sqlite-fixture';

function storedGroup(match: unknown) {
  const db = openAdminDatabase();
  seedMapping(db, { owner: 'tenant-a', id: 'a' });
  const row = db
    .prepare(
      `SELECT authoring_graph_json FROM field_mapping_versions WHERE tenant_id='tenant-a' AND id='ver-a'`
    )
    .get() as { authoring_graph_json: string };
  const graph = parseStoredAuthoringGraph(row.authoring_graph_json);
  const step = graph.rules[0].steps.find((item) => item.id === 'transform-a');
  if (!step) throw new Error('Expected seeded transform-a step');
  step.operation = 'conditional';
  step.parameters_json = JSON.stringify({
    condition: JSON.stringify({
      kind: 'group',
      match,
      children: [{ kind: 'rule', field: 'department', operator: 'eq', value: 'Engineering' }],
    }),
    valueType: 'as_text',
    thenValue: 'member',
    elseMode: 'fixed',
    elseValue: 'not-member',
  });
  step.inputs = [
    { position: 0, edge_id: 'edge-a-0', input_step_id: null, name: 'value' },
    { position: 1, edge_id: 'edge-a-0', input_step_id: null, name: 'field:department' },
  ];
  db.prepare(
    `UPDATE field_mapping_versions SET authoring_graph_json=? WHERE tenant_id='tenant-a' AND id='ver-a'`
  ).run(JSON.stringify(graph));
  return db;
}

describe('stored condition group match validation', () => {
  it.each(
    [['all'], ['any'], ['none'], [['all']], [], null, 0, true, {}, { match: 'all' }].map(
      (match) => ({ match })
    )
  )('refuses non-string group match $match on load', async ({ match }) => {
    const db = storedGroup(match);
    try {
      await expect(loadRuntimeMappingGraph(sqliteAdapter(db), 'tenant-a', 'ver-a')).rejects.toThrow(
        'invalid_transform: stored graph is invalid'
      );
    } finally {
      db.close();
    }
  });

  it.each([
    { match: 'all', expected: 'member' },
    { match: 'any', expected: 'member' },
    { match: 'none', expected: 'not-member' },
  ])('loads and evaluates valid $match', async ({ match, expected }) => {
    const db = storedGroup(match);
    try {
      const loaded = await loadRuntimeMappingGraph(sqliteAdapter(db), 'tenant-a', 'ver-a');
      const graph = loaded.graphRules[0];
      const evaluated = evaluateMappingRule({
        rule: graph,
        sourceValues: [{ sourceRef: graph.edges[0].sourceRef, value: 'Engineering' }],
      });
      expect(evaluated.reasons).toEqual([]);
      expect(evaluated.output).toMatchObject({ kind: 'value', envelope: { value: expected } });
    } finally {
      db.close();
    }
  });
});
