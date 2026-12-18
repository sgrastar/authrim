/**
 * Two independent PostgreSQL connections on a throwaway schema holding the refresh family table
 * (and the code and revocation tables a code replay settles against).
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PostgresQueryClient } from '../postgres-transient-state';
import type { TestPgClient } from './authorization-code-pg-fixture';

export { databaseUrl, droppingConnection } from './authorization-code-pg-fixture';

export interface FamilyTables {
  first: TestPgClient;
  second: TestPgClient;
  one: PostgresQueryClient;
  two: PostgresQueryClient;
  close(): Promise<void>;
}

const SCHEMA_FILES = [
  'refresh-family-schema.sql',
  'authorization-code-schema.sql',
  'token-revocation-schema.sql',
] as const;

export async function openFamilyTables(): Promise<FamilyTables> {
  const url = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
  if (!url) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
  const moduleName = 'pg';
  const { Client } = (await import(moduleName)) as unknown as {
    Client: new (options: { connectionString: string }) => TestPgClient;
  };
  const first = new Client({ connectionString: url });
  const second = new Client({ connectionString: url });
  const schema = `aws_refresh_family_test_${randomUUID().replaceAll('-', '')}`;
  await first.connect();
  await second.connect();
  await first.query(`CREATE SCHEMA "${schema}"`);
  await first.query(`SET search_path TO "${schema}"`);
  await second.query(`SET search_path TO "${schema}"`);
  for (const file of SCHEMA_FILES) {
    await first.query(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'));
  }
  return {
    first,
    second,
    one: first as unknown as PostgresQueryClient,
    two: second as unknown as PostgresQueryClient,
    async close() {
      await first.query('SET search_path TO public');
      await first.query(`DROP SCHEMA "${schema}" CASCADE`);
      await second.end();
      await first.end();
    },
  };
}

export async function withFamilyTables(
  run: (tables: FamilyTables) => Promise<void>
): Promise<void> {
  const tables = await openFamilyTables();
  try {
    await run(tables);
  } finally {
    await tables.close();
  }
}

/**
 * A connection that runs `before` once, just ahead of the first statement `match` accepts, so
 * another connection's operation lands between this operation's read and its write.
 */
export function interleaved(
  db: PostgresQueryClient,
  match: (sql: string) => boolean,
  before: () => Promise<unknown>
): PostgresQueryClient {
  let armed = true;
  return {
    async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
      if (armed && match(sql)) {
        armed = false;
        await before();
      }
      return db.query<Row>(sql, values);
    },
  };
}

/** The compare-and-swap write of one family (rotation, revocation, clamp). */
export const isFamilyCas = (sql: string) =>
  sql.includes('UPDATE authrim_aws_refresh_families') && sql.includes('AND revision = $3');
/** The creation (or replacement) of a family. */
export const isFamilyUpsert = (sql: string) =>
  sql.includes('INSERT INTO authrim_aws_refresh_families');
