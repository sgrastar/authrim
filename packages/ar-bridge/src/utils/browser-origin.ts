/**
 * Where the browser is, for a request the login UI's proxy (or an ingress in its place) forwarded:
 * the request is then addressed to the issuer, while the browser keeps cookies for the host it
 * asked. The proxy says so with its marker and the browser's origin; a public entry removes both
 * from what a visitor sends.
 */
import type { Context } from 'hono';
import {
  buildIssuerUrl,
  cloudflarePresentedOrigin,
  isManagedLoginUiClient,
  isWebOrigin,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';

/** Whether the request came through the login UI's host. */
export function isLoginUiProxied(c: Context<{ Bindings: Env }>): boolean {
  return c.req.header('X-Authrim-Ui-Proxy') === 'login-ui';
}

/**
 * The origin a proxied request's page is on: the proxy replaces the browser's own Origin with the
 * issuer's. Undefined when no proxy is in between; null when the proxy names none.
 */
export function proxiedPageOrigin(c: Context<{ Bindings: Env }>): string | null | undefined {
  if (!isLoginUiProxied(c)) return undefined;
  const presented = cloudflarePresentedOrigin(c);
  return presented.kind === 'present' ? presented.origin : null;
}

/** The host the request is addressed to, as the entry in front of this service names it. */
export function addressedHost(c: Context<{ Bindings: Env }>): string {
  const named = c.req.header('X-Authrim-Forwarded-Host') ?? new URL(c.req.url).host;
  return named.trim().toLowerCase();
}

/**
 * The login UI's own origin, when the browser is on it and it is not the issuer's: its session and
 * the cookies it is given stay on that host. Null when the browser is on the issuer (or on the
 * host the request is addressed to), and when the origin is not an active one of the tenant's
 * login UI client: a header alone never decides where a browser is sent.
 */
export async function separateLoginOrigin(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  getCoreAdapter: () => DatabaseAdapter
): Promise<string | null> {
  if (!isLoginUiProxied(c)) return null;
  const origin = c.req.header('X-Authrim-Browser-Origin');
  if (!origin || !isWebOrigin(origin)) return null;
  if (origin === new URL(buildIssuerUrl(c.env, tenantId)).origin) return null;
  if (new URL(origin).host === addressedHost(c)) return null;
  return (await isLoginUiOrigin(getCoreAdapter(), tenantId, origin)) ? origin : null;
}

/**
 * Whether `origin` (scheme, host and port, exactly) is an active one of the tenant's login UI
 * client. Read from the store, so a withdrawn origin is refused at once.
 */
export async function isLoginUiOrigin(
  db: DatabaseAdapter,
  tenantId: string,
  origin: string
): Promise<boolean> {
  const clients = await db.query<{ client_id: string }>(
    `SELECT client_id FROM web_origin_registry
      WHERE tenant_id = ? AND origin = ? AND is_active = 1`,
    [tenantId, origin]
  );
  for (const client of clients) {
    if (await isManagedLoginUiClient(db, tenantId, client.client_id)) return true;
  }
  return false;
}
