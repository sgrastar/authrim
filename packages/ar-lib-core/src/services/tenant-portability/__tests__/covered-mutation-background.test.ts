import { describe, expect, it, vi } from 'vitest';
import {
  isTenantBackupMutationDeferred,
  runRequiredTenantBackupCoveredEffect,
  runTenantBackupCoveredEffect,
  TenantBackupMutationDeferredError,
  TenantBackupMutationUnavailableError,
  withTenantBackupBackgroundMutation,
  withTenantBackupMutationCoverage,
} from '../covered-mutation';

const ANY_ID = expect.any(String) as string;

function control(admitted: boolean | ((request: Record<string, unknown>) => unknown)) {
  const requests: Record<string, unknown>[] = [];
  const answer = async (request: Record<string, unknown>) => {
    requests.push(request);
    return typeof admitted === 'function' ? admitted(request) : { admitted };
  };
  return {
    requests,
    binding: {
      acquireTenantBackupMutationPermit: vi.fn(answer),
      completeTenantBackupMutationPermit: vi.fn(async () => {}),
      acquireEnvironmentBackupMutationPermit: vi.fn(answer),
      completeEnvironmentBackupMutationPermit: vi.fn(async () => {}),
      tenantBackupSnapshotBoundary: vi.fn(async () => 'other method'),
    },
  };
}

describe('background mutation marker', () => {
  it('asks for background permits only for marked work', async () => {
    const plain = control(true);
    const env = { TENANT_BACKUP_WRAPPING_KEY: 'enabled', CONTROL: plain.binding };
    await runTenantBackupCoveredEffect(env, { tenantId: 'tenant-a' }, async () => 'ok');
    await runTenantBackupCoveredEffect(
      withTenantBackupBackgroundMutation(env),
      { tenantId: 'tenant-a' },
      async () => 'ok'
    );
    await runTenantBackupCoveredEffect(
      withTenantBackupBackgroundMutation(env),
      { environment: true },
      async () => 'ok'
    );
    expect(plain.requests).toEqual([
      { tenantId: 'tenant-a', permitId: ANY_ID },
      { tenantId: 'tenant-a', permitId: ANY_ID, background: true },
      { permitId: ANY_ID, background: true },
    ]);
    // The input itself is never changed.
    expect(env.CONTROL).toBe(plain.binding);
  });

  it('reaches writers that build their own input from env.CONTROL', async () => {
    const plain = control(true);
    const marked = withTenantBackupBackgroundMutation({ CONTROL: plain.binding });
    // Same shape as the log writers: a fresh input that only carries CONTROL.
    await runTenantBackupCoveredEffect(
      { CONTROL: marked.CONTROL, TENANT_BACKUP_WRAPPING_KEY: 'required' },
      { tenantId: 'tenant-a' },
      async () => 'ok'
    );
    expect(plain.requests).toEqual([{ tenantId: 'tenant-a', permitId: ANY_ID, background: true }]);
    // Coverage and a second mark keep the same marked binding; other methods pass through.
    const covered = withTenantBackupMutationCoverage(marked, { tenantId: 'tenant-b' });
    expect(withTenantBackupBackgroundMutation(covered).CONTROL).toBe(marked.CONTROL);
    await expect(marked.CONTROL.tenantBackupSnapshotBoundary()).resolves.toBe('other method');
  });

  it('reports a refused background permit as deferred, and nothing runs', async () => {
    const refused = control(false);
    const run = vi.fn(async () => 'ok');
    const error = await runRequiredTenantBackupCoveredEffect(
      withTenantBackupBackgroundMutation({ CONTROL: refused.binding }),
      { tenantId: 'tenant-a' },
      run
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TenantBackupMutationDeferredError);
    // Code that reads only the unavailable error or its message behaves as before.
    expect(error).toBeInstanceOf(TenantBackupMutationUnavailableError);
    expect((error as Error).message).toBe('backup_mutation_unavailable');
    expect(isTenantBackupMutationDeferred(error)).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(refused.binding.acquireTenantBackupMutationPermit).toHaveBeenCalledTimes(1);
  });

  it('keeps an unmarked refusal an ordinary unavailable error', async () => {
    const refused = control(false);
    const error = await runRequiredTenantBackupCoveredEffect(
      { CONTROL: refused.binding },
      { environment: true },
      async () => 'ok'
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TenantBackupMutationUnavailableError);
    expect(isTenantBackupMutationDeferred(error)).toBe(false);
  });

  it('falls back to an ordinary permit on a Control that predates background permits', async () => {
    const old = control((request) => {
      if ('background' in request) throw new Error('invalid_backup_mutation_permit');
      return { admitted: true };
    });
    const run = vi.fn(async () => 'ok');
    await expect(
      runRequiredTenantBackupCoveredEffect(
        withTenantBackupBackgroundMutation({ CONTROL: old.binding }),
        { tenantId: 'tenant-a' },
        run
      )
    ).resolves.toBe('ok');
    expect(old.requests).toEqual([
      { tenantId: 'tenant-a', permitId: ANY_ID, background: true },
      { tenantId: 'tenant-a', permitId: old.requests[0].permitId },
    ]);
    expect(old.binding.completeTenantBackupMutationPermit).toHaveBeenCalledTimes(1);
  });

  it('does not report a lost reply as deferred', async () => {
    const lost = control(() => {
      throw new Error('reply lost');
    });
    const error = await runRequiredTenantBackupCoveredEffect(
      withTenantBackupBackgroundMutation({ CONTROL: lost.binding }),
      { tenantId: 'tenant-a' },
      async () => 'ok'
    ).catch((caught: unknown) => caught);
    expect(isTenantBackupMutationDeferred(error)).toBe(false);
    expect(lost.binding.acquireTenantBackupMutationPermit).toHaveBeenCalledTimes(2);
  });

  it('leaves an environment without CONTROL as it is', () => {
    const env = { OTHER: 1 };
    expect(withTenantBackupBackgroundMutation(env)).toBe(env);
  });
});
