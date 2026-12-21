/**
 * Phase 1C, C10: the end user's identity credential at /authorize, handler by handler. Every
 * refusal, the consent round trip, the digest comparison, the order (audit, then the code; the
 * pushed request last) and what the code and the challenge hold.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import {
  MDL_CREDENTIAL_CONFIGURATION_ID,
  MDL_CREDENTIAL_SCOPE,
  type Env,
} from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  audit: vi.fn(),
  storeChallengeRpc: vi.fn(),
  consumeRequestRpc: vi.fn(),
  storeCodeRpc: vi.fn(),
  order: [] as string[],
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getChallengeStoreByChallengeId: vi.fn(async () => ({
      storeChallengeRpc: mocks.storeChallengeRpc,
      deleteChallengeRpc: vi.fn(async () => ({ deleted: true })),
    })),
    getPARRequestStoreByUri: vi.fn(() => ({
      stub: { consumeRequestRpc: mocks.consumeRequestRpc },
    })),
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: { execute: vi.fn() } })),
    parsePARRequestUri: vi.fn(() => ({ shard: 0 })),
    getShardCount: vi.fn(async () => 0),
    resolveEffectiveSettings: vi.fn(async () => ({
      'oauth.auth_code_ttl': 120,
      'oauth.max_codes_per_user': 50,
    })),
  };
});
vi.mock('../credential-consent-shared', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prepareCredentialConsent: mocks.prepare,
  writeCredentialConsentAudit: mocks.audit,
}));

import {
  END_USER_CREDENTIAL_DEFAULT_MAX_AGE_SECONDS,
  endUserCredentialAuthTimeIsFresh,
  endUserCredentialSignInFloorMs,
  effectiveEndUserCredentialMaxAge,
  handleEndUserCredentialAuthorize,
  type EndUserCredentialAuthorizeInput,
} from '../end-user-credential-authorize';

const ISSUER = 'https://op.example.com';
const REDIRECT = 'https://wallet.example.com/cb';
const SCOPE = 'authrim_identity_credential';
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);
const THUMBPRINT = 'T'.repeat(43);

const ready = (overrides: Record<string, unknown> = {}) => ({
  kind: 'ready',
  policyRevision: 5,
  claimsDigest: DIGEST,
  claimsDigestKeyGeneration: 2,
  claims: [
    { name: 'given_name', value: 'Ada', included: true },
    { name: 'family_name', value: 'Lovelace', included: true },
    { name: 'email', included: false },
    { name: 'birthdate', included: false },
  ],
  includedClaims: ['given_name', 'family_name'],
  ...overrides,
});

const confirmedBlock = (overrides: Record<string, unknown> = {}) => ({
  configuration_id: 'AuthrimIdentityCredential',
  wallet_client_id: 'keyring-wallet',
  wallet_label: 'Keyring',
  round: 1,
  validity_days: 365,
  policy_revision: 5,
  claims_digest: DIGEST,
  claims_digest_key_generation: 2,
  consent_id: 'consent-1',
  ...overrides,
});

function input(
  overrides: Partial<EndUserCredentialAuthorizeInput> = {}
): EndUserCredentialAuthorizeInput {
  return {
    tenantId: 'default',
    clientId: 'keyring-wallet',
    requestUri: 'urn:ietf:params:oauth:request_uri:par_x',
    redirectUri: REDIRECT,
    state: 'wallet-state',
    responseType: 'code',
    responseMode: undefined,
    codeChallenge: 'c'.repeat(43),
    codeChallengeMethod: 'S256',
    dpopJkt: 'K'.repeat(43),
    scope: SCOPE,
    resource: ISSUER,
    issuer: ISSUER,
    pushedSignedRequest: false,
    userId: 'user-1',
    sessionId: 'session-1',
    authTime: Math.floor(Date.now() / 1000) - 30,
    isGuestSession: false,
    walletLabel: 'Keyring',
    continuation: { client_id: 'keyring-wallet', par_request_uri: 'urn:x', max_age: '900' },
    confirmation: undefined,
    redirectToConsentUi: vi.fn(
      async (id: string) =>
        new Response(null, {
          status: 302,
          headers: { Location: `https://ui.example.com/consent?challenge_id=${id}` },
        })
    ),
    requestId: 'req-1',
    ...overrides,
  };
}

async function run(i: EndUserCredentialAuthorizeInput): Promise<Response> {
  const app = new Hono<{ Bindings: Env }>();
  app.get('/x', (c) => handleEndUserCredentialAuthorize(c, i));
  const env = {
    AUTH_CODE_STORE: {
      idFromName: (n: string) => n,
      get: () => ({ storeCodeRpc: mocks.storeCodeRpc }),
    },
    PAR_REQUEST_STORE: {},
  } as unknown as Env;
  return app.request('/x', {}, env);
}

const errorOf = (response: Response) => {
  const url = new URL(response.headers.get('Location') ?? '');
  return { origin: url.origin + url.pathname, params: url.searchParams };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.order.length = 0;
  mocks.prepare.mockResolvedValue(ready());
  mocks.storeChallengeRpc.mockResolvedValue(undefined);
  mocks.consumeRequestRpc.mockImplementation(async () => {
    mocks.order.push('consume');
    return { wallet_instance_key_thumbprint: THUMBPRINT };
  });
  mocks.audit.mockImplementation(async () => void mocks.order.push('audit'));
  mocks.storeCodeRpc.mockImplementation(async () => void mocks.order.push('code'));
});

describe('the default max_age (O1)', () => {
  it('is fifteen minutes, and a smaller request value wins', () => {
    expect(END_USER_CREDENTIAL_DEFAULT_MAX_AGE_SECONDS).toBe(900);
    expect(effectiveEndUserCredentialMaxAge(undefined)).toBe('900');
    expect(effectiveEndUserCredentialMaxAge('0')).toBe('0');
    expect(effectiveEndUserCredentialMaxAge('60')).toBe('60');
    expect(effectiveEndUserCredentialMaxAge('900')).toBe('900');
    expect(effectiveEndUserCredentialMaxAge('86400')).toBe('900');
    expect(effectiveEndUserCredentialMaxAge('abc')).toBe('900');
    expect(effectiveEndUserCredentialMaxAge('-1')).toBe('900');
  });
});

describe('the sign-in floor and freshness (O1, every path)', () => {
  const NOW = 1_800_000_000_000;

  it('puts the floor on the login challenge at the effective max_age, or at now for a fresh sign-in', () => {
    expect(endUserCredentialSignInFloorMs('900', false, NOW)).toBe(NOW - 900_000);
    expect(endUserCredentialSignInFloorMs('60', false, NOW)).toBe(NOW - 60_000);
    expect(endUserCredentialSignInFloorMs('900', true, NOW)).toBe(NOW);
    expect(endUserCredentialSignInFloorMs('0', false, NOW)).toBe(NOW);
  });

  it('judges the sign-in age against the effective max_age', () => {
    const authTime = NOW / 1000 - 600;
    expect(endUserCredentialAuthTimeIsFresh(authTime, undefined, NOW)).toBe(true);
    expect(endUserCredentialAuthTimeIsFresh(authTime, '900', NOW)).toBe(true);
    expect(endUserCredentialAuthTimeIsFresh(authTime, '300', NOW)).toBe(false);
    expect(endUserCredentialAuthTimeIsFresh(NOW / 1000 - 901, undefined, NOW)).toBe(false);
    expect(endUserCredentialAuthTimeIsFresh(NOW / 1000 - 901, '99999', NOW)).toBe(false);
  });

  it('refuses a stale sign-in with login_required before preparing or storing anything', async () => {
    const stale = Math.floor(Date.now() / 1000) - 1000;
    const response = await run(input({ authTime: stale }));
    expect(errorOf(response).params.get('error')).toBe('login_required');
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.storeChallengeRpc).not.toHaveBeenCalled();
  });

  it('refuses a sign-in older than a smaller request max_age', async () => {
    const response = await run(
      input({
        authTime: Math.floor(Date.now() / 1000) - 120,
        continuation: { client_id: 'keyring-wallet', par_request_uri: 'urn:x', max_age: '60' },
      })
    );
    expect(errorOf(response).params.get('error')).toBe('login_required');
  });

  it('refuses the return from consent when the sign-in went stale meanwhile: no code, nothing consumed', async () => {
    const response = await run(
      input({
        authTime: Math.floor(Date.now() / 1000) - 1000,
        confirmation: { userId: 'user-1', credential: confirmedBlock() },
      })
    );
    expect(errorOf(response).params.get('error')).toBe('login_required');
    expect(mocks.consumeRequestRpc).not.toHaveBeenCalled();
    expect(mocks.storeCodeRpc).not.toHaveBeenCalled();
  });
});

describe('refusals before anything is prepared', () => {
  it.each([
    ['a non-code response type', { responseType: 'token' }],
    ['a form_post response mode', { responseMode: 'form_post' }],
    ['plain PKCE', { codeChallengeMethod: 'plain' }],
    ['no code challenge', { codeChallenge: undefined }],
    ['another resource', { resource: 'https://other.example.com' }],
    ['another scope', { scope: `${SCOPE} openid` }],
  ])('redirects %s to the wallet as invalid_request', async (_label, overrides) => {
    const response = await run(input(overrides));
    const { origin, params } = errorOf(response);
    expect(origin).toBe(REDIRECT);
    expect(params.get('error')).toBe('invalid_request');
    expect(params.get('iss')).toBe(ISSUER);
    expect(params.get('state')).toBe('wallet-state');
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.consumeRequestRpc).not.toHaveBeenCalled();
  });

  it('refuses a guest session as access_denied and a missing sign-in time as login_required', async () => {
    expect(errorOf(await run(input({ isGuestSession: true }))).params.get('error')).toBe(
      'access_denied'
    );
    expect(errorOf(await run(input({ authTime: undefined }))).params.get('error')).toBe(
      'login_required'
    );
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
});

describe('the first pass: the consent screen', () => {
  it('stores a consent challenge with the digest and no claim value, and sends the user to the screen', async () => {
    const i = input();
    const response = await run(i);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toContain('ui.example.com/consent');
    expect(mocks.storeChallengeRpc).toHaveBeenCalledTimes(1);
    const stored = mocks.storeChallengeRpc.mock.calls[0]?.[0] as {
      type: string;
      userId: string;
      ttl: number;
      metadata: Record<string, unknown>;
    };
    expect(stored.type).toBe('consent');
    expect(stored.userId).toBe('user-1');
    expect(stored.metadata).toMatchObject({
      protocol: 'credential',
      session_id: 'session-1',
      sessionUserId: 'user-1',
      par_request_uri: 'urn:x',
      max_age: '900',
      credential: {
        configuration_id: 'AuthrimIdentityCredential',
        wallet_client_id: 'keyring-wallet',
        round: 1,
        claims_digest: DIGEST,
        claims_digest_key_generation: 2,
        policy_revision: 5,
      },
    });
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain('Ada');
    expect(serialized).not.toContain('Lovelace');
    // Nothing is consumed or issued before the user answers.
    expect(mocks.consumeRequestRpc).not.toHaveBeenCalled();
    expect(mocks.storeCodeRpc).not.toHaveBeenCalled();
  });

  it('shows a refusal screen (one way back) when the user cannot be issued the credential', async () => {
    mocks.prepare.mockResolvedValue({ kind: 'refusal', reason: 'no_claims' });
    const response = await run(input());
    expect(response.headers.get('Location')).toContain('ui.example.com/consent');
    const stored = mocks.storeChallengeRpc.mock.calls[0]?.[0] as {
      metadata: { credential: Record<string, unknown> };
    };
    expect(stored.metadata.credential.refusal).toBe('no_claims');
    expect(stored.metadata.credential.claims_digest).toBeUndefined();
  });

  it('sends the wallet invalid_scope when the tenant no longer offers it', async () => {
    mocks.prepare.mockResolvedValue({ kind: 'scope_unavailable' });
    expect(errorOf(await run(input())).params.get('error')).toBe('invalid_scope');
    expect(mocks.storeChallengeRpc).not.toHaveBeenCalled();
  });

  it('sends the wallet temporarily_unavailable when the preparation cannot be answered', async () => {
    mocks.prepare.mockResolvedValue({ kind: 'retry' });
    expect(errorOf(await run(input())).params.get('error')).toBe('temporarily_unavailable');
  });

  it('sends the wallet server_error when the challenge cannot be stored', async () => {
    mocks.storeChallengeRpc.mockRejectedValue(new Error('down'));
    expect(errorOf(await run(input())).params.get('error')).toBe('server_error');
  });
});

describe('back from the screen: the code', () => {
  const confirmation = (block: Record<string, unknown> = confirmedBlock(), userId = 'user-1') => ({
    userId,
    credential: block,
  });

  it('stores the code with what was consented to, after the audit and after consuming the pushed request', async () => {
    const response = await run(input({ confirmation: confirmation(), pushedSignedRequest: true }));
    const { origin, params } = errorOf(response);
    expect(origin).toBe(REDIRECT);
    expect(params.get('code')).toBeTruthy();
    expect(params.get('state')).toBe('wallet-state');
    expect(params.get('iss')).toBe(ISSUER);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.order).toEqual(['consume', 'audit', 'code']);
    const code = mocks.storeCodeRpc.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(code).toMatchObject({
      userId: 'user-1',
      clientId: 'keyring-wallet',
      scope: SCOPE,
      subjectType: 'end_user',
      purpose: 'end_user_identity_credential',
      dpopJkt: 'K'.repeat(43),
      resource: ISSUER,
      walletInstanceKeyThumbprint: THUMBPRINT,
      claimsDigest: DIGEST,
      claimsDigestKeyGeneration: 2,
      policyRevision: 5,
      consentId: 'consent-1',
      pushedSignedRequest: true,
    });
    expect(JSON.stringify(code)).not.toContain('Ada');
    const auditCall = mocks.audit.mock.calls[0]?.[1] as {
      event: string;
      id: string;
      payload: Record<string, unknown>;
    };
    expect(auditCall.event).toBe('credential.consent.granted');
    expect(auditCall.id).toBe('consent-1:granted');
    expect(auditCall.payload.claim_names).toEqual(['given_name', 'family_name']);
    expect(JSON.stringify(auditCall)).not.toContain('Ada');
    expect(JSON.stringify(auditCall)).not.toContain(DIGEST);
  });

  it('writes the code request of the golden (the end-user chain test of ar-token redeems exactly it)', async () => {
    await run(input({ confirmation: confirmation() }));
    const { code, authTime, ...request } = mocks.storeCodeRpc.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(typeof code).toBe('string');
    expect(typeof authTime).toBe('number');
    const golden: unknown = JSON.parse(
      readFileSync(
        new URL('./__golden__/end-user-code-store-request.json', import.meta.url),
        'utf8'
      )
    );
    expect(request).toEqual(golden);
  });

  it("stores the session's grant bound with the code (A0 Tier 1), and none without one", async () => {
    await run(input({ confirmation: confirmation(), sessionGrantBound: 7_001 }));
    expect(mocks.storeCodeRpc.mock.calls[0]?.[0]).toMatchObject({
      bound: { kind: 'bound', ms: 7_001 },
    });
    mocks.storeCodeRpc.mockClear();
    await run(input({ confirmation: confirmation() }));
    expect(mocks.storeCodeRpc.mock.calls[0]?.[0]).not.toHaveProperty('bound');
  });

  it('does not issue a code when the audit cannot be written', async () => {
    mocks.audit.mockRejectedValue(new Error('db down'));
    const response = await run(input({ confirmation: confirmation() }));
    expect(errorOf(response).params.get('error')).toBe('server_error');
    expect(mocks.storeCodeRpc).not.toHaveBeenCalled();
  });

  it('refuses a confirmation of another user or another wallet', async () => {
    for (const c of [
      confirmation(confirmedBlock(), 'someone-else'),
      confirmation(confirmedBlock({ wallet_client_id: 'other-wallet' })),
    ]) {
      const response = await run(input({ confirmation: c }));
      expect(errorOf(response).params.get('error')).toBe('invalid_request');
    }
    expect(mocks.consumeRequestRpc).not.toHaveBeenCalled();
    expect(mocks.storeCodeRpc).not.toHaveBeenCalled();
  });

  it('treats a confirmation that is not a valid approval as no approval at all (back to the screen)', async () => {
    for (const bad of [
      {},
      confirmedBlock({ consent_id: '' }),
      confirmedBlock({ claims_digest: 'zz' }),
    ]) {
      mocks.storeChallengeRpc.mockClear();
      const response = await run(input({ confirmation: { userId: 'user-1', credential: bad } }));
      expect(response.headers.get('Location')).toContain('ui.example.com/consent');
      expect(mocks.storeChallengeRpc).toHaveBeenCalledTimes(1);
    }
    expect(mocks.consumeRequestRpc).not.toHaveBeenCalled();
    expect(mocks.storeCodeRpc).not.toHaveBeenCalled();
  });

  it.each([
    ['a changed digest', { claimsDigest: OTHER_DIGEST }],
    ['a changed key generation', { claimsDigestKeyGeneration: 3 }],
    ['an older policy revision than the one shown', { policyRevision: 4 }],
  ])('shows the user the new values again after %s, consuming nothing', async (_label, change) => {
    mocks.prepare.mockResolvedValue(ready(change));
    const response = await run(input({ confirmation: confirmation() }));
    expect(response.headers.get('Location')).toContain('ui.example.com/consent');
    const stored = mocks.storeChallengeRpc.mock.calls[0]?.[0] as {
      metadata: { credential: { round: number } };
    };
    expect(stored.metadata.credential.round).toBe(2);
    expect(mocks.consumeRequestRpc).not.toHaveBeenCalled();
    expect(mocks.storeCodeRpc).not.toHaveBeenCalled();
  });

  it('accepts a newer policy revision and records it on the code', async () => {
    mocks.prepare.mockResolvedValue(ready({ policyRevision: 9 }));
    await run(input({ confirmation: confirmation() }));
    expect(
      (mocks.storeCodeRpc.mock.calls[0]?.[0] as { policyRevision: number }).policyRevision
    ).toBe(9);
  });

  it('gives up after the third round of changed details', async () => {
    mocks.prepare.mockResolvedValue(ready({ claimsDigest: OTHER_DIGEST }));
    const response = await run(input({ confirmation: confirmation(confirmedBlock({ round: 3 })) }));
    expect(errorOf(response).params.get('error')).toBe('temporarily_unavailable');
    expect(mocks.storeChallengeRpc).not.toHaveBeenCalled();
  });

  it('fails closed when the preparation is no longer ready', async () => {
    mocks.prepare.mockResolvedValue({ kind: 'retry' });
    expect(errorOf(await run(input({ confirmation: confirmation() }))).params.get('error')).toBe(
      'temporarily_unavailable'
    );
    mocks.prepare.mockResolvedValue({ kind: 'scope_unavailable' });
    expect(errorOf(await run(input({ confirmation: confirmation() }))).params.get('error')).toBe(
      'invalid_scope'
    );
    expect(mocks.storeCodeRpc).not.toHaveBeenCalled();
  });

  it('fails when the pushed request is gone or has no instance key, and stores no code', async () => {
    mocks.consumeRequestRpc.mockRejectedValueOnce(new Error('gone'));
    expect(errorOf(await run(input({ confirmation: confirmation() }))).params.get('error')).toBe(
      'invalid_request'
    );
    mocks.consumeRequestRpc.mockResolvedValueOnce({});
    expect(errorOf(await run(input({ confirmation: confirmation() }))).params.get('error')).toBe(
      'invalid_request'
    );
    expect(mocks.storeCodeRpc).not.toHaveBeenCalled();
  });

  it('fails with server_error when the code cannot be stored', async () => {
    mocks.storeCodeRpc.mockRejectedValue(new Error('down'));
    expect(errorOf(await run(input({ confirmation: confirmation() }))).params.get('error')).toBe(
      'server_error'
    );
  });

  it('passes the mDL configurationId to writeCredentialConsentAudit on grant', async () => {
    const mdlConfirmation = confirmation(
      confirmedBlock({ configuration_id: MDL_CREDENTIAL_CONFIGURATION_ID })
    );
    const response = await run(
      input({
        scope: MDL_CREDENTIAL_SCOPE,
        confirmation: mdlConfirmation,
      })
    );
    expect(response.status).toBe(302);
    const grantAudit = mocks.audit.mock.calls.at(-1)?.[1] as {
      event: string;
      configurationId?: string;
    };
    expect(grantAudit.event).toBe('credential.consent.granted');
    expect(grantAudit.configurationId).toBe(MDL_CREDENTIAL_CONFIGURATION_ID);
  });
});
