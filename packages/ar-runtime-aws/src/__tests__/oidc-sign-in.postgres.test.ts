// An end user signs in at an app on a new environment, end to end through the real ingress and
// mounts: /authorize, the sign-in Flow with a passkey, consent, the code, the token endpoint (no
// refresh token), the ID token checked against the JWKS, /userinfo, a replayed code, logout and a
// silent request after it. The tenant's Admin, Core, PII and Lookup databases are the SQLite
// stand-ins of the fresh tenant fixture; the state stores (codes, sessions, challenges,
// revocations, session clients) are the PostgreSQL ones on a throwaway schema.
// Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { base64UrlToArrayBuffer, decodeBase64Url } from '@authrim/ar-lib-core';
import type { AwsAdminRuntime } from '../admin/admin-env';
import { createAwsSamlRuntime } from '../http-runtime';
import { assertAwsRuntimeSchemaReady } from '../import/aws-schema-bootstrap';
import {
  ADMIN,
  freshTenantDatabases,
  freshTenantRuntime,
  ISSUER,
  LOGIN,
  oidcManifest,
  TENANT,
  type FreshTenantDatabases,
} from './fresh-tenant-fixture';
import {
  APP_ID,
  APP_REDIRECT,
  enableWithLoginOnIssuer,
  LOOKUP_KEY,
  openStateSchema,
  seedAccount,
  seedApp,
  seedLoginUiClient,
  softwarePasskey,
  USER_ID,
  type SoftwarePasskey,
} from './oidc-sign-in-fixture';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const VERIFY = 'V'.repeat(43);
const HOP = {
  'x-authrim-origin-verify': VERIFY,
  'cloudfront-viewer-address': '198.51.100.7:4433',
};

function platform() {
  const admin: AwsAdminRuntime = {
    config: { profile: 'm0', mode: 'read_only', origin: ADMIN },
    assertReady: vi.fn(async () => undefined),
    rateLimit: { check: vi.fn() },
    env: vi.fn(() => ({ ADMIN_API_MODE: 'read_only' }) as never),
    isSetupClosed: vi.fn(async () => true),
    close: vi.fn(async () => {}),
  };
  return { tenantId: TENANT, admin, ingress: { originVerifySecret: VERIFY } };
}

interface Answer {
  status: number;
  location: string | null;
  text: string;
  json: Record<string, unknown>;
}

/**
 * A browser: host-only cookies kept per host and path, as the API sets them (none names a
 * domain), sent only to the host that set them.
 */
function browser(app: ReturnType<typeof createAwsSamlRuntime>['app']) {
  const cookies = new Map<string, { host: string; path: string; name: string; value: string }>();
  async function call(
    method: string,
    url: string,
    options: { body?: unknown; headers?: Record<string, string>; origin?: string } = {}
  ): Promise<Answer> {
    const target = new URL(url);
    const headers: Record<string, string> = { ...HOP, ...(options.headers ?? {}) };
    if (options.origin) headers.origin = options.origin;
    const sent = [...cookies.values()].filter(
      (cookie) => cookie.host === target.host && target.pathname.startsWith(cookie.path)
    );
    if (sent.length > 0) headers.cookie = sent.map((c) => `${c.name}=${c.value}`).join('; ');
    let body: string | undefined;
    if (options.body instanceof URLSearchParams) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = options.body.toString();
    } else if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const response = await app.request(target.toString(), { method, headers, body });
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(';').map((part) => part.trim());
      expect(attributes.some((a) => a.toLowerCase().startsWith('domain='))).toBe(false);
      const index = pair.indexOf('=');
      const name = pair.slice(0, index);
      const path =
        attributes.find((a) => a.toLowerCase().startsWith('path='))?.slice('path='.length) ?? '/';
      const key = `${target.host} ${path} ${name}`;
      if (attributes.some((a) => a.toLowerCase() === 'max-age=0')) cookies.delete(key);
      else cookies.set(key, { host: target.host, path, name, value: pair.slice(index + 1) });
    }
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // HTML or empty
    }
    return { status: response.status, location: response.headers.get('location'), text, json };
  }
  return {
    call,
    cookieNames: (host: string) =>
      [...cookies.values()].filter((c) => c.host === host).map((c) => c.name),
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function authorizeUrl(params: Record<string, string>, origin = ISSUER): string {
  const url = new URL(`${origin}/authorize`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/** The claims of a compact JWS whose signature the JWKS key of its `kid` verifies. */
async function verifiedClaims(jwt: string, jwks: { keys: Array<Record<string, unknown>> }) {
  const [encodedHeader, encodedPayload, encodedSignature] = jwt.split('.');
  const header = JSON.parse(decodeBase64Url(encodedHeader)) as {
    alg: string;
    kid: string;
  };
  const jwk = jwks.keys.find((key) => key.kid === header.kid);
  expect(jwk, 'the ID token is signed by a published key').toBeDefined();
  const algorithm =
    header.alg === 'RS256'
      ? {
          import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          verify: { name: 'RSASSA-PKCS1-v1_5' },
        }
      : header.alg === 'ES256'
        ? {
            import: { name: 'ECDSA', namedCurve: 'P-256' },
            verify: { name: 'ECDSA', hash: 'SHA-256' },
          }
        : null;
  expect(algorithm, `a supported alg (${header.alg})`).not.toBeNull();
  const key = await webcrypto.subtle.importKey(
    'jwk',
    jwk as webcrypto.JsonWebKey,
    algorithm!.import,
    false,
    ['verify']
  );
  const valid = await webcrypto.subtle.verify(
    algorithm!.verify,
    key,
    base64UrlToArrayBuffer(encodedSignature),
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`)
  );
  expect(valid).toBe(true);
  return JSON.parse(decodeBase64Url(encodedPayload)) as Record<string, unknown>;
}

/** The sign-in Flow from /authorize's login redirect to the continuation's redirect URL. */
async function signIn(
  call: ReturnType<typeof browser>['call'],
  loginUiOrigin: string,
  loginRedirect: string,
  passkey: SoftwarePasskey
) {
  const challengeId = new URL(loginRedirect).searchParams.get('challenge_id') ?? '';
  expect(new URL(loginRedirect).origin).toBe(loginUiOrigin);
  const asUi = { origin: loginUiOrigin };
  const started = await call('POST', `${loginUiOrigin}/api/v1/login/interactions/start`, {
    ...asUi,
    body: { flow_kind: 'login', authorization_challenge_id: challengeId, target_type: 'tenant' },
  });
  expect(started.status, JSON.stringify(started.json)).toBe(200);
  const flow = started.json as unknown as {
    interaction: { id: string; current_step_id: string; current_node_id: string };
    contract_hash: string;
    signature: string;
  };
  const uiVerifier = randomUUID() + randomUUID();
  const passkeyStart = await call(
    'POST',
    `${loginUiOrigin}/api/v1/auth/direct/passkey/login/start`,
    {
      ...asUi,
      headers: { 'x-authrim-interaction-id': flow.interaction.id },
      body: {
        client_id: 'login-ui',
        code_challenge: sha256(uiVerifier),
        code_challenge_method: 'S256',
        channel: 'browser',
        authorization_challenge_id: challengeId,
      },
    }
  );
  expect(passkeyStart.status, JSON.stringify(passkeyStart.json)).toBe(200);
  const options = passkeyStart.json as {
    challenge_id: string;
    options: { challenge: string; rpId: string };
  };
  expect(options.options.rpId).toBe(new URL(loginUiOrigin).hostname);
  const finished = await call('POST', `${loginUiOrigin}/api/v1/auth/direct/passkey/login/finish`, {
    ...asUi,
    body: {
      challenge_id: options.challenge_id,
      credential: await passkey.sign(
        options.options.challenge,
        loginUiOrigin,
        options.options.rpId,
        USER_ID
      ),
      code_verifier: uiVerifier,
      channel: 'browser',
    },
  });
  expect(finished.status, JSON.stringify(finished.json)).toBe(200);
  const session = await call('POST', `${loginUiOrigin}/api/v1/auth/direct/session`, {
    ...asUi,
    body: {
      direct_auth_artifact: finished.json.direct_auth_artifact,
      client_id: 'login-ui',
      code_verifier: uiVerifier,
      channel: 'browser',
      defer_authorization_continuation: true,
    },
  });
  expect(session.status, JSON.stringify(session.json)).toBe(200);
  const submitted = await call(
    'POST',
    `${loginUiOrigin}/api/v1/login/interactions/${flow.interaction.id}/submit`,
    {
      ...asUi,
      body: {
        step_id: flow.interaction.current_step_id,
        node_id: flow.interaction.current_node_id,
        selected_handle: 'passkey',
        contract_hash: flow.contract_hash,
        signature: flow.signature,
      },
    }
  );
  expect(submitted.status, JSON.stringify(submitted.json)).toBe(200);
  expect(submitted.json.completed).toBe(true);
  const output = submitted.json.output as { action: string; redirect_url: string };
  expect(output.action).toBe('continue_protocol');
  return output.redirect_url;
}

let databases: FreshTenantDatabases;
let state: Awaited<ReturnType<typeof openStateSchema>>;

(databaseUrl ? describe : describe.skip)('an end user signs in at an app', () => {
  beforeEach(async () => {
    databases = await freshTenantDatabases();
    state = await openStateSchema(databaseUrl ?? '');
  }, 60_000);

  afterEach(async () => {
    await state?.close();
  });

  it.each([
    ['a login UI on its own host', false],
    ['a login UI on the issuer host', true],
  ])(
    'with a passkey, on %s',
    async (_name, loginOnIssuer) => {
      const loginUiOrigin = loginOnIssuer ? ISSUER : LOGIN;
      const loginHost = new URL(loginUiOrigin).host;
      await databases.prepare();
      databases.publishPasskeyOnlyLoginFlow();
      // Single sign-on on, so that a silent request can be answered from the session.
      await databases.saveSettings('oauth', { 'oauth.sso_enabled': true });
      if (loginOnIssuer) await enableWithLoginOnIssuer(databases);
      await seedLoginUiClient(databases, loginUiOrigin);
      seedApp(databases);
      const passkey = await softwarePasskey();
      await seedAccount(databases, state.db, passkey, new URL(loginUiOrigin).hostname);
      const tenant = freshTenantRuntime(databases, {
        manifest: oidcManifest({ loginUiOrigin }),
        stateStores: state.stores,
        assertStateReady: () => assertAwsRuntimeSchemaReady(state.db),
        lookupReadKeys: [LOOKUP_KEY],
      });
      const { app } = createAwsSamlRuntime({
        tenants: [tenant.runtime],
        platformAdmin: platform(),
        freshIngress: tenant.runtime.freshIngress,
      });
      const { call, cookieNames } = browser(app);
      const asUi = { origin: loginUiOrigin };

      // The app sends the person to /authorize; the login UI signs them in with the passkey.
      const verifier = randomUUID() + randomUUID();
      const request = {
        response_type: 'code',
        client_id: APP_ID,
        redirect_uri: APP_REDIRECT,
        scope: 'openid email',
        state: 'state-1',
        nonce: 'nonce-1',
        code_challenge: sha256(verifier),
        code_challenge_method: 'S256',
      };
      const first = await call('GET', authorizeUrl(request));
      expect(first.status, JSON.stringify(first.json)).toBe(302);
      const continuation = await signIn(call, loginUiOrigin, first.location ?? '', passkey);
      // The passkey's signature counter is mirrored to Core with the sign-in.
      expect(
        databases.coreDb.prepare("SELECT counter FROM passkeys WHERE id = 'passkey-1'").get()
      ).toEqual({ counter: 1 });
      // The session is the login host's, so the continuation is asked for there.
      expect(cookieNames(loginHost)).toContain('authrim_session');
      expect(new URL(continuation).origin).toBe(loginUiOrigin);

      // Consent: the continuation asks for it, the login UI reads and approves it.
      const toConsent = await call('GET', continuation);
      expect(toConsent.status, JSON.stringify(toConsent.json)).toBe(302);
      const consentPage = new URL(toConsent.location ?? '');
      expect(`${consentPage.origin}${consentPage.pathname}`).toBe(`${loginUiOrigin}/consent`);
      const consentChallenge = consentPage.searchParams.get('challenge_id') ?? '';
      const consentRead = await call(
        'GET',
        `${loginUiOrigin}/auth/consent?challenge_id=${encodeURIComponent(consentChallenge)}`
      );
      expect(consentRead.status, JSON.stringify(consentRead.json)).toBe(200);
      expect(
        consentRead.json.client_id ?? (consentRead.json.client as { client_id?: string })?.client_id
      ).toBe(APP_ID);
      const approved = await call('POST', `${loginUiOrigin}/auth/consent`, {
        ...asUi,
        body: {
          challenge_id: consentChallenge,
          approved: true,
          // The statements shown, echoed as the consent screen does.
          consent_item_versions: Object.fromEntries(
            (
              (consentRead.json.consent_items ?? []) as Array<{
                statement_id: string;
                version_id: string;
                content_hash?: string | null;
              }>
            ).map((item): [string, { version_id: string; content_hash: string | null }] => [
              item.statement_id,
              { version_id: item.version_id, content_hash: item.content_hash ?? null },
            ])
          ),
          // The information release shown: every item is required, so none is chosen.
          release_selected: [],
          release_presentation_key: (
            consentRead.json.information_release as { presentation_key: string }
          ).presentation_key,
        },
      });
      expect(approved.status, JSON.stringify(approved.json)).toBe(200);
      const afterConsent = approved.json.redirect_url as string;
      expect(new URL(afterConsent).origin).toBe(loginUiOrigin);

      // The code, to the exact redirect URI, with the state and the issuer.
      const coded = await call('GET', afterConsent);
      expect(coded.status, JSON.stringify(coded.json)).toBe(302);
      const callback = new URL(coded.location ?? '');
      expect(`${callback.origin}${callback.pathname}`).toBe(APP_REDIRECT);
      expect(callback.searchParams.get('state')).toBe('state-1');
      expect(callback.searchParams.get('iss')).toBe(ISSUER);
      const code = callback.searchParams.get('code') ?? '';
      expect(code).not.toBe('');

      // A wrong PKCE verifier is refused, and does not spend the code for its rightful holder.
      const tokenForm = (codeVerifier: string) =>
        new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: APP_REDIRECT,
          client_id: APP_ID,
          code_verifier: codeVerifier,
        });
      const wrongVerifier = await call('POST', `${ISSUER}/token`, {
        body: tokenForm(randomUUID() + randomUUID()),
      });
      expect(wrongVerifier.status, JSON.stringify(wrongVerifier.json)).toBe(400);
      expect(wrongVerifier.json.error, JSON.stringify(wrongVerifier.json)).toBe('invalid_grant');

      const issued = await call('POST', `${ISSUER}/token`, { body: tokenForm(verifier) });
      expect(issued.status, JSON.stringify(issued.json)).toBe(200);
      expect(issued.json.token_type).toMatch(/^Bearer$/i);
      expect(issued.json.refresh_token).toBeUndefined();
      const accessToken = issued.json.access_token as string;
      const idToken = issued.json.id_token as string;

      // The ID token, checked against the runtime's JWKS.
      const jwks = await call('GET', `${ISSUER}/.well-known/jwks.json`);
      expect(jwks.status, JSON.stringify(jwks.json)).toBe(200);
      const claims = await verifiedClaims(
        idToken,
        jwks.json as { keys: Array<Record<string, unknown>> }
      );
      expect(claims.iss).toBe(ISSUER);
      expect(
        claims.aud === APP_ID || (Array.isArray(claims.aud) && claims.aud.includes(APP_ID))
      ).toBe(true);
      expect(claims.nonce).toBe('nonce-1');
      expect(typeof claims.sub).toBe('string');
      expect(typeof claims.sid).toBe('string');
      expect(Number(claims.exp)).toBeGreaterThan(Date.now() / 1000);

      const userinfo = await call('GET', `${ISSUER}/userinfo`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(userinfo.status, JSON.stringify(userinfo.json)).toBe(200);
      expect(userinfo.json.sub).toBe(claims.sub);
      expect(userinfo.json.email).toBe('user-1@example.test');

      // The code again: refused, and the tokens it gave are revoked.
      const replay = await call('POST', `${ISSUER}/token`, { body: tokenForm(verifier) });
      expect(replay.status, JSON.stringify(replay.json)).toBe(400);
      expect(replay.json.error, JSON.stringify(replay.json)).toBe('invalid_grant');
      const afterReplay = await call('GET', `${ISSUER}/userinfo`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(afterReplay.status, JSON.stringify(afterReplay.json)).toBe(401);

      // A POST whose presented origin is no origin of this deployment is refused.
      const foreign = await call('POST', `${loginUiOrigin}/auth/consent`, {
        origin: 'https://attacker.example.test',
        body: { challenge_id: consentChallenge, approved: true },
      });
      expect(foreign.status, JSON.stringify(foreign.json)).toBe(403);

      // A silent request where the session cookie is (the login host) is answered with a code;
      // after logout with the ID token, it is answered with login_required.
      const silentBefore = await call(
        'GET',
        authorizeUrl({ ...request, prompt: 'none', state: 'state-s' }, loginUiOrigin)
      );
      expect(silentBefore.status, JSON.stringify(silentBefore.json)).toBe(302);
      expect(
        new URL(silentBefore.location ?? '').searchParams.get('code'),
        silentBefore.location ?? ''
      ).toBeTruthy();
      // The ID token names the session; the logout page asks to confirm, and its form ends it.
      const confirm = await call(
        'GET',
        `${loginUiOrigin}/logout?id_token_hint=${encodeURIComponent(idToken)}`
      );
      expect(confirm.status).toBe(200);
      const token = /name="confirmation_token" value="([^"]+)"/u.exec(confirm.text)?.[1] ?? '';
      expect(token).not.toBe('');
      const logout = await call('POST', `${loginUiOrigin}/logout`, {
        ...asUi,
        body: new URLSearchParams({ confirmation_token: token, id_token_hint: idToken }),
      });
      expect(
        [200, 302, 303],
        `${logout.status} ${logout.location} ${logout.text.slice(0, 300)}`
      ).toContain(logout.status);
      expect(cookieNames(loginHost)).not.toContain('authrim_session');
      const silent = await call(
        'GET',
        authorizeUrl({ ...request, prompt: 'none', state: 'state-2' }, loginUiOrigin)
      );
      expect(silent.status, JSON.stringify(silent.json)).toBe(302);
      const silentAnswer = new URL(silent.location ?? '');
      expect(`${silentAnswer.origin}${silentAnswer.pathname}`).toBe(APP_REDIRECT);
      expect(silentAnswer.searchParams.get('error')).toBe('login_required');
      expect(silentAnswer.searchParams.get('state')).toBe('state-2');
    },
    60_000
  );
});
