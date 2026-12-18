/**
 * Grant-bound plumbing of the authorization code and refresh grants (PR A0, §3.4-§3.7, §4.1):
 * the code authority mode, its versioned registration and settlement, and the bound decisions a
 * code or a refresh family admits and mints with.
 *
 * A method a deployed Durable Object lacks is "unsupported" (legacy behaviour); any other error is
 * a failure (503). Neither counts as success, and nothing is cached across requests.
 */
import {
  admitGrant,
  clampBound,
  classifyDoCallFailure,
  grantBoundMs,
  parseStoredCodeBound,
  provesDoCapability,
  isNonAccountFamilyOwner,
  refreshFamilyRpcByJti,
  tier2BoundMs,
  type ClampLegacyFamilyBoundResponse,
  type Env,
  type GrantBoundInput,
  type MintBoundDecision,
  type RegisterIssuedTokensV2Request,
} from '@authrim/ar-lib-core';

/** The access-token bound of an admitted D13 family: refused by a consumer once any epoch exists. */
export const D13_FLOOR_BOUND_MS = 1;

type RpcCall = { ok: true; value: unknown } | { ok: false; kind: 'unsupported' | 'failure' };

/**
 * Calls `stub[name](...args)` through the stub. A method is never taken off a stub as a value: on
 * a Durable Object stub every property is remote-callable, so `.bind` / `.call` on one would invoke
 * a remote method of that name. Unsupported is decided from the call's own failure (workerd's
 * "does not implement the method"); every other error is a failure. Only a plain object (a runtime
 * port, or a test double of an old object) can lack the member at all: that is unsupported too.
 */
async function callRpc(stub: unknown, name: string, args: unknown[]): Promise<RpcCall> {
  const target = stub as Record<string, (...a: unknown[]) => Promise<unknown>> | null | undefined;
  if (target === null || target === undefined || typeof target[name] !== 'function') {
    return { ok: false, kind: 'unsupported' };
  }
  try {
    return { ok: true, value: await target[name](...args) };
  } catch (error) {
    return { ok: false, kind: classifyDoCallFailure(error) };
  }
}

// ---------------------------------------------------------------------------
// Authorization code authority
// ---------------------------------------------------------------------------

export type CodeAuthorityMode = 'authority' | 'legacy' | 'unavailable';

/** `authorityInfoRpc` proving `{authorityVersion:1}` → authority; unsupported → legacy. */
export async function readCodeAuthorityMode(store: unknown): Promise<CodeAuthorityMode> {
  const info = await callRpc(store, 'authorityInfoRpc', []);
  if (!info.ok) return info.kind === 'unsupported' ? 'legacy' : 'unavailable';
  return provesDoCapability(info.value, 'authorityVersion', 1) ? 'authority' : 'legacy';
}

/** `settleRpc` of a replayed code; anything but a versioned answer is `unavailable` (503). */
export async function settleCode(
  store: unknown,
  input: { tenantId: string; code: string }
): Promise<'settled' | 'pending' | 'unavailable'> {
  const settle = await callRpc(store, 'settleRpc', [input]);
  if (!settle.ok || !provesDoCapability(settle.value, 'v', 1)) return 'unavailable';
  const result = (settle.value as { result?: unknown }).result;
  return result === 'settled' || result === 'pending' ? result : 'unavailable';
}

/**
 * Registration of the minted JTIs. Authority mode: `registerIssuedTokensV2Rpc` (a failure is
 * `unavailable`; unsupported falls back to the old RPC). The old RPC answers `false` for a replay;
 * its error is `failed` (the legacy 500).
 */
export async function registerCodeTokens(
  store: unknown,
  mode: 'authority' | 'legacy',
  input: RegisterIssuedTokensV2Request
): Promise<'registered' | 'replayed' | 'invalid' | 'unavailable' | 'failed'> {
  if (mode === 'authority') {
    const v2 = await callRpc(store, 'registerIssuedTokensV2Rpc', [input]);
    if (!v2.ok && v2.kind === 'failure') return 'unavailable';
    if (v2.ok && provesDoCapability(v2.value, 'v', 1)) {
      const result = (v2.value as { result?: unknown }).result;
      return result === 'registered' || result === 'replayed' || result === 'invalid'
        ? result
        : 'unavailable';
    }
    // Unsupported (method missing or an unversioned answer): the old RPC below.
  }
  const legacy = await callRpc(store, 'registerIssuedTokensRpc', [
    input.code,
    input.accessTokenJti,
    input.refresh?.jti,
  ]);
  if (!legacy.ok) return 'failed';
  return legacy.value === false ? 'replayed' : 'registered';
}

/**
 * Hands an issuance that will not be returned to the code store (`abandonIssuedTokensRpc`): its
 * access JTI and refresh family become obligations the store's alarm settles. `held` only when the
 * versioned answer accounts for every presented token as pending or already settled; an old store
 * (unsupported), a failure, or any other answer is `not_held`. A plain registration is never
 * proof: it records tokens without an obligation.
 */
export async function handOffCodeObligations(
  store: unknown,
  input: RegisterIssuedTokensV2Request
): Promise<'held' | 'not_held'> {
  const abandoned = await callRpc(store, 'abandonIssuedTokensRpc', [input]);
  if (!abandoned.ok || !provesDoCapability(abandoned.value, 'v', 1)) return 'not_held';
  const { result, pending, settled } = abandoned.value as {
    result?: unknown;
    pending?: unknown;
    settled?: unknown;
  };
  const expected = input.refresh ? 2 : 1;
  return result === 'held' &&
    typeof pending === 'number' &&
    typeof settled === 'number' &&
    Number.isSafeInteger(pending) &&
    Number.isSafeInteger(settled) &&
    pending >= 0 &&
    settled >= 0 &&
    pending + settled === expected
    ? 'held'
    : 'not_held';
}

// ---------------------------------------------------------------------------
// Exact family revocation
// ---------------------------------------------------------------------------

/**
 * Revokes exactly one refresh family, never another the user holds on the same rotator: while
 * `current` (last JTI and version) is its current token (`revokeFamilyIfCurrentRpc`), else, on a
 * rotator without that method, by the family's first JTI (`revokeFamilyIfFirstJtiRpc`, which
 * pre-A0 rotators have too). Without a first JTI an old rotator is left alone (`skipped`): there
 * is no exact form, and a by-user revocation could end a family issued since. Failures throw.
 */
export async function revokeExactRefreshFamily(
  env: Env,
  input: {
    tenantId: string;
    clientId: string;
    userId: string;
    /** Any JWT ID of the family (it locates the rotator instance). */
    locatorJti: string;
    current?: { lastJti: string; version: number };
    firstJti?: string;
    reason: string;
  }
): Promise<'revoked' | 'not_current' | 'absent' | 'skipped'> {
  // Inside this async function a store that cannot be located rejects like any other failure.
  const stub = refreshFamilyRpcByJti(env, input.clientId, input.locatorJti, input.tenantId);
  if (input.current) {
    const ifCurrent = await callRpc(stub, 'revokeFamilyIfCurrentRpc', [
      input.userId,
      input.current.lastJti,
      input.current.version,
      input.reason,
    ]);
    if (!ifCurrent.ok && ifCurrent.kind === 'failure') {
      throw new Error('refresh_token_family_revocation_failed');
    }
    if (ifCurrent.ok && provesDoCapability(ifCurrent.value, 'v', 1)) {
      const outcome = (ifCurrent.value as { outcome?: unknown }).outcome;
      if (outcome === 'revoked' || outcome === 'not_current' || outcome === 'absent') {
        return outcome;
      }
      throw new Error('refresh_token_family_revocation_invalid_response');
    }
  }
  if (input.firstJti === undefined) return 'skipped';
  const byFirstJti = await callRpc(stub, 'revokeFamilyIfFirstJtiRpc', [
    input.userId,
    input.firstJti,
    input.reason,
  ]);
  if (!byFirstJti.ok) throw new Error('refresh_token_family_revocation_failed');
  return byFirstJti.value === true ? 'revoked' : 'absent';
}

// ---------------------------------------------------------------------------
// Bound decisions
// ---------------------------------------------------------------------------

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * What a consumed code is admitted and minted with: its stored bound, Tier 2 for an unbounded
 * code, nothing for a non-account code, else (a pre-A0 code, or a store that echoes nothing) the
 * conservative clock-derived fallback: the raw `authTime` (s → ms), else `createdAt`, clamped
 * after its admission.
 */
export type CodeBoundPlan =
  | { kind: 'admit'; boundMs: number; clamp: boolean }
  | { kind: 'tier2' }
  | { kind: 'non_account' }
  | { kind: 'missing' };

export function codeBoundPlan(consumed: {
  bound?: unknown;
  authTime?: unknown;
  createdAt?: unknown;
}): CodeBoundPlan {
  const stored = parseStoredCodeBound(consumed.bound);
  if (stored?.kind === 'bound') return { kind: 'admit', boundMs: stored.ms, clamp: false };
  if (stored?.kind === 'unbounded') {
    return stored.source === 'non_account' ? { kind: 'non_account' } : { kind: 'tier2' };
  }
  if (isPositiveSafeInteger(consumed.authTime) && Number.isSafeInteger(consumed.authTime * 1000)) {
    return { kind: 'admit', boundMs: consumed.authTime * 1000, clamp: true };
  }
  if (isPositiveSafeInteger(consumed.createdAt)) {
    return { kind: 'admit', boundMs: consumed.createdAt, clamp: true };
  }
  return { kind: 'missing' };
}

/**
 * The Tier-2 decision of a grant that starts a refresh family (device, CIBA, Native SSO): an
 * admin agent family owner is not an account, so it gets no bound and no epoch read (the
 * rotator refuses a bound on such a family). Never throws: a failed read is `unmarked`.
 */
export async function tier2FamilyGrantDecision(
  env: Env,
  subject: { tenantId: string; userId: string }
): Promise<MintBoundDecision> {
  if (isNonAccountFamilyOwner(subject.userId)) return { kind: 'none_non_account' };
  return tier2BoundMs(env, subject);
}

/**
 * What a first-party token used as a token-exchange subject or actor is admitted with (§4.1 (b),
 * §4.5): a marked token's own bound, as it is; an unmarked one's conservative clock-derived bound,
 * `iat*1000` (for an ID token `min(auth_time, iat)*1000`), clamped after its admission. A marked
 * token without a valid bound, or an unmarked one without a valid `iat`, is `missing` (refused as
 * `grant_bound_malformed`). Only for a token whose signature has been verified.
 */
export function sourceTokenBoundPlan(
  header: object,
  payload: Record<string, unknown>,
  options: { idToken: boolean }
): Extract<CodeBoundPlan, { kind: 'admit' | 'missing' }> {
  const marked = grantBoundMs(header, payload);
  if (marked === 'malformed') return { kind: 'missing' };
  if (marked !== 'unmarked') return { kind: 'admit', boundMs: marked, clamp: false };
  const iat = payload.iat;
  if (!isPositiveSafeInteger(iat) || !Number.isSafeInteger(iat * 1000)) return { kind: 'missing' };
  let seconds = iat;
  const authTime = payload.auth_time;
  if (options.idToken && isPositiveSafeInteger(authTime) && authTime < iat) seconds = authTime;
  return { kind: 'admit', boundMs: seconds * 1000, clamp: true };
}

/**
 * What a token-exchange source (subject or actor) resolved to: a tenant account, an externally
 * asserted subject that is not and never was one, or nothing that names an account.
 */
export type ExchangeSource =
  | { kind: 'account'; userId: string }
  | { kind: 'external_never_account'; userId: string }
  | { kind: 'none' };

/**
 * The admission of a token-exchange source (§4.5), the same for subject and actor. An account is
 * admitted against its epoch (recheck before publication). An external never-account source has
 * no epoch: a marked bound is carried as it is, an unmarked one is clamped to the Tier-2 bound
 * (unmarked when that cannot be read); a malformed one is refused.
 */
export async function admitExchangeSource(
  env: Env,
  tenantId: string,
  source: ExchangeSource,
  plan: () => ReturnType<typeof sourceTokenBoundPlan>
): Promise<BoundAdmission> {
  if (source.kind === 'none') {
    return { outcome: 'allow', decision: { kind: 'none_non_account' }, recheck: null };
  }
  const subject = { tenantId, userId: source.userId };
  if (source.kind === 'account') return admitCodeBound(env, subject, plan());
  const planned = plan();
  if (planned.kind === 'missing') return { outcome: 'deny', reason: 'grant_bound_malformed' };
  if (!planned.clamp) {
    return { outcome: 'allow', decision: { kind: 'bound', ms: planned.boundMs }, recheck: null };
  }
  const tier2 = await tier2BoundMs(env, subject);
  return {
    outcome: 'allow',
    decision:
      tier2.kind === 'bound'
        ? { kind: 'bound', ms: Math.min(planned.boundMs, tier2.ms) }
        : { kind: 'unmarked' },
    recheck: null,
  };
}

/** A refresh family's bound as `getRefreshToken` exposes it (§3.7 fixtures). */
export type FamilyBoundPlan =
  | { kind: 'bound'; ms: number }
  | { kind: 'tier2' }
  | { kind: 'non_account' }
  | { kind: 'legacy_created_at'; createdAt: number }
  | { kind: 'd13' }
  | { kind: 'malformed' };

export function familyBoundPlan(family: {
  family_bound_source?: unknown;
  family_revocation_bound_at_ms?: unknown;
  family_created_at?: unknown;
}): FamilyBoundPlan {
  const ms = family.family_revocation_bound_at_ms;
  const source = family.family_bound_source;
  if (ms === 'malformed') return { kind: 'malformed' };
  if (source === 'non_account') return { kind: 'non_account' };
  if (source === 'store_unbounded') return { kind: 'tier2' };
  if (source !== undefined)
    return isPositiveSafeInteger(ms) ? { kind: 'bound', ms } : { kind: 'malformed' };
  if (ms !== undefined && ms !== 'none') return { kind: 'malformed' };
  return isPositiveSafeInteger(family.family_created_at)
    ? { kind: 'legacy_created_at', createdAt: family.family_created_at }
    : { kind: 'd13' };
}

export type BoundAdmission =
  | {
      outcome: 'allow';
      decision: MintBoundDecision;
      /** What the recheck before publication admits again (`null`: no recheck). */
      recheck: GrantBoundInput | null;
      /** A pre-A0 family: the `E_admit + 1` its clamp is persisted with. */
      legacyClampMs?: number;
    }
  | { outcome: 'deny'; reason: 'grant_revoked' | 'account_not_active' | 'grant_bound_malformed' }
  | { outcome: 'unavailable' };

interface Subject {
  tenantId: string;
  userId: string;
}

async function admitBound(
  env: Env,
  subject: Subject,
  bound: GrantBoundInput,
  mint: (revokedAfterMs: number | null) => number
): Promise<BoundAdmission> {
  const admission = await admitGrant(env, { ...subject, boundAtMs: bound });
  if (admission.outcome === 'deny') return { outcome: 'deny', reason: admission.reason };
  if (admission.outcome === 'unavailable') return { outcome: 'unavailable' };
  const ms = mint(admission.revokedAfterMs);
  return {
    outcome: 'allow',
    decision: { kind: 'bound', ms },
    recheck: bound === 'none' ? 'none' : ms,
  };
}

export async function admitCodeBound(
  env: Env,
  subject: Subject,
  plan: CodeBoundPlan
): Promise<BoundAdmission> {
  switch (plan.kind) {
    case 'admit':
      return admitBound(env, subject, plan.boundMs, (epoch) =>
        plan.clamp ? clampBound(plan.boundMs, epoch) : plan.boundMs
      );
    case 'tier2':
      return { outcome: 'allow', decision: await tier2BoundMs(env, subject), recheck: null };
    case 'non_account':
      return { outcome: 'allow', decision: { kind: 'none_non_account' }, recheck: null };
    case 'missing':
      return { outcome: 'deny', reason: 'grant_bound_malformed' };
  }
}

export async function admitFamilyBound(
  env: Env,
  subject: Subject,
  plan: FamilyBoundPlan
): Promise<BoundAdmission> {
  switch (plan.kind) {
    case 'bound':
      return admitBound(env, subject, plan.ms, () => plan.ms);
    case 'tier2':
      // `store_unbounded`: not admitted against the epoch; each refresh is a Tier-2 mint.
      return { outcome: 'allow', decision: await tier2BoundMs(env, subject), recheck: null };
    case 'non_account':
      return { outcome: 'allow', decision: { kind: 'none_non_account' }, recheck: null };
    case 'd13':
      // `'none'` never reaches the signer: an admitted D13 family mints with the floor.
      return admitBound(env, subject, 'none', () => D13_FLOOR_BOUND_MS);
    case 'legacy_created_at': {
      let clampMs: number | undefined;
      const admitted = await admitBound(env, subject, plan.createdAt, (epoch) => {
        clampMs = (epoch ?? 0) + 1;
        return clampBound(plan.createdAt, epoch);
      });
      return admitted.outcome === 'allow' ? { ...admitted, legacyClampMs: clampMs } : admitted;
    }
    case 'malformed':
      return { outcome: 'deny', reason: 'grant_bound_malformed' };
  }
}

/** The recheck before publication: the same admission again. */
export async function recheckBound(
  env: Env,
  subject: Subject,
  bound: GrantBoundInput | null
): Promise<'allow' | 'deny' | 'unavailable'> {
  if (bound === null) return 'allow';
  return (await admitGrant(env, { ...subject, boundAtMs: bound })).outcome;
}

/**
 * Persists a pre-A0 family's clamp (`min(created_at, E_admit + 1)`, `legacy_clamped`) while the
 * presented token is its current one. `unsupported`: an old rotator (nothing persisted).
 */
export async function persistLegacyFamilyClamp(
  env: Env,
  input: {
    tenantId: string;
    clientId: string;
    userId: string;
    lastJti: string;
    version: number;
    boundMs: number;
  }
): Promise<
  | { kind: 'clamped'; ms: number }
  | { kind: 'not_current' }
  | { kind: 'unsupported' }
  | { kind: 'unavailable' }
> {
  let stub: unknown;
  try {
    stub = refreshFamilyRpcByJti(env, input.clientId, input.lastJti, input.tenantId);
  } catch {
    return { kind: 'unavailable' };
  }
  const clamp = await callRpc(stub, 'clampLegacyFamilyBoundRpc', [
    {
      userId: input.userId,
      lastJti: input.lastJti,
      version: input.version,
      boundMs: input.boundMs,
    },
  ]);
  if (!clamp.ok)
    return clamp.kind === 'unsupported' ? { kind: 'unsupported' } : { kind: 'unavailable' };
  const response = clamp.value;
  if (!provesDoCapability(response, 'v', 1)) return { kind: 'unsupported' };
  const answer = response as ClampLegacyFamilyBoundResponse;
  if (
    (answer.outcome === 'clamped' || answer.outcome === 'already') &&
    isPositiveSafeInteger(answer.bound?.ms)
  ) {
    return { kind: 'clamped', ms: answer.bound.ms };
  }
  if (answer.outcome === 'not_current') return { kind: 'not_current' };
  return { kind: 'unavailable' };
}
