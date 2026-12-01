import type { DatabaseAdapter } from '../db/adapter';

/** Setup owns this registration; an ordinary RP cannot opt into the Login UI exception. */
export async function isManagedLoginUiClient(
  db: DatabaseAdapter,
  tenantId: string,
  clientId: string
): Promise<boolean> {
  const clients = await db.query<{ client_id: string }>(
    `SELECT client_id FROM oauth_clients
      WHERE tenant_id = ? AND client_name = ? AND description = ?
        AND is_trusted = TRUE AND token_endpoint_auth_method = 'none'
        AND browser_public_client_mode = 'cookie_fallback'
      LIMIT 2`,
    [
      tenantId,
      'Login UI',
      'System-managed public OAuth client used by the built-in Authrim Login UI.',
    ]
  );
  // Ambiguous registrations never authorize another client's Flow.
  return clients.length === 1 && clients[0]?.client_id === clientId;
}
