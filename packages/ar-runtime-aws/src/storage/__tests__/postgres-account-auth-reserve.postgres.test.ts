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

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

/**
 * Grant bound reservation over two independent connections: the bound is never below the epoch
 * it was written against, the watermark only rises, a revoking transition that commits first
 * wins, and an account that may not sign in gets no bound.
 */
(databaseUrl ? it : it.skip)(
  'reserves grant bounds against the revocation epoch across two connections (AUTHRIM_AWS_TEST_DATABASE_URL)',
  async () => {
    if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
    const moduleName = 'pg';
    const { Client } = (await import(moduleName)) as unknown as {
      Client: new (options: { connectionString: string }) => TestPgClient;
    };
    const first = new Client({ connectionString: databaseUrl });
    const second = new Client({ connectionString: databaseUrl });
    const schema = `aws_reserve_test_${randomUUID().replaceAll('-', '')}`;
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

      // An account never initialized gets no bound, and nothing is created for it.
      await expect(a.reserveGrantBoundRpc(...ids, 5_000)).rejects.toThrow(
        'account_auth_state_uninitialized'
      );
      expect((await a.getAccountStateRpc(...ids)).lifecycle).toBeNull();

      await a.initializeAccountStateRpc(...ids, 'active', 1_000);
      // No epoch yet: the proof instant itself, and the watermark rises to it.
      expect(await a.reserveGrantBoundRpc(...ids, 5_000)).toEqual({ v: 1, boundAtMs: 5_000 });
      expect((await b.getAccountStateRpc(...ids)).lastLoginAtMs).toBe(5_000);
      // An older proof keeps its own instant but never lowers the watermark.
      expect(await b.reserveGrantBoundRpc(...ids, 4_000)).toEqual({ v: 1, boundAtMs: 4_000 });
      expect((await a.getAccountStateRpc(...ids)).lastLoginAtMs).toBe(5_000);

      // A suspension moves the epoch past the watermark; the account then gets no bound.
      await a.adoptCoreLifecycleRpc(...ids, 'suspended', 6_000, 'op-s', 6_000);
      const suspended = await a.getAccountStateRpc(...ids);
      expect(suspended.revokedAfterMs).toBeGreaterThan(5_000);
      await expect(b.reserveGrantBoundRpc(...ids, 9_000)).rejects.toThrow(
        'account_authentication_not_allowed'
      );
      expect((await a.getAccountStateRpc(...ids)).lastLoginAtMs).toBe(5_000);

      // Active again: a proof older than the epoch is carried past it, never below it.
      await b.adoptCoreLifecycleRpc(...ids, 'active', 7_000, 'op-a', 7_000);
      const epoch = (await a.getAccountStateRpc(...ids)).revokedAfterMs ?? 0;
      expect(await a.reserveGrantBoundRpc(...ids, epoch - 10)).toEqual({
        v: 1,
        boundAtMs: epoch + 1,
      });

      // Reservations racing a revoking transition from the other connection: whichever commits
      // second sees the first. Every reservation that succeeded is either below the new epoch
      // (it came first and the transition moved past its watermark) or the transition lost.
      for (let round = 0; round < 10; round += 1) {
        const user = `user-r${round}`;
        const raced = ['tenant-a', user, `account:${user}`] as const;
        await a.initializeAccountStateRpc(...raced, 'active', 1_000);
        const proof = 10_000 + round;
        const [reservation, adoption] = await Promise.allSettled([
          a.reserveGrantBoundRpc(...raced, proof),
          b.adoptCoreLifecycleRpc(...raced, 'locked', 2_000, 'op-l', 2_000),
        ]);
        expect(adoption.status).toBe('fulfilled');
        const state = await a.getAccountStateRpc(...raced);
        expect(state.lifecycle).toBe('locked');
        if (reservation.status === 'fulfilled') {
          expect(reservation.value.boundAtMs).toBe(proof);
          expect(state.revokedAfterMs ?? 0).toBeGreaterThan(reservation.value.boundAtMs);
        } else {
          expect(String(reservation.reason)).toContain('account_authentication_not_allowed');
        }
      }

      // Two concurrent reservations on one account both succeed; the watermark is the larger.
      const both = await Promise.all([
        a.reserveGrantBoundRpc(...ids, epoch + 100),
        b.reserveGrantBoundRpc(...ids, epoch + 200),
      ]);
      expect(both.map((value) => value.boundAtMs)).toEqual([epoch + 100, epoch + 200]);
      expect((await a.getAccountStateRpc(...ids)).lastLoginAtMs).toBe(epoch + 200);

      // Another tenant's row is never touched by this identity.
      await expect(
        a.reserveGrantBoundRpc('tenant-b', 'user-a', 'account:user-a', 5_000)
      ).rejects.toThrow('account_auth_state_uninitialized');
      await expect(
        a.reserveGrantBoundRpc('tenant-a', 'user-a', 'account:other', 5_000)
      ).rejects.toThrow('session_revocation_identity_invalid');
      await expect(a.reserveGrantBoundRpc(...ids, 0)).rejects.toThrow(
        'grant_bound_reservation_timestamp_invalid'
      );
    } finally {
      if (schemaCreated) {
        await first.query('SET search_path TO public');
        await first.query(`DROP SCHEMA "${schema}" CASCADE`);
      }
      if (connected > 1) await second.end();
      if (connected > 0) await first.end();
    }
  }
);
