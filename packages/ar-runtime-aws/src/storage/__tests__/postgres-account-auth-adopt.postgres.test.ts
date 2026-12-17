import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { PostgresAccountAuthStateStore } from '../postgres-account-auth-state';
import type { PostgresQueryClient } from '../postgres-transient-state';

type TestPgClient = {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  end(): Promise<void>;
};

const databaseUrl = (globalThis as { process?: { env?: Record<string, string | undefined> } })
  .process?.env?.AUTHRIM_AWS_TEST_DATABASE_URL;

/**
 * The authentication state adopting Core over two independent connections: concurrent adopts of
 * one Core snapshot settle once, a denial revokes up to its version, and a state being deleted
 * refuses to leave deletion.
 */
(databaseUrl ? it : it.skip)(
  'adopts Core lifecycle once across two connections in PostgreSQL (AUTHRIM_AWS_TEST_DATABASE_URL)',
  async () => {
    if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
    const moduleName = 'pg';
    const { Client } = (await import(moduleName)) as unknown as {
      Client: new (options: { connectionString: string }) => TestPgClient;
    };
    const first = new Client({ connectionString: databaseUrl });
    const second = new Client({ connectionString: databaseUrl });
    const schema = `aws_adopt_test_${randomUUID().replaceAll('-', '')}`;
    let connected = 0;
    let schemaCreated = false;
    try {
      await first.connect();
      connected += 1;
      await second.connect();
      connected += 1;
      await first.query(`CREATE SCHEMA "${schema}"`);
      schemaCreated = true;
      await first.query(`SET search_path TO "${schema}"`);
      await second.query(`SET search_path TO "${schema}"`);
      await first.query(
        await readFile(new URL('../account-auth-schema.sql', import.meta.url), 'utf8')
      );
      const a = new PostgresAccountAuthStateStore(first as unknown as PostgresQueryClient);
      const b = new PostgresAccountAuthStateStore(second as unknown as PostgresQueryClient);
      const ids = ['tenant-a', 'user-a', 'account:user-a'] as const;

      // Both connections settle the same Core suspension: one changes, the other is settled.
      const results = await Promise.all([
        a.adoptCoreLifecycleRpc(...ids, 'suspended', 2_000, 'op-s', 2_000),
        b.adoptCoreLifecycleRpc(...ids, 'suspended', 2_000, 'op-s', 2_000),
      ]);
      expect(results.filter((result) => result.changed)).toHaveLength(1);
      const state = await a.getAccountStateRpc(...ids);
      expect(state).toMatchObject({
        lifecycle: 'suspended',
        lifecycleVersionMs: 2_000,
        lifecycleOperationId: 'op-s',
        revokedAfterMs: 2_000,
      });
      // Core activates later; an older replay of the suspension never wins over it.
      await b.adoptCoreLifecycleRpc(...ids, 'active', 3_000, 'op-a', 3_000);
      expect((await a.getAccountStateRpc(...ids)).lifecycle).toBe('active');
      // A delayed Core snapshot older than the one followed is ignored: active is kept.
      await a.adoptCoreLifecycleRpc(...ids, 'locked', 2_500, 'op-l', 4_000);
      expect(await a.getAccountStateRpc(...ids)).toMatchObject({
        lifecycle: 'active',
        lifecycleVersionMs: 3_000,
        lifecycleOperationId: 'op-a',
      });
      // A legacy initialization (no operation) ahead of Core still migrates, past its version.
      const legacy = ['tenant-a', 'user-l', 'account:user-l'] as const;
      await first.query(
        `INSERT INTO authrim_aws_account_auth_state (tenant_id, user_id, account_id, lifecycle,
           lifecycle_version_ms, lifecycle_operation_id, revoked_after_ms, last_login_at_ms)
         VALUES ($1, $2, $3, 'active', 3000, NULL, NULL, NULL)`,
        [...legacy]
      );
      await a.adoptCoreLifecycleRpc(...legacy, 'locked', 2_500, 'op-l', 4_000);
      expect(await a.getAccountStateRpc(...legacy)).toMatchObject({
        lifecycle: 'locked',
        lifecycleVersionMs: 3_001,
        // nextRevocationEpoch: no epoch, no sign-in, so the version (no caller-sampled now).
        revokedAfterMs: 3_001,
      });
      await a.adoptCoreLifecycleRpc(...ids, 'deleting', 5_000, 'op-d', 5_000);
      await expect(b.adoptCoreLifecycleRpc(...ids, 'active', 6_000, 'op-x', 6_000)).rejects.toThrow(
        'lifecycle_divergence_terminal'
      );
      // An account deletion's finalize operation (`<deletion id>#deleted`) is adopted; an id with
      // any other character is still refused before a statement.
      await expect(
        b.adoptCoreLifecycleRpc(...ids, 'deleted', 7_000, 'account-delete:0123abcd#deleted', 7_000)
      ).resolves.toMatchObject({ state: { lifecycle: 'deleted' } });
      for (const operationId of ['op x', 'op/x', 'op?x', ''])
        await expect(
          a.adoptCoreLifecycleRpc(...ids, 'deleted', 8_000, operationId, 8_000)
        ).rejects.toThrow('account_authentication_operation_id_invalid');
    } finally {
      if (schemaCreated) await first.query(`DROP SCHEMA "${schema}" CASCADE`);
      if (connected > 1) await second.end();
      if (connected > 0) await first.end();
    }
  }
);
