import { describe, expect, it } from 'vitest';
import {
  AccountLifecycleError,
  authLifecycleOfCore,
  decideLifecycleTransition,
  isRepresentableJsonNumber,
  nextTransitionVersion,
  parseAccountMetadata,
  type CoreLifecycleSnapshot,
} from '../decide';
import { adoptCoreLifecycle, LIFECYCLE_DIVERGENCE_TERMINAL } from '../adopt';
import type { AccountAuthenticationSnapshot } from '../../../durable-objects/SessionRevocationStore';

function snapshot(over: Partial<CoreLifecycleSnapshot> = {}): CoreLifecycleSnapshot {
  const metadataJson = over.metadataJson === undefined ? null : over.metadataJson;
  const metadata = parseAccountMetadata(metadataJson);
  return {
    tenantId: 'tenant-a',
    accountId: 'account:user-a',
    userId: 'user-a',
    lifecycleState: 'active',
    metadataJson,
    primarySubjectId: 'subject-a',
    subjectLifecycleState: 'active',
    directoryPublicationState: 'active',
    metadata,
    versionMs:
      typeof metadata.lifecycle_version_ms === 'number' ? metadata.lifecycle_version_ms : null,
    operationId:
      typeof metadata.lifecycle_operation_id === 'string' ? metadata.lifecycle_operation_id : null,
    ...over,
  };
}

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof AccountLifecycleError ? error.code : (error as Error).message;
  }
  return 'no error';
};

describe('account metadata parsing', () => {
  it('reads NULL as an empty object', () => {
    expect(parseAccountMetadata(null)).toEqual({});
  });

  it('refuses invalid JSON and non-objects instead of replacing them', () => {
    for (const raw of ['{', 'not json', '[]', '"text"', '1', 'null'])
      expect(code(() => parseAccountMetadata(raw))).toBe('account_metadata_unrepresentable');
  });

  it('refuses numbers that would change through parse and stringify', () => {
    expect(code(() => parseAccountMetadata('{"big":12345678901234567890}'))).toBe(
      'account_metadata_unrepresentable'
    );
    expect(code(() => parseAccountMetadata('{"x":0.10000000000000000001}'))).toBe(
      'account_metadata_unrepresentable'
    );
    // Numbers inside strings are text, not numbers.
    expect(parseAccountMetadata('{"s":"12345678901234567890","n":1.5,"e":1e3}')).toEqual({
      s: '12345678901234567890',
      n: 1.5,
      e: 1000,
    });
    expect(isRepresentableJsonNumber('9007199254740991')).toBe(true);
    expect(isRepresentableJsonNumber('9007199254740993')).toBe(false);
  });

  it('refuses adversarial literals quickly, without backtracking', () => {
    const started = Date.now();
    expect(isRepresentableJsonNumber('1E' + 'e'.repeat(100_000))).toBe(false);
    expect(isRepresentableJsonNumber('0'.repeat(100_000))).toBe(false);
    expect(isRepresentableJsonNumber('1.' + '0'.repeat(100_000))).toBe(false);
    expect(() => parseAccountMetadata(`{"n":1${'0'.repeat(100_000)}}`)).toThrow(
      'account_metadata_unrepresentable'
    );
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('judges a number by value, closed under the round trip', () => {
    // 1e20 is written back as 100000000000000000000 (an unsafe integer): refused up front.
    expect(isRepresentableJsonNumber('1e20')).toBe(false);
    expect(isRepresentableJsonNumber('1e21')).toBe(true);
    expect(isRepresentableJsonNumber('123456789012345678901')).toBe(false);
    expect(isRepresentableJsonNumber('0.1')).toBe(true);
    expect(() => parseAccountMetadata('{"n":1e20}')).toThrow('account_metadata_unrepresentable');
  });

  it('refuses numbers that underflow to zero or into the subnormal range', () => {
    expect(isRepresentableJsonNumber('1e-400')).toBe(false);
    expect(isRepresentableJsonNumber('3e-324')).toBe(false);
    expect(isRepresentableJsonNumber('5e-324')).toBe(false);
    expect(isRepresentableJsonNumber('0.0')).toBe(true);
    expect(isRepresentableJsonNumber('0e5')).toBe(true);
    expect(isRepresentableJsonNumber('2.5e-300')).toBe(true);
    expect(() => parseAccountMetadata('{"tiny":1e-400}')).toThrow(
      'account_metadata_unrepresentable'
    );
  });
});

describe('lifecycle transition decisions', () => {
  const request = {
    lifecycleState: 'suspended',
    status: 'suspended',
    operationId: 'op-2',
    requestedVersionMs: 100,
  };

  it('writes the patch over the parsed metadata, with version and operation', () => {
    const decision = decideLifecycleTransition(
      snapshot({ metadataJson: '{"keep":1,"status":"active"}' }),
      { ...request, metadataPatch: { suspended_at: 5 } },
      100
    );
    expect(decision).toEqual({
      kind: 'write',
      lifecycleState: 'suspended',
      versionMs: 100,
      metadataJson: JSON.stringify({
        keep: 1,
        status: 'suspended',
        suspended_at: 5,
        lifecycle_version_ms: 100,
        lifecycle_operation_id: 'op-2',
        lifecycle_requested_at_ms: 100,
      }),
    });
  });

  it('proceeds on a tie of request times, and only a strictly later one supersedes', () => {
    const held = snapshot({
      metadataJson: '{"status":"active","lifecycle_version_ms":90,"lifecycle_requested_at_ms":100}',
    });
    expect(decideLifecycleTransition(held, request, 120).kind).toBe('write');
    expect(decideLifecycleTransition(held, { ...request, requestedVersionMs: 99 }, 120).kind).toBe(
      'superseded'
    );
  });

  it('refuses a composed metadata text the next read would refuse, before any write', () => {
    expect(
      code(() =>
        decideLifecycleTransition(
          snapshot(),
          { ...request, metadataPatch: { suspended_until: 1700004444.444404 } },
          100
        )
      )
    ).toBe('account_metadata_unrepresentable');
  });

  it('writes over NULL metadata', () => {
    const decision = decideLifecycleTransition(snapshot(), request, 100);
    expect(decision.kind).toBe('write');
  });

  it('treats the same operation with the same content as applied, and other content as a conflict', () => {
    const applied = snapshot({
      lifecycleState: 'suspended',
      metadataJson:
        '{"status":"suspended","suspended_at":5,"lifecycle_version_ms":90,"lifecycle_operation_id":"op-2"}',
    });
    expect(
      decideLifecycleTransition(applied, { ...request, metadataPatch: { suspended_at: 5 } }, 100)
    ).toEqual({ kind: 'already_applied', versionMs: 90 });
    expect(
      code(() =>
        decideLifecycleTransition(applied, { ...request, metadataPatch: { suspended_at: 6 } }, 100)
      )
    ).toBe('account_lifecycle_conflict');
    expect(
      code(() =>
        decideLifecycleTransition(
          applied,
          {
            lifecycleState: 'locked',
            status: 'locked',
            operationId: 'op-2',
            requestedVersionMs: 100,
          },
          100
        )
      )
    ).toBe('account_lifecycle_conflict');
  });

  it('refuses deleted to anything, deleted to deleting included, and deleting to non-deletion', () => {
    const deleted = snapshot({ lifecycleState: 'deleted' });
    for (const lifecycleState of ['active', 'suspended', 'deleting'])
      expect(
        code(() =>
          decideLifecycleTransition(
            deleted,
            {
              lifecycleState,
              status: lifecycleState,
              operationId: 'op-3',
              requestedVersionMs: 100,
            },
            100
          )
        )
      ).toBe('account_lifecycle_terminal');
    expect(
      code(() => decideLifecycleTransition(snapshot({ lifecycleState: 'deleting' }), request, 100))
    ).toBe('account_lifecycle_terminal');
  });

  it('is superseded by a transition Core recorded at or after the requested version', () => {
    const later = snapshot({
      metadataJson: '{"lifecycle_version_ms":200,"lifecycle_operation_id":"op-1"}',
    });
    expect(decideLifecycleTransition(later, { ...request, requestedVersionMs: 150 }, 201)).toEqual({
      kind: 'superseded',
    });
  });

  it('refuses reserved or malformed patch keys', () => {
    expect(
      code(() =>
        decideLifecycleTransition(snapshot(), { ...request, metadataPatch: { status: 'x' } }, 1)
      )
    ).toBe('account_status_metadata_key_invalid');
    expect(
      code(() =>
        decideLifecycleTransition(snapshot(), { ...request, metadataPatch: { 'a.b': 1 } }, 1)
      )
    ).toBe('account_status_metadata_key_invalid');
  });

  it('chooses a version past now, Core and the authentication state', () => {
    expect(nextTransitionVersion(100, 500, 300)).toBe(501);
    expect(nextTransitionVersion(100, 50, 900)).toBe(901);
    expect(nextTransitionVersion(1000, null, null)).toBe(1000);
  });

  it('reads Core as active only when account, subject and publication are', () => {
    const base = {
      lifecycleState: 'active',
      subjectLifecycleState: 'active',
      directoryPublicationState: 'active',
    };
    expect(authLifecycleOfCore(base)).toBe('active');
    expect(authLifecycleOfCore({ ...base, directoryPublicationState: 'pending' })).toBe('inactive');
    expect(authLifecycleOfCore({ ...base, lifecycleState: 'suspended' })).toBe('suspended');
    expect(authLifecycleOfCore({ ...base, subjectLifecycleState: 'locked' })).toBe('locked');
    expect(authLifecycleOfCore({ ...base, lifecycleState: 'incomplete' })).toBe('inactive');
  });
});

function state(over: Partial<AccountAuthenticationSnapshot> = {}): AccountAuthenticationSnapshot {
  return {
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: null,
    lifecycleVersionMs: null,
    lifecycleOperationId: null,
    ...over,
  };
}

describe('the authentication state adopting Core', () => {
  it('is a no-op once settled', () => {
    expect(
      adoptCoreLifecycle(state({ lifecycle: 'active', lifecycleVersionMs: 5 }), {
        lifecycle: 'active',
        versionMs: 9,
        operationId: 'op',
      })
    ).toBeNull();
    expect(
      adoptCoreLifecycle(state({ lifecycle: 'suspended', revokedAfterMs: 10 }), {
        lifecycle: 'suspended',
        versionMs: 10,
        operationId: 'op',
      })
    ).toBeNull();
  });

  it('does not take an initialized suspension (op null, no epoch) as a completed revocation', () => {
    const next = adoptCoreLifecycle(
      state({ lifecycle: 'suspended', lifecycleVersionMs: 50, lastLoginAtMs: 70 }),
      { lifecycle: 'suspended', versionMs: 60, operationId: 'op-s' }
    );
    expect(next).toMatchObject({
      lifecycle: 'suspended',
      lifecycleVersionMs: 60,
      lifecycleOperationId: 'op-s',
      // Past the watermark (nextRevocationEpoch): a bound registered at 70 is overtaken.
      revokedAfterMs: 71,
    });
  });

  it('moves past an authentication version ahead of Core (activation-inflated, legacy auth-first)', () => {
    const next = adoptCoreLifecycle(
      state({ lifecycle: 'active', lifecycleVersionMs: 5_000, lastLoginAtMs: 4_000 }),
      { lifecycle: 'suspended', versionMs: 1_000, operationId: 'op-core' }
    );
    expect(next).toMatchObject({
      lifecycle: 'suspended',
      lifecycleVersionMs: 5_001,
      revokedAfterMs: 5_001,
    });
    // Legacy: the state denied first (auth-first writer) and Core then activated.
    const resumed = adoptCoreLifecycle(
      state({ lifecycle: 'suspended', lifecycleVersionMs: 3_000, revokedAfterMs: 3_000 }),
      { lifecycle: 'active', versionMs: 2_000, operationId: 'op-act' }
    );
    expect(resumed).toMatchObject({
      lifecycle: 'active',
      lifecycleVersionMs: 3_001,
      revokedAfterMs: 3_000,
    });
  });

  it('initializes an empty state from Core', () => {
    expect(
      adoptCoreLifecycle(state(), { lifecycle: 'locked', versionMs: 42, operationId: null })
    ).toMatchObject({ lifecycle: 'locked', lifecycleVersionMs: 42, revokedAfterMs: 42 });
  });

  it('fails closed when the state is being deleted and Core is not', () => {
    for (const lifecycle of ['deleting', 'deleted'] as const)
      expect(() =>
        adoptCoreLifecycle(state({ lifecycle, lifecycleVersionMs: 1 }), {
          lifecycle: 'active',
          versionMs: 2,
          operationId: 'op',
        })
      ).toThrow(LIFECYCLE_DIVERGENCE_TERMINAL);
    expect(
      adoptCoreLifecycle(state({ lifecycle: 'deleted', lifecycleVersionMs: 9 }), {
        lifecycle: 'deleting',
        versionMs: 5,
        operationId: 'op',
      })
    ).toBeNull();
  });
});
