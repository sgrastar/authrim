/**
 * Tier-1 session derivation (PR A0, §4.8–§4.9): a session made from a proof artifact or from a
 * source session carries its source's bound exactly (`derived`), and its creator verifies the
 * SessionStore response. A store that predates the contract ignores the bound argument and
 * registers at its own clock, so a response without `boundContract: 'v1'`, or with a different
 * bound, is withdrawn (`invalidateSessionRpc`) and answered 503; nothing may be published from it.
 */
import {
  SESSION_BOUND_CONTRACT,
  SESSION_BOUND_REFUSED,
  type CreatedSession,
  type SessionBoundInput,
  type SessionData,
} from '../../durable-objects/SessionStore';
import { createLogger } from '../../utils/logger';
import { isAccountAuthenticationDeniedError } from '../session-revocation-store';

const log = createLogger().module('DERIVED-SESSION');

export interface DerivedSessionStore {
  createSessionRpc(
    sessionId: string,
    userId: string,
    ttl: number,
    data: SessionData | undefined,
    tenantId: string,
    bound?: SessionBoundInput
  ): Promise<unknown>;
  invalidateSessionRpc(sessionId: string): Promise<unknown>;
}

export type DerivedSessionOutcome =
  | { outcome: 'created'; session: CreatedSession }
  | { outcome: 'refused'; reason: 'grant_revoked' | 'account_not_active' }
  | { outcome: 'unavailable'; reason: 'session_bound_contract_unsupported' };

export async function createDerivedSession(
  store: DerivedSessionStore,
  input: {
    sessionId: string;
    userId: string;
    ttlSeconds: number;
    data: SessionData | undefined;
    tenantId: string;
    boundAtMs: number;
    source: 'artifact' | 'session';
  }
): Promise<DerivedSessionOutcome> {
  const bound: SessionBoundInput = {
    kind: 'derived',
    boundAtMs: input.boundAtMs,
    source: input.source,
  };
  let created: unknown;
  try {
    created = await store.createSessionRpc(
      input.sessionId,
      input.userId,
      input.ttlSeconds,
      input.data,
      input.tenantId,
      bound
    );
  } catch (error) {
    if (error instanceof Error && error.message === SESSION_BOUND_REFUSED) {
      return { outcome: 'refused', reason: 'grant_revoked' };
    }
    if (isAccountAuthenticationDeniedError(error)) {
      return { outcome: 'refused', reason: 'account_not_active' };
    }
    throw error;
  }
  const session = created as Partial<CreatedSession> | null;
  if (
    session?.boundContract === SESSION_BOUND_CONTRACT &&
    session.revocationBoundAtMs === input.boundAtMs
  ) {
    return { outcome: 'created', session: session as CreatedSession };
  }
  log.warn('Session store did not prove the bound contract; withdrawing the session', {
    metric: 'session_bound_contract_unsupported',
  });
  try {
    await store.invalidateSessionRpc(input.sessionId);
  } catch (error) {
    log.warn('Failed to withdraw a session created without the bound contract', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { outcome: 'unavailable', reason: 'session_bound_contract_unsupported' };
}
