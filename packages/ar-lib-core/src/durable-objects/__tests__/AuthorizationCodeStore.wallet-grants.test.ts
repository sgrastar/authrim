/**
 * AuthorizationCodeStore wallet grants (phase 1B, B3): the purpose and wallet binding fields,
 * the invariants checked when a code is stored, and the atomic grant and instance key checks at
 * consume (before the code is marked used). Real class, in-memory storage.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AuthorizationCodeStore,
  type ConsumeCodeRequest,
  type StoreCodeRequest,
} from '../AuthorizationCodeStore';
import type { Env } from '../../types/env';

class MemoryState {
  readonly data = new Map<string, unknown>();
  readonly storage = {
    get: async (key: string) => this.data.get(key),
    put: async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      if (typeof keyOrEntries === 'string') this.data.set(keyOrEntries, value);
      else for (const [k, v] of Object.entries(keyOrEntries)) this.data.set(k, v);
    },
    delete: async (key: string | string[]) => {
      if (Array.isArray(key)) return key.filter((k) => this.data.delete(k)).length;
      return this.data.delete(key);
    },
    list: async () => new Map(this.data),
    setAlarm: async () => undefined,
    getAlarm: async () => null,
    deleteAlarm: async () => undefined,
  };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }
  waitUntil(): void {}
}

const ADMIN_SCOPE = 'authrim_admin_credential';
const IDENTITY_SCOPE = 'authrim_identity_credential';
const ADMIN = {
  scope: ADMIN_SCOPE,
  subjectType: 'admin_user',
  purpose: 'admin_credential',
} as const;
const IDENTITY = {
  scope: IDENTITY_SCOPE,
  subjectType: 'end_user',
  purpose: 'end_user_identity_credential',
} as const;
const PAR_KEY = 'P'.repeat(43);
const OTHER_KEY = 'Q'.repeat(43);

function newStore(): { store: AuthorizationCodeStore; state: MemoryState } {
  const state = new MemoryState();
  return {
    store: new AuthorizationCodeStore(state as unknown as DurableObjectState, {} as Env),
    state,
  };
}

function adminRequest(code: string, extra: Partial<StoreCodeRequest> = {}): StoreCodeRequest {
  return {
    code,
    tenantId: 'default',
    clientId: 'keyring-wallet',
    redirectUri: 'https://wallet.example.com/cb',
    userId: 'admin-1',
    scope: ADMIN_SCOPE,
    dpopJkt: 'D'.repeat(43),
    authorizationServer: 'default',
    subjectType: 'admin_user',
    ...extra,
  };
}

function identityRequest(code: string, extra: Partial<StoreCodeRequest> = {}): StoreCodeRequest {
  return {
    code,
    tenantId: 'default',
    clientId: 'keyring-wallet',
    redirectUri: 'https://wallet.example.com/cb',
    userId: 'account-1',
    scope: IDENTITY_SCOPE,
    dpopJkt: 'D'.repeat(43),
    authorizationServer: 'default',
    subjectType: 'end_user',
    purpose: 'end_user_identity_credential',
    walletInstanceKeyThumbprint: PAR_KEY,
    claimsDigest: 'ab'.repeat(32),
    claimsDigestKeyGeneration: 1,
    policyRevision: 3,
    consentId: 'consent-1',
    ...extra,
  };
}

function consume(code: string, extra: Partial<ConsumeCodeRequest> = {}): ConsumeCodeRequest {
  return { code, tenantId: 'default', clientId: 'keyring-wallet', ...extra };
}

describe('AuthorizationCodeStore wallet grants: store invariants', () => {
  it('stores an administrator code with a purpose and the instance key', async () => {
    const { store, state } = newStore();
    await store.storeCodeRpc(
      adminRequest('c1', { purpose: 'admin_credential', walletInstanceKeyThumbprint: PAR_KEY })
    );
    const record = state.data.get('code:c1') as Record<string, unknown>;
    expect(record).toMatchObject({
      purpose: 'admin_credential',
      walletInstanceKeyThumbprint: PAR_KEY,
    });
    expect('claimsDigest' in record).toBe(false);
  });

  it('writes none of the new keys for a record without them (same as before)', async () => {
    const { store, state } = newStore();
    await store.storeCodeRpc(adminRequest('c1'));
    const record = state.data.get('code:c1') as Record<string, unknown>;
    for (const key of [
      'purpose',
      'walletInstanceKeyThumbprint',
      'claimsDigest',
      'claimsDigestKeyGeneration',
      'policyRevision',
      'consentId',
    ]) {
      expect(key in record).toBe(false);
    }
  });

  it('stores a complete identity code', async () => {
    const { store, state } = newStore();
    await store.storeCodeRpc(identityRequest('c1'));
    expect(state.data.get('code:c1')).toMatchObject({
      purpose: 'end_user_identity_credential',
      claimsDigest: 'ab'.repeat(32),
      claimsDigestKeyGeneration: 1,
      policyRevision: 3,
      consentId: 'consent-1',
    });
  });

  const refused: [string, StoreCodeRequest][] = [
    [
      'admin purpose for an end user',
      adminRequest('r', { purpose: 'admin_credential', subjectType: 'end_user' }),
    ],
    [
      'admin purpose for the Admin Agent server',
      adminRequest('r', { purpose: 'admin_credential', authorizationServer: 'admin_agent' }),
    ],
    [
      'admin purpose with digest fields',
      adminRequest('r', { purpose: 'admin_credential', claimsDigest: 'ab'.repeat(32) }),
    ],
    ['identity purpose for an administrator', identityRequest('r', { subjectType: 'admin_user' })],
    [
      'identity purpose on the Admin Agent server',
      identityRequest('r', { authorizationServer: 'admin_agent' }),
    ],
    [
      'identity purpose with another scope',
      identityRequest('r', { scope: `${IDENTITY_SCOPE} openid` }),
    ],
    ['identity purpose without DPoP key', identityRequest('r', { dpopJkt: undefined })],
    [
      'identity purpose without instance key',
      identityRequest('r', { walletInstanceKeyThumbprint: undefined }),
    ],
    ['identity purpose without digest', identityRequest('r', { claimsDigest: undefined })],
    [
      'identity purpose without digest key generation',
      identityRequest('r', { claimsDigestKeyGeneration: undefined }),
    ],
    [
      'identity purpose without policy revision',
      identityRequest('r', { policyRevision: undefined }),
    ],
    ['identity purpose without consent id', identityRequest('r', { consentId: undefined })],
    ['digest fields without a purpose', adminRequest('r', { claimsDigest: 'ab'.repeat(32) })],
    ['policy revision without a purpose', adminRequest('r', { policyRevision: 1 })],
    ['instance key without a purpose', adminRequest('r', { walletInstanceKeyThumbprint: PAR_KEY })],
    [
      'an unknown purpose',
      adminRequest('r', { purpose: 'other' as unknown as StoreCodeRequest['purpose'] }),
    ],
  ];
  it.each(refused)('refuses %s', async (_name, request) => {
    const { store, state } = newStore();
    await expect(store.storeCodeRpc(request)).rejects.toThrow('invalid_request');
    expect(state.data.has('code:r')).toBe(false);
  });

  it('lets an Admin Agent code carry no purpose', async () => {
    const { store } = newStore();
    await expect(
      store.storeCodeRpc(
        adminRequest('c1', { authorizationServer: 'admin_agent', scope: 'agent:read' })
      )
    ).resolves.toMatchObject({ success: true });
  });
});

describe('AuthorizationCodeStore wallet grants: consume', () => {
  const grants = [ADMIN, IDENTITY];

  it('redeems a legacy administrator record (no new fields) under the administrator grant', async () => {
    const { state } = newStore();
    state.data.set('code:legacy', {
      code: 'legacy',
      tenantId: 'default',
      clientId: 'keyring-wallet',
      redirectUri: 'https://wallet.example.com/cb',
      userId: 'admin-1',
      scope: ADMIN_SCOPE,
      dpopJkt: 'D'.repeat(43),
      authorizationServer: 'default',
      subjectType: 'admin_user',
      used: false,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    });
    const fresh = new AuthorizationCodeStore(state as unknown as DurableObjectState, {} as Env);
    const result = await fresh.consumeCodeRpc(
      consume('legacy', { expectedGrants: [ADMIN], expectedSubjectType: 'admin_user' })
    );
    expect(result).toMatchObject({ userId: 'admin-1', subjectType: 'admin_user' });
    expect('purpose' in result).toBe(false);
  });

  it('returns the new fields to the caller', async () => {
    const { store } = newStore();
    await store.storeCodeRpc(
      adminRequest('c1', { purpose: 'admin_credential', walletInstanceKeyThumbprint: PAR_KEY })
    );
    const result = await store.consumeCodeRpc(
      consume('c1', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: PAR_KEY })
    );
    expect(result).toMatchObject({
      purpose: 'admin_credential',
      walletInstanceKeyThumbprint: PAR_KEY,
    });
  });

  describe('combination matrix (only the administrator combination passes; nothing is consumed on refusal)', () => {
    const cases: [string, StoreCodeRequest, boolean][] = [
      [
        'admin scope, admin_user, admin purpose',
        adminRequest('m', { purpose: 'admin_credential' }),
        true,
      ],
      ['admin scope, admin_user, no purpose (legacy)', adminRequest('m'), true],
      ['admin scope, end_user, no purpose', adminRequest('m', { subjectType: 'end_user' }), false],
      [
        'identity scope, admin_user, no purpose',
        adminRequest('m', { scope: IDENTITY_SCOPE }),
        false,
      ],
      [
        'identity scope, end_user, no purpose (old end-user code)',
        adminRequest('m', { scope: IDENTITY_SCOPE, subjectType: 'end_user' }),
        false,
      ],
    ];
    it.each(cases)('%s', async (_name, request, ok) => {
      const { store } = newStore();
      await store.storeCodeRpc(request);
      const attempt = store.consumeCodeRpc(
        consume('m', { expectedGrants: [ADMIN], presentedWalletInstanceKeyThumbprint: PAR_KEY })
      );
      if (ok) {
        await expect(attempt).resolves.toMatchObject({ scope: request.scope });
      } else {
        await expect(attempt).rejects.toThrow('invalid_grant: Authorization code grant mismatch');
      }
    });

    it('identity code under the administrator grant only is refused and not consumed', async () => {
      const { store, state } = newStore();
      await store.storeCodeRpc(identityRequest('m'));
      await expect(
        store.consumeCodeRpc(
          consume('m', { expectedGrants: [ADMIN], presentedWalletInstanceKeyThumbprint: PAR_KEY })
        )
      ).rejects.toThrow('Authorization code grant mismatch');
      expect((state.data.get('code:m') as { used: boolean }).used).toBe(false);
      await expect(
        store.consumeCodeRpc(
          consume('m', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: PAR_KEY })
        )
      ).resolves.toMatchObject({ purpose: 'end_user_identity_credential', userId: 'account-1' });
    });

    it('admin purpose with the identity scope is refused (hand-written record)', async () => {
      const { store, state } = newStore();
      await store.storeCodeRpc(adminRequest('m', { purpose: 'admin_credential' }));
      const record = state.data.get('code:m') as Record<string, unknown>;
      record.scope = IDENTITY_SCOPE;
      await expect(store.consumeCodeRpc(consume('m', { expectedGrants: grants }))).rejects.toThrow(
        'grant mismatch'
      );
    });

    it('identity purpose on an admin_user record is refused (hand-written record)', async () => {
      const { store, state } = newStore();
      await store.storeCodeRpc(identityRequest('m'));
      (state.data.get('code:m') as Record<string, unknown>).subjectType = 'admin_user';
      await expect(
        store.consumeCodeRpc(
          consume('m', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: PAR_KEY })
        )
      ).rejects.toThrow('grant mismatch');
    });
  });

  it('refuses a wrong instance key for the identity purpose without consuming; the right key then succeeds', async () => {
    const { store, state } = newStore();
    await store.storeCodeRpc(identityRequest('c1'));
    for (const presented of [OTHER_KEY, undefined]) {
      await expect(
        store.consumeCodeRpc(
          consume('c1', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: presented })
        )
      ).rejects.toThrow('invalid_grant: Wallet instance mismatch');
    }
    expect((state.data.get('code:c1') as { used: boolean }).used).toBe(false);
    await expect(
      store.consumeCodeRpc(
        consume('c1', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: PAR_KEY })
      )
    ).resolves.toMatchObject({ walletInstanceKeyThumbprint: PAR_KEY, consentId: 'consent-1' });
  });

  it('refuses an identity code without a stored instance key (hand-written record)', async () => {
    const { store, state } = newStore();
    await store.storeCodeRpc(identityRequest('c1'));
    delete (state.data.get('code:c1') as Record<string, unknown>).walletInstanceKeyThumbprint;
    await expect(
      store.consumeCodeRpc(
        consume('c1', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: PAR_KEY })
      )
    ).rejects.toThrow('Wallet instance mismatch');
  });

  it('an ordinary client (no grants, end_user) cannot redeem an identity code: it presents no instance key', async () => {
    const { store, state } = newStore();
    await store.storeCodeRpc(identityRequest('c1'));
    await expect(
      store.consumeCodeRpc(consume('c1', { expectedSubjectType: 'end_user' }))
    ).rejects.toThrow('Wallet instance mismatch');
    expect((state.data.get('code:c1') as { used: boolean }).used).toBe(false);
  });

  it('an administrator code under a different instance key still redeems (logged, D3)', async () => {
    const { store } = newStore();
    const warn = vi.spyOn((store as unknown as { log: { warn: () => void } }).log, 'warn');
    await store.storeCodeRpc(
      adminRequest('c1', { purpose: 'admin_credential', walletInstanceKeyThumbprint: PAR_KEY })
    );
    await expect(
      store.consumeCodeRpc(
        consume('c1', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: OTHER_KEY })
      )
    ).resolves.toMatchObject({ purpose: 'admin_credential' });
    expect(warn).toHaveBeenCalledWith('wallet_instance_key_changed', {
      purpose: 'admin_credential',
      clientId: 'keyring-wallet',
    });
    // Neither thumbprint appears in the log.
    expect(JSON.stringify(warn.mock.calls)).not.toContain(PAR_KEY);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(OTHER_KEY);
  });

  it('does not log when the instance key is the same or the PAR had none', async () => {
    const { store } = newStore();
    const warn = vi.spyOn((store as unknown as { log: { warn: () => void } }).log, 'warn');
    await store.storeCodeRpc(
      adminRequest('c1', { purpose: 'admin_credential', walletInstanceKeyThumbprint: PAR_KEY })
    );
    await store.consumeCodeRpc(
      consume('c1', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: PAR_KEY })
    );
    await store.storeCodeRpc(adminRequest('c2', { purpose: 'admin_credential' }));
    await store.consumeCodeRpc(
      consume('c2', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: OTHER_KEY })
    );
    expect(warn.mock.calls.map((call) => call[0])).not.toContain('wallet_instance_key_changed');
  });

  it('a refused presenter does not replay-revoke: a used code refused by the grant check returns no replay data', async () => {
    const { store } = newStore();
    await store.storeCodeRpc(adminRequest('c1', { purpose: 'admin_credential' }));
    await store.consumeCodeRpc(
      consume('c1', {
        expectedGrants: [ADMIN],
        accessTokenJti: 'jti-1',
        expectedSubjectType: 'admin_user',
      })
    );
    // An ordinary client (end_user, no grants) presents the spent wallet code: subject mismatch,
    // exactly as today, and no replay metadata (nothing to revoke) is handed out.
    await expect(
      store.consumeCodeRpc(consume('c1', { expectedSubjectType: 'end_user' }))
    ).rejects.toThrow('subject type mismatch');
    // A wallet-side replay of the same code still reports the token to revoke (today's behaviour).
    const replay = await store.consumeCodeRpc(
      consume('c1', { expectedGrants: [ADMIN], expectedSubjectType: 'admin_user' })
    );
    expect(replay.replayAttack).toEqual({ accessTokenJti: 'jti-1', refreshTokenJti: undefined });
  });

  it('concurrent consume of one code with two different instance keys: exactly one outcome, single use kept', async () => {
    const { store } = newStore();
    await store.storeCodeRpc(identityRequest('c1'));
    const results = await Promise.allSettled([
      store.consumeCodeRpc(
        consume('c1', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: PAR_KEY })
      ),
      store.consumeCodeRpc(
        consume('c1', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: OTHER_KEY })
      ),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{
      replayAttack?: unknown;
    }>;
    expect(winner.value.replayAttack).toBeUndefined();
    // Spent now: a second presentation with the right key is a replay, not a second token.
    const again = await store.consumeCodeRpc(
      consume('c1', { expectedGrants: grants, presentedWalletInstanceKeyThumbprint: PAR_KEY })
    );
    expect(again.replayAttack).toBeDefined();
  });
});
