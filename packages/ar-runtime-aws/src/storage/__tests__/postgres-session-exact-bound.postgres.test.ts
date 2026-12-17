import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { PostgresAccountAuthStateStore } from '../postgres-account-auth-state';
import { PostgresTransientStateStore, type PostgresQueryClient } from '../postgres-transient-state';

type TestPgClient = {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  end(): Promise<void>;
};

const databaseUrl = (globalThis as { process?: { env?: Record<string, string | undefined> } })
  .process?.env?.AUTHRIM_AWS_TEST_DATABASE_URL;

/** Exact-mode (derived) session registration in a disposable schema of a real PostgreSQL. */
(databaseUrl ? it : it.skip)(
  'registers a derived session at its exact bound and refuses one the epoch reached (AUTHRIM_AWS_TEST_DATABASE_URL)',
  async () => {
    if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
    const moduleName = 'pg';
    const { Client } = (await import(moduleName)) as unknown as {
      Client: new (options: { connectionString: string }) => TestPgClient;
    };
    const client = new Client({ connectionString: databaseUrl });
    const schema = `aws_exact_bound_test_${randomUUID().replaceAll('-', '')}`;
    let connected = false;
    let schemaCreated = false;
    try {
      await client.connect();
      connected = true;
      await client.query(`CREATE SCHEMA "${schema}"`);
      schemaCreated = true;
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
      await client.query(
        await readFile(new URL('../account-auth-schema.sql', import.meta.url), 'utf8')
      );
      const db = client as unknown as PostgresQueryClient;
      const store = new PostgresTransientStateStore(db);
      const account = new PostgresAccountAuthStateStore(db);
      const tenantId = 'tenant-a';
      await account.initializeAccountStateRpc(
        tenantId,
        'user-a',
        'account:user-a',
        'active',
        Date.now()
      );
      const epoch = Date.now() - 60_000;
      await client.query(
        'UPDATE authrim_aws_account_auth_state SET revoked_after_ms = $3, last_login_at_ms = NULL WHERE tenant_id = $1 AND user_id = $2',
        [tenantId, 'user-a', epoch]
      );

      // Above the epoch and behind the storage instant: kept exactly (no max with now).
      const bound = epoch + 1;
      const before = Date.now();
      const session = await store.createSession({
        tenantId,
        sessionId: 'derived-session',
        userId: 'user-a',
        ttlMs: 60_000,
        exactBoundAtMs: bound,
      });
      expect(session.revocationBoundAtMs).toBe(bound);
      expect(session.createdAt).toBeGreaterThanOrEqual(before - 5_000);
      expect(session.expiresAt).toBe(session.createdAt + 60_000);
      expect(
        (await account.getAccountStateRpc(tenantId, 'user-a', 'account:user-a')).lastLoginAtMs
      ).toBe(bound);
      expect((await store.getSession({ tenantId, sessionId: 'derived-session' }))?.userId).toBe(
        'user-a'
      );

      // At the epoch: refused, nothing inserted, the watermark unchanged.
      await expect(
        store.createSession({
          tenantId,
          sessionId: 'refused-session',
          userId: 'user-a',
          ttlMs: 60_000,
          exactBoundAtMs: epoch,
        })
      ).rejects.toThrow('session_bound_refused');
      const leftover = await client.query(
        "SELECT id FROM authrim_aws_transient_state WHERE tenant_id = $1 AND kind = 'session' AND id = $2",
        [tenantId, 'refused-session']
      );
      expect(leftover.rows).toHaveLength(0);
      expect(
        (await account.getAccountStateRpc(tenantId, 'user-a', 'account:user-a')).lastLoginAtMs
      ).toBe(bound);

      // A bound ahead of the watermark raises it.
      await store.createSession({
        tenantId,
        sessionId: 'ahead-session',
        userId: 'user-a',
        ttlMs: 60_000,
        exactBoundAtMs: bound + 120_000,
      });
      expect(
        (await account.getAccountStateRpc(tenantId, 'user-a', 'account:user-a')).lastLoginAtMs
      ).toBe(bound + 120_000);
    } finally {
      if (schemaCreated) {
        await client.query('SET search_path TO public');
        await client.query(`DROP SCHEMA "${schema}" CASCADE`);
      }
      if (connected) await client.end();
    }
  }
);
