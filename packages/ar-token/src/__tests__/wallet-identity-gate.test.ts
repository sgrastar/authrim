/**
 * Phase 1B, B1: with end-user issuance switched on inside the test only, the token endpoint still
 * issues nothing for a code that is not an identity grant (here: one with no purpose, as an old
 * end-user code is), and an ordinary client never redeems a wallet scope. B5 (wallet-grant-shared
 * test) covers the identity grant itself.
 */
import {
  mocks,
  walletAuth,
  resetHarness,
  useCodeStore,
  postClient,
  postToken,
  codeRequest,
  expectOAuthError,
} from './helpers/mut-authcode-harness';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { walletScopeAllowed } from '@authrim/ar-lib-core';
import { createAuthCodeData, createPublicClient } from './helpers/fixtures';
import type { MockEnv } from './helpers/mocks';

const availability = vi.hoisted(() => ({ endUser: false }));
vi.mock('../../../ar-lib-core/src/vc/credential-issuance-settings', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, isEndUserHaipIssuanceAvailable: () => availability.endUser };
});

const IDENTITY_SCOPE = 'authrim_identity_credential';
const REDIRECT = 'https://wallet.example.com/cb';
const attestation = {
  'oauth-client-attestation': 'attestation.jwt.value',
  'oauth-client-attestation-pop': 'pop.jwt.value',
  DPoP: 'dpop-proof',
};

let env: MockEnv;

beforeEach(() => {
  env = resetHarness();
  availability.endUser = true;
});

describe('identity credential scope at the token endpoint, end-user issuance on (test switch)', () => {
  it('has the switch on for the module graph the token endpoint uses', () => {
    expect(walletScopeAllowed(IDENTITY_SCOPE)).toBe(true);
    availability.endUser = false;
    expect(walletScopeAllowed(IDENTITY_SCOPE)).toBe(false);
  });

  it('still refuses an ordinary client a code that carries the scope', async () => {
    const client = postClient();
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: `openid ${IDENTITY_SCOPE}` });
    useCodeStore(env, data);
    const result = await postToken(env, codeRequest(client, data));
    expectOAuthError(result, 400, 'invalid_scope', 'Authorization grant scope is not allowed');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('issues a wallet no token for a code that carries the scope (the grant is the administrator one)', async () => {
    const wallet = createPublicClient({
      client_id: 'keyring-wallet',
      token_endpoint_auth_method: 'attest_jwt_client_auth',
      dpop_bound_access_tokens: true,
      grant_types: ['authorization_code'],
      redirect_uris: [REDIRECT],
      require_pkce: false,
    });
    mocks.getClientCached.mockResolvedValue(wallet);
    mocks.extractDPoPProof.mockReturnValue('dpop-proof');
    mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 'jkt-1' });
    walletAuth.authenticate.mockResolvedValue({ ok: true, client: wallet });
    const store = useCodeStore(
      env,
      createAuthCodeData({ scope: IDENTITY_SCOPE, redirectUri: REDIRECT, dpopJkt: 'jkt-1' })
    );
    const result = await postToken(
      env,
      {
        grant_type: 'authorization_code',
        code: 'valid-auth-code',
        redirect_uri: REDIRECT,
        client_id: wallet.client_id,
      },
      attestation
    );
    expectOAuthError(
      result,
      400,
      'invalid_grant',
      'Authorization code is not valid for this client'
    );
    // Both wallet grants are enabled, so the store is asked for either (no single subject type);
    // this code carries no purpose and is not an identity grant: refused after the store.
    const [consumeRequest] = store.consumeCodeRpc.mock.calls[0] as [Record<string, unknown>];
    expect(consumeRequest).not.toHaveProperty('expectedSubjectType');
    expect(consumeRequest.expectedGrants).toHaveLength(2);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });
});
