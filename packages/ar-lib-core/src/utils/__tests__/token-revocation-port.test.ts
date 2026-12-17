/**
 * revokeToken / isTokenRevoked on a runtime with ports: the revocation store port answers, the
 * Cloudflare binding is never touched, and a read that cannot be made refuses the token.
 */
import { describe, expect, it, vi } from 'vitest';
import { isTokenRevoked, revokeToken } from '../kv';
import { RuntimePortUnavailableError } from '../runtime-ports';
import type { Env } from '../../types/env';
import type { TokenRevocationPort } from '../../types/auth-runtime-ports';

function portEnv(port?: Partial<TokenRevocationPort>) {
  const binding = { idFromName: vi.fn(), get: vi.fn() };
  const env = {
    AUTH_RUNTIME_PORTS: { sessions: {}, ...(port ? { tokenRevocation: port } : {}) },
    TOKEN_REVOCATION_STORE: binding,
  } as unknown as Env;
  return { env, binding };
}

describe('token revocation through the runtime port', () => {
  it('records a revocation with its lifetime and reason, never through the binding', async () => {
    const revoke = vi.fn().mockResolvedValue({ expiresAtMs: 1 });
    const { env, binding } = portEnv({ revoke });
    await revokeToken(env, 'jti-1', 3600, undefined, 'tenant-a');
    expect(revoke).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      jti: 'jti-1',
      ttlSeconds: 3600,
      reason: 'Token revoked',
    });
    await revokeToken(env, 'jti-2', 60, 'Authorization code replay', 'tenant-a');
    expect(revoke).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'Authorization code replay' })
    );
    expect(binding.idFromName).not.toHaveBeenCalled();
  });

  it('lets a write failure reach the caller', async () => {
    const { env } = portEnv({ revoke: vi.fn().mockRejectedValue(new Error('down')) });
    await expect(revokeToken(env, 'jti', 60, 'r', 'tenant-a')).rejects.toThrow('down');
  });

  it('refuses to record a revocation without the port', async () => {
    const { env, binding } = portEnv();
    await expect(revokeToken(env, 'jti', 60, 'r', 'tenant-a')).rejects.toMatchObject({
      code: 'token_revocation_state_unavailable',
    });
    expect(binding.idFromName).not.toHaveBeenCalled();
  });

  it('answers revoked or not from the port only', async () => {
    const isRevoked = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const { env, binding } = portEnv({ isRevoked });
    expect(await isTokenRevoked(env, 'jti', 'tenant-a')).toBe(true);
    expect(await isTokenRevoked(env, 'jti', 'tenant-a')).toBe(false);
    expect(isRevoked).toHaveBeenCalledWith({ tenantId: 'tenant-a', jti: 'jti' });
    expect(binding.idFromName).not.toHaveBeenCalled();
  });

  it('refuses instead of answering "not revoked" when the state cannot be read', async () => {
    const failing = portEnv({ isRevoked: vi.fn().mockRejectedValue(new Error('down')) });
    const error = await isTokenRevoked(failing.env, 'jti', 'tenant-a').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuntimePortUnavailableError);
    expect(error).toMatchObject({ code: 'token_revocation_state_unavailable' });

    const missing = portEnv();
    await expect(isTokenRevoked(missing.env, 'jti', 'tenant-a')).rejects.toMatchObject({
      code: 'token_revocation_state_unavailable',
    });
  });

  it('refuses an answer that is not a boolean', async () => {
    const { env } = portEnv({ isRevoked: vi.fn().mockResolvedValue('no') });
    await expect(isTokenRevoked(env, 'jti', 'tenant-a')).rejects.toMatchObject({
      code: 'token_revocation_state_unavailable',
    });
  });
});
