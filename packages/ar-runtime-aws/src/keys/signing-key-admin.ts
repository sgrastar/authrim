/**
 * `SigningKeyAdminPort` over the sealed key state: what the KeyManager answers on Cloudflare for
 * the Admin API's signing key routes, which act on the RS256 (`rsa`) purpose only.
 */
import {
  SigningKeyAdminConflictError,
  type DatabaseAdapter,
  type SigningKeyAdminPort,
} from '@authrim/ar-lib-core';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { createKeyStateStore, KeyStateConflictError } from './key-state-store';
import { rotateSigningKeyState, type SigningKeyRotationMode } from './signing-key-rotation';
import { readCurrentSigningKeyState } from './signing-key-seed';

/** Named in the Core audit row when the request names no administrator. */
const UNNAMED_ADMIN = 'admin-api';

export function createAwsSigningKeyAdmin(input: {
  /** The Core connection that writes key state. */
  core: DatabaseAdapter;
  dataKeys: KeyStateDataKeyPort;
  now?: () => number;
}): SigningKeyAdminPort {
  const { core: adapter, dataKeys } = input;
  const now = input.now ?? (() => Date.now());

  async function rotateRsa(
    tenantId: string,
    mode: SigningKeyRotationMode,
    actorId: string | undefined,
    reason?: string
  ) {
    try {
      const result = await rotateSigningKeyState({
        adapter,
        dataKeys,
        tenantId,
        now: now(),
        mode,
        purposes: ['rsa'],
        ...(reason !== undefined ? { reason } : {}),
        actor: { type: 'admin', id: actorId ?? UNNAMED_ADMIN },
      });
      return result.rotated[0];
    } catch (error) {
      if (error instanceof KeyStateConflictError) throw new SigningKeyAdminConflictError();
      throw error;
    }
  }

  return {
    async getStatus({ tenantId }) {
      const current = await readCurrentSigningKeyState(createKeyStateStore(adapter), {
        adapter,
        dataKeys,
        tenantId,
        now: now(),
      });
      if (!current) return { keys: [], activeKeyId: null, lastRotation: null };
      const { keys, activeKeyId, lastRotation } = current.snapshot.rsa;
      return {
        // Named one by one: the state also holds each private key.
        keys: keys.map(({ kid, status, createdAt, expiresAt, revokedAt, revokedReason }) => ({
          kid,
          status,
          createdAt,
          expiresAt,
          revokedAt,
          revokedReason,
        })),
        activeKeyId,
        lastRotation,
      };
    },

    async rotate({ tenantId, actorId }) {
      const rotated = await rotateRsa(tenantId, 'routine', actorId);
      return { kid: rotated.newKid };
    },

    async emergencyRotate({ tenantId, reason, actorId }) {
      const rotated = await rotateRsa(tenantId, 'emergency', actorId, reason);
      // An emergency rotation is refused without an active key, so there is a previous one.
      if (rotated.previousKid === null) throw new Error('aws_signing_keys_previous_key_missing');
      return { oldKid: rotated.previousKid, newKid: rotated.newKid };
    },
  };
}
