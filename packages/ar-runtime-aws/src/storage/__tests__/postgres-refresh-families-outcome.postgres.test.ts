/**
 * Refresh family writes whose acknowledgement is lost and whose outcome then cannot be read back,
 * creations racing another exchange's creation of the same user's family, and the lifetime model
 * a family is created under.
 */
import { describe, expect, it } from 'vitest';
import {
  RefreshFamilyOutcomeUnknownError,
  RuntimePortUnavailableError,
} from '@authrim/ar-lib-core/utils/runtime-ports';
import type { RefreshTokenLifetimePolicy } from '@authrim/ar-lib-core/durable-objects/RefreshTokenRotator';
import {
  PostgresRefreshFamilyStore,
  REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE,
} from '../postgres-refresh-families';
import {
  FAMILY_EXPIRED,
  FAMILY_REPLACED,
  FAMILY_REVOKED,
  THEFT_VERSION,
} from '../postgres-refresh-families-rules';
import type { PostgresQueryClient } from '../postgres-transient-state';
import {
  databaseUrl,
  droppingConnection,
  interleaved,
  isFamilyCas,
  isFamilyUpsert,
  withFamilyTables,
  type FamilyTables,
} from './refresh-family-pg-fixture';

const T = 'tenant-a';
const C = 'rp-client';
const U = 'user-a';
const DAY_S = 86_400;

const isFamilyRead = (sql: string) => sql.includes('LEFT JOIN authrim_aws_refresh_families');
/** A creation's replacement of the user's earlier family (the only write that sets family_id). */
const isFamilyReplace = (sql: string) =>
  sql.includes('UPDATE authrim_aws_refresh_families') && sql.includes('SET family_id =');
const isFamilyCreationWrite = (sql: string) => isFamilyUpsert(sql) || isFamilyReplace(sql);
const dropped = () => new Error('Connection terminated unexpectedly');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The error the server raises when an insertion finds its family key already taken. */
const familyKeyTaken = () =>
  Object.assign(
    new Error('duplicate key value violates unique constraint "authrim_aws_refresh_families_pkey"'),
    { code: '23505', severity: 'ERROR' }
  );

/** Runs `before` once, ahead of the first read that follows a creation's write. */
function afterCreationWrite(db: PostgresQueryClient, before: () => Promise<unknown>) {
  let written = false;
  return interleaved(
    db,
    (sql) => {
      if (isFamilyCreationWrite(sql)) written = true;
      return written && isFamilyRead(sql);
    },
    before
  );
}

function family(db: PostgresQueryClient) {
  return new PostgresRefreshFamilyStore(db).forFamily({ tenantId: T, clientId: C, jti: 'x' });
}

function createRequest(jti: string, lifetime?: RefreshTokenLifetimePolicy) {
  return {
    jti,
    userId: U,
    clientId: C,
    scope: 'openid offline_access',
    ttl: 30 * DAY_S,
    tenantId: T,
    bound: { kind: 'bound' as const, ms: 1 },
    ...(lifetime !== undefined ? { lifetime } : {}),
  };
}

function rotation(jti: string, version: number, familyJti: string) {
  return {
    incomingVersion: version,
    incomingJti: jti,
    userId: U,
    clientId: C,
    tenantId: T,
    familyJti,
  };
}

async function familyRow(tables: FamilyTables) {
  const result = await tables.second.query(
    `SELECT family_id, version, last_jti, revoked_reason, revision
       FROM authrim_aws_refresh_families WHERE tenant_id = $1 AND user_id = $2`,
    [T, U]
  );
  return result.rows[0] as
    | {
        family_id: string;
        version: string;
        last_jti: string;
        revoked_reason: string | null;
        revision: string;
      }
    | undefined;
}

/**
 * A connection on which each statement `fail` picks (by its position among all statements of the
 * operation, counted from 0) fails as a dropped connection does, after running it when `executes`
 * says so. Every other statement runs normally.
 */
function scripted(
  db: PostgresQueryClient,
  fail: (sql: string, index: number) => { executes: boolean } | null,
  before?: (sql: string, index: number) => Promise<void>
): PostgresQueryClient {
  let index = 0;
  return {
    async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
      const at = index++;
      await before?.(sql, at);
      const failure = fail(sql, at);
      if (failure) {
        if (failure.executes) await db.query(sql, values);
        throw new Error('Connection terminated unexpectedly');
      }
      return db.query<Row>(sql, values);
    },
  };
}

/**
 * A connection on which the first statement `match` accepts is held back and its caller told the
 * connection dropped, as a client-side timeout does while the server is still running the
 * statement. `commit()` then runs it, as the server finishing it late would.
 */
function heldBack(db: PostgresQueryClient, match: (sql: string) => boolean) {
  let held: { sql: string; values: unknown[] } | null = null;
  let armed = true;
  return {
    db: {
      async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
        if (armed && match(sql)) {
          armed = false;
          held = { sql, values };
          throw new Error('Query read timeout');
        }
        return db.query<Row>(sql, values);
      },
    } satisfies PostgresQueryClient,
    async commit() {
      if (held === null) throw new Error('nothing held back');
      const { sql, values } = held;
      held = null;
      await db.query(sql, values);
    },
  };
}

describe.skipIf(!databaseUrl)(
  'PostgreSQL refresh families: outcomes that cannot be read back',
  () => {
    it('answers a rotation whose lost write commits after the next read with that rotation, revoking nothing', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        // Statements: read, rotation (times out, still running), read (the old revision), rotation
        // again (the first one commits just before it, so this one matches nothing), read.
        const held = heldBack(tables.one, isFamilyCas);
        let casCount = 0;
        const db: PostgresQueryClient = {
          async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
            if (isFamilyCas(sql) && ++casCount === 2) await held.commit();
            return held.db.query<Row>(sql, values);
          },
        };
        const rotated = await family(db).rotateRpc(rotation('rt-1', 1, 'rt-1'));
        expect(casCount).toBe(2);
        const row = await familyRow(tables);
        expect(rotated).toMatchObject({ newVersion: 2, familyJti: 'rt-1' });
        expect(row).toMatchObject({ version: '2', last_jti: rotated.newJti, revoked_reason: null });
        // The answered token is the family's current one: it rotates again.
        await expect(
          family(tables.two).rotateRpc(rotation(rotated.newJti, 2, 'rt-1'))
        ).resolves.toMatchObject({ newVersion: 3 });
      });
    });

    it('answers outcome unknown when a lost write is overtaken by another writer and a later read fails', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        let current = { jti: 'rt-1', version: 1 };
        const rotateElsewhere = async () => {
          const next = await family(tables.two).rotateRpc(
            rotation(current.jti, current.version, 'rt-1')
          );
          current = { jti: next.newJti, version: next.newVersion };
        };
        // Statements: read, revocation (lost), read (another exchange has rotated the family since:
        // the lost revocation may have landed and been overtaken, or not), revocation again (loses
        // to another rotation), read (fails).
        const db = scripted(
          tables.one,
          (sql, index) => (index === 1 || index === 4 ? { executes: false } : null),
          async (sql, index) => {
            if (index === 2 || index === 3) await rotateElsewhere();
          }
        );
        await expect(
          family(db).revokeFamilyIfFirstJtiRpc(U, 'rt-1', 'manual_revocation')
        ).rejects.toBeInstanceOf(RefreshFamilyOutcomeUnknownError);
        expect(await familyRow(tables)).toMatchObject({ version: '3', revoked_reason: null });
      });
    });

    it('answers outcome unknown when the rounds run out with a lost write outstanding', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        let current = { jti: 'rt-1', version: 1 };
        // Statements: read, revocation (lost), then every later revocation loses to a rotation
        // another exchange makes just before it, until the rounds run out.
        const db = scripted(
          tables.one,
          (sql, index) => (index === 1 ? { executes: false } : null),
          async (sql, index) => {
            if (index > 1 && isFamilyCas(sql)) {
              const next = await family(tables.two).rotateRpc(
                rotation(current.jti, current.version, 'rt-1')
              );
              current = { jti: next.newJti, version: next.newVersion };
            }
          }
        );
        await expect(
          family(db).revokeFamilyIfFirstJtiRpc(U, 'rt-1', 'manual_revocation')
        ).rejects.toBeInstanceOf(RefreshFamilyOutcomeUnknownError);
        expect(await familyRow(tables)).toMatchObject({
          version: String(current.version),
          revoked_reason: null,
        });
        expect(current.version).toBeGreaterThan(1);
      });
    });

    it('answers a rotation whose acknowledgement was lost and whose read-back fails as outcome unknown', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        let casSeen = false;
        const db = scripted(tables.one, (sql) => {
          if (isFamilyCas(sql)) {
            casSeen = true;
            return { executes: true };
          }
          // Every read after the lost acknowledgement fails: the outcome cannot be established.
          return casSeen && isFamilyRead(sql) ? { executes: false } : null;
        });
        const error = await family(db)
          .rotateRpc(rotation('rt-1', 1, 'rt-1'))
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(RefreshFamilyOutcomeUnknownError);
        // Still a store failure, under its own code.
        expect(error).toBeInstanceOf(RuntimePortUnavailableError);
        expect((error as RefreshFamilyOutcomeUnknownError).code).toBe(
          'refresh_family_outcome_unavailable'
        );
        // The rotation did commit: the old token is spent, so a retry with it must not be invited.
        expect(await familyRow(tables)).toMatchObject({ version: '2' });
      });
    });

    it('answers outcome unknown when the read-back fails after a write that may not have been sent', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        let casSeen = false;
        const db = scripted(tables.one, (sql) => {
          if (isFamilyCas(sql)) {
            casSeen = true;
            return { executes: false };
          }
          return casSeen && isFamilyRead(sql) ? { executes: false } : null;
        });
        await expect(family(db).rotateRpc(rotation('rt-1', 1, 'rt-1'))).rejects.toBeInstanceOf(
          RefreshFamilyOutcomeUnknownError
        );
        expect(await familyRow(tables)).toMatchObject({ version: '1' });
      });
    });

    it('answers outcome unknown even after a read-back found the family at the revision the lost write expected', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        // Statements: read, CAS (lost, never sent), read (the same revision), CAS (loses to another
        // connection's revocation), read (fails). The same revision does not show the lost write
        // will never land: the server may still be running it, and the CAS that lost may have lost
        // to it rather than to the revocation. The caller cannot be told the family is as it was.
        const db = scripted(
          tables.one,
          (sql, index) => {
            if (index === 1) return { executes: false };
            if (index === 4) return { executes: false };
            return null;
          },
          async (sql, index) => {
            if (index === 3 && isFamilyCas(sql)) {
              await new PostgresRefreshFamilyStore(tables.two).revokeUserFamilies({
                tenantId: T,
                userId: U,
                reason: 'logout',
              });
            }
          }
        );
        await expect(family(db).rotateRpc(rotation('rt-1', 1, 'rt-1'))).rejects.toBeInstanceOf(
          RefreshFamilyOutcomeUnknownError
        );
        expect(await familyRow(tables)).toMatchObject({ version: '1', revoked_reason: 'logout' });
      });
    });

    it('answers a revocation whose acknowledgement was lost and whose read-back fails as outcome unknown', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        let casSeen = false;
        const db = scripted(tables.one, (sql) => {
          if (isFamilyCas(sql)) {
            casSeen = true;
            return { executes: true };
          }
          return casSeen && isFamilyRead(sql) ? { executes: false } : null;
        });
        await expect(
          family(db).revokeFamilyIfFirstJtiRpc(U, 'rt-1', 'manual_revocation')
        ).rejects.toBeInstanceOf(RefreshFamilyOutcomeUnknownError);
        expect((await familyRow(tables))?.revoked_reason).toBe('manual_revocation');
      });
    });

    it('answers the outcome of the earlier of two lost writes when that one lands', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        // Statements: read, rotation (held: the server still runs it), read (the old revision),
        // rotation (never sent), then the held rotation commits before the next read.
        const held = heldBack(tables.one, isFamilyCas);
        let rotations = 0;
        let committed = false;
        const db: PostgresQueryClient = {
          async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
            if (isFamilyCas(sql) && ++rotations === 2) throw dropped();
            if (isFamilyRead(sql) && rotations === 2 && !committed) {
              committed = true;
              await held.commit();
            }
            return held.db.query<Row>(sql, values);
          },
        };
        // Deciding again on the row the first rotation left would take its own token for a replay.
        const rotated = await family(db).rotateRpc(rotation('rt-1', 1, 'rt-1'));
        expect(rotations).toBe(2);
        expect(rotated).toMatchObject({ newVersion: 2, familyJti: 'rt-1' });
        expect(await familyRow(tables)).toMatchObject({
          version: '2',
          last_jti: rotated.newJti,
          revoked_reason: null,
        });
        await expect(
          family(tables.two).rotateRpc(rotation(rotated.newJti, 2, 'rt-1'))
        ).resolves.toMatchObject({ newVersion: 3 });
      });
    });

    it('answers a lost write that commits just before the last look once the rounds have run out', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        // The first rotation is held; every later one is never sent, until the rounds run out. The
        // held one commits just before the read that follows them.
        const held = heldBack(tables.one, isFamilyCas);
        let rotations = 0;
        let committed = false;
        const db: PostgresQueryClient = {
          async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
            if (isFamilyCas(sql) && ++rotations > 1) throw dropped();
            if (isFamilyRead(sql) && rotations === 5 && !committed) {
              committed = true;
              await held.commit();
            }
            return held.db.query<Row>(sql, values);
          },
        };
        const rotated = await family(db).rotateRpc(rotation('rt-1', 1, 'rt-1'));
        expect(committed).toBe(true);
        expect(rotated).toMatchObject({ newVersion: 2, familyJti: 'rt-1' });
        expect(await familyRow(tables)).toMatchObject({ version: '2', last_jti: rotated.newJti });
      });
    });

    it('answers outcome unknown rather than a refusal its lost write could still make false', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc({ ...createRequest('rt-1'), ttl: 1 });
        // Statements: read, rotation (held: the server still runs it), then the family ends by the
        // clock before the next read, which finds the very row the rotation was decided on.
        const held = heldBack(tables.one, isFamilyCas);
        let rotationSent = false;
        let waited = false;
        const db: PostgresQueryClient = {
          async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
            if (isFamilyCas(sql)) rotationSent = true;
            if (isFamilyRead(sql) && rotationSent && !waited) {
              waited = true;
              await sleep(1_200);
            }
            return held.db.query<Row>(sql, values);
          },
        };
        await expect(family(db).rotateRpc(rotation('rt-1', 1, 'rt-1'))).rejects.toBeInstanceOf(
          RefreshFamilyOutcomeUnknownError
        );
        // "Expired" would have been false: the held rotation can still commit, and does.
        await held.commit();
        expect(await familyRow(tables)).toMatchObject({ version: '2', revision: '2' });
      });
    });

    it('answers a refusal once the row has moved on from the one its lost write was decided on', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc(createRequest('rt-1'));
        // Statements: read, revocation (lost), [another exchange rotates], read (version 2): the
        // lost revocation names revision 1, so it can never land and "not current" stands.
        const db = scripted(
          tables.one,
          (sql, index) => (index === 1 ? { executes: false } : null),
          async (sql, index) => {
            if (index === 2) await family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'));
          }
        );
        await expect(
          family(db).revokeFamilyIfCurrentRpc(U, 'rt-1', 1, 'logout')
        ).resolves.toMatchObject({ outcome: 'not_current' });
        expect(await familyRow(tables)).toMatchObject({ version: '2', revoked_reason: null });
      });
    });
  }
);

describe.skipIf(!databaseUrl)(
  'PostgreSQL refresh families: a creation whose answer was lost',
  () => {
    it('answers outcome unknown, leaving the family another exchange created after its write as it is', async () => {
      await withFamilyTables(async (tables) => {
        // A's insertion commits but its answer is lost; B creates the user's family (replacing A's)
        // before A reads back. A cannot tell whether its family landed and was replaced, so the
        // outcome is unknown rather than the plain store failure that says nothing was written.
        const lost = droppingConnection(tables.one, { match: isFamilyUpsert, executes: true });
        const racing = afterCreationWrite(lost, () =>
          family(tables.two).createFamilyRpc(createRequest('rt-b'))
        );
        const error = await family(racing)
          .createFamilyRpc(createRequest('rt-a'))
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(RefreshFamilyOutcomeUnknownError);
        // B's family is the user's, untouched, and its token still rotates.
        expect(await familyRow(tables)).toMatchObject({
          family_id: 'rt-b',
          version: '1',
          revoked_reason: null,
        });
        const rotated = await family(tables.two).rotateRpc(rotation('rt-b', 1, 'rt-b'));
        expect(rotated).toMatchObject({ newVersion: 2, familyJti: 'rt-b' });
      });
    });

    it('replaces again when a lost replacement left the earlier family at the revision it read', async () => {
      await withFamilyTables(async (tables) => {
        // The replacement never reached the server and the earlier family is still at the revision
        // read: it can only have been the user's family before this grant, so replacing it at that
        // revision again is what the first replacement would have done.
        await family(tables.one).createFamilyRpc(createRequest('rt-old'));
        const unsent = droppingConnection(tables.one, { match: isFamilyReplace, executes: false });
        await expect(
          family(unsent).createFamilyRpc(createRequest('rt-new'))
        ).resolves.toMatchObject({ newJti: 'rt-new' });
        expect(await familyRow(tables)).toMatchObject({ family_id: 'rt-new', version: '1' });
        await expect(family(tables.two).rotateRpc(rotation('rt-old', 1, 'rt-old'))).rejects.toThrow(
          FAMILY_REPLACED
        );
      });
    });

    it('inserts again when the read-back finds no family at all', async () => {
      await withFamilyTables(async (tables) => {
        const unsent = droppingConnection(tables.one, { match: isFamilyUpsert, executes: false });
        await expect(family(unsent).createFamilyRpc(createRequest('rt-1'))).resolves.toMatchObject({
          newJti: 'rt-1',
        });
        expect(await familyRow(tables)).toMatchObject({ family_id: 'rt-1', version: '1' });
      });
    });

    it('keeps a handed-out family as it is when the first insertion commits late', async () => {
      await withFamilyTables(async (tables) => {
        // The first insertion times out while the server still runs it; the read finds no family
        // and the second creates it. The family is handed out and rotated, then the first commits.
        const held = heldBack(tables.one, isFamilyUpsert);
        await expect(family(held.db).createFamilyRpc(createRequest('rt-1'))).resolves.toMatchObject(
          { newJti: 'rt-1' }
        );
        const rotated = await family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'));
        await held.commit();
        expect(await familyRow(tables)).toMatchObject({
          family_id: 'rt-1',
          version: '2',
          last_jti: rotated.newJti,
          revoked_reason: null,
        });
        await expect(
          family(tables.two).rotateRpc(rotation(rotated.newJti, 2, 'rt-1'))
        ).resolves.toMatchObject({ newVersion: 3 });
      });
    });

    it('leaves a newer family and its logout as they are when the first insertion commits late', async () => {
      await withFamilyTables(async (tables) => {
        // The first insertion times out while the server still runs it; the second creates the
        // family, which is handed out and rotated. The user signs in again (a newer family) and logs
        // out; only then does the first insertion commit.
        const held = heldBack(tables.one, isFamilyUpsert);
        await expect(family(held.db).createFamilyRpc(createRequest('rt-1'))).resolves.toMatchObject(
          { newJti: 'rt-1' }
        );
        const rotated = await family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'));
        await family(tables.two).createFamilyRpc(createRequest('rt-c'));
        await new PostgresRefreshFamilyStore(tables.two).revokeUserFamilies({
          tenantId: T,
          userId: U,
          reason: 'logout',
        });
        await held.commit();
        // The newer family stays, still logged out; neither token of ours is usable again.
        expect(await familyRow(tables)).toMatchObject({
          family_id: 'rt-c',
          version: '1',
          revoked_reason: 'logout',
        });
        await expect(family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'))).rejects.toThrow(
          FAMILY_REPLACED
        );
        await expect(
          family(tables.two).rotateRpc(rotation(rotated.newJti, 2, 'rt-1'))
        ).rejects.toThrow(FAMILY_REPLACED);
        await expect(family(tables.two).rotateRpc(rotation('rt-c', 1, 'rt-c'))).rejects.toThrow(
          FAMILY_REVOKED
        );
      });
    });

    it('leaves the family another exchange created when its insertion commits after it gave up', async () => {
      await withFamilyTables(async (tables) => {
        // The insertion times out while the server still runs it; another exchange creates the
        // user's family before the read-back, so this creation gives up. Then its insertion commits.
        const held = heldBack(tables.one, isFamilyUpsert);
        const racing = afterCreationWrite(held.db, () =>
          family(tables.two).createFamilyRpc(createRequest('rt-b'))
        );
        await expect(family(racing).createFamilyRpc(createRequest('rt-a'))).rejects.toBeInstanceOf(
          RefreshFamilyOutcomeUnknownError
        );
        await held.commit();
        expect(await familyRow(tables)).toMatchObject({
          family_id: 'rt-b',
          version: '1',
          revoked_reason: null,
        });
        await expect(
          family(tables.two).rotateRpc(rotation('rt-b', 1, 'rt-b'))
        ).resolves.toMatchObject({ newVersion: 2, familyJti: 'rt-b' });
      });
    });

    it('answers created when its first insertion commits just before the second one', async () => {
      await withFamilyTables(async (tables) => {
        // Statements: read (none), insertion (held), read (none), insertion: the held one commits
        // just before it, so this one inserts nothing; read (ours).
        const held = heldBack(tables.one, isFamilyUpsert);
        let insertions = 0;
        const db: PostgresQueryClient = {
          async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
            if (isFamilyUpsert(sql) && ++insertions === 2) await held.commit();
            return held.db.query<Row>(sql, values);
          },
        };
        await expect(family(db).createFamilyRpc(createRequest('rt-1'))).resolves.toMatchObject({
          version: 1,
          newJti: 'rt-1',
        });
        expect(insertions).toBe(2);
        // The row is the first insertion's, not written again.
        expect(await familyRow(tables)).toMatchObject({
          family_id: 'rt-1',
          version: '1',
          last_jti: 'rt-1',
          revoked_reason: null,
          revision: '1',
        });
        await expect(
          family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'))
        ).resolves.toMatchObject({ newVersion: 2 });
      });
    });

    it('does not bring back a family that has ended and been removed when an insertion commits late', async () => {
      await withFamilyTables(async (tables) => {
        // A one-second family: created by the second insertion while the first is held, it ends,
        // the sweep removes it, and only then does the first insertion commit.
        const held = heldBack(tables.one, isFamilyUpsert);
        await expect(
          family(held.db).createFamilyRpc({ ...createRequest('rt-1'), ttl: 1 })
        ).resolves.toMatchObject({ newJti: 'rt-1' });
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        // Created ten minutes ago: old enough for the sweep, not only past its removal time.
        await tables.second.query(
          `UPDATE authrim_aws_refresh_families SET created_at_ms = created_at_ms - 600000
            WHERE tenant_id = $1 AND user_id = $2`,
          [T, U]
        );
        await expect(new PostgresRefreshFamilyStore(tables.two).pruneExpired()).resolves.toBe(1);
        await held.commit();
        expect(await familyRow(tables)).toBeUndefined();
      });
    });

    it('keeps an ended family that is not yet old enough to remove, so a late insertion finds it', async () => {
      await withFamilyTables(async (tables) => {
        // The first insertion is held; the second creates the family, which is handed out and
        // rotated under a lifetime shortened to one second. It ends and the sweep runs; only then
        // does the first insertion commit, still within its window.
        const held = heldBack(tables.one, isFamilyUpsert);
        await expect(family(held.db).createFamilyRpc(createRequest('rt-1'))).resolves.toMatchObject(
          { newJti: 'rt-1' }
        );
        const shortened = { ttl: 1, sliding: true, absoluteTtl: 30 * DAY_S };
        const rotated = await family(tables.two).rotateRpc({
          ...rotation('rt-1', 1, 'rt-1'),
          lifetime: shortened,
        });
        await sleep(1_200);
        const sweep = new PostgresRefreshFamilyStore(tables.two);
        await expect(sweep.pruneExpired()).resolves.toBe(0);
        await held.commit();
        // The late insertion found the row and did nothing: the spent first token stays refused.
        expect(await familyRow(tables)).toMatchObject({
          family_id: 'rt-1',
          version: '2',
          last_jti: rotated.newJti,
          revoked_reason: null,
        });
        await expect(family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'))).rejects.toThrow(
          FAMILY_EXPIRED
        );
        // Once old enough, the row goes.
        await tables.second.query(
          `UPDATE authrim_aws_refresh_families SET created_at_ms = created_at_ms - 600000
            WHERE tenant_id = $1 AND user_id = $2`,
          [T, U]
        );
        await expect(sweep.pruneExpired()).resolves.toBe(1);
      });
    });

    it('answers created when its second insertion finds the family key taken by its first, committed meanwhile', async () => {
      await withFamilyTables(async (tables) => {
        // Statements: read (none), insertion (held), read (none), insertion: the held one commits
        // while it runs, and the server reports the family key taken (both insertions got past the
        // user's key before either committed, and the family key is checked first); read (ours).
        const held = heldBack(tables.one, isFamilyUpsert);
        let insertions = 0;
        const db: PostgresQueryClient = {
          async query<Row extends Record<string, unknown>>(sql: string, values: unknown[]) {
            if (isFamilyUpsert(sql) && ++insertions === 2) {
              await held.commit();
              throw familyKeyTaken();
            }
            return held.db.query<Row>(sql, values);
          },
        };
        await expect(family(db).createFamilyRpc(createRequest('rt-1'))).resolves.toMatchObject({
          version: 1,
          newJti: 'rt-1',
        });
        expect(insertions).toBe(2);
        expect(await familyRow(tables)).toMatchObject({
          family_id: 'rt-1',
          version: '1',
          revoked_reason: null,
          revision: '1',
        });
        await expect(
          family(tables.two).rotateRpc(rotation('rt-1', 1, 'rt-1'))
        ).resolves.toMatchObject({ newVersion: 2 });
      });
    });

    it('refuses a JWT ID that is already another user family when no write of its own is outstanding', async () => {
      await withFamilyTables(async (tables) => {
        await family(tables.one).createFamilyRpc({ ...createRequest('rt-1'), userId: 'user-b' });
        await expect(family(tables.two).createFamilyRpc(createRequest('rt-1'))).rejects.toThrow(
          'invalid_request: Refresh token family already exists'
        );
        expect(await familyRow(tables)).toBeUndefined();
        const other = await tables.second.query(
          `SELECT user_id, version FROM authrim_aws_refresh_families WHERE family_id = 'rt-1'`,
          []
        );
        expect(other.rows).toEqual([{ user_id: 'user-b', version: '1' }]);
      });
    });

    it('leaves the new family as rotated when its first replacement of the earlier one commits late', async () => {
      await withFamilyTables(async (tables) => {
        // Statements: read (rt-old), replacement (held: the server still runs it), read (rt-old at
        // the revision read), replacement (wins). The new family is handed out and rotated; only
        // then does the held replacement commit, naming a family and revision that are gone.
        await family(tables.one).createFamilyRpc(createRequest('rt-old'));
        const held = heldBack(tables.one, isFamilyReplace);
        await expect(
          family(held.db).createFamilyRpc(createRequest('rt-new'))
        ).resolves.toMatchObject({ version: 1, newJti: 'rt-new' });
        const rotated = await family(tables.two).rotateRpc(rotation('rt-new', 1, 'rt-new'));
        await held.commit();
        expect(await familyRow(tables)).toMatchObject({
          family_id: 'rt-new',
          version: '2',
          last_jti: rotated.newJti,
          revoked_reason: null,
        });
        // The version-1 token is spent: presented again, it is a replay.
        await expect(family(tables.two).rotateRpc(rotation('rt-new', 1, 'rt-new'))).rejects.toThrow(
          THEFT_VERSION
        );
      });
    });
  }
);

describe.skipIf(!databaseUrl)('PostgreSQL refresh families: the lifetime model at creation', () => {
  it.each([
    ['sliding with no absolute end', { ttl: 30 * DAY_S, sliding: true, absoluteTtl: null }],
    [
      'sliding with an absolute end beyond the ceiling',
      { ttl: 30 * DAY_S, sliding: true, absoluteTtl: 401 * DAY_S },
    ],
    [
      'a token lifetime beyond the ceiling',
      { ttl: 401 * DAY_S, sliding: false, absoluteTtl: null },
    ],
  ])('refuses %s, creating nothing', async (_name, lifetime) => {
    await withFamilyTables(async (tables) => {
      await expect(
        family(tables.one).createFamilyRpc(createRequest('rt-1', lifetime))
      ).rejects.toThrow(REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE);
      expect(await familyRow(tables)).toBeUndefined();
    });
  });

  it('creates a family under a model it can rotate under, and rotates it', async () => {
    await withFamilyTables(async (tables) => {
      const lifetime = { ttl: 30 * DAY_S, sliding: true, absoluteTtl: 90 * DAY_S };
      await family(tables.one).createFamilyRpc(createRequest('rt-1', lifetime));
      await expect(
        family(tables.one).rotateRpc({ ...rotation('rt-1', 1, 'rt-1'), lifetime })
      ).resolves.toMatchObject({ newVersion: 2 });
    });
  });
});
