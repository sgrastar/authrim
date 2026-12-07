import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { CloudflareD1QueryResult } from '../cloudflare-control-api-client.js';
import {
  ApiMigrationEngine,
  type MigrationD1Executor,
  type MigrationD1Query,
} from '../migration-engine.js';
import { MigrationReleaseArtifactReader } from '../release-artifact.js';
import { DELTA, baseline, delta, graphState, sourceResult } from './mapping-graph-delta-fixture.js';
import { PIN, release } from './migration-engine-fixtures.js';

/** A D1 executor on SQLite: each batch is one transaction, like D1's batch. */
class SqliteD1 implements MigrationD1Executor {
  constructor(private readonly db: DatabaseSync) {}
  queryD1(_id: string, sql: string, params: unknown[] = []): Promise<CloudflareD1QueryResult[]> {
    const results = this.db.prepare(sql).all(...(params as never[]));
    return Promise.resolve([{ success: true, results }]);
  }
  queryD1Batch(
    _id: string,
    batch: readonly MigrationD1Query[]
  ): Promise<CloudflareD1QueryResult[]> {
    this.db.exec('BEGIN');
    try {
      const out = batch.map(({ sql, params = [] }) => {
        this.db.prepare(sql).all(...(params as never[]));
        return { success: true };
      });
      this.db.exec('COMMIT');
      return Promise.resolve(out);
    } catch (error) {
      this.db.exec('ROLLBACK');
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

describe('apply: 0.5.1 admin delta on a 0.5.0 database with stored mapping sets', () => {
  it('recompiles the mapping graphs exactly as the source 023 file does', async () => {
    const db = baseline();
    const pin = { ...PIN, streamId: 'admin-d1', releaseId: '0.5.1' };
    const file = { path: DELTA, checksum: 'a'.repeat(64), sql: delta };
    const reader = new MigrationReleaseArtifactReader({ get: () => Promise.resolve(null) });
    vi.spyOn(reader, 'load').mockResolvedValue(release([file], { pin }));
    const result = await new ApiMigrationEngine(reader, new SqliteD1(db), () => 5000).apply({
      databaseId: 'db',
      pin,
    });
    expect(result).toMatchObject({ appliedFiles: 1 });

    const state = graphState(db);
    expect(state.rules).toEqual([
      {
        id: 'direct',
        output_edge_id: 'direct-edge',
        output_step_id: null,
        target_ref_json: '{"side":"destination","namespace":"oidc.claim","path":"name"}',
      },
      {
        id: 'trimmed',
        output_edge_id: null,
        output_step_id: 'trim',
        target_ref_json: '{"side":"destination","namespace":"oidc.claim","path":"email"}',
      },
    ]);
    expect(state.snapshots[0]).toMatchObject({ artifact_ref: null, lifecycle_state: 'active' });
    expect(state.snapshots[0]?.snapshot_hash).not.toBe('old-hash');
    expect(state.dependencies).toHaveLength(1);
    expect(state).toEqual(graphState(await sourceResult()));
  });
});
