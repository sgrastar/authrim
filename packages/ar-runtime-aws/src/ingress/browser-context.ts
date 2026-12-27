/**
 * What the API trusts about the browser behind a request, and the request the tenant handlers
 * see.
 *
 * Two kinds of request reach a tenant route: a browser calling the API itself, and the login UI's
 * server calling it on a browser's behalf. The second carries the login UI's signed statement of
 * what the browser presented (its Origin or Referer, its address). That statement replaces the
 * request's own evidence only when every check holds; otherwise it is ignored and the request is
 * judged on what it carried itself, as a direct browser call is.
 *
 * The presented origin always comes from the browser's own evidence (signed, or captured from
 * the raw request before any header is rewritten), never from the host the request arrived on.
 */
import { isIP } from 'node:net';
import {
  LOGIN_UI_ASSERTION_HEADER,
  PRESENTED_ORIGIN_HEADER,
  verifyLoginUiAssertion,
  type PresentedBrowserOrigin,
} from '@authrim/ar-lib-core';
import type { AwsHostLayout, AwsHostRole, AwsPublicHost } from './host-map';
import { isLoginApiPath } from './route-inventory';

export interface AwsBrowserContext {
  /** The host's own role (issuer when the host is the issuer's, then login, then admin). */
  hostRole: AwsHostRole;
  publicHost: string;
  canonicalIssuer: string;
  clientIp: string;
  /** True only when the login UI's signed statement was accepted. */
  viaLoginUi: boolean;
  /** The origin of the host the request arrived on; used to rebuild the URL only. */
  hostBrowserOrigin: string;
  /** The browser's own evidence of its origin, for CSRF and WebAuthn. */
  presentedOrigin: PresentedBrowserOrigin;
}

/**
 * Headers no client may set for a tenant handler: client address and forwarding headers, the
 * login UI proxy markers, the edge's own headers, the signed statement and the evidence derived
 * from it, and tenant or mode selectors. Every header starting with `x-authrim-mode` goes too.
 */
export const AWS_INGRESS_STRIPPED_HEADERS: readonly string[] = [
  'cf-connecting-ip',
  'true-client-ip',
  'x-real-ip',
  'x-forwarded-for',
  'x-forwarded-host',
  'forwarded',
  'x-authrim-ui-proxy',
  'x-authrim-browser-origin',
  'x-authrim-forwarded-host',
  'x-authrim-original-host',
  'x-authrim-forwarded-origin',
  'x-authrim-admin-ui-api-mode',
  LOGIN_UI_ASSERTION_HEADER,
  PRESENTED_ORIGIN_HEADER,
  'x-tenant-id',
  'cloudfront-viewer-address',
  'x-authrim-origin-verify',
];
const STRIPPED_PREFIX = 'x-authrim-mode';

/** A copy of `headers` without the stripped ones (and without any `except` listed). */
export function stripIngressHeaders(headers: Headers, except: readonly string[] = []): Headers {
  const result = new Headers(headers);
  const keep = new Set(except.map((name) => name.toLowerCase()));
  for (const name of AWS_INGRESS_STRIPPED_HEADERS) if (!keep.has(name)) result.delete(name);
  const prefixed: string[] = [];
  result.forEach((_value, name) => {
    if (name.toLowerCase().startsWith(STRIPPED_PREFIX)) prefixed.push(name);
  });
  for (const name of prefixed) result.delete(name);
  return result;
}

/** `URL.origin` of an http(s) URL, or undefined. */
function originOf(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/**
 * The browser's own evidence, from headers captured before anything was rewritten. An Origin
 * header that is not an http(s) origin (`null` included) is kept as the opaque origin `null`, so
 * an origin check refuses it rather than falling through to the Referer.
 */
export function presentedOriginFromHeaders(captured: {
  origin: string | null;
  referer: string | null;
}): PresentedBrowserOrigin {
  if (captured.origin !== null) {
    const origin = originOf(captured.origin);
    return origin !== undefined && origin === captured.origin
      ? { kind: 'present', origin, source: 'origin' }
      : { kind: 'present', origin: 'null', source: 'origin' };
  }
  if (captured.referer !== null) {
    const origin = originOf(captured.referer);
    if (origin !== undefined) return { kind: 'present', origin, source: 'referer' };
  }
  return { kind: 'absent' };
}

/** Signed evidence must name an exact origin (as `URL.origin` writes it) when present. */
function isExactPresentedOrigin(value: PresentedBrowserOrigin): boolean {
  return value.kind === 'absent' || originOf(value.origin) === value.origin;
}

function primaryRole(host: AwsPublicHost): AwsHostRole {
  if (host.roles.has('issuer')) return 'issuer';
  if (host.roles.has('login')) return 'login';
  return 'admin';
}

export async function resolveAwsBrowserContext(input: {
  raw: Request;
  host: AwsPublicHost;
  layout: AwsHostLayout;
  clientIp: string;
  captured: { origin: string | null; referer: string | null };
  loginUiProxySecret: string;
  nowMs: number;
}): Promise<AwsBrowserContext> {
  const { raw, host, layout } = input;
  const url = new URL(raw.url);
  const base = {
    hostRole: primaryRole(host),
    publicHost: host.host,
    canonicalIssuer: layout.issuerOrigin,
    hostBrowserOrigin: host.origin,
  };
  const direct: AwsBrowserContext = {
    ...base,
    clientIp: input.clientIp,
    viaLoginUi: false,
    presentedOrigin: presentedOriginFromHeaders(input.captured),
  };
  const header = raw.headers.get(LOGIN_UI_ASSERTION_HEADER);
  if (header === null || !host.roles.has('login') || !isLoginApiPath(url.pathname)) return direct;
  const assertion = await verifyLoginUiAssertion(input.loginUiProxySecret, header, {
    method: raw.method.toUpperCase(),
    target: `${url.pathname}${url.search}`,
    nowMs: input.nowMs,
  });
  if (
    assertion === null ||
    assertion.publicHost !== host.host ||
    originOf(assertion.hostBrowserOrigin) !== assertion.hostBrowserOrigin ||
    assertion.hostBrowserOrigin !== host.origin ||
    !isExactPresentedOrigin(assertion.presentedOrigin) ||
    isIP(assertion.clientIp) === 0
  ) {
    return direct;
  }
  return {
    ...base,
    clientIp: assertion.clientIp,
    viaLoginUi: true,
    presentedOrigin: assertion.presentedOrigin,
  };
}

/**
 * The request a tenant handler sees: addressed to the issuer, internal headers removed, and the
 * client address, scheme and presented origin set from the context. On a login host that is not
 * the issuer's, the request is marked as coming through the login UI with its browser origin.
 * There, and on any host whose login UI statement was accepted (the issuer host included), the
 * Origin comes from the presented origin, never from the transport: on that login host the issuer
 * when the browser presented the login origin (the issuer's own same-origin rules then apply), any
 * other presented origin as it is, and no Origin when none was presented.
 */
export function rebuildTenantRequest(
  raw: Request,
  ctx: AwsBrowserContext,
  layout: AwsHostLayout
): Request {
  const source = new URL(raw.url);
  const target = new URL(`${source.pathname}${source.search}`, layout.issuerOrigin);
  const headers = stripIngressHeaders(raw.headers);
  headers.delete('host');
  if (ctx.hostRole === 'login' || ctx.viaLoginUi) {
    const presented = ctx.presentedOrigin;
    if (presented.kind === 'present') {
      headers.set(
        'origin',
        ctx.hostRole === 'login' && presented.origin === layout.loginUiOrigin
          ? layout.issuerOrigin
          : presented.origin
      );
    } else {
      headers.delete('origin');
    }
  }
  if (ctx.hostRole === 'login') {
    headers.set('x-authrim-browser-origin', layout.loginUiOrigin);
    headers.set('x-authrim-ui-proxy', 'login-ui');
  }
  headers.set('x-forwarded-for', ctx.clientIp);
  headers.set('x-forwarded-proto', 'https');
  headers.set(PRESENTED_ORIGIN_HEADER, JSON.stringify(ctx.presentedOrigin));
  const method = raw.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD' && raw.body !== null;
  return new Request(target, {
    method: raw.method,
    headers,
    redirect: raw.redirect,
    signal: raw.signal,
    ...(hasBody ? { body: raw.body, duplex: 'half' } : {}),
  });
}
