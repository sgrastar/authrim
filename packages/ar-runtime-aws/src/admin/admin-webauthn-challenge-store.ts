/**
 * The Admin WebAuthn challenge store (`env.ADMIN_WEBAUTHN_CHALLENGE_STORE`) over the AWS
 * transient state store's raw key operations (PostgreSQL or DynamoDB).
 *
 * Keys live under their own prefix in the deployment tenant's key space, apart from the SAML
 * transient keys (`saml:…`) and the Settings/Config KV transient keys. A challenge is used once:
 * `get` consumes it. The stores' `deleteKey` is a conditional "mark consumed" that reports true to
 * exactly one caller, so of two concurrent verifies of the same challenge only one reads it.
 * `delete` afterwards (which the shared handlers always call) finds it consumed and does nothing.
 */
import type {
  AdminWebAuthnChallengeKind,
  AdminWebAuthnChallengeStore,
} from '@authrim/ar-lib-core/utils/admin-webauthn-challenge-store';
import type { TransientStateStore } from '../storage/state-ports';

export const AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX = 'aws-admin-webauthn-challenge:';

const KINDS: ReadonlySet<string> = new Set<AdminWebAuthnChallengeKind>([
  'admin_auth',
  'admin_setup',
  'admin_passkey',
]);
/** The shared handlers' challenge ids; a request-supplied id outside this shape is a miss. */
const CHALLENGE_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export type AwsAdminChallengeKeyStore = Pick<
  TransientStateStore,
  'putKey' | 'getKey' | 'deleteKey' | 'listKeys'
>;

function key(kind: AdminWebAuthnChallengeKind, id: string): string | null {
  if (!KINDS.has(kind) || typeof id !== 'string' || !CHALLENGE_ID.test(id)) return null;
  return `${AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX}${kind}:${id}`;
}

function parseEntry(raw: string): { expiresAtMs: number; value: string } | null {
  try {
    const entry = JSON.parse(raw) as { expiresAtMs?: unknown; value?: unknown };
    return entry !== null &&
      typeof entry === 'object' &&
      Number.isSafeInteger(entry.expiresAtMs) &&
      typeof entry.value === 'string'
      ? { expiresAtMs: entry.expiresAtMs as number, value: entry.value }
      : null;
  } catch {
    return null;
  }
}

export function createAwsAdminWebAuthnChallengeStore(input: {
  state: AwsAdminChallengeKeyStore;
  /** The deployment's tenant: the key space the transient store partitions by. */
  tenantId: string;
  /** Test seam. */
  now?: () => number;
}): AdminWebAuthnChallengeStore {
  const { state, tenantId } = input;
  const now = input.now ?? Date.now;
  return {
    async put(kind, id, value, ttlSeconds) {
      const stored = key(kind, id);
      if (stored === null) throw new Error('aws_admin_challenge_key_invalid');
      if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0)
        throw new Error('aws_admin_challenge_ttl_invalid');
      const ttlMs = ttlSeconds * 1000;
      // The expiry travels with the value: the stores' consume does not re-check it.
      await state.putKey({
        tenantId,
        key: stored,
        value: JSON.stringify({ expiresAtMs: now() + ttlMs, value }),
        ttlMs,
      });
    },
    async get(kind, id) {
      const stored = key(kind, id);
      if (stored === null) return null;
      const raw = await state.getKey({ tenantId, key: stored });
      if (raw === null) return null;
      // Only the caller whose conditional consume wins may use the challenge.
      if (!(await state.deleteKey({ tenantId, key: stored }))) return null;
      // Checked after the consume, so a challenge that expired while it was read is not returned.
      const entry = parseEntry(raw);
      return entry !== null && now() < entry.expiresAtMs ? entry.value : null;
    },
    async delete(kind, id) {
      const stored = key(kind, id);
      if (stored === null) return;
      await state.deleteKey({ tenantId, key: stored });
    },
  };
}
