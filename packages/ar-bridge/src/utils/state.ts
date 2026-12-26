/**
 * Auth State Management
 * Handles storage and retrieval of OAuth state for CSRF protection
 *
 * SECURITY:
 * - State is single-use (marked as consumed atomically)
 * - State expires after 10 minutes
 * - Uses cryptographically random state values
 */

import type { Env } from '@authrim/ar-lib-core';
import {
  type DatabaseAdapter,
  createLogger,
  isWebOrigin,
  resolveAuthCorePersistenceAdapterFromEnv,
} from '@authrim/ar-lib-core';
import type { ExternalIdpAuthState } from '../types';
import { databaseInteger } from './database-values';

const log = createLogger().module('EXTERNAL-IDP');

const STATE_TTL_SECONDS = 600; // 10 minutes

/**
 * The longest state a start gives out, all its parts together. The state is also the value of the
 * cookie that binds it to the browser, and browsers drop a cookie whose name and value exceed 4096
 * bytes: a longer one could never be answered. An answer relayed between hosts keeps up to this.
 */
export const MAX_AUTH_STATE_LENGTH = 3900;

/** Keep the RP's state in the opaque upstream state, which is stored and cookie-bound as a whole.
 * The random upstream prefix remains server-generated; no new database column is needed. */
function encodeStatePart(value: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
function decodeStatePart(value: string): string | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
    );
  } catch {
    return undefined;
  }
}
export function validRequestScope(scope: string): boolean {
  return (
    scope.length <= 2048 && /^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/.test(scope)
  );
}
/** Scope travels with the stored, cookie-bound upstream state, never an unbound callback input. */
export function withClientState(randomState: string, clientState?: string, scope?: string): string {
  if (clientState && clientState.length > 512) throw new Error('Client state is too long');
  if (scope !== undefined && !validRequestScope(scope)) throw new Error('Invalid RP scope');
  if (!clientState && scope === undefined) return randomState;
  return `${randomState}.${encodeStatePart(clientState ?? '')}${scope !== undefined ? `.${encodeStatePart(scope)}` : ''}`;
}
/** Separates the start's origin from the rest of the state; no other part contains it. */
const START_ORIGIN_MARK = '~';
/**
 * The state of a sign-in started on another host than the issuer's: `origin` is where that
 * browser's cookies are. Like the other parts it is stored and compared as a whole, so an origin
 * read from a state is one this server wrote only once a stored state is found equal to it.
 */
export function withStartOrigin(state: string, origin: string | null): string {
  return origin ? `${state}${START_ORIGIN_MARK}${encodeStatePart(origin)}` : state;
}
/** The origin `state` names, unproven until the state is found stored. */
export function startOriginOf(state: string): string | undefined {
  const parts = state.split(START_ORIGIN_MARK);
  if (parts.length !== 2) return undefined;
  const origin = decodeStatePart(parts[1]);
  return origin && isWebOrigin(origin) ? origin : undefined;
}
function clientPartsOf(state: string): string[] {
  return state.split(START_ORIGIN_MARK)[0].split('.');
}
export function clientStateOf(state: string): string | undefined {
  const parts = clientPartsOf(state);
  if (parts.length !== 2 && parts.length !== 3) return undefined;
  const value = decodeStatePart(parts[1]);
  return value && value.length <= 512 ? value : undefined;
}
export function requestScopeOf(state: string): string | undefined {
  const parts = clientPartsOf(state);
  if (parts.length !== 3) return undefined;
  const scope = decodeStatePart(parts[2]);
  return scope !== undefined && validRequestScope(scope) ? scope : undefined;
}

export async function getAuthStateCookieName(state: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(state));
  const suffix = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  return `authrim_external_state_${suffix}`;
}

export function matchesAuthStateCookie(state: string, cookieValue: string | undefined): boolean {
  if (!cookieValue || cookieValue.length !== state.length) return false;
  let difference = 0;
  for (let index = 0; index < state.length; index++) {
    difference |= state.charCodeAt(index) ^ cookieValue.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * Store auth state in D1
 */
export async function storeAuthState(
  env: Env,
  state: Omit<ExternalIdpAuthState, 'id' | 'createdAt'>
): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();

  const coreAdapter: DatabaseAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
    env,
    'bridge-auth-state:store',
    { tenantId: state.tenantId }
  );
  // The challenge column (core migration 008) is written only when there is one, so a state
  // without it is stored as before the column existed.
  const challengeColumn = state.flowChallengeId ? ', flow_challenge_id' : '';
  await coreAdapter.execute(
    `INSERT INTO external_idp_auth_states (
      id, tenant_id, client_id, provider_id, state, nonce, code_verifier, code_challenge, flow_id,
      redirect_uri, user_id, session_id, original_auth_request,
      max_age, acr_values, prompt, enable_sso, reauth_challenge_id, reauth_requested_at,
      invite_id, invite_reservation_id, attempt_interaction_id${challengeColumn}, expires_at,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${
      challengeColumn ? ', ?' : ''
    }, ?, ?)`,
    [
      id,
      state.tenantId,
      state.clientId || null,
      state.providerId,
      state.state,
      state.nonce || null,
      state.codeVerifier || null,
      state.codeChallenge || null,
      state.flowId || null,
      state.redirectUri,
      state.userId || null,
      state.sessionId || null,
      state.originalAuthRequest || null,
      state.maxAge ?? null,
      state.acrValues || null,
      state.prompt || null,
      state.enableSso !== false ? 1 : 0,
      state.reauthChallengeId || null,
      state.reauthRequestedAt ?? null,
      state.inviteId || null,
      state.inviteReservationId || null,
      state.attemptInteractionId || null,
      ...(challengeColumn ? [state.flowChallengeId] : []),
      state.expiresAt,
      now,
    ]
  );

  return id;
}

/** Attach a request object to an existing, unconsumed authorization state. */
export async function setAuthStateRequestObject(
  env: Env,
  tenantId: string,
  providerId: string,
  state: string,
  requestObject: string
): Promise<void> {
  const adapter = await resolveAuthCorePersistenceAdapterFromEnv(
    env,
    'bridge-auth-state:set-request-object',
    { tenantId }
  );
  const result = await adapter.execute(
    `UPDATE external_idp_auth_states
     SET original_auth_request = ?
     WHERE tenant_id = ? AND provider_id = ? AND state = ?
       AND expires_at > ? AND consumed_at IS NULL`,
    [requestObject, tenantId, providerId, state, Date.now()]
  );
  if (result.rowsAffected !== 1) {
    throw new Error('Unable to bind request object to authorization state');
  }
}

/** Read the request object without consuming the callback state. */
export async function getAuthStateRequestObject(
  env: Env,
  tenantId: string,
  providerId: string,
  state: string
): Promise<string | null> {
  const adapter = await resolveAuthCorePersistenceAdapterFromEnv(
    env,
    'bridge-auth-state:get-request-object',
    { tenantId }
  );
  const row = await adapter.queryOne<{ original_auth_request: string | null }>(
    `SELECT original_auth_request FROM external_idp_auth_states
     WHERE tenant_id = ? AND provider_id = ? AND state = ?
       AND expires_at > ? AND consumed_at IS NULL`,
    [tenantId, providerId, state, Date.now()]
  );
  return row?.original_auth_request ?? null;
}

/**
 * Database row type for auth state
 */
interface DbAuthState {
  id: string;
  tenant_id: string;
  client_id: string | null;
  provider_id: string;
  state: string;
  nonce: string | null;
  code_verifier: string | null;
  code_challenge: string | null;
  flow_id: string | null;
  redirect_uri: string;
  user_id: string | null;
  session_id: string | null;
  original_auth_request: string | null;
  max_age: number | null;
  acr_values: string | null;
  prompt: string | null;
  enable_sso: number | null;
  reauth_challenge_id?: string | null;
  reauth_requested_at?: number | null;
  invite_id?: string | null;
  invite_reservation_id?: string | null;
  attempt_interaction_id?: string | null;
  flow_challenge_id?: string | null;
  expires_at: number;
  created_at: number;
  consumed_at: number | null;
}

/**
 * Consume auth state atomically (single-use pattern)
 *
 * SECURITY: This implementation uses a two-phase approach to ensure atomicity:
 * 1. UPDATE sets consumed_at only if state is valid and not already consumed
 * 2. SELECT retrieves the state only if it was just consumed by this request
 *
 * This prevents race conditions where the same state could be used twice.
 *
 * @returns The auth state if valid and not already consumed, null otherwise
 */
/**
 * Whether `state` names a sign-in of `providerId` that is still waiting for its answer (stored,
 * unexpired, not consumed). Reads only: the state is consumed where the answer is handled.
 */
export async function isPendingAuthState(
  env: Env,
  tenantId: string,
  providerId: string,
  state: string
): Promise<boolean> {
  const coreAdapter: DatabaseAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
    env,
    'bridge-auth-state:peek',
    { tenantId }
  );
  const row = await coreAdapter.queryOne<{ found: number }>(
    `SELECT 1 AS found FROM external_idp_auth_states
     WHERE tenant_id = ? AND provider_id = ? AND state = ? AND expires_at > ? AND consumed_at IS NULL
     LIMIT 1`,
    [tenantId, providerId, state, Date.now()]
  );
  return row !== null && row !== undefined;
}

export async function consumeAuthState(
  env: Env,
  tenantId: string,
  state: string
): Promise<ExternalIdpAuthState | null> {
  const now = Date.now();

  const coreAdapter: DatabaseAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
    env,
    'bridge-auth-state:consume',
    { tenantId }
  );

  // Phase 1: Atomically mark as consumed using UPDATE with conditions
  // This only succeeds if state exists, not expired, and not already consumed
  const updateResult = await coreAdapter.execute(
    `UPDATE external_idp_auth_states
     SET consumed_at = ?
     WHERE tenant_id = ?
       AND state = ?
       AND expires_at > ?
       AND consumed_at IS NULL`,
    [now, tenantId, state, now]
  );

  // If no rows were updated, state is invalid, expired, or already consumed
  if (updateResult.rowsAffected === 0) {
    return null;
  }

  // Phase 2: Retrieve the state we just consumed
  // This is safe because we only reach here if we successfully marked it as consumed
  const result = await coreAdapter.queryOne<DbAuthState>(
    'SELECT * FROM external_idp_auth_states WHERE tenant_id = ? AND state = ? AND consumed_at = ?',
    [tenantId, state, now]
  );

  if (!result) {
    // This should not happen if Phase 1 succeeded, but handle defensively
    log.error('State consumption anomaly: UPDATE succeeded but SELECT failed');
    return null;
  }

  return mapDbToAuthState(result);
}

/**
 * Map database row to ExternalIdpAuthState
 */
function mapDbToAuthState(db: DbAuthState): ExternalIdpAuthState {
  return {
    id: db.id,
    tenantId: db.tenant_id,
    clientId: db.client_id || undefined,
    providerId: db.provider_id,
    state: db.state,
    nonce: db.nonce || undefined,
    codeVerifier: db.code_verifier || undefined,
    codeChallenge: db.code_challenge || undefined,
    flowId: db.flow_id || undefined,
    redirectUri: db.redirect_uri,
    userId: db.user_id || undefined,
    sessionId: db.session_id || undefined,
    originalAuthRequest: db.original_auth_request || undefined,
    maxAge: databaseInteger(db.max_age) ?? undefined,
    acrValues: db.acr_values || undefined,
    prompt: db.prompt || undefined,
    enableSso: databaseInteger(db.enable_sso) === 1,
    reauthChallengeId: db.reauth_challenge_id || undefined,
    reauthRequestedAt: databaseInteger(db.reauth_requested_at) ?? undefined,
    inviteId: db.invite_id || undefined,
    inviteReservationId: db.invite_reservation_id || undefined,
    attemptInteractionId: db.attempt_interaction_id || undefined,
    flowChallengeId: db.flow_challenge_id || undefined,
    expiresAt: databaseInteger(db.expires_at),
    createdAt: databaseInteger(db.created_at),
  };
}

/**
 * Clean up expired and consumed states (call periodically)
 *
 * Deletes states that are:
 * - Expired (older than STATE_TTL_SECONDS)
 * - Consumed (already used, keep for 1 hour for debugging then delete)
 *
 * @returns Number of deleted states
 */
export async function cleanupExpiredStates(env: Env): Promise<number> {
  const now = Date.now();
  const consumedRetentionMs = 3600000; // 1 hour

  const coreAdapter: DatabaseAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
    env,
    'bridge-auth-state:cleanup'
  );
  // Delete expired states and old consumed states
  const result = await coreAdapter.execute(
    `DELETE FROM external_idp_auth_states
     WHERE expires_at < ?
        OR (consumed_at IS NOT NULL AND consumed_at < ?)`,
    [now, now - consumedRetentionMs]
  );

  return result.rowsAffected;
}

/**
 * Get default state expiration time
 */
export function getStateExpiresAt(): number {
  return Date.now() + STATE_TTL_SECONDS * 1000;
}
