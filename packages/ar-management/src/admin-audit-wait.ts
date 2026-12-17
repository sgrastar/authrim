/**
 * The bound on how long a request waits for an admin audit record that is written after its
 * change. Its own module, so the two writers that use it (admin-shared.ts, the record of an admin
 * operation; admin-audited-mutation.ts, the record after an audited change) share one rule.
 */
import { createLogger } from '@authrim/ar-lib-core';

/**
 * How long a request waits for its admin audit record to reach the log store.
 *
 * On Cloudflare the record is written after the change, through the log store writer: a chain of
 * calls to other Workers, the Admin database, object storage and a queue, none of which carries
 * its own time limit. One of them not answering used to hold the HTTP response for as long as the
 * client stayed connected, although the change was already saved. An ordinary write takes a few
 * seconds; past this limit the request stops waiting.
 */
export const ADMIN_AUDIT_DELIVERY_WAIT_MS = 10_000;

/** The request stopped waiting for the record. The write itself was not cancelled by this. */
export class AdminAuditDeliveryTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Admin audit record was not stored within ${timeoutMs} ms`);
    this.name = 'AdminAuditDeliveryTimeoutError';
  }
}

/** A request's bound on the wait for its audit record. Background work passes none. */
export interface AdminAuditDeliveryWait {
  timeoutMs?: number;
  /**
   * Keeps the unfinished write running after the response (the request's `waitUntil`). The log
   * store's own retry finishes a record whose intent row was written if this window ends too.
   */
  keepAlive?: (write: Promise<unknown>) => void;
}

/** The wait every request-bound audit write uses. */
export function adminAuditRequestWait(c: {
  executionCtx: { waitUntil(promise: Promise<unknown>): void };
}): AdminAuditDeliveryWait {
  let keepAlive: AdminAuditDeliveryWait['keepAlive'];
  try {
    // Hono throws on this getter when the request has no execution context (unit tests).
    const ctx = c.executionCtx;
    if (ctx) keepAlive = (write) => ctx.waitUntil(write);
  } catch {
    keepAlive = undefined;
  }
  return { timeoutMs: ADMIN_AUDIT_DELIVERY_WAIT_MS, ...(keepAlive ? { keepAlive } : {}) };
}

/**
 * Waits for a started audit write up to the request's limit. Past it, throws
 * `AdminAuditDeliveryTimeoutError` and hands the unfinished write to `keepAlive`; its later
 * failure is only logged. A write that settles in time answers or throws as itself.
 */
export async function waitForAdminAuditWrite<T>(
  write: Promise<T>,
  wait: AdminAuditDeliveryWait,
  action: string
): Promise<T> {
  const timeoutMs = wait.timeoutMs ?? ADMIN_AUDIT_DELIVERY_WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AdminAuditDeliveryTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([write, expiry]);
  } catch (error) {
    if (error instanceof AdminAuditDeliveryTimeoutError) {
      const rest = write.then(
        () => undefined,
        (failure: unknown) => {
          createLogger()
            .module('ADMIN')
            .error(
              'Admin audit record failed after the request stopped waiting',
              { action },
              failure as Error
            );
        }
      );
      wait.keepAlive?.(rest);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
