/**
 * Client authentication at revocation, batch revocation and introspection on Cloudflare (no
 * ports): the token endpoint's rules, so a client authenticates only with the method it is
 * registered with, and a disabled client is refused. Every refusal is the usual `invalid_client`
 * (401, with a `WWW-Authenticate` challenge). The token presented is garbage, so an accepted
 * caller is answered 200 without any token state being read.
 *
 * The same rules on a runtime with ports: token-management-ports.test.ts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';

const clients = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    createAuthContextFromHono: vi.fn(() => ({
      repositories: {
        client: {
          findByClientId: vi.fn(async (clientId: string) => clients.get(clientId) ?? null),
        },
      },
    })),
    // The real assertion check, without the Durable Object replay store this test has no binding
    // for (the replay store is covered with the assertion validation itself).
    validateClientAssertion: (
      assertion: string,
      audience: string,
      client: Parameters<typeof actual.validateClientAssertion>[2]
    ) => actual.validateClientAssertion(assertion, audience, client),
  };
});

import { hashClientSecret } from '@authrim/ar-lib-core';
import { batchRevokeHandler, revokeHandler } from '../revoke';
import { introspectHandler } from '../introspect';

const ISSUER = 'https://issuer.example';
const SECRET = 'client-secret-value';
const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

let clientKey: { privateKey: CryptoKey; jwk: JWK };
let secretHash: string;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  clientKey = {
    privateKey: pair.privateKey,
    jwk: { ...(await exportJWK(pair.publicKey)), kid: 'client-key', alg: 'RS256', use: 'sig' },
  };
  secretHash = await hashClientSecret(SECRET);
});

/** Registrations, by the method each is registered with. */
type Registration =
  | 'client_secret_basic'
  | 'client_secret_post'
  | 'private_key_jwt'
  | 'none'
  | 'client_secret_jwt'
  | 'legacy with a secret'
  | 'legacy without a secret';

function register(registration: Registration, overrides: Record<string, unknown> = {}) {
  const id = `rp-${registration.replace(/\s+/gu, '-')}`;
  const base: Record<string, unknown> = {
    client_id: id,
    enabled: true,
    client_secret_hash: secretHash,
    // Keys too, so an assertion can verify wherever the method allows it.
    jwks: { keys: [clientKey.jwk] },
  };
  if (registration === 'none' || registration === 'legacy without a secret') {
    base.client_secret_hash = undefined;
  }
  if (!registration.startsWith('legacy')) base.token_endpoint_auth_method = registration;
  clients.set(id, { ...base, ...overrides });
  return id;
}

/** How the caller presents itself. */
type Presentation = 'basic' | 'post' | 'private_key_jwt' | 'client_id only';

async function present(
  presentation: Presentation,
  clientId: string,
  path: string
): Promise<{ form: Record<string, string>; headers: Record<string, string> }> {
  switch (presentation) {
    case 'basic':
      return {
        form: {},
        headers: { authorization: `Basic ${btoa(`${clientId}:${SECRET}`)}` },
      };
    case 'post':
      return { form: { client_id: clientId, client_secret: SECRET }, headers: {} };
    case 'private_key_jwt':
      return {
        form: {
          client_id: clientId,
          client_assertion_type: JWT_BEARER,
          client_assertion: await new SignJWT({})
            .setProtectedHeader({ alg: 'RS256', kid: 'client-key' })
            .setIssuer(clientId)
            .setSubject(clientId)
            .setAudience(`${ISSUER}${path}`)
            .setJti(crypto.randomUUID())
            .setIssuedAt()
            .setExpirationTime('2m')
            .sign(clientKey.privateKey),
        },
        headers: {},
      };
    case 'client_id only':
      return { form: { client_id: clientId }, headers: {} };
  }
}

function app() {
  const hono = new Hono<{ Bindings: Env }>();
  hono.use('*', async (c, next) => {
    (c as unknown as { set(key: string, value: unknown): void }).set('tenantId', 'default');
    await next();
  });
  hono.post('/revoke', revokeHandler);
  hono.post('/revoke/batch', batchRevokeHandler);
  hono.post('/introspect', introspectHandler);
  return hono;
}

const env = { ISSUER_URL: ISSUER, DEFAULT_TENANT_ID: 'default' } as unknown as Env;

async function call(path: '/revoke' | '/introspect', form: Record<string, string>, headers = {}) {
  return app().request(
    `${ISSUER}${path}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams({ token: 'not-a-jwt', ...form }).toString(),
    },
    env
  );
}

async function expectRefused(response: Response) {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toMatch(/error="invalid_client"/u);
  expect(await response.json()).toMatchObject({ error: 'invalid_client' });
}

beforeEach(() => clients.clear());

const REGISTRATIONS: Registration[] = [
  'client_secret_basic',
  'client_secret_post',
  'private_key_jwt',
  'none',
  'client_secret_jwt',
  'legacy with a secret',
  'legacy without a secret',
];
const PRESENTATIONS: Presentation[] = ['basic', 'post', 'private_key_jwt', 'client_id only'];

/**
 * Which presentations each registration is accepted with. A registered method admits only itself;
 * a record that predates explicit methods admits a secret it holds (either way) or an assertion
 * its keys verify, and is public when it holds no secret. `client_secret_jwt` never authenticates
 * (only a hash of the secret is stored).
 */
const ACCEPTED: Record<Registration, Presentation[]> = {
  client_secret_basic: ['basic'],
  client_secret_post: ['post'],
  private_key_jwt: ['private_key_jwt'],
  none: ['client_id only'],
  client_secret_jwt: [],
  'legacy with a secret': ['basic', 'post', 'private_key_jwt'],
  'legacy without a secret': ['private_key_jwt', 'client_id only'],
};

describe.each(['/revoke', '/introspect'] as const)('client authentication at %s', (path) => {
  const cases = REGISTRATIONS.flatMap((registration) =>
    PRESENTATIONS.map((presentation) => {
      let accepted = ACCEPTED[registration].includes(presentation);
      // A public caller is not accepted at introspection (RFC 7662 asks the caller to
      // authenticate), only at revocation (RFC 7009 lets a public client revoke its own tokens).
      if (presentation === 'client_id only' && path === '/introspect') accepted = false;
      return [registration, presentation, accepted] as const;
    })
  );

  it.each(cases)('a %s client presenting %s: accepted = %s', async (registration, how, ok) => {
    const clientId = register(registration);
    const { form, headers } = await present(how, clientId, path);
    const response = await call(path, form, headers);
    if (ok) {
      expect(response.status).toBe(200);
    } else {
      await expectRefused(response);
    }
  });

  // Changed: revocation accepted a disabled client before.
  it.each(PRESENTATIONS)('refuses a disabled client presenting %s', async (how) => {
    const registration: Registration =
      how === 'basic'
        ? 'client_secret_basic'
        : how === 'post'
          ? 'client_secret_post'
          : how === 'private_key_jwt'
            ? 'private_key_jwt'
            : 'none';
    const clientId = register(registration, { enabled: false });
    const { form, headers } = await present(how, clientId, path);
    await expectRefused(await call(path, form, headers));
  });

  // Changed: the secret in the body used to win over the Basic header.
  it('refuses two methods at once', async () => {
    const clientId = register('legacy with a secret');
    await expectRefused(
      await call(
        path,
        { client_secret: SECRET },
        { authorization: `Basic ${btoa(`${clientId}:${SECRET}`)}` }
      )
    );
  });

  // Changed: the body's client_id used to be authenticated with the header's password.
  it('refuses a Basic header naming another client than the body', async () => {
    const clientId = register('client_secret_basic');
    register('client_secret_post');
    await expectRefused(
      await call(
        path,
        { client_id: 'rp-client_secret_post' },
        { authorization: `Basic ${btoa(`${clientId}:${SECRET}`)}` }
      )
    );
  });

  // Changed: an assertion of another type used to be ignored, and the secret checked instead.
  it('refuses an assertion of another type', async () => {
    const clientId = register('legacy with a secret');
    await expectRefused(
      await call(path, {
        client_id: clientId,
        client_secret: SECRET,
        client_assertion_type: 'urn:example:other',
        client_assertion: 'x',
      })
    );
  });

  it('refuses a wrong secret and an unknown client', async () => {
    const clientId = register('client_secret_basic');
    await expectRefused(
      await call(path, {}, { authorization: `Basic ${btoa(`${clientId}:wrong`)}` })
    );
    await expectRefused(
      await call(path, {}, { authorization: `Basic ${btoa(`rp-unknown:${SECRET}`)}` })
    );
  });
});

describe('client authentication at /revoke/batch', () => {
  async function batch(headers: Record<string, string>) {
    return app().request(
      `${ISSUER}/revoke/batch`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ tokens: [{ token: 'not-a-jwt' }] }),
      },
      env
    );
  }
  const basic = (clientId: string, secret = SECRET) => ({
    authorization: `Basic ${btoa(`${clientId}:${secret}`)}`,
  });

  it.each(REGISTRATIONS)('a %s client presenting Basic', async (registration) => {
    const clientId = register(registration);
    const response = await batch(basic(clientId));
    // The credentials can only be in the header (the body is JSON), so only a client that may
    // authenticate with Basic is accepted.
    if (registration === 'client_secret_basic' || registration === 'legacy with a secret') {
      expect(response.status).toBe(200);
    } else {
      await expectRefused(response);
    }
  });

  // Changed: a client without a secret used to pass with any Basic password.
  it('refuses a client without a secret, whatever password it sends', async () => {
    const clientId = register('legacy without a secret');
    await expectRefused(await batch(basic(clientId, 'anything')));
  });

  // Changed: a disabled client was accepted before.
  it('refuses a disabled client', async () => {
    const clientId = register('client_secret_basic', { enabled: false });
    await expectRefused(await batch(basic(clientId)));
  });

  it('refuses a bearer token as before', async () => {
    const response = await batch({ authorization: 'Bearer abc' });
    expect(response.status).toBe(400);
  });
});
