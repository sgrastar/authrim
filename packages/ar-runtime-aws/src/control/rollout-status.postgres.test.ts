// PostgreSQL half of the release rollout status parity check. The D1/SQLite twin is
// packages/ar-control/src/__tests__/release-rollout-status-parity.test.ts; both read the scenario
// table from @authrim/ar-lib-core/test-support/release-rollout-status.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgresAdapter } from '@authrim/ar-lib-core';
import {
  RELEASE_ROLLOUT_STATUS_SCENARIOS,
  RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES,
  type ReleaseRolloutStatusScenario,
} from '@authrim/ar-lib-core/test-support/release-rollout-status';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createLocalControlReadPort } from './local-control-port';

const controlMigrations = new URL('../../../../migrations/control/postgresql/', import.meta.url);

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

(databaseUrl ? describe : describe.skip)('release rollout status on PostgreSQL', () => {
  // A database of its own: the files sharing the CI server cannot collide with these tables, and a
  // future pg_dump-shaped baseline (public-qualified names, emptied search_path) still lands here.
  const databaseName = `authrim_control_c1_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let databaseCreated = false;
  let pool: Pool;
  let adapter: PostgresAdapter;

  beforeAll(async () => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${databaseName}`;
    const targetUrl = url.toString();
    admin = new Pool({ connectionString: databaseUrl, max: 1 });
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    // The control-postgresql stream, applied as the fresh-install plan renders it. One connection,
    // closed afterwards, so a search_path a baseline leaves behind never reaches the reads below.
    const migrator = new Client({ connectionString: targetUrl });
    await migrator.connect();
    try {
      for (const filename of freshInstallMigrationFiles(await readdir(controlMigrations))) {
        const sql = await readFile(new URL(filename, controlMigrations), 'utf8');
        await migrator.query(
          `SET search_path TO public;\n${renderPortableMigrationSql(sql, 'postgres')}`
        );
      }
    } finally {
      await migrator.end();
    }
    pool = new Pool({ connectionString: targetUrl, max: 2 });
    adapter = new PostgresAdapter({
      connectionString: targetUrl,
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
    await pool?.end();
    if (admin) {
      if (databaseCreated) {
        // `end()` returns once the client has said goodbye; the server may still be closing that
        // session. Dropping with FORCE then terminates it, and the FATAL it sends reaches a socket
        // nobody listens on any more (an unhandled error that fails the run). So wait until the
        // database has no session left; FORCE stays only as the last resort.
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const { rows } = await admin.query<{ n: string }>(
            'SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = $1',
            [databaseName]
          );
          if (Number(rows[0]?.n ?? 0) === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      }
      await admin.end();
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
