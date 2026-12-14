/**
 * Maintenance actions that let a brand-new AWS environment enrol its first platform administrator
 * (no Cloudflare backup restored), run as the Admin database's owner under the maintenance lock.
 *
 * `issue-admin-setup` writes the rows Cloudflare's first-administrator setup writes
 * (ar-auth setup.ts and ar-lib-core system-init.ts `assignSystemAdminRole`): an active admin user
 * of the platform tenant with a verified, lowercased email, a global `role_ar_super_admin`
 * assignment with no expiry, and a pending setup token created by `initial_setup`. The token is
 * then redeemed on the admin host (`m0_setup` routes) while the runtime role has the `setup`
 * grant. `close-admin-setup` withdraws that grant again and revokes any token still pending.
 * `admin-setup-status` only reads: whether the first administrator has enrolled and whether an
 * unexpired token is pending.
 *
 * Refusals are named errors (`aws_admin_setup_*`); the handler passes only the name on.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  PLATFORM_SUPER_ADMIN_ROLE_ID,
  PLATFORM_TENANT_ID,
  adminSetupClosedSql,
} from '../admin/admin-setup-state';
import {
  adminRuntimeGrantStatements,
  effectiveAdminRuntimeProfile,
  type AdminDatabaseProfile,
  type MaintenanceSqlClient,
} from './database';

export const ADMIN_SETUP_TTL_SECONDS = { default: 3600, min: 600, max: 86_400 } as const;
/** As the Cloudflare setup form (ar-auth setup.ts MAX_NAME_LENGTH). */
const MAX_DISPLAY_NAME_LENGTH = 200;
const EMAIL =
  /^[^\s@"'<>()[\],;:\\]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const CONTROL = /[\u0000-\u001f\u007f]/u;

export interface IssueAdminSetupInput {
  /** Lowercased. */
  email: string;
  displayName?: string;
  ttlSeconds: number;
}

export interface IssueAdminSetupResult {
  status: 'admin-setup-issued';
  adminUserId: string;
  email: string;
  createdAdminUser: boolean;
  /** The setup token. Returned here only: never logged or stored anywhere else by this action. */
  token: string;
  expiresAt: number;
}

/** Read-only: no token, no email, no user id. */
export interface AdminSetupStatusResult {
  status: 'admin-setup-status';
  /** The closed predicate (adminSetupClosedSql): the first administrator has enrolled. */
  enrolled: boolean;
  /** Whether an unexpired pending setup token exists (any user). */
  pendingToken: boolean;
  /** The latest expiry of those tokens (epoch milliseconds), or null when there is none. */
  pendingExpiresAt: number | null;
}

export interface CloseAdminSetupResult {
  status: 'admin-setup-closed';
  /** The profile re-applied: `read_only` for a configured `setup`, otherwise the configured one. */
  runtimeProfile: Exclude<AdminDatabaseProfile, 'setup'>;
  revokedTokens: number;
}

function invalid(): never {
  throw new Error('aws_maintenance_configuration_invalid');
}

/** A refusal with a stable name the handler may report. */
function refuse(code: string): never {
  throw new Error(`aws_admin_setup_${code}`);
}

/**
 * The event's own keys besides `action`: `email` (required), `displayName` and `ttlSeconds`
 * (optional). Anything else, or any value out of bounds, is refused.
 */
export function parseIssueAdminSetupInput(event: Record<string, unknown>): IssueAdminSetupInput {
  const allowed = new Set(['action', 'email', 'displayName', 'ttlSeconds']);
  if (Object.keys(event).some((key) => !allowed.has(key))) invalid();
  const { email, displayName, ttlSeconds } = event;
  if (typeof email !== 'string' || email.length > 254) invalid();
  const normalized = email.toLowerCase();
  if (!EMAIL.test(normalized)) invalid();
  if (
    displayName !== undefined &&
    (typeof displayName !== 'string' ||
      displayName.length < 1 ||
      displayName.length > MAX_DISPLAY_NAME_LENGTH ||
      displayName.trim() !== displayName ||
      CONTROL.test(displayName))
  )
    invalid();
  const ttl = ttlSeconds === undefined ? ADMIN_SETUP_TTL_SECONDS.default : ttlSeconds;
  if (
    typeof ttl !== 'number' ||
    !Number.isInteger(ttl) ||
    ttl < ADMIN_SETUP_TTL_SECONDS.min ||
    ttl > ADMIN_SETUP_TTL_SECONDS.max
  )
    invalid();
  return {
    email: normalized,
    ...(displayName !== undefined ? { displayName } : {}),
    ttlSeconds: ttl,
  };
}

async function isClosed(client: MaintenanceSqlClient, now: number): Promise<boolean> {
  const result = await client.query(adminSetupClosedSql('$1'), [now]);
  return result.rows.length > 0;
}

async function inTransaction<T>(client: MaintenanceSqlClient, run: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const value = await run();
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export interface AdminSetupDependencies {
  now?: () => number;
  token?: () => string;
  id?: () => string;
}

/** 256 random bits, base64url (43 characters), as the Cloudflare setup token generator. */
function newToken(): string {
  return btoa(String.fromCharCode(...randomBytes(32)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

/**
 * Issue a setup token for the first platform administrator, in one transaction on the Admin
 * database's owner connection.
 *
 * Refuses (`aws_admin_setup_<code>`):
 * - `closed`: an active super admin with an active passkey already exists (checked first, and
 *   again by the token insert itself, so an enrolment that commits meanwhile still wins);
 * - `role_missing`: the platform role is not seeded;
 * - `pending_admin_conflict`: another email already holds the platform role (an earlier issue for
 *   a different address); issue again with that email, or remove that user first;
 * - `admin_inactive`: the email belongs to an inactive or non-active user (never reactivated here);
 * - `admin_has_passkey`: the email's user already has an active passkey.
 *
 * An existing active user with the email is reused unchanged (its name is not rewritten); every
 * earlier pending token of that user is revoked before the new one is inserted.
 */
export async function issueAdminSetup(
  client: MaintenanceSqlClient,
  input: IssueAdminSetupInput,
  dependencies: AdminSetupDependencies = {}
): Promise<IssueAdminSetupResult> {
  const now = (dependencies.now ?? Date.now)();
  const token = (dependencies.token ?? newToken)();
  const id = dependencies.id ?? randomUUID;
  const expiresAt = now + input.ttlSeconds * 1000;
  return inTransaction(client, async () => {
    if (await isClosed(client, now)) refuse('closed');
    const role = await client.query(
      `SELECT id FROM admin_roles
        WHERE id = $1 AND tenant_id = $2 AND name = 'ar_super_admin' AND is_system = 1`,
      [PLATFORM_SUPER_ADMIN_ROLE_ID, PLATFORM_TENANT_ID]
    );
    if (role.rows.length !== 1) refuse('role_missing');
    const conflict = await client.query(
      `SELECT 1 FROM admin_role_assignments ra
         JOIN admin_users u ON u.id = ra.admin_user_id
        WHERE ra.admin_role_id = $1 AND ra.scope_type = 'global' AND u.email <> $2
        LIMIT 1`,
      [PLATFORM_SUPER_ADMIN_ROLE_ID, input.email]
    );
    if (conflict.rows.length > 0) refuse('pending_admin_conflict');
    const existing = await client.query<{ id: string; is_active: unknown; status: string }>(
      'SELECT id, is_active, status FROM admin_users WHERE tenant_id = $1 AND email = $2',
      [PLATFORM_TENANT_ID, input.email]
    );
    let adminUserId: string;
    const createdAdminUser = existing.rows.length === 0;
    if (createdAdminUser) {
      adminUserId = id();
      await client.query(
        `INSERT INTO admin_users (
           id, tenant_id, email, email_verified, name, password_hash,
           is_active, status, mfa_enabled, mfa_method, totp_secret_encrypted,
           last_login_at, last_login_ip, failed_login_count, locked_until,
           created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, 1, $4, NULL, 1, 'active', 0, NULL, NULL, NULL, NULL, 0, NULL,
                   NULL, CAST($5 AS BIGINT), CAST($5 AS BIGINT))`,
        [adminUserId, PLATFORM_TENANT_ID, input.email, input.displayName ?? null, now]
      );
    } else {
      const user = existing.rows[0];
      if (Number(user.is_active) !== 1 || user.status !== 'active') refuse('admin_inactive');
      adminUserId = user.id;
      const passkey = await client.query(
        `SELECT 1 FROM admin_credentials
          WHERE admin_user_id = $1 AND factor_role = 'primary_passkey' AND status = 'active'
          LIMIT 1`,
        [adminUserId]
      );
      if (passkey.rows.length > 0) refuse('admin_has_passkey');
    }
    // The first administrator keeps the role: a finite assignment (even an unexpired one) does
    // not count, and a non-expiring one is added beside it. The table's UNIQUE (user, role,
    // scope_type, scope_id) allows that, since a global assignment's scope_id is NULL; the finite
    // row is left to expire as recorded rather than rewritten.
    await client.query(
      `INSERT INTO admin_role_assignments (
         id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id,
         expires_at, assigned_by, created_at
       )
       SELECT $1, $2, $3, $4, 'global', NULL, NULL, NULL, CAST($5 AS BIGINT)
        WHERE NOT EXISTS (
          SELECT 1 FROM admin_role_assignments
           WHERE admin_user_id = $3 AND admin_role_id = $4 AND scope_type = 'global'
             AND expires_at IS NULL
        )`,
      [id(), PLATFORM_TENANT_ID, adminUserId, PLATFORM_SUPER_ADMIN_ROLE_ID, now]
    );
    await client.query(
      `UPDATE admin_setup_tokens SET status = 'revoked'
        WHERE admin_user_id = $1 AND status = 'pending'`,
      [adminUserId]
    );
    const inserted = await client.query(
      `INSERT INTO admin_setup_tokens (
         id, tenant_id, admin_user_id, status, expires_at, created_at, created_by
       )
       SELECT $1, $2, $3, 'pending', CAST($4 AS BIGINT), CAST($5 AS BIGINT), 'initial_setup'
        WHERE NOT EXISTS (${adminSetupClosedSql('$5')})`,
      [token, PLATFORM_TENANT_ID, adminUserId, expiresAt, now]
    );
    if (inserted.rowCount !== 1) refuse('closed');
    return {
      status: 'admin-setup-issued',
      adminUserId,
      email: input.email,
      createdAdminUser,
      token,
      expiresAt,
    };
  });
}

/**
 * Withdraw the setup grant: re-apply the Admin runtime role's grant for a closed environment
 * (`effectiveAdminRuntimeProfile`: `read_only` for a configured `setup`, otherwise the configured
 * profile, so a run after phase two keeps `settings`/`administration`), so the serving role can no
 * longer consume setup tokens or insert credentials, and revoke every pending setup token, in one
 * transaction. Idempotent. Refuses with `aws_admin_setup_not_enrolled` while no active super admin
 * with an active passkey exists, so the operator cannot close setup before anyone can sign in.
 */
export async function closeAdminSetup(
  client: MaintenanceSqlClient,
  runtimeRole: string,
  configuredProfile: AdminDatabaseProfile,
  dependencies: Pick<AdminSetupDependencies, 'now'> = {}
): Promise<CloseAdminSetupResult> {
  const now = (dependencies.now ?? Date.now)();
  // Checks the role name and the profile before any query.
  adminRuntimeGrantStatements(runtimeRole, configuredProfile);
  return inTransaction(client, async () => {
    if (!(await isClosed(client, now))) refuse('not_enrolled');
    const profile = await effectiveAdminRuntimeProfile(client, configuredProfile, now);
    // Closed was just established, so a configured `setup` resolves to `read_only`.
    if (profile === 'setup') refuse('not_enrolled');
    for (const sql of adminRuntimeGrantStatements(runtimeRole, profile)) await client.query(sql);
    const revoked = await client.query(
      "UPDATE admin_setup_tokens SET status = 'revoked' WHERE status = 'pending'"
    );
    return {
      status: 'admin-setup-closed',
      runtimeProfile: profile,
      revokedTokens: revoked.rowCount ?? 0,
    };
  });
}

/**
 * Where the first administrator's setup stands, read in one snapshot on the Admin database's owner
 * connection: enrolled (the closed predicate), and the latest unexpired pending token's expiry.
 * Writes nothing and returns no secret, email or user id.
 */
export async function adminSetupStatus(
  client: MaintenanceSqlClient,
  dependencies: Pick<AdminSetupDependencies, 'now'> = {}
): Promise<AdminSetupStatusResult> {
  const now = (dependencies.now ?? Date.now)();
  return inTransaction(client, async () => {
    const enrolled = await isClosed(client, now);
    const pending = await client.query<{ expires_at: unknown }>(
      `SELECT expires_at FROM admin_setup_tokens
        WHERE status = 'pending' AND expires_at > $1
        ORDER BY expires_at DESC
        LIMIT 1`,
      [now]
    );
    // node-pg returns BIGINT as a string.
    const raw = pending.rows[0]?.expires_at;
    const expiresAt = raw === undefined ? null : Number(raw);
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now)) invalid();
    return {
      status: 'admin-setup-status',
      enrolled,
      pendingToken: expiresAt !== null,
      pendingExpiresAt: expiresAt,
    };
  });
}
