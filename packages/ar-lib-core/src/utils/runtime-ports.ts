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
 * The code of `RefreshFamilyOutcomeUnknownError`: a refresh family store failed after a write of
 * the operation may already have been applied, and could not read back whether it was.
 */
export const REFRESH_FAMILY_OUTCOME_UNAVAILABLE = 'refresh_family_outcome_unavailable';

/**
 * A refresh family store failure after which the family may or may not have changed. Still a store
 * failure (callers that only tell a store failure from a refusal treat it as one), but a caller
 * whose request spends what it presents (a rotation) must not invite the client to present it
 * again: once the change was applied, the old token is a replay.
 */
export class RefreshFamilyOutcomeUnknownError extends RuntimePortUnavailableError {
  constructor() {
    super('refresh_family_outcome');
    this.name = 'RefreshFamilyOutcomeUnknownError';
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

/** Whether a refresh token store is available: the Cloudflare binding or the refresh port. */
export function hasRefreshStore(
  env: Pick<Env, 'REFRESH_TOKEN_ROTATOR'> & Partial<Pick<Env, 'AUTH_RUNTIME_PORTS'>>
): boolean {
  return Boolean(env.REFRESH_TOKEN_ROTATOR) || Boolean(env.AUTH_RUNTIME_PORTS?.refreshTokens);
}

/**
 * Whether a grant that would get a refresh token gets one here. A runtime with ports issues them
 * only with its refresh port: a refresh token nothing records could neither be rotated nor
 * revoked. Without ports the answer is always yes, as it always was.
 */
export function issuesRefreshTokens(
  env: Pick<Env, 'REFRESH_TOKEN_ROTATOR' | 'AUTH_RUNTIME_PORTS'>
): boolean {
  return !env.AUTH_RUNTIME_PORTS || hasRefreshStore(env);
}
