// PostgreSQL half of the release rollout status parity check. The D1/SQLite twin is
// packages/ar-control/src/__tests__/release-rollout-status-parity.test.ts; both read the scenario
// table from @authrim/ar-lib-core/test-support/release-rollout-status.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgresAdapter } from '@authrim/ar-lib-core';
import {
  RELEASE_ROLLOUT_STATUS_SCENARIOS,
  RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES,
  type ReleaseRolloutStatusScenario,
} from '@authrim/ar-lib-core/test-support/release-rollout-status';
import { createLocalControlReadPort } from './local-control-port';
import { CONTROL_ROLLOUT_STATUS_SCHEMA } from './rollout-status-schema';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

(databaseUrl ? describe : describe.skip)('release rollout status on PostgreSQL', () => {
  // A schema of its own, so the files sharing the CI database cannot collide with these tables.
  const schema = `authrim_control_c1_${randomUUID().replaceAll('-', '')}`;
  let pool: Pool;
  let adapter: PostgresAdapter;

  beforeAll(async () => {
    pool = new Pool({
      connectionString: databaseUrl,
      max: 2,
      options: `-c search_path=${schema}`,
    });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    for (const statement of CONTROL_ROLLOUT_STATUS_SCHEMA) await pool.query(statement);
    adapter = new PostgresAdapter({
      connectionString: databaseUrl,
      clientFactory: async () => {
        const client = await pool.connect();
        return {
          async query<T>(sql: string, params?: unknown[]) {
            const result = await client.query(sql, params);
            return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
          },
          async end() {
            client.release();
          },
        };
      },
    });
  });

  afterAll(async () => {
    await adapter?.close();
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE ${[...RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES].reverse().join(', ')} CASCADE`
    );
  });

  async function seed(rows: ReleaseRolloutStatusScenario['rows']): Promise<void> {
    for (const table of RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES) {
      for (const row of rows[table]) {
        const columns = Object.keys(row);
        await pool.query(
          `INSERT INTO ${table} (${columns.join(', ')})
           VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`,
          columns.map((column) => row[column])
        );
      }
    }
  }

  it.each(RELEASE_ROLLOUT_STATUS_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))(
    '%s',
    async (_name, scenario) => {
      await seed(scenario.rows);
      const control = createLocalControlReadPort({
        database: adapter,
        environmentId: scenario.environmentId,
      });
      await expect(control.getReleaseMigrationRolloutStatus()).resolves.toEqual(scenario.expected);
    }
  );

  it('returns the blocked count and timestamps above 2^31 as JavaScript numbers', async () => {
    const scenario = RELEASE_ROLLOUT_STATUS_SCENARIOS.find(
      (entry) => entry.name === 'round-trips timestamps above 2^31 as numbers'
    );
    if (!scenario) throw new Error('scenario_missing');
    await seed(scenario.rows);
    const status = await createLocalControlReadPort({
      database: adapter,
      environmentId: 'env-test',
    }).getReleaseMigrationRolloutStatus();
    expect(status.updatedAt).toBe(2_200_000_000_123);
    expect(status.blockedTargetCount).toBe(1);
    expect(status.blockedTargets[0]?.updatedAt).toBe(2_200_000_000_456);
    expect(status.blockedTargets[0]?.attemptCount).toBe(1);
  });
});
