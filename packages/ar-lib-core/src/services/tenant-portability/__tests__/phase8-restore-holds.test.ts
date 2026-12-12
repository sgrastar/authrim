import { describe, expect, it } from 'vitest';
import {
  PHASE8_RESTORE_HOLD_RULES,
  phase8RestoreHoldReason,
  phase8RestoreHoldRecordId,
} from '../phase8-restore-holds.js';

const text = (value: string) => ['text', value] as const;
const nil = ['null', null] as const;

describe('Phase 8 restored work holds', () => {
  it('holds runnable and dead-letter work while leaving completed history restorable', () => {
    const row = (column: string, value: readonly [string, string | null]) =>
      JSON.stringify({ id: text('row-a'), tenant_id: text('tenant-a'), [column]: value });
    expect(
      phase8RestoreHoldReason(
        'core.core_event_outbox.users',
        JSON.stringify({
          id: text('row-a'),
          tenant_id: text('tenant-a'),
          outbox_kind: text('plugin_hook'),
          status: text('queued'),
        })
      )
    ).toBe('source_outbox');
    expect(
      phase8RestoreHoldReason(
        'core.core_event_outbox.users',
        JSON.stringify({
          id: text('row-a'),
          tenant_id: text('tenant-a'),
          outbox_kind: text('plugin_hook'),
          status: text('dead_letter'),
        })
      )
    ).toBe('source_outbox');
    expect(
      phase8RestoreHoldReason(
        'core.core_event_outbox.users',
        JSON.stringify({
          id: text('row-a'),
          tenant_id: text('tenant-a'),
          outbox_kind: text('plugin_hook'),
          status: text('succeeded'),
        })
      )
    ).toBeNull();
    expect(
      phase8RestoreHoldReason('core.notification_delivery_intents', row('state', text('delivered')))
    ).toBe('source_delivery');
    expect(
      phase8RestoreHoldReason(
        'pii.pii_event_outbox',
        JSON.stringify({
          id: text('row-a'),
          tenant_id: text('tenant-a'),
          topic: text('account.webhook'),
          status: text('pending'),
          delivered_at: nil,
        })
      )
    ).toBe('source_outbox');
    expect(
      phase8RestoreHoldReason(
        'pii.pii_event_outbox',
        JSON.stringify({
          id: text('row-a'),
          tenant_id: text('tenant-a'),
          topic: text('account.webhook'),
          status: text('delivered'),
          delivered_at: ['integer', '100'],
        })
      )
    ).toBeNull();
  });

  it('holds linked workflow families as a unit and preserves composite identities', () => {
    const row = JSON.stringify({
      id: text('exec-a'),
      version: ['integer', '2'],
      plan_kind: text('management_execution'),
      tenant_id: text('tenant-a'),
    });
    expect(phase8RestoreHoldReason('admin.agent_execution_plans', row)).toBe(
      'source_admin_workflow'
    );
    expect(
      phase8RestoreHoldRecordId(
        {
          table: 'agent_execution_plans',
          columns: ['id', 'version', 'plan_kind', 'tenant_id'],
          primaryKey: ['id', 'version'],
          uniqueKeys: [],
          tenantColumn: 'tenant_id',
        },
        row
      )
    ).toBe(JSON.stringify([text('exec-a'), ['integer', '2']]));
  });

  it('keeps a finite reviewed rule registry and rejects malformed discriminator fields', () => {
    expect(Object.keys(PHASE8_RESTORE_HOLD_RULES)).toHaveLength(22);
    expect(
      phase8RestoreHoldReason(
        'core.core_event_outbox.users',
        JSON.stringify({
          id: text('row-a'),
          outbox_kind: text('account_lifecycle'),
          status: text('pending'),
        })
      )
    ).toBe('source_outbox');
    expect(
      phase8RestoreHoldReason('admin.admin_invitations', JSON.stringify({ id: text('inv-a') }))
    ).toBe('source_invitation');
    expect(
      phase8RestoreHoldReason(
        'admin.identity_mapping_reviews.admin',
        JSON.stringify({ id: text('rv') })
      )
    ).toBe('source_approval_workflow');
    expect(() =>
      phase8RestoreHoldReason(
        'core.core_event_outbox.users',
        JSON.stringify({ id: text('row-a'), outbox_kind: text('plugin_hook') })
      )
    ).toThrow('backup_phase8_restore_hold_invalid');
  });

  it('never activates source Guest workflows or unfinished PII erasure on the target', () => {
    const lifecycle = (phase: string, finalized: readonly [string, string | null] = nil) =>
      JSON.stringify({ phase: text(phase), upgrade_finalized_at: finalized });
    for (const phase of ['upgrading', 'deleting', 'registered'])
      expect(phase8RestoreHoldReason('core.guest_accounts', lifecycle(phase))).toBe(
        'source_guest_workflow'
      );
    for (const phase of ['active', 'deleted'])
      expect(phase8RestoreHoldReason('core.guest_accounts', lifecycle(phase))).toBeNull();
    expect(
      phase8RestoreHoldReason('core.guest_accounts', lifecycle('registered', ['integer', '100']))
    ).toBeNull();
    expect(() =>
      phase8RestoreHoldReason('core.guest_accounts', lifecycle('registered', text('100')))
    ).toThrow('backup_phase8_restore_hold_invalid');
    expect(PHASE8_RESTORE_HOLD_RULES['core.guest_accounts']).toBeDefined();
    expect(
      phase8RestoreHoldReason(
        'pii.pii_erasure_tombstones',
        JSON.stringify({ erasure_kind: text('guest_marker'), erasure_state: text('erasing') })
      )
    ).toBe('source_guest_erasure');
    expect(
      phase8RestoreHoldReason(
        'pii.pii_erasure_tombstones',
        JSON.stringify({ erasure_kind: text('guest_marker'), erasure_state: text('deleted') })
      )
    ).toBeNull();
    expect(
      phase8RestoreHoldReason(
        'pii.pii_erasure_tombstones',
        JSON.stringify({ erasure_kind: text('anonymization_map'), erasure_state: nil })
      )
    ).toBeNull();
    expect(() =>
      phase8RestoreHoldReason(
        'pii.pii_erasure_tombstones',
        JSON.stringify({ erasure_kind: text('guest_marker'), erasure_state: text('active') })
      )
    ).toThrow('backup_phase8_restore_hold_invalid');
  });

  it('never restores internal source receipts or uncommitted mapping intents as live work', () => {
    for (const status of ['pending', 'aborted'])
      expect(
        phase8RestoreHoldReason(
          'admin.admin_config_history.settings',
          JSON.stringify({
            status: text(status),
          })
        )
      ).toBe('source_pending_mapping_history');
    expect(
      phase8RestoreHoldReason(
        'admin.admin_config_history.settings',
        JSON.stringify({
          status: text('committed'),
        })
      )
    ).toBeNull();
    expect(
      phase8RestoreHoldReason(
        'core.idempotency_records',
        JSON.stringify({
          id: text('__authrim_internal_identity_mapping_history_v1__:history-a'),
          scope: text('http'),
          method: text('PUT'),
          status: text('completed'),
        })
      )
    ).toBe('source_mapping_history_receipt');
    expect(
      phase8RestoreHoldReason(
        'core.idempotency_records',
        JSON.stringify({
          id: text('http-id'),
          scope: text('http'),
          method: text('INTERNAL_IDENTITY_MAPPING_HISTORY'),
          status: text('completed'),
        })
      )
    ).toBe('source_mapping_history_receipt');
    expect(
      phase8RestoreHoldReason(
        'core.idempotency_records',
        JSON.stringify({
          id: text('http-id'),
          scope: text('http'),
          method: text('PUT'),
          status: text('completed'),
        })
      )
    ).toBeNull();
  });
});
