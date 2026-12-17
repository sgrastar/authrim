import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { adoptCoreLifecycle } from '@authrim/ar-lib-core/services/account-lifecycle/adopt';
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
 * M37: the revoking-epoch rule on PostgreSQL over two independent connections. A denying adoption
 * sets the epoch to max(prev + 2, last_login_at_ms + 1, version), whatever the caller-sampled now
 * and whichever connection advanced the watermark first; a retry does not move it, a distinct
 * later denial does, and the result equals the shared (Durable Object) rule.
 */
(databaseUrl ? it : it.skip)(
  'moves the epoch past every handed-out bound, with no clock term, across two connections (AUTHRIM_AWS_TEST_DATABASE_URL)',
  async () => {
    if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
    const moduleName = 'pg';
    const { Client } = (await import(moduleName)) as unknown as {
      Client: new (options: { connectionString: string }) => TestPgClient;
    };
    const first = new Client({ connectionString: databaseUrl });
    const second = new Client({ connectionString: databaseUrl });
    const schema = `aws_epoch_test_${randomUUID().replaceAll('-', '')}`;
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

      const seed = async (
        ids: readonly [string, string, string],
        state: { version: number; revokedAfterMs: number | null; lastLoginAtMs: number | null }
      ) =>
        first.query(
          `INSERT INTO authrim_aws_account_auth_state (tenant_id, user_id, account_id, lifecycle,
             lifecycle_version_ms, lifecycle_operation_id, revoked_after_ms, last_login_at_ms)
           VALUES ($1, $2, $3, 'active', $4, 'op-a', $5, $6)`,
          [...ids, state.version, state.revokedAfterMs, state.lastLoginAtMs]
        );

      // An epoch ahead of the clock (an independent revoke-all) and a bound registered past it.
      // The suspension's version is below both; the caller's now is skewed behind the version
      // (-1.5 s; a now must stay a positive timestamp) and 5 s ahead of it.
      for (const [suffix, skewMs] of [
        ['minus', -1_500],
        ['plus', 5_000],
      ] as const) {
        const ids = ['tenant-a', `user-${suffix}`, `account:user-${suffix}`] as const;
        await seed(ids, { version: 1_000, revokedAfterMs: 50_000, lastLoginAtMs: 50_005 });
        const before = await a.getAccountStateRpc(...ids);
        const expected = adoptCoreLifecycle(before, {
          lifecycle: 'suspended',
          versionMs: 2_000,
          operationId: 'op-s',
        });
        const result = await a.adoptCoreLifecycleRpc(
          ...ids,
          'suspended',
          2_000,
          'op-s',
          2_000 + skewMs
        );
        expect(result.changed).toBe(true);
        // max(prev + 2, watermark + 1, version) = max(50,002, 50,006, 2,000) = 50,006, and equal
        // to the shared rule.
        expect(result.state.revokedAfterMs).toBe(50_006);
        expect(result.state).toEqual(expected);
      }

      // The watermark advances on the other connection while the adoption waits for the row.
      const raced = ['tenant-a', 'user-race', 'account:user-race'] as const;
      await seed(raced, { version: 1_000, revokedAfterMs: null, lastLoginAtMs: 1_500 });
      await second.query('BEGIN');
      await second.query(
        `UPDATE authrim_aws_account_auth_state
            SET last_login_at_ms = GREATEST(COALESCE(last_login_at_ms, 0), 90000)
          WHERE tenant_id = $1 AND user_id = $2`,
        [raced[0], raced[1]]
      );
      const adoption = a.adoptCoreLifecycleRpc(...raced, 'suspended', 2_000, 'op-s', 2_000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await second.query('COMMIT');
      const racedResult = await adoption;
      expect(racedResult.state.revokedAfterMs).toBe(90_001);

      // A retry of the same transition (from either connection) does not move the epoch.
      const retry = await b.adoptCoreLifecycleRpc(...raced, 'suspended', 2_000, 'op-s', 99_000);
      expect(retry.changed).toBe(false);
      expect((await a.getAccountStateRpc(...raced)).revokedAfterMs).toBe(90_001);

      // A distinct later denial (after an activation) moves it past the previous epoch.
      await a.adoptCoreLifecycleRpc(...raced, 'active', 3_000, 'op-a2', 3_000);
      const activated = await b.getAccountStateRpc(...raced);
      expect(activated.revokedAfterMs).toBe(90_001);
      const distinct = await b.adoptCoreLifecycleRpc(...raced, 'locked', 4_000, 'op-l', 4_000);
      expect(distinct.changed).toBe(true);
      expect(distinct.state).toEqual(
        adoptCoreLifecycle(activated, {
          lifecycle: 'locked',
          versionMs: 4_000,
          operationId: 'op-l',
        })
      );
      expect(distinct.state.revokedAfterMs).toBeGreaterThanOrEqual(90_003);

      // No previous state: the first epoch is at least 2 and at least the version.
      const fresh = ['tenant-a', 'user-fresh', 'account:user-fresh'] as const;
      const created = await a.adoptCoreLifecycleRpc(...fresh, 'suspended', 7, 'op-s', 1_000_000);
      expect(created.state.revokedAfterMs).toBe(7);
    } finally {
      if (schemaCreated) await first.query(`DROP SCHEMA "${schema}" CASCADE`);
      if (connected > 1) await second.end();
      if (connected > 0) await first.end();
    }
  }
);
