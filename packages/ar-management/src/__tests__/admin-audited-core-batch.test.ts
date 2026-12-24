// One Core batch and its audit record, with the directory audit switch unset and enabled. The
// protocol behind the enabled switch is replaced here; it runs end to end in ar-runtime-aws
// admin-fresh-http.flows-screens.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({ audit: vi.fn(), audited: vi.fn() }));

vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: mocks.audit }));
vi.mock('../admin-directory-audited-mutation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../admin-directory-audited-mutation')>()),
  runAdminDirectoryAuditedWrite: mocks.audited,
}));

import { runAuditedCoreBatch } from '../admin-audited-core-batch';
import type { AdminDirectoryWriteInput } from '../admin-directory-audited-mutation';

const statements: PreparedStatement[] = [
  { sql: 'UPDATE screens SET version = 2 WHERE id = ?', params: ['s'], expectedRowsAffected: 1 },
];
const marker: PreparedStatement = { sql: 'INSERT INTO idempotency_records', params: [] };

const batch = vi.fn();
const core = { batch } as unknown as DatabaseAdapter;
const input = {
  action: 'screen.updated' as const,
  resourceId: 'screen-1',
  core,
  statements,
  metadata: { version: 2 },
};
const context = (value?: string) =>
  ({ env: value === undefined ? {} : { ADMIN_DIRECTORY_AUDIT_CO_COMMIT: value } }) as never;

beforeEach(() => {
  vi.resetAllMocks();
  batch.mockResolvedValue([]);
});

describe('with the directory audit switch unset', () => {
  it('runs the batch without a marker, then records the audit', async () => {
    const c = context();
    await expect(runAuditedCoreBatch(c, input)).resolves.toEqual({ applied: true });
    expect(batch).toHaveBeenCalledWith(statements);
    expect(mocks.audit).toHaveBeenCalledWith(c, {
      action: 'screen.updated',
      resourceType: 'screen',
      resourceId: 'screen-1',
      metadata: { version: 2 },
    });
    expect(batch.mock.invocationCallOrder[0]).toBeLessThan(mocks.audit.mock.invocationCallOrder[0]);
    expect(mocks.audited).not.toHaveBeenCalled();
  });

  it('answers not applied, with no audit, when a row count does not hold', async () => {
    batch.mockRejectedValue(new Error('database_batch_rows_affected_mismatch'));
    await expect(runAuditedCoreBatch(context(), input)).resolves.toEqual({ applied: false });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('rethrows any other batch failure, with no audit', async () => {
    const failure = new Error('UNIQUE constraint failed: screens.screen_key');
    batch.mockRejectedValue(failure);
    await expect(runAuditedCoreBatch(context(), input)).rejects.toBe(failure);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('fails when the audit cannot be recorded', async () => {
    mocks.audit.mockRejectedValue(new Error('admin_audit_write_failed'));
    await expect(runAuditedCoreBatch(context(), input)).rejects.toThrow('admin_audit_write_failed');
  });
});

describe('with the directory audit switch enabled', () => {
  const runChange = () => {
    const results: Array<{ value: unknown; applied: boolean; metadata?: unknown }> = [];
    mocks.audited.mockImplementation(async (_c, write: AdminDirectoryWriteInput<boolean>) => {
      const result = await write.change(() => ({ id: 'marker', statement: marker }));
      results.push(result);
      return result.value;
    });
    return results;
  };

  it('commits the marker in the same batch and leaves the record to the protocol', async () => {
    const results = runChange();
    const c = context('enabled');
    await expect(runAuditedCoreBatch(c, input)).resolves.toEqual({ applied: true });
    expect(mocks.audited).toHaveBeenCalledWith(
      c,
      expect.objectContaining({
        action: 'screen.updated',
        resourceId: 'screen-1',
        core,
        intentMetadata: { version: 2 },
      })
    );
    expect(batch).toHaveBeenCalledWith([...statements, marker]);
    expect(results).toEqual([{ value: true, applied: true, metadata: { version: 2 } }]);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('answers not applied when a row count does not hold', async () => {
    const results = runChange();
    batch.mockRejectedValue(new Error('database_batch_rows_affected_mismatch'));
    await expect(runAuditedCoreBatch(context('enabled'), input)).resolves.toEqual({
      applied: false,
    });
    expect(results).toMatchObject([{ applied: false }]);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
