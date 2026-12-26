/**
 * Deployment-owned opt-in for the Admin API on the AWS runtime (manifest key `adminApi`).
 *
 * Absent: the runtime serves no Admin API, as before. Present: an admin Env is composed for the
 * named route profile and Admin API mode. Two read-only profiles exist: `m0`, and `m0_setup`, which
 * is `m0` plus the three setup-token routes that enrol the first administrator on a fresh Admin
 * database (paired with the Admin database's `setup` grant; both go back to `m0`/`read_only` once
 * `close-admin-setup` has run). Two writing profiles exist (mode `read_write` only, fresh
 * environments only), each needing the Control database and the admin audit log store:
 * `m1_settings`, `m0` plus saving the environment banner and reading the admin audit list, with
 * the Admin database's `settings` grant; and `m2_admin`, `m1_settings` plus managing the
 * administrators themselves (accounts, roles, groups, the IP allowlist, their own credentials),
 * with the `administration` grant. Each write commits with its audit record. `m3_directory`:
 * `m2_admin` plus three tenant and client writes in the Core database (tenant update, client
 * update, client secret rotation), with the `directory` grant and the Core writer role in place of
 * the Core reader; each is recorded as an intent, a marker committed with the change and an outcome.
 * `m4_clients`: `m3_directory` plus the client create and delete, with the `clients` grant, the
 * Core writer role's client rights and the Lookup writer role (the clients' discovery aliases, in
 * the environment's Lookup database), recorded the same way. `m5_users`: `m4_clients` plus the
 * end users' create and delete, with the `users` grant, the Core and Lookup writers' user rights
 * and the PII writer role in place of the PII reader (a new environment only: it needs the PII
 * writer and the tombstone keyring of its deployment secret, and exactly one Lookup key).
 */
import { isAwsUiOrigin } from '../ui/runtime-ui-config';

export type AwsAdminApiRouteProfile =
  | 'm0'
  | 'm0_setup'
  | 'm1_settings'
  | 'm2_admin'
  | 'm3_directory'
  | 'm4_clients'
  | 'm5_users'
  | 'm6_tenants';

export interface AwsAdminApiConfig {
  /**
   * The route profile the AWS ingress exposes. Both serve ar-management's `m0` Admin API profile;
   * `m0_setup` also serves the setup-token enrolment routes until the first administrator exists.
   */
  profile: AwsAdminApiRouteProfile;
  /**
   * The Admin API mode: `read_only`, or `read_write` together with a writing profile
   * (`m1_settings`, `m2_admin`, `m3_directory`, `m4_clients`, `m5_users`) and nothing else: that profile's allowlist is then the only thing
   * that keeps other writes out.
   */
  mode: 'read_only' | 'read_write';
  /** The admin console's HTTPS origin (no path, query or credentials). */
  origin: string;
}

/**
 * The ar-management Admin API profile each route profile serves. `m1_settings` (composed only with
 * mode `read_write`) is the one that reaches a write handler beyond sign-out: its allowlist is the
 * whole boundary, the shared read-only middleware no longer refuses anything under it.
 */
export const AWS_ADMIN_API_ALLOWLISTS = {
  m0: 'm0',
  m0_setup: 'm0',
  m1_settings: 'm1_settings',
  m2_admin: 'm2_admin',
  m3_directory: 'm3_directory',
  m4_clients: 'm4_clients',
  m5_users: 'm5_users',
  m6_tenants: 'm6_tenants',
} as const satisfies Record<AwsAdminApiRouteProfile, string>;

const PROFILES: ReadonlySet<string> = new Set<AwsAdminApiRouteProfile>([
  'm0',
  'm0_setup',
  'm1_settings',
  'm2_admin',
  'm3_directory',
  'm4_clients',
  'm5_users',
  'm6_tenants',
]);
const MODES: ReadonlySet<string> = new Set(['read_only', 'read_write']);
export const AWS_ADMIN_API_MODE_PROFILE_MISMATCH = 'aws_admin_api_mode_profile_mismatch';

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
  // `read_write` with any other profile would leave only the shared read-only middleware's absence
  // between the console and every write route; a writing profile without it would serve nothing
  // new.
  if ((mode === 'read_write') !== AWS_ADMIN_API_PROFILE_WRITES[profile as AwsAdminApiRouteProfile])
    throw new Error(AWS_ADMIN_API_MODE_PROFILE_MISMATCH);
  return {
    profile: profile as AwsAdminApiRouteProfile,
    mode: mode as AwsAdminApiConfig['mode'],
    origin,
  };
}

/**
 * Whether a route profile serves Admin API writes beyond signing in and out (and the setup
 * enrolment, which ar-auth serves outside the release rollout fence). Total over the profiles, so
 * a profile added later must say whether it writes.
 */
export const AWS_ADMIN_API_PROFILE_WRITES = {
  m0: false,
  m0_setup: false,
  m1_settings: true,
  m2_admin: true,
  m3_directory: true,
  m4_clients: true,
  m5_users: true,
  m6_tenants: true,
} as const satisfies Record<AwsAdminApiRouteProfile, boolean>;

/**
 * Whether a route profile writes the Core database (through the Core writer role, never the
 * reader). Total over the profiles, like AWS_ADMIN_API_PROFILE_WRITES.
 */
export const AWS_ADMIN_API_PROFILE_WRITES_CORE = {
  m0: false,
  m0_setup: false,
  m1_settings: false,
  m2_admin: false,
  m3_directory: true,
  m4_clients: true,
  m5_users: true,
  m6_tenants: true,
} as const satisfies Record<AwsAdminApiRouteProfile, boolean>;

export const AWS_ADMIN_API_CORE_WRITER_DATABASE_URL_REQUIRED =
  'aws_admin_api_core_writer_database_url_required';

/**
 * Whether a route profile writes the Lookup database (the clients' discovery aliases, through the
 * Lookup writer role). Total over the profiles, like AWS_ADMIN_API_PROFILE_WRITES.
 */
export const AWS_ADMIN_API_PROFILE_WRITES_LOOKUP = {
  m0: false,
  m0_setup: false,
  m1_settings: false,
  m2_admin: false,
  m3_directory: false,
  m4_clients: true,
  m5_users: true,
  m6_tenants: true,
} as const satisfies Record<AwsAdminApiRouteProfile, boolean>;

export const AWS_ADMIN_API_LOOKUP_WRITER_DATABASE_URL_REQUIRED =
  'aws_admin_api_lookup_writer_database_url_required';

/**
 * Whether a route profile writes the PII database (through the PII writer role, never the
 * reader): `m5_users`, which creates and deletes end users. Total over the profiles, like
 * AWS_ADMIN_API_PROFILE_WRITES.
 */
export const AWS_ADMIN_API_PROFILE_WRITES_PII = {
  m0: false,
  m0_setup: false,
  m1_settings: false,
  m2_admin: false,
  m3_directory: false,
  m4_clients: false,
  m5_users: true,
  m6_tenants: true,
} as const satisfies Record<AwsAdminApiRouteProfile, boolean>;

export const AWS_ADMIN_API_PII_WRITER_DATABASE_URL_REQUIRED =
  'aws_admin_api_pii_writer_database_url_required';

/** Whether this composition lets administrative writes reach ar-management's handlers. */
export function awsAdminApiComposesWrites(config: AwsAdminApiConfig): boolean {
  return (config.mode as string) !== 'read_only' || AWS_ADMIN_API_PROFILE_WRITES[config.profile];
}

export const AWS_ADMIN_API_CONTROL_DATABASE_REQUIRED = 'aws_admin_api_control_database_required';

/**
 * A fresh environment's Control rule, checked at startup: a composition that writes needs the
 * Control database, because every admin write passes the release rollout fence and only a real
 * Control database can answer it honestly (the no-rollout port refuses to be built for anything
 * but a read-only Admin API). Read-only compositions run with or without it, as before.
 */
export function assertAwsAdminControlComposition(input: {
  composesWrites: boolean;
  controlDatabaseUrl: string | undefined;
}): void {
  if (input.composesWrites && input.controlDatabaseUrl === undefined)
    throw new Error(AWS_ADMIN_API_CONTROL_DATABASE_REQUIRED);
}

export const AWS_ADMIN_API_AUDIT_STORE_REQUIRED = 'aws_admin_api_audit_store_required';

/**
 * A fresh environment's audit rule, checked at startup: a composition that writes needs the admin
 * audit log store, because each write commits with its encrypted audit record or not at all.
 */
export function assertAwsAdminAuditComposition(input: {
  composesWrites: boolean;
  auditStorePresent: boolean;
}): void {
  if (input.composesWrites && !input.auditStorePresent)
    throw new Error(AWS_ADMIN_API_AUDIT_STORE_REQUIRED);
}

/** What the deployment secret must hold once `adminApi` is set. */
export interface AwsAdminApiSecretFields {
  adminDatabaseUrl?: string;
  /** The SELECT-only Core and PII reader roles' URLs; never the tenant's owner URLs. */
  adminCoreDatabaseUrl?: string;
  adminPiiDatabaseUrl?: string;
  /**
   * The Admin API's Core writer role's URL (`<core database>_admin_writer`); used only by a profile
   * that writes the Core database (`m3_directory`), and never the owner's URL.
   */
  adminCoreWriterDatabaseUrl?: string;
  /**
   * The Admin API's Lookup writer role's URL (`<lookup database>_admin_writer`); used only by a
   * profile that writes the Lookup database (`m4_clients`), and never the owner's URL.
   */
  adminLookupWriterDatabaseUrl?: string;
  /**
   * The Admin API's PII writer role's URL (`<pii database>_admin_writer`); used only by a profile
   * that writes the PII database, and never the owner's URL.
   */
  adminPiiWriterDatabaseUrl?: string;
  /** The tenant's own (owner) URLs, only to refuse a reader URL that names the same user. */
  coreDatabaseUrl?: string;
  piiDatabaseUrl?: string;
  /** The Lookup database's owner URL, only to refuse a Lookup writer URL naming the same user. */
  lookupDatabaseOwnerUrl?: string;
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
  assertAwsAdminApiSecrets(secrets);
}

/**
 * The secret half of assertAwsAdminApiDeployment, alone. A fresh environment (no restored tenant)
 * calls only this: it has no tenant issuer whose host the console could share, and it serves
 * nothing but the console's host.
 */
export function assertAwsAdminApiSecrets(secrets: AwsAdminApiSecretFields): void {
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
  if (secrets.adminCoreWriterDatabaseUrl !== undefined) {
    // Its own login role: never an owner, nor either reader.
    const writer = databaseUser(secrets.adminCoreWriterDatabaseUrl);
    if (
      writer === undefined ||
      writer === '' ||
      owners.includes(writer) ||
      writer === databaseUser(secrets.adminCoreDatabaseUrl) ||
      writer === databaseUser(secrets.adminPiiDatabaseUrl)
    )
      throw new Error('aws_admin_api_writer_database_url_invalid');
  }
  if (secrets.adminLookupWriterDatabaseUrl !== undefined) {
    // Its own login role: never an owner (the Lookup database's included), a reader or the Core
    // writer.
    const writer = databaseUser(secrets.adminLookupWriterDatabaseUrl);
    if (
      writer === undefined ||
      writer === '' ||
      owners.includes(writer) ||
      writer === databaseUser(secrets.lookupDatabaseOwnerUrl) ||
      writer === databaseUser(secrets.adminCoreDatabaseUrl) ||
      writer === databaseUser(secrets.adminPiiDatabaseUrl) ||
      writer === databaseUser(secrets.adminCoreWriterDatabaseUrl) ||
      writer === databaseUser(secrets.adminDatabaseUrl)
    )
      throw new Error('aws_admin_api_writer_database_url_invalid');
  }
  if (secrets.adminPiiWriterDatabaseUrl !== undefined) {
    // Its own login role: never an owner (the Lookup database's included), a reader, the Core or
    // Lookup writer, or the Admin runtime role.
    const writer = databaseUser(secrets.adminPiiWriterDatabaseUrl);
    if (
      writer === undefined ||
      writer === '' ||
      owners.includes(writer) ||
      writer === databaseUser(secrets.lookupDatabaseOwnerUrl) ||
      writer === databaseUser(secrets.adminCoreDatabaseUrl) ||
      writer === databaseUser(secrets.adminPiiDatabaseUrl) ||
      writer === databaseUser(secrets.adminCoreWriterDatabaseUrl) ||
      writer === databaseUser(secrets.adminLookupWriterDatabaseUrl) ||
      writer === databaseUser(secrets.adminDatabaseUrl)
    )
      throw new Error('aws_admin_api_writer_database_url_invalid');
  }
}

/**
 * The PII URL the admin Env connects with for a route profile: the writer's for a profile that
 * writes the PII database (refused without it), otherwise the SELECT-only reader's. A writer URL
 * is never used by any other profile.
 */
export function awsAdminPiiDatabaseUrl(
  config: Pick<AwsAdminApiConfig, 'profile'>,
  urls: { adminPiiDatabaseUrl: string; adminPiiWriterDatabaseUrl?: string }
): string {
  if (!AWS_ADMIN_API_PROFILE_WRITES_PII[config.profile]) return urls.adminPiiDatabaseUrl;
  if (urls.adminPiiWriterDatabaseUrl === undefined)
    throw new Error(AWS_ADMIN_API_PII_WRITER_DATABASE_URL_REQUIRED);
  return urls.adminPiiWriterDatabaseUrl;
}

/**
 * The Lookup writer URL the admin Env connects with for a route profile: required by a profile
 * that writes the Lookup database, never used (undefined) by any other.
 */
export function awsAdminLookupDatabaseUrl(
  config: Pick<AwsAdminApiConfig, 'profile'>,
  urls: { adminLookupWriterDatabaseUrl?: string }
): string | undefined {
  if (!AWS_ADMIN_API_PROFILE_WRITES_LOOKUP[config.profile]) return undefined;
  if (urls.adminLookupWriterDatabaseUrl === undefined)
    throw new Error(AWS_ADMIN_API_LOOKUP_WRITER_DATABASE_URL_REQUIRED);
  return urls.adminLookupWriterDatabaseUrl;
}

/**
 * The Core URL the admin Env connects with for a route profile: the writer's for a profile that
 * writes the Core database (refused without it), otherwise the SELECT-only reader's. A writer URL
 * is never used by any other profile.
 */
export function awsAdminCoreDatabaseUrl(
  config: Pick<AwsAdminApiConfig, 'profile'>,
  urls: { adminCoreDatabaseUrl: string; adminCoreWriterDatabaseUrl?: string }
): string {
  if (!AWS_ADMIN_API_PROFILE_WRITES_CORE[config.profile]) return urls.adminCoreDatabaseUrl;
  if (urls.adminCoreWriterDatabaseUrl === undefined)
    throw new Error(AWS_ADMIN_API_CORE_WRITER_DATABASE_URL_REQUIRED);
  return urls.adminCoreWriterDatabaseUrl;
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
