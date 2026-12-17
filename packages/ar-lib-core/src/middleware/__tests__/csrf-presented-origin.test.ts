import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../../types/env';

vi.mock('../../utils/tenant-settings', () => ({
  getTenantSettingsDocument: vi.fn(async () => null),
}));
vi.mock('../../utils/logger', () => ({
  createLogger: () => ({ module: () => ({ info: vi.fn(), warn: vi.fn() }) }),
}));

import { awsPresentedOrigin, csrfProtectionMiddleware } from '../csrf';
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
