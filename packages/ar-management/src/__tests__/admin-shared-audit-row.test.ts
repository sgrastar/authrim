// writeAdminAuditRowOrThrow: the AWS admin Env (ADMIN_SETTINGS_AUDIT_CO_COMMIT=enabled) commits the
// record with its receipt in one batch, with no Control call; every other Env keeps the log store
// write (createAuditLog), and a malformed flag is refused before anything is written.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({
  createAuditLog: vi.fn(),
  commitAuditLogWithReceipt: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    requireAdminDatabaseAdapter: () => ({ getType: () => 'postgres' }),
    AdminAuditLogRepository: class {
      createAuditLog = mocks.createAuditLog;
      commitAuditLogWithReceipt = mocks.commitAuditLogWithReceipt;
    },
  };
});

import { writeAdminAuditLog, writeAdminAuditRowOrThrow } from '../admin-shared';
import {
  ADMIN_AUDIT_DELIVERY_WAIT_MS,
  AdminAuditDeliveryTimeoutError,
  adminAuditRequestWait,
} from '../admin-audit-wait';
import { runAuditedAdminMutation } from '../admin-audited-mutation';

const row = {
  id: 'audit-1',
  tenant_id: 'default',
  user_id: 'admin-1',
  action: 'user.created',
  resource: 'user',
  resource_id: 'user-1',
  ip_address: null,
  user_agent: null,
  created_at: 1,
} as unknown as Parameters<typeof writeAdminAuditRowOrThrow>[1];

beforeEach(() => {
  mocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  mocks.commitAuditLogWithReceipt.mockReset().mockResolvedValue('audit-1');
});

describe('writeAdminAuditRowOrThrow', () => {
  it('writes through the log store when the flag is absent (Cloudflare)', async () => {
    await expect(writeAdminAuditRowOrThrow({} as Env, row)).resolves.toBe('audit-1');
    expect(mocks.createAuditLog).toHaveBeenCalledWith(row);
    expect(mocks.commitAuditLogWithReceipt).not.toHaveBeenCalled();
  });

  it('commits the record with its receipt, and no log store write, when the flag is enabled', async () => {
    const env = { ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled' } as unknown as Env;
    await expect(writeAdminAuditRowOrThrow(env, row)).resolves.toBe('audit-1');
    expect(mocks.commitAuditLogWithReceipt).toHaveBeenCalledWith(row);
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it('throws a failed receipt commit, never swallowing it', async () => {
    mocks.commitAuditLogWithReceipt.mockRejectedValue(new Error('batch failed'));
    const env = { ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled' } as unknown as Env;
    await expect(writeAdminAuditRowOrThrow(env, row)).rejects.toThrow('batch failed');
  });

  it('refuses any other flag value before writing', async () => {
    for (const value of ['disabled', '', 'ENABLED', 'true']) {
      const env = { ADMIN_SETTINGS_AUDIT_CO_COMMIT: value } as unknown as Env;
      await expect(writeAdminAuditRowOrThrow(env, row)).rejects.toThrow(
        'settings_audit_co_commit_invalid'
      );
    }
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
    expect(mocks.commitAuditLogWithReceipt).not.toHaveBeenCalled();
  });
});

// The log store write is a chain of calls with no time limit of their own. A request stops
// waiting for it, so an unanswered call cannot hold the response of a change already saved.
describe('writeAdminAuditRowOrThrow with a request wait', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers as before when the write finishes in time, and leaves no timer', async () => {
    const keepAlive = vi.fn();
    await expect(
      writeAdminAuditRowOrThrow({} as Env, row, { timeoutMs: 1_000, keepAlive })
    ).resolves.toBe('audit-1');
    expect(keepAlive).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("throws the write's own failure when it fails in time", async () => {
    mocks.createAuditLog.mockRejectedValue(new Error('store refused'));
    const keepAlive = vi.fn();
    await expect(
      writeAdminAuditRowOrThrow({} as Env, row, { timeoutMs: 1_000, keepAlive })
    ).rejects.toThrow('store refused');
    expect(keepAlive).not.toHaveBeenCalled();
  });

  it('stops waiting at the limit and keeps the unfinished write alive', async () => {
    let finish!: () => void;
    mocks.createAuditLog.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const keepAlive = vi.fn();
    const result = writeAdminAuditRowOrThrow({} as Env, row, { timeoutMs: 1_000, keepAlive });
    const settled = expect(result).rejects.toBeInstanceOf(AdminAuditDeliveryTimeoutError);
    await vi.advanceTimersByTimeAsync(999);
    expect(keepAlive).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await settled;
    expect(keepAlive).toHaveBeenCalledTimes(1);
    finish();
    await expect(keepAlive.mock.calls[0][0]).resolves.toBeUndefined();
  });

  it('a write that fails after the limit does not reject what is kept alive', async () => {
    let fail!: (error: Error) => void;
    mocks.createAuditLog.mockReturnValue(new Promise<void>((_, reject) => (fail = reject)));
    const keepAlive = vi.fn();
    const result = writeAdminAuditRowOrThrow({} as Env, row, { timeoutMs: 1_000, keepAlive });
    const settled = expect(result).rejects.toBeInstanceOf(AdminAuditDeliveryTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    await settled;
    fail(new Error('late failure'));
    await expect(keepAlive.mock.calls[0][0]).resolves.toBeUndefined();
  });

  it('waits without limit when no wait is given (background work)', async () => {
    let finish!: () => void;
    mocks.createAuditLog.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    let done = false;
    const result = writeAdminAuditRowOrThrow({} as Env, row).then((id) => {
      done = true;
      return id;
    });
    await vi.advanceTimersByTimeAsync(ADMIN_AUDIT_DELIVERY_WAIT_MS * 10);
    expect(done).toBe(false);
    finish();
    await expect(result).resolves.toBe('audit-1');
  });

  it('never bounds the co-committed record: it is one transaction', async () => {
    let finish!: (id: string) => void;
    mocks.commitAuditLogWithReceipt.mockReturnValue(
      new Promise<string>((resolve) => (finish = resolve))
    );
    const env = { ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled' } as unknown as Env;
    const keepAlive = vi.fn();
    const result = writeAdminAuditRowOrThrow(env, row, { timeoutMs: 1_000, keepAlive });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(keepAlive).not.toHaveBeenCalled();
    finish('audit-1');
    await expect(result).resolves.toBe('audit-1');
  });
});

describe('adminAuditRequestWait', () => {
  it("uses the request's waitUntil and the standard limit", () => {
    const waitUntil = vi.fn();
    const wait = adminAuditRequestWait({ executionCtx: { waitUntil } });
    expect(wait.timeoutMs).toBe(ADMIN_AUDIT_DELIVERY_WAIT_MS);
    const write = Promise.resolve();
    wait.keepAlive?.(write);
    expect(waitUntil).toHaveBeenCalledWith(write);
  });

  it('still bounds the wait when the request has no execution context', () => {
    const c = {
      get executionCtx(): never {
        throw new Error('This context has no ExecutionContext');
      },
    };
    const wait = adminAuditRequestWait(c);
    expect(wait.timeoutMs).toBe(ADMIN_AUDIT_DELIVERY_WAIT_MS);
    expect(wait.keepAlive).toBeUndefined();
  });
});

function requestContext(waitUntil: (write: Promise<unknown>) => void) {
  const values = new Map<string, unknown>([['tenantId', 'default']]);
  return {
    env: {},
    executionCtx: { waitUntil },
    req: { header: () => undefined, path: '/api/admin/x', method: 'POST' },
    get: (key: string) => values.get(key),
    set: (key: string, value: unknown) => values.set(key, value),
  };
}
const input = {
  action: 'admin.second_factor.added',
  resourceType: 'admin_second_factor',
  resourceId: 'factor-1',
  result: 'success' as const,
};

describe('a log store write that never answers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.createAuditLog.mockReturnValue(new Promise<void>(() => undefined));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writeAdminAuditLog keeps waiting: its callers act on the answer', async () => {
    const waitUntil = vi.fn();
    let answered = false;
    void writeAdminAuditLog(requestContext(waitUntil) as never, input).then(
      () => (answered = true)
    );
    await vi.advanceTimersByTimeAsync(ADMIN_AUDIT_DELIVERY_WAIT_MS * 10);
    expect(answered).toBe(false);
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('runAuditedAdminMutation answers the saved change at the limit and keeps the write alive', async () => {
    const waitUntil = vi.fn();
    const change = vi.fn().mockResolvedValue({ value: 'saved', audit: input });
    const result = runAuditedAdminMutation(
      requestContext(waitUntil) as never,
      { getType: () => 'd1' } as never,
      change
    );
    await vi.advanceTimersByTimeAsync(ADMIN_AUDIT_DELIVERY_WAIT_MS);
    await expect(result).resolves.toBe('saved');
    expect(change).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it("runAuditedAdminMutation leaves a caller's own writer unbounded", async () => {
    const waitUntil = vi.fn();
    let answered = false;
    void runAuditedAdminMutation(
      requestContext(waitUntil) as never,
      { getType: () => 'd1' } as never,
      () => Promise.resolve({ value: 'saved', audit: input }),
      { writeAfter: () => new Promise(() => undefined) }
    ).then(() => (answered = true));
    await vi.advanceTimersByTimeAsync(ADMIN_AUDIT_DELIVERY_WAIT_MS * 10);
    expect(answered).toBe(false);
  });
});
