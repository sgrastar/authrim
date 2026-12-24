/**
 * In process, end to end: a browser request passes the login UI's start gate, the UI's own
 * `upstreamApiFetch` (Node build) signs its call to the API, and the API's ingress
 * (`resolveAwsBrowserContext`) accepts it; tampered, stale and wrong-host calls are dropped.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildAwsHostMap, lookupAwsPublicHost, type AwsHostLayout } from '../ingress/host-map';
import { resolveAwsBrowserContext } from '../ingress/browser-context';
import { createLoginUiRequestGate } from './start';

const VERIFY = 'V'.repeat(43);
const PROXY = 'P'.repeat(43);
const LAYOUTS: Record<string, AwsHostLayout> = {
  separate: {
    issuerOrigin: 'https://id.example.test',
    loginUiOrigin: 'https://login.example.test',
    adminUiOrigin: 'https://console.example.test',
  },
  withConsole: {
    issuerOrigin: 'https://id.example.test',
    loginUiOrigin: 'https://login.example.test',
    adminUiOrigin: 'https://login.example.test',
  },
  shared: {
    issuerOrigin: 'https://id.example.test',
    loginUiOrigin: 'https://id.example.test',
    adminUiOrigin: 'https://console.example.test',
  },
};

const marks = globalThis as Record<string | symbol, unknown>;
type UpstreamApiFetch = (
  event: unknown,
  url: string,
  init: RequestInit,
  platformEnv?: Record<string, unknown>
) => Promise<Response>;
let upstreamApiFetch: UpstreamApiFetch;

beforeAll(async () => {
  // The UI's Node build fixes this at build time; here it is set before its modules load.
  marks.__AUTHRIM_LOGIN_UI_NODE__ = true;
  const header = await import('../../../ar-login-ui/src/lib/edge-context-header');
  header.markEdgeEntry();
  // Loaded by a computed path: its module graph is typed by the UI's own configuration (its
  // Worker bindings), which this package's type check does not have.
  const upstreamModule = fileURLToPath(
    new URL('../../../ar-login-ui/src/lib/server/upstream-api-fetch.ts', import.meta.url)
  );
  ({ upstreamApiFetch } = (await import(/* @vite-ignore */ upstreamModule)) as {
    upstreamApiFetch: UpstreamApiFetch;
  });
});
afterAll(() => {
  delete marks.__AUTHRIM_LOGIN_UI_NODE__;
  vi.unstubAllGlobals();
});

/** The browser's request through the gate, then the UI's server's call to `target`. */
async function throughTheUi(layout: AwsHostLayout, target: string) {
  const loginHost = new URL(layout.loginUiOrigin).host;
  const gate = createLoginUiRequestGate({ originVerifySecret: VERIFY, publicHost: loginHost });
  const browser: IncomingHttpHeaders = {
    'x-authrim-ui-origin-verify': VERIFY,
    'x-authrim-public-host': loginHost,
    'cloudfront-viewer-address': '198.51.100.7:44321',
    accept: 'text/html',
  };
  const result = gate({ method: 'GET', url: '/login', headers: browser });
  if (result.kind !== 'forward') throw new Error('refused');
  const request = new Request(`${layout.loginUiOrigin}/login`, {
    headers: Object.entries(result.headers).map(([name, value]): [string, string] => [
      name,
      String(value),
    ]),
  });
  const sent: Request[] = [];
  vi.stubGlobal('fetch', async (input: Request) => {
    sent.push(input);
    return new Response('{}');
  });
  await upstreamApiFetch(
    { request, url: new URL(request.url), platform: undefined },
    `https://ignored.example.test${target}`,
    { method: 'GET', headers: { accept: 'application/json' } },
    { AUTHRIM_LOGIN_UI_PROXY_SECRET: PROXY }
  );
  expect(sent).toHaveLength(1);
  return sent[0];
}

async function ingress(layout: AwsHostLayout, call: Request, nowMs = Date.now()) {
  const url = new URL(call.url);
  const host = lookupAwsPublicHost(buildAwsHostMap(layout), url.host);
  if (!host) throw new Error('host not in the layout');
  return resolveAwsBrowserContext({
    raw: call,
    host,
    layout,
    clientIp: '203.0.113.9',
    captured: { origin: call.headers.get('origin'), referer: call.headers.get('referer') },
    loginUiProxySecret: PROXY,
    nowMs,
  });
}

describe('start gate → UI upstreamApiFetch → API ingress', () => {
  it.each(Object.entries(LAYOUTS))(
    'the API accepts the signed call on the login host (%s)',
    async (_name, layout) => {
      const call = await throughTheUi(layout, '/api/auth/tenant-status?x=1');
      expect(call.url).toBe(`${layout.loginUiOrigin}/api/auth/tenant-status?x=1`);
      const context = await ingress(layout, call);
      expect(context).toMatchObject({
        viaLoginUi: true,
        clientIp: '198.51.100.7',
        presentedOrigin: { kind: 'absent' },
      });
    }
  );

  it('drops a tampered, stale or wrong-host statement', async () => {
    const layout = LAYOUTS.separate;
    const call = await throughTheUi(layout, '/api/auth/tenant-status');
    const assertion = call.headers.get('x-authrim-login-ui-assertion') ?? '';
    const [payload, mac] = assertion.split('.');
    const tampered = new Request(call, {
      headers: { 'x-authrim-login-ui-assertion': `${payload}x.${mac}` },
    });
    expect((await ingress(layout, tampered)).viaLoginUi).toBe(false);
    expect((await ingress(layout, call, Date.now() + 10 * 60_000)).viaLoginUi).toBe(false);
    // The same statement presented on another host of the layout.
    const elsewhere = new Request(call.url.replace('login.example.test', 'id.example.test'), {
      headers: call.headers,
    });
    const context = await ingress(layout, elsewhere);
    expect(context.viaLoginUi).toBe(false);
    expect(context.clientIp).toBe('203.0.113.9');
  });
});
