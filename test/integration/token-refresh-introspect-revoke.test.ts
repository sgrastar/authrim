import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core/types/env';
import { generateSecureRandomString, hashClientSecret } from '@authrim/ar-lib-core/utils/crypto';
import { tokenHandler } from '../../packages/ar-token/src/token';
import { introspectHandler } from '../../packages/ar-management/src/introspect';
import { revokeHandler } from '../../packages/ar-management/src/revoke';
import { createMockEnv } from './fixtures';

// The Core lifecycle gate of grant admission resolves the account's Core database through the
// Lookup directory, which this harness does not run (it presets the account data context). Route
// it to the harness database, which answers the gate read with an active, published account.
vi.mock('../../packages/ar-lib-core/src/services/runtime-data-context', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../packages/ar-lib-core/src/services/runtime-data-context')
  >()),
  resolveAccountCoreForLifecycleGate: async (env: Env) => env.DB,
}));

const CLIENT_ID = 'lifecycle-client';
const CLIENT_SECRET = 'lifecycle-secret';
const REDIRECT_URI = 'https://client.example/callback';
const RESOURCE = 'https://api.example.com';
const USER_ID = 'lifecycle-user';

interface TokenResponseBody {
  access_token: string;
  refresh_token: string;
  scope: string;
}

/**
 * The user's account database: the fixture database, answering introspection's account state read
 * with the user as an active account.
 */
function withActiveAccount(db: Env['DB']): Env['DB'] {
  const activeAccount = {
    account_lifecycle_state: 'active',
    directory_publication_state: 'active',
    subject_lifecycle_state: 'active',
    metadata_json: null,
  };
  const accountDb: Env['DB'] = new Proxy(db, {
    get(target, property) {
      if (property === 'withSession') return () => accountDb;
      if (property === 'prepare') {
        return (sql: string) => {
          if (!sql.includes('account.metadata_json AS metadata_json')) return target.prepare(sql);
          let params: unknown[] = [];
          const statement = {
            bind: (...bound: unknown[]) => {
              params = bound;
              return statement;
            },
            first: async () => (params.includes(USER_ID) ? activeAccount : null),
            all: async () => ({
              results: params.includes(USER_ID) ? [activeAccount] : [],
              success: true,
            }),
            run: async () => ({ success: true }),
          };
          return statement;
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return accountDb;
}

describe('refresh, introspection, and revocation lifecycle', () => {
  let app: Hono<{ Bindings: Env }>;
  let env: Env;

  beforeEach(async () => {
    env = await createMockEnv();
    env.DB_PII = env.DB;
    env.DB_ADMIN = env.DB;
    app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.set('tenantId' as never, 'default' as never);
      c.set('tenantMetadataContext' as never, { tenantId: 'default', coreDb: c.env.DB } as never);
      c.set(
        'accountDataContext' as never,
        {
          tenantId: 'default',
          accountId: `account:${USER_ID}`,
          coreDb: withActiveAccount(c.env.DB),
          piiDb: c.env.DB,
        } as never
      );
      await next();
    });
    app.post('/token', tokenHandler);
    app.post('/introspect', introspectHandler);
    app.post('/revoke', revokeHandler);

    await env.DB.prepare(
      'INSERT INTO oauth_clients (client_id, client_secret_hash, redirect_uris, grant_types, response_types, scope, token_endpoint_auth_method, tenant_id, default_resource) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        CLIENT_ID,
        await hashClientSecret(CLIENT_SECRET),
        JSON.stringify([REDIRECT_URI]),
        JSON.stringify(['authorization_code', 'refresh_token']),
        JSON.stringify(['code']),
        'openid api.read api.write offline_access',
        'client_secret_post',
        'default',
        RESOURCE
      )
      .run();
  });

  async function storeAuthorizationCode(): Promise<string> {
    // Keep this fixture unambiguously in the legacy (non-sharded) format. A fully random
    // base64url value can occasionally start with `<digits>_`, which the token endpoint correctly
    // interprets as a sharded code and therefore looks up in a different Durable Object instance.
    const code = `legacy-${generateSecureRandomString(48)}`;
    const stub = env.AUTH_CODE_STORE.get(
      env.AUTH_CODE_STORE.idFromName('tenant:default:auth-code')
    );
    const response = await stub.fetch(
      new Request('http://internal/code/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          tenantId: 'default',
          clientId: CLIENT_ID,
          redirectUri: REDIRECT_URI,
          userId: USER_ID,
          scope: 'openid api.read api.write offline_access',
          resource: RESOURCE,
          authorizationServer: 'default',
          subjectType: 'end_user',
          ttlMs: 120_000,
        }),
      })
    );
    expect(response.ok).toBe(true);
    return code;
  }

  async function post(path: string, body: URLSearchParams): Promise<Response> {
    const pending: Promise<unknown>[] = [];
    const response = await app.fetch(
      new Request(`https://id.example.com${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      }),
      env,
      {
        waitUntil: (promise) => pending.push(promise),
        passThroughOnException: () => undefined,
        props: {},
      } as ExecutionContext
    );
    await Promise.allSettled(pending);
    return response;
  }

  async function issueTokens(): Promise<TokenResponseBody> {
    const code = await storeAuthorizationCode();
    const response = await post(
      '/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        resource: RESOURCE,
      })
    );
    const body = (await response.json()) as TokenResponseBody & {
      error?: string;
      error_description?: string;
    };
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.access_token).toEqual(expect.any(String));
    expect(body.refresh_token).toEqual(expect.any(String));
    return body;
  }

  function clientAuthenticatedBody(values: Record<string, string>): URLSearchParams {
    return new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      ...values,
    });
  }

  it('rotates a refresh token and rejects reuse of the previous version', async () => {
    const initial = await issueTokens();
    const refreshed = await post(
      '/token',
      clientAuthenticatedBody({
        grant_type: 'refresh_token',
        refresh_token: initial.refresh_token,
      })
    );
    const refreshedBody = (await refreshed.json()) as TokenResponseBody;

    expect(refreshed.status).toBe(200);
    expect(refreshedBody.refresh_token).not.toBe(initial.refresh_token);

    const replay = await post(
      '/token',
      clientAuthenticatedBody({
        grant_type: 'refresh_token',
        refresh_token: initial.refresh_token,
      })
    );
    expect(replay.status).toBe(400);
    await expect(replay.json()).resolves.toMatchObject({ error: 'invalid_grant' });
  });

  it('allows scope reduction and rejects scope expansion during refresh', async () => {
    const initial = await issueTokens();
    const reduced = await post(
      '/token',
      clientAuthenticatedBody({
        grant_type: 'refresh_token',
        refresh_token: initial.refresh_token,
        scope: 'openid api.read',
      })
    );
    const reducedBody = (await reduced.json()) as TokenResponseBody;
    expect(reduced.status).toBe(200);
    expect(reducedBody.scope).toBe('openid api.read');

    const second = await issueTokens();
    const expanded = await post(
      '/token',
      clientAuthenticatedBody({
        grant_type: 'refresh_token',
        refresh_token: second.refresh_token,
        scope: 'openid api.read api.write admin',
      })
    );
    expect(expanded.status).toBe(400);
    await expect(expanded.json()).resolves.toMatchObject({ error: 'invalid_scope' });
  });

  it('reports an issued access token as active with its stable claims', async () => {
    const issued = await issueTokens();
    const response = await post(
      '/introspect',
      clientAuthenticatedBody({ token: issued.access_token, token_type_hint: 'access_token' })
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      active: true,
      client_id: CLIENT_ID,
      sub: USER_ID,
      scope: 'openid api.read api.write offline_access',
    });
  });

  it('returns inactive for malformed tokens without disclosing validation details', async () => {
    const response = await post('/introspect', clientAuthenticatedBody({ token: 'not-a-token' }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ active: false });
  });

  it('revokes an access token and makes subsequent introspection inactive', async () => {
    const issued = await issueTokens();
    const revoked = await post(
      '/revoke',
      clientAuthenticatedBody({ token: issued.access_token, token_type_hint: 'access_token' })
    );
    expect(revoked.status).toBe(200);

    const introspected = await post(
      '/introspect',
      clientAuthenticatedBody({ token: issued.access_token })
    );
    expect(introspected.status).toBe(200);
    await expect(introspected.json()).resolves.toEqual({ active: false });
  });

  it('keeps revocation responses indistinguishable for unknown tokens', async () => {
    const response = await post('/revoke', clientAuthenticatedBody({ token: 'unknown-token' }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });
});
