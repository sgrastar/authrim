/**
 * Key lifecycle transitions allowed per purpose of a KeyManager tenant snapshot.
 *
 * Three facts about a key are kept apart: the private key was deleted (no more signing), the
 * public key may still verify (JWKS, credentials already issued), and the key was revoked (no
 * verification either). The states below combine them as stored today; a transition not in the
 * table is refused, and a jump over several rotations is judged by reachability along the
 * table's edges.
 *
 * There is no "prepared, never activated" state: a stored key carries no activation record, and
 * legacy migration and key import both store `overlap` keys, so every `overlap` key is a retired
 * key and never goes back to `active`.
 */
import type { PortableKeyStatus } from './key-manager-portability';

/** The sections of a snapshot that hold keys; each one is a separate purpose. */
export type PortableKeyPurpose = 'rsa' | 'vcEc' | 'oidcEs256' | 'oidcPs256' | 'requestObjectEnc';

export const PORTABLE_KEY_PURPOSES: readonly PortableKeyPurpose[] = [
  'rsa',
  'vcEc',
  'oidcEs256',
  'oidcPs256',
  'requestObjectEnc',
];

/**
 * `retained_public_key` exists only for VC issuer keys: the private key is gone but the public
 * key stays so long-lived credentials keep verifying. Revoking that public key removes it, so
 * "public key revoked" is not a stored state of its own: it is the edge to `tombstone`.
 */
export type PortableKeyLifecycleState = PortableKeyStatus | 'retained_public_key' | 'tombstone';

type TransitionTable = Readonly<
  Record<PortableKeyLifecycleState, readonly PortableKeyLifecycleState[]>
>;

/** RS256, ES256, PS256 and request object encryption keys. */
const SIGNING_OR_ENCRYPTION_EDGES: TransitionTable = {
  active: ['overlap', 'revoked'],
  overlap: ['revoked', 'tombstone'],
  revoked: ['tombstone'],
  retained_public_key: [],
  tombstone: [],
};

/** VC issuer EC keys: a retired key keeps its public half before it may become a tombstone. */
const VC_EDGES: TransitionTable = {
  active: ['overlap', 'revoked'],
  overlap: ['revoked', 'retained_public_key'],
  revoked: ['tombstone'],
  retained_public_key: ['tombstone'],
  tombstone: [],
};

export const KEY_STATE_TRANSITIONS: Readonly<Record<PortableKeyPurpose, TransitionTable>> = {
  rsa: SIGNING_OR_ENCRYPTION_EDGES,
  vcEc: VC_EDGES,
  oidcEs256: SIGNING_OR_ENCRYPTION_EDGES,
  oidcPs256: SIGNING_OR_ENCRYPTION_EDGES,
  requestObjectEnc: SIGNING_OR_ENCRYPTION_EDGES,
};

/** Whether `to` is `from` itself or can be reached from it along the purpose's edges. */
export function keyStateReachable(
  purpose: PortableKeyPurpose,
  from: PortableKeyLifecycleState,
  to: PortableKeyLifecycleState
): boolean {
  const edges = KEY_STATE_TRANSITIONS[purpose];
  const seen = new Set<PortableKeyLifecycleState>([from]);
  const queue: PortableKeyLifecycleState[] = [from];
  while (queue.length > 0) {
    const state = queue.shift() as PortableKeyLifecycleState;
    if (state === to) return true;
    for (const next of edges[state]) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

/** States a key may be in right before it becomes a tombstone (direct edges only). */
export function tombstonePriorStates(purpose: PortableKeyPurpose): PortableKeyLifecycleState[] {
  const edges = KEY_STATE_TRANSITIONS[purpose];
  return (Object.keys(edges) as PortableKeyLifecycleState[]).filter((state) =>
    edges[state].includes('tombstone')
  );
}
