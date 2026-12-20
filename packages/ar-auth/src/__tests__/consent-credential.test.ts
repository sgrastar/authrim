/**
 * Phase 1C, C11: the consent screen's answers for an identity credential (GET and POST), with
 * the issuer's preparation, the challenge store and the confirmation challenge mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { MDL_CREDENTIAL_CONFIGURATION_ID, type Env } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  audit: vi.fn(),
  consumeChallengeRpc: vi.fn(),
  storeChallengeRpc: vi.fn(),
  createConfirmation: vi.fn(),
  changed: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    resolveAccountDataContextFromHono: vi.fn(async () => ({})),
    createAccountAuthContextFromHono: vi.fn(() => ({ coreAdapter: {} })),
    createPIIContextFromHono: vi.fn(() => ({ defaultPiiAdapter: {} })),
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: {} })),
    getConsentUserInfo: vi.fn(async () => ({
      id: 'user-1',
      email: 'ada@example.com',
      name: 'Ada',
    })),
    getChallengeStoreByChallengeId: vi.fn(async () => ({
      consumeChallengeRpc: mocks.consumeChallengeRpc,
      storeChallengeRpc: mocks.storeChallengeRpc,
    })),
  };
});
vi.mock('../credential-consent-shared', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prepareCredentialConsent: mocks.prepare,
  writeCredentialConsentAudit: mocks.audit,
}));
vi.mock('../consent', () => ({
  changedConsentDocument: mocks.changed,
  createConsentConfirmationChallenge: mocks.createConfirmation,
}));

import { credentialConsentGet, credentialConsentPost } from '../consent-credential';
import { credentialPresentationKey } from '../credential-consent-shared';

interface ScreenBody {
  protocol: string;
  scopes: unknown[];
  client: { client_name: string };
  credential_consent: {
    wallet_name: string;
    issuer: string;
    validity_days: number;
    claims: unknown[];
    presentation_key?: string;
    refusal?: string;
  };
}

const DIGEST = 'a'.repeat(64);
const block = (overrides: Record<string, unknown> = {}) => ({
  configuration_id: 'AuthrimIdentityCredential',
  wallet_client_id: 'keyring-wallet',
  wallet_label: 'Keyring',
  round: 1,
  validity_days: 365,
  policy_revision: 5,
  claims_digest: DIGEST,
  claims_digest_key_generation: 2,
  ...overrides,
});
const metadata = (credential: Record<string, unknown> = block()) => ({
  credential,
  session_id: 'session-1',
  issuer: 'https://op.example.com',
  redirect_uri: 'https://wallet.example.com/cb',
  state: 'wallet-state',
  par_request_uri: 'urn:x',
  client_id: 'keyring-wallet',
});
const challenge = (credential?: Record<string, unknown>) =>
  ({
    userId: 'user-1',
    metadata: metadata(credential),
    expiresAt: Date.now() + 60_000,
  }) as never;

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

async function readJson<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

async function get(ch = challenge()) {
  const app = new Hono<{ Bindings: Env }>();
  app.get('/c', (c) => credentialConsentGet(c, 'challenge-1', ch));
  return app.request('/c', {}, {});
}
const KEY = await credentialPresentationKey('challenge-1', DIGEST, 2);

async function post(approved: boolean, ch = challenge(), presentationKey: string | null = KEY) {
  const app = new Hono<{ Bindings: Env }>();
  app.post('/c', (c) =>
    credentialConsentPost(c, 'challenge-1', ch, {
      approved,
      presentationKey: presentationKey ?? undefined,
    })
  );
  return app.request('/c', { method: 'POST' }, { ISSUER_URL: 'https://op.example.com' });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prepare.mockResolvedValue(ready());
  mocks.audit.mockResolvedValue(undefined);
  mocks.consumeChallengeRpc.mockResolvedValue({ userId: 'user-1', metadata: metadata() });
  mocks.storeChallengeRpc.mockResolvedValue(undefined);
  mocks.createConfirmation.mockResolvedValue({ id: 'confirm-1', browserBinding: 'binding-1' });
  mocks.changed.mockImplementation(async (c: { json: (b: unknown, s: number) => Response }) =>
    c.json({ error: 'document_changed', error_details: { refresh_consent: true } }, 409)
  );
});

describe('GET: what the screen shows', () => {
  it('shows the wallet, the issuer, the claims with their values (only the included ones), no store', async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = await readJson<ScreenBody>(response);
    expect(body.protocol).toBe('credential');
    expect(body.scopes).toEqual([]);
    expect(body.client.client_name).toBe('Keyring');
    expect(body.credential_consent.wallet_name).toBe('Keyring');
    expect(body.credential_consent.issuer).toBe('https://op.example.com');
    expect(body.credential_consent.validity_days).toBe(365);
    expect(body.credential_consent.claims).toEqual([
      { name: 'given_name', value: 'Ada', included: true },
      { name: 'family_name', value: 'Lovelace', included: true },
      { name: 'email', included: false },
      { name: 'birthdate', included: false },
    ]);
    expect(body.credential_consent.refusal).toBeUndefined();
  });

  it("shows no values and says the details changed when the digest is no longer the challenge's", async () => {
    mocks.prepare.mockResolvedValue(ready({ claimsDigest: 'b'.repeat(64) }));
    const body = await readJson<ScreenBody>(await get());
    expect(body.credential_consent.refusal).toBe('claims_changed');
    expect(body.credential_consent.claims).toEqual([]);
    expect(JSON.stringify(body)).not.toContain('Lovelace');
  });

  it('shows a refusal challenge without asking the issuer', async () => {
    const body = await readJson<ScreenBody>(
      await get(challenge({ ...block(), refusal: 'no_claims', claims_digest: undefined }))
    );
    expect(body.credential_consent.refusal).toBe('no_claims');
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'retry' }, 'unavailable'],
    [{ kind: 'scope_unavailable' }, 'not_eligible'],
    [{ kind: 'refusal', reason: 'no_claims' }, 'no_claims'],
  ])('maps %j to the %s refusal', async (prepared, refusal) => {
    mocks.prepare.mockResolvedValue(prepared);
    const body = await readJson<ScreenBody>(await get());
    expect(body.credential_consent.refusal).toBe(refusal);
    expect(body.credential_consent.claims).toEqual([]);
  });

  it('refuses a challenge without a valid credential block', async () => {
    const response = await get(challenge({ configuration_id: 'x' }));
    expect(response.status).toBe(400);
  });
});

describe('the presentation key', () => {
  it('comes with the values and nowhere else', async () => {
    const shown = await readJson<ScreenBody>(await get());
    expect(shown.credential_consent.presentation_key).toBe(KEY);
    expect(JSON.stringify(shown)).not.toContain(DIGEST);
    // Not with a refusal, nor when the details changed since the challenge was made.
    const refused = await readJson<ScreenBody>(
      await get(challenge({ ...block(), refusal: 'no_claims', claims_digest: undefined }))
    );
    expect(refused.credential_consent.presentation_key).toBeUndefined();
    mocks.prepare.mockResolvedValue(ready({ claimsDigest: 'b'.repeat(64) }));
    const changed = await readJson<ScreenBody>(await get());
    expect(changed.credential_consent.presentation_key).toBeUndefined();
  });

  it('is bound to the challenge and the claim set', async () => {
    expect(await credentialPresentationKey('challenge-2', DIGEST, 2)).not.toBe(KEY);
    expect(await credentialPresentationKey('challenge-1', 'b'.repeat(64), 2)).not.toBe(KEY);
    expect(await credentialPresentationKey('challenge-1', DIGEST, 3)).not.toBe(KEY);
  });

  it.each([
    ['missing', null],
    ['wrong', 'f'.repeat(64)],
    ["another challenge's", 'a1'.repeat(32)],
  ])('refuses an approval with the key %s, keeping the challenge', async (_label, key) => {
    const response = await post(true, challenge(), key);
    expect(response.status).toBe(400);
    expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
    expect(mocks.createConfirmation).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it('is not needed to deny', async () => {
    expect((await post(false, challenge(), null)).status).toBe(200);
  });
});

describe('POST: approve', () => {
  it('hands the approval to /authorize through a confirmation challenge, with a new consent id and the digest shown', async () => {
    const response = await post(true);
    expect(response.status).toBe(200);
    const body = await readJson<{ redirect_url: string }>(response);
    const url = new URL(body.redirect_url);
    expect(url.pathname).toBe('/authorize');
    expect(url.searchParams.get('_consent_confirmation_challenge')).toBe('confirm-1');
    expect(response.headers.get('Set-Cookie')).toContain('binding-1');
    expect(mocks.consumeChallengeRpc).toHaveBeenCalledTimes(1);
    const args = mocks.createConfirmation.mock.calls[0] as unknown[];
    expect(args[2]).toBe('user-1');
    expect(args[3]).toBe('session-1');
    expect(args[6]).toBe(0);
    expect(args[7]).toEqual([]);
    const credential = args[9] as Record<string, unknown>;
    expect(credential).toMatchObject({ claims_digest: DIGEST, claims_digest_key_generation: 2 });
    expect(typeof credential.consent_id).toBe('string');
    expect(JSON.stringify(args)).not.toContain('Lovelace');
  });

  it('gives each approval its own consent id', async () => {
    await post(true);
    await post(true);
    const ids = mocks.createConfirmation.mock.calls.map(
      (call) => (call[9] as { consent_id: string }).consent_id
    );
    expect(new Set(ids).size).toBe(2);
  });

  it('does not approve what is no longer what was shown, keeping the challenge', async () => {
    mocks.prepare.mockResolvedValue({ kind: 'refusal', reason: 'no_claims' });
    const response = await post(true);
    expect(response.status).toBe(409);
    expect(mocks.changed).toHaveBeenCalledWith(expect.anything(), expect.anything(), false);
    expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
    expect(mocks.createConfirmation).not.toHaveBeenCalled();
  });

  it('hands out a replacement challenge with the new values when the details changed (next round)', async () => {
    mocks.prepare.mockResolvedValue(ready({ claimsDigest: 'b'.repeat(64), policyRevision: 6 }));
    const response = await post(true);
    expect(response.status).toBe(409);
    const body = await readJson<{ error: string; error_details: { consent_challenge_id: string } }>(
      response
    );
    expect(body.error).toBe('document_changed');
    expect(typeof body.error_details.consent_challenge_id).toBe('string');
    const stored = mocks.storeChallengeRpc.mock.calls[0]?.[0] as {
      metadata: { credential: Record<string, unknown> };
      type: string;
    };
    expect(stored.type).toBe('consent');
    expect(stored.metadata.credential).toMatchObject({
      round: 2,
      claims_digest: 'b'.repeat(64),
      policy_revision: 6,
    });
    expect(JSON.stringify(stored)).not.toContain('Lovelace');
    expect(mocks.createConfirmation).not.toHaveBeenCalled();
  });

  it('stops at the round limit: the screen says the details changed and the wallet starts again', async () => {
    mocks.prepare.mockResolvedValue(ready({ claimsDigest: 'b'.repeat(64) }));
    const response = await post(true, challenge({ ...block(), round: 3 }));
    expect(response.status).toBe(409);
    expect(mocks.changed).toHaveBeenCalled();
    expect(mocks.storeChallengeRpc).not.toHaveBeenCalled();
  });

  it('answers 503 when the issuer cannot be asked, and 409 when it no longer offers it', async () => {
    mocks.prepare.mockResolvedValue({ kind: 'retry' });
    expect((await post(true)).status).toBe(503);
    mocks.prepare.mockResolvedValue({ kind: 'scope_unavailable' });
    expect((await post(true)).status).toBe(409);
    expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it('cannot approve a refusal challenge', async () => {
    const response = await post(true, challenge({ ...block(), refusal: 'no_claims' }));
    expect(response.status).toBe(400);
    expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
    expect(mocks.createConfirmation).not.toHaveBeenCalled();
  });

  it('refuses a challenge that is already consumed', async () => {
    mocks.consumeChallengeRpc.mockRejectedValue(new Error('consumed'));
    expect((await post(true)).status).toBe(400);
    expect(mocks.createConfirmation).not.toHaveBeenCalled();
  });
});

describe('POST: deny', () => {
  it('redirects to the wallet with access_denied, state and iss, and records the denial without values', async () => {
    const response = await post(false);
    const body = await readJson<{ redirect_url: string }>(response);
    const url = new URL(body.redirect_url);
    expect(url.origin + url.pathname).toBe('https://wallet.example.com/cb');
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('wallet-state');
    expect(url.searchParams.get('iss')).toBe('https://op.example.com');
    expect(mocks.prepare).not.toHaveBeenCalled();
    const audit = mocks.audit.mock.calls[0]?.[1] as {
      event: string;
      payload: Record<string, unknown>;
    };
    expect(audit.event).toBe('credential.consent.denied');
    expect(JSON.stringify(audit)).not.toContain(DIGEST);
  });

  it('is still a denial when the record cannot be written', async () => {
    mocks.audit.mockRejectedValue(new Error('db'));
    expect((await post(false)).status).toBe(200);
  });

  it('lets a refusal challenge go back to the wallet the same way', async () => {
    const response = await post(false, challenge({ ...block(), refusal: 'not_eligible' }));
    expect(response.status).toBe(200);
    expect((await readJson<{ redirect_url: string }>(response)).redirect_url).toContain(
      'access_denied'
    );
  });

  it('passes the mDL configurationId to writeCredentialConsentAudit on denial', async () => {
    const mdlBlock = block({ configuration_id: MDL_CREDENTIAL_CONFIGURATION_ID });
    const denyRes = await post(false, challenge(mdlBlock));
    expect(denyRes.status).toBe(200);
    const denyAudit = mocks.audit.mock.calls.at(-1)?.[1] as {
      event: string;
      configurationId?: string;
    };
    expect(denyAudit.event).toBe('credential.consent.denied');
    expect(denyAudit.configurationId).toBe(MDL_CREDENTIAL_CONFIGURATION_ID);
  });
});
