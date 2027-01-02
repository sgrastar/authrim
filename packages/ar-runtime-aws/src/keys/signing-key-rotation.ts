/**
 * Rotation of a tenant's sealed OIDC signing keys, shared by the maintenance action and the Admin
 * API: read the state, rotate it, and commit it with its audit row in one compare-and-swap batch.
 */
import {
  rotateOidcKeys,
  type OidcKeyPurpose,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-operations';
import { createKeyStateStore } from './key-state-store';
import {
  assertSigningKeyContext,
  commitSigningKeyState,
  readCurrentSigningKeyState,
  SigningKeyMaintenanceError,
  type SigningKeyOperationContext,
} from './signing-key-seed';

export const SIGNING_KEY_ROTATION_MODES = ['routine', 'emergency'] as const;
export type SigningKeyRotationMode = (typeof SIGNING_KEY_ROTATION_MODES)[number];

export type SigningKeyRotationContext = SigningKeyOperationContext & {
  mode: SigningKeyRotationMode;
  purposes?: readonly OidcKeyPurpose[];
  reason?: string;
};

export interface RotateSigningKeysResult {
  tenantId: string;
  changed: true;
  mode: SigningKeyRotationMode;
  previousRevision: number;
  revision: number;
  rotated: { purpose: OidcKeyPurpose; newKid: string; previousKid: string | null }[];
  tombstoned: { purpose: OidcKeyPurpose; kid: string }[];
}

/** The caller applies its own limits on the input; `rotateOidcKeys` refuses what no state holds. */
export async function rotateSigningKeyState(
  context: SigningKeyRotationContext
): Promise<RotateSigningKeysResult> {
  await assertSigningKeyContext(context);
  const { mode, purposes, reason } = context;
  const store = createKeyStateStore(context.adapter);
  const current = await readCurrentSigningKeyState(store, context);
  if (!current) throw new SigningKeyMaintenanceError('not_initialized');
  const result = await rotateOidcKeys({
    now: context.now,
    snapshot: current.snapshot,
    mode,
    ...(purposes !== undefined ? { purposes } : {}),
    ...(mode === 'emergency' ? { reason } : {}),
  });
  const rotated = result.rotated.map(({ purpose, newKid, previousKid }) => ({
    purpose,
    newKid,
    previousKid,
  }));
  const tombstoned = result.tombstoned.map(({ purpose, kid }) => ({
    purpose: purpose as OidcKeyPurpose,
    kid,
  }));
  const revision = await commitSigningKeyState(store, context, {
    snapshot: result.snapshot,
    expectedRevision: current.revision,
    eventType: `signing_keys.rotate.${mode}`,
    severity: mode === 'emergency' ? 'critical' : 'warning',
    reasonCode: mode,
    details: {
      operation: 'rotate',
      mode,
      ...(reason !== undefined ? { reason } : {}),
      rotated: result.rotated.map(({ purpose, newKid, previousKid, previousState }) => ({
        purpose,
        newKid,
        previousKid,
        previousState,
      })),
      tombstoned,
    },
  });
  return {
    tenantId: context.tenantId,
    changed: true,
    mode,
    previousRevision: current.revision,
    revision,
    rotated,
    tombstoned,
  };
}
