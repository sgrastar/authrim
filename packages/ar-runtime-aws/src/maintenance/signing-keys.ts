/**
 * Maintenance actions that create and rotate a tenant's OIDC signing keys on AWS, where the key
 * state is one sealed row of the tenant's core database (keys/key-state-store.ts) instead of the
 * KeyManager Durable Object.
 *
 * Each change is one atomic batch on the core database owner's connection: the compare-and-swap
 * write of the newly sealed state and one `core_audit_events` row (category `signing_key`, the
 * fail-closed category of services/audit/event-classification.ts). If either fails, neither is
 * committed. A lost race surfaces as `KeyStateConflictError` and is not retried here.
 *
 * Results and audit rows carry purposes, kids and revisions only, never key material.
 */
import { randomUUID } from 'node:crypto';
import {
  isValidTenantIdentifier,
  PostgresAdapter,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import {
  KeyManagerStateEnvelopeError,
  openKeyManagerState,
  sealKeyManagerState,
  type KeyStateDataKeyPort,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import {
  initializeOidcKeyState,
  KeyStateOperationError,
  OIDC_KEY_PURPOSES,
  rotateOidcKeys,
  type OidcKeyPurpose,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-operations';
import type { KeyManagerTenantBackupSnapshot } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-portability';
import { coreBatchGuardStatement, refusedByCoreBatchGuard } from './core-batch-guard';
import {
  createKeyStateStore,
  KEY_STATE_KEY,
  KEY_STATE_NAMESPACE,
  KeyStateConflictError,
  KeyStateRowMismatchError,
  KeyStateStoreError,
  keyStateWriteError,
  type KeyStateStore,
} from '../keys/key-state-store';
import { assertMaintenanceTls, createMaintenanceSqlClient } from './database';

export const SIGNING_KEY_ACTIONS = ['initialize-signing-keys', 'rotate-signing-keys'] as const;
export type SigningKeyAction = (typeof SIGNING_KEY_ACTIONS)[number];
export const SIGNING_KEY_ROTATION_MODES = ['routine', 'emergency'] as const;
export type SigningKeyRotationMode = (typeof SIGNING_KEY_ROTATION_MODES)[number];
/** Tenant ids as the request policy accepts them (utils/tenant-request-policy.ts). */
const MAX_TENANT_ID_LENGTH = 63;
const MAX_REASON_LENGTH = 200;
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const AUDIT_CATEGORY = 'signing_key';
const AUDIT_ACTOR_TYPE = 'maintenance';
const AUDIT_RESOURCE_TYPE = 'signing_keys';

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

/** A refusal with a stable name the handler may report. */
export class SigningKeyMaintenanceError extends Error {
  constructor(code: string) {
    super(`aws_signing_keys_${code}`);
    this.name = 'SigningKeyMaintenanceError';
  }
}

function validTenantId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_TENANT_ID_LENGTH &&
    isValidTenantIdentifier(value)
  );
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

/**
 * The event of a signing-key action. `initialize-signing-keys`: exactly `action` and `tenantId`.
 * `rotate-signing-keys`: `action`, `tenantId`, `mode` (`routine` | `emergency`), and optionally
 * `purposes` (distinct OIDC purposes, default all) and `reason` (required for `emergency`; 1-200
 * printable characters without surrounding spaces). Anything else is refused.
 */
export function parseSigningKeyActionInput(event: Record<string, unknown>): SigningKeyActionInput {
  const keys = Object.keys(event);
  if (event.action === 'initialize-signing-keys') {
    if (keys.length !== 2 || !keys.includes('tenantId') || !validTenantId(event.tenantId))
      invalid();
    return { action: 'initialize-signing-keys', tenantId: event.tenantId };
  }
  if (event.action !== 'rotate-signing-keys') invalid();
  const allowed = new Set(['action', 'tenantId', 'mode', 'purposes', 'reason']);
  if (keys.some((key) => !allowed.has(key))) invalid();
  const { tenantId, mode, purposes, reason } = event;
  if (!validTenantId(tenantId)) invalid();
  if (!SIGNING_KEY_ROTATION_MODES.includes(mode as SigningKeyRotationMode)) invalid();
  if (purposes !== undefined && !validPurposes(purposes)) invalid();
  if (reason !== undefined && !validReason(reason)) invalid();
  if (mode === 'emergency' && reason === undefined) invalid();
  return {
    action: 'rotate-signing-keys',
    tenantId,
    mode: mode as SigningKeyRotationMode,
    ...(purposes !== undefined ? { purposes: [...purposes] } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * A `DatabaseAdapter` on the tenant core database's owner connection, as the other maintenance
 * actions connect: the maintenance client's timeouts, and TLS confirmed by the server itself.
 */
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

export interface SigningKeyOperationContext {
  adapter: DatabaseAdapter;
  dataKeys: KeyStateDataKeyPort;
  tenantId: string;
  now: number;
  /** Audit row id; a random UUID by default. */
  id?: () => string;
}

export interface InitializeSigningKeysResult {
  tenantId: string;
  changed: boolean;
  previousRevision: number | null;
  revision: number;
  created: { purpose: OidcKeyPurpose; kid: string }[];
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

async function assertContext(context: SigningKeyOperationContext): Promise<void> {
  if (!validTenantId(context.tenantId) || !Number.isSafeInteger(context.now) || context.now < 0)
    throw new SigningKeyMaintenanceError('invalid_input');
  const tenant = await context.adapter.queryOne<{ id: string }>(
    'SELECT id FROM tenants WHERE id = ?',
    [context.tenantId],
    { consistencyClass: 'primary_required' }
  );
  if (!tenant) throw new SigningKeyMaintenanceError('tenant_not_found');
}

/** The current state, opened, or null when the tenant has none yet. */
async function readCurrent(
  store: KeyStateStore,
  context: SigningKeyOperationContext
): Promise<{ snapshot: KeyManagerTenantBackupSnapshot; revision: number } | null> {
  const row = await store.read(context.tenantId);
  if (!row) return null;
  const opened = await openKeyManagerState({
    tenantId: context.tenantId,
    envelope: row.envelope,
    dataKeys: context.dataKeys,
  });
  if (opened.revision !== row.revision) throw new KeyStateRowMismatchError();
  return { snapshot: opened.snapshot, revision: row.revision };
}

/** Seal `snapshot`, then commit it with its audit row in one batch. */
async function commit(
  store: KeyStateStore,
  context: SigningKeyOperationContext,
  input: {
    snapshot: KeyManagerTenantBackupSnapshot;
    expectedRevision: number | null;
    eventType: string;
    severity: 'info' | 'warning' | 'critical';
    reasonCode: string | null;
    details: Record<string, unknown>;
  }
): Promise<number> {
  const envelope = await sealKeyManagerState({
    tenantId: context.tenantId,
    snapshot: input.snapshot,
    dataKeys: context.dataKeys,
  });
  // The row as it was read, checked first inside the batch: a lost race commits nothing, even
  // where row counts are compared only after the commit.
  const stateRow = `SELECT 1 FROM core_coordination_state
                     WHERE scope_id = ? AND namespace = ? AND state_key = ?`;
  const statements = [
    coreBatchGuardStatement(
      context.tenantId,
      input.expectedRevision === null
        ? {
            sql: `NOT EXISTS (${stateRow})`,
            params: [context.tenantId, KEY_STATE_NAMESPACE, KEY_STATE_KEY],
          }
        : {
            sql: `EXISTS (${stateRow} AND epoch_or_version = ?)`,
            params: [context.tenantId, KEY_STATE_NAMESPACE, KEY_STATE_KEY, input.expectedRevision],
          }
    ),
    ...store.statementsForWrite({
      tenantId: context.tenantId,
      envelope,
      expectedRevision: input.expectedRevision,
      now: context.now,
    }),
    {
      // No expectedRowsAffected here: a row-count mismatch of this batch means a lost race.
      sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type, result, severity,
              actor_type, actor_id, resource_type, resource_id, reason_code,
              payload_json, event_at, created_at
            ) VALUES (?, ?, ?, ?, 'success', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        (context.id ?? randomUUID)(),
        context.tenantId,
        AUDIT_CATEGORY,
        input.eventType,
        input.severity,
        AUDIT_ACTOR_TYPE,
        `aws-maintenance:${input.eventType}`,
        AUDIT_RESOURCE_TYPE,
        context.tenantId,
        input.reasonCode,
        JSON.stringify({
          tenantId: context.tenantId,
          previousRevision: input.expectedRevision,
          revision: envelope.revision,
          ...input.details,
        }),
        context.now,
        context.now,
      ],
    },
  ];
  try {
    await context.adapter.batch(statements, { retry: false });
  } catch (error) {
    if (refusedByCoreBatchGuard(error)) throw new KeyStateConflictError();
    throw keyStateWriteError(error);
  }
  return envelope.revision;
}

/**
 * Give every OIDC purpose without an active key one. Idempotent: when every purpose already has
 * an active key nothing is sealed, written or audited.
 */
export async function initializeSigningKeys(
  context: SigningKeyOperationContext
): Promise<InitializeSigningKeysResult> {
  await assertContext(context);
  const store = createKeyStateStore(context.adapter);
  const current = await readCurrent(store, context);
  const result = await initializeOidcKeyState({
    now: context.now,
    ...(current ? { snapshot: current.snapshot } : {}),
  });
  const previousRevision = current?.revision ?? null;
  if (!result.changed)
    return {
      tenantId: context.tenantId,
      changed: false,
      previousRevision,
      revision: previousRevision ?? 0,
      created: [],
    };
  const created = result.created.map(({ purpose, kid }) => ({ purpose, kid }));
  const revision = await commit(store, context, {
    snapshot: result.snapshot,
    expectedRevision: previousRevision,
    eventType: 'signing_keys.initialize',
    severity: 'info',
    reasonCode: null,
    details: { operation: 'initialize', created },
  });
  return { tenantId: context.tenantId, changed: true, previousRevision, revision, created };
}

/**
 * Rotate the selected purposes (default all). `routine` keeps each previous active key verifying
 * for 24 hours; `emergency` revokes it at once and needs a reason. Requires existing key state.
 */
export async function rotateSigningKeys(
  context: SigningKeyOperationContext & {
    mode: SigningKeyRotationMode;
    purposes?: readonly OidcKeyPurpose[];
    reason?: string;
  }
): Promise<RotateSigningKeysResult> {
  await assertContext(context);
  const { mode, purposes, reason } = context;
  if (
    !SIGNING_KEY_ROTATION_MODES.includes(mode) ||
    (purposes !== undefined && !validPurposes(purposes)) ||
    (reason !== undefined && !validReason(reason)) ||
    (mode === 'emergency' && reason === undefined)
  )
    throw new SigningKeyMaintenanceError('invalid_input');
  const store = createKeyStateStore(context.adapter);
  const current = await readCurrent(store, context);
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
  const revision = await commit(store, context, {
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

/**
 * The stable name the handler may report for a failed signing-key action, or undefined for an
 * error whose message must not leave the job (SDK and SQL errors may carry secret material).
 */
export function signingKeyFailureName(error: unknown): string | undefined {
  if (error instanceof SigningKeyMaintenanceError) return error.message;
  if (error instanceof KeyStateConflictError) return 'aws_signing_keys_conflict';
  if (error instanceof KeyStateRowMismatchError) return 'aws_signing_keys_state_row_mismatch';
  if (error instanceof KeyStateStoreError) return `aws_signing_keys_store_${error.code}`;
  if (error instanceof KeyStateOperationError) return `aws_signing_keys_operation_${error.code}`;
  if (error instanceof KeyManagerStateEnvelopeError) return `aws_signing_keys_state_${error.code}`;
  return undefined;
}
