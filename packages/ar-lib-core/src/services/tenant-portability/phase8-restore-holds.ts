import type { CaptureSchema } from './sqlite-snapshot';
import type { PortableSqliteRow } from './sqlite-dataset-inspector';
import {
  IDENTITY_MAPPING_CLIENT_HISTORY_RECEIPT_PREFIX,
  IDENTITY_MAPPING_CLIENT_HISTORY_RECEIPT_METHOD,
} from '../identity-mapping-client-history-receipt';

type HoldRule =
  | { reason: string; all: true }
  | { reason: string; column: string; holdValues: readonly string[] }
  | { reason: string; column: string; holdWhenNull: true };

/**
 * Source work that can cause an external effect or continue a source-only authentication flow.
 * Completed native history is restored where a reliable terminal state exists. Workflow families
 * with parent/child execution state are held as a unit so no child can become runnable by itself.
 */
export const PHASE8_RESTORE_HOLD_RULES: Readonly<Record<string, HoldRule>> = {
  // Admin jobs are already held as source-only workflows. A source running action must not be
  // made runnable independently of its excluded DO/Core execution receipts in the target.
  'core.idempotency_records': {
    reason: 'source_consent_operation',
    column: 'status',
    holdValues: ['executing'],
  },
  'core.support_operation_actions.admin': {
    reason: 'source_support_operation',
    column: 'status',
    holdValues: ['running'],
  },
  'admin.admin_config_history.settings': {
    reason: 'source_pending_mapping_history',
    column: 'status',
    holdValues: ['pending', 'aborted'],
  },
  'core.identity_onboarding_operations': {
    reason: 'source_account_workflow',
    column: 'status',
    holdValues: ['preparing', 'reserved', 'writing', 'directory_pending', 'blocked'],
  },
  // Core outbox rows are evaluated by outbox_kind below.
  'core.core_event_outbox.users': { reason: 'source_outbox', all: true },
  // Guest lifecycle rows are source execution authority, including a registered upgrade whose
  // cross-store finalization has not yet completed. The composite predicate is checked below.
  'core.guest_accounts': { reason: 'source_guest_workflow', all: true },
  // The table only permits terminal states through a live pending->terminal transition. Restored
  // source deliveries therefore remain encrypted operator evidence and never enter a runnable table.
  'core.notification_delivery_intents': { reason: 'source_delivery', all: true },
  'core.tenant_invitations': { reason: 'source_invitation', all: true },
  'core.webhook_deliveries': {
    reason: 'source_delivery',
    column: 'status',
    holdValues: ['pending', 'retrying', 'failed'],
  },
  'pii.pii_event_outbox': {
    reason: 'source_outbox',
    column: 'delivered_at',
    holdWhenNull: true,
  },
  'pii.pii_identity_operations': {
    reason: 'source_identity_workflow',
    column: 'state',
    holdValues: ['pending'],
  },
  'pii.pii_erasure_tombstones': {
    reason: 'source_guest_erasure',
    column: 'erasure_state',
    holdValues: ['erasing'],
  },
  'admin.admin_event_outbox.admin': {
    reason: 'source_outbox',
    column: 'status',
    holdValues: ['pending', 'processing', 'dead_letter', 'dead_lettered'],
  },
  'admin.admin_invitations': { reason: 'source_invitation', all: true },
  'admin.admin_jobs': { reason: 'source_admin_workflow', all: true },
  'admin.agent_bulk_tenant_executions': { reason: 'source_admin_workflow', all: true },
  'admin.agent_execution_plans': { reason: 'source_admin_workflow', all: true },
  'admin.approval_requests': { reason: 'source_approval_workflow', all: true },
  'admin.identity_mapping_reviews.admin': { reason: 'source_approval_workflow', all: true },
  'admin.internal_notification_events': {
    reason: 'source_delivery',
    column: 'status',
    holdValues: ['pending', 'queued', 'failed', 'dead_letter'],
  },
  'admin.logging_delivery_events.admin': {
    reason: 'source_dlq',
    column: 'status',
    holdValues: ['open'],
  },
  'admin.logging_message_jobs': { reason: 'source_logging_workflow', all: true },
};

function parsed(rowJson: string): PortableSqliteRow {
  let value: unknown;
  try {
    value = JSON.parse(rowJson);
  } catch {
    throw new Error('backup_phase8_restore_hold_invalid');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('backup_phase8_restore_hold_invalid');
  return value as PortableSqliteRow;
}

/** Return a stable reason only when this row must stay outside the live target table. */
export function phase8RestoreHoldReason(datasetId: string, rowJson: string): string | null {
  if (datasetId === 'core.guest_accounts') {
    const row = parsed(rowJson);
    const phase = row.phase;
    const finalized = row.upgrade_finalized_at;
    if (
      phase?.[0] !== 'text' ||
      !['active', 'upgrading', 'registered', 'deleting', 'deleted'].includes(phase[1] ?? '') ||
      !finalized ||
      !(
        (finalized[0] === 'null' && finalized[1] === null) ||
        (finalized[0] === 'integer' &&
          /^[1-9][0-9]*$/u.test(finalized[1] ?? '') &&
          Number.isSafeInteger(Number(finalized[1])))
      )
    )
      throw new Error('backup_phase8_restore_hold_invalid');
    if (
      phase[1] === 'upgrading' ||
      phase[1] === 'deleting' ||
      (phase[1] === 'registered' && finalized[0] === 'null')
    )
      return 'source_guest_workflow';
    return null;
  }
  if (datasetId === 'core.core_event_outbox.users') {
    const row = parsed(rowJson);
    const kind = row.outbox_kind;
    const status = row.status;
    if (
      kind?.[0] !== 'text' ||
      !['account_lifecycle', 'account_webhook', 'plugin_hook', 'guest_deletion_audit'].includes(
        kind[1] ?? ''
      ) ||
      status?.[0] !== 'text' ||
      !status[1]
    )
      throw new Error('backup_phase8_restore_hold_invalid');
    if (kind[1] === 'account_lifecycle') return 'source_outbox';
    if (kind[1] === 'account_webhook') {
      const completedAt = row.completed_at;
      if (!completedAt || completedAt.length !== 2)
        throw new Error('backup_phase8_restore_hold_invalid');
      return completedAt[0] === 'null' && completedAt[1] === null ? 'source_outbox' : null;
    }
    if (kind[1] === 'guest_deletion_audit') {
      return ['pending', 'retry'].includes(status[1]) ? 'source_outbox' : null;
    }
    return [
      'queued',
      'locked',
      'waiting_retry',
      'dead_letter',
      'pending',
      'leased',
      'processing',
      'retry',
      'dead_lettered',
    ].includes(status[1])
      ? 'source_outbox'
      : null;
  }
  if (datasetId === 'core.identity_onboarding_operations') {
    const row = parsed(rowJson);
    const kind = row.operation_kind;
    const status = row.status;
    if (
      kind?.[0] !== 'text' ||
      !['account_creation', 'resolution_candidate', 'directory_jit'].includes(kind[1] ?? '') ||
      status?.[0] !== 'text' ||
      !status[1]
    )
      throw new Error('backup_phase8_restore_hold_invalid');
    if (kind[1] !== 'account_creation') return null;
    return ['preparing', 'reserved', 'writing', 'directory_pending', 'blocked'].includes(status[1])
      ? 'source_account_workflow'
      : null;
  }
  if (datasetId === 'pii.pii_event_outbox') {
    const row = parsed(rowJson);
    const topic = row.topic;
    const status = row.status;
    const deliveredAt = row.delivered_at;
    if (
      topic?.[0] !== 'text' ||
      ![
        'account.webhook',
        'account.webhook.delivery_pin',
        'identifier.replacement',
        'tenant.placement_migration',
      ].includes(topic[1] ?? '') ||
      status?.[0] !== 'text' ||
      !status[1] ||
      !deliveredAt ||
      deliveredAt.length !== 2
    )
      throw new Error('backup_phase8_restore_hold_invalid');
    if (topic[1] === 'account.webhook.delivery_pin') return null;
    if (topic[1] === 'account.webhook') {
      return deliveredAt[0] === 'null' && deliveredAt[1] === null ? 'source_outbox' : null;
    }
    return status[1] !== 'delivered' ? 'source_outbox' : null;
  }
  if (datasetId === 'pii.pii_identity_operations') {
    const row = parsed(rowJson);
    const kind = row.operation_kind;
    const state = row.state;
    if (
      kind?.[0] !== 'text' ||
      ![
        'identifier_challenge',
        'identifier_replacement',
        'external_unlink',
        'guest_upgrade',
      ].includes(kind[1] ?? '') ||
      state?.[0] !== 'text' ||
      !state[1]
    )
      throw new Error('backup_phase8_restore_hold_invalid');
    if (kind[1] === 'identifier_challenge') {
      const consumedAt = row.consumed_at;
      if (!consumedAt || consumedAt.length !== 2)
        throw new Error('backup_phase8_restore_hold_invalid');
      return consumedAt[0] === 'null' && consumedAt[1] === null
        ? 'source_authentication_challenge'
        : null;
    }
    if (kind[1] === 'external_unlink') {
      return ['pending', 'directory_pending', 'blocked'].includes(state[1])
        ? 'source_identity_workflow'
        : null;
    }
    if (kind[1] === 'guest_upgrade') {
      return ['awaiting_proof', 'verified', 'committing'].includes(state[1])
        ? 'source_authentication_workflow'
        : null;
    }
    return [
      'directory_pending',
      'authoritative_switch_pending',
      'authoritative_switched',
      'revocation_pending',
      'blocked_forward_repair',
    ].includes(state[1])
      ? 'source_identity_workflow'
      : null;
  }
  if (datasetId === 'pii.pii_erasure_tombstones') {
    const row = parsed(rowJson);
    const kind = row.erasure_kind;
    if (
      kind?.[0] !== 'text' ||
      !['anonymization_map', 'tombstone', 'account_marker', 'guest_marker'].includes(kind[1] ?? '')
    )
      throw new Error('backup_phase8_restore_hold_invalid');
    if (kind[1] !== 'guest_marker') return null;
    const state = row.erasure_state;
    if (state?.[0] !== 'text' || !['erasing', 'deleted'].includes(state[1] ?? ''))
      throw new Error('backup_phase8_restore_hold_invalid');
    return state[1] === 'erasing' ? 'source_guest_erasure' : null;
  }
  if (datasetId === 'core.idempotency_records') {
    const row = parsed(rowJson);
    const id = row.id;
    const method = row.method;
    const scope = row.scope;
    const status = row.status;
    if (
      id?.[0] !== 'text' ||
      !id[1] ||
      method?.[0] !== 'text' ||
      !method[1] ||
      scope?.[0] !== 'text' ||
      !scope[1] ||
      status?.[0] !== 'text' ||
      !status[1]
    )
      throw new Error('backup_phase8_restore_hold_invalid');
    if (
      scope[1] === 'client_history' ||
      id[1].startsWith(IDENTITY_MAPPING_CLIENT_HISTORY_RECEIPT_PREFIX) ||
      method[1] === IDENTITY_MAPPING_CLIENT_HISTORY_RECEIPT_METHOD
    )
      return 'source_mapping_history_receipt';
    if (scope[1] === 'statement_consent' && status[1] === 'executing')
      return 'source_consent_operation';
    return null;
  }
  const rule = PHASE8_RESTORE_HOLD_RULES[datasetId];
  if (!rule) return null;
  if ('all' in rule) return rule.reason;
  const value = parsed(rowJson)[rule.column];
  if (!value || value.length !== 2) throw new Error('backup_phase8_restore_hold_invalid');
  if ('holdWhenNull' in rule) return value[0] === 'null' && value[1] === null ? rule.reason : null;
  if (value[0] !== 'text' || value[1] === null)
    throw new Error('backup_phase8_restore_hold_invalid');
  return rule.holdValues.includes(value[1]) ? rule.reason : null;
}

/** Canonical source primary key retained with the encrypted held row. */
export function phase8RestoreHoldRecordId(schema: CaptureSchema, rowJson: string): string {
  const row = parsed(rowJson);
  const values = schema.primaryKey.map((column) => {
    const value = row[column];
    if (!value || value[0] === 'null' || value[1] === null)
      throw new Error('backup_phase8_restore_hold_invalid');
    return value;
  });
  const encoded = JSON.stringify(values);
  if (!values.length || encoded.length > 4096)
    throw new Error('backup_phase8_restore_hold_invalid');
  return encoded;
}
