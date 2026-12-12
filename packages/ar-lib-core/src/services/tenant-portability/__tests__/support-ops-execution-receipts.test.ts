import { describe, expect, it } from 'vitest';
import { TENANT_DATASET_ROW_PARTITIONS } from '../dataset-registry';
import { parseTenantBackupSelection, tenantDatasetSelectionRule } from '../selection-contract';
import { phase8RestoreHoldReason } from '../phase8-restore-holds';

describe('source-only Support Ops execution evidence', () => {
  it('excludes account result receipts even when every portable category is selected', () => {
    const partition = TENANT_DATASET_ROW_PARTITIONS.find(
      ({ family, table }) => family === 'core' && table === 'support_operation_actions'
    );
    const receiptRule = partition?.values.find(({ value }) => value === 'account_receipt');
    expect(receiptRule?.kind).toBe('ephemeral');
    const selected = parseTenantBackupSelection({
      settings: true,
      users: true,
      admin: true,
      logs: { audit: true, other: true, sensitive: true, period: 'all' },
      artifacts: true,
    });
    expect(tenantDatasetSelectionRule('ephemeral', selected)).toEqual({
      action: 'excluded',
      reason: 'ephemeral',
    });
  });
  it('holds Admin workflows and running Core actions instead of replaying source work', () => {
    expect(
      phase8RestoreHoldReason('admin.admin_jobs', JSON.stringify({ id: ['text', 'source-job'] }))
    ).toBe('source_admin_workflow');
    expect(
      phase8RestoreHoldReason(
        'core.support_operation_actions.admin',
        JSON.stringify({ status: ['text', 'running'] })
      )
    ).toBe('source_support_operation');
    expect(
      phase8RestoreHoldReason(
        'core.support_operation_actions.admin',
        JSON.stringify({ status: ['text', 'completed'] })
      )
    ).toBeNull();
  });
});
