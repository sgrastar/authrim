import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  IN_PROCESS_DIRECTORY_MIN_REMAINING_MS,
  createInProcessAccountDirectory,
  runWithinAccountDirectoryDeadline,
} from '../account-directory-service';

const RESULT = { status: 201 as const, accountId: 'account:a', operationId: 'operation-a' };

describe('the in-process account directory deadline', () => {
  afterEach(() => vi.useRealTimers());

  it('does not start with less than the minimum left', async () => {
    const work = vi.fn(async () => RESULT);
    await expect(
      runWithinAccountDirectoryDeadline(work, {
        deadlineMs: 10_000 + IN_PROCESS_DIRECTORY_MIN_REMAINING_MS - 1,
        nowMs: () => 10_000,
      })
    ).rejects.toThrow('account_directory_publish_deadline');
    expect(work).not.toHaveBeenCalled();
  });

  it('answers the work when it ends in time', async () => {
    await expect(
      runWithinAccountDirectoryDeadline(async () => RESULT, {
        deadlineMs: 30_000,
        nowMs: () => 10_000,
      })
    ).resolves.toEqual(RESULT);
  });

  it('stops waiting at the deadline and leaves the work running', async () => {
    vi.useFakeTimers();
    let finish: (value: typeof RESULT) => void = () => undefined;
    const running = new Promise<typeof RESULT>((resolve) => {
      finish = resolve;
    });
    const answer = runWithinAccountDirectoryDeadline(() => running, {
      deadlineMs: 20_000,
      nowMs: () => 0,
    });
    const settled = expect(answer).rejects.toThrow('account_directory_publish_deadline');
    await vi.advanceTimersByTimeAsync(20_000);
    await settled;
    finish(RESULT);
    await expect(running).resolves.toEqual(RESULT);
  });

  it('keeps a late failure of an abandoned run from going unhandled', async () => {
    vi.useFakeTimers();
    let fail: (error: Error) => void = () => undefined;
    const answer = runWithinAccountDirectoryDeadline(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
      { deadlineMs: 5_000, nowMs: () => 0 }
    );
    const settled = expect(answer).rejects.toThrow('account_directory_publish_deadline');
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;
    fail(new Error('late'));
    await vi.advanceTimersByTimeAsync(0);
  });

  it('bounds publish and remove of a binding past its deadline without running them', async () => {
    const byBindingRef = vi.fn();
    const binding = createInProcessAccountDirectory(
      { resolver: { byBindingRef } as never, env: {} as Env },
      { deadlineMs: 1_000, nowMs: () => 0 }
    );
    await expect(binding.publishAccountDirectory({} as never)).rejects.toThrow(
      'account_directory_publish_deadline'
    );
    await expect(binding.removeAccountDirectory!({} as never)).rejects.toThrow(
      'account_directory_publish_deadline'
    );
    expect(byBindingRef).not.toHaveBeenCalled();
  });
});
