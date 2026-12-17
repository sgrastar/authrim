/**
 * Two independent PostgreSQL connections on a throwaway schema holding the transient state, the
 * revoked token and the session-client tables.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PostgresQueryClient } from '../postgres-transient-state';

export type TestPgClient = {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  end(): Promise<void>;
};

export const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

export interface TokenStateTables {
  first: TestPgClient;
  second: TestPgClient;
  one: PostgresQueryClient;
  two: PostgresQueryClient;
  close(): Promise<void>;
}

const SCHEMA_FILES = ['schema.sql', 'token-revocation-schema.sql', 'session-client-schema.sql'];

export async function openTokenStateTables(): Promise<TokenStateTables> {
  if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
  const moduleName = 'pg';
  const { Client } = (await import(moduleName)) as unknown as {
    Client: new (options: { connectionString: string }) => TestPgClient;
  };
  const first = new Client({ connectionString: databaseUrl });
  const second = new Client({ connectionString: databaseUrl });
  const schema = `aws_token_state_test_${randomUUID().replaceAll('-', '')}`;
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
