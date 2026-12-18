/**
 * Refresh families under concurrent writers on two independent connections: each race is run in
 * both orders (the other writer lands between this operation's read and its compare-and-swap), and
 * free-running where the order is left to the database.
 */
import { describe, expect, it } from 'vitest';
import { PostgresRefreshFamilyStore } from '../postgres-refresh-families';
import { FAMILY_REPLACED, FAMILY_REVOKED, THEFT_VERSION } from '../postgres-refresh-families-rules';
import type { PostgresQueryClient } from '../postgres-transient-state';
import {
  databaseUrl,
  interleaved,
  isFamilyCas,
  isFamilyUpsert,
  withFamilyTables,
  type FamilyTables,
} from './refresh-family-pg-fixture';

const T = 'tenant-a';
const C = 'rp-client';
const U = 'user-a';

/** A creation's replacement of the user's earlier family (the only write that sets family_id). */
const isFamilyReplace = (sql: string) =>
  sql.includes('UPDATE authrim_aws_refresh_families') && sql.includes('SET family_id =');

const store = (db: PostgresQueryClient) => new PostgresRefreshFamilyStore(db);
const family = (db: PostgresQueryClient) =>
  store(db).forFamily({ tenantId: T, clientId: C, jti: 'x' });

function create(db: PostgresQueryClient, jti: string, userId = U) {
  return family(db).createFamilyRpc({
    jti,
    userId,
    clientId: C,
    scope: 'openid offline_access',
    ttl: 86_400,
    tenantId: T,
    bound: { kind: 'bound', ms: 1 },
  });
}

function rotation(jti: string, version: number, familyJti?: string) {
  return {
    incomingVersion: version,
    incomingJti: jti,
    userId: U,
    clientId: C,
    tenantId: T,
    ...(familyJti !== undefined ? { familyJti } : {}),
  };
}

async function row(tables: FamilyTables, familyId: string) {
  const result = await tables.first.query(
    `SELECT version, last_jti, revoked_reason, bound_source,
            revocation_bound_at_ms::text AS bound_ms
       FROM authrim_aws_refresh_families WHERE family_id = $1`,
    [familyId]
  );
  return result.rows[0] as
    | {
        version: string;
        last_jti: string;
        revoked_reason: string | null;
        bound_source: string | null;
        bound_ms: string | null;
      }
    | undefined;
}

function settled<T>(results: PromiseSettledResult<T>[]) {
  return {
    ok: results.filter((result) => result.status === 'fulfilled'),
    failed: results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => (result.reason as Error).message),
  };
}

describe.skipIf(!databaseUrl)('PostgreSQL refresh families (two connections)', () => {
  it('lets one of two rotations of the same token win; the other is a replay that revokes', async () => {
    await withFamilyTables(async (tables) => {
      for (let round = 0; round < 10; round++) {
        const first = `rt-${round}`;
        await create(tables.one, first);
        const results = settled(
          await Promise.allSettled([
            family(tables.one).rotateRpc(rotation(first, 1, first)),
            family(tables.two).rotateRpc(rotation(first, 1, first)),
          ])
        );
        expect(results.ok).toHaveLength(1);
        expect(results.failed).toEqual([THEFT_VERSION]);
        expect(await row(tables, first)).toMatchObject({
          version: '2',
          revoked_reason: 'theft_detected',
        });
      }
    });
  });

  it('is a replay when the other rotation lands between the read and the write', async () => {
    await withFamilyTables(async (tables) => {
      await create(tables.one, 'rt-1');
      const loser = interleaved(tables.one, isFamilyCas, () =>
        family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'))
      );
      await expect(family(loser).rotateRpc(rotation('rt-1', 1, 'rt-1'))).rejects.toThrow(
        THEFT_VERSION
      );
      expect((await row(tables, 'rt-1'))?.revoked_reason).toBe('theft_detected');
    });
  });

  it('rotation vs revocation of the current token: whichever lands first decides', async () => {
    await withFamilyTables(async (tables) => {
      await create(tables.one, 'rt-1');
      const revokeFirst = interleaved(tables.one, isFamilyCas, () =>
        family(tables.two).revokeFamilyIfCurrentRpc(U, 'rt-1', 1, 'grant_revoked')
      );
      await expect(family(revokeFirst).rotateRpc(rotation('rt-1', 1, 'rt-1'))).rejects.toThrow(
        FAMILY_REVOKED
      );

      await create(tables.one, 'rt-2');
      let rotatedJti = '';
      const rotateFirst = interleaved(tables.one, isFamilyCas, async () => {
        rotatedJti = (await family(tables.two).rotateRpc(rotation('rt-2', 1, 'rt-2'))).newJti;
      });
      await expect(
        family(rotateFirst).revokeFamilyIfCurrentRpc(U, 'rt-2', 1, 'grant_revoked')
      ).resolves.toEqual({ v: 1, outcome: 'not_current' });
      expect(await row(tables, 'rt-2')).toMatchObject({
        last_jti: rotatedJti,
        revoked_reason: null,
      });
    });
  });

  it('revocation of all the user families catches a rotation committed while it waited', async () => {
    await withFamilyTables(async (tables) => {
      await create(tables.one, 'rt-1');
      await create(tables.one, 'rt-other', 'user-b');
      // A rotation holds the row in an open transaction; the revocation waits for it and then
      // checks the rotated row again, so the family is revoked at its new version.
      await tables.first.query('BEGIN');
      await tables.first.query(
        `UPDATE authrim_aws_refresh_families
            SET version = version + 1, last_jti = 'rt-rotated', revision = revision + 1
          WHERE family_id = 'rt-1'`
      );
      const revoking = store(tables.two).revokeUserFamilies({
        tenantId: T,
        userId: U,
        reason: 'logout',
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tables.first.query('COMMIT');
      await expect(revoking).resolves.toEqual({ revoked: 1 });
      expect(await row(tables, 'rt-1')).toMatchObject({
        version: '2',
        last_jti: 'rt-rotated',
        revoked_reason: 'logout',
      });
      expect((await row(tables, 'rt-other'))?.revoked_reason).toBeNull();

      // The other order: a rotation that read before the revocation loses its write.
      await create(tables.one, 'rt-2');
      const late = interleaved(tables.one, isFamilyCas, () =>
        store(tables.two).revokeUserFamilies({ tenantId: T, userId: U, clientId: C, reason: 'x' })
      );
      await expect(family(late).rotateRpc(rotation('rt-2', 1, 'rt-2'))).rejects.toThrow(
        FAMILY_REVOKED
      );
    });
  });

  it('a new grant replacing the family vs a rotation of the old one', async () => {
    await withFamilyTables(async (tables) => {
      await create(tables.one, 'rt-old');
      const replacedFirst = interleaved(tables.one, isFamilyCas, () =>
        create(tables.two, 'rt-new')
      );
      await expect(
        family(replacedFirst).rotateRpc(rotation('rt-old', 1, 'rt-old'))
      ).rejects.toThrow(FAMILY_REPLACED);
      expect(await row(tables, 'rt-new')).toMatchObject({ version: '1', revoked_reason: null });

      // Rotated first, then replaced: the rotated token belongs to a family that is gone.
      const { newJti } = await family(tables.one).rotateRpc(rotation('rt-new', 1, 'rt-new'));
      await create(tables.two, 'rt-newer');
      await expect(family(tables.one).rotateRpc(rotation(newJti, 2, 'rt-new'))).rejects.toThrow(
        FAMILY_REPLACED
      );
      expect((await row(tables, 'rt-newer'))?.revoked_reason).toBeNull();

      // Free-running: either the replacement or the rotation goes first, never both families live.
      for (let round = 0; round < 5; round++) {
        const old = `rt-r${round}`;
        await create(tables.one, old);
        await Promise.allSettled([
          family(tables.one).rotateRpc(rotation(old, 1, old)),
          create(tables.two, `rt-r${round}-next`),
        ]);
        expect(await row(tables, old)).toBeUndefined();
        expect((await row(tables, `rt-r${round}-next`))?.version).toBe('1');
      }
    });
  });

  it('two creations of the user family at once: the later one wins, both are answered created', async () => {
    await withFamilyTables(async (tables) => {
      // From no family: the other creation inserts between this one's read and its insertion, which
      // then inserts nothing; this one reads again and replaces the other's family.
      let other: unknown;
      const fromNone = interleaved(tables.one, isFamilyUpsert, async () => {
        other = await create(tables.two, 'rt-b');
      });
      await expect(create(fromNone, 'rt-a')).resolves.toMatchObject({ version: 1, newJti: 'rt-a' });
      expect(other).toMatchObject({ version: 1, newJti: 'rt-b' });
      expect(await row(tables, 'rt-a')).toMatchObject({ version: '1', revoked_reason: null });
      expect(await row(tables, 'rt-b')).toBeUndefined();
      await expect(family(tables.two).rotateRpc(rotation('rt-b', 1, 'rt-b'))).rejects.toThrow(
        FAMILY_REPLACED
      );

      // From an existing family: both replace the same revision; the other lands first, so this
      // one's replacement matches nothing and it reads again and replaces the other's family.
      const replacing = interleaved(tables.one, isFamilyReplace, async () => {
        other = await create(tables.two, 'rt-d');
      });
      await expect(create(replacing, 'rt-c')).resolves.toMatchObject({
        version: 1,
        newJti: 'rt-c',
      });
      expect(other).toMatchObject({ version: 1, newJti: 'rt-d' });
      expect(await row(tables, 'rt-c')).toMatchObject({ version: '1', revoked_reason: null });
      expect(await row(tables, 'rt-d')).toBeUndefined();
      for (const jti of ['rt-a', 'rt-d']) {
        await expect(family(tables.two).rotateRpc(rotation(jti, 1, jti))).rejects.toThrow(
          FAMILY_REPLACED
        );
      }

      // Free-running: both are answered created and exactly one of the two families is left.
      for (let round = 0; round < 5; round++) {
        const [x, y] = [`rt-x${round}`, `rt-y${round}`];
        const results = await Promise.all([create(tables.one, x), create(tables.two, y)]);
        expect(results.map((result) => result.newJti)).toEqual([x, y]);
        const left = await tables.first.query(
          `SELECT family_id FROM authrim_aws_refresh_families WHERE user_id = $1`,
          [U]
        );
        expect(left.rows).toHaveLength(1);
        const winner = (left.rows[0] as { family_id: string }).family_id;
        expect([x, y]).toContain(winner);
        const loser = winner === x ? y : x;
        await expect(family(tables.two).rotateRpc(rotation(loser, 1, loser))).rejects.toThrow(
          FAMILY_REPLACED
        );
      }
    });
  });

  it('a legacy bound clamp vs a rotation', async () => {
    await withFamilyTables(async (tables) => {
      const legacy = async (jti: string) => {
        await create(tables.one, jti);
        // A family stored without a bound (by code that predates bounds).
        await tables.first.query(
          `UPDATE authrim_aws_refresh_families
              SET bound_source = NULL, revocation_bound_at_ms = NULL WHERE family_id = $1`,
          [jti]
        );
      };
      await legacy('rt-1');
      const rotatedFirst = interleaved(tables.one, isFamilyCas, () =>
        family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'))
      );
      await expect(
        family(rotatedFirst).clampLegacyFamilyBoundRpc({
          userId: U,
          lastJti: 'rt-1',
          version: 1,
          boundMs: 7,
        })
      ).resolves.toEqual({ v: 1, outcome: 'not_current' });
      expect((await row(tables, 'rt-1'))?.bound_source).toBeNull();

      await legacy('rt-2');
      const clampedFirst = interleaved(tables.one, isFamilyCas, () =>
        family(tables.two).clampLegacyFamilyBoundRpc({
          userId: U,
          lastJti: 'rt-2',
          version: 1,
          boundMs: 7,
        })
      );
      await expect(
        family(clampedFirst).rotateRpc(rotation('rt-2', 1, 'rt-2'))
      ).resolves.toMatchObject({ newVersion: 2 });
      // The rotation was decided again on the clamped row and kept the clamp.
      expect(await row(tables, 'rt-2')).toMatchObject({
        version: '2',
        bound_source: 'legacy_clamped',
        bound_ms: '7',
      });
    });
  });

  it('a code replay settlement vs a rotation: the family ends revoked either way', async () => {
    await withFamilyTables(async (tables) => {
      await create(tables.one, 'rt-1');
      const rotatedFirst = interleaved(tables.one, isFamilyCas, () =>
        family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'))
      );
      await expect(
        family(rotatedFirst).settleFamilyObligationRpc({ firstJti: 'rt-1', ownerHint: U })
      ).resolves.toEqual({ v: 1, outcome: 'revoked', owner: U });
      expect(await row(tables, 'rt-1')).toMatchObject({
        version: '2',
        revoked_reason: 'authorization_code_replay',
      });

      await create(tables.one, 'rt-2');
      const settledFirst = interleaved(tables.one, isFamilyCas, () =>
        family(tables.two).settleFamilyObligationRpc({ firstJti: 'rt-2' })
      );
      await expect(family(settledFirst).rotateRpc(rotation('rt-2', 1, 'rt-2'))).rejects.toThrow(
        FAMILY_REVOKED
      );
      // Settling again proves it (the family is no longer live).
      await expect(
        family(tables.one).settleFamilyObligationRpc({ firstJti: 'rt-2' })
      ).resolves.toEqual({ v: 1, outcome: 'replaced', owner: U });
      await expect(
        family(tables.one).settleFamilyObligationRpc({ firstJti: 'never-issued' })
      ).resolves.toEqual({ v: 1, outcome: 'absent' });
    });
  });

  it('the sweep removes only rows past their removal time, even one a rotation renews meanwhile', async () => {
    await withFamilyTables(async (tables) => {
      await create(tables.one, 'rt-live');
      await create(tables.one, 'rt-expired', 'user-b');
      await create(tables.one, 'rt-renewed', 'user-c');
      // Ended a second ago, and created ten minutes ago: old enough for the sweep to remove.
      await tables.first.query(
        `UPDATE authrim_aws_refresh_families
            SET created_at_ms = created_at_ms - 600000, expires_at_ms = created_at_ms - 1000,
                delete_after_ms = created_at_ms - 1000
          WHERE family_id IN ('rt-expired', 'rt-renewed')`
      );
      // A writer renews one of the due rows while the sweep runs.
      await tables.first.query('BEGIN');
      await tables.first.query(
        `UPDATE authrim_aws_refresh_families
            SET expires_at_ms = expires_at_ms + 864000000, delete_after_ms = delete_after_ms + 864000000,
                revision = revision + 1
          WHERE family_id = 'rt-renewed'`
      );
      const sweeping = store(tables.two).pruneExpired({ limit: 10 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tables.first.query('COMMIT');
      await expect(sweeping).resolves.toBe(1);
      expect(await row(tables, 'rt-expired')).toBeUndefined();
      expect(await row(tables, 'rt-renewed')).toBeDefined();
      expect(await row(tables, 'rt-live')).toBeDefined();
      await expect(store(tables.two).pruneExpired({ limit: 10 })).resolves.toBe(0);
    });
  });
});
