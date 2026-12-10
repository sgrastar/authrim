import { describe, expect, it, vi } from 'vitest';
import {
  AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX,
  createAwsAdminWebAuthnChallengeStore,
  type AwsAdminChallengeKeyStore,
} from './admin-webauthn-challenge-store';

const TENANT = 'tenant-a';
const ID = '6f1c2a5e-8d1b-4b9e-9a51-3f0c2d7e4a10';

/** The raw key contract of both AWS stores: TTL on read, deleteKey true for one caller only. */
function fakeState() {
  let now = 1_000;
  const rows = new Map<string, { value: string; expiresAt: number; consumed: boolean }>();
  const id = (tenantId: string, key: string) => `${tenantId}\n${key}`;
  const state = {
    putKey: vi.fn(
      async (input: { tenantId: string; key: string; value: string; ttlMs: number }) => {
        rows.set(id(input.tenantId, input.key), {
          value: input.value,
          expiresAt: now + input.ttlMs,
          consumed: false,
        });
      }
    ),
    getKey: vi.fn(async (input: { tenantId: string; key: string }) => {
      const row = rows.get(id(input.tenantId, input.key));
      return row && !row.consumed && row.expiresAt > now ? row.value : null;
    }),
    deleteKey: vi.fn(async (input: { tenantId: string; key: string }) => {
      const row = rows.get(id(input.tenantId, input.key));
      if (!row || row.consumed) return false;
      row.consumed = true;
      return true;
    }),
  } satisfies AwsAdminChallengeKeyStore;
  return { state, advance: (ms: number) => (now += ms) };
}

describe('createAwsAdminWebAuthnChallengeStore', () => {
  it('stores under its own prefix in the deployment tenant with the TTL in milliseconds', async () => {
    const { state } = fakeState();
    const store = createAwsAdminWebAuthnChallengeStore({
      state,
      tenantId: TENANT,
      now: () => 1_000,
    });
    await store.put('admin_auth', ID, '{"challenge":"c"}', 300);
    expect(state.putKey).toHaveBeenCalledWith({
      tenantId: TENANT,
      key: `${AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX}admin_auth:${ID}`,
      value: JSON.stringify({ expiresAtMs: 301_000, value: '{"challenge":"c"}' }),
      ttlMs: 300_000,
    });
    expect(AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX).toBe('aws-admin-webauthn-challenge:');
    // Apart from the SAML transient keys and the Cloudflare KV challenge key shape.
    expect(AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX.startsWith('saml:')).toBe(false);
    expect(AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX.startsWith('admin_')).toBe(false);
  });

  it('returns a challenge once: the read consumes it', async () => {
    const { state } = fakeState();
    const store = createAwsAdminWebAuthnChallengeStore({ state, tenantId: TENANT });
    await store.put('admin_auth', ID, 'value', 300);
    expect(await store.get('admin_auth', ID)).toBe('value');
    expect(await store.get('admin_auth', ID)).toBeNull();
    // The handlers' delete afterwards is harmless.
    await expect(store.delete('admin_auth', ID)).resolves.toBeUndefined();
  });

  it('gives a challenge to only one of two concurrent reads', async () => {
    const { state } = fakeState();
    const store = createAwsAdminWebAuthnChallengeStore({ state, tenantId: TENANT });
    await store.put('admin_auth', ID, 'value', 300);
    const results = await Promise.all([store.get('admin_auth', ID), store.get('admin_auth', ID)]);
    expect(results.filter((value) => value === 'value')).toHaveLength(1);
    expect(results.filter((value) => value === null)).toHaveLength(1);
  });

  it('misses after the TTL, for another kind, and for an unknown id', async () => {
    const { state, advance } = fakeState();
    const store = createAwsAdminWebAuthnChallengeStore({ state, tenantId: TENANT });
    await store.put('admin_auth', ID, 'value', 300);
    expect(await store.get('admin_setup', ID)).toBeNull();
    expect(await store.get('admin_auth', 'other')).toBeNull();
    advance(300_000);
    expect(await store.get('admin_auth', ID)).toBeNull();
  });

  it('deletes so that a later read misses', async () => {
    const { state } = fakeState();
    const store = createAwsAdminWebAuthnChallengeStore({ state, tenantId: TENANT });
    await store.put('admin_passkey', ID, 'value', 300);
    await store.delete('admin_passkey', ID);
    expect(await store.get('admin_passkey', ID)).toBeNull();
  });

  it('treats a malformed request id or kind as a miss without touching the store', async () => {
    const { state } = fakeState();
    const store = createAwsAdminWebAuthnChallengeStore({ state, tenantId: TENANT });
    for (const id of ['', 'a:b', '../x', 'x'.repeat(129)]) {
      expect(await store.get('admin_auth', id)).toBeNull();
      await store.delete('admin_auth', id);
    }
    expect(await store.get('other' as 'admin_auth', ID)).toBeNull();
    expect(state.getKey).not.toHaveBeenCalled();
    expect(state.deleteKey).not.toHaveBeenCalled();
  });

  it('refuses to store under a malformed id or without a positive whole TTL', async () => {
    const { state } = fakeState();
    const store = createAwsAdminWebAuthnChallengeStore({ state, tenantId: TENANT });
    await expect(store.put('admin_auth', 'a:b', 'v', 300)).rejects.toThrow(
      'aws_admin_challenge_key_invalid'
    );
    for (const ttl of [0, -1, 1.5, Number.NaN])
      await expect(store.put('admin_auth', ID, 'v', ttl)).rejects.toThrow(
        'aws_admin_challenge_ttl_invalid'
      );
    expect(state.putKey).not.toHaveBeenCalled();
  });

  it('does not return a challenge that expired between the read and the consume', async () => {
    // The stores' consume does not re-check expiry, so the store reads it as live and consumes it.
    const { state } = fakeState();
    let clock = 0;
    const store = createAwsAdminWebAuthnChallengeStore({
      state,
      tenantId: TENANT,
      now: () => clock,
    });
    await store.put('admin_auth', ID, 'v', 300);
    clock = 300_000;
    await expect(store.get('admin_auth', ID)).resolves.toBeNull();
    // It was consumed all the same: no second chance.
    expect(state.deleteKey).toHaveBeenCalledTimes(1);
    clock = 0;
    await expect(store.get('admin_auth', ID)).resolves.toBeNull();
  });

  it('treats a stored value of another shape as a miss', async () => {
    const { state } = fakeState();
    const store = createAwsAdminWebAuthnChallengeStore({ state, tenantId: TENANT });
    await state.putKey({
      tenantId: TENANT,
      key: `${AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX}admin_auth:${ID}`,
      value: 'plain',
      ttlMs: 300_000,
    });
    await expect(store.get('admin_auth', ID)).resolves.toBeNull();
  });
});
