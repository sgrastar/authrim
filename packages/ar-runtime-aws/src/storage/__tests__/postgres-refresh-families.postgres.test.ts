import { describe, expect, it } from 'vitest';
import type { RefreshFamilyCreateRequest } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import {
  PostgresRefreshFamilyStore,
  REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE,
} from '../postgres-refresh-families';
import {
  FAMILY_EXPIRED,
  FAMILY_NOT_FOUND,
  FAMILY_REPLACED,
  FAMILY_REVOKED,
  SCOPE_NOT_ALLOWED,
  THEFT_JTI,
  THEFT_VERSION,
  VERSION_MISMATCH,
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

function createRequest(jti: string, extra: Partial<RefreshFamilyCreateRequest> = {}) {
  return {
    jti,
    userId: U,
    clientId: C,
    scope: 'openid profile offline_access',
    ttl: 30 * DAY_S,
    tenantId: T,
    bound: { kind: 'bound' as const, ms: 1_700_000_000_000 },
    sessionId: 'g1:apac:0:session_x',
    sid: 'sid-1',
    ...extra,
  };
}

function family(db: PostgresQueryClient, jti = 'locator', tenantId = T) {
  return new PostgresRefreshFamilyStore(db).forFamily({ tenantId, clientId: C, jti });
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
    `SELECT version, last_jti, revoked_at_ms, revoked_reason, bound_source,
            revocation_bound_at_ms::text AS bound_ms, revision
       FROM authrim_aws_refresh_families WHERE family_id = $1`,
    [familyId]
  );
  return result.rows[0] as
    | {
        version: string;
        last_jti: string;
        revoked_at_ms: string | null;
        revoked_reason: string | null;
        bound_source: string | null;
        bound_ms: string | null;
        revision: string;
      }
    | undefined;
}

describe.skipIf(!databaseUrl)('PostgreSQL refresh families', () => {
  it('creates, validates and rotates a family, keeping its session and bound', async () => {
    await withFamilyTables(async (tables) => {
      const store = family(tables.one);
      await expect(store.createFamilyRpc(createRequest('rt-1'))).resolves.toEqual({
        version: 1,
        newJti: 'rt-1',
        expiresIn: 30 * DAY_S,
        allowedScope: 'openid profile offline_access',
        bound: { kind: 'bound', ms: 1_700_000_000_000, source: 'supplied' },
      });
      const valid = await store.validateRpc(U, 1, C, 'rt-1');
      expect(valid).toMatchObject({
        valid: true,
        family: { first_jti: 'rt-1', session_id: 'g1:apac:0:session_x', sid: 'sid-1' },
      });
      const rotated = await store.rotateRpc({
        ...rotation('rt-1', 1, 'rt-1'),
        requestedScope: 'openid',
      });
      expect(rotated).toMatchObject({ newVersion: 2, familyJti: 'rt-1', allowedScope: 'openid' });
      expect(rotated.newJti).toMatch(/^rt_/u);
      await expect(store.validateRpc(U, 1, C, 'rt-1')).resolves.toEqual({ valid: false });
      await expect(store.validateRpc(U, 2, C, rotated.newJti)).resolves.toMatchObject({
        valid: true,
        family: { sid: 'sid-1', revocation_bound_at_ms: 1_700_000_000_000 },
      });
    });
  });

  it('reads back a single resource audience, a list of them, the auth context and the release', async () => {
    await withFamilyTables(async (tables) => {
      const store = family(tables.one);
      const authContext = { amr: ['hwk', 'user'], acr: 'urn:example:loa:2', auth_time: 1_700 };
      await store.createFamilyRpc(
        createRequest('rt-aud-1', {
          resourceAudience: 'https://id.example.test',
          authContext,
          releaseApproval: ['email'],
        })
      );
      await expect(store.validateRpc(U, 1, C, 'rt-aud-1')).resolves.toMatchObject({
        valid: true,
        family: {
          resource_aud: 'https://id.example.test',
          auth_context: authContext,
          release_approval: ['email'],
        },
      });
      await store.createFamilyRpc(
        createRequest('rt-aud-2', { resourceAudience: ['https://a.test', 'https://b.test'] })
      );
      const read = await store.validateRpc(U, 1, C, 'rt-aud-2');
      expect(read.family?.resource_aud).toEqual(['https://a.test', 'https://b.test']);
      expect(read.family).not.toHaveProperty('auth_context');
      expect(read.family).not.toHaveProperty('release_approval');
    });
  });

  it('answers the rotator refusals: unknown, higher version, scope; then a replay revokes the family', async () => {
    await withFamilyTables(async (tables) => {
      const store = family(tables.one);
      await expect(store.rotateRpc(rotation('rt-1', 1))).rejects.toThrow(FAMILY_NOT_FOUND);
      await store.createFamilyRpc(createRequest('rt-1'));
      await expect(store.rotateRpc(rotation('rt-1', 2))).rejects.toThrow(VERSION_MISMATCH);
      await expect(
        store.rotateRpc({ ...rotation('rt-1', 1), requestedScope: 'openid admin' })
      ).rejects.toThrow(SCOPE_NOT_ALLOWED);
      expect((await row(tables, 'rt-1'))?.revoked_at_ms).toBeNull();
      const { newJti } = await store.rotateRpc(rotation('rt-1', 1, 'rt-1'));
      await expect(store.rotateRpc(rotation('rt-1', 1, 'rt-1'))).rejects.toThrow(THEFT_VERSION);
      expect((await row(tables, 'rt-1'))?.revoked_reason).toBe('theft_detected');
      // The current token is refused too, and nothing more is written.
      await expect(store.rotateRpc(rotation(newJti, 2, 'rt-1'))).rejects.toThrow(FAMILY_REVOKED);
      await expect(store.getFamilyRpc(U)).resolves.toBeNull();
    });
  });

  it('revokes the family on another JWT ID at the current version', async () => {
    await withFamilyTables(async (tables) => {
      const store = family(tables.one);
      await store.createFamilyRpc(createRequest('rt-1'));
      await expect(store.rotateRpc(rotation('forged', 1, 'rt-1'))).rejects.toThrow(THEFT_JTI);
      expect((await row(tables, 'rt-1'))?.revoked_reason).toBe('jti_mismatch');
    });
  });

  it('refuses a token of a replaced family without revoking the current one (fid)', async () => {
    await withFamilyTables(async (tables) => {
      const store = family(tables.one);
      await store.createFamilyRpc(createRequest('rt-old'));
      const { newJti: oldCurrent } = await store.rotateRpc(rotation('rt-old', 1, 'rt-old'));
      await store.createFamilyRpc(createRequest('rt-new'));
      // Stale and current tokens of the replaced family: refused, the new family untouched.
      await expect(store.rotateRpc(rotation('rt-old', 1, 'rt-old'))).rejects.toThrow(
        FAMILY_REPLACED
      );
      await expect(store.rotateRpc(rotation(oldCurrent, 2, 'rt-old'))).rejects.toThrow(
        FAMILY_REPLACED
      );
      expect(await row(tables, 'rt-old')).toBeUndefined();
      expect((await row(tables, 'rt-new'))?.revoked_at_ms).toBeNull();
      await expect(store.rotateRpc(rotation('rt-new', 1, 'rt-new'))).resolves.toMatchObject({
        newVersion: 2,
      });
      // Without fid the rotator's rule applies: the same version with another JWT ID is a replay.
      const other = family(tables.one);
      await other.createFamilyRpc(createRequest('rt-3'));
      await expect(other.rotateRpc(rotation('rt-new', 1))).rejects.toThrow(THEFT_JTI);
    });
  });

  it('keeps tenants apart', async () => {
    await withFamilyTables(async (tables) => {
      await family(tables.one).createFamilyRpc(createRequest('rt-1'));
      const other = family(tables.one, 'locator', 'tenant-b');
      await expect(other.validateRpc(U, 1, C, 'rt-1')).resolves.toEqual({ valid: false });
      await expect(other.getFamilyRpc(U)).resolves.toBeNull();
      await expect(
        other.rotateRpc({ ...rotation('rt-1', 1), tenantId: 'tenant-b' })
      ).rejects.toThrow(FAMILY_NOT_FOUND);
      await expect(other.revokeByJtiRpc('rt-1', undefined, 'rt-1')).resolves.toBe(false);
      await expect(other.settleFamilyObligationRpc({ firstJti: 'rt-1' })).resolves.toEqual({
        v: 1,
        outcome: 'absent',
      });
      // A request naming another tenant than the store's is refused.
      await expect(
        family(tables.one).rotateRpc({ ...rotation('rt-1', 1), tenantId: 'tenant-b' })
      ).rejects.toThrow('invalid_request: Tenant mismatch');
      expect((await row(tables, 'rt-1'))?.revoked_at_ms).toBeNull();
    });
  });

  it('accepts a lifetime of 400 days and refuses a longer one', async () => {
    await withFamilyTables(async (tables) => {
      const store = family(tables.one);
      await expect(
        store.createFamilyRpc(createRequest('rt-1', { ttl: 400 * DAY_S }))
      ).resolves.toMatchObject({ expiresIn: 400 * DAY_S });
      await expect(
        store.createFamilyRpc(createRequest('rt-2', { ttl: 400 * DAY_S + 1 }))
      ).rejects.toThrow(REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE);
      await expect(
        store.rotateRpc({
          ...rotation('rt-1', 1),
          lifetime: { ttl: 400 * DAY_S + 1, sliding: true, absoluteTtl: 400 * DAY_S },
        })
      ).rejects.toThrow(REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE);
      // A sliding family with no absolute end, or one past the bound, would be renewed for ever.
      await expect(
        store.rotateRpc({
          ...rotation('rt-1', 1),
          lifetime: { ttl: 400 * DAY_S, sliding: true, absoluteTtl: null },
        })
      ).rejects.toThrow(REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE);
      await expect(
        store.rotateRpc({
          ...rotation('rt-1', 1),
          lifetime: { ttl: 400 * DAY_S, sliding: true, absoluteTtl: 400 * DAY_S + 1 },
        })
      ).rejects.toThrow(REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE);
      expect((await row(tables, 'rt-1'))?.revoked_at_ms).toBeNull();
      const slid = await store.rotateRpc({
        ...rotation('rt-1', 1),
        lifetime: { ttl: 400 * DAY_S, sliding: true, absoluteTtl: 400 * DAY_S },
      });
      expect(slid.expiresIn).toBeGreaterThan(400 * DAY_S - 5);
    });
  });

  it('refuses an expired family and revokes one whose absolute limit has passed', async () => {
    await withFamilyTables(async (tables) => {
      const store = family(tables.one);
      await store.createFamilyRpc(createRequest('rt-1'));
      await tables.first.query(
        `UPDATE authrim_aws_refresh_families
            SET created_at_ms = created_at_ms - 10000000, last_used_at_ms = last_used_at_ms - 10000000`
      );
      await expect(
        store.rotateRpc({
          ...rotation('rt-1', 1),
          lifetime: { ttl: DAY_S, sliding: true, absoluteTtl: 60 },
        })
      ).rejects.toThrow(FAMILY_EXPIRED);
      expect((await row(tables, 'rt-1'))?.revoked_reason).toBe('expired');

      await store.createFamilyRpc(createRequest('rt-2'));
      await tables.first.query(
        `UPDATE authrim_aws_refresh_families
            SET created_at_ms = created_at_ms - 2000, expires_at_ms = created_at_ms - 1000,
                delete_after_ms = created_at_ms - 1000`
      );
      await expect(store.rotateRpc(rotation('rt-2', 1))).rejects.toThrow(FAMILY_EXPIRED);
      await expect(store.validateRpc(U, 1, C, 'rt-2')).resolves.toEqual({ valid: false });
    });
  });

  it('revokes the family of a non-latest token by its fid (RFC 7009)', async () => {
    await withFamilyTables(async (tables) => {
      const store = family(tables.one);
      await store.createFamilyRpc(createRequest('rt-1'));
      await store.rotateRpc(rotation('rt-1', 1, 'rt-1'));
      await expect(store.revokeByJtiRpc('rt-1', undefined, 'rt-1')).resolves.toBe(true);
      expect((await row(tables, 'rt-1'))?.revoked_reason).toBe('token_revocation');
      await expect(store.revokeByJtiRpc('rt-1', undefined, 'rt-1')).resolves.toBe(false);
      // Without fid: the family issued with, or now ending in, the JWT ID.
      await store.createFamilyRpc(createRequest('rt-2'));
      const { newJti } = await store.rotateRpc(rotation('rt-2', 1, 'rt-2'));
      await expect(store.revokeByJtiRpc('unknown')).resolves.toBe(false);
      await expect(store.revokeByJtiRpc(newJti)).resolves.toBe(true);
    });
  });

  it('assigns the epoch bound to a caller without one, or none when the epoch cannot be read', async () => {
    await withFamilyTables(async (tables) => {
      const assigning = new PostgresRefreshFamilyStore(tables.one, {
        readRevocationEpoch: async () => 5_000,
      }).forFamily({ tenantId: T, clientId: C, jti: 'x' });
      await expect(
        assigning.createFamilyRpc(createRequest('rt-1', { bound: undefined }))
      ).resolves.toMatchObject({ bound: { kind: 'bound', ms: 5_001, source: 'store_assigned' } });
      const failing = new PostgresRefreshFamilyStore(tables.one, {
        readRevocationEpoch: async () => {
          throw new Error('down');
        },
      }).forFamily({ tenantId: T, clientId: C, jti: 'x' });
      await expect(
        failing.createFamilyRpc(createRequest('rt-2', { bound: undefined }))
      ).resolves.toMatchObject({ bound: { kind: 'unbounded', source: 'store_unbounded' } });
      expect(await row(tables, 'rt-2')).toMatchObject({
        bound_source: 'store_unbounded',
        bound_ms: null,
      });
    });
  });

  it('fails closed when the store cannot be read', async () => {
    const broken: PostgresQueryClient = {
      async query() {
        throw new Error('Connection terminated unexpectedly');
      },
    };
    const store = family(broken);
    await expect(store.validateRpc(U, 1, C, 'rt-1')).rejects.toThrow(
      'refresh_family_store_unavailable'
    );
    await expect(store.rotateRpc(rotation('rt-1', 1))).rejects.toThrow(
      'refresh_family_store_unavailable'
    );
    await expect(store.createFamilyRpc(createRequest('rt-1'))).rejects.toThrow(
      'refresh_family_store_unavailable'
    );
    await expect(
      new PostgresRefreshFamilyStore(broken).revokeUserFamilies({
        tenantId: T,
        userId: U,
        reason: 'logout',
      })
    ).rejects.toThrow('refresh_family_store_unavailable');
  });

  it('recognises its own writes after a lost acknowledgement', async () => {
    await withFamilyTables(async (tables) => {
      const lostCreate = droppingConnection(tables.one, { match: isFamilyUpsert, executes: true });
      await expect(
        family(lostCreate).createFamilyRpc(createRequest('rt-1'))
      ).resolves.toMatchObject({
        newJti: 'rt-1',
      });
      const lostRotate = droppingConnection(tables.one, { match: isFamilyCas, executes: true });
      const rotated = await family(lostRotate).rotateRpc(rotation('rt-1', 1, 'rt-1'));
      // The committed rotation is the answer: its JWT ID is the family's latest, at version 2.
      expect(await row(tables, 'rt-1')).toMatchObject({ version: '2', last_jti: rotated.newJti });
      // A write that never reached the database is made once on the next round.
      const unsent = droppingConnection(tables.one, { match: isFamilyCas, executes: false });
      const again = await family(unsent).rotateRpc(rotation(rotated.newJti, 2, 'rt-1'));
      expect(await row(tables, 'rt-1')).toMatchObject({ version: '3', last_jti: again.newJti });
      // A replay whose revocation's acknowledgement is lost is still a replay.
      const lostRevoke = droppingConnection(tables.one, { match: isFamilyCas, executes: true });
      await expect(family(lostRevoke).rotateRpc(rotation('rt-1', 1, 'rt-1'))).rejects.toThrow(
        THEFT_VERSION
      );
      expect((await row(tables, 'rt-1'))?.revoked_reason).toBe('theft_detected');
    });
  });

  it('answers a creation whose acknowledgement was lost and then revoked as created', async () => {
    await withFamilyTables(async (tables) => {
      const lost = droppingConnection(tables.one, { match: isFamilyUpsert, executes: true });
      // The logout lands between the insertion and the read-back (a creation reads the row before
      // it writes too, so the first read is not the one to interleave with).
      let inserted = false;
      const racing = interleaved(
        lost,
        (sql) => {
          if (isFamilyUpsert(sql)) inserted = true;
          return inserted && sql.includes('LEFT JOIN authrim_aws_refresh_families');
        },
        () =>
          new PostgresRefreshFamilyStore(tables.two).revokeUserFamilies({
            tenantId: T,
            userId: U,
            reason: 'logout',
          })
      );
      await expect(family(racing).createFamilyRpc(createRequest('rt-1'))).resolves.toMatchObject({
        newJti: 'rt-1',
      });
      // Not created again: the revocation that followed it stands.
      expect((await row(tables, 'rt-1'))?.revoked_reason).toBe('logout');
    });
  });
});
