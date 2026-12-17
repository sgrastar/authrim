/**
 * Passkey enrolment links on a real PostgreSQL with the current Core migration stream, through
 * two independent connections (PostgresAdapter each). PostgreSQL checks expected row counts
 * before the commit and takes row locks, so the same cases run here as on SQLite behind the D1
 * adapter. Runs only with AUTHRIM_AWS_TEST_DATABASE_URL (a server where a database can be
 * created and dropped).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client as PgClient } from 'pg';
import { PostgresAdapter } from '../../../db/adapters/postgres-adapter';
import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { defineEnrolmentScenarios, type EnrolmentWorld } from './enrolment-scenarios';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const CORE_POSTGRES = new URL('../../../../../../migrations/core/postgresql/', import.meta.url);

/** Drops the test database once no session is left on it (FORCE only as the last resort). */
async function dropDatabase(admin: PgClient, name: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const { rows } = await admin.query<{ n: string }>(
      'SELECT CAST(COUNT(*) AS TEXT) AS n FROM pg_stat_activity WHERE datname = $1',
      [name]
    );
    if (Number(rows[0]?.n ?? 0) === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

(databaseUrl ? describe : describe.skip)('passkey enrolment links on PostgreSQL', () => {
  const name = `core_enrolment_${crypto.randomUUID().replaceAll('-', '')}`;
  let admin: PgClient;
  let created = false;
  let world: EnrolmentWorld;
  let holder: PgClient;

  function dbUrl(): string {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${name}`;
    return url.toString();
  }

  beforeAll(async () => {
    const { Client } = await import('pg');
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    holder = new Client({ connectionString: dbUrl() });
    await holder.connect();
    for (const sql of readCurrentStreamSql(CORE_POSTGRES)) {
      await holder.query('SET search_path TO public');
      await holder.query(sql);
    }
    world = {
      a: new PostgresAdapter({ connectionString: dbUrl(), partition: 'core' }),
      b: new PostgresAdapter({ connectionString: dbUrl(), partition: 'core' }),
    };
  }, 120_000);

  afterAll(async () => {
    await (world?.a as PostgresAdapter | undefined)?.close();
    await (world?.b as PostgresAdapter | undefined)?.close();
    await holder?.end();
    if (created) await dropDatabase(admin, name);
    await admin?.end();
  });

  defineEnrolmentScenarios('PostgreSQL', () => world);

  describe('core_coordination_state status CHECK for enrolment links', () => {
    const insert = (namespace: string, status: string | null) =>
      holder.query(
        `INSERT INTO core_coordination_state (scope_id, namespace, state_key, status, updated_at)
         VALUES ('tenant-x', $1, $2, $3, 1)`,
        [namespace, `key-${crypto.randomUUID()}`, status]
      );

    it('accepts the three statuses and refuses any other in the enrolment namespace', async () => {
      for (const status of ['issued', 'consumed', 'revoked'])
        await expect(insert('end_user_credential_enrolment', status)).resolves.toBeDefined();
      await expect(insert('end_user_credential_enrolment', null)).rejects.toThrow(
        /core_coordination_state_enrolment_status_check/u
      );
      await expect(insert('end_user_credential_enrolment', 'active')).rejects.toThrow(
        /core_coordination_state_enrolment_status_check/u
      );
    });

    it('leaves the statuses of other namespaces unconstrained', async () => {
      await expect(insert('runtime_probe', 'anything')).resolves.toBeDefined();
    });
  });
});
