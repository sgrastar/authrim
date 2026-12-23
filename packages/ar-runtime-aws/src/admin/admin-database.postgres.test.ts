// A role connection the server closed is replaced, against PostgreSQL.
import { describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { createAwsAdminDatabaseAdapter } from './admin-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const postgresIt = databaseUrl ? it : it.skip;

describe('Admin database connection against PostgreSQL', () => {
  postgresIt('bounds idle sessions and replaces a connection the server terminated', async () => {
    if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL required');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const other = new Client({ connectionString: databaseUrl });
    await other.connect();
    const adapter = createAwsAdminDatabaseAdapter(databaseUrl);
    const pid = async () =>
      (await adapter.queryOne<{ pid: number }>('SELECT pg_backend_pid() AS pid'))?.pid;
    try {
      const setting = await adapter.queryOne<{ value: string }>(
        "SELECT current_setting('idle_session_timeout') AS value"
      );
      expect(setting?.value).toBe('5min');

      // Lost while idle: the event drops it, and the next query opens another.
      const first = await pid();
      await other.query('SELECT pg_terminate_backend($1)', [first]);
      await vi.waitFor(() => expect(adapter.idleSince()).toBeNull(), { timeout: 5_000 });
      const second = await pid();
      expect(second).not.toBe(first);

      // Lost under a statement: that statement fails and is not sent again; the next one works.
      const running = adapter.query('SELECT pg_sleep(30)');
      const rejected = expect(running).rejects.toMatchObject({ code: '57P01' });
      await vi.waitFor(
        async () => {
          const active = await other.query(
            "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state = 'active'",
            [second]
          );
          expect(active.rows).toHaveLength(1);
        },
        { timeout: 5_000 }
      );
      await other.query('SELECT pg_terminate_backend($1)', [second]);
      await rejected;
      expect(await pid()).not.toBe(second);
    } finally {
      await adapter.close();
      await other.end();
      stderr.mockRestore();
    }
  });
});
