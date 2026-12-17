import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { PostgresQueryClient } from '../../storage/postgres-transient-state';
import {
  assertAwsRuntimeSchemaReady,
  bootstrapFreshAwsRuntimeSchema,
} from '../aws-schema-bootstrap';

type TestPgClient = {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  end(): Promise<void>;
};

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

(databaseUrl ? it : it.skip)(
  'adds AWS state beside Core data and rejects existing AWS tables or functions without adding DDL',
  async () => {
    if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
    const moduleName = 'pg';
    const { Client } = (await import(moduleName)) as unknown as {
      Client: new (options: { connectionString: string }) => TestPgClient;
    };
    const client = new Client({ connectionString: databaseUrl });
    const schema = `aws_bootstrap_test_${randomUUID().replaceAll('-', '')}`;
    let connected = false;
    let schemaCreated = false;
    try {
      await client.connect();
      connected = true;
      await client.query(`CREATE SCHEMA "${schema}"`);
      schemaCreated = true;
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(
        `CREATE TABLE identity_accounts (
           tenant_id text NOT NULL, id text NOT NULL,
           PRIMARY KEY (tenant_id, id)
         )`
      );
      await client.query(
        `INSERT INTO identity_accounts (tenant_id, id) VALUES ('tenant-a', 'account:user-a')`
      );
      const db = client as unknown as PostgresQueryClient;
      await expect(assertAwsRuntimeSchemaReady(db)).rejects.toThrow(
        'aws_runtime_schema_incomplete'
      );

      // A prior function with the same name must not be left alongside a partially
      // installed set of AWS tables, even when its signature differs.
      await client.query(
        `CREATE FUNCTION authrim_aws_store_authorization_code()
           RETURNS integer LANGUAGE sql AS 'SELECT 1'`
      );
      await expect(bootstrapFreshAwsRuntimeSchema(db)).rejects.toThrow(
        'aws_runtime_schema_not_empty'
      );
      expect(
        (
          await client.query(
            `SELECT count(*)::integer AS count FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = current_schema() AND c.relname LIKE 'authrim_aws_%'`
          )
        ).rows
      ).toEqual([{ count: 0 }]);
      await client.query('DROP FUNCTION authrim_aws_store_authorization_code()');

      await bootstrapFreshAwsRuntimeSchema(db);
      await expect(assertAwsRuntimeSchemaReady(db)).resolves.toBeUndefined();
      // The installed schema defines no database code at all.
      expect(
        (
          await client.query(
            `SELECT count(*)::integer AS count FROM pg_catalog.pg_proc p
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = current_schema()`
          )
        ).rows
      ).toEqual([{ count: 0 }]);
      // A database that still has the older schema's function is not ready, whatever its tables.
      await client.query(
        `CREATE FUNCTION authrim_aws_store_authorization_code(integer)
           RETURNS integer LANGUAGE sql AS 'SELECT 1'`
      );
      await expect(assertAwsRuntimeSchemaReady(db)).rejects.toThrow(
        'aws_runtime_schema_legacy_function'
      );
      await client.query('DROP FUNCTION authrim_aws_store_authorization_code(integer)');
      await expect(assertAwsRuntimeSchemaReady(db)).resolves.toBeUndefined();
      expect(
        (await client.query(`SELECT id FROM identity_accounts WHERE tenant_id = 'tenant-a'`)).rows
      ).toEqual([{ id: 'account:user-a' }]);
      const beforeRetry = await client.query(
        `SELECT c.relname, c.relkind FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema() AND c.relname LIKE 'authrim_aws_%'
         ORDER BY c.relname`
      );
      await expect(bootstrapFreshAwsRuntimeSchema(db)).rejects.toThrow(
        'aws_runtime_schema_not_empty'
      );
      await expect(assertAwsRuntimeSchemaReady(db)).resolves.toBeUndefined();
      expect(
        (
          await client.query(
            `SELECT c.relname, c.relkind FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = current_schema() AND c.relname LIKE 'authrim_aws_%'
             ORDER BY c.relname`
          )
        ).rows
      ).toEqual(beforeRetry.rows);
    } finally {
      if (schemaCreated) {
        await client.query('SET search_path TO public');
        await client.query(`DROP SCHEMA "${schema}" CASCADE`);
      }
      if (connected) await client.end();
    }
  }
);

(databaseUrl ? it : it.skip)(
  'refuses an older state database whose transient-state kind CHECK lacks the OIDC sid alias',
  async () => {
    if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
    const moduleName = 'pg';
    const { Client } = (await import(moduleName)) as unknown as {
      Client: new (options: { connectionString: string }) => TestPgClient;
    };
    const client = new Client({ connectionString: databaseUrl });
    const schema = `aws_kind_check_test_${randomUUID().replaceAll('-', '')}`;
    let connected = false;
    let schemaCreated = false;
    const kindChecks = async () =>
      (
        (
          await client.query(
            `SELECT c.conname::text AS name FROM pg_catalog.pg_constraint c
               JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
               JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
              WHERE n.nspname = current_schema() AND t.relname = 'authrim_aws_transient_state'
                AND c.contype = 'c' AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%saml_request%'`
          )
        ).rows as Array<{ name: string }>
      ).map((row) => row.name);
    try {
      await client.connect();
      connected = true;
      await client.query(`CREATE SCHEMA "${schema}"`);
      schemaCreated = true;
      await client.query(`SET search_path TO "${schema}"`);
      const db = client as unknown as PostgresQueryClient;
      await bootstrapFreshAwsRuntimeSchema(db);
      await expect(assertAwsRuntimeSchemaReady(db)).resolves.toBeUndefined();
      const [current] = await kindChecks();
      expect(current).toBeDefined();
      // The CHECK an earlier schema created: every kind but the alias.
      await client.query(`ALTER TABLE authrim_aws_transient_state DROP CONSTRAINT "${current}"`);
      await client.query(
        `ALTER TABLE authrim_aws_transient_state ADD CONSTRAINT authrim_aws_transient_kind_old
           CHECK (kind IN ('session', 'challenge', 'saml_request', 'kv'))`
      );
      await expect(assertAwsRuntimeSchemaReady(db)).rejects.toThrow(
        'aws_runtime_schema_incomplete'
      );
      // The same CHECK with the alias, as the current schema creates it, is ready again.
      await client.query(
        'ALTER TABLE authrim_aws_transient_state DROP CONSTRAINT authrim_aws_transient_kind_old'
      );
      await client.query(
        `ALTER TABLE authrim_aws_transient_state ADD CONSTRAINT authrim_aws_transient_kind_new
           CHECK (kind IN ('session', 'challenge', 'saml_request', 'kv', 'oidc_sid_alias'))`
      );
      await expect(assertAwsRuntimeSchemaReady(db)).resolves.toBeUndefined();
      // The CHECKs over `kind` and another column together are not this check.
      expect(await kindChecks()).toEqual(['authrim_aws_transient_kind_new']);
    } finally {
      if (schemaCreated) {
        await client.query('SET search_path TO public');
        await client.query(`DROP SCHEMA "${schema}" CASCADE`);
      }
      if (connected) await client.end();
    }
  }
);
