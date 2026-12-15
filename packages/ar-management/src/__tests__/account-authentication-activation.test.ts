import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  queries: [] as unknown[][],
  adopt: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    // The tenant Core: the account row the lifecycle service reads.
    ensureDatabaseAdapter: vi.fn(() => ({
      queryOne: async (_sql: string, params: unknown[]) => {
        mocks.queries.push(params);
        return mocks.row;
      },
    })),
    createEnvAccountAuthStateFollower: () => ({ adopt: mocks.adopt }),
  };
});

import { activatePublishedAccountAuthenticationState } from '../account-authentication-activation';
import type { AccountDirectoryPublication, Env } from '@authrim/ar-lib-core';
import type { D1Database } from '@cloudflare/workers-types';

const publication = {
  operationId: 'account-create-operation-1',
  tenantId: 'default',
  accountId: 'account:user-1',
  idempotencyKey: 'idempotency-1',
  routeProjection: {
    schemaVersion: 1,
    accountRouteGeneration: 1,
    residencyPolicyId: 'builtin:residency:default',
    targets: [],
  },
  indexes: [],
} as AccountDirectoryPublication;

const env = { SESSION_REVOCATION_STORE: {} } as Pick<Env, 'SESSION_REVOCATION_STORE'>;

function account(lifecycle: string, metadata: Record<string, unknown> | null = null) {
  return {
    id: 'account:user-1',
    tenant_id: 'default',
    user_id: 'user-1',
    lifecycle_state: lifecycle,
    metadata_json: metadata ? JSON.stringify(metadata) : null,
    primary_subject_id: 'subject-1',
    subject_lifecycle_state: lifecycle,
    directory_publication_state: 'active',
  };
}

describe('activatePublishedAccountAuthenticationState', () => {
  beforeEach(() => {
    mocks.row = null;
    mocks.queries = [];
    // A follower that adopts what it is given (the service verifies the state it returns).
    mocks.adopt
      .mockReset()
      .mockImplementation(
        async (input: { lifecycle: string; versionMs: number; operationId: string | null }) => ({
          state: {
            lifecycle: input.lifecycle,
            lifecycleVersionMs: input.versionMs,
            lifecycleOperationId: input.operationId,
            revokedAfterMs: input.versionMs,
            lastLoginAtMs: null,
          },
          endedSessionIds: [],
        })
      );
  });

  it('settles the authentication state from the published Core account (Core decides)', async () => {
    mocks.row = account('active', {
      lifecycle_version_ms: 1_700_000_000_000,
      lifecycle_operation_id: 'op-1',
    });

    await activatePublishedAccountAuthenticationState(
      env,
      {} as D1Database,
      publication,
      1_700_000_001
    );

    // Pinned to the published account.
    expect(mocks.queries[0]).toEqual(
      expect.arrayContaining(['user-1', 'default', 'account:user-1'])
    );
    expect(mocks.adopt).toHaveBeenCalledWith({
      tenantId: 'default',
      userId: 'user-1',
      lifecycle: 'active',
      versionMs: 1_700_000_000_000,
      operationId: 'op-1',
    });
  });

  it('keeps a restricted Core account refused after publication', async () => {
    mocks.row = { ...account('deprovisioned'), subject_lifecycle_state: 'active' };

    await activatePublishedAccountAuthenticationState(
      env,
      {} as D1Database,
      publication,
      1_700_000_001
    );

    expect(mocks.adopt).toHaveBeenCalledWith(
      expect.objectContaining({ lifecycle: 'inactive', operationId: null })
    );
  });

  it('fails closed when the canonical account is missing', async () => {
    await expect(
      activatePublishedAccountAuthenticationState(env, {} as D1Database, publication, 1_700_000_001)
    ).rejects.toThrow('directory_account_authentication_state_invalid');
    expect(mocks.adopt).not.toHaveBeenCalled();
  });

  it('refuses an account ID of another shape', async () => {
    await expect(
      activatePublishedAccountAuthenticationState(
        env,
        {} as D1Database,
        { ...publication, accountId: 'other:user-1' },
        1_700_000_001
      )
    ).rejects.toThrow('directory_account_authentication_identity_invalid');
  });
});
