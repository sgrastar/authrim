/**
 * `KeyRuntimePorts` over a tenant's KeyManager snapshot, for runtimes that keep the snapshot
 * themselves. Each read answers what the KeyManager Durable Object answers for the same state, so
 * shared consumers behave the same on both. Reads never create keys or secrets.
 */
import type { JWK } from 'jose';
import type {
  KeyRuntimePorts,
  KeyRuntimePublicKeys,
  KeyRuntimeSecret,
  KeyRuntimeSigningKey,
} from '../../types/key-runtime-ports';
import type { OIDCSigningAlgorithm } from '../../utils/oidc-signing';
import type { KeyManagerTenantBackupSnapshot } from './key-manager-portability';

/** A tenant's key state as read from storage, with the identity callers cache it under. */
export interface LoadedKeyManagerState {
  snapshot: KeyManagerTenantBackupSnapshot;
  revision: string;
  digest: string;
}

export type LoadKeyManagerState = (tenantId: string) => Promise<LoadedKeyManagerState | null>;

/** The snapshot section that holds the signing keys of each OIDC signing algorithm. */
const SIGNING_PURPOSE: Readonly<Record<OIDCSigningAlgorithm, 'rsa' | 'oidcEs256' | 'oidcPs256'>> = {
  RS256: 'rsa',
  ES256: 'oidcEs256',
  PS256: 'oidcPs256',
};

/** JWK members that carry private or symmetric key material. */
const PRIVATE_JWK_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'] as const;

function publicOnly(jwk: JWK): JWK {
  const copy = structuredClone(jwk) as Record<string, unknown>;
  for (const member of PRIVATE_JWK_MEMBERS) delete copy[member];
  return copy;
}

const notRevoked = (key: { status: string }) => key.status !== 'revoked';

/**
 * - `rsa-signing`: KeyManager `getAllPublicKeysRpc`: RS256 keys that are not revoked.
 * - `oidc`: KeyManager `getAllOIDCPublicKeysRpc` without its "create missing keys" step: RS256,
 *   ES256 and PS256 keys that are not revoked, then request object encryption keys that are not
 *   revoked and not past their overlap.
 */
function publicKeysOf(
  snapshot: KeyManagerTenantBackupSnapshot,
  set: 'rsa-signing' | 'oidc',
  now: number
): JWK[] {
  const rsa = snapshot.rsa.keys.filter(notRevoked).map((key) => key.publicJWK);
  if (set === 'rsa-signing') return rsa.map(publicOnly);
  return [
    ...rsa,
    ...snapshot.oidcEs256.keys.filter(notRevoked).map((key) => key.publicJWK),
    ...snapshot.oidcPs256.keys.filter(notRevoked).map((key) => key.publicJWK),
    ...snapshot.requestObjectEnc.keys
      .filter((key) => notRevoked(key) && (key.expiresAt === undefined || key.expiresAt > now))
      .map((key) => key.publicJWK),
  ].map(publicOnly);
}

export function createKeyRuntimePortsFromState(
  load: LoadKeyManagerState,
  options: { now?: () => number } = {}
): KeyRuntimePorts {
  const now = options.now ?? (() => Date.now());
  return {
    async getSigningKey({ tenantId, algorithm, kid }): Promise<KeyRuntimeSigningKey | null> {
      if (!Object.hasOwn(SIGNING_PURPOSE, algorithm)) return null;
      const state = await load(tenantId);
      if (!state) return null;
      const section = state.snapshot[SIGNING_PURPOSE[algorithm]];
      const keys = section.keys as {
        kid: string;
        status: string;
        privatePEM: string;
        expiresAt?: number;
      }[];
      const at = now();
      const key =
        kid === undefined
          ? keys.find((item) => item.kid === section.activeKeyId && item.status === 'active')
          : keys.find(
              (item) =>
                item.kid === kid &&
                notRevoked(item) &&
                !!item.privatePEM &&
                // An overlap key past its expiry no longer signs, even before it is cleaned up.
                (item.status === 'active' || item.expiresAt === undefined || item.expiresAt > at)
            );
      if (!key) return null;
      return {
        kid: key.kid,
        privateKeyPem: key.privatePEM,
        revision: state.revision,
        digest: state.digest,
      };
    },

    async getPublicKeys({ tenantId, set }): Promise<KeyRuntimePublicKeys> {
      if (set !== 'rsa-signing' && set !== 'oidc') throw new Error('unknown_public_key_set');
      const state = await load(tenantId);
      // No key state yet: an empty set, as from a KeyManager that holds no keys.
      if (!state) return { keys: [], revision: '0', digest: '' };
      return {
        keys: publicKeysOf(state.snapshot, set, now()),
        revision: state.revision,
        digest: state.digest,
      };
    },

    async getSecret({ tenantId, secretRef }): Promise<KeyRuntimeSecret | null> {
      const state = await load(tenantId);
      if (!state) return null;
      const secrets = state.snapshot.rsa.secrets;
      if (!Object.hasOwn(secrets, secretRef)) return null;
      const secret = secrets[secretRef];
      return {
        secretRef: secret.secretRef,
        active: { ...secret.active },
        ...(secret.previous ? { previous: { ...secret.previous } } : {}),
        revision: state.revision,
        digest: state.digest,
      };
    },
  };
}
