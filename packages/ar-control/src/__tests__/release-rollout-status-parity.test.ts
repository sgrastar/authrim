// D1/SQLite half of the release rollout status parity check. The PostgreSQL twin is
// packages/ar-runtime-aws/src/control/rollout-status.postgres.test.ts; both read the scenario table
// from @authrim/ar-lib-core/test-support/release-rollout-status.
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  RELEASE_ROLLOUT_STATUS_SCENARIOS,
  RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES,
  type ReleaseRolloutStatusScenario,
} from '@authrim/ar-lib-core/test-support/release-rollout-status';
import { D1ControlRepository } from '../repository';
import { controlDatabase, d1Over, dropTriggers } from './support/sqlite-d1';

let database: DatabaseSync;

beforeEach(() => {
  database = controlDatabase({ foreignKeys: true });
  dropTriggers(database);
});

function seed(rows: ReleaseRolloutStatusScenario['rows']): void {
  for (const table of RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES) {
    for (const row of rows[table]) {
      const columns = Object.keys(row);
      database
        .prepare(
          `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
        )
        .run(...columns.map((column) => row[column]));
    }
  }
}

describe('release rollout status parity on D1', () => {
  it.each(RELEASE_ROLLOUT_STATUS_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))(
    '%s',
    async (_name, scenario) => {
      seed(scenario.rows);
      const repository = new D1ControlRepository(d1Over(database));
      await expect(
        repository.getReleaseMigrationRolloutStatus(scenario.environmentId)
      ).resolves.toEqual(scenario.expected);
    }
  );
});
