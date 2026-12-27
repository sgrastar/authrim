import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLoginUiRequestGate,
  createLoginUiServer,
  loadLoginUiSecrets,
  LOGIN_UI_READINESS_PATH,
  routeLoginUiPath,
  startLoginUi,
  type GateResult,
} from './start';

const VERIFY = 'V'.repeat(43);
const PROXY = 'P'.repeat(43);
const HOST = 'login.example.test';
const ORIGIN = `https://${HOST}`;
const ARN =
  'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:fresh-login-ui-secret-AbCdEf';
const VERSION = '11111111-2222-3333-4444-555555555555';

const gate = createLoginUiRequestGate({ originVerifySecret: VERIFY, publicHost: HOST });
const trusted = (extra: IncomingHttpHeaders = {}): IncomingHttpHeaders => ({
  'x-authrim-ui-origin-verify': VERIFY,
  'x-authrim-public-host': HOST,
  'cloudfront-viewer-address': '198.51.100.7:44321',
  ...extra,
});
const ask = (url: string, headers: IncomingHttpHeaders = trusted(), method = 'GET') =>
  gate({ method, url, headers });
const answer = (result: GateResult) =>
  result.kind === 'answer'
    ? { status: result.status, body: result.body ? (JSON.parse(result.body) as unknown) : '' }
    : { forward: true };
interface ForwardedContext {
  v: number;
  originVerified: boolean | null;
  clientIp: string;
  publicOrigin: string;
}
const context = (result: GateResult): ForwardedContext => {
  if (result.kind !== 'forward') throw new Error('not forwarded');
  return JSON.parse(String(result.headers['x-authrim-edge-context'])) as ForwardedContext;
};

describe('login UI request gate', () => {
  it('uses the readiness path the workload template gives the Web Adapter', () => {
    const template = readFileSync(
      new URL('../../deploy/login-ui-workload.yaml', import.meta.url),
      'utf8'
    );
    expect(template).toContain(`AWS_LWA_READINESS_CHECK_PATH: ${LOGIN_UI_READINESS_PATH}\n`);
  });

  it('answers the readiness path itself, GET only, revealing nothing', () => {
    expect(answer(ask(LOGIN_UI_READINESS_PATH, {}))).toEqual({ status: 200, body: '' });
    expect(answer(ask(LOGIN_UI_READINESS_PATH, {}, 'POST'))).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
    // Anything around it is an ordinary path, checked like every other.
    expect(answer(ask(`${LOGIN_UI_READINESS_PATH}?x=1`, {}))).toEqual({
      status: 403,
      body: { error: 'untrusted_ingress' },
    });
    expect(answer(ask(`${LOGIN_UI_READINESS_PATH}/x`, {})).status).toBe(403);
  });

  it('refuses a missing or wrong origin-verify value first (403), before anything else is read', () => {
    for (const headers of [
      {},
      trusted({ 'x-authrim-ui-origin-verify': undefined }),
      trusted({ 'x-authrim-ui-origin-verify': `${VERIFY}x` }),
      trusted({ 'x-authrim-ui-origin-verify': 'W'.repeat(43) }),
      trusted({ 'x-authrim-ui-origin-verify': [VERIFY, VERIFY] }),
      // Wrong in every later check too: provenance is still the answer.
      { 'x-authrim-public-host': 'other.test', 'cloudfront-viewer-address': 'nope' },
    ])
      expect(answer(ask('/login', headers))).toEqual({
        status: 403,
        body: { error: 'untrusted_ingress' },
      });
  });

  it('refuses another public host (403), then a bad viewer address (400)', () => {
    expect(answer(ask('/login', trusted({ 'x-authrim-public-host': 'id.example.test' })))).toEqual({
      status: 403,
      body: { error: 'untrusted_ingress' },
    });
    expect(answer(ask('/login', trusted({ 'x-authrim-public-host': undefined }))).status).toBe(403);
    for (const value of [undefined, '', '198.51.100.7', '198.51.100.7:1, 203.0.113.1:2', 'x:1'])
      expect(
        answer(
          ask(
            '/login',
            trusted({ 'cloudfront-viewer-address': value, 'x-authrim-public-host': HOST })
          )
        )
      ).toEqual({ status: 400, body: { error: 'untrusted_ingress' } });
  });

  it('answers a refused login path with its own code', () => {
    for (const path of [
      '/device/x',
      '/ciba',
      '/discover',
      '/discover?invite_token=',
      '/discover?token=abc',
    ])
      expect(answer(ask(path))).toEqual({
        status: 404,
        body: { error: 'aws_login_ui_path_unsupported' },
      });
  });

  it('never lets an API or unknown path through (the loop guard)', () => {
    for (const path of [
      '/api/auth/authentication-methods',
      '/api/sessions/status',
      '/api/admin/x',
      '/auth/login-challenge',
      '/authorize',
      '/logout',
      '/token',
      '/health/ready',
      '/enrollx',
      '/loginx',
      '/favicon.ico',
    ])
      expect(answer(ask(path)), path).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(
      answer(gate({ method: 'GET', url: 'http://evil.test/login', headers: trusted() }))
    ).toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it('refuses a request that already carries the UI assertion header', () => {
    expect(answer(ask('/login', trusted({ 'x-authrim-login-ui-assertion': 'a.b' })))).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
  });

  it('lets the supported login paths, the app directory and set-language through', () => {
    for (const path of [
      '/',
      '/?prompt=login',
      '/login',
      '/login/passkey?x=1',
      '/signup',
      '/signup?invite_token=abc',
      '/invite?token=abc',
      '/discover?invite_token=abc',
      '/verify-email-code',
      '/reauth',
      '/account',
      '/statements/terms',
      '/consent',
      '/error',
      '/_authrim_login/immutable/entry/app.js',
      '/_authrim_login/version.json',
      '/api/set-language',
    ])
      expect(ask(path).kind, path).toBe('forward');
    expect(routeLoginUiPath('/', 'A')).toBe('unknown');
    expect(routeLoginUiPath('/', 'B1')).toBe('serve');
    expect(routeLoginUiPath('/api/set-language')).toBe('serve');
    expect(routeLoginUiPath('/api/set-language/x')).toBe('unknown');
    // The enrolment link's page, from the stage that serves its calls on.
    expect(ask('/enroll').kind).toBe('forward');
    expect(routeLoginUiPath('/enroll', 'B2')).toBe('serve');
    expect(routeLoginUiPath('/enroll', 'B1')).toBe('unknown');
  });

  it('strips every trust header and hands over only the verified context', () => {
    const result = ask(
      '/login',
      trusted({
        'x-authrim-edge-context': '{"v":1,"originVerified":true,"clientIp":"1.1.1.1"}',
        'x-forwarded-for': '1.1.1.1',
        'x-forwarded-host': 'evil.test',
        'x-forwarded-proto': 'http',
        'x-authrim-original-host': 'evil.test',
        'x-authrim-ui-proxy': 'login-ui',
        'cf-connecting-ip': '1.1.1.1',
        'true-client-ip': '1.1.1.1',
        forwarded: 'for=1.1.1.1',
        accept: 'text/html',
        cookie: 'a=b',
      })
    );
    if (result.kind !== 'forward') throw new Error('not forwarded');
    expect(Object.keys(result.headers).sort()).toEqual([
      'accept',
      'cookie',
      'x-authrim-edge-context',
      'x-authrim-verified-host',
      'x-authrim-verified-proto',
    ]);
    expect(result.headers['x-authrim-verified-proto']).toBe('https');
    expect(result.headers['x-authrim-verified-host']).toBe(HOST);
    expect(context(result)).toEqual({
      v: 1,
      originVerified: null,
      clientIp: '198.51.100.7',
      publicOrigin: ORIGIN,
    });
  });

  it('decides originVerified for unsafe methods from Origin only, as the Router does', () => {
    const post = (headers: IncomingHttpHeaders) => context(ask('/login', trusted(headers), 'POST'));
    expect(post({ origin: ORIGIN }).originVerified).toBe(true);
    expect(post({ origin: 'https://evil.test' }).originVerified).toBe(false);
    expect(post({ origin: 'null' }).originVerified).toBe(false);
    expect(post({ referer: `${ORIGIN}/login` }).originVerified).toBe(false);
    expect(post({}).originVerified).toBe(false);
    expect(context(ask('/login', trusted({ origin: 'https://evil.test' }), 'HEAD'))).toMatchObject({
      originVerified: null,
    });
    // IPv6 viewer addresses come through as the bare address.
    expect(
      context(ask('/login', trusted({ 'cloudfront-viewer-address': '2001:db8::1:443' }))).clientIp
    ).toBe('2001:db8::1');
  });

  it('accepts single-label tenant subdomains on wildcard ingress and rejects spoofed or reserved hosts', () => {
    const multiGate = createLoginUiRequestGate({
      originVerifySecret: VERIFY,
      publicHost: HOST,
      tenantBaseHost: 'id.example.test',
      excludedHosts: ['console.id.example.test'],
    });
    const wildcardHeaders = (
      tenantHost: string | undefined,
      extra: IncomingHttpHeaders = {}
    ): IncomingHttpHeaders => ({
      'x-authrim-ui-origin-verify': VERIFY,
      'x-authrim-public-host': '*.id.example.test',
      ...(tenantHost !== undefined ? { 'x-authrim-tenant-host': tenantHost } : {}),
      'cloudfront-viewer-address': '198.51.100.7:44321',
      ...extra,
    });
    const ok = multiGate({
      method: 'POST',
      url: '/login',
      headers: wildcardHeaders('acme.id.example.test', { origin: 'https://acme.id.example.test' }),
    });
    expect(context(ok)).toEqual({
      v: 1,
      originVerified: true,
      clientIp: '198.51.100.7',
      publicOrigin: 'https://acme.id.example.test',
    });
    if (ok.kind !== 'forward') throw new Error('not forwarded');
    expect(ok.headers['x-authrim-verified-host']).toBe('acme.id.example.test');
    expect(ok.headers['x-authrim-tenant-host']).toBeUndefined();

    // Cross-tenant Origin on POST marks originVerified false.
    const crossOrigin = multiGate({
      method: 'POST',
      url: '/login',
      headers: wildcardHeaders('acme.id.example.test', { origin: ORIGIN }),
    });
    expect(context(crossOrigin).originVerified).toBe(false);

    // Invalid, default, multi-level, excluded, or missing tenant hosts are refused with 403.
    for (const bad of [
      undefined,
      '',
      'id.example.test',
      'default.id.example.test',
      'sub.acme.id.example.test',
      'console.id.example.test',
      HOST,
      'acme.evil.test',
      '-bad.id.example.test',
    ]) {
      expect(
        answer(multiGate({ method: 'GET', url: '/login', headers: wildcardHeaders(bad) })),
        String(bad)
      ).toEqual({
        status: 403,
        body: { error: 'untrusted_ingress' },
      });
    }
  });

  it('accepts the issuer host beside a login host of its own, with the origin it serves', () => {
    const issuerGate = createLoginUiRequestGate({
      originVerifySecret: VERIFY,
      publicHost: HOST,
      tenantBaseHost: 'id.example.test',
    });
    const onIssuer = (extra: IncomingHttpHeaders = {}) =>
      trusted({ 'x-authrim-public-host': 'id.example.test', ...extra });
    const issuer = 'https://id.example.test';
    const result = issuerGate({
      method: 'POST',
      url: '/login',
      headers: onIssuer({ origin: issuer }),
    });
    expect(context(result)).toEqual({
      v: 1,
      originVerified: true,
      clientIp: '198.51.100.7',
      publicOrigin: issuer,
    });
    if (result.kind !== 'forward') throw new Error('not forwarded');
    expect(result.headers['x-authrim-verified-host']).toBe('id.example.test');
    // The login host's origin is another origin there.
    expect(
      context(issuerGate({ method: 'POST', url: '/login', headers: onIssuer({ origin: ORIGIN }) }))
        .originVerified
    ).toBe(false);
    // The secret is still required, a refused path still refused, and no other host accepted.
    const get = (url: string, headers: IncomingHttpHeaders) =>
      answer(issuerGate({ method: 'GET', url, headers }));
    expect(get('/login', onIssuer({ 'x-authrim-ui-origin-verify': undefined })).status).toBe(403);
    expect(get('/device', onIssuer())).toEqual({
      status: 404,
      body: { error: 'aws_login_ui_path_unsupported' },
    });
    expect(get('/login', trusted({ 'x-authrim-public-host': 'other.example.test' })).status).toBe(
      403
    );
  });

  it('has the enrolment page on every login origin, and not on an issuer host apart from it', () => {
    const page = '/enroll/passkey';
    const kindOn = (tenantBaseHost: string, extra: IncomingHttpHeaders) =>
      createLoginUiRequestGate({ originVerifySecret: VERIFY, publicHost: HOST, tenantBaseHost })({
        method: 'GET',
        url: page,
        headers: trusted(extra),
      });
    const issuer = 'id.example.test';
    expect(answer(kindOn(issuer, { 'x-authrim-public-host': issuer }))).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
    expect(kindOn(issuer, {}).kind).toBe('forward');
    // A tenant's own subdomain is its login origin.
    expect(
      kindOn(issuer, {
        'x-authrim-public-host': `*.${issuer}`,
        'x-authrim-tenant-host': `acme.${issuer}`,
      }).kind
    ).toBe('forward');
    // The issuer host that is the login host too.
    expect(kindOn(HOST, {}).kind).toBe('forward');
  });

  it('refuses an unusable configuration', () => {
    expect(() =>
      createLoginUiRequestGate({ originVerifySecret: 'short', publicHost: HOST })
    ).toThrow('aws_login_ui_gate_configuration_invalid');
    expect(() =>
      createLoginUiRequestGate({ originVerifySecret: VERIFY, publicHost: 'https://x.test' })
    ).toThrow('aws_login_ui_gate_configuration_invalid');
  });

  it('hands over a context the UI itself parses as checked by the entry', async () => {
    const marks = globalThis as Record<string | symbol, unknown>;
    marks.__AUTHRIM_LOGIN_UI_NODE__ = true;
    try {
      const header = await import('../../../ar-login-ui/src/lib/edge-context-header');
      const { requestEdgeContext } =
        await import('../../../ar-login-ui/src/lib/server/edge-context');
      header.markEdgeEntry();
      const result = ask('/login', trusted({ origin: ORIGIN }), 'POST');
      if (result.kind !== 'forward') throw new Error('not forwarded');
      const request = new Request(`${ORIGIN}/login`, {
        method: 'POST',
        headers: { 'x-authrim-edge-context': String(result.headers['x-authrim-edge-context']) },
      });
      const parsed = requestEdgeContext({ request, url: new URL(request.url) } as never);
      expect(parsed).toEqual({
        source: 'entry',
        originVerified: true,
        clientIp: '198.51.100.7',
        publicOrigin: ORIGIN,
      });
    } finally {
      delete marks.__AUTHRIM_LOGIN_UI_NODE__;
    }
  });
});

const secret = (value: unknown) => JSON.stringify(value);
const configured = {
  AUTHRIM_AWS_LOGIN_UI_SECRET_ARN: ARN,
  AUTHRIM_AWS_LOGIN_UI_SECRET_VERSION_ID: VERSION,
};
const pair = { loginUiProxySecret: PROXY, loginUiOriginVerifySecret: VERIFY };

describe('loadLoginUiSecrets', () => {
  it('loads both values from the pinned version', async () => {
    const get = vi.fn().mockResolvedValue(secret(pair));
    expect(await loadLoginUiSecrets(configured, get)).toEqual({
      proxySecret: PROXY,
      originVerifySecret: VERIFY,
    });
    expect(get).toHaveBeenCalledWith({ secretId: ARN, versionId: VERSION });
  });

  it.each([
    [{}],
    [{ AUTHRIM_AWS_LOGIN_UI_SECRET_ARN: ARN }],
    [{ AUTHRIM_AWS_LOGIN_UI_SECRET_VERSION_ID: VERSION }],
    [{ ...configured, AUTHRIM_LOGIN_UI_PROXY_SECRET: PROXY }],
    [{ ...configured, AUTHRIM_LOGIN_UI_PROXY_SECRET: '' }],
  ])('refuses a missing pair or a value already in the environment %#', async (environment) => {
    const get = vi.fn();
    await expect(loadLoginUiSecrets(environment, get)).rejects.toThrow(
      'aws_login_ui_secret_configuration_invalid'
    );
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    ['not JSON', 'nope'],
    ['array', secret([PROXY, VERIFY])],
    ['one key', secret({ loginUiProxySecret: PROXY })],
    ['extra key', secret({ ...pair, other: 'x' })],
    ['wrong keys', secret({ proxy: PROXY, verify: VERIFY })],
    ['short value', secret({ ...pair, loginUiProxySecret: 'short' })],
    ['not a string', secret({ ...pair, loginUiOriginVerifySecret: 5 })],
    ['equal values', secret({ loginUiProxySecret: VERIFY, loginUiOriginVerifySecret: VERIFY })],
  ])('refuses an invalid secret: %s', async (_name, raw) => {
    const error = await loadLoginUiSecrets(configured, async () => raw).catch((e: Error) => e);
    expect((error as Error).message).toBe('aws_login_ui_secret_invalid');
    expect((error as Error).message).not.toContain(PROXY);
  });

  it('hides why the secret could not be read (a version mismatch included)', async () => {
    const error = await loadLoginUiSecrets(configured, async () => {
      throw new Error(`version mismatch ${PROXY}`);
    }).catch((e: Error) => e);
    expect((error as Error).message).toBe('aws_login_ui_secret_unavailable');
  });
});

describe('startLoginUi', () => {
  const environment = () => ({
    ...configured,
    AUTHRIM_AWS_LOGIN_UI_PUBLIC_HOST: HOST,
    ORIGIN,
    PORT: '8080',
  });

  it('puts the proxy secret in the environment, not the origin-verify one, before loading the UI', async () => {
    const env: Record<string, string | undefined> = environment();
    let seen: Record<string, string | undefined> = {};
    const listen = vi.fn().mockResolvedValue(undefined);
    await startLoginUi({
      environment: env,
      getSecretString: async () => secret(pair),
      importHandler: async () => {
        seen = { ...env };
        return { handler: () => undefined };
      },
      listen,
    });
    expect(seen.AUTHRIM_LOGIN_UI_PROXY_SECRET).toBe(PROXY);
    expect(seen.ORIGIN).toBeUndefined();
    expect(seen.PROTOCOL_HEADER).toBe('x-authrim-verified-proto');
    expect(seen.HOST_HEADER).toBe('x-authrim-verified-host');
    expect(seen.PUBLIC_HANDOFF_PATH_PREFIX).toBe('/auth/external');
    expect(Object.values(env)).not.toContain(VERIFY);
    expect(listen).toHaveBeenCalledWith(expect.anything(), 8080);
  });

  it.each([
    ['no host', { AUTHRIM_AWS_LOGIN_UI_PUBLIC_HOST: undefined }],
    ['another ORIGIN', { ORIGIN: 'https://id.example.test' }],
    ['no port', { PORT: undefined }],
  ])('refuses %s before reading the secret', async (_name, change) => {
    const getSecretString = vi.fn();
    await expect(
      startLoginUi({
        environment: { ...environment(), ...change },
        getSecretString,
        importHandler: vi.fn(),
        listen: vi.fn(),
      })
    ).rejects.toThrow('aws_login_ui_configuration_invalid');
    expect(getSecretString).not.toHaveBeenCalled();
  });

  it('does not load the UI when the secret fails, and refuses a module without a handler', async () => {
    const importHandler = vi.fn();
    await expect(
      startLoginUi({
        environment: environment(),
        getSecretString: async () => 'nope',
        importHandler,
        listen: vi.fn(),
      })
    ).rejects.toThrow('aws_login_ui_secret_invalid');
    expect(importHandler).not.toHaveBeenCalled();
    await expect(
      startLoginUi({
        environment: environment(),
        getSecretString: async () => secret(pair),
        importHandler: async () => ({}),
        listen: vi.fn(),
      })
    ).rejects.toThrow('aws_login_ui_handler_unavailable');
  });
});

describe('the gate in front of a real HTTP server', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it('answers refusals itself and passes allowed requests with rewritten headers', async () => {
    const seen: IncomingHttpHeaders[] = [];
    server = createLoginUiServer(gate, (req, res) => {
      seen.push({ ...req.headers });
      res.end(`ui ${req.url}`);
    });
    const listening = server;
    await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', () => resolve()));
    const port = (listening.address() as AddressInfo).port;
    const call = (path: string, headers: IncomingHttpHeaders) =>
      new Promise<{ status: number; body: string; cache?: string }>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path, headers }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body,
              cache: res.headers['cache-control'],
            })
          );
        });
        req.on('error', reject);
        req.end();
      });
    expect(await call(LOGIN_UI_READINESS_PATH, {})).toMatchObject({ status: 200, body: '' });
    expect(await call('/login', {})).toEqual({
      status: 403,
      body: '{"error":"untrusted_ingress"}',
      cache: 'no-store',
    });
    expect((await call('/api/auth/tenant-status', trusted())).status).toBe(404);
    expect(await call('/login?x=1', trusted({ 'x-forwarded-for': '1.1.1.1' }))).toMatchObject({
      status: 200,
      body: 'ui /login?x=1',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]['x-forwarded-for']).toBeUndefined();
    expect(seen[0]['x-authrim-ui-origin-verify']).toBeUndefined();
    expect(JSON.parse(String(seen[0]['x-authrim-edge-context']))).toMatchObject({
      clientIp: '198.51.100.7',
      publicOrigin: ORIGIN,
    });
  });
});
