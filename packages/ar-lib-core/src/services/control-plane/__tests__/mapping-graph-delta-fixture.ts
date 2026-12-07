import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { readMigrationSource } from '../../../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../../migrations/sql-portability';
import { mappingGraphMigrationSuffix } from '../../mapping-graph-migration';
import { mappingGraphMaterialSql } from '../../mapping-graph-snapshot';

/**
 * A 0.5.0 Admin database with stored mapping sets, and the 0.5.1 Admin delta that consolidates
 * 023_mapping_rule_graph.sql. Shared by the setup runner and control-plane engine tests.
 */
export const ADMIN = new URL('../../../../../../migrations/admin/d1/', import.meta.url);
export const render = (sql: string) => renderPortableMigrationSql(sql, 'sqlite');
export const DELTA = '002_0_5_1_admin_delta.sql';
export const delta = render(readFileSync(new URL(DELTA, ADMIN), 'utf8'));

/** The 0.5.0 Admin baseline with a stored mapping set: a trimmed edge, a direct edge, a snapshot. */
export function baseline(): DatabaseSync {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  db.exec(render(readFileSync(new URL('001_0_5_0_admin_baseline.sql', ADMIN), 'utf8')));
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`INSERT INTO field_mapping_sets (id,tenant_id,field_mapping_key,display_name,created_at,updated_at)
      VALUES ('set','default','set','Set',1,1);
    INSERT INTO field_mapping_versions (id,tenant_id,field_mapping_set_id,version_label,lifecycle_state,field_mapping_hash,created_at,updated_at)
      VALUES ('v','default','set','1','active','mapping-hash',1,1);
    INSERT INTO field_catalog_versions (id,tenant_id,catalog_id,version_label,bundle_hash,created_at,updated_at)
      VALUES ('catalog','default','catalog','1','catalog-hash',1,1);
    INSERT INTO mapping_rules (id,tenant_id,field_mapping_version_id,rule_key,rule_kind,action,priority,created_at,updated_at)
      VALUES ('trimmed','default','v','trimmed','claim','map',0,1,1),('direct','default','v','direct','claim','map',1,1,1);
    INSERT INTO mapping_rule_edges (id,tenant_id,rule_id,source_ref_json,target_ref_json,edge_kind,display_order,created_at,updated_at)
      VALUES ('trim-edge','default','trimmed','{"side":"source","namespace":"csv","path":"email"}','{"side":"destination","namespace":"oidc.claim","path":"email"}','direct',0,1,1),
        ('direct-edge','default','direct','{"side":"source","namespace":"csv","path":"name"}','{"side":"destination","namespace":"oidc.claim","path":"name"}','direct',0,1,1);
    INSERT INTO mapping_transform_steps (id,tenant_id,rule_id,edge_id,step_order,operation,parameters_json,created_at,updated_at)
      VALUES ('trim','default','trimmed','trim-edge',0,'trim','{}',1,1);
    INSERT INTO compiled_mapping_snapshots (id,tenant_id,field_mapping_version_id,catalog_version_id,snapshot_hash,compatibility_range,artifact_ref,lifecycle_state,compiled_at,metadata_json)
      VALUES ('snapshot','default','v','catalog','old-hash','*','old-artifact','active',1,'{}');`);
  return db;
}

/** What the source 023 file produces after the sections before it: the reference result. */
export async function sourceResult(): Promise<DatabaseSync> {
  const db = baseline();
  const marker = /^-- =+\n-- Consolidated from 023_mapping_rule_graph\.sql\n-- =+\n/mu.exec(delta);
  db.exec(delta.slice(0, marker?.index));
  const source = render(readMigrationSource(ADMIN, '023_mapping_rule_graph.sql'));
  const suffix = await mappingGraphMigrationSuffix(source, async (sql) => db.prepare(sql).all());
  db.exec(`BEGIN;${source}\n${suffix}\nCOMMIT;`);
  return db;
}

export function graphState(db: DatabaseSync) {
  return {
    material: db.prepare(mappingGraphMaterialSql()).all(),
    rules: db
      .prepare(
        'SELECT id,output_edge_id,output_step_id,target_ref_json FROM mapping_rules ORDER BY id'
      )
      .all(),
    inputs: db.prepare('SELECT * FROM mapping_transform_step_inputs').all(),
    snapshots: db
      .prepare(
        'SELECT id,snapshot_hash,artifact_ref,lifecycle_state,metadata_json FROM compiled_mapping_snapshots'
      )
      .all(),
    dependencies: db
      .prepare(
        'SELECT id,field_mapping_version_id,snapshot_hash,graph_json FROM dependency_graph_snapshots'
      )
      .all(),
  };
}
