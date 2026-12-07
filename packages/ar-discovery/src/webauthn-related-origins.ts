import type { Context } from 'hono';
import { createAuthContextFromHono, getTenantIdFromContext, type Env } from '@authrim/ar-lib-core';
import { readWebAuthnRelatedOrigins } from '@authrim/ar-lib-core/utils/webauthn-related-origins';

/** Live enabled RP opt-ins only. No credentials, tenant-wide origin allowlist or implicit grants. */
export async function webauthnRelatedOriginsHandler(c: Context<{ Bindings: Env }>) {
  c.header('Cache-Control', 'no-store');
  c.header('Vary', 'Host');
  const tenantId = getTenantIdFromContext(c);
  try {
    const adapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const clients = await adapter.query<{ webauthn_related_origins: string | null }>(
      'SELECT webauthn_related_origins FROM oauth_clients WHERE tenant_id = ? AND enabled = TRUE AND webauthn_related_origins IS NOT NULL ORDER BY client_id',
      [tenantId]
    );
    const origins = [
      ...new Set(
        clients.flatMap((client) => readWebAuthnRelatedOrigins(client.webauthn_related_origins))
      ),
    ].sort();
    if (!origins.length) return c.json({ error: 'not_found' }, 404);
    return c.json({ origins });
  } catch {
    return c.json({ error: 'temporarily_unavailable' }, 503);
  }
}
