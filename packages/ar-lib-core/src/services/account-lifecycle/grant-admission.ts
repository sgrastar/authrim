/**
 * Grant admission: whether a grant (code, family, token, derived session source) with a given
 * bound may still be used for an account. The order is the session gate's (gate-reader.ts):
 *
 * 1. authentication state: deny on its lifecycle, on D13 (`'none'` once an epoch exists), or when
 *    `bound <= revokedAfterMs`; the epoch comes from the authentication-state authority;
 * 2. Core: its lifecycle and publication state only; deny unless active;
 * 3. authentication state again, with the same predicate, so an allowing read from before a
 *    suspension is never paired with a Core read from after the reactivation that followed it.
 *
 * The gate only decides: it never hydrates or settles the authentication state (an absent state is
 * initialized by a separate step before admission; an uninitialized state has no epoch). Core or
 * the authentication state unreadable: `unavailable` (503).
 */
import type { AccountAuthenticationSnapshot } from '../../durable-objects/SessionRevocationStore';
import type { Env } from '../../types/env';
import { resolveAccountCoreForLifecycleGate } from '../runtime-data-context';
import { readAccountAuthenticationState } from '../session-revocation-store';
import {
  admitByAccountLifecycle,
  createCoreAccountLifecycleGateReader,
  isAccountLifecycleUnavailable,
  type AccountLifecycleGateReader,
} from './gate-reader';

/** `'none'`: a pre-A0 refresh family whose original bound cannot be reconstructed (D13). */
export type GrantBoundInput = number | 'none';

export type GrantAdmission =
  | { outcome: 'allow'; revokedAfterMs: number | null }
  | {
      outcome: 'deny';
      reason: 'grant_revoked' | 'account_not_active' | 'grant_bound_malformed';
    }
  | { outcome: 'unavailable'; source: 'authentication_state' | 'core' };

export interface GrantAdmissionDeps {
  readAuthenticationState?: (
    tenantId: string,
    userId: string
  ) => Promise<Pick<AccountAuthenticationSnapshot, 'revokedAfterMs' | 'lifecycle'>>;
  gate?: AccountLifecycleGateReader;
}

class AuthStateUnavailable extends Error {}

function authDenial(
  state: Pick<AccountAuthenticationSnapshot, 'revokedAfterMs' | 'lifecycle'>,
  bound: GrantBoundInput
): 'grant_revoked' | 'account_not_active' | null {
  // As the session gate: an uninitialized state (lifecycle null) leaves the decision to Core.
  if (state.lifecycle !== null && state.lifecycle !== 'active') return 'account_not_active';
  const epoch = state.revokedAfterMs;
  if (epoch === null) return null;
  if (bound === 'none') return 'grant_revoked';
  return bound <= epoch ? 'grant_revoked' : null;
}

export async function admitGrant(
  env: Env,
  input: { tenantId: string; userId: string; boundAtMs: GrantBoundInput },
  deps: GrantAdmissionDeps = {}
): Promise<GrantAdmission> {
  const { tenantId, userId, boundAtMs } = input;
  if (
    boundAtMs !== 'none' &&
    (typeof boundAtMs !== 'number' || !Number.isSafeInteger(boundAtMs) || boundAtMs < 1)
  ) {
    return { outcome: 'deny', reason: 'grant_bound_malformed' };
  }
  const readState =
    deps.readAuthenticationState ??
    ((t: string, u: string) => readAccountAuthenticationState(env, t, u));
  const gate =
    deps.gate ??
    createCoreAccountLifecycleGateReader({
      resolveCore: (t, accountId) =>
        resolveAccountCoreForLifecycleGate(env, { tenantId: t, accountId }),
    });

  let denial: 'grant_revoked' | 'account_not_active' | null = null;
  let lastEpoch: number | null = null;
  const authDenies = async (): Promise<boolean> => {
    let state: Pick<AccountAuthenticationSnapshot, 'revokedAfterMs' | 'lifecycle'>;
    try {
      state = await readState(tenantId, userId);
    } catch (error) {
      throw new AuthStateUnavailable('authentication_state_unavailable', { cause: error });
    }
    denial = authDenial(state, boundAtMs);
    lastEpoch = state.revokedAfterMs;
    return denial !== null;
  };

  let verdict: 'allow' | 'deny_auth' | 'deny_core';
  try {
    verdict = await admitByAccountLifecycle({ gate, tenantId, userId, authDenies });
  } catch (error) {
    if (error instanceof AuthStateUnavailable) {
      return { outcome: 'unavailable', source: 'authentication_state' };
    }
    if (isAccountLifecycleUnavailable(error)) return { outcome: 'unavailable', source: 'core' };
    throw error;
  }
  if (verdict === 'allow') return { outcome: 'allow', revokedAfterMs: lastEpoch };
  if (verdict === 'deny_core') return { outcome: 'deny', reason: 'account_not_active' };
  return { outcome: 'deny', reason: denial ?? 'grant_revoked' };
}
