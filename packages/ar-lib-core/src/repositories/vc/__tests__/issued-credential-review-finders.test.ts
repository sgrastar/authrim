import { beforeEach, describe, expect, it } from 'vitest';
import { IssuedCredentialRepository } from '../issued-credential';
import { createStatusTestDb, type StatusTestDb } from '../../../vc/__tests__/status-test-db';

const TENANT = 'tenant-1';

interface Seed {
  id: string;
  tenant?: string;
  user?: string;
  status?: string;
  mode?: 'end_user_haip' | 'admin_haip' | null;
  revision?: number | null;
  claims?: string | null;
  reevaluateAt?: number | null;
  wallet?: string;
  createdAt?: number;
}

describe('IssuedCredentialRepository review finders', () => {
  let db: StatusTestDb;
  let repo: IssuedCredentialRepository;

  function seed({
    id,
    tenant = TENANT,
    user = 'user-1',
    status = 'active',
    mode = 'end_user_haip',
    revision = 3,
    claims = '["given_name","email"]',
    reevaluateAt = null,
    wallet = id,
    createdAt = 1,
  }: Seed) {
    const endUser = mode === 'end_user_haip';
    db.sqlite
      .prepare(
        `INSERT INTO issued_credentials (internal_id, public_id, tenant_id, user_id, credential_type,
           format, claims, status, created_at, updated_at, credential_configuration_id,
           issuance_mode, wallet_client_id, wallet_instance_key_thumbprint, included_claims,
           claims_digest, claims_digest_key_generation, policy_revision, consent_id,
           account_lifecycle_version, reevaluate_at)
         VALUES (?, ?, ?, ?, 'vct', 'dc+sd-jwt', '{}', ?, ?, 1, 'Cfg', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `${id}-internal`,
        id,
        tenant,
        user,
        status,
        createdAt,
        mode,
        endUser ? wallet : null,
        endUser ? `thumb-${wallet}` : null,
        claims,
        endUser ? 'digest' : null,
        endUser ? 2 : null,
        revision,
        endUser ? 'consent' : null,
        endUser ? 7 : null,
        reevaluateAt
      );
  }

  beforeEach(() => {
    db = createStatusTestDb();
    repo = new IssuedCredentialRepository(db.adapter);
  });

  describe('wallet criteria and counts', () => {
    const statuses = ['active', 'suspended', 'pending'] as const;
    beforeEach(() => {
      seed({ id: 'a1', user: 'u-a1', wallet: 'w-a', createdAt: 100 });
      seed({ id: 'a2', user: 'u-a2', wallet: 'w-a', createdAt: 200, status: 'pending' });
      seed({ id: 'a3', user: 'u-a3', wallet: 'w-a', createdAt: 201 });
      seed({ id: 'a4', user: 'u-a4', wallet: 'w-a', createdAt: 50, status: 'revoked' });
      seed({ id: 'b1', user: 'u-b1', wallet: 'w-b', createdAt: 100, status: 'suspended' });
      seed({ id: 'x1', user: 'u-x1', mode: 'admin_haip', revision: null, claims: null });
      seed({ id: 'o1', user: 'u-o1', wallet: 'w-a', tenant: 'tenant-2' });
    });

    it('finds one wallet client created at or before the base time', async () => {
      const page = await repo.findEndUserCredentialsForReview(TENANT, {
        statuses,
        walletClientId: 'w-a',
        createdAtOrBefore: 200,
      });
      expect(page.items.map((i) => i.id)).toEqual(['a1', 'a2']);
    });

    it('counts live credentials per wallet, sorted and capped', async () => {
      expect(await repo.countEndUserCredentialsByWallet(TENANT, statuses)).toEqual([
        { clientId: 'w-a', credentialCount: 3 },
        { clientId: 'w-b', credentialCount: 1 },
      ]);
      expect(await repo.countEndUserCredentialsByWallet(TENANT, statuses, 1)).toEqual([
        { clientId: 'w-a', credentialCount: 3 },
      ]);
      expect(await repo.countEndUserCredentialsOfWallet(TENANT, 'w-a', statuses)).toBe(3);
      expect(await repo.countEndUserCredentialsOfWallet(TENANT, 'none', statuses)).toBe(0);
    });
  });

  describe('findEndUserCredentialsForReview', () => {
    it('returns only the tenant end-user credentials in the given statuses, mapped', async () => {
      seed({ id: 'a', status: 'active' });
      seed({ id: 'b', status: 'suspended', wallet: 'w2' });
      seed({ id: 'c', status: 'revoked', wallet: 'w3' });
      seed({ id: 'admin', mode: 'admin_haip', revision: null, claims: null });
      seed({ id: 'legacy', mode: null, revision: null, claims: null });
      seed({ id: 'other-tenant', tenant: 'tenant-2' });

      const page = await repo.findEndUserCredentialsForReview(TENANT, {
        statuses: ['active', 'suspended'],
      });
      expect(page.nextCursor).toBeNull();
      expect(page.items.map((item) => item.id)).toEqual(['a', 'b']);
      expect(page.items[0]).toEqual({
        id: 'a',
        userId: 'user-1',
        status: 'active',
        policyRevision: 3,
        includedClaims: ['given_name', 'email'],
        claimsDigest: 'digest',
        claimsDigestKeyGeneration: 2,
        accountLifecycleVersion: 7,
        reevaluateAt: null,
      });
      expect(await repo.findEndUserCredentialsForReview(TENANT, { statuses: [] })).toEqual({
        items: [],
        nextCursor: null,
      });
    });

    it('limits by policyRevisionBelow', async () => {
      seed({ id: 'old', revision: 2 });
      seed({ id: 'same', revision: 3, wallet: 'w2' });
      seed({ id: 'new', revision: 4, wallet: 'w3' });
      const page = await repo.findEndUserCredentialsForReview(TENANT, {
        statuses: ['active'],
        policyRevisionBelow: 3,
      });
      expect(page.items.map((item) => item.id)).toEqual(['old']);
    });

    it('pages with a keyset cursor, without gaps or repeats, even when rows change meanwhile', async () => {
      for (const id of ['c1', 'c2', 'c3', 'c4', 'c5']) seed({ id });
      const first = await repo.findEndUserCredentialsForReview(
        TENANT,
        { statuses: ['active'] },
        { limit: 2 }
      );
      expect(first.items.map((item) => item.id)).toEqual(['c1', 'c2']);
      expect(first.nextCursor).toBe('c2');
      // A row already passed is revoked, a later one is too: the cursor still moves forward.
      db.sqlite.exec("UPDATE issued_credentials SET status = 'revoked' WHERE public_id = 'c1'");
      db.sqlite.exec("UPDATE issued_credentials SET status = 'revoked' WHERE public_id = 'c3'");
      const second = await repo.findEndUserCredentialsForReview(
        TENANT,
        { statuses: ['active'] },
        { limit: 2, after: first.nextCursor }
      );
      expect(second.items.map((item) => item.id)).toEqual(['c4', 'c5']);
      expect(second.nextCursor).toBeNull();
    });

    it('reports includedClaims as null when it is not an array of strings', async () => {
      seed({ id: 'broken', claims: '[1, "a"]' });
      const page = await repo.findEndUserCredentialsForReview(TENANT, { statuses: ['active'] });
      expect(page.items.map((item) => item.includedClaims)).toEqual([null]);
    });

    it('clamps the limit', async () => {
      seed({ id: 'a' });
      seed({ id: 'b', wallet: 'w2' });
      for (const limit of [0, -5, Number.NaN]) {
        const page = await repo.findEndUserCredentialsForReview(
          TENANT,
          { statuses: ['active'] },
          { limit }
        );
        expect(page.items.length).toBeGreaterThanOrEqual(1);
      }
    });
  });

  describe('findEndUserCredentialsDueForReevaluation', () => {
    it('returns end-user credentials with reevaluate_at <= now, paged', async () => {
      seed({ id: 'due1', reevaluateAt: 100 });
      seed({ id: 'due2', reevaluateAt: 200, wallet: 'w2' });
      seed({ id: 'later', reevaluateAt: 201, wallet: 'w3' });
      seed({ id: 'unset', reevaluateAt: null, wallet: 'w4' });
      seed({ id: 'admin', mode: 'admin_haip', reevaluateAt: 1, revision: null, claims: null });
      seed({ id: 'other', tenant: 'tenant-2', reevaluateAt: 1 });

      const first = await repo.findEndUserCredentialsDueForReevaluation(TENANT, 200, { limit: 1 });
      expect(first.items.map((item) => item.id)).toEqual(['due1']);
      expect(first.items[0].reevaluateAt).toBe(100);
      const second = await repo.findEndUserCredentialsDueForReevaluation(TENANT, 200, {
        limit: 1,
        after: first.nextCursor,
      });
      expect(second.items.map((item) => item.id)).toEqual(['due2']);
      expect(second.nextCursor).toBeNull();
    });
  });

  describe('setEndUserCredentialReevaluateAt', () => {
    const value = (id: string) =>
      (
        db.sqlite
          .prepare('SELECT reevaluate_at AS v FROM issued_credentials WHERE public_id = ?')
          .get(id) as { v: number | null }
      ).v;

    it('sets and clears only while the value is still the one read', async () => {
      seed({ id: 'a', reevaluateAt: 100 });
      expect(await repo.setEndUserCredentialReevaluateAt(TENANT, 'a', 500, { ifCurrent: 99 })).toBe(
        false
      );
      expect(value('a')).toBe(100);
      expect(
        await repo.setEndUserCredentialReevaluateAt(TENANT, 'a', 500, { ifCurrent: 100 })
      ).toBe(true);
      expect(value('a')).toBe(500);
      expect(
        await repo.setEndUserCredentialReevaluateAt(TENANT, 'a', null, { ifCurrent: 500 })
      ).toBe(true);
      expect(value('a')).toBeNull();
      expect(await repo.setEndUserCredentialReevaluateAt(TENANT, 'a', 7, { ifCurrent: 500 })).toBe(
        false
      );
      expect(await repo.setEndUserCredentialReevaluateAt(TENANT, 'a', 7, { ifCurrent: null })).toBe(
        true
      );
      expect(value('a')).toBe(7);
    });

    it('never touches another tenant, a missing row or a non end-user credential', async () => {
      seed({ id: 'a', reevaluateAt: 100 });
      seed({ id: 'admin', mode: 'admin_haip', reevaluateAt: 100, revision: null, claims: null });
      expect(
        await repo.setEndUserCredentialReevaluateAt('tenant-2', 'a', 1, { ifCurrent: 100 })
      ).toBe(false);
      expect(
        await repo.setEndUserCredentialReevaluateAt(TENANT, 'nope', 1, { ifCurrent: null })
      ).toBe(false);
      expect(
        await repo.setEndUserCredentialReevaluateAt(TENANT, 'admin', 1, { ifCurrent: 100 })
      ).toBe(false);
      expect(value('a')).toBe(100);
      expect(value('admin')).toBe(100);
    });
  });
});
