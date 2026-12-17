import { describe, expect, it, vi } from 'vitest';

const loginOrigin = vi.hoisted(() => vi.fn());
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  getTenantIdFromContext: () => 'tenant-a',
  resolveTenantLoginOrigin: loginOrigin,
}));

const {
  buildAuthorizeContinuationUrl,
  continuationBrowserOrigin,
  createAuthorizationRequestContinuation,
  parseAuthorizationRequestContinuation,
} = await import('../authorization-continuation');

const request = {
  response_type: 'code',
  client_id: 'client',
  redirect_uri: 'https://client.example.com/callback',
  scope: 'openid',
};

describe('authorization request continuation', () => {
  it('preserves resource and audience through login and consent continuations', () => {
    const first = createAuthorizationRequestContinuation({
      ...request,
      resource: 'https://issuer.example.com',
      audience: 'https://issuer.example.com',
    });
    const restored = parseAuthorizationRequestContinuation(first)!;
    const second = createAuthorizationRequestContinuation({ ...restored });
    expect(parseAuthorizationRequestContinuation(second)).toMatchObject({
      resource: 'https://issuer.example.com',
      audience: 'https://issuer.example.com',
    });
  });

  it('carries that the request came in a signed request object', () => {
    const continuation = createAuthorizationRequestContinuation({
      ...request,
      authorization_request_source: 'par',
      authorization_request_integrity_protected: true,
      authorization_request_signed: true,
    });

    expect(continuation).toMatchObject({ source: 'par', request_object_signed: true });
    expect(parseAuthorizationRequestContinuation(continuation)).toMatchObject({
      request_object_signed: true,
    });
  });

  it('carries that the request came in a request object encrypted to the tenant', () => {
    const continuation = createAuthorizationRequestContinuation({
      ...request,
      authorization_request_source: 'par',
      authorization_request_integrity_protected: true,
      authorization_request_encrypted: true,
    });

    expect(continuation).toMatchObject({ request_object_encrypted: true });
    expect(parseAuthorizationRequestContinuation(continuation)).toMatchObject({
      request_object_encrypted: true,
    });
    // Only true is recorded; anything else makes the record unreadable.
    expect(
      createAuthorizationRequestContinuation({
        ...request,
        authorization_request_encrypted: 'true',
      })
    ).not.toHaveProperty('request_object_encrypted');
    expect(
      parseAuthorizationRequestContinuation({ ...continuation, request_object_encrypted: false })
    ).toBeNull();
  });

  it('records nothing of the kind for a request that was not signed', () => {
    const continuation = createAuthorizationRequestContinuation({
      ...request,
      authorization_request_signed: 'true',
    });

    expect(continuation).not.toHaveProperty('request_object_signed');
    expect(parseAuthorizationRequestContinuation(continuation)).not.toHaveProperty(
      'request_object_signed'
    );
  });

  it.each([false, 'true', 1])('refuses a continuation whose signed mark is %s', (value) => {
    expect(
      parseAuthorizationRequestContinuation({
        ...request,
        source: 'par',
        authorization_server: 'default',
        integrity_protected: true,
        request_object_signed: value,
      })
    ).toBeNull();
  });
});

describe('where the continuation of an authorization request is asked for', () => {
  const INGRESS = { AUTH_RUNTIME_PORTS: {}, OIDC_PROTOCOL_SURFACE: {} };
  const context = (headers: Record<string, string>, env: object = INGRESS) =>
    ({ env, req: { header: (name: string) => headers[name.toLowerCase()] } }) as never;

  it('is the issuer the request named, unless a browser origin is given', () => {
    const metadata = { issuer: 'https://id.example.com' };
    expect(buildAuthorizeContinuationUrl(metadata, 'c-1', 'https://fallback.example.com')).toBe(
      'https://id.example.com/authorize?_confirmation_challenge=c-1'
    );
    expect(
      buildAuthorizeContinuationUrl(
        metadata,
        'c-1',
        'https://fallback.example.com',
        '_consent_confirmation_challenge',
        'https://login.example.com'
      )
    ).toBe('https://login.example.com/authorize?_consent_confirmation_challenge=c-1');
  });

  it("is the tenant's login origin for a request through the login UI, and nothing otherwise", async () => {
    loginOrigin.mockReset().mockResolvedValue('https://login.example.com');
    expect(await continuationBrowserOrigin(context({ 'x-authrim-ui-proxy': 'login-ui' }))).toBe(
      'https://login.example.com'
    );
    expect(loginOrigin).toHaveBeenCalledWith(INGRESS, 'tenant-a');
    loginOrigin.mockClear();
    expect(await continuationBrowserOrigin(context({}))).toBeUndefined();
    expect(
      await continuationBrowserOrigin(context({ 'x-authrim-ui-proxy': 'other' }))
    ).toBeUndefined();
    expect(loginOrigin).not.toHaveBeenCalled();
  });

  it('ignores the marker where no ingress removes a client-sent one', async () => {
    loginOrigin.mockReset().mockResolvedValue('https://login.example.com');
    expect(
      await continuationBrowserOrigin(context({ 'x-authrim-ui-proxy': 'login-ui' }, {}))
    ).toBeUndefined();
    expect(loginOrigin).not.toHaveBeenCalled();
  });

  it('falls back to the issuer when the login origin cannot be resolved', async () => {
    loginOrigin.mockReset().mockRejectedValue(new Error('tenant_login_origin_unavailable'));
    expect(
      await continuationBrowserOrigin(context({ 'x-authrim-ui-proxy': 'login-ui' }))
    ).toBeUndefined();
  });
});
