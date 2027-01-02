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
  type OidcKeyPurpose,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-operations';
import {
  KeyStateConflictError,
  KeyStateRowMismatchError,
  KeyStateStoreError,
} from '../keys/key-state-store';
import {
  rotateSigningKeyState,
  SIGNING_KEY_ROTATION_MODES,
  type RotateSigningKeysResult,
  type SigningKeyRotationContext,
  type SigningKeyRotationMode,
} from '../keys/signing-key-rotation';
import {
  initializeSigningKeys,
  isValidSigningKeyTenantId,
  SigningKeyMaintenanceError,
  type InitializeSigningKeysResult,
  type SigningKeyOperationContext,
} from '../keys/signing-key-seed';
import { assertMaintenanceTls, createMaintenanceSqlClient } from './database';

export {
  initializeSigningKeys,
  SIGNING_KEY_ROTATION_MODES,
  SigningKeyMaintenanceError,
  type InitializeSigningKeysResult,
  type RotateSigningKeysResult,
  type SigningKeyOperationContext,
  type SigningKeyRotationMode,
};

export const SIGNING_KEY_ACTIONS = ['initialize-signing-keys', 'rotate-signing-keys'] as const;
export type SigningKeyAction = (typeof SIGNING_KEY_ACTIONS)[number];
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

/** The maintenance action's rotation: its own limits on the input, then the shared rotation. */
export async function rotateSigningKeys(
  context: SigningKeyRotationContext
): Promise<RotateSigningKeysResult> {
  const { mode, purposes, reason } = context;
  if (
    !SIGNING_KEY_ROTATION_MODES.includes(mode) ||
    (purposes !== undefined && !validPurposes(purposes)) ||
    (reason !== undefined && !validReason(reason)) ||
    (mode === 'emergency' && reason === undefined)
  )
    throw new SigningKeyMaintenanceError('invalid_input');
  return rotateSigningKeyState(context);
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
