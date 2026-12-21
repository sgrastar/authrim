import type { Context, MiddlewareHandler } from 'hono';
import type { Env } from '../types/env';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALWAYS_ALLOWED_PATHS = new Set(['/api/admin/logout']);

/**
 * How long a write waits for Control to answer the rollout-state question. Control is reached
 * over a service binding and the call has no timeout of its own; while it does not answer,
 * every POST/PUT/DELETE under /api/admin would wait with it (reads pass). The wait is bounded so a
 * slow Control turns the write into a 503 with Retry-After, which the console can retry.
 */
export const RELEASE_ROLLOUT_STATUS_TIMEOUT_MS = 5_000;

class ReleaseRolloutStatusTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Release rollout status was not answered within ${timeoutMs} ms`);
    this.name = 'ReleaseRolloutStatusTimeoutError';
  }
}

async function readRolloutStatusWithin<T>(read: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReleaseRolloutStatusTimeoutError(timeoutMs)), timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([read(), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ReleaseRolloutMutationFenceOptions {
  statusTimeoutMs?: number;
  shouldBypassBeforeStatusCheck?: (
    c: Context<{ Bindings: Env }, string>
  ) => boolean | Promise<boolean>;
  shouldAllowDuringReadOnlyRollout?: (
    c: Context<{ Bindings: Env }, string>
  ) => boolean | Promise<boolean>;
}

export function createReleaseRolloutMutationFenceMiddleware(
  options: ReleaseRolloutMutationFenceOptions = {}
): MiddlewareHandler<{
  Bindings: Env;
}> {
  const statusTimeoutMs = options.statusTimeoutMs ?? RELEASE_ROLLOUT_STATUS_TIMEOUT_MS;
  return async (c, next) => {
    const typedContext = c as Context<{ Bindings: Env }, string>;
    if (
      SAFE_METHODS.has(c.req.method) ||
      ALWAYS_ALLOWED_PATHS.has(c.req.path) ||
      (options.shouldBypassBeforeStatusCheck &&
        (await options.shouldBypassBeforeStatusCheck(typedContext)))
    ) {
      return next();
    }

    const control = c.env.CONTROL;
    if (!control?.getReleaseMigrationRolloutStatus) {
      c.header('Cache-Control', 'no-store');
      c.header('Retry-After', '5');
      return c.json(
        {
          error: 'CONTROL_PLANE_RELEASE_ROLLOUT_UNAVAILABLE',
          message: 'Release rollout state could not be verified. Administrative writes are paused.',
        },
        503
      );
    }

    let status;
    try {
      // Called as a method on the binding: an RPC stub's method must not be taken off the stub.
      const rolloutControl = control as Required<
        Pick<NonNullable<Env['CONTROL']>, 'getReleaseMigrationRolloutStatus'>
      >;
      status = await readRolloutStatusWithin(
        () => rolloutControl.getReleaseMigrationRolloutStatus(),
        statusTimeoutMs
      );
    } catch {
      c.header('Cache-Control', 'no-store');
      c.header('Retry-After', '5');
      return c.json(
        {
          error: 'CONTROL_PLANE_RELEASE_ROLLOUT_UNAVAILABLE',
          message: 'Release rollout state could not be verified. Administrative writes are paused.',
        },
        503
      );
    }

    if (status.adminMutationMode !== 'read_only') return next();
    if (
      options.shouldAllowDuringReadOnlyRollout &&
      (await options.shouldAllowDuringReadOnlyRollout(typedContext))
    ) {
      return next();
    }

    c.header('Cache-Control', 'no-store');
    c.header('Retry-After', '5');
    return c.json(
      {
        error: 'ADMIN_MUTATION_PAUSED_FOR_RELEASE',
        message:
          'This operation is temporarily unavailable while the release update is in progress.',
        operationId: status.operationId,
        targetVersion: status.targetVersion,
        phase: status.phase,
      },
      409
    );
  };
}

export function releaseRolloutMutationFenceMiddleware(
  options: { statusTimeoutMs?: number } = {}
): MiddlewareHandler<{
  Bindings: Env;
}> {
  return createReleaseRolloutMutationFenceMiddleware(options);
}
