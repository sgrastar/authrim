/**
 * Shared OIDC signing-key state seeding and atomic compare-and-swap commit helpers for AWS tenants
 * (used by both offline maintenance and online multi-tenant creation).
 */
import { randomUUID } from 'node:crypto';
import { isValidTenantIdentifier, type DatabaseAdapter } from '@authrim/ar-lib-core';
import {
  openKeyManagerState,
  sealKeyManagerState,
  type KeyStateDataKeyPort,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import {
  initializeOidcKeyState,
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
  keyStateWriteError,
  type KeyStateStore,
} from './key-state-store';

const MAX_TENANT_ID_LENGTH = 63;
const AUDIT_CATEGORY = 'signing_key';
const AUDIT_ACTOR_TYPE = 'maintenance';
const AUDIT_RESOURCE_TYPE = 'signing_keys';

/** A refusal with a stable name the handler may report. */
export class SigningKeyMaintenanceError extends Error {
  constructor(code: string) {
    super(`aws_signing_keys_${code}`);
    this.name = 'SigningKeyMaintenanceError';
  }
}

export interface SigningKeyOperationContext {
  adapter: DatabaseAdapter;
  dataKeys: KeyStateDataKeyPort;
  tenantId: string;
  now: number;
  /** Audit row id; a random UUID by default. */
  id?: () => string;
  /** Who the audit row names; the maintenance action by default. */
  actor?: { type: 'admin'; id: string };
}

export interface InitializeSigningKeysResult {
  tenantId: string;
  changed: boolean;
  previousRevision: number | null;
  revision: number;
  created: { purpose: OidcKeyPurpose; kid: string }[];
}

export function isValidSigningKeyTenantId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_TENANT_ID_LENGTH &&
    isValidTenantIdentifier(value)
  );
}

export async function assertSigningKeyContext(context: SigningKeyOperationContext): Promise<void> {
  if (
    !isValidSigningKeyTenantId(context.tenantId) ||
    !Number.isSafeInteger(context.now) ||
    context.now < 0
  )
    throw new SigningKeyMaintenanceError('invalid_input');
  const tenant = await context.adapter.queryOne<{ id: string }>(
    'SELECT id FROM tenants WHERE id = ?',
    [context.tenantId],
    { consistencyClass: 'primary_required' }
  );
  if (!tenant) throw new SigningKeyMaintenanceError('tenant_not_found');
}

/** The current state, opened, or null when the tenant has none yet. */
export async function readCurrentSigningKeyState(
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
export async function commitSigningKeyState(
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
        context.actor?.type ?? AUDIT_ACTOR_TYPE,
        context.actor?.id ?? `aws-maintenance:${input.eventType}`,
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
  await assertSigningKeyContext(context);
  const store = createKeyStateStore(context.adapter);
  const current = await readCurrentSigningKeyState(store, context);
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
  const revision = await commitSigningKeyState(store, context, {
    snapshot: result.snapshot,
    expectedRevision: previousRevision,
    eventType: 'signing_keys.initialize',
    severity: 'info',
    reasonCode: null,
    details: { operation: 'initialize', created },
  });
  return { tenantId: context.tenantId, changed: true, previousRevision, revision, created };
}
