import { describe, expect, it } from 'vitest';
import {
  PRESENTED_ORIGIN_HEADER,
  signLoginUiAssertion,
  type LoginUiAssertionV1,
} from '@authrim/ar-lib-core';
import { buildAwsHostMap, type AwsHostLayout, type AwsPublicHost } from './host-map';
import {
  presentedOriginFromHeaders,
  rebuildTenantRequest,
  resolveAwsBrowserContext,
  stripIngressHeaders,
} from './browser-context';

const SECRET = 'S'.repeat(43);
const NOW = 1_800_000_000_000;
const ISSUER = 'https://id.example.test';
const LOGIN = 'https://login.example.test';
const ADMIN = 'https://admin.example.test';
const SEPARATE: AwsHostLayout = {
  issuerOrigin: ISSUER,
  loginUiOrigin: LOGIN,
  adminUiOrigin: ADMIN,
};
const SHARED: AwsHostLayout = { issuerOrigin: ISSUER, loginUiOrigin: ISSUER, adminUiOrigin: ADMIN };
const WITH_CONSOLE: AwsHostLayout = {
  issuerOrigin: ISSUER,
  loginUiOrigin: LOGIN,
  adminUiOrigin: LOGIN,
};
const TARGET = '/api/auth/passkey/verify?x=1';

function hostOf(layout: AwsHostLayout, name: string): AwsPublicHost {
  const host = buildAwsHostMap(layout).get(name);
  if (!host) throw new Error(`no host ${name}`);
  return host;
}

function presentedHeader(request: Request): unknown {
  return JSON.parse(request.headers.get(PRESENTED_ORIGIN_HEADER) ?? 'null');
}

function assertion(overrides: Partial<LoginUiAssertionV1> = {}): LoginUiAssertionV1 {
  return {
    v: 1,
    hostRole: 'login',
    publicHost: 'login.example.test',
    hostBrowserOrigin: LOGIN,
    presentedOrigin: { kind: 'present', origin: LOGIN, source: 'origin' },
    method: 'POST',
    target: TARGET,
    ts: NOW,
    clientIp: '198.51.100.20',
    ...overrides,
  };
}

async function resolve(options: {
  layout?: AwsHostLayout;
  host?: string;
  path?: string;
  method?: string;
  header?: string;
  captured?: { origin: string | null; referer: string | null };
  nowMs?: number;
}) {
  const layout = options.layout ?? SEPARATE;
  const hostName = options.host ?? 'login.example.test';
  const host = hostOf(layout, hostName);
  const headers = new Headers();
  if (options.header !== undefined) headers.set('x-authrim-login-ui-assertion', options.header);
  const raw = new Request(`https://${hostName}${options.path ?? TARGET}`, {
    method: options.method ?? 'POST',
    headers,
  });
  return resolveAwsBrowserContext({
    raw,
    host,
    layout,
    clientIp: '203.0.113.5',
    captured: options.captured ?? { origin: null, referer: null },
    loginUiProxySecret: SECRET,
    nowMs: options.nowMs ?? NOW,
  });
}

const DROPPED = {
  viaLoginUi: false,
  clientIp: '203.0.113.5',
  presentedOrigin: { kind: 'absent' },
};

describe('login UI statement', () => {
  it('is accepted when signed, fresh, for this request and from the login host it names', async () => {
    const context = await resolve({ header: await signLoginUiAssertion(SECRET, assertion()) });
    expect(context).toMatchObject({
      viaLoginUi: true,
      clientIp: '198.51.100.20',
      hostRole: 'login',
      publicHost: 'login.example.test',
      canonicalIssuer: ISSUER,
      hostBrowserOrigin: LOGIN,
      presentedOrigin: { kind: 'present', origin: LOGIN, source: 'origin' },
    });
  });

  it('is dropped when tampered with', async () => {
    const [payload, mac] = (await signLoginUiAssertion(SECRET, assertion())).split('.');
    const forged = btoa(JSON.stringify({ ...assertion(), clientIp: '192.0.2.1' }))
      .replace(/\+/gu, '-')
      .replace(/\//gu, '_')
      .replace(/=+$/u, '');
    expect(await resolve({ header: `${forged}.${mac}` })).toMatchObject(DROPPED);
    expect(await resolve({ header: `${payload}.${mac.slice(1)}A` })).toMatchObject(DROPPED);
    expect(
      await resolve({ header: await signLoginUiAssertion('T'.repeat(43), assertion()) })
    ).toMatchObject(DROPPED);
  });

  it('is dropped when stale or from the future beyond the window', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    expect(await resolve({ header, nowMs: NOW + 60_001 })).toMatchObject(DROPPED);
    expect(await resolve({ header, nowMs: NOW - 60_001 })).toMatchObject(DROPPED);
    expect(await resolve({ header, nowMs: NOW + 60_000 })).toMatchObject({ viaLoginUi: true });
  });

  it('is accepted again when replayed inside the window', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    expect(await resolve({ header, nowMs: NOW + 1_000 })).toMatchObject({ viaLoginUi: true });
    expect(await resolve({ header, nowMs: NOW + 30_000 })).toMatchObject({ viaLoginUi: true });
  });

  it('is dropped for another method or target', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    expect(await resolve({ header, method: 'PUT' })).toMatchObject(DROPPED);
    expect(await resolve({ header, path: '/api/auth/passkey/verify?x=2' })).toMatchObject(DROPPED);
  });

  it('is dropped when it names a host other than the one presenting it', async () => {
    for (const overrides of [
      { publicHost: 'id.example.test' },
      { publicHost: 'LOGIN.example.test' },
      { hostBrowserOrigin: ISSUER },
      { hostBrowserOrigin: `${LOGIN}/` },
      { hostBrowserOrigin: 'https://login.example.test.evil.test' },
    ]) {
      const header = await signLoginUiAssertion(SECRET, assertion(overrides));
      expect(await resolve({ header }), JSON.stringify(overrides)).toMatchObject(DROPPED);
    }
  });

  it('is accepted on the issuer host with a login host of its own, only when it names the issuer host', async () => {
    const presentedOrigin = { kind: 'present', origin: ISSUER, source: 'origin' } as const;
    const onIssuer = await signLoginUiAssertion(
      SECRET,
      assertion({ publicHost: 'id.example.test', hostBrowserOrigin: ISSUER, presentedOrigin })
    );
    expect(await resolve({ header: onIssuer, host: 'id.example.test' })).toMatchObject({
      viaLoginUi: true,
      hostRole: 'issuer',
      clientIp: '198.51.100.20',
      hostBrowserOrigin: ISSUER,
      presentedOrigin,
    });
    const forLogin = await signLoginUiAssertion(SECRET, assertion());
    expect(await resolve({ header: forLogin, host: 'id.example.test' })).toMatchObject(DROPPED);
  });

  it('is dropped on a host without the login role and on a path outside the login API', async () => {
    const onConsole = await signLoginUiAssertion(
      SECRET,
      assertion({ publicHost: 'admin.example.test', hostBrowserOrigin: ADMIN })
    );
    expect(await resolve({ header: onConsole, host: 'admin.example.test' })).toMatchObject({
      ...DROPPED,
      hostRole: 'admin',
    });
    const jwks = await signLoginUiAssertion(
      SECRET,
      assertion({ method: 'GET', target: '/.well-known/jwks.json' })
    );
    expect(
      await resolve({ header: jwks, method: 'GET', path: '/.well-known/jwks.json' })
    ).toMatchObject(DROPPED);
  });

  it('is dropped when the evidence it carries is not an exact origin or the address is not an IP', async () => {
    for (const overrides of [
      { presentedOrigin: { kind: 'present', origin: `${LOGIN}/x`, source: 'origin' } as const },
      { clientIp: 'not-an-ip' },
    ]) {
      const header = await signLoginUiAssertion(SECRET, assertion(overrides));
      expect(await resolve({ header })).toMatchObject(DROPPED);
    }
  });

  it('takes a direct browser call on the login host from the raw headers', async () => {
    expect(
      await resolve({ captured: { origin: 'https://rp.example.test', referer: null } })
    ).toMatchObject({
      viaLoginUi: false,
      clientIp: '203.0.113.5',
      presentedOrigin: { kind: 'present', origin: 'https://rp.example.test', source: 'origin' },
    });
    // A dropped statement falls back to the raw headers, never to the host's own origin.
    const stale = await signLoginUiAssertion(SECRET, assertion({ ts: NOW - 120_000 }));
    expect(
      await resolve({
        header: stale,
        captured: { origin: null, referer: 'https://rp.example.test/page?q=1' },
      })
    ).toMatchObject({
      viaLoginUi: false,
      presentedOrigin: { kind: 'present', origin: 'https://rp.example.test', source: 'referer' },
    });
    expect(await resolve({})).toMatchObject({ presentedOrigin: { kind: 'absent' } });
  });
});

describe('presented origin from raw headers', () => {
  it('keeps an opaque or malformed Origin as the null origin rather than reading the Referer', () => {
    for (const origin of ['null', 'https://rp.example.test/', 'javascript:alert(1)']) {
      expect(presentedOriginFromHeaders({ origin, referer: `${LOGIN}/login` })).toEqual({
        kind: 'present',
        origin: 'null',
        source: 'origin',
      });
    }
    expect(presentedOriginFromHeaders({ origin: null, referer: 'about:blank' })).toEqual({
      kind: 'absent',
    });
  });
});

describe('tenant request rebuild', () => {
  async function rebuilt(layout: AwsHostLayout, host: string, header?: string) {
    const headers = new Headers({
      origin: host === 'login.example.test' ? LOGIN : ISSUER,
      host,
      'x-forwarded-for': '192.0.2.99',
      'x-authrim-ui-proxy': 'spoofed',
      'x-authrim-browser-origin': 'https://evil.example.test',
      [PRESENTED_ORIGIN_HEADER]: JSON.stringify({
        kind: 'present',
        origin: 'https://evil.example.test',
        source: 'origin',
      }),
      'x-tenant-id': 'other',
      'x-authrim-mode-override': '1',
      'content-type': 'application/json',
    });
    if (header) headers.set('x-authrim-login-ui-assertion', header);
    const raw = new Request(`https://${host}${TARGET}`, { method: 'POST', headers, body: '{}' });
    const context = await resolveAwsBrowserContext({
      raw,
      host: hostOf(layout, host),
      layout,
      clientIp: '203.0.113.5',
      captured: { origin: raw.headers.get('origin'), referer: raw.headers.get('referer') },
      loginUiProxySecret: SECRET,
      nowMs: NOW,
    });
    return rebuildTenantRequest(raw, context, layout);
  }

  it.each([
    ['of its own', SEPARATE],
    ['shared with the console', WITH_CONSOLE],
  ])(
    'addresses the issuer and marks the login UI hop on a login host %s',
    async (_name, layout) => {
      const request = await rebuilt(
        layout,
        'login.example.test',
        await signLoginUiAssertion(SECRET, assertion())
      );
      expect(request.url).toBe(`${ISSUER}${TARGET}`);
      expect(request.headers.get('origin')).toBe(ISSUER);
      expect(request.headers.get('x-authrim-browser-origin')).toBe(LOGIN);
      expect(request.headers.get('x-authrim-ui-proxy')).toBe('login-ui');
      expect(request.headers.get('x-forwarded-for')).toBe('198.51.100.20');
      expect(request.headers.get('x-forwarded-proto')).toBe('https');
      expect(presentedHeader(request)).toEqual({
        kind: 'present',
        origin: LOGIN,
        source: 'origin',
      });
      for (const name of ['x-tenant-id', 'x-authrim-mode-override', 'x-authrim-login-ui-assertion'])
        expect(request.headers.has(name)).toBe(false);
      expect(request.headers.get('host')).toBeNull();
      expect(await request.text()).toBe('{}');
    }
  );

  it('passes a foreign presented origin on as the Origin and drops it when none was presented', async () => {
    const foreign = await signLoginUiAssertion(
      SECRET,
      assertion({
        presentedOrigin: { kind: 'present', origin: 'https://rp.example.test', source: 'referer' },
      })
    );
    const withForeign = await rebuilt(SEPARATE, 'login.example.test', foreign);
    expect(withForeign.headers.get('origin')).toBe('https://rp.example.test');
    const absent = await signLoginUiAssertion(
      SECRET,
      assertion({ presentedOrigin: { kind: 'absent' } })
    );
    const withAbsent = await rebuilt(SEPARATE, 'login.example.test', absent);
    expect(withAbsent.headers.has('origin')).toBe(false);
    expect(presentedHeader(withAbsent)).toEqual({
      kind: 'absent',
    });
  });

  it('takes the Origin from the signed evidence on a host that is both issuer and login', async () => {
    const signed = (presentedOrigin: LoginUiAssertionV1['presentedOrigin']) =>
      signLoginUiAssertion(
        SECRET,
        assertion({ publicHost: 'id.example.test', hostBrowserOrigin: ISSUER, presentedOrigin })
      );
    // The transport's Origin is the issuer; the browser presented none.
    const withAbsent = await rebuilt(SHARED, 'id.example.test', await signed({ kind: 'absent' }));
    expect(withAbsent.headers.has('origin')).toBe(false);
    expect(presentedHeader(withAbsent)).toEqual({ kind: 'absent' });
    expect(withAbsent.headers.get('x-forwarded-for')).toBe('198.51.100.20');
    const foreign = {
      kind: 'present',
      origin: 'https://rp.example.test',
      source: 'origin',
    } as const;
    const withForeign = await rebuilt(SHARED, 'id.example.test', await signed(foreign));
    expect(withForeign.headers.get('origin')).toBe('https://rp.example.test');
    expect(presentedHeader(withForeign)).toEqual(foreign);
    // The login origin (here the issuer's) stays the issuer; no login UI marks on this host.
    const own = await rebuilt(
      SHARED,
      'id.example.test',
      await signed({ kind: 'present', origin: ISSUER, source: 'origin' })
    );
    expect(own.headers.get('origin')).toBe(ISSUER);
    for (const request of [withAbsent, withForeign, own]) {
      expect(request.headers.has('x-authrim-browser-origin')).toBe(false);
      expect(request.headers.has('x-authrim-ui-proxy')).toBe(false);
    }
  });

  it('never turns a separate login origin into the issuer on the issuer host', async () => {
    const signed = (origin: string) =>
      signLoginUiAssertion(
        SECRET,
        assertion({
          publicHost: 'id.example.test',
          hostBrowserOrigin: ISSUER,
          presentedOrigin: { kind: 'present', origin, source: 'origin' },
        })
      );
    for (const origin of [LOGIN, ISSUER]) {
      const request = await rebuilt(SEPARATE, 'id.example.test', await signed(origin));
      expect(request.headers.get('origin')).toBe(origin);
      expect(presentedHeader(request)).toEqual({ kind: 'present', origin, source: 'origin' });
      expect(request.headers.has('x-authrim-ui-proxy')).toBe(false);
      expect(request.headers.has('x-authrim-browser-origin')).toBe(false);
    }
  });

  it('leaves a request on the issuer host addressed as it was, with no login UI marks', async () => {
    const request = await rebuilt(SHARED, 'id.example.test');
    expect(request.url).toBe(`${ISSUER}${TARGET}`);
    expect(request.headers.get('origin')).toBe(ISSUER);
    expect(request.headers.has('x-authrim-browser-origin')).toBe(false);
    expect(request.headers.has('x-authrim-ui-proxy')).toBe(false);
    expect(request.headers.get('x-forwarded-for')).toBe('203.0.113.5');
  });

  it('gives the same relying party host on both layouts', async () => {
    const rpHost = (request: Request) =>
      new URL(
        (
          presentedHeader(request) as {
            origin: string;
          }
        ).origin
      ).hostname;
    const separate = await rebuilt(
      SEPARATE,
      'login.example.test',
      await signLoginUiAssertion(SECRET, assertion())
    );
    const shared = await rebuilt(
      SHARED,
      'id.example.test',
      await signLoginUiAssertion(
        SECRET,
        assertion({
          publicHost: 'id.example.test',
          hostBrowserOrigin: ISSUER,
          presentedOrigin: { kind: 'present', origin: ISSUER, source: 'origin' },
        })
      )
    );
    // Each layout's login origin is where the browser runs WebAuthn.
    expect(rpHost(separate)).toBe(new URL(SEPARATE.loginUiOrigin).hostname);
    expect(rpHost(shared)).toBe(new URL(SHARED.loginUiOrigin).hostname);
  });
});

describe('ingress header strip', () => {
  it('removes every internal header and every mode header, keeping the ones asked for', () => {
    const headers = new Headers({
      'x-authrim-origin-verify': 'v',
      'cloudfront-viewer-address': '198.51.100.1:1',
      'x-authrim-original-host': 'h',
      'X-Authrim-Mode': 'a',
      'x-authrim-mode-admin': 'b',
      'x-tenant-id': 't',
      accept: 'application/json',
    });
    const stripped = stripIngressHeaders(headers, ['x-authrim-origin-verify']);
    expect([...stripped.keys()].sort()).toEqual(['accept', 'x-authrim-origin-verify']);
  });
});
