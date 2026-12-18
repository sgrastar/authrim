import { describe, expect, it } from 'vitest';
import type { FamilyState } from '../postgres-refresh-families-record';
import { deleteAfterMs, REVOKED_FAMILY_RETENTION_MS } from '../postgres-refresh-families-record';
import {
  FAMILY_EXPIRED,
  FAMILY_NOT_FOUND,
  FAMILY_REPLACED,
  FAMILY_REVOKED,
  THEFT_VERSION,
  clampChange,
  revokeIfCurrentChange,
  rotateChange,
  settleChange,
} from '../postgres-refresh-families-rules';

const NOW = 1_800_000_000_000;

function state(overrides: Partial<FamilyState['family']> = {}, extra: Partial<FamilyState> = {}) {
  return {
    family: {
      tenant_id: 't',
      version: 2,
      last_jti: 'rt-2',
      last_used_at: NOW - 1000,
      expires_at: NOW + 60_000,
      created_at: NOW - 10_000,
      first_jti: 'rt-1',
      user_id: 'u',
      client_id: 'c',
      allowed_scope: 'openid',
      revocation_bound_at_ms: 5,
      bound_source: 'supplied' as const,
      ...overrides,
    },
    revision: 3,
    lastWriteId: 'w',
    ...extra,
  } satisfies FamilyState;
}

const rotate = (incomingVersion: number, incomingJti: string, familyJti?: string) => ({
  incomingVersion,
  incomingJti,
  userId: 'u',
  clientId: 'c',
  tenantId: 't',
  ...(familyJti !== undefined ? { familyJti } : {}),
});

describe('refresh family rules', () => {
  it('rotates the current token, moving the version on and keeping the bound', () => {
    const change = rotateChange(state(), rotate(2, 'rt-2', 'rt-1'), NOW, 'rt-3');
    expect(change.next?.family).toMatchObject({
      version: 3,
      last_jti: 'rt-3',
      last_used_at: NOW,
      revocation_bound_at_ms: 5,
    });
    expect(change.outcome).toMatchObject({
      value: { newVersion: 3, newJti: 'rt-3', familyJti: 'rt-1' },
    });
  });

  it('refuses without writing: unknown, replaced, revoked, expired', () => {
    expect(rotateChange(undefined, rotate(1, 'x'), NOW, 'n')).toEqual({
      next: null,
      outcome: { error: FAMILY_NOT_FOUND },
    });
    // A replaced family is told apart before anything else, so it never revokes the current one.
    expect(rotateChange(state(), rotate(1, 'rt-old', 'rt-0'), NOW, 'n')).toEqual({
      next: null,
      outcome: { error: FAMILY_REPLACED },
    });
    expect(
      rotateChange(
        state({}, { revokedAtMs: NOW - 1, revokedReason: 'x' }),
        rotate(2, 'rt-2'),
        NOW,
        'n'
      )
    ).toEqual({ next: null, outcome: { error: FAMILY_REVOKED } });
    expect(rotateChange(state({ expires_at: NOW }), rotate(2, 'rt-2'), NOW, 'n')).toEqual({
      next: null,
      outcome: { error: FAMILY_EXPIRED },
    });
  });

  it('revokes on an older version, keeping a day for the late writer to read', () => {
    const change = rotateChange(state(), rotate(1, 'rt-1', 'rt-1'), NOW, 'n');
    expect(change.outcome).toEqual({ error: THEFT_VERSION });
    expect(change.next).toMatchObject({ revokedAtMs: NOW, revokedReason: 'theft_detected' });
    expect(deleteAfterMs(change.next as FamilyState)).toBe(NOW + REVOKED_FAMILY_RETENTION_MS);
    expect(deleteAfterMs(state())).toBe(NOW + 60_000);
  });

  it('settles a live family as revoked, a dead one as replaced, none as absent', () => {
    expect(settleChange(state(), NOW).outcome).toEqual({
      value: { v: 1, outcome: 'revoked', owner: 'u' },
    });
    expect(settleChange(state({ expires_at: NOW }), NOW)).toEqual({
      next: null,
      outcome: { value: { v: 1, outcome: 'replaced', owner: 'u' } },
    });
    expect(settleChange(undefined, NOW).outcome).toEqual({ value: { v: 1, outcome: 'absent' } });
  });

  it('clamps only a family stored without a bound, and only lowers', () => {
    const legacy = state({ revocation_bound_at_ms: undefined, bound_source: undefined });
    const request = { userId: 'u', lastJti: 'rt-2', version: 2, boundMs: NOW };
    expect(clampChange(legacy, request, NOW).outcome).toEqual({
      value: {
        v: 1,
        outcome: 'clamped',
        bound: { kind: 'bound', ms: NOW - 10_000, source: 'legacy_clamped' },
      },
    });
    const clamped = clampChange(legacy, { ...request, boundMs: 7 }, NOW).next as FamilyState;
    expect(clampChange(clamped, request, NOW)).toEqual({
      next: null,
      outcome: {
        value: {
          v: 1,
          outcome: 'already',
          bound: { kind: 'bound', ms: 7, source: 'legacy_clamped' },
        },
      },
    });
    expect(clampChange(state(), request, NOW).outcome).toEqual({
      value: { v: 1, outcome: 'not_clampable' },
    });
    expect(clampChange(legacy, { ...request, version: 1 }, NOW).outcome).toEqual({
      value: { v: 1, outcome: 'not_current' },
    });
  });

  it('revokes only the current token', () => {
    expect(
      revokeIfCurrentChange(state(), { lastJti: 'rt-1', version: 1, reason: 'r' }, NOW).outcome
    ).toEqual({
      value: { v: 1, outcome: 'not_current' },
    });
    expect(
      revokeIfCurrentChange(undefined, { lastJti: 'rt-2', version: 2, reason: 'r' }, NOW).outcome
    ).toEqual({
      value: { v: 1, outcome: 'absent' },
    });
  });
});
