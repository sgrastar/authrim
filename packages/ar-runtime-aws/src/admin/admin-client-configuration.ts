/**
 * The admin Env's `CLIENT_OWNED_CONFIGURATION` in a fresh environment: what a client delete does
 * with the configuration the client owns.
 *
 * On Cloudflare that is the client's `SETTINGS` keys and its `AUTHRIM_CONFIG` contract key. Here
 * neither store can hold one: `SETTINGS` reads the Admin database's `settings_documents` and
 * refuses every write except acknowledging the environment banner, a platform document
 * (admin-settings-store.ts, and the `m1_settings` route profile is the only one that saves
 * settings), and `AUTHRIM_CONFIG` is a reader with no keys. So there is nothing to delete, and this
 * port says so by checking it: a client-scoped settings document of the client (which only a
 * deployment that could write one would have) refuses the delete instead of being left behind.
 * One read through the Admin runtime role, which may SELECT `settings_documents`.
 */
import type { ClientOwnedConfigurationPort } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';

export const AWS_ADMIN_CLIENT_CONFIGURATION_PRESENT = 'aws_admin_client_configuration_present';

export function createAwsAdminClientConfiguration(
  admin: DatabaseAdapter
): ClientOwnedConfigurationPort {
  return {
    async deleteClientConfiguration(tenantId, clientId) {
      const present = await admin.queryOne<{ id: string }>(
        `SELECT id FROM settings_documents
          WHERE scope_kind = 'client' AND tenant_id = ? AND scope_id = ? LIMIT 1`,
        [tenantId, clientId],
        { consistencyClass: 'primary_required' }
      );
      if (present) throw new Error(AWS_ADMIN_CLIENT_CONFIGURATION_PRESENT);
    },
  };
}
