import { readWebAuthnRelatedOrigins } from './webauthn-related-origins';
import type { DatabaseAdapter } from '../db/adapter';

/** Browser protocol APIs; an RP's callback never grants access to Admin or account pages. */
export function isRpBrowserEndpoint(path: string): boolean {
  return (
    ['/token', '/userinfo', '/authorize', '/logout', '/jwks.json', '/api/check'].includes(path) ||
    [
      '/.well-known/',
      '/api/auth/',
      '/api/v1/auth/',
      '/api/v1/login/interactions',
      '/api/sessions/',
    ].some(
      (prefix) =>
        path === prefix.replace(/\/$/, '') ||
        path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')
    )
  );
}

export function isWebOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === origin;
  } catch {
    return false;
  }
}

/** Read live client state so disabling a client or removing a callback revokes the origin. */
export async function isRegisteredClientOrigin(
  adapter: Pick<DatabaseAdapter, 'query'>,
  tenantId: string,
  origin: string,
  clientId?: string
): Promise<boolean> {
  if (!isWebOrigin(origin)) return false;
  const rows = await adapter.query<{
    redirect_uris: unknown;
    webauthn_related_origins?: unknown;
    registry_origin: string | null;
    cors_allowed: number | boolean | null;
  }>(
    `SELECT c.redirect_uris, c.webauthn_related_origins, r.origin AS registry_origin, r.cors_allowed
       FROM oauth_clients c
       LEFT JOIN web_origin_registry r ON r.tenant_id = c.tenant_id AND r.client_id = c.client_id
         AND r.origin = ? AND r.is_active = TRUE
      WHERE c.tenant_id = ? AND c.enabled = TRUE${clientId === undefined ? '' : ' AND c.client_id = ?'}`,
    [origin, tenantId, ...(clientId === undefined ? [] : [clientId])]
  );
  return rows.some((row) => {
    if (row.registry_origin !== null) return row.cors_allowed === true || row.cors_allowed === 1;
    if (readWebAuthnRelatedOrigins(row.webauthn_related_origins).includes(origin)) return true;
    let redirects: unknown = row.redirect_uris;
    if (typeof redirects === 'string') {
      try {
        redirects = JSON.parse(redirects);
      } catch {
        return false;
      }
    }
    return (
      Array.isArray(redirects) &&
      redirects.some((value: unknown) => {
        if (typeof value !== 'string') return false;
        try {
          const url = new URL(value);
          return !url.username && !url.password && url.origin === origin;
        } catch {
          return false;
        }
      })
    );
  });
}
