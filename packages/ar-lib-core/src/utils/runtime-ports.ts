/**
 * Named runtime ports: a missing port is a named refusal, never a silent skip.
 */

import type { Env } from '../types/env';

const PORT_NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** A port a code path needs is not provided by this runtime. */
export class RuntimePortUnavailableError extends Error {
  readonly code: `${string}_unavailable`;

  constructor(name: string) {
    const code = `${name}_unavailable` as const;
    super(code);
    this.name = 'RuntimePortUnavailableError';
    this.code = code;
  }
}

/**
 * The port, or a named refusal `<name>_unavailable`. The name must be a lower-case identifier
 * (a programming error otherwise, thrown as a plain TypeError).
 */
export function requirePort<T>(port: T | undefined | null, name: string): T {
  if (!PORT_NAME.test(name)) {
    throw new TypeError(`Invalid runtime port name: ${name}`);
  }
  if (port === undefined || port === null) {
    throw new RuntimePortUnavailableError(name);
  }
  return port;
}

/** Whether a session store is available: the Cloudflare binding or the sessions port. */
export function hasSessionStore(env: Pick<Env, 'SESSION_STORE' | 'AUTH_RUNTIME_PORTS'>): boolean {
  return Boolean(env.SESSION_STORE) || Boolean(env.AUTH_RUNTIME_PORTS?.sessions);
}

/** Whether a refresh token store is available: the Cloudflare binding. */
export function hasRefreshStore(env: Pick<Env, 'REFRESH_TOKEN_ROTATOR'>): boolean {
  // A later runtime adds its own refresh port member here.
  return Boolean(env.REFRESH_TOKEN_ROTATOR);
}
