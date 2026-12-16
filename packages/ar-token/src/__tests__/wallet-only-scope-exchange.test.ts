/**
 * Wallet-only scopes are refused for RFC 8693 token exchange, whether requested or inherited from
 * the subject token (an exchange must not turn a wallet's token into an ordinary client's).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SERVICE_CLIENT,
  baseClient,
  body,
  exchangeContext,
  issuedClaims,
  keyEnv,
  m,
  resetExchange,
  userSubject,
} from './helpers/mut-exchange-harness';

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const h = await import('./helpers/mut-exchange-harness');
  return h.mockCore(await importOriginal());
});
vi.mock('../external-id-jag-verifier', async () =>
  (await import('./helpers/mut-exchange-harness')).mockJagVerifier()
);

import { tokenHandler } from '../token';

const ADMIN = 'authrim_admin_credential';
const IDENTITY = 'authrim_identity_credential';
const SCOPES = [`openid ${ADMIN}`, `openid ${IDENTITY}`, `openid\t${IDENTITY}`];

async function exchange(bodyOverrides: Record<string, unknown> = {}): Promise<Response> {
  return tokenHandler(exchangeContext(bodyOverrides, { env: await keyEnv() }));
}

function noScopePolicy(): void {
  m.getClientCached.mockImplementation(async (_c: unknown, _e: unknown, id: string) =>
    id === SERVICE_CLIENT ? baseClient({ allowed_scopes: undefined }) : null
  );
}

beforeEach(() => resetExchange());

describe('token exchange and wallet-only scopes', () => {
  it.each(SCOPES)('refuses a subject token scope %j that would be inherited', async (scope) => {
    noScopePolicy();
    m.parseToken.mockReturnValue(userSubject({ scope }));
    const response = await exchange();
    expect(response.status).toBe(400);
    expect(await body(response)).toEqual({
      error: 'invalid_scope',
      error_description: 'Scope not allowed for this client',
    });
    expect(m.createAccessToken).not.toHaveBeenCalled();
  });

  it.each([ADMIN, IDENTITY])('refuses an explicitly requested %s', async (wallet) => {
    noScopePolicy();
    m.parseToken.mockReturnValue(userSubject({ scope: `openid ${wallet}` }));
    const response = await exchange({ scope: wallet });
    expect(response.status).toBe(400);
    expect((await body(response)).error).toBe('invalid_scope');
  });

  it('still exchanges for unrelated scopes', async () => {
    noScopePolicy();
    m.parseToken.mockReturnValue(userSubject({ scope: 'openid profile' }));
    const response = await exchange({ scope: 'profile' });
    expect(response.status).toBe(200);
    expect(issuedClaims().scope).toBe('profile');
  });
});
