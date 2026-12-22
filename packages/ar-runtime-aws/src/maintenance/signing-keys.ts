/**
 * Maintenance actions that create and rotate a tenant's OIDC signing keys on AWS, where the key
 * state is one sealed row of the tenant's core database (keys/key-state-store.ts) instead of the
 * KeyManager Durable Object.
 */
import { PostgresAdapter } from '@authrim/ar-lib-core';
import { KeyManagerStateEnvelopeError } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import {
  KeyStateOperationError,
  OIDC_KEY_PURPOSES,
  rotateOidcKeys,
  type OidcKeyPurpose,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-operations';
import {
  createKeyStateStore,
  KeyStateConflictError,
  KeyStateRowMismatchError,
  KeyStateStoreError,
} from '../keys/key-state-store';
import {
  assertSigningKeyContext,
  commitSigningKeyState,
  initializeSigningKeys,
  isValidSigningKeyTenantId,
  readCurrentSigningKeyState,
  SigningKeyMaintenanceError,
  type InitializeSigningKeysResult,
  type SigningKeyOperationContext,
} from '../keys/signing-key-seed';
import { assertMaintenanceTls, createMaintenanceSqlClient } from './database';

export {
  initializeSigningKeys,
  SigningKeyMaintenanceError,
  type InitializeSigningKeysResult,
  type SigningKeyOperationContext,
};

export const SIGNING_KEY_ACTIONS = ['initialize-signing-keys', 'rotate-signing-keys'] as const;
export type SigningKeyAction = (typeof SIGNING_KEY_ACTIONS)[number];
export const SIGNING_KEY_ROTATION_MODES = ['routine', 'emergency'] as const;
export type SigningKeyRotationMode = (typeof SIGNING_KEY_ROTATION_MODES)[number];
const MAX_REASON_LENGTH = 200;
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

export type SigningKeyActionInput =
  | { action: 'initialize-signing-keys'; tenantId: string }
  | {
      action: 'rotate-signing-keys';
      tenantId: string;
      mode: SigningKeyRotationMode;
      purposes?: OidcKeyPurpose[];
      reason?: string;
    };

function invalid(): never {
  throw new Error('aws_maintenance_configuration_invalid');
}

function validReason(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_REASON_LENGTH &&
    value.trim() === value &&
    !CONTROL.test(value)
  );
}

function validPurposes(value: unknown): value is OidcKeyPurpose[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    new Set(value).size === value.length &&
    value.every((item) => OIDC_KEY_PURPOSES.includes(item as OidcKeyPurpose))
  );
}

export function parseSigningKeyActionInput(event: Record<string, unknown>): SigningKeyActionInput {
  const keys = Object.keys(event);
  if (event.action === 'initialize-signing-keys') {
    if (
      keys.length !== 2 ||
      !keys.includes('tenantId') ||
      !isValidSigningKeyTenantId(event.tenantId)
    )
      invalid();
    return { action: 'initialize-signing-keys', tenantId: event.tenantId };
  }
  if (event.action === 'rotate-signing-keys') {
    if (
      !keys.every((key) => ['action', 'tenantId', 'mode', 'purposes', 'reason'].includes(key)) ||
      !isValidSigningKeyTenantId(event.tenantId) ||
      !SIGNING_KEY_ROTATION_MODES.includes(event.mode as SigningKeyRotationMode) ||
      (event.purposes !== undefined && !validPurposes(event.purposes)) ||
      (event.reason !== undefined && !validReason(event.reason)) ||
      (event.mode === 'emergency' && event.reason === undefined)
    )
      invalid();
    return {
      action: 'rotate-signing-keys',
      tenantId: event.tenantId,
      mode: event.mode as SigningKeyRotationMode,
      ...(event.purposes !== undefined ? { purposes: event.purposes } : {}),
      ...(event.reason !== undefined ? { reason: event.reason } : {}),
    };
  }
  invalid();
}

export function createMaintenanceCoreAdapter(connectionString: string): PostgresAdapter {
  return new PostgresAdapter({
    connectionString,
    clientFactory: async (url) => {
      const client = createMaintenanceSqlClient(url);
      await client.connect();
      try {
        await assertMaintenanceTls(client);
      } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
      }
      return {
        async query<T = unknown>(sql: string, params?: unknown[]) {
          const result = await client.query(sql, params);
          return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
        },
        end: () => client.end(),
      };
    },
  });
}

export interface RotateSigningKeysResult {
  tenantId: string;
  changed: true;
  mode: SigningKeyRotationMode;
  previousRevision: number;
  revision: number;
  rotated: { purpose: OidcKeyPurpose; newKid: string; previousKid: string | null }[];
  tombstoned: { purpose: OidcKeyPurpose; kid: string }[];
}

export async function rotateSigningKeys(
  context: SigningKeyOperationContext & {
    mode: SigningKeyRotationMode;
    purposes?: readonly OidcKeyPurpose[];
    reason?: string;
  }
): Promise<RotateSigningKeysResult> {
  await assertSigningKeyContext(context);
  const { mode, purposes, reason } = context;
  if (
    !SIGNING_KEY_ROTATION_MODES.includes(mode) ||
    (purposes !== undefined && !validPurposes(purposes)) ||
    (reason !== undefined && !validReason(reason)) ||
    (mode === 'emergency' && reason === undefined)
  )
    throw new SigningKeyMaintenanceError('invalid_input');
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

export function signingKeyFailureName(error: unknown): string | undefined {
  if (error instanceof SigningKeyMaintenanceError) return error.message;
  if (error instanceof KeyStateConflictError) return 'aws_signing_keys_conflict';
  if (error instanceof KeyStateRowMismatchError) return 'aws_signing_keys_state_row_mismatch';
  if (error instanceof KeyStateStoreError) return `aws_signing_keys_store_${error.code}`;
  if (error instanceof KeyStateOperationError) return `aws_signing_keys_operation_${error.code}`;
  if (error instanceof KeyManagerStateEnvelopeError) return `aws_signing_keys_state_${error.code}`;
  return undefined;
}
