/**
 * Whether the first platform administrator has finished enrolling, on the Admin database.
 *
 * "Closed" means: an active admin user holds an unexpired global `role_ar_super_admin` assignment and has
 * an active sign-in passkey. Once that holds, setup tokens are no longer issued (maintenance
 * `issue-admin-setup`) or accepted (the admin host's `m0_setup` routes), and the setup grant may
 * be withdrawn (`close-admin-setup`) without locking the operator out.
 *
 * Read-only SQL in portable form; `placeholder` is the driver's parameter for the current time in
 * epoch milliseconds (`?` for a DatabaseAdapter, `$1` for a raw node-pg client).
 */
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';

export const PLATFORM_SUPER_ADMIN_ROLE_ID = 'role_ar_super_admin';
export const PLATFORM_TENANT_ID = 'default';

export function adminSetupClosedSql(placeholder: '?' | `$${number}`): string {
  return `SELECT 1 AS closed
      FROM admin_role_assignments ra
      JOIN admin_users u ON u.id = ra.admin_user_id
     WHERE ra.admin_role_id = '${PLATFORM_SUPER_ADMIN_ROLE_ID}'
       AND ra.scope_type = 'global'
       AND (ra.expires_at IS NULL OR ra.expires_at > ${placeholder})
       AND u.is_active = 1
       AND u.status = 'active'
       AND EXISTS (
         SELECT 1 FROM admin_credentials c
          WHERE c.admin_user_id = u.id
            AND c.factor_role = 'primary_passkey'
            AND c.status = 'active'
       )
     LIMIT 1`;
}

/**
 * The admin host's per-request check for `m0_setup`. Only "closed" is remembered (for the life of
 * the Lambda instance): once the first administrator exists the answer never goes back to "open"
 * here, and an "open" answer is asked again on the next request. A failed query rejects; the
 * caller refuses the request.
 */
export function createAdminSetupClosedCheck(
  db: Pick<DatabaseAdapter, 'queryOne'>,
  now: () => number = Date.now
): () => Promise<boolean> {
  let closed = false;
  return async () => {
    if (closed) return true;
    const row = await db.queryOne<{ closed: unknown }>(adminSetupClosedSql('?'), [now()]);
    if (row !== null && row !== undefined) closed = true;
    return closed;
  };
}
