import { describe, expect, it } from 'vitest';
import {
  loadRuntimeMappingGraph,
  resolveRuntimeIdentityMappingBinding,
} from '../identity-mapping-runtime-resolver';
import { parseStoredAuthoringGraph } from '../mapping-graph-snapshot';
import { openAdminDatabase, seedMapping, sqliteAdapter } from './identity-mapping-sqlite-fixture';

describe('a transform step that takes no input edge', () => {
  it('is read with no input edge and the output target it names itself', async () => {
    const db = openAdminDatabase();
    seedMapping(db, { owner: 'tenant-a', id: 'a' });
    const target = { side: 'destination', namespace: 'oidc.claim', path: 'sub' };
    const row = db
      .prepare(
        `SELECT authoring_graph_json FROM field_mapping_versions WHERE tenant_id='tenant-a' AND id='ver-a'`
      )
      .get() as { authoring_graph_json: string };
    const storedGraph = parseStoredAuthoringGraph(row.authoring_graph_json);
    storedGraph.rules.push({
      id: 'identifier-rule',
      rule_key: 'identifier',
      rule_kind: 'mapping',
      action: 'allow',
      priority: 0,
      scope_json: null,
      condition_json: null,
      metadata_json: null,
      output_edge_id: null,
      output_step_id: 'step-identifier',
      target_ref_json: JSON.stringify(target),
      created_at: 1,
      updated_at: 1,
      edges: [],
      steps: [
        {
          id: 'step-identifier',
          step_order: 0,
          operation: 'persistent_identifier',
          parameters_json: '{"input":"account","format":"plain","algorithm":"authrim_sha256"}',
          created_at: 1,
          updated_at: 1,
          inputs: [],
        },
      ],
    });
    db.prepare(
      `UPDATE field_mapping_versions SET authoring_graph_json=? WHERE tenant_id='tenant-a' AND id='ver-a'`
    ).run(JSON.stringify(storedGraph));

    const graph = await loadRuntimeMappingGraph(sqliteAdapter(db), 'tenant-a', 'ver-a');
    const identifier = graph.transforms.find((step) => step.id === 'step-identifier');
    expect(identifier).toMatchObject({
      operation: 'persistent_identifier',
      inputEdgeIds: [],
      outputTargetRef: target,
    });
    // A step on an edge still writes where its edge does.
    const trim = graph.transforms.find((step) => step.operation === 'trim');
    expect(trim?.inputEdgeIds).toHaveLength(1);
    expect(trim?.outputTargetRef.path).not.toBe('sub');
  });

  it('counts the Destination Profile a step names as its own output target', async () => {
    const db = openAdminDatabase();
    seedMapping(db, { owner: 'tenant-a', id: 'a' });
    // The version's only output is the identifier step: no edge, no other step.
    const target = {
      side: 'destination',
      profileId: 'profile-a',
      namespace: 'oidc.claim',
      path: 'sub',
    };
    const row = db
      .prepare(
        `SELECT authoring_graph_json FROM field_mapping_versions WHERE tenant_id='tenant-a' AND id='ver-a'`
      )
      .get() as { authoring_graph_json: string };
    const storedGraph = parseStoredAuthoringGraph(row.authoring_graph_json);
    storedGraph.rules[0].edges = [];
    storedGraph.rules[0].output_edge_id = null;
    storedGraph.rules[0].output_step_id = 'step-identifier';
    storedGraph.rules[0].target_ref_json = JSON.stringify(target);
    storedGraph.rules[0].steps = [
      {
        id: 'step-identifier',
        step_order: 0,
        operation: 'persistent_identifier',
        parameters_json: '{"input":"account","format":"plain","algorithm":"authrim_sha256"}',
        created_at: 1,
        updated_at: 1,
        inputs: [],
      },
    ];
    db.prepare(
      `UPDATE field_mapping_versions SET authoring_graph_json=? WHERE tenant_id='tenant-a' AND id='ver-a'`
    ).run(JSON.stringify(storedGraph));
    const adapter = sqliteAdapter(db);
    const base = { tenantId: 'tenant-a', protocol: 'oidc', role: 'op' } as const;
    // Found by the profile it releases into, and the profile is the one binding the release.
    const byProfile = await resolveRuntimeIdentityMappingBinding(adapter, {
      ...base,
      destinationProfileId: 'profile-a',
    });
    expect(byProfile?.destinationProfileIds).toEqual(['profile-a']);
    expect(byProfile?.destinationProfileId).toBe('profile-a');
    expect(byProfile?.transforms.map((step) => step.id)).toEqual(['step-identifier']);
    // Named directly: the same single profile, not "no profile".
    const named = await resolveRuntimeIdentityMappingBinding(adapter, {
      ...base,
      fieldMappingSetId: 'set-a',
    });
    expect(named?.destinationProfileIds).toEqual(['profile-a']);
  });
});
