import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { recordUserSessionRevocationEndingSessions } from '@authrim/ar-lib-core/services/session-revocation-store';
import { openSqlite, sqliteAdapter } from '../../__tests__/sqlite-adapter';
import { createAuthRuntimePorts } from '../../auth-runtime';
import { PostgresAccountAuthStateStore } from '../postgres-account-auth-state';
import { PostgresTransientStateStore } from '../postgres-transient-state';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TENANT = 'tenant-a';

/**
 * Ending every session of an account on PostgreSQL, over two independent connections: the epoch
 * passes every bound handed out, also one committed while the revocation waits for the row, two
 * revocations at once get two epochs, and an account without a row gets one from Core with the
 * epoch, also when a sign-in or a code redemption creates it at the same time.
 * Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
 */
(databaseUrl ? describe : describe.skip)('ending every session of an account', () => {
  const schema = `aws_revoke_all_test_${randomUUID().replaceAll('-', '')}`;
  const first = new Client({ connectionString: databaseUrl });
  const second = new Client({ connectionString: databaseUrl });
  const a = new PostgresAccountAuthStateStore(first);
  const b = new PostgresAccountAuthStateStore(second);
  const sessions = new PostgresTransientStateStore(second);

  beforeAll(async () => {
    await first.connect();
    await second.connect();
    await first.query(`CREATE SCHEMA "${schema}"`);
    for (const client of [first, second]) await client.query(`SET search_path TO "${schema}"`);
    for (const file of ['schema.sql', 'account-auth-schema.sql'])
      await first.query(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'));
  });
  afterAll(async () => {
    await first.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await second.end();
    await first.end();
  });

  async function account(userId: string) {
    const ids = [TENANT, userId, `account:${userId}`] as const;
    await a.initializeAccountStateRpc(...ids, 'active', 1_000);
    return ids;
  }
  async function revokeAll(
    store: PostgresAccountAuthStateStore,
    ids: Awaited<ReturnType<typeof account>>,
    at: number
  ) {
    const revoked = await store.revokeAllRpc(...ids, at);
    if (!revoked) throw new Error('account has no state');
    return revoked;
  }
  const signIn = (userId: string) =>
    sessions.createSession({
      tenantId: TENANT,
      sessionId: `g1:apac:0:session_${randomUUID()}`,
      userId,
      ttlMs: 60_000,
    });

  it('passes every bound handed out, and a session created afterwards passes the epoch', async () => {
    const ids = await account('user-order');
    const before = await signIn('user-order');
    const reserved = await b.reserveGrantBoundRpc(...ids, Date.now() + 60_000);
    // An instant far behind: the rule, not the caller's clock, decides.
    const { revokedAfterMs } = await revokeAll(a, ids, 1);
    expect(revokedAfterMs).toBeGreaterThan(before.revocationBoundAtMs);
    expect(revokedAfterMs).toBe(reserved.boundAtMs + 1);
    expect(await sessions.getSession({ tenantId: TENANT, sessionId: before.sessionId })).toBeNull();

    const after = await signIn('user-order');
    expect(after.revocationBoundAtMs).toBeGreaterThan(revokedAfterMs);
    expect(
      await sessions.getSession({ tenantId: TENANT, sessionId: after.sessionId })
    ).not.toBeNull();
    // The lifecycle and its version are not the revocation's to change.
    expect(await b.getAccountStateRpc(...ids)).toMatchObject({
      lifecycle: 'active',
      lifecycleVersionMs: 1_000,
    });
  });

  it('counts a bound committed while it waits for the row', async () => {
    const ids = await account('user-race');
    const ahead = Date.now() + 3_600_000;
    await second.query('BEGIN');
    const reserved = await b.reserveGrantBoundRpc(...ids, ahead);
    let settled = false;
    const revocation = revokeAll(a, ids, Date.now()).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    await second.query('COMMIT');
    expect((await revocation).revokedAfterMs).toBe(reserved.boundAtMs + 1);
  });

  it('gives two revocations at once two epochs, the later one stored', async () => {
    const ids = await account('user-twice');
    const at = Date.now();
    const epochs = (await Promise.all([revokeAll(a, ids, at), revokeAll(b, ids, at)]))
      .map((epoch) => epoch.revokedAfterMs)
      .sort((left, right) => left - right);
    expect(epochs[1]).toBe((epochs[0] ?? 0) + 2);
    expect((await a.getAccountStateRpc(...ids)).revokedAfterMs).toBe(epochs[1]);
  });

  it('writes no row for an account that has none', async () => {
    const ids = [TENANT, 'user-none', 'account:user-none'] as const;
    expect(await a.revokeAllRpc(...ids, 5_000)).toBeNull();
    expect((await a.getAccountStateRpc(...ids)).lifecycle).toBeNull();
  });

  describe('an account without a row, through the port', () => {
    const CORE_VERSION = 2_000;
    /** Core as the port reads it; `read` runs before the row is answered. */
    const coreOf = (userId: string, read: () => Promise<unknown> = async () => undefined) =>
      ({
        ...sqliteAdapter(openSqlite()),
        queryOne: async () => {
          await read();
          return {
            user_id: userId,
            account_type: 'user',
            account_lifecycle_state: 'active',
            subject_lifecycle_state: 'active',
            directory_publication_state: 'active',
            account_updated_at: CORE_VERSION,
            subject_updated_at: CORE_VERSION,
            account_metadata_json: JSON.stringify({ lifecycle_version_ms: CORE_VERSION }),
          };
        },
      }) as unknown as DatabaseAdapter;
    const endAll = (userId: string, core: DatabaseAdapter) => {
      const ports = createAuthRuntimePorts({
        state: sessions,
        accountAuthentication: a,
        authorizationCodes: { store: async () => undefined } as never,
        rateLimit: {} as never,
        replayGuard: {} as never,
        lifecycleCore: null,
        revocationCore: async () => core,
      });
      return recordUserSessionRevocationEndingSessions(
        { AUTH_RUNTIME_PORTS: ports } as unknown as Env,
        TENANT,
        userId
      );
    };
    const redemption = (userId: string) =>
      b.adoptCoreLifecycleRpc(
        TENANT,
        userId,
        `account:${userId}`,
        'active',
        CORE_VERSION,
        null,
        Date.now()
      );

    it("creates the row at Core's lifecycle and version, with the epoch", async () => {
      const { revokedAfterMs } = await endAll('user-created', coreOf('user-created'));
      expect(
        await b.getAccountStateRpc(TENANT, 'user-created', 'account:user-created')
      ).toMatchObject({ lifecycle: 'active', lifecycleVersionMs: CORE_VERSION, revokedAfterMs });
      expect(revokedAfterMs).toBeGreaterThan(1);
    });

    it('keeps the epoch when a redemption creates the row while Core is read', async () => {
      const { revokedAfterMs } = await endAll(
        'user-between',
        coreOf('user-between', () => redemption('user-between'))
      );
      expect(
        (await b.getAccountStateRpc(TENANT, 'user-between', 'account:user-between')).revokedAfterMs
      ).toBe(revokedAfterMs);
    });

    it('keeps the epoch when a redemption commits its row while the revocation creates it', async () => {
      const userId = 'user-uncommitted';
      await second.query('BEGIN');
      await redemption(userId);
      let settled = false;
      const revocation = endAll(userId, coreOf(userId)).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Its insert waits for the row nobody can see yet.
      expect(settled).toBe(false);
      await second.query('COMMIT');
      const { revokedAfterMs } = await revocation;
      expect((await a.getAccountStateRpc(TENANT, userId, `account:${userId}`)).revokedAfterMs).toBe(
        revokedAfterMs
      );
      expect(revokedAfterMs).toBeGreaterThan(1);
    });
  });
});
