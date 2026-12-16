/**
 * The Tier-2 grant bound decision (paths whose provenance A0 leaves unchanged: device, CIBA,
 * Native SSO, external assertions, and the code DO and rotator for a caller that supplied none).
 *
 * The bound is epoch-relative, `(revokedAfterMs ?? 0) + 1`, with no clock term: it is above every
 * epoch existing at the read, so it is accepted until the next revoking transition, and every such
 * transition overtakes it (`nextRevocationEpoch` moves the epoch to at least prev + 2), whatever
 * the clocks. The read is read-only: it reserves, persists and refuses nothing. When it fails the
 * decision is `unmarked` and the token is minted as before A0; a clock value is never stamped.
 */
import type { AccountAuthenticationSnapshot } from '../../durable-objects/SessionRevocationStore';
import type { Env } from '../../types/env';
import { createLogger } from '../../utils/logger';
import { readAccountAuthenticationState } from '../session-revocation-store';

const log = createLogger().module('TIER2-BOUND');

export type Tier2BoundDecision = { kind: 'bound'; ms: number } | { kind: 'unmarked' };

export interface Tier2BoundDeps {
  /** The authentication-state authority (defaults to readAccountAuthenticationState). */
  readAuthenticationState?: (
    tenantId: string,
    userId: string
  ) => Promise<Pick<AccountAuthenticationSnapshot, 'revokedAfterMs'>>;
}

export async function tier2BoundMs(
  env: Pick<Env, 'SESSION_REVOCATION_STORE' | 'AUTH_RUNTIME_PORTS'>,
  input: { tenantId: string; userId: string },
  deps: Tier2BoundDeps = {}
): Promise<Tier2BoundDecision> {
  const read =
    deps.readAuthenticationState ??
    ((tenantId: string, userId: string) => readAccountAuthenticationState(env, tenantId, userId));
  let revokedAfterMs: unknown;
  try {
    // An uninitialized state has no epoch (null): the bound is then 1.
    ({ revokedAfterMs } = await read(input.tenantId, input.userId));
  } catch (error) {
    log.warn('Tier-2 bound read failed; minting unmarked', {
      metric: 'tier2_bound_read_failed',
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: 'unmarked' };
  }
  const epoch = revokedAfterMs ?? 0;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
    log.warn('Tier-2 bound read returned no usable epoch; minting unmarked', {
      metric: 'tier2_bound_read_failed',
    });
    return { kind: 'unmarked' };
  }
  const ms = epoch + 1;
  if (!Number.isSafeInteger(ms)) return { kind: 'unmarked' };
  return { kind: 'bound', ms };
}
