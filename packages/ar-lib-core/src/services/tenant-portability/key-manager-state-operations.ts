/**
 * Key state operations over a KeyManager tenant snapshot, for runtimes that keep the snapshot
 * themselves instead of in the KeyManager Durable Object.
 *
 * Pure functions: the only side effect is key generation. Keys are built exactly as the
 * KeyManager builds them (kid formats, JWK members, 24-hour overlap), so a snapshot made here
 * can move to a KeyManager and back. VC issuer keys (`vcEc`) and `rsa.secrets` are carried
 * through unchanged.
 *
 * Every result has passed `normalizeExtendedKeyManagerTenantBackupSnapshot`, and a changed
 * snapshot has a revision exactly one higher than its input.
 */
import { calculateJwkThumbprint } from 'jose';
import { generateKeySet } from '../../utils/keys';
import { generateECKeySet } from '../../utils/ec-keys';
import {
  KEY_STATE_TRANSITIONS,
  type PortableKeyLifecycleState,
  type PortableKeyPurpose,
} from './key-manager-key-transitions';
import {
  emptyKeyManagerTenantBackupSnapshot,
  MAX_KEYS_PER_STATE,
  MAX_TOMBSTONES_PER_PURPOSE,
  normalizeExtendedKeyManagerTenantBackupSnapshot,
  type KeyManagerTenantBackupSnapshot,
  type PortableEcKey,
  type PortableKeyStatus,
  type PortableKeyTombstone,
  type PortableRsaKey,
} from './key-manager-portability';

/** The OIDC key purposes. VC issuer keys (`vcEc`) are managed elsewhere and never touched. */
export type OidcKeyPurpose = Exclude<PortableKeyPurpose, 'vcEc'>;

export const OIDC_KEY_PURPOSES: readonly OidcKeyPurpose[] = [
  'rsa',
  'oidcEs256',
  'oidcPs256',
  'requestObjectEnc',
];

/** How long a replaced key keeps verifying (and receiving encrypted request objects). */
const OVERLAP_MILLIS = 24 * 60 * 60 * 1000;
const DAY_MILLIS = 24 * 60 * 60 * 1000;
/** The normalizer's limit on `revokedReason`. */
const MAX_REVOKED_REASON_BYTES = 2048;
const DEFAULT_EMERGENCY_REASON = 'emergency_rotation';
/** Matches the KeyManager's request object encryption key algorithm. */
const REQUEST_OBJECT_ENC_ALG = 'RSA-OAEP-256';

export type KeyStateOperationErrorCode =
  | 'invalid_input'
  | 'no_active_key'
  | 'key_cap_exceeded'
  | 'tombstone_cap_exceeded'
  | 'transition_not_allowed';

/** A refused operation. Nothing was changed: the input snapshot is never modified. */
export class KeyStateOperationError extends Error {
  readonly code: KeyStateOperationErrorCode;
  readonly purpose?: OidcKeyPurpose;

  constructor(code: KeyStateOperationErrorCode, purpose?: OidcKeyPurpose) {
    super(`key_state_operation_${code}`);
    this.name = 'KeyStateOperationError';
    this.code = code;
    this.purpose = purpose;
  }
}

type OidcPurposeState = KeyManagerTenantBackupSnapshot[OidcKeyPurpose];
type OidcKey = PortableRsaKey | PortableEcKey;

export interface OidcKeyCreation {
  purpose: OidcKeyPurpose;
  kid: string;
}

export interface OidcKeyRotation {
  purpose: OidcKeyPurpose;
  newKid: string;
  previousKid: string | null;
  /** The state the previous active key moved to, or null when there was none. */
  previousState: 'overlap' | 'revoked' | null;
}

export interface InitializeOidcKeyStateResult {
  snapshot: KeyManagerTenantBackupSnapshot;
  changed: boolean;
  created: OidcKeyCreation[];
}

export interface RotateOidcKeysResult {
  snapshot: KeyManagerTenantBackupSnapshot;
  rotated: OidcKeyRotation[];
  tombstoned: PortableKeyTombstone[];
}

function assertNow(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new KeyStateOperationError('invalid_input');
}

function assertTransition(
  purpose: OidcKeyPurpose,
  from: PortableKeyLifecycleState,
  to: PortableKeyLifecycleState
): void {
  if (!KEY_STATE_TRANSITIONS[purpose][from].includes(to))
    throw new KeyStateOperationError('transition_not_allowed', purpose);
}

function purposeState(
  snapshot: KeyManagerTenantBackupSnapshot,
  purpose: OidcKeyPurpose
): OidcPurposeState {
  return snapshot[purpose];
}

function activeKey(state: OidcPurposeState): OidcKey | undefined {
  return (state.keys as OidcKey[]).find(
    (key) => key.kid === state.activeKeyId && key.status === 'active'
  );
}

/** A new key for `purpose`, built like the KeyManager builds it. */
async function generateOidcKey(purpose: OidcKeyPurpose, now: number): Promise<OidcKey> {
  switch (purpose) {
    case 'rsa': {
      // KeyManager #generateKeyId and generateNewKey.
      const kid = `key-${now}-${crypto.randomUUID()}`;
      const keySet = await generateKeySet(kid);
      return {
        kid,
        publicJWK: keySet.publicJWK,
        privatePEM: keySet.privatePEM,
        createdAt: now,
        status: 'active',
      };
    }
    case 'oidcEs256': {
      // KeyManager #rotateOIDCES256Key.
      const kid = `oidc-es256-${now}-${crypto.randomUUID()}`;
      const keySet = await generateECKeySet(kid, 'ES256');
      return {
        kid,
        algorithm: 'ES256',
        curve: 'P-256',
        publicJWK: keySet.publicJWK,
        privatePEM: keySet.privatePEM,
        createdAt: now,
        status: 'active',
      };
    }
    case 'oidcPs256': {
      // KeyManager #rotateOIDCPS256Key.
      const kid = `oidc-ps256-${now}-${crypto.randomUUID()}`;
      const keySet = await generateKeySet(kid);
      return {
        kid,
        publicJWK: { ...keySet.publicJWK, kid, use: 'sig', alg: 'PS256' },
        privatePEM: keySet.privatePEM,
        createdAt: now,
        status: 'active',
      };
    }
    case 'requestObjectEnc': {
      // KeyManager #rotateRequestObjectEncKey.
      const kid = `request-object-enc-${now}-${crypto.randomUUID()}`;
      const keySet = await generateKeySet(kid);
      return {
        kid,
        publicJWK: { ...keySet.publicJWK, kid, use: 'enc', alg: REQUEST_OBJECT_ENC_ALG },
        privatePEM: keySet.privatePEM,
        createdAt: now,
        status: 'active',
      };
    }
    default: {
      const unknownPurpose: never = purpose;
      void unknownPurpose;
      throw new KeyStateOperationError('invalid_input');
    }
  }
}

/**
 * Whether a non-active key is due for deletion at `now`.
 *
 * - `rsa`: KeyManager #cleanupExpiredKeys: an overlap key past its expiry, a revoked key whose
 *   revocation is at least the retention period old.
 * - other OIDC purposes: the KeyManager's rotation filter deletes any non-active key past its
 *   expiry. It never revokes these keys, so it has no rule for them; revoked keys follow the
 *   RS256 retention rule here.
 */
function dueForDeletion(
  purpose: OidcKeyPurpose,
  key: { status: PortableKeyStatus; expiresAt?: number; revokedAt?: number },
  retentionMillis: number,
  now: number
): boolean {
  if (key.status === 'active') return false;
  const revokedPastRetention =
    key.status === 'revoked' &&
    key.revokedAt !== undefined &&
    now - key.revokedAt >= retentionMillis;
  if (purpose === 'rsa') {
    if (key.status === 'overlap') return key.expiresAt !== undefined && key.expiresAt < now;
    return revokedPastRetention;
  }
  return (key.expiresAt !== undefined && key.expiresAt < now) || revokedPastRetention;
}

async function normalizeInput(
  snapshot: KeyManagerTenantBackupSnapshot | undefined
): Promise<KeyManagerTenantBackupSnapshot> {
  try {
    // The normalizer returns a fresh object, so the caller's snapshot is never modified.
    return await normalizeExtendedKeyManagerTenantBackupSnapshot(
      snapshot ?? emptyKeyManagerTenantBackupSnapshot()
    );
  } catch {
    throw new KeyStateOperationError('invalid_input');
  }
}

/**
 * Give every OIDC purpose without an active key a new active key. Purposes that already have one
 * are left as they are; nothing is deleted. Unchanged input is returned normalized with
 * `changed: false` and the same revision.
 */
export async function initializeOidcKeyState(input: {
  now: number;
  snapshot?: KeyManagerTenantBackupSnapshot;
}): Promise<InitializeOidcKeyStateResult> {
  assertNow(input.now);
  const next = await normalizeInput(input.snapshot);
  const missing = OIDC_KEY_PURPOSES.filter((purpose) => !activeKey(purposeState(next, purpose)));
  if (missing.length === 0) return { snapshot: next, changed: false, created: [] };
  for (const purpose of missing) {
    if (purposeState(next, purpose).keys.length + 1 > MAX_KEYS_PER_STATE)
      throw new KeyStateOperationError('key_cap_exceeded', purpose);
  }

  const created: OidcKeyCreation[] = [];
  for (const purpose of missing) {
    const state = purposeState(next, purpose);
    const key = await generateOidcKey(purpose, input.now);
    (state.keys as OidcKey[]).push(key);
    state.activeKeyId = key.kid;
    state.lastRotation = input.now;
    created.push({ purpose, kid: key.kid });
  }
  next.revision = (next.revision ?? 0) + 1;
  return {
    snapshot: await normalizeExtendedKeyManagerTenantBackupSnapshot(next),
    changed: true,
    created,
  };
}

interface RotationPlan {
  purpose: OidcKeyPurpose;
  previous: OidcKey | undefined;
}

/**
 * Rotate the selected OIDC purposes (default: all four). Each gets a new active key; the previous
 * active key becomes `overlap` for 24 hours (routine) or `revoked` at once (emergency). Keys whose
 * time has come are then deleted, each leaving a tombstone. Every purpose is checked before
 * anything changes: a refusal returns no partial result.
 */
export async function rotateOidcKeys(input: {
  now: number;
  snapshot: KeyManagerTenantBackupSnapshot;
  purposes?: readonly OidcKeyPurpose[];
  mode: 'routine' | 'emergency';
  reason?: string;
}): Promise<RotateOidcKeysResult> {
  const { now, mode } = input;
  assertNow(now);
  if (mode !== 'routine' && mode !== 'emergency') throw new KeyStateOperationError('invalid_input');
  const purposes = input.purposes ?? OIDC_KEY_PURPOSES;
  if (
    purposes.length === 0 ||
    new Set(purposes).size !== purposes.length ||
    purposes.some((purpose) => !OIDC_KEY_PURPOSES.includes(purpose))
  )
    throw new KeyStateOperationError('invalid_input');
  const reason = input.reason ?? DEFAULT_EMERGENCY_REASON;
  if (
    mode === 'emergency' &&
    (typeof reason !== 'string' ||
      !reason ||
      new TextEncoder().encode(reason).length > MAX_REVOKED_REASON_BYTES)
  )
    throw new KeyStateOperationError('invalid_input');

  const next = await normalizeInput(input.snapshot);
  const plans: RotationPlan[] = [];

  // Pre-check every purpose against the state it would have after this operation.
  for (const purpose of purposes) {
    const state = purposeState(next, purpose);
    const previous = activeKey(state);
    if (mode === 'emergency' && !previous)
      throw new KeyStateOperationError('no_active_key', purpose);
    const retentionMillis = state.config.retentionPeriodDays * DAY_MILLIS;
    const projected = (state.keys as OidcKey[]).map((key) =>
      key === previous
        ? mode === 'routine'
          ? { ...key, status: 'overlap' as const, expiresAt: now + OVERLAP_MILLIS }
          : { ...key, status: 'revoked' as const, revokedAt: now }
        : key
    );
    const deleted = projected.filter((key) => dueForDeletion(purpose, key, retentionMillis, now));
    if (projected.length - deleted.length + 1 > MAX_KEYS_PER_STATE)
      throw new KeyStateOperationError('key_cap_exceeded', purpose);
    const tombstones = (next.tombstones ?? []).filter((item) => item.purpose === purpose).length;
    if (tombstones + deleted.length > MAX_TOMBSTONES_PER_PURPOSE)
      throw new KeyStateOperationError('tombstone_cap_exceeded', purpose);
    plans.push({ purpose, previous });
  }

  const rotated: OidcKeyRotation[] = [];
  const tombstoned: PortableKeyTombstone[] = [];
  for (const { purpose, previous } of plans) {
    const state = purposeState(next, purpose);
    let previousState: OidcKeyRotation['previousState'] = null;
    if (previous) {
      if (mode === 'routine') {
        assertTransition(purpose, 'active', 'overlap');
        previous.status = 'overlap';
        previous.expiresAt = now + OVERLAP_MILLIS;
        previousState = 'overlap';
      } else {
        assertTransition(purpose, 'active', 'revoked');
        previous.status = 'revoked';
        previous.revokedAt = now;
        previous.revokedReason = reason;
        previousState = 'revoked';
      }
    }

    const key = await generateOidcKey(purpose, now);
    (state.keys as OidcKey[]).push(key);
    state.activeKeyId = key.kid;
    state.lastRotation = now;

    const retentionMillis = state.config.retentionPeriodDays * DAY_MILLIS;
    const kept: OidcKey[] = [];
    for (const candidate of state.keys as OidcKey[]) {
      if (!dueForDeletion(purpose, candidate, retentionMillis, now)) {
        kept.push(candidate);
        continue;
      }
      const priorState = candidate.status as 'overlap' | 'revoked';
      assertTransition(purpose, priorState, 'tombstone');
      tombstoned.push({
        kid: candidate.kid,
        purpose,
        jwkThumbprint: await calculateJwkThumbprint(candidate.publicJWK, 'sha256'),
        deletedAt: now,
        priorState,
      });
    }
    (state as { keys: OidcKey[] }).keys = kept;
    rotated.push({
      purpose,
      newKid: key.kid,
      previousKid: previous?.kid ?? null,
      previousState,
    });
  }

  if (tombstoned.length > 0) next.tombstones = [...(next.tombstones ?? []), ...tombstoned];
  next.revision = (next.revision ?? 0) + 1;
  return {
    snapshot: await normalizeExtendedKeyManagerTenantBackupSnapshot(next),
    rotated,
    tombstoned,
  };
}
