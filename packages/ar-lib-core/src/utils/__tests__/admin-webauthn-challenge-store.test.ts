import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../types/env';
import {
  requireAdminWebAuthnChallengeStore,
  resolveAdminWebAuthnChallengeStore,
  type AdminWebAuthnChallengeStore,
} from '../admin-webauthn-challenge-store';

function kv() {
  return {
    put: vi.fn(async () => undefined),
    get: vi.fn(async () => 'stored'),
    delete: vi.fn(async () => undefined),
  };
}

describe('Admin WebAuthn challenge store', () => {
  it('keeps challenges in AUTHRIM_CONFIG under the keys Cloudflare deployments already use', async () => {
    const config = kv();
    const store = requireAdminWebAuthnChallengeStore({
      AUTHRIM_CONFIG: config as unknown as Env['AUTHRIM_CONFIG'],
    });

    await store.put('admin_auth', 'c1', '{"challenge":"x"}', 300);
    await expect(store.get('admin_setup', 'c2')).resolves.toBe('stored');
    await store.delete('admin_passkey', 'c3');

    expect(config.put).toHaveBeenCalledWith('admin_auth:challenge:c1', '{"challenge":"x"}', {
      expirationTtl: 300,
    });
    expect(config.get).toHaveBeenCalledWith('admin_setup:challenge:c2');
    expect(config.delete).toHaveBeenCalledWith('admin_passkey:challenge:c3');
  });

  it("uses the runtime's own store instead of the KV when one is given", async () => {
    const config = kv();
    const own: AdminWebAuthnChallengeStore = {
      put: vi.fn(async () => undefined),
      get: vi.fn(async () => null),
      delete: vi.fn(async () => undefined),
    };
    const store = resolveAdminWebAuthnChallengeStore({
      ADMIN_WEBAUTHN_CHALLENGE_STORE: own,
      AUTHRIM_CONFIG: config as unknown as Env['AUTHRIM_CONFIG'],
    });

    expect(store).toBe(own);
    await store!.put('admin_auth', 'c1', 'v', 300);
    expect(own.put).toHaveBeenCalledWith('admin_auth', 'c1', 'v', 300);
    expect(config.put).not.toHaveBeenCalled();
  });

  it('has no store when the deployment has neither', () => {
    expect(resolveAdminWebAuthnChallengeStore({})).toBeNull();
    expect(() => requireAdminWebAuthnChallengeStore({})).toThrow(
      'admin_webauthn_challenge_store_unavailable'
    );
  });
});
