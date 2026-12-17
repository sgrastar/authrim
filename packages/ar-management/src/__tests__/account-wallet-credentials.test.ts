/**
 * The account API for the user's own wallet credentials, over the real Core schema (the migrated
 * database is built once for the file and copied per test). Ownership is exercised by data: the
 * same credential ids, other users, another tenant, an administrator-mode credential, a legacy row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { openTemplatedCoreStore } from './helpers/core-schema-sqlite';
import { openRevocationStore, type RevocationStore } from './helpers/end-user-revocation-fixture';

const mocks = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  session: { userId: 'u1', authTime: 0 } as { userId: string; authTime: number } | Response,
  adapter: null as object | null,
}));

vi.mock('../account-page', () => ({ requireAccountSession: async () => mocks.session }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: () => 'tenant-a',
    getLogger: () => ({
      module: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
    }),
    resolveAccountReauthTtlSeconds: async () => 300,
    resolveTenantMetadataContext: async () => {
      if (!mocks.adapter) throw new Error('db down');
      return { coreDb: mocks.adapter };
    },
    ensureDatabaseAdapter: (db: unknown) => db,
  };
});

import {
  listAccountWalletCredentialsHandler,
  revokeAccountWalletCredentialHandler,
} from '../account-wallet-credentials';

const CONFIG = 'AuthrimIdentityCredential';
const fresh = () => Math.floor(Date.now() / 1000) - 10;

function app() {
  const hono = new Hono<{ Bindings: Env }>();
  hono.get('/list', listAccountWalletCredentialsHandler);
  hono.post('/:id/revoke', revokeAccountWalletCredentialHandler);
  return hono;
}

describe('account wallet credentials API', () => {
  let store: RevocationStore;
  const audit = () =>
    store.db
      .prepare(
        "SELECT id, event_type, actor_id FROM core_audit_events WHERE event_category = 'credential_status'"
      )
      .all() as Array<{ id: string; event_type: string; actor_id: string }>;
  const revoke = (id: string) => app().request(`/${id}/revoke`, { method: 'POST' });

  beforeEach(async () => {
    mocks.session = { userId: 'u1', authTime: fresh() };
    store = openRevocationStore(openTemplatedCoreStore);
    mocks.adapter = store.adapter;
    await store.seedCredential({
      id: 'mine',
      user: 'u1',
      configId: CONFIG,
      index: 1,
      walletLabel: 'Phone',
      expiresAt: 4_000_000_000,
      createdAt: 2_000,
    });
    await store.seedCredential({
      id: 'mine-susp',
      user: 'u1',
      configId: CONFIG,
      index: 2,
      status: 'suspended',
      createdAt: 3_000,
    });
    await store.seedCredential({
      id: 'mine-pend',
      user: 'u1',
      configId: CONFIG,
      index: 3,
      status: 'pending',
    });
    await store.seedCredential({
      id: 'mine-old',
      user: 'u1',
      configId: CONFIG,
      index: 4,
      status: 'revoked',
      revokedReason: 'policy_changed',
      createdAt: 1_000,
    });
    // A reservation that failed before activation: compensated to revoked, no reason recorded.
    await store.seedCredential({
      id: 'never-issued',
      user: 'u1',
      configId: CONFIG,
      index: 9,
      status: 'revoked',
    });
    await store.seedCredential({ id: 'theirs', user: 'u2', configId: CONFIG, index: 5 });
    await store.seedCredential({
      id: 'admin-mode',
      user: 'u1',
      configId: CONFIG,
      index: 6,
      mode: 'admin_haip',
    });
    await store.seedCredential({
      id: 'legacy',
      user: 'u1',
      configId: CONFIG,
      index: 7,
      mode: 'pre_authorized',
    });
    await store.seedCredential({ id: 'other-config', user: 'u1', configId: 'Other', index: 8 });
    store.db
      .prepare(
        "INSERT INTO issued_credentials (internal_id, public_id, tenant_id, user_id, credential_type, format, claims, status, created_at, updated_at, credential_configuration_id, issuance_mode, wallet_client_id, wallet_instance_key_thumbprint, included_claims, claims_digest, claims_digest_key_generation, policy_revision, consent_id) VALUES ('z-i','other-tenant','tenant-z','u1','vct','dc+sd-jwt','{}','active',1,1,?, 'end_user_haip','w','t','[]','d',1,1,'c')"
      )
      .run(CONFIG);
  });
  afterEach(() => store.db.close());

  describe('list', () => {
    it('lists only this user end-user credentials of the identity configuration, no claim values', async () => {
      store.setSetting(true, 1);
      const response = await app().request('/list');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.json<{
        enabled: boolean;
        credentials: Array<Record<string, unknown>>;
      }>();
      expect(body.enabled).toBe(false); // the issuance constant is still false
      expect(body.credentials.map((credential) => credential.id).sort()).toEqual([
        'mine',
        'mine-old',
        'mine-susp',
      ]);
      const mine = body.credentials.find((credential) => credential.id === 'mine');
      expect(mine).toMatchObject({
        wallet_label: 'Phone',
        status: 'active',
        claim_names: ['given_name'],
        expires_at: new Date(4_000_000_000 * 1000).toISOString(),
      });
      expect(body.credentials.find((credential) => credential.id === 'mine-old')).toMatchObject({
        status: 'revoked',
        revoked_reason: 'policy_changed',
      });
      expect(JSON.stringify(body)).not.toContain('digest');
    });

    it('lists another user own credentials for that user only', async () => {
      mocks.session = { userId: 'u2', authTime: fresh() };
      const body = await (
        await app().request('/list')
      ).json<{ credentials: Array<{ id: string }> }>();
      expect(body.credentials.map((credential) => credential.id)).toEqual(['theirs']);
    });

    it('still lists when the setting is unset, and answers 503 when the database is down', async () => {
      expect((await app().request('/list')).status).toBe(200);
      mocks.adapter = null;
      expect((await app().request('/list')).status).toBe(503);
    });

    it('passes a missing session through', async () => {
      mocks.session = new Response('no', { status: 401 });
      expect((await app().request('/list')).status).toBe(401);
    });
  });

  describe('revoke', () => {
    it('revokes the own credential: row, list bit and one audit row by the user', async () => {
      const response = await revoke('mine');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'revoked' });
      expect(store.credential('mine').status).toBe('revoked');
      expect(await store.listBit(1)).toBe(1);
      expect(audit()).toEqual([
        { id: 'account-revoke:mine', event_type: 'credential.revoked.user', actor_id: 'u1' },
      ]);
      const reason = store.db
        .prepare("SELECT revoked_reason FROM issued_credentials WHERE public_id = 'mine'")
        .get();
      expect(reason).toEqual({ revoked_reason: 'revoked_by_user' });
    });

    it('revokes a suspended credential too', async () => {
      expect((await revoke('mine-susp')).status).toBe(200);
      expect(store.credential('mine-susp').status).toBe('revoked');
    });

    it('is idempotent: the second call answers 200 and writes nothing more', async () => {
      await revoke('mine');
      expect((await revoke('mine')).status).toBe(200);
      expect(audit()).toHaveLength(1);
      // Revoked by someone else earlier: same answer, nothing written.
      expect((await revoke('mine-old')).status).toBe(200);
      expect(audit()).toHaveLength(1);
    });

    it.each([
      'theirs',
      'admin-mode',
      'legacy',
      'other-config',
      'other-tenant',
      'nope',
      'x'.repeat(300),
    ])('answers 404 for %s and changes nothing', async (id) => {
      expect((await revoke(id)).status).toBe(404);
      expect(audit()).toEqual([]);
      for (const row of ['theirs', 'admin-mode', 'legacy', 'other-config'])
        expect(store.credential(row).status).toBe('active');
      expect(
        store.db
          .prepare("SELECT status FROM issued_credentials WHERE public_id = 'other-tenant'")
          .get()
      ).toEqual({ status: 'active' });
    });

    it('answers 409 for a pending credential (mid-issuance) and leaves it', async () => {
      const response = await revoke('mine-pend');
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'credential_not_revocable' });
      expect(store.credential('mine-pend').status).toBe('pending');
    });

    it('needs a fresh re-authentication: a stale session gets 403 and learns nothing', async () => {
      mocks.session = { userId: 'u1', authTime: fresh() - 3_600 };
      const stale = await revoke('mine');
      expect(stale.status).toBe(403);
      expect(store.credential('mine').status).toBe('active');
      expect((await revoke('theirs')).status).toBe(403); // not 404: nothing about it is looked at
      expect(audit()).toEqual([]);
    });

    it('answers 503 when the database is down', async () => {
      mocks.adapter = null;
      expect((await revoke('mine')).status).toBe(503);
    });
  });
});
