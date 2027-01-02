/**
 * Platform-neutral port for reading a tenant's OIDC keys and secrets.
 *
 * Nothing here imports a Cloudflare type, so a non-Worker runtime can implement it.
 * On Cloudflare `env.KEY_RUNTIME_PORTS` is absent and the shared key functions
 * (`utils/tenant-keys.ts`, `utils/jwks-cache.ts`, `utils/token-introspection.ts`) keep reading the
 * per-tenant KeyManager Durable Object and the `v1:key-version:{tenant}` KV signal.
 *
 * Every read returns the key material together with the `revision` and `digest` of the key state
 * it was read from, in one read. Callers key their caches on them, so a key read before a change
 * can never be cached under the identity of the state after it.
 *
 * Reads never create keys or secrets: a missing key is returned as `null`, and the caller fails.
 * Every operation carries the tenant and never returns another tenant's data.
 */
import type { JWK } from 'jose';
import type { OIDCSigningAlgorithm } from '../utils/oidc-signing';

/** Identifies the key state a read came from. */
export interface KeyRuntimeStateIdentity {
  /** Increases on every change of the tenant's key state. Opaque to callers. */
  revision: string;
  /**
   * Digest of the whole key state the read came from. Two diverged histories can share a
   * revision; the digest keeps their cache entries apart.
   */
  digest: string;
}

/** A private signing key and the identity of the key state it was read from. */
export interface KeyRuntimeSigningKey extends KeyRuntimeStateIdentity {
  kid: string;
  /** PKCS#8 PEM. */
  privateKeyPem: string;
}

/**
 * The public key sets a runtime can be asked for.
 * - `rsa-signing`: the RS256 signing keys still in use (active and overlapping); the set the
 *   KeyManager returns from `getAllPublicKeysRpc`.
 * - `oidc`: the published OIDC JWKS (RS256, ES256, PS256 and request object encryption keys);
 *   the set the KeyManager returns from `getAllOIDCPublicKeysRpc`.
 */
export type KeyRuntimePublicKeySet = 'rsa-signing' | 'oidc';

export interface KeyRuntimePublicKeys extends KeyRuntimeStateIdentity {
  keys: JWK[];
}

export interface KeyRuntimeSecretVersion {
  kid: string;
  value: string;
  createdAt: number;
}

export interface KeyRuntimeSecret extends KeyRuntimeStateIdentity {
  secretRef: string;
  active: KeyRuntimeSecretVersion;
  previous?: KeyRuntimeSecretVersion;
  /**
   * When the secret last changed (created or rotated), Unix milliseconds, as the key state records
   * it for the secret as a whole. Optional: a reader that cannot tell leaves it out, and a caller
   * that must check it (a salt whose history matters) treats its absence as unavailable.
   */
  updatedAt?: number;
}

export interface KeyRuntimePorts {
  /**
   * The tenant's signing key for `algorithm`. Without `kid`, the active key. With `kid`, exactly
   * the key with that kid, or `null` when the tenant holds no usable key with it.
   *
   * `kid` is a selector, not a hint: it differs from the `expectedKid` of the shared signing-key
   * function, which only decides whether a cached key must be re-read.
   *
   * Returns `null` when the key does not exist. Never creates a key.
   */
  getSigningKey(input: {
    tenantId: string;
    algorithm: OIDCSigningAlgorithm;
    kid?: string;
  }): Promise<KeyRuntimeSigningKey | null>;
  /** The tenant's public keys of `set`; an empty `keys` when it holds none. Never creates a key. */
  getPublicKeys(input: {
    tenantId: string;
    set: KeyRuntimePublicKeySet;
  }): Promise<KeyRuntimePublicKeys>;
  /** The tenant's secret named `secretRef`, or `null` when it does not exist. Never creates one. */
  getSecret(input: { tenantId: string; secretRef: string }): Promise<KeyRuntimeSecret | null>;
}

/**
 * Makes the key a mapping's hash step uses, where tenant secrets are read through
 * `KEY_RUNTIME_PORTS`. Apart from those ports because they never create anything: only the side
 * that saves mappings holds this one. On Cloudflare it is absent and the KeyManager makes the key.
 */
export interface MappingHashKeyProvisioner {
  /**
   * Returns once the tenant has its key, making it when it has none. A key already there is never
   * replaced. Throws when that cannot be made sure of.
   */
  ensureMappingHashKey(input: { tenantId: string }): Promise<void>;
}

/**
 * The secret a tenant's sign-in hashes the domain of an address with, for the role assignment rules
 * that name a domain, where the deployment has one per tenant and not one in
 * `EMAIL_DOMAIN_HASH_SECRET`. Only the side that tries rules out needs it. Absent on Cloudflare.
 */
export interface EmailDomainHashSecrets {
  /** The secret, or `null` when the tenant has none. Never creates one. */
  getEmailDomainHashSecret(input: { tenantId: string }): Promise<string | null>;
}

/** A key as the signing key status reports it; the private half is never part of it. */
export interface SigningKeyAdminKey {
  kid: string;
  status: 'active' | 'overlap' | 'revoked';
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  revokedReason?: string;
}

export interface SigningKeyAdminStatus {
  keys: SigningKeyAdminKey[];
  activeKeyId: string | null;
  lastRotation: number | null;
}

/**
 * The Admin API's view of a tenant's RS256 signing keys, for runtimes that have no KeyManager
 * Durable Object. On Cloudflare it is absent and the KeyManager is asked. `actorId` names the
 * administrator in the runtime's own key change record.
 *
 * A change that lost against a concurrent one throws `SigningKeyAdminConflictError`, with
 * nothing written.
 */
export interface SigningKeyAdminPort {
  /** Empty, with no active key, when the tenant has no key state. Never creates a key. */
  getStatus(input: { tenantId: string }): Promise<SigningKeyAdminStatus>;
  /** A new active key; the previous one stays valid for the overlap period. */
  rotate(input: { tenantId: string; actorId?: string }): Promise<{ kid: string }>;
  /** A new active key; the previous one is revoked at once. `reason` is at most 2048 bytes. */
  emergencyRotate(input: {
    tenantId: string;
    reason: string;
    actorId?: string;
  }): Promise<{ oldKid: string; newKid: string }>;
}

/** The tenant's key state changed while a change was being made. */
export class SigningKeyAdminConflictError extends Error {
  constructor() {
    super('signing_key_admin_conflict');
    this.name = 'SigningKeyAdminConflictError';
  }
}
