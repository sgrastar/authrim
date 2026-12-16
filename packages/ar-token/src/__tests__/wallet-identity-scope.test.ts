/**
 * Phase 1B, B0 and B1: the identity credential scope at the token endpoint. A wallet never gets a
 * grant for it (the scope is not enabled), and an ordinary client is refused it. B0 characterised
 * the second as accepted; B1 flipped that test on purpose (the scope is wallet-only for everyone
 * else), nothing else here changed.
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
import { describe, it, expect, beforeEach } from 'vitest';
import { createAuthCodeData, createPublicClient } from './helpers/fixtures';
import type { MockEnv } from './helpers/mocks';

const IDENTITY_SCOPE = 'authrim_identity_credential';
const REDIRECT = 'https://wallet.example.com/cb';

let env: MockEnv;

beforeEach(() => {
  env = resetHarness();
});

describe('identity credential scope at the token endpoint', () => {
  it('refuses an ordinary client a code that carries the scope (B1: it was redeemed before)', async () => {
    const client = postClient();
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: `openid ${IDENTITY_SCOPE}` });
    useCodeStore(env, data);
    const result = await postToken(env, codeRequest(client, data));
    expectOAuthError(result, 400, 'invalid_scope', 'Authorization grant scope is not allowed');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('refuses a wallet a code for the scope, alone or with the administrator scope', async () => {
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
    for (const scope of [IDENTITY_SCOPE, `authrim_admin_credential ${IDENTITY_SCOPE}`]) {
      const store = useCodeStore(
        env,
        createAuthCodeData({ scope, redirectUri: REDIRECT, dpopJkt: 'jkt-1' })
      );
      const result = await postToken(
        env,
        {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: REDIRECT,
          client_id: wallet.client_id,
        },
        {
          'oauth-client-attestation': 'attestation.jwt.value',
          'oauth-client-attestation-pop': 'pop.jwt.value',
          DPoP: 'dpop-proof',
        }
      );
      expectOAuthError(
        result,
        400,
        'invalid_grant',
        'Authorization code is not valid for this client'
      );
      expect(store.consumeCodeRpc).toHaveBeenCalled();
    }
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });
});
