import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../../types/env';

vi.mock('../../utils/tenant-settings', () => ({
  getTenantSettingsDocument: vi.fn(async () => null),
}));
vi.mock('../../utils/logger', () => ({
  createLogger: () => ({ module: () => ({ info: vi.fn(), warn: vi.fn() }) }),
}));

import { awsPresentedOrigin, cloudflarePresentedOrigin, csrfProtectionMiddleware } from '../csrf';
import type { PresentedBrowserOrigin } from '../../utils/login-ui-assertion';

const ALLOWED = 'https://app.example.test';

function app(options: Parameters<typeof csrfProtectionMiddleware>[0] = {}) {
  const instance = new Hono<{ Bindings: Env }>();
  const reached = vi.fn();
  instance.use(
    '*',
    csrfProtectionMiddleware({ resolveAllowedOrigins: () => [ALLOWED], ...options })
  );
  instance.all('/resource', (c) => {
    reached();
    return c.json({ ok: true });
  });
  return { instance, reached };
}

async function send(
  instance: Hono<{ Bindings: Env }>,
  method: string,
  headers: Record<string, string> = {}
) {
  const response = await instance.request('/resource', { method, headers }, {});
  return { status: response.status, body: await response.text() };
}

/** The header-based decisions the middleware makes today. */
const SHARED_CASES: ReadonlyArray<[string, string, Record<string, string>]> = [
  ['safe method', 'GET', {}],
  ['allowed Origin', 'POST', { Origin: ALLOWED }],
  ['foreign Origin', 'POST', { Origin: 'https://evil.example.test' }],
  ['allowed Referer', 'POST', { Referer: `${ALLOWED}/page` }],
  ['foreign Referer', 'POST', { Referer: 'https://evil.example.test/page' }],
  ['no Origin or Referer', 'DELETE', {}],
  ['bearer token', 'POST', { Authorization: 'Bearer token' }],
];

describe('csrf presentedOrigin option, not supplied', () => {
  it.each(SHARED_CASES)(
    '%s: an explicit undefined option changes nothing',
    async (_n, method, headers) => {
      const plain = app();
      const withUndefined = app({ presentedOrigin: undefined });
      expect(await send(withUndefined.instance, method, headers)).toEqual(
        await send(plain.instance, method, headers)
      );
      expect(withUndefined.reached).toHaveBeenCalledTimes(plain.reached.mock.calls.length);
    }
  );

  it('keeps the existing decisions', async () => {
    const outcomes = [];
    for (const [name, method, headers] of SHARED_CASES) {
      outcomes.push([name, (await send(app().instance, method, headers)).status]);
    }
    expect(outcomes).toEqual([
      ['safe method', 200],
      ['allowed Origin', 200],
      ['foreign Origin', 403],
      ['allowed Referer', 200],
      ['foreign Referer', 403],
      ['no Origin or Referer', 403],
      ['bearer token', 200],
    ]);
  });
});

describe('csrf presentedOrigin option, supplied', () => {
  beforeEach(() => vi.clearAllMocks());

  const evidence = (value: PresentedBrowserOrigin) => () => value;

  it('allows an allowed presented origin and ignores the request headers', async () => {
    const { instance, reached } = app({
      presentedOrigin: evidence({ kind: 'present', origin: ALLOWED, source: 'origin' }),
    });
    const result = await send(instance, 'POST', { Origin: 'https://evil.example.test' });
    expect(result.status).toBe(200);
    expect(reached).toHaveBeenCalledOnce();
  });

  it('refuses a foreign presented origin even when the request headers look allowed', async () => {
    const { instance, reached } = app({
      presentedOrigin: evidence({
        kind: 'present',
        origin: 'https://evil.example.test',
        source: 'referer',
      }),
    });
    const result = await send(instance, 'POST', { Origin: ALLOWED });
    expect(result.status).toBe(403);
    expect(JSON.parse(result.body)).toEqual({
      error: 'csrf_validation_failed',
      error_description: 'Origin not allowed',
    });
    expect(reached).not.toHaveBeenCalled();
  });

  it('refuses absent evidence even when the request headers look allowed', async () => {
    const { instance, reached } = app({ presentedOrigin: evidence({ kind: 'absent' }) });
    const result = await send(instance, 'POST', { Origin: ALLOWED, Referer: `${ALLOWED}/x` });
    expect(result.status).toBe(403);
    expect(JSON.parse(result.body)).toEqual({
      error: 'csrf_validation_failed',
      error_description: 'Origin required',
    });
    expect(reached).not.toHaveBeenCalled();
  });

  it('accepts an origin allowed through the additional-origin check', async () => {
    const { instance } = app({
      presentedOrigin: evidence({
        kind: 'present',
        origin: 'https://client.example.test',
        source: 'origin',
      }),
      isAdditionalAllowedOrigin: async (_c, origin) => origin === 'https://client.example.test',
    });
    expect((await send(instance, 'POST')).status).toBe(200);
  });

  it('supports asynchronous evidence', async () => {
    const { instance } = app({
      presentedOrigin: async () => ({ kind: 'present', origin: ALLOWED, source: 'origin' }),
    });
    expect((await send(instance, 'PUT')).status).toBe(200);
  });

  it('leaves the safe-method and bearer skips unchanged', async () => {
    const absent = { presentedOrigin: evidence({ kind: 'absent' }) } as const;
    expect((await send(app(absent).instance, 'GET')).status).toBe(200);
    expect((await send(app(absent).instance, 'POST', { Authorization: 'Bearer t' })).status).toBe(
      200
    );
  });
});

describe('awsPresentedOrigin', () => {
  async function read(header: string | undefined): Promise<PresentedBrowserOrigin> {
    const instance = new Hono<{ Bindings: Env }>();
    instance.get('/', (c) => c.json(awsPresentedOrigin(c)));
    const response = await instance.request(
      '/',
      { headers: header === undefined ? {} : { 'x-authrim-presented-origin': header } },
      {}
    );
    return await response.json<PresentedBrowserOrigin>();
  }

  it('reads a present origin from the runtime header', async () => {
    expect(
      await read(JSON.stringify({ kind: 'present', origin: ALLOWED, source: 'referer' }))
    ).toEqual({ kind: 'present', origin: ALLOWED, source: 'referer' });
  });

  it.each([
    undefined,
    '',
    'not json',
    '{"kind":"absent"}',
    '{"kind":"present","origin":"","source":"origin"}',
    '{"kind":"present","origin":"https://a.test","source":"cookie"}',
    '{"kind":"present","source":"origin"}',
    'null',
  ])('treats %j as absent', async (header) => {
    expect(await read(header)).toEqual({ kind: 'absent' });
  });
});

describe('cloudflarePresentedOrigin', () => {
  const LOGIN = 'https://login.example.test';
  const API = 'https://auth.example.test';

  function guarded() {
    const instance = new Hono<{ Bindings: Env }>();
    const reached = vi.fn();
    instance.use(
      '*',
      csrfProtectionMiddleware({
        resolveAllowedOrigins: () => [LOGIN],
        isAdditionalAllowedOrigin: async () => false,
        skipForBearerToken: false,
        presentedOrigin: cloudflarePresentedOrigin,
      })
    );
    instance.post('/resource', (c) => {
      reached();
      return c.json({ ok: true });
    });
    return { instance, reached };
  }

  async function post(headers: Record<string, string>) {
    const { instance, reached } = guarded();
    const response = await instance.request(`${API}/resource`, { method: 'POST', headers }, {});
    return { status: response.status, reached: reached.mock.calls.length };
  }

  async function evidence(headers: Record<string, string>): Promise<PresentedBrowserOrigin> {
    const instance = new Hono<{ Bindings: Env }>();
    instance.post('/', (c) => c.json(cloudflarePresentedOrigin(c)));
    const response = await instance.request(`${API}/`, { method: 'POST', headers }, {});
    return await response.json<PresentedBrowserOrigin>();
  }

  it('refuses a request without browser origin evidence', async () => {
    expect(await post({})).toEqual({ status: 403, reached: 0 });
  });

  it('refuses a foreign Origin', async () => {
    expect(await post({ Origin: 'https://evil.example.test' })).toEqual({
      status: 403,
      reached: 0,
    });
  });

  it('allows a direct browser request from the login origin', async () => {
    expect(await post({ Origin: LOGIN })).toEqual({ status: 200, reached: 1 });
  });

  it('allows the login UI proxy shape, taking the browser origin it recorded', async () => {
    const headers = {
      Origin: 'https://tenant.example.test',
      'x-authrim-forwarded-host': 'tenant.example.test',
      'x-authrim-ui-proxy': 'login-ui',
      'x-authrim-browser-origin': LOGIN,
    };
    expect(await evidence(headers)).toEqual({ kind: 'present', origin: LOGIN, source: 'origin' });
    expect(await post(headers)).toEqual({ status: 200, reached: 1 });
  });

  it('does not take the recorded browser origin without the proxy marker', async () => {
    const headers = {
      Origin: 'https://tenant.example.test',
      'x-authrim-forwarded-host': 'tenant.example.test',
      'x-authrim-browser-origin': LOGIN,
    };
    // The recorded origin is ignored; what counts is the Origin the request really carries.
    expect(await evidence(headers)).toMatchObject({ kind: 'present', source: 'origin' });
    expect(await evidence(headers)).not.toMatchObject({ origin: LOGIN });
    expect(await post(headers)).toEqual({ status: 403, reached: 0 });
  });

  it("does not take the recorded browser origin when the Origin is not the request's own", async () => {
    const headers = {
      Origin: 'https://evil.example.test',
      'x-authrim-ui-proxy': 'login-ui',
      'x-authrim-browser-origin': LOGIN,
    };
    expect(await evidence(headers)).toEqual({
      kind: 'present',
      origin: 'https://evil.example.test',
      source: 'origin',
    });
    expect(await post(headers)).toEqual({ status: 403, reached: 0 });
  });

  it('never reads the runtime presented-origin header, which a client can send here', async () => {
    const headers = {
      Origin: 'https://evil.example.test',
      'x-authrim-presented-origin': JSON.stringify({
        kind: 'present',
        origin: LOGIN,
        source: 'origin',
      }),
    };
    expect(await post(headers)).toEqual({ status: 403, reached: 0 });
    expect(
      await evidence({
        'x-authrim-presented-origin': JSON.stringify({
          kind: 'present',
          origin: LOGIN,
          source: 'origin',
        }),
      })
    ).toEqual({ kind: 'absent' });
  });

  it('reads the Referer only when no Origin header is present', async () => {
    expect(await evidence({ Referer: `${LOGIN}/enroll/passkey` })).toEqual({
      kind: 'present',
      origin: LOGIN,
      source: 'referer',
    });
    expect(await post({ Referer: `${LOGIN}/enroll/passkey` })).toEqual({ status: 200, reached: 1 });
    expect(
      await evidence({ Origin: 'https://evil.example.test', Referer: `${LOGIN}/enroll/passkey` })
    ).toEqual({ kind: 'present', origin: 'https://evil.example.test', source: 'origin' });
  });

  it('treats an opaque or unreadable Origin as absent', async () => {
    expect(await evidence({ Origin: 'null' })).toEqual({ kind: 'absent' });
    expect(await evidence({ Origin: 'null', Referer: `${LOGIN}/x` })).toEqual({ kind: 'absent' });
  });

  it("takes an Origin equal to the request's own origin as the browser's when no proxy is in between", async () => {
    expect(await evidence({ Origin: API })).toEqual({
      kind: 'present',
      origin: API,
      source: 'origin',
    });
  });

  it('has no evidence when the proxy rewrote Origin and named no browser origin', async () => {
    expect(await evidence({ Origin: API, 'x-authrim-ui-proxy': 'login-ui' })).toEqual({
      kind: 'absent',
    });
  });
});
