/**
 * Deployment-owned opt-in for the Admin API on the AWS runtime (manifest key `adminApi`).
 *
 * Absent: the runtime serves no Admin API, as before. Present: an admin Env is composed for the
 * named route profile and Admin API mode. Only the read-only M0 profile exists today; the mode is
 * still named so that a wider one is added here, as configuration, when AWS becomes the primary.
 */
import { isAwsUiOrigin } from '../ui/runtime-ui-config';

export interface AwsAdminApiConfig {
  /** The Admin API route profile the AWS ingress exposes (ar-management `AWS_ADMIN_API_PROFILES`). */
  profile: 'm0';
  /**
   * The Admin API mode. Only `read_only` is accepted: `read_write` is added when AWS becomes the
   * primary, together with a Control database for the release rollout fence.
   */
  mode: 'read_only';
  /** The admin console's HTTPS origin (no path, query or credentials). */
  origin: string;
}

const PROFILES: ReadonlySet<string> = new Set(['m0']);
const MODES: ReadonlySet<string> = new Set(['read_only']);

function invalid(): never {
  throw new Error('aws_admin_api_config_invalid');
}

/** Exact keys, known profile and mode, HTTPS origin only. Anything else fails closed. */
export function normalizeAwsAdminApiConfig(value: unknown): AwsAdminApiConfig {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== 'mode,origin,profile'
  )
    invalid();
  const { profile, mode, origin } = value as Record<string, unknown>;
  if (
    typeof profile !== 'string' ||
    !PROFILES.has(profile) ||
    typeof mode !== 'string' ||
    !MODES.has(mode) ||
    !isAwsUiOrigin(origin)
  )
    invalid();
  return { profile: profile as 'm0', mode: mode as 'read_only', origin };
}

/** What the deployment secret must hold once `adminApi` is set. */
export interface AwsAdminApiSecretFields {
  adminDatabaseUrl?: string;
  /** The SELECT-only Core and PII reader roles' URLs; never the tenant's owner URLs. */
  adminCoreDatabaseUrl?: string;
  adminPiiDatabaseUrl?: string;
  /** The tenant's own (owner) URLs, only to refuse a reader URL that names the same user. */
  coreDatabaseUrl?: string;
  piiDatabaseUrl?: string;
  loggingCursorHmacSecret?: string;
}

function databaseUser(url: string | undefined): string | undefined {
  try {
    return url === undefined ? undefined : decodeURIComponent(new URL(url).username);
  } catch {
    return undefined;
  }
}

/**
 * Refuse a half-configured Admin API at startup: the opt-in needs the Admin database's runtime
 * role URL, the SELECT-only Core and PII reader URLs and the cursor HMAC secret in the pinned
 * deployment secret. None is derived, and the tenant's owner URLs are never a fallback. The
 * console must also have its own host: admin passkeys (rpID) and the admin session cookie stay
 * off the tenant issuer's host.
 */
export function assertAwsAdminApiDeployment(
  config: AwsAdminApiConfig | undefined,
  secrets: AwsAdminApiSecretFields,
  issuerOrigin: string
): void {
  if (config === undefined) return;
  if (sharesAwsAdminHost(config.origin, issuerOrigin))
    throw new Error('aws_admin_api_origin_conflict');
  if (typeof secrets.adminDatabaseUrl !== 'string')
    throw new Error('aws_admin_api_database_url_required');
  if (typeof secrets.loggingCursorHmacSecret !== 'string')
    throw new Error('aws_admin_api_logging_cursor_secret_required');
  if (typeof secrets.adminCoreDatabaseUrl !== 'string')
    throw new Error('aws_admin_api_core_database_url_required');
  if (typeof secrets.adminPiiDatabaseUrl !== 'string')
    throw new Error('aws_admin_api_pii_database_url_required');
  const owners = [databaseUser(secrets.coreDatabaseUrl), databaseUser(secrets.piiDatabaseUrl)];
  for (const reader of [secrets.adminCoreDatabaseUrl, secrets.adminPiiDatabaseUrl]) {
    const user = databaseUser(reader);
    if (user === undefined || user === '' || owners.includes(user))
      throw new Error('aws_admin_api_reader_database_url_invalid');
  }
}

/**
 * Whether the console's origin is on the issuer's host. Compared by hostname, not origin: cookies
 * are not scoped by port and the WebAuthn rpID is the hostname, so another port is the same host.
 * An issuer that is not a URL counts as shared (fail closed).
 */
export function sharesAwsAdminHost(adminOrigin: string, issuerUrl: string): boolean {
  try {
    return new URL(adminOrigin).hostname === new URL(issuerUrl).hostname;
  } catch {
    return true;
  }
}
