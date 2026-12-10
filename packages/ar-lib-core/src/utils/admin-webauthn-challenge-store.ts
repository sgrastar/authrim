/**
 * Where the Admin WebAuthn ceremonies keep their short-lived challenge between the "options" and
 * the "verify" request.
 *
 * A runtime that has its own short-lived store passes it as `env.ADMIN_WEBAUTHN_CHALLENGE_STORE`.
 * Without one the challenge is kept in the `AUTHRIM_CONFIG` KV namespace under the keys it has
 * always used (`<kind>:challenge:<id>`), so a Cloudflare deployment behaves as before.
 */
import type { Env } from '../types/env';

/** Which ceremony a challenge belongs to: sign-in, first-admin setup, or adding a passkey. */
export type AdminWebAuthnChallengeKind = 'admin_auth' | 'admin_setup' | 'admin_passkey';

export interface AdminWebAuthnChallengeStore {
  /** Keep `value` for `ttlSeconds`, after which a read must find nothing. */
  put(
    kind: AdminWebAuthnChallengeKind,
    id: string,
    value: string,
    ttlSeconds: number
  ): Promise<void>;
  get(kind: AdminWebAuthnChallengeKind, id: string): Promise<string | null>;
  delete(kind: AdminWebAuthnChallengeKind, id: string): Promise<void>;
}

function challengeKey(kind: AdminWebAuthnChallengeKind, id: string): string {
  return `${kind}:challenge:${id}`;
}

function kvChallengeStore(kv: NonNullable<Env['AUTHRIM_CONFIG']>): AdminWebAuthnChallengeStore {
  return {
    put: (kind, id, value, ttlSeconds) =>
      kv.put(challengeKey(kind, id), value, { expirationTtl: ttlSeconds }),
    get: (kind, id) => kv.get(challengeKey(kind, id)),
    delete: (kind, id) => kv.delete(challengeKey(kind, id)),
  };
}

/** The store this deployment uses, or null when it has neither a store of its own nor the KV. */
export function resolveAdminWebAuthnChallengeStore(
  env: Pick<Env, 'ADMIN_WEBAUTHN_CHALLENGE_STORE' | 'AUTHRIM_CONFIG'>
): AdminWebAuthnChallengeStore | null {
  if (env.ADMIN_WEBAUTHN_CHALLENGE_STORE) return env.ADMIN_WEBAUTHN_CHALLENGE_STORE;
  return env.AUTHRIM_CONFIG ? kvChallengeStore(env.AUTHRIM_CONFIG) : null;
}

/** As `resolveAdminWebAuthnChallengeStore`, for a caller that cannot go on without a store. */
export function requireAdminWebAuthnChallengeStore(
  env: Pick<Env, 'ADMIN_WEBAUTHN_CHALLENGE_STORE' | 'AUTHRIM_CONFIG'>
): AdminWebAuthnChallengeStore {
  const store = resolveAdminWebAuthnChallengeStore(env);
  if (!store) throw new Error('admin_webauthn_challenge_store_unavailable');
  return store;
}
