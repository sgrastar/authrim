/**
 * The decisions of the refresh family operations, as pure functions of the stored family, the
 * request and the database clock. They give the Cloudflare rotator's answers and errors; the one
 * difference is that a revoked family is kept (marked) for a while instead of deleted, and a token
 * that names a replaced family (`familyJti`) is refused without touching the current one.
 */
import {
  rotatedExpiry,
  type RotateTokenResponseV2,
} from '@authrim/ar-lib-core/durable-objects/RefreshTokenRotator';
import {
  classifyFamilyBound,
  type ClampLegacyFamilyBoundRequest,
  type ClampLegacyFamilyBoundResponse,
  type RevokeFamilyIfCurrentResponse,
  type SettleFamilyObligationResponse,
} from '@authrim/ar-lib-core/durable-objects/refresh-family-bound';
import type { RefreshFamilyRotateRequest } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type { FamilyChange, FamilyState } from './postgres-refresh-families-record';

export const FAMILY_NOT_FOUND = 'invalid_grant: Token family not found';
export const FAMILY_REPLACED = 'invalid_grant: Token family replaced';
export const FAMILY_REVOKED = 'invalid_grant: Refresh token has been revoked';
export const FAMILY_EXPIRED = 'invalid_grant: Refresh token expired';
export const THEFT_VERSION = 'invalid_grant: Token theft detected. Family revoked.';
export const THEFT_JTI = 'invalid_grant: Token theft detected (JTI mismatch). Family revoked.';
export const VERSION_MISMATCH = 'invalid_grant: Version mismatch';
export const SCOPE_NOT_ALLOWED = 'invalid_scope: Requested scope is not allowed';

/** A user key or JWT ID given to an operation: a non-empty, bounded string. */
export function isBoundedIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

export function isLive(state: FamilyState): boolean {
  return state.revokedAtMs === undefined;
}

function revoked(state: FamilyState, nowMs: number, reason: string): FamilyState {
  return { ...state, revokedAtMs: nowMs, revokedReason: reason.slice(0, 256) || 'revoked' };
}

const noWrite = <R>(outcome: FamilyChange<R>['outcome']): FamilyChange<R> => ({
  next: null,
  outcome,
});

/**
 * A rotation, in the rotator's order: unknown, expired, an older version (theft: revoke), another
 * version, another JWT ID (theft: revoke), a scope beyond the family's, then the new version. A
 * token that names another family than the user's current one was replaced and is only refused.
 */
export function rotateChange(
  current: FamilyState | undefined,
  request: RefreshFamilyRotateRequest,
  nowMs: number,
  newJti: string
): FamilyChange<RotateTokenResponseV2> {
  if (!current) return noWrite({ error: FAMILY_NOT_FOUND });
  const family = current.family;
  if (request.familyJti !== undefined && family.first_jti !== request.familyJti) {
    return noWrite({ error: FAMILY_REPLACED });
  }
  if (!isLive(current)) return noWrite({ error: FAMILY_REVOKED });
  if (family.expires_at <= nowMs) return noWrite({ error: FAMILY_EXPIRED });
  if (request.incomingVersion < family.version) {
    return { next: revoked(current, nowMs, 'theft_detected'), outcome: { error: THEFT_VERSION } };
  }
  if (request.incomingVersion !== family.version) return noWrite({ error: VERSION_MISMATCH });
  if (request.incomingJti !== family.last_jti) {
    return { next: revoked(current, nowMs, 'jti_mismatch'), outcome: { error: THEFT_JTI } };
  }
  if (request.requestedScope) {
    const allowed = new Set(family.allowed_scope.split(' '));
    if (request.requestedScope.split(' ').some((scope) => !allowed.has(scope))) {
      return noWrite({ error: SCOPE_NOT_ALLOWED });
    }
  }
  const expiresAt = rotatedExpiry(family, request.lifetime, nowMs);
  // An absolute limit enabled since the family was issued may already have passed.
  if (expiresAt <= nowMs) {
    return { next: revoked(current, nowMs, 'expired'), outcome: { error: FAMILY_EXPIRED } };
  }
  const next: FamilyState = {
    ...current,
    family: {
      ...family,
      version: family.version + 1,
      last_jti: newJti,
      last_used_at: nowMs,
      expires_at: expiresAt,
    },
  };
  return {
    next,
    outcome: {
      value: {
        newVersion: next.family.version,
        newJti,
        expiresIn: Math.floor((expiresAt - nowMs) / 1000),
        expiresAt,
        familyJti: family.first_jti,
        allowedScope: request.requestedScope || family.allowed_scope,
        ...(family.resource_aud ? { resourceAudience: family.resource_aud } : {}),
      },
    },
  };
}

/** Revokes the family only while the presented token (last JWT ID and version) is its current one. */
export function revokeIfCurrentChange(
  current: FamilyState | undefined,
  input: { lastJti: string; version: number; reason: string },
  nowMs: number
): FamilyChange<RevokeFamilyIfCurrentResponse> {
  if (!current || !isLive(current)) return noWrite({ value: { v: 1, outcome: 'absent' } });
  if (current.family.last_jti !== input.lastJti || current.family.version !== input.version) {
    return noWrite({ value: { v: 1, outcome: 'not_current' } });
  }
  return {
    next: revoked(current, nowMs, input.reason),
    outcome: { value: { v: 1, outcome: 'revoked' } },
  };
}

/** Revokes the family while it is the one issued with `firstJti`. */
export function revokeIfFirstJtiChange(
  current: FamilyState | undefined,
  input: { firstJti: string; reason: string },
  nowMs: number
): FamilyChange<boolean> {
  if (!current || !isLive(current) || current.family.first_jti !== input.firstJti) {
    return noWrite({ value: false });
  }
  return { next: revoked(current, nowMs, input.reason), outcome: { value: true } };
}

/** Revokes a live family (found by the caller); false when there is none. */
export function revokeLiveChange(
  current: FamilyState | undefined,
  reason: string,
  nowMs: number
): FamilyChange<boolean> {
  if (!current || !isLive(current)) return noWrite({ value: false });
  return { next: revoked(current, nowMs, reason), outcome: { value: true } };
}

/**
 * A code-replay family obligation, the family found by its first JWT ID: a live one is revoked, an
 * expired or revoked one was replaced, none is absent (every family here records its first JWT ID,
 * so the answer is never unresolved).
 */
export function settleChange(
  current: FamilyState | undefined,
  nowMs: number
): FamilyChange<SettleFamilyObligationResponse> {
  if (!current) return noWrite({ value: { v: 1, outcome: 'absent' } });
  const owner = current.family.user_id;
  if (!isLive(current) || current.family.expires_at <= nowMs) {
    return noWrite({ value: { v: 1, outcome: 'replaced', owner } });
  }
  return {
    next: revoked(current, nowMs, 'authorization_code_replay'),
    outcome: { value: { v: 1, outcome: 'revoked', owner } },
  };
}

/**
 * A family stored without a bound (by code that predates bounds, never by this store) takes
 * `min(created_at, boundMs)` as `legacy_clamped`, while the presented token is its current one.
 * It only lowers; an already clamped family answers its bound.
 */
export function clampChange(
  current: FamilyState | undefined,
  request: ClampLegacyFamilyBoundRequest,
  nowMs: number
): FamilyChange<ClampLegacyFamilyBoundResponse> {
  if (
    !current ||
    !isLive(current) ||
    current.family.expires_at <= nowMs ||
    current.family.last_jti !== request.lastJti ||
    current.family.version !== request.version
  ) {
    return noWrite({ value: { v: 1, outcome: 'not_current' } });
  }
  const bound = classifyFamilyBound(current.family);
  if (bound !== 'malformed' && bound.kind === 'bound' && bound.source === 'legacy_clamped') {
    return noWrite({
      value: {
        v: 1,
        outcome: 'already',
        bound: { kind: 'bound', ms: bound.ms, source: 'legacy_clamped' },
      },
    });
  }
  const createdAt = current.family.created_at;
  if (bound === 'malformed' || bound.kind !== 'legacy' || createdAt < 1) {
    return noWrite({ value: { v: 1, outcome: 'not_clampable' } });
  }
  const ms = Math.min(createdAt, request.boundMs);
  return {
    next: {
      ...current,
      family: { ...current.family, revocation_bound_at_ms: ms, bound_source: 'legacy_clamped' },
    },
    outcome: {
      value: { v: 1, outcome: 'clamped', bound: { kind: 'bound', ms, source: 'legacy_clamped' } },
    },
  };
}
