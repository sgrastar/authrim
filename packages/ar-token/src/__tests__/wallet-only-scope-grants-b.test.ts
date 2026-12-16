/**
 * Wallet-only scopes are refused for the client credentials grant and Native SSO (the grants that
 * run over the nativesso harness). Unrelated scopes are unaffected.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseJsonResponse } from './helpers/mocks';
import type { Harness } from './helpers/mut-nativesso-harness';
import {
  nativeSSOContext,
  setupNativeSSO,
  type NativeSSOErrorBody,
} from './helpers/mut-nativesso-fixtures';
import { requestClientCredentials, setupM2MClient } from './helpers/mut-clientcreds-fixtures';

const mocks = await vi.hoisted(async () => {
  const { createHarnessMocks } = await import('./helpers/mut-nativesso-harness');
  return createHarnessMocks();
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const { arLibCoreMock } = await import('./helpers/mut-nativesso-harness');
  return arLibCoreMock(await importOriginal(), mocks);
});

vi.mock('jose', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  importPKCS8: vi.fn().mockResolvedValue({ type: 'private' }),
  importJWK: vi.fn().mockResolvedValue({ type: 'public' }),
}));

import { tokenHandler } from '../token';
import { setupHarness } from './helpers/mut-nativesso-harness';

const ADMIN = 'authrim_admin_credential';
const IDENTITY = 'authrim_identity_credential';
const REFUSAL_TEXT = 'Scope not allowed for this client';
const SCOPES = [`openid ${ADMIN}`, `openid ${IDENTITY}`, `openid\t${IDENTITY}`];

let harness: Harness;
beforeEach(() => {
  harness = setupHarness(mocks);
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('client credentials grant', () => {
  const request = (overrides: Record<string, string | undefined>) =>
    requestClientCredentials(harness, tokenHandler, overrides);

  it.each(SCOPES)(
    'refuses the requested scope %j, with or without a scope policy',
    async (scope) => {
      for (const policy of [
        { allowed_scopes: undefined },
        { allowed_scopes: ['openid', ADMIN, IDENTITY] },
      ]) {
        setupM2MClient(mocks, policy);
        const { response, body } = await request({ scope });
        expect(response.status).toBe(400);
        expect(body).toEqual({ error: 'invalid_scope', error_description: REFUSAL_TEXT });
      }
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    }
  );

  it('refuses a default scope that is a wallet scope when none is requested', async () => {
    setupM2MClient(mocks, { default_scope: ADMIN, allowed_scopes: undefined });
    const { response, body } = await request({ scope: undefined });
    expect(response.status).toBe(400);
    expect(body).toMatchObject({ error: 'invalid_scope' });
  });

  it('still issues for unrelated scopes', async () => {
    setupM2MClient(mocks, { allowed_scopes: undefined });
    const { response, body } = await request({ scope: 'api:read reports:read' });
    expect(response.status).toBe(200);
    expect(body.scope).toBe('api:read reports:read');
  });
});

describe('Native SSO token exchange', () => {
  async function exchange(overrides: Record<string, string | undefined> = {}) {
    const response = await tokenHandler(nativeSSOContext(harness, overrides));
    return {
      response,
      body: await parseJsonResponse<NativeSSOErrorBody & Record<string, unknown>>(response),
    };
  }

  it.each(SCOPES)('refuses an ID token scope %j that would be inherited', async (scope) => {
    setupNativeSSO(mocks, harness, { scope }, { allowed_scopes: undefined });
    const { response, body } = await exchange({ scope: undefined });
    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_scope');
    // A tab inside the ID token scope is not split here and fails the openid check instead.
    if (!scope.includes('\t')) expect(body.error_description).toBe(REFUSAL_TEXT);
    expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
  });

  it('still issues for unrelated scopes', async () => {
    setupNativeSSO(mocks, harness, { scope: 'openid profile' }, { allowed_scopes: undefined });
    const { response, body } = await exchange({ scope: undefined });
    expect(response.status).toBe(200);
    expect(body.scope).toBe('openid profile');
  });
});
