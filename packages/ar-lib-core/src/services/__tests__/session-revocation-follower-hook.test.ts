import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  emit: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../vc/end-user-credential-events', () => ({
  emitEndUserCredentialLifecycleEvent: mocks.emit,
}));
vi.mock('../../utils/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({ error: mocks.error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
  };
});

import { createEnvAccountAuthStateFollower } from '../session-revocation-store';

const event = {
  tenantId: 't1',
  userId: 'u1',
  lifecycleState: 'suspended',
  versionMs: 5,
  operationId: 'op-1',
  outcome: 'taken',
} as const;

describe('the env follower lifecycle hook', () => {
  beforeEach(() => vi.clearAllMocks());

  it('queues nothing for a resume', async () => {
    await createEnvAccountAuthStateFollower({} as never).onLifecycleCommitted?.({
      ...event,
      lifecycleState: 'active',
    });
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('logs an enqueue failure at error level with ids only, and still throws it', async () => {
    mocks.emit.mockRejectedValue(new Error('metadata_unavailable'));
    await expect(
      createEnvAccountAuthStateFollower({} as never).onLifecycleCommitted?.(event)
    ).rejects.toThrow('metadata_unavailable');
    expect(mocks.error).toHaveBeenCalledTimes(1);
    expect(mocks.error.mock.calls[0][1]).toEqual({
      tenantId: 't1',
      userId: 'u1',
      lifecycle: 'suspended',
      operationId: 'op-1',
      error: 'metadata_unavailable',
    });
  });
});
