/**
 * When an incoming KeyManager tenant snapshot B may replace the current snapshot A.
 *
 * Pure functions only: nothing here reads or writes state. Both snapshots must already be
 * normalized (`normalizeExtendedKeyManagerTenantBackupSnapshot`). The checks show that B is a compatible
 * continuation of A (no key or secret goes back, changes material, or disappears without a
 * tombstone); they are not a proof of B's history. Any refusal stops the import for a person to
 * decide.
 */
import { calculateJwkThumbprint, type JWK } from 'jose';
import {
  keyStateReachable,
  PORTABLE_KEY_PURPOSES,
  type PortableKeyLifecycleState,
  type PortableKeyPurpose,
} from './key-manager-key-transitions';
import {
  isPortableSecretRef,
  keyManagerTenantBackupSnapshotDigest,
  keyManagerTenantBackupSnapshotsEqual,
  canonicalSnapshotJson,
  MAX_PORTABLE_SECRETS,
  type KeyManagerTenantBackupSnapshot,
  type PortableKeyTombstone,
} from './key-manager-portability';

export type KeyManagerSnapshotReplaceRefusal =
  /** Condition 5: the dataset row and the target belong to different tenants. */
  | 'tenant_mismatch'
  /** Condition 7: A changed since the caller read it. */
  | 'digest_mismatch'
  /** Condition 6: B is not newer than A. */
  | 'revision_not_newer'
  /** Condition 1: a kid of A is neither a key nor a tombstone of the same purpose in B. */
  | 'key_missing'
  /** Condition 1: a tombstone of A is gone from B. */
  | 'tombstone_missing'
  /** A tombstone of A has different contents in B. */
  | 'tombstone_changed'
  /** Condition 2: a kid of A shows up in B only under another purpose. */
  | 'key_purpose_changed'
  /** Condition 2: the same kid has another public key in B. */
  | 'key_material_changed'
  /** Condition 3: B's state of the kid cannot be reached from A's state. */
  | 'key_transition_not_allowed'
  /** Condition 3: the key keeps its state but B lets it live longer. */
  | 'key_expiry_extended'
  /** Condition 4: a secretRef of A is gone from B. */
  | 'secret_missing'
  /** Condition 4: a secret version with the same kid has another value or time in B. */
  | 'secret_version_changed'
  /** Condition 4: B's secret is neither unchanged nor exactly one rotation ahead of A's. */
  | 'secret_not_continuous'
  /** Condition 4: a secretRef only B has is not a fresh secret (previous set, bad ref, too many). */
  | 'secret_added_invalid';

export type KeyManagerSnapshotReplaceDecision =
  | { ok: true; kind: 'exact_retry' | 'replace' }
  | {
      ok: false;
      reason: KeyManagerSnapshotReplaceRefusal;
      purpose?: PortableKeyPurpose;
      kid?: string;
      secretRef?: string;
    };

export interface KeyManagerSnapshotReplaceInput {
  /** A: the snapshot the target holds now. */
  current: KeyManagerTenantBackupSnapshot;
  /** B: the snapshot to import. */
  incoming: KeyManagerTenantBackupSnapshot;
  /** The digest of A the caller based the import on. */
  expectedCurrentDigest: string;
  /** Tenant of the target (Durable Object or database row) that holds A. */
  currentTenantId: string;
  /** Tenant of the dataset row B came from; the snapshot itself carries no tenant. */
  incomingTenantId: string;
}

interface KeyEntry {
  state: PortableKeyLifecycleState;
  /** Public JWK of a key or retained public key; absent for a tombstone. */
  publicJWK?: JWK;
  /** expiresAt of a key, retainUntil of a retained public key. */
  until?: number;
  tombstone?: PortableKeyTombstone;
}

type PurposeIndex = Record<PortableKeyPurpose, Map<string, KeyEntry>>;

function indexSnapshot(snapshot: KeyManagerTenantBackupSnapshot): PurposeIndex {
  const index = Object.fromEntries(
    PORTABLE_KEY_PURPOSES.map((purpose) => [purpose, new Map<string, KeyEntry>()])
  ) as PurposeIndex;
  for (const purpose of PORTABLE_KEY_PURPOSES) {
    for (const key of snapshot[purpose].keys) {
      index[purpose].set(key.kid, {
        state: key.status,
        publicJWK: key.publicJWK,
        until: key.expiresAt,
      });
    }
  }
  for (const retained of snapshot.vcEc.retiredPublicKeys ?? []) {
    index.vcEc.set(retained.kid, {
      state: 'retained_public_key',
      publicJWK: retained.publicJWK,
      until: retained.retainUntil,
    });
  }
  for (const tombstone of snapshot.tombstones ?? []) {
    index[tombstone.purpose].set(tombstone.kid, { state: 'tombstone', tombstone });
  }
  return index;
}

async function thumbprintOf(entry: KeyEntry): Promise<string> {
  if (entry.tombstone) return entry.tombstone.jwkThumbprint;
  return calculateJwkThumbprint(entry.publicJWK as JWK, 'sha256');
}

const isKey = (entry: KeyEntry) =>
  entry.state === 'active' || entry.state === 'overlap' || entry.state === 'revoked';

/**
 * Whether B lets the key live longer than A did. Between keys, expiresAt may not move later or
 * go away, whatever the state change; between retained public keys, the same holds for
 * retainUntil. A key becoming a retained public key moves from expiresAt to retainUntil, which
 * mean different things, so the two are not compared.
 */
function extendsLife(before: KeyEntry, after: KeyEntry): boolean {
  const comparable =
    (isKey(before) && isKey(after)) ||
    (before.state === 'retained_public_key' && after.state === 'retained_public_key');
  return (
    comparable &&
    before.until !== undefined &&
    (after.until === undefined || after.until > before.until)
  );
}

type Refusal = Extract<KeyManagerSnapshotReplaceDecision, { ok: false }>;

/** Conditions 1–3 for every kid A holds, purpose by purpose. */
async function checkKeys(
  current: KeyManagerTenantBackupSnapshot,
  incoming: KeyManagerTenantBackupSnapshot
): Promise<Refusal | null> {
  const a = indexSnapshot(current);
  const b = indexSnapshot(incoming);
  for (const purpose of PORTABLE_KEY_PURPOSES) {
    for (const [kid, before] of a[purpose]) {
      const refuse = (reason: KeyManagerSnapshotReplaceRefusal): Refusal => ({
        ok: false,
        reason,
        purpose,
        kid,
      });
      const after = b[purpose].get(kid);
      if (!after) {
        if (PORTABLE_KEY_PURPOSES.some((other) => other !== purpose && b[other].has(kid)))
          return refuse('key_purpose_changed');
        return refuse(before.tombstone ? 'tombstone_missing' : 'key_missing');
      }
      if (before.tombstone) {
        // A tombstone is terminal: the kid never comes back as a key, and the record never changes.
        if (!after.tombstone) return refuse('key_transition_not_allowed');
        if (canonicalSnapshotJson(before.tombstone) !== canonicalSnapshotJson(after.tombstone))
          return refuse('tombstone_changed');
        continue;
      }
      if ((await thumbprintOf(before)) !== (await thumbprintOf(after)))
        return refuse('key_material_changed');
      if (!keyStateReachable(purpose, before.state, after.state))
        return refuse('key_transition_not_allowed');
      if (after.tombstone && !keyStateReachable(purpose, before.state, after.tombstone.priorState))
        return refuse('key_transition_not_allowed');
      if (extendsLife(before, after)) return refuse('key_expiry_extended');
    }
  }
  return null;
}

function sameVersion(
  left: { kid: string; value: string; createdAt: number } | undefined,
  right: { kid: string; value: string; createdAt: number } | undefined
): boolean {
  if (!left || !right) return left === right;
  return left.kid === right.kid && left.value === right.value && left.createdAt === right.createdAt;
}

/**
 * Condition 4. A secret holds an active and an optional previous version, and a rotation moves
 * active to previous under a new active. createdAt order is not compared: a correct rotation
 * after a clock step back may carry an earlier time.
 */
function checkSecrets(
  current: KeyManagerTenantBackupSnapshot,
  incoming: KeyManagerTenantBackupSnapshot
): Refusal | null {
  const before = current.rsa.secrets;
  const after = incoming.rsa.secrets;
  for (const secretRef of Object.keys(before)) {
    const refuse = (reason: KeyManagerSnapshotReplaceRefusal): Refusal => ({
      ok: false,
      reason,
      secretRef,
    });
    if (!Object.hasOwn(after, secretRef)) return refuse('secret_missing');
    const a = before[secretRef];
    const b = after[secretRef];
    const aVersions = [a.active, a.previous].filter((version) => version !== undefined);
    const bVersions = [b.active, b.previous].filter((version) => version !== undefined);
    for (const version of aVersions) {
      const other = bVersions.find(({ kid }) => kid === version.kid);
      if (other && !sameVersion(version, other)) return refuse('secret_version_changed');
    }
    const unchanged = sameVersion(a.active, b.active) && sameVersion(a.previous, b.previous);
    const oneStepForward =
      sameVersion(b.previous, a.active) &&
      b.active.kid !== a.active.kid &&
      b.active.kid !== a.previous?.kid;
    if (!unchanged && !oneStepForward) return refuse('secret_not_continuous');
  }
  if (Object.keys(after).length > MAX_PORTABLE_SECRETS)
    return { ok: false, reason: 'secret_added_invalid' };
  for (const [secretRef, secret] of Object.entries(after)) {
    if (Object.hasOwn(before, secretRef)) continue;
    if (!isPortableSecretRef(secretRef) || secret.previous !== undefined)
      return { ok: false, reason: 'secret_added_invalid', secretRef };
  }
  return null;
}

/**
 * Decide whether B may replace A. An exact copy of A is a retry and succeeds as before; anything
 * else must pass conditions 1–7, checked in the order tenant, digest, revision, keys, secrets.
 */
export async function evaluateKeyManagerSnapshotReplacement(
  input: KeyManagerSnapshotReplaceInput
): Promise<KeyManagerSnapshotReplaceDecision> {
  const { current, incoming } = input;
  if (!input.currentTenantId || input.currentTenantId !== input.incomingTenantId)
    return { ok: false, reason: 'tenant_mismatch' };
  if (keyManagerTenantBackupSnapshotsEqual(current, incoming))
    return { ok: true, kind: 'exact_retry' };
  if ((await keyManagerTenantBackupSnapshotDigest(current)) !== input.expectedCurrentDigest)
    return { ok: false, reason: 'digest_mismatch' };
  if ((incoming.revision ?? 0) <= (current.revision ?? 0))
    return { ok: false, reason: 'revision_not_newer' };
  const keys = await checkKeys(current, incoming);
  if (keys) return keys;
  const secrets = checkSecrets(current, incoming);
  if (secrets) return secrets;
  return { ok: true, kind: 'replace' };
}
