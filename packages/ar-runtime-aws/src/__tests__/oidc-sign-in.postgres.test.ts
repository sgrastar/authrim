// An end user signs in at an app on a new environment, end to end through the real ingress and
// mounts: /authorize, the sign-in Flow with a passkey, consent, the code, the token endpoint, the
// ID token checked against the JWKS, /userinfo, a replayed code, logout and a silent request
// after it. A second app (a confidential client) asks for offline access and walks its refresh
// token's life: rotation, a replayed refresh token, a replaced family, introspection, revocation
// (one, a family, a batch), and both logouts. The tenant's Admin, Core, PII and Lookup databases
// are the SQLite stand-ins of the fresh tenant fixture; the state stores (codes, sessions,
// challenges, revocations, session clients, refresh families) are the PostgreSQL ones on a
// throwaway schema.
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
  seedServerApp,
  SERVER_APP_ID,
  SERVER_APP_REDIRECT,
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

/** The consent page's read and its approval; returns where the approval sends the browser. */
async function approveConsent(
  call: ReturnType<typeof browser>['call'],
  loginUiOrigin: string,
  consentPage: URL,
  clientId: string
): Promise<string> {
  const consentChallenge = consentPage.searchParams.get('challenge_id') ?? '';
  const consentRead = await call(
    'GET',
    `${loginUiOrigin}/auth/consent?challenge_id=${encodeURIComponent(consentChallenge)}`
  );
  expect(consentRead.status, JSON.stringify(consentRead.json)).toBe(200);
  expect(
    consentRead.json.client_id ?? (consentRead.json.client as { client_id?: string })?.client_id
  ).toBe(clientId);
  const approved = await call('POST', `${loginUiOrigin}/auth/consent`, {
    origin: loginUiOrigin,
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
  return afterConsent;
}

/**
 * Follow the browser from `url` until it reaches `redirectUri`, approving consent on the way when
 * the consent page asks for it; returns the code. The session must already exist.
 */
async function codeFor(
  call: ReturnType<typeof browser>['call'],
  loginUiOrigin: string,
  url: string,
  redirectUri: string,
  clientId: string
): Promise<string> {
  let next = url;
  for (let hop = 0; hop < 6; hop += 1) {
    const answer = await call('GET', next);
    expect(answer.status, `${next} ${JSON.stringify(answer.json)}`).toBe(302);
    const location = new URL(answer.location ?? '', next);
    if (`${location.origin}${location.pathname}` === redirectUri) {
      expect(location.searchParams.get('error'), location.toString()).toBeNull();
      expect(location.searchParams.get('iss')).toBe(ISSUER);
      const code = location.searchParams.get('code') ?? '';
      expect(code).not.toBe('');
      return code;
    }
    next =
      `${location.origin}${location.pathname}` === `${loginUiOrigin}/consent`
        ? await approveConsent(call, loginUiOrigin, location, clientId)
        : location.toString();
  }
  throw new Error(`no code reached ${redirectUri}`);
}

/** A PKCE verifier and its S256 challenge. */
function pkce() {
  const verifier = randomUUID() + randomUUID();
  return { verifier, challenge: sha256(verifier) };
}

/** RFC 6749 2.3.1: the id and the secret are encoded, then Base64. */
function basic(clientId: string, secret: string): string {
  return `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`)}`;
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
      const serverSecret = seedServerApp(databases);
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
      const afterConsent = await approveConsent(call, loginUiOrigin, consentPage, APP_ID);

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

      // OpenID Connect without offline_access: no refresh token (oauth.offline_access_required
      // is on by default).
      const issued = await call('POST', `${ISSUER}/token`, { body: tokenForm(verifier) });
      expect(issued.status, JSON.stringify(issued.json)).toBe(200);
      expect(issued.json.token_type).toMatch(/^Bearer$/i);
      expect(issued.json.refresh_token).toBeUndefined();
      const accessToken = issued.json.access_token as string;
      const idToken = issued.json.id_token as string;

      // The ID token, checked against the runtime's JWKS.
      const jwks = await call('GET', `${ISSUER}/.well-known/jwks.json`);
      expect(jwks.status, JSON.stringify(jwks.json)).toBe(200);
      const keys = jwks.json as { keys: Array<Record<string, unknown>> };
      const claims = await verifiedClaims(idToken, keys);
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

      // ----- An app with a server and offline access: the refresh token's life. -----
      const serverAuth = { authorization: basic(SERVER_APP_ID, serverSecret) };
      // The app's server calls from its own addresses, a new one each time, so the token
      // endpoint's limit per address (10 a minute) is not what this walk runs into.
      let serverAddress = 0;
      const fromServer = (headers: Record<string, string>) => ({
        ...headers,
        'cloudfront-viewer-address': `203.0.113.${(serverAddress += 1)}:443`,
      });
      const asServer = (path: string, form: Record<string, string>, auth = serverAuth) =>
        call('POST', `${ISSUER}${path}`, {
          headers: fromServer(auth),
          body: new URLSearchParams(form),
        });
      /** A code for the server app on the current session (consent approved when asked). */
      const serverGrant = async (scope: string) => {
        const { verifier: codeVerifier, challenge } = pkce();
        const serverCode = await codeFor(
          call,
          loginUiOrigin,
          authorizeUrl(
            {
              response_type: 'code',
              client_id: SERVER_APP_ID,
              redirect_uri: SERVER_APP_REDIRECT,
              scope,
              state: 'server-state',
              nonce: 'server-nonce',
              code_challenge: challenge,
              code_challenge_method: 'S256',
            },
            loginUiOrigin
          ),
          SERVER_APP_REDIRECT,
          SERVER_APP_ID
        );
        const answer = await asServer('/token', {
          grant_type: 'authorization_code',
          code: serverCode,
          redirect_uri: SERVER_APP_REDIRECT,
          code_verifier: codeVerifier,
        });
        expect(answer.status, JSON.stringify(answer.json)).toBe(200);
        return answer.json as {
          access_token: string;
          refresh_token?: string;
          id_token: string;
          scope?: string;
        };
      };
      const refresh = (refreshToken: string) =>
        asServer('/token', { grant_type: 'refresh_token', refresh_token: refreshToken });
      const refused = async (refreshToken: string) => {
        const answer = await refresh(refreshToken);
        expect(answer.status, JSON.stringify(answer.json)).toBe(400);
        expect(answer.json.error, JSON.stringify(answer.json)).toBe('invalid_grant');
        expect(answer.json.access_token).toBeUndefined();
      };
      const introspect = async (token: string, hint?: string) => {
        const answer = await asServer('/introspect', {
          token,
          ...(hint ? { token_type_hint: hint } : {}),
        });
        expect(answer.status, JSON.stringify(answer.json)).toBe(200);
        return answer.json;
      };
      const userinfoStatus = async (token: string) =>
        (await call('GET', `${ISSUER}/userinfo`, { headers: { authorization: `Bearer ${token}` } }))
          .status;
      const offline = 'openid email offline_access';
      /** A grant that must carry a refresh token. */
      const offlineGrant = async (scope = offline) => {
        const grant = await serverGrant(scope);
        expect(grant.refresh_token, JSON.stringify(grant)).toEqual(expect.any(String));
        return { ...grant, refresh_token: grant.refresh_token as string };
      };

      // With offline_access, once consented to, the code gives a refresh token.
      const consented = await offlineGrant();
      // Without offline_access, under the default rule, none.
      expect((await serverGrant('openid email')).refresh_token).toBeUndefined();
      // With oauth.offline_access_required off, an OpenID Connect code gives one without it.
      await databases.saveSettings('oauth', { 'oauth.offline_access_required': false });
      const unrequired = await offlineGrant('openid email');
      await databases.saveSettings('oauth', { 'oauth.offline_access_required': true });
      expect((await serverGrant('openid email')).refresh_token).toBeUndefined();

      // A new code gives a new family, which replaces the app's earlier one: the earlier
      // families' tokens are refused, and refusing them does not touch the new family.
      const grantA = await offlineGrant();
      const idA = await verifiedClaims(grantA.id_token, keys);
      await refused(consented.refresh_token);
      await refused(unrequired.refresh_token);

      // Refresh: a new access token, refresh token and ID token, for the same session and user.
      const refreshedB = await refresh(grantA.refresh_token);
      expect(refreshedB.status, JSON.stringify(refreshedB.json)).toBe(200);
      const accessB = refreshedB.json.access_token as string;
      const refreshB = refreshedB.json.refresh_token as string;
      expect(refreshB).toEqual(expect.any(String));
      expect(refreshB).not.toBe(grantA.refresh_token);
      const idB = await verifiedClaims(refreshedB.json.id_token as string, keys);
      expect(idB.iss).toBe(ISSUER);
      expect(
        idB.aud === SERVER_APP_ID || (Array.isArray(idB.aud) && idB.aud.includes(SERVER_APP_ID))
      ).toBe(true);
      expect(idB.sub).toBe(idA.sub);
      expect(idB.sub).toBe(claims.sub);
      expect(typeof idA.sid).toBe('string');
      expect(idB.sid).toBe(idA.sid);
      const refreshedUserinfo = await call('GET', `${ISSUER}/userinfo`, {
        headers: { authorization: `Bearer ${accessB}` },
      });
      expect(refreshedUserinfo.status, JSON.stringify(refreshedUserinfo.json)).toBe(200);
      expect(refreshedUserinfo.json.sub).toBe(idA.sub);

      // Introspection by the app (HTTP Basic): its own access and refresh tokens are active.
      const accessState = await introspect(accessB);
      expect(accessState, JSON.stringify(accessState)).toMatchObject({
        active: true,
        client_id: SERVER_APP_ID,
        sub: idA.sub,
      });
      const refreshState = await introspect(refreshB, 'refresh_token');
      expect(refreshState, JSON.stringify(refreshState)).toMatchObject({
        active: true,
        client_id: SERVER_APP_ID,
      });
      // Another app's live token is not this app's to read.
      const { verifier: otherVerifier, challenge: otherChallenge } = pkce();
      const otherCode = await codeFor(
        call,
        loginUiOrigin,
        authorizeUrl(
          { ...request, state: 'state-o', code_challenge: otherChallenge },
          loginUiOrigin
        ),
        APP_REDIRECT,
        APP_ID
      );
      const other = await call('POST', `${ISSUER}/token`, {
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: otherCode,
          redirect_uri: APP_REDIRECT,
          client_id: APP_ID,
          code_verifier: otherVerifier,
        }),
      });
      expect(other.status, JSON.stringify(other.json)).toBe(200);
      const otherAccess = other.json.access_token as string;
      expect(await userinfoStatus(otherAccess)).toBe(200);
      expect(await introspect(otherAccess)).toEqual({ active: false });

      // The replaced refresh token again: refused, and its whole family is revoked, so the
      // newest token is refused too and reads inactive.
      await refused(grantA.refresh_token);
      await refused(refreshB);
      expect(await introspect(refreshB, 'refresh_token')).toEqual({ active: false });

      // A new sign-in at the app gives a new family. A token of a family that a newer one replaced
      // is refused without revoking the newer family.
      const grantC = await offlineGrant();
      const refreshedC = await refresh(grantC.refresh_token);
      expect(refreshedC.status, JSON.stringify(refreshedC.json)).toBe(200);
      const grantD = await offlineGrant();
      await refused(refreshedC.json.refresh_token as string);
      await refused(grantA.refresh_token);
      const refreshedD = await refresh(grantD.refresh_token);
      expect(refreshedD.status, JSON.stringify(refreshedD.json)).toBe(200);
      const accessD = refreshedD.json.access_token as string;
      const refreshD = refreshedD.json.refresh_token as string;

      // Revoking an access token: /userinfo refuses it and it reads inactive.
      expect(await userinfoStatus(accessD)).toBe(200);
      const revokedAccess = await asServer('/revoke', {
        token: accessD,
        token_type_hint: 'access_token',
      });
      expect(revokedAccess.status, revokedAccess.text).toBe(200);
      expect(await userinfoStatus(accessD)).toBe(401);
      expect(await introspect(accessD)).toEqual({ active: false });
      // The refresh token of the same family is still live.
      expect((await introspect(refreshD, 'refresh_token')).active).toBe(true);

      // Revoking a refresh token that is no longer the newest of its live family revokes the
      // family (RFC 7009: the grant it belongs to).
      const revokedOld = await asServer('/revoke', {
        token: grantD.refresh_token,
        token_type_hint: 'refresh_token',
      });
      expect(revokedOld.status, revokedOld.text).toBe(200);
      expect(await introspect(refreshD, 'refresh_token')).toEqual({ active: false });
      await refused(refreshD);

      // A batch: an access token and a refresh token, both revoked.
      const grantE = await offlineGrant();
      const batch = await call('POST', `${ISSUER}/revoke/batch`, {
        headers: fromServer(serverAuth),
        body: {
          tokens: [
            { token: grantE.access_token, token_type_hint: 'access_token' },
            { token: grantE.refresh_token, token_type_hint: 'refresh_token' },
          ],
        },
      });
      expect(batch.status, batch.text).toBe(200);
      expect(batch.json.summary).toEqual({ total: 2, revoked: 2, invalid: 0, failed: 0 });
      expect(await userinfoStatus(grantE.access_token)).toBe(401);
      expect(await introspect(grantE.access_token)).toEqual({ active: false });
      await refused(grantE.refresh_token);

      // The app authenticates with HTTP Basic only: the same secret in the body is refused.
      const grantF = await offlineGrant();
      const asPost = { client_id: SERVER_APP_ID, client_secret: serverSecret };
      for (const [path, form] of [
        ['/token', { grant_type: 'refresh_token', refresh_token: grantF.refresh_token }],
        ['/introspect', { token: grantF.access_token }],
        ['/revoke', { token: grantF.refresh_token }],
      ] as const) {
        const wrong = await asServer(path, { ...form, ...asPost }, {} as typeof serverAuth);
        expect(wrong.status, `${path} ${wrong.text}`).toBe(401);
        expect(wrong.json.error, `${path} ${wrong.text}`).toBe('invalid_client');
      }
      // Nothing of that was spent or revoked.
      const refreshedF = await refresh(grantF.refresh_token);
      expect(refreshedF.status, JSON.stringify(refreshedF.json)).toBe(200);
      const refreshF = refreshedF.json.refresh_token as string;
      const idTokenF = refreshedF.json.id_token as string;
      expect((await verifiedClaims(idTokenF, keys)).sid).toBe(idA.sid);

      // The state database stops while a refresh is under way (at the rotation's write): the
      // runtime cannot tell whether the rotation landed, so 500 and no token, without inviting
      // the same token again. It never ran here, so once the database is back the same refresh
      // token is still the family's current one.
      state.stopAt((sql) => /^\s*UPDATE authrim_aws_refresh_families/u.test(sql));
      const during = await refresh(refreshF);
      state.restore();
      expect(during.status, JSON.stringify(during.json)).toBe(500);
      expect(during.json.error).toBe('server_error');
      expect(during.json.access_token).toBeUndefined();
      expect(during.json.refresh_token).toBeUndefined();
      expect((await introspect(refreshF, 'refresh_token')).active).toBe(true);

      // A silent request where the session cookie is (the login host) is answered with a code;
      // after logout with the refreshed ID token, it is answered with login_required.
      const silentBefore = await call(
        'GET',
        authorizeUrl({ ...request, prompt: 'none', state: 'state-s' }, loginUiOrigin)
      );
      expect(silentBefore.status, JSON.stringify(silentBefore.json)).toBe(302);
      expect(
        new URL(silentBefore.location ?? '').searchParams.get('code'),
        silentBefore.location ?? ''
      ).toBeTruthy();
      // The refreshed ID token names the session; the logout page asks to confirm, and its form
      // ends it.
      const confirm = await call(
        'GET',
        `${loginUiOrigin}/logout?id_token_hint=${encodeURIComponent(idTokenF)}`
      );
      expect(confirm.status, confirm.text.slice(0, 300)).toBe(200);
      const token = /name="confirmation_token" value="([^"]+)"/u.exec(confirm.text)?.[1] ?? '';
      expect(token).not.toBe('');
      const logout = await call('POST', `${loginUiOrigin}/logout`, {
        ...asUi,
        body: new URLSearchParams({ confirmation_token: token, id_token_hint: idTokenF }),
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
      // RP-initiated logout ends the session, not the app's offline access: it revokes no refresh
      // family (the logout handler revokes device secrets and guest resumption only).
      const afterLogout = await refresh(refreshF);
      expect(afterLogout.status, JSON.stringify(afterLogout.json)).toBe(200);
      const refreshAfterLogout = afterLogout.json.refresh_token as string;

      // Signed in again: a Direct Auth logout that asks for it revokes the user's refresh
      // families before it ends the session.
      const { challenge: againChallenge, verifier: againVerifier } = pkce();
      const again = await call(
        'GET',
        authorizeUrl({
          response_type: 'code',
          client_id: SERVER_APP_ID,
          redirect_uri: SERVER_APP_REDIRECT,
          scope: offline,
          state: 'server-again',
          nonce: 'server-again',
          code_challenge: againChallenge,
          code_challenge_method: 'S256',
        })
      );
      expect(again.status, JSON.stringify(again.json)).toBe(302);
      const againContinuation = await signIn(call, loginUiOrigin, again.location ?? '', passkey);
      const againCode = await codeFor(
        call,
        loginUiOrigin,
        againContinuation,
        SERVER_APP_REDIRECT,
        SERVER_APP_ID
      );
      const grantG = await asServer('/token', {
        grant_type: 'authorization_code',
        code: againCode,
        redirect_uri: SERVER_APP_REDIRECT,
        code_verifier: againVerifier,
      });
      expect(grantG.status, JSON.stringify(grantG.json)).toBe(200);
      const refreshG = grantG.json.refresh_token as string;
      expect(refreshG).toEqual(expect.any(String));
      // The new code replaced the family that survived the RP-initiated logout; its token is
      // refused and the new family stays live.
      await refused(refreshAfterLogout);
      expect((await introspect(refreshG, 'refresh_token')).active).toBe(true);
      const directLogout = await call('POST', `${loginUiOrigin}/api/v1/auth/direct/logout`, {
        ...asUi,
        body: { client_id: 'login-ui', revoke_tokens: true },
      });
      expect(directLogout.status, directLogout.text).toBe(200);
      expect(cookieNames(loginHost)).not.toContain('authrim_session');
      await refused(refreshG);
      expect(await introspect(refreshG, 'refresh_token')).toEqual({ active: false });

      // Still: a POST whose presented origin is no origin of this deployment is refused.
      const foreignAgain = await call('POST', `${loginUiOrigin}/auth/consent`, {
        origin: 'https://attacker.example.test',
        body: { challenge_id: consentChallenge, approved: true },
      });
      expect(foreignAgain.status, JSON.stringify(foreignAgain.json)).toBe(403);
    },
    120_000
  );
});
