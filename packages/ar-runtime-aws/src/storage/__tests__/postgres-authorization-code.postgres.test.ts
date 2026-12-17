import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PostgresAuthorizationCodeStore } from '../postgres-authorization-code';
import {
  codeHash,
  codeRequest,
  databaseUrl,
  droppingConnection,
  openCodeTables,
  type CodeTables,
} from './authorization-code-pg-fixture';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withTables(run: (tables: CodeTables) => Promise<void>): Promise<void> {
  const tables = await openCodeTables();
  try {
    await run(tables);
  } finally {
    await tables.close();
  }
}

async function liveEntries(tables: CodeTables, userId = 'user-a'): Promise<number> {
  const result = await tables.first.query(
    `SELECT document FROM authrim_aws_authorization_code_admissions
      WHERE tenant_id = 'tenant-a' AND user_id = $1`,
    [userId]
  );
  const row = result.rows[0] as { document: { live: unknown[] } } | undefined;
  return row ? row.document.live.length : 0;
}

describe.skipIf(!databaseUrl)('PostgreSQL authorization code admission (two connections)', () => {
  it('admits exactly the per-user limit when two connections race from an absent admission row', async () => {
    await withTables(async (tables) => {
      for (const limit of [1, 3]) {
        const userId = `racer-${limit}`;
        const stores = [tables.one, tables.two].map((db) => new PostgresAuthorizationCodeStore(db));
        const attempts = await Promise.allSettled(
          Array.from({ length: 8 }, (_, index) =>
            stores[index % 2].store(codeRequest({ userId, maxCodesPerUser: limit }))
          )
        );
        const admitted = attempts.filter((attempt) => attempt.status === 'fulfilled');
        expect(admitted).toHaveLength(limit);
        for (const attempt of attempts) {
          if (attempt.status === 'rejected') {
            expect(String(attempt.reason)).toMatch(
              /Too many authorization codes for this user|authorization_code_admission_contended/u
            );
          }
        }
        const rows = await tables.first.query(
          'SELECT count(*)::integer AS count FROM authrim_aws_authorization_codes WHERE user_id = $1',
          [userId]
        );
        expect(rows.rows).toEqual([{ count: limit }]);
        expect(await liveEntries(tables, userId)).toBe(limit);
      }
    });
  });

  it('frees the places of expired codes only, with mixed lifetimes', async () => {
    await withTables(async (tables) => {
      const store = new PostgresAuthorizationCodeStore(tables.one);
      await store.store(codeRequest({ ttlSeconds: 1, maxCodesPerUser: 2 }));
      await store.store(codeRequest({ ttlSeconds: 60, maxCodesPerUser: 2 }));
      await expect(store.store(codeRequest({ maxCodesPerUser: 2 }))).rejects.toThrow(
        'Too many authorization codes for this user'
      );
      await delay(1100);
      await expect(store.store(codeRequest({ maxCodesPerUser: 2 }))).resolves.toMatchObject({
        success: true,
      });
      // The expired entry is pruned when the next code is admitted.
      expect(await liveEntries(tables)).toBe(2);
    });
  });

  it('refuses at a lowered limit and leaves the admission unchanged when the code insert fails', async () => {
    await withTables(async (tables) => {
      const store = new PostgresAuthorizationCodeStore(tables.one);
      const duplicate = codeRequest({ maxCodesPerUser: 3 });
      await store.store(duplicate);
      await store.store(codeRequest({ maxCodesPerUser: 3 }));
      await expect(store.store(codeRequest({ maxCodesPerUser: 2 }))).rejects.toThrow(
        'Too many authorization codes for this user'
      );
      // The same code again (even for another user): refused, and neither admission row moves.
      await expect(new PostgresAuthorizationCodeStore(tables.two).store(duplicate)).rejects.toThrow(
        'aws_authorization_code_duplicate'
      );
      await expect(store.store({ ...duplicate, userId: 'user-b' })).rejects.toThrow(
        'aws_authorization_code_duplicate'
      );
      expect(await liveEntries(tables)).toBe(2);
      expect(await liveEntries(tables, 'user-b')).toBe(0);
      // Another tenant has its own code space.
      await expect(store.store({ ...duplicate, tenantId: 'tenant-b' })).resolves.toMatchObject({
        success: true,
      });
    });
  });

  it('recognises its own insert when the acknowledgement is lost, and retries one that never ran', async () => {
    await withTables(async (tables) => {
      const isInsert = (sql: string) => sql.includes('INSERT INTO authrim_aws_authorization_codes');
      const lost = new PostgresAuthorizationCodeStore(
        droppingConnection(tables.one, { match: isInsert, executes: true })
      );
      const request = codeRequest();
      const stored = await lost.store(request);
      expect(stored.success).toBe(true);
      const row = await tables.first.query(
        'SELECT expires_at_ms::text AS expires FROM authrim_aws_authorization_codes WHERE code_sha256 = $1',
        [codeHash(request.code)]
      );
      expect(row.rows).toEqual([{ expires: String(stored.expiresAt) }]);

      const unsent = new PostgresAuthorizationCodeStore(
        droppingConnection(tables.one, { match: isInsert, executes: false })
      );
      await expect(unsent.store(codeRequest())).resolves.toMatchObject({ success: true });
      expect(await liveEntries(tables)).toBe(2);
    });
  });

  it('stores the grant without the code, with the bound it was given or the epoch-relative one', async () => {
    await withTables(async (tables) => {
      const store = new PostgresAuthorizationCodeStore(tables.one);
      const supplied = codeRequest();
      await expect(store.store(supplied)).resolves.toMatchObject({
        bound: { kind: 'bound', ms: 1_700_000_000_000, source: 'supplied' },
      });
      const { bound: _bound, ...older } = codeRequest();
      await expect(store.store(older, async () => 41)).resolves.toMatchObject({
        bound: { kind: 'bound', ms: 42, source: 'store_assigned' },
      });
      await expect(
        store.store({ ...older, code: randomUUID() }, async () => {
          throw new Error('unreadable');
        })
      ).resolves.toMatchObject({ bound: { kind: 'unbounded', source: 'store_unbounded' } });
      const saved = await tables.first.query(
        'SELECT payload::text AS payload FROM authrim_aws_authorization_codes'
      );
      for (const row of saved.rows as Array<{ payload: string }>) {
        expect(row.payload).not.toContain(supplied.code);
        expect(row.payload).not.toContain('ttlSeconds');
      }
    });
  });
});
