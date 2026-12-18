/**
 * A code replay's refresh family obligation, settled against the family store through the
 * revocation settler, by the code sweep.
 */
import { describe, expect, it } from 'vitest';
import {
  PostgresAuthorizationCodeStore,
  sweepAuthorizationCodes,
} from '../postgres-authorization-code';
import { PostgresRefreshFamilyStore } from '../postgres-refresh-families';
import {
  PostgresTokenRevocationStore,
  createTokenRevocationObligationSettler,
} from '../postgres-token-revocation';
import type { RefreshTokenFamiliesPort } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { codeHash, codeRequest, consumeRequest } from './authorization-code-pg-fixture';
import { databaseUrl, withFamilyTables, type FamilyTables } from './refresh-family-pg-fixture';

async function codeRow(tables: FamilyTables, code: string) {
  const result = await tables.first.query(
    `SELECT obligations FROM authrim_aws_authorization_codes WHERE code_sha256 = $1`,
    [codeHash(code)]
  );
  return result.rows[0] as { obligations: Array<{ kind: string; state: string }> } | undefined;
}

/** A code whose redeemer abandoned what it minted (an access token and a refresh family). */
async function abandonedCode(tables: FamilyTables, familyJti: string): Promise<string> {
  const request = codeRequest({ ttlSeconds: 1 });
  await new PostgresAuthorizationCodeStore(tables.one).store(request);
  const authority = new PostgresAuthorizationCodeStore(tables.one).authority();
  await authority.consumeCodeRpc(consumeRequest(request.code, 'redeemer'));
  await expect(
    authority.abandonIssuedTokensRpc({
      tenantId: 'tenant-a',
      code: request.code,
      redemptionId: 'redeemer',
      accessTokenJti: 'at-1',
      accessTokenExpiresAtMs: Date.now() + 3_600_000,
      refresh: { jti: familyJti, owner: 'user-a', clientId: 'rp-client' },
    })
  ).resolves.toEqual({ v: 1, result: 'held', pending: 2, settled: 0 });
  return request.code;
}

async function createFamily(tables: FamilyTables, jti: string): Promise<void> {
  await new PostgresRefreshFamilyStore(tables.one)
    .forFamily({ tenantId: 'tenant-a', clientId: 'rp-client', jti })
    .createFamilyRpc({
      jti,
      userId: 'user-a',
      clientId: 'rp-client',
      scope: 'openid offline_access',
      ttl: 86_400,
      tenantId: 'tenant-a',
      bound: { kind: 'bound', ms: 1 },
    });
}

describe.skipIf(!databaseUrl)('refresh family obligations of a code replay', () => {
  it('stays pending without the family store; the sweep then revokes the family and removes the code', async () => {
    await withFamilyTables(async (tables) => {
      await createFamily(tables, 'rt-1');
      const code = await abandonedCode(tables, 'rt-1');
      await new Promise((resolve) => setTimeout(resolve, 1100));
      // Access tokens are acknowledged on this process's clock: only the family store is real here.
      const revocation = {
        revoke: async ({ ttlSeconds }: { ttlSeconds: number }) => ({
          expiresAtMs: Date.now() + ttlSeconds * 1000,
        }),
      };

      const accessOnly = createTokenRevocationObligationSettler(revocation);
      await expect(
        sweepAuthorizationCodes(tables.two, { settler: accessOnly })
      ).resolves.toMatchObject({ attempted: 1, pending: 1, deletedCodes: 0 });
      expect((await codeRow(tables, code))?.obligations).toEqual([
        expect.objectContaining({ kind: 'access', state: 'settled' }),
        expect.objectContaining({ kind: 'family', state: 'pending' }),
      ]);

      // Due again only after its backoff: made due now so this pass picks it.
      await tables.first.query(
        `UPDATE authrim_aws_authorization_codes
            SET next_attempt_at_ms = 0,
                obligations = (SELECT jsonb_agg(jsonb_set(o, '{nextAttemptAtMs}', '0'))
                                 FROM jsonb_array_elements(obligations) o)`
      );
      const families = new PostgresRefreshFamilyStore(tables.two);
      const settler = createTokenRevocationObligationSettler(revocation, families);
      await expect(sweepAuthorizationCodes(tables.two, { settler })).resolves.toMatchObject({
        attempted: 1,
        pending: 0,
        deletedCodes: 1,
      });
      expect(await codeRow(tables, code)).toBeUndefined();
      await expect(
        families
          .forFamily({ tenantId: 'tenant-a', clientId: 'rp-client', jti: 'rt-1' })
          .getFamilyRpc('user-a')
      ).resolves.toBeNull();
    });
  });

  it('proves an absent family, and keeps a store failure pending', async () => {
    await withFamilyTables(async (tables) => {
      const revocation = new PostgresTokenRevocationStore(tables.two);
      const settler = createTokenRevocationObligationSettler(
        revocation,
        new PostgresRefreshFamilyStore(tables.two)
      );
      const input = { tenantId: 'tenant-a', clientId: 'rp-client', firstJti: 'never-issued' };
      await expect(settler.settleFamily?.(input)).resolves.toEqual({
        kind: 'proven',
        outcome: 'absent',
      });
      const failing: Pick<RefreshTokenFamiliesPort, 'forFamily'> = {
        forFamily: () => {
          throw new Error('refresh_family_store_unavailable');
        },
      };
      await expect(
        createTokenRevocationObligationSettler(revocation, failing).settleFamily?.(input)
      ).resolves.toEqual({ kind: 'pending', reason: 'failure' });
      // Without the family store the settler offers no family settlement at all.
      expect(createTokenRevocationObligationSettler(revocation).settleFamily).toBeUndefined();
    });
  });
});
