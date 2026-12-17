/**
 * Grant bounds at code producers (PR A0, §4.7).
 *
 * - Tier 1 (passkey Direct Auth): `reserveGrantBound`, called only in the request that verified
 *   the proof. The authentication-state authority reserves `max(provenAtMs, revokedAfterMs + 1)`
 *   and raises its watermark to it, refusing unless the account is active. When the deployed
 *   object lacks the method (capability rule, §3.9), the proof instant is admitted against the
 *   epoch read now and carried clamped (`clampBound`), since it is clock-derived.
 * - Tier 2 (e-mail Direct Auth, bridge): `tier2CodeBound`, the read-only epoch-relative decision
 *   as a code-store input; a failed read stores the code `tier2_unbounded`, as before A0.
 */
import type { StoreCodeBoundInput } from '../../durable-objects/authorization-code-authority';
import type { Env } from '../../types/env';
import { classifyDoCallFailure, provesDoCapability } from '../../utils/do-capability';
import { createLogger } from '../../utils/logger';
import {
  getSessionRevocationStore,
  isAccountAuthenticationDeniedError,
} from '../session-revocation-store';
import { admitGrant, type GrantAdmissionDeps } from './grant-admission';
import { clampBound } from './mint-bound';
import { tier2BoundMs, type Tier2BoundDeps } from './tier2-bound';

const log = createLogger().module('PRODUCER-BOUND');

export type GrantBoundReservation =
  | { outcome: 'bound'; boundAtMs: number; source: 'reserved' | 'proof_clamped' }
  | { outcome: 'deny'; reason: 'grant_revoked' | 'account_not_active' | 'grant_bound_malformed' }
  | { outcome: 'unavailable' };

interface ReserveCapableStore {
  reserveGrantBoundRpc?: (
    tenantId: string,
    userId: string,
    accountId: string,
    provenAtMs: number
  ) => Promise<unknown>;
}

class ReservationUnsupported extends Error {}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export async function reserveGrantBound(
  env: Env,
  input: { tenantId: string; userId: string; provenAtMs: number },
  deps: { admission?: GrantAdmissionDeps } = {}
): Promise<GrantBoundReservation> {
  const { tenantId, userId, provenAtMs } = input;
  if (!isPositiveSafeInteger(provenAtMs)) {
    return { outcome: 'deny', reason: 'grant_bound_malformed' };
  }
  let response: unknown;
  try {
    const store = getSessionRevocationStore(
      env,
      tenantId,
      userId
    ) as unknown as ReserveCapableStore;
    // A runtime port without the method (another cloud's store) is unsupported, as an old object.
    if (typeof store.reserveGrantBoundRpc !== 'function') throw new ReservationUnsupported();
    response = await store.reserveGrantBoundRpc(tenantId, userId, `account:${userId}`, provenAtMs);
  } catch (error) {
    if (isAccountAuthenticationDeniedError(error)) {
      return { outcome: 'deny', reason: 'account_not_active' };
    }
    if (!(error instanceof ReservationUnsupported) && classifyDoCallFailure(error) === 'failure') {
      log.warn('Grant bound reservation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { outcome: 'unavailable' };
    }
    response = undefined;
  }
  if (response !== undefined) {
    if (
      provesDoCapability(response, 'v', 1) &&
      isPositiveSafeInteger((response as { boundAtMs?: unknown }).boundAtMs)
    ) {
      return {
        outcome: 'bound',
        boundAtMs: (response as { boundAtMs: number }).boundAtMs,
        source: 'reserved',
      };
    }
    // A response without its version is code that predates the method: unsupported.
    if (provesDoCapability(response, 'v', 1)) return { outcome: 'unavailable' };
  }
  log.info('Grant bound reservation unsupported; clamping the proof instant', {
    metric: 'grant_bound_reservation_unsupported',
  });
  const admission = await admitGrant(
    env,
    { tenantId, userId, boundAtMs: provenAtMs },
    deps.admission
  );
  if (admission.outcome === 'unavailable') return { outcome: 'unavailable' };
  if (admission.outcome === 'deny') return { outcome: 'deny', reason: admission.reason };
  return {
    outcome: 'bound',
    boundAtMs: clampBound(provenAtMs, admission.revokedAfterMs),
    source: 'proof_clamped',
  };
}

/** The Tier-2 decision as a code-store bound: `tier2_unbounded` when the epoch read fails. */
export async function tier2CodeBound(
  env: Pick<Env, 'SESSION_REVOCATION_STORE' | 'AUTH_RUNTIME_PORTS'>,
  input: { tenantId: string; userId: string },
  deps: Tier2BoundDeps = {}
): Promise<StoreCodeBoundInput> {
  const decision = await tier2BoundMs(env, input, deps);
  return decision.kind === 'bound'
    ? { kind: 'bound', ms: decision.ms }
    : { kind: 'tier2_unbounded' };
}
