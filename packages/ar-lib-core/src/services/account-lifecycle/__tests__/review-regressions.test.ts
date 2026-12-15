/**
 * Regressions from the PR 1 review: the gate re-reads the authentication state after Core, a
 * delayed follower call never rolls a newer state back, and an administrator's new request
 * advances from Core's version instead of being superseded by it.
 */
import { describe, expect, it } from 'vitest';
import type { AccountAuthenticationSnapshot } from '../../../durable-objects/SessionRevocationStore';
import { adoptCoreLifecycle } from '../adopt';
import { decideLifecycleTransition, type CoreLifecycleSnapshot } from '../decide';
import { admitByAccountLifecycle, type AccountLifecycleGateReader } from '../gate-reader';

const active = {
  lifecycleState: 'active',
  subjectLifecycleState: 'active',
  directoryPublicationState: 'active',
};

describe('session gate', () => {
  it('refuses a session whose state was revoked between its first read and Core (suspend, resume)', async () => {
    // Read 1: the state still allows. Meanwhile a suspension moves the epoch past the session and
    // a resume makes Core active again; Core is read after that.
    const reads = [false, true];
    const gate: AccountLifecycleGateReader = {
      read: async () => active,
      settle: async () => undefined,
    };
    const verdict = await admitByAccountLifecycle({
      gate,
      tenantId: 't',
      userId: 'u',
      authDenies: async () => reads.shift()!,
    });
    expect(verdict).toBe('deny_auth');
  });
});

describe('adopting Core', () => {
  const state = (over: Partial<AccountAuthenticationSnapshot>): AccountAuthenticationSnapshot => ({
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: 'active',
    lifecycleVersionMs: 1,
    lifecycleOperationId: null,
    ...over,
  });

  it('ignores a delayed snapshot older than the version already followed', () => {
    // Suspended at 100, then resumed at 200 (both followed); the suspension's call arrives late.
    let current = adoptCoreLifecycle(state({ lifecycleOperationId: 'init' }), {
      lifecycle: 'suspended',
      versionMs: 100,
      operationId: 'op-suspend',
    })!;
    current = adoptCoreLifecycle(current, {
      lifecycle: 'active',
      versionMs: 200,
      operationId: 'op-resume',
    })!;
    expect(
      adoptCoreLifecycle(current, {
        lifecycle: 'suspended',
        versionMs: 100,
        operationId: 'op-suspend',
      })
    ).toBeNull();
    expect(current.lifecycle).toBe('active');
  });

  it('still migrates a legacy state initialized without an operation, whatever its version', () => {
    const legacy = state({
      lifecycle: 'active',
      lifecycleVersionMs: 9_000,
      lifecycleOperationId: null,
    });
    expect(
      adoptCoreLifecycle(legacy, { lifecycle: 'suspended', versionMs: 100, operationId: 'op' })
        ?.lifecycle
    ).toBe('suspended');
  });
});

describe('round 2', () => {
  it('a state that followed an unversioned Core snapshot ignores an older one (publication race)', () => {
    const init: AccountAuthenticationSnapshot = {
      revokedAfterMs: null,
      lastLoginAtMs: null,
      lifecycle: 'inactive',
      lifecycleVersionMs: 1,
      lifecycleOperationId: null,
    };
    const published = adoptCoreLifecycle(init, {
      lifecycle: 'active',
      versionMs: 1,
      operationId: null,
    })!;
    expect(published.lifecycleOperationId).toBe('core-follow');
    expect(
      adoptCoreLifecycle(published, { lifecycle: 'inactive', versionMs: 1, operationId: null })
    ).toBeNull();
  });

  it('a provisioning change never replaces a restriction found on its own attempt', () => {
    const restricted = {
      tenantId: 't',
      userId: 'u',
      accountId: 'account:u',
      lifecycleState: 'suspended',
      metadataJson: null,
      metadata: {},
      subjectLifecycleState: 'suspended',
      primarySubjectId: 's',
      directoryPublicationState: 'active',
      versionMs: null,
      operationId: null,
    } as CoreLifecycleSnapshot;
    expect(
      decideLifecycleTransition(
        restricted,
        {
          lifecycleState: 'active',
          operationId: 'p',
          requestedVersionMs: 100,
          keepLifecycles: ['suspended'],
        },
        5
      ).kind
    ).toBe('superseded');
  });
});

describe('request order (round 6)', () => {
  const at = (metadata: Record<string, unknown>): CoreLifecycleSnapshot => ({
    tenantId: 't',
    userId: 'u',
    accountId: 'account:u',
    lifecycleState: 'active',
    metadataJson: JSON.stringify(metadata),
    metadata,
    subjectLifecycleState: 'active',
    primarySubjectId: 's',
    directoryPublicationState: 'active',
    versionMs: metadata.lifecycle_version_ms as number,
    operationId: 'resume',
  });
  const suspendAsked200 = {
    lifecycleState: 'suspended',
    status: 'suspended',
    operationId: 'suspend',
    requestedVersionMs: 200,
  };

  it('a job asked for later wins over one asked earlier but run later', () => {
    // Resume asked at 100 ran at 300; the suspension asked at 200 runs now (400).
    const decision = decideLifecycleTransition(
      at({ status: 'active', lifecycle_version_ms: 300, lifecycle_requested_at_ms: 100 }),
      suspendAsked200,
      400
    );
    expect(decision.kind).toBe('write');
    if (decision.kind === 'write')
      expect(JSON.parse(decision.metadataJson)).toMatchObject({
        lifecycle_version_ms: 400,
        lifecycle_requested_at_ms: 200,
      });
  });

  it('legacy rows without a request time compare against the version', () => {
    expect(
      decideLifecycleTransition(
        at({ status: 'active', lifecycle_version_ms: 300 }),
        suspendAsked200,
        400
      ).kind
    ).toBe('superseded');
  });

  it('a new request records its own time, so an older job arriving later is superseded', () => {
    const decision = decideLifecycleTransition(
      at({ status: 'suspended', lifecycle_version_ms: 300, lifecycle_requested_at_ms: 300 }),
      {
        lifecycleState: 'active',
        status: 'active',
        operationId: 'admin',
        requestedVersionMs: 500,
        newRequest: true,
      },
      500
    );
    expect(decision.kind).toBe('write');
    const after = JSON.parse((decision as { metadataJson: string }).metadataJson) as Record<
      string,
      unknown
    >;
    expect(after.lifecycle_requested_at_ms).toBe(500);
    expect(
      decideLifecycleTransition(at(after), { ...suspendAsked200, requestedVersionMs: 450 }, 600)
        .kind
    ).toBe('superseded');
  });
});

describe('administrator requests in request order (round 7)', () => {
  const snap = (
    metadata: Record<string, unknown>,
    lifecycleState: string
  ): CoreLifecycleSnapshot => ({
    tenantId: 't',
    userId: 'u',
    accountId: 'account:u',
    lifecycleState,
    metadataJson: JSON.stringify(metadata),
    metadata,
    subjectLifecycleState: lifecycleState,
    primarySubjectId: 's',
    directoryPublicationState: 'active',
    versionMs: metadata.lifecycle_version_ms as number,
    operationId: 'x',
  });

  it('a stalled resume received before a committed suspension is superseded by it', () => {
    const decision = decideLifecycleTransition(
      snap(
        { status: 'suspended', lifecycle_version_ms: 300, lifecycle_requested_at_ms: 200 },
        'suspended'
      ),
      {
        lifecycleState: 'active',
        status: 'active',
        operationId: 'resume',
        requestedVersionMs: 100,
        newRequest: true,
      },
      500
    );
    expect(decision.kind).toBe('superseded');
  });

  it('records the time it was received, not the version it ran at, over a legacy row', () => {
    // Legacy row: version 9000 (an execution time), no request time.
    const decision = decideLifecycleTransition(
      snap({ status: 'active', lifecycle_version_ms: 9_000 }, 'active'),
      {
        lifecycleState: 'suspended',
        status: 'suspended',
        operationId: 'suspend',
        requestedVersionMs: 500,
        newRequest: true,
      },
      9_001
    );
    expect(decision.kind).toBe('write');
    expect(
      JSON.parse((decision as { metadataJson: string }).metadataJson) as Record<string, unknown>
    ).toMatchObject({ lifecycle_version_ms: 9_001, lifecycle_requested_at_ms: 500 });
  });
});

describe('a new request', () => {
  const snapshot: CoreLifecycleSnapshot = {
    tenantId: 't',
    userId: 'u',
    accountId: 'account:u',
    lifecycleState: 'suspended',
    metadataJson: '{"status":"suspended","lifecycle_version_ms":9001,"lifecycle_operation_id":"a"}',
    metadata: { status: 'suspended', lifecycle_version_ms: 9001, lifecycle_operation_id: 'a' },
    subjectLifecycleState: 'suspended',
    primarySubjectId: 's',
    directoryPublicationState: 'active',
    versionMs: 9001,
    operationId: 'a',
  };

  it('advances past a Core version ahead of the clock for a new request on a legacy row', () => {
    const decision = decideLifecycleTransition(
      snapshot,
      {
        lifecycleState: 'active',
        status: 'active',
        operationId: 'b',
        requestedVersionMs: 100,
        newRequest: true,
      },
      9002
    );
    expect(decision.kind).toBe('write');
  });
});
