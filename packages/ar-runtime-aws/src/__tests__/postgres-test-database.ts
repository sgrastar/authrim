/** What the helper needs from the administrative connection: a `pg` client, a pool, or a stand-in. */
export interface TestDatabaseAdmin {
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/**
 * Drops a database that a PostgreSQL-backed test created, once no session is left on it.
 *
 * `end()` on a `pg` client or pool returns once the client has said goodbye (a pool returns as
 * soon as it has started closing its idle clients); the server may still be closing those
 * sessions. Dropping with FORCE then terminates them, and the FATAL it sends (57P01) reaches a
 * socket nobody listens on any more: an unhandled error that fails the run although every test
 * passed. So wait until the database has no session left; FORCE stays only as the last resort
 * after the wait.
 */
export async function dropTestDatabase(
  admin: TestDatabaseAdmin,
  databaseName: string,
  options: { ifExists?: boolean; attempts?: number; pauseMs?: number } = {}
): Promise<void> {
  const attempts = options.attempts ?? 50;
  const pauseMs = options.pauseMs ?? 100;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const { rows } = await admin.query(
      'SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = $1',
      [databaseName]
    );
    if (Number((rows[0] as { n?: string | number } | undefined)?.n ?? 0) === 0) break;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  const guard = options.ifExists ? 'IF EXISTS ' : '';
  await admin.query(`DROP DATABASE ${guard}"${databaseName.replaceAll('"', '""')}" WITH (FORCE)`);
}
