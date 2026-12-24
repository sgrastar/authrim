/**
 * The Env for Admin API requests on the AWS runtime, derived from a tenant's Env.
 *
 * A separate object: the tenant Env is never mutated and tenant requests never see an admin
 * binding. What the admin side may do is decided here by composition (the configured profile and
 * mode), not by runtime checks in shared code.
 */
import type { Env } from '@authrim/ar-lib-core';
import { createSqlLookupAliasDirectory } from '@authrim/ar-lib-core/services/lookup-directory/tenant-alias-directory';
import type { TenantAliasRouteProjection } from '@authrim/ar-lib-core/services/control-plane/control-plane-contracts';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { AuditRuntimePorts } from '@authrim/ar-lib-core/types/audit-runtime-ports';
import type { RuntimeDataPorts } from '@authrim/ar-lib-core/types/runtime-data-ports';
import {
  createNoRolloutControlReadPort,
  type LocalControlReadPort,
} from '../control/local-control-port';
import { createAwsRuntimeDataPorts, type AwsDataTenantInventory } from '../data-runtime';
import { createAwsEventRuntimePorts } from '../event-runtime';
import type { AwsAdminApiConfig } from './admin-api-config';
import {
  AWS_ADMIN_API_AUDIT_STORE_REQUIRED,
  AWS_ADMIN_API_CONTROL_DATABASE_REQUIRED,
  AWS_ADMIN_API_PROFILE_WRITES_CORE,
  AWS_ADMIN_API_PROFILE_WRITES_LOOKUP,
  AWS_ADMIN_API_PROFILE_WRITES_PII,
  awsAdminApiComposesWrites,
  awsAdminCoreDatabaseUrl,
  awsAdminLookupDatabaseUrl,
  awsAdminPiiDatabaseUrl,
  normalizeAwsAdminApiConfig,
  sharesAwsAdminHost,
} from './admin-api-config';
import { awsAdminAuditLogStoreEnv, type AwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsAdminClientConfiguration } from './admin-client-configuration';
import {
  AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
  createAwsAdminDatabaseAdapter,
  type AwsAdminDatabaseOptions,
} from './admin-database';
import { createAdminSetupClosedCheck } from './admin-setup-state';
import type { AwsAdminSignInGuards } from './admin-settings-save-guard';
import type { RateLimitStore } from '../storage/state-ports';
import {
  createAwsAdminWebAuthnChallengeStore,
  type AwsAdminChallengeKeyStore,
} from './admin-webauthn-challenge-store';

/** The Admin API mode each configured mode composes (by value, never by default). */
const ADMIN_API_MODES = {
  read_only: 'read_only',
  read_write: 'read_write',
} as const satisfies Record<AwsAdminApiConfig['mode'], string>;

/** The bindings the admin Env adds or replaces; nothing else differs from the tenant Env. */
export const AWS_ADMIN_ENV_KEYS = [
  'DB',
  'DB_ADMIN',
  'ADMIN_API_MODE',
  // Set (to `enabled`) under the `m0_setup` profile only; removed under `m0`.
  'ADMIN_API_READ_ONLY_SETUP_ENROLMENT',
  // Set (to `enabled`) under a profile that writes the Core database (`m3_directory`) only.
  'ADMIN_DIRECTORY_AUDIT_CO_COMMIT',
  // Set (to `refuse_changes`) under every composition that writes (each can save settings) only.
  'ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS',
  // Set under every composition that writes and has a sign-in side only.
  'ADMIN_SETTINGS_SAVE_GUARD',
  'ADMIN_SIGN_IN_CHANGE_GUARD',
  // Set under a profile that writes the Lookup database (`m4_clients`) only; removed otherwise.
  'LOOKUP_ALIAS_DIRECTORY',
  'CLIENT_OWNED_CONFIGURATION',
  'ADMIN_WEBAUTHN_CHALLENGE_STORE',
  'ADMIN_UI_URL',
  'ALLOWED_ORIGINS',
  'LOGGING_CURSOR_HMAC_SECRET',
  'RUNTIME_DATA_PORTS',
  'CONTROL',
  // The admin side's own event port (ADMIN_EVENT_TYPE), over the same audit writer.
  'EVENT_RUNTIME_PORTS',
] as const;

/**
 * The bindings the admin audit log store adds (admin-audit-store.ts): the hot-only log store's
 * configuration and keys, and the switch that commits each settings change with its audit record.
 * Present exactly when the store is composed; otherwise removed, whatever the base carried.
 */
export const AWS_ADMIN_AUDIT_STORE_ENV_KEYS = [
  'AUTHRIM_LOG_ARCHIVE_MODE',
  'AUTHRIM_LOG_ARCHIVE_HOT_ONLY',
  'AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION',
  'AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION',
  'AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT',
  'AUTHRIM_LOG_ARCHIVE_CATALOG_URI',
  'AUTHRIM_LOG_ARCHIVE_WAREHOUSE',
  'AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID',
  'AUTHRIM_LOG_ARCHIVE_BUCKET',
  'AUTHRIM_LOG_ARCHIVE_NAMESPACE',
  'AUTHRIM_LOG_ARCHIVE_TABLE',
  'AUTHRIM_LOG_ARCHIVE_TABLE_UUID',
  'AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT',
  'AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS',
  'AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES',
  'AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE',
  'AUTHRIM_WORKER_SCRIPT_NAME',
  'LOG_ARCHIVE_ROOT_KEYRING',
  'OBJECT_ENCRYPTION_ROOT_KEY',
  'OBJECT_ENCRYPTION_KEY_VERSION',
  'LOG_ARCHIVE_CONTENT_HMAC_KEY',
  'LOG_ARCHIVE',
  'LOG_ARCHIVE_CATALOG_PORT',
  'LOG_ARCHIVE_WRITER',
  'ADMIN_SETTINGS_AUDIT_CO_COMMIT',
] as const;

/**
 * The event types an admin Env accepts: two or more segments. Admin sign-out publishes
 * `user.logout` besides `session.user.destroyed`; the tenant runtime's pattern (three or more)
 * would refuse it and fail the sign-out with 503.
 */
export const ADMIN_EVENT_TYPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u;

/**
 * Left out of the admin Env even if the tenant Env ever carried them: the PII database binding
 * (admin reads of account PII go through RUNTIME_DATA_PORTS), Bearer/machine-token verification keys, extra
 * WebAuthn origins, the admin cookie SameSite override, and the secrets of features outside M0
 * (admin-managed credentials, Agent elevation, test endpoints), and the replication writer's
 * binding and secret (admin requests do not run as DR-covered operations and never ship changes).
 */
export const AWS_ADMIN_ENV_UNSET = [
  'DB_PII',
  'PUBLIC_JWK_JSON',
  'KEY_MANAGER',
  'ADMIN_WEBAUTHN_ALLOWED_ORIGINS',
  'ADMIN_COOKIE_SAME_SITE',
  'ADMIN_CREDENTIAL_ENCRYPTION_KEY',
  'AGENT_ELEVATION_ENCRYPTION_KEY',
  'AGENT_ELEVATION_KEY_VERSION',
  'ENABLE_TEST_ENDPOINTS',
  'AUTHRIM_REPLICATION_WRITER',
  'AUTHRIM_REPLICATION_WRITER_SECRET',
  // The shared app wraps requests as DR-covered operations when this is set.
  'ENABLE_SAML_DR_EXPORT',
] as const;

export interface AwsAdminDatabases {
  admin: DatabaseAdapter;
  /**
   * Admin-only connection to the tenant's Core database (int8 as numbers): the SELECT-only reader,
   * or the Core writer role under a profile that writes the Core database (`m3_directory`).
   */
  core: DatabaseAdapter;
  /** Admin-only SELECT-only connection to the tenant's PII database (int8 as numbers). */
  pii: DatabaseAdapter;
  /**
   * A fresh environment with the Control database only: its runtime role's connection, which may
   * SELECT the release rollout fence's tables and nothing else. The restored path never has it.
   */
  control?: DatabaseAdapter;
  /**
   * A fresh environment under a profile that writes the Lookup database (`m4_clients`, `m5_users`)
   * only: the Lookup writer role's connection (every virtual bucket lives in this one database).
   */
  lookup?: DatabaseAdapter;
  /**
   * A profile that writes the PII database (`m5_users`) only: a second connection of the Core
   * writer role, for the in-process account directory alone, so that a publication or removal the
   * request stopped waiting for never holds the connection the handler goes on with.
   */
  corePublication?: DatabaseAdapter;
}

/**
 * The route projection a discovery alias carries in an AWS environment: its one Core store. No
 * reader of the alias directory runs on AWS yet; the values only have to be valid and stable.
 */
export const AWS_ADMIN_DISCOVERY_ROUTE_PROJECTION: TenantAliasRouteProjection = Object.freeze({
  schemaVersion: 1,
  tenantRouteGeneration: 1,
  residencyPolicyId: 'builtin:residency:default',
  target: Object.freeze({
    dataRole: 'tenant_core/default' as const,
    residencyPartition: 'default',
    shardId: 'platform-core-default',
    bindingRef: 'PLATFORM_TDB_DEFAULT',
    requiredBindingRouteGeneration: 1,
  }),
});

export const AWS_ADMIN_API_LOOKUP_DATABASE_REQUIRED = 'aws_admin_api_lookup_database_required';

export interface CreateAwsAdminEnvInput {
  tenantEnv: Env;
  tenantId: string;
  config: AwsAdminApiConfig;
  databases: AwsAdminDatabases;
  /** The tenant runtime's inventory; its database adapters are replaced by the admin ones. */
  inventory: AwsDataTenantInventory;
  /** The tenant runtime's transient state store (raw key operations only). */
  state: AwsAdminChallengeKeyStore;
  loggingCursorHmacSecret: string;
}

/**
 * The tenant's inventory with the admin connections in place of the tenant's. Only the shape the
 * AWS loader builds is accepted (one Core store, also the metadata store, and one PII store), so
 * no route of the tenant inventory is collapsed onto a different database.
 */
function adminInventory(
  inventory: AwsDataTenantInventory,
  databases: AwsAdminDatabases
): AwsDataTenantInventory {
  const core = new Set(Object.values(inventory.accountCoreByBindingRef));
  const pii = new Set(Object.values(inventory.accountPiiByBindingRef));
  if (core.size !== 1 || !core.has(inventory.metadataCoreDb) || pii.size !== 1)
    throw new Error('aws_admin_data_inventory_unsupported');
  const remap = (refs: Readonly<Record<string, DatabaseAdapter>>, db: DatabaseAdapter) =>
    Object.fromEntries(Object.keys(refs).map((ref) => [ref, db]));
  return {
    ...inventory,
    metadataCoreDb: databases.core,
    accountCoreByBindingRef: remap(inventory.accountCoreByBindingRef, databases.core),
    accountPiiByBindingRef: remap(inventory.accountPiiByBindingRef, databases.pii),
  };
}

/** What every admin Env adds, whichever way its base was obtained. */
export interface ComposeAwsAdminEnvInput {
  tenantId: string;
  config: AwsAdminApiConfig;
  databases: AwsAdminDatabases;
  /** The admin side's account routing, over the admin-only Core and PII connections. */
  dataPorts: RuntimeDataPorts;
  state: AwsAdminChallengeKeyStore;
  loggingCursorHmacSecret: string;
  /** The durable audit writer of `tenantId`; the admin event port records through it. */
  audit: AuditRuntimePorts;
  /**
   * The release rollout fence's Control read, over a real Control database (a fresh environment
   * that has one). Absent: the no-rollout port, which only a read-only Admin API may compose.
   */
  control?: LocalControlReadPort;
  /**
   * The admin audit log store (a fresh environment that has one). Required by a composition that
   * writes: each settings change then commits with its encrypted audit record or not at all.
   */
  auditStore?: AwsAdminAuditLogStore;
  /**
   * Asked before each settings save, and each change of the rows a tenant signs in with, whether
   * it would stop a tenant's sign-in (admin-settings-save-guard.ts); only a composition that writes gets it. Absent where the
   * environment has no sign-in side.
   */
  signInGuards?: AwsAdminSignInGuards;
  /** Optional pre-composed log store / S3 Iceberg archive bindings overriding the hot-only default. */
  auditStoreEnv?: Readonly<Record<string, unknown>>;
}

/**
 * The tenant-independent part of the admin Env: `base` (copied, never mutated) without the
 * AWS_ADMIN_ENV_UNSET bindings, plus the AWS_ADMIN_ENV_KEYS. Shared by the restored-tenant path
 * (base: the tenant Env) and the fresh-environment path (base: admin-fresh-env.ts).
 */
export function composeAwsAdminEnv(
  base: Readonly<Record<string, unknown>>,
  input: ComposeAwsAdminEnvInput
): Env {
  const config = normalizeAwsAdminApiConfig(input.config);
  const mode = ADMIN_API_MODES[config.mode];
  if (typeof input.audit?.append !== 'function') throw new Error('aws_admin_env_audit_missing');
  if (awsAdminApiComposesWrites(config)) {
    if (!input.control) throw new Error(AWS_ADMIN_API_CONTROL_DATABASE_REQUIRED);
    if (!input.auditStore) throw new Error(AWS_ADMIN_API_AUDIT_STORE_REQUIRED);
  }
  const writesLookup = AWS_ADMIN_API_PROFILE_WRITES_LOOKUP[config.profile];
  if (writesLookup !== (input.databases.lookup !== undefined))
    throw new Error(AWS_ADMIN_API_LOOKUP_DATABASE_REQUIRED);
  const env: Record<string, unknown> = { ...base };
  for (const name of AWS_ADMIN_ENV_UNSET) delete env[name];
  for (const name of AWS_ADMIN_AUDIT_STORE_ENV_KEYS) delete env[name];
  if (input.auditStore) {
    const resolvedAuditEnv = input.auditStoreEnv ?? awsAdminAuditLogStoreEnv(input.auditStore);
    for (const [key, value] of Object.entries(resolvedAuditEnv)) {
      if (value !== undefined) env[key] = value;
    }
    env.ADMIN_SETTINGS_AUDIT_CO_COMMIT = 'enabled';
  }
  Object.assign(env, {
    // The tenant directory the tenant list and tenant info read (ar-management admin-tenants.ts,
    // admin-info.ts accept a runtime adapter in place of D1): the admin-only Core connection.
    DB: input.databases.core,
    DB_ADMIN: input.databases.admin,
    ADMIN_API_MODE: mode,
    // Lets the read-only Admin API take the three setup-token enrolment requests. Composed from
    // the route profile only; under `m0` it is deleted below, whatever the base carried.
    ADMIN_API_READ_ONLY_SETUP_ENROLMENT: config.profile === 'm0_setup' ? 'enabled' : undefined,
    // Tenant and client writes recorded as intent, marker and outcome (ar-management
    // admin-directory-audited-mutation.ts). Composed from the route profile only; deleted below
    // under every other profile, whatever the base carried.
    ADMIN_DIRECTORY_AUDIT_CO_COMMIT: AWS_ADMIN_API_PROFILE_WRITES_CORE[config.profile]
      ? 'enabled'
      : undefined,
    // No plugin subsystem runs here to carry out a change of the human verification settings: the
    // Settings API refuses one (ar-management aws-admin-human-verification-restrictions.ts).
    // Deleted below where nothing is saved, whatever the base carried.
    ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS: awsAdminApiComposesWrites(config)
      ? 'refuse_changes'
      : undefined,
    ADMIN_SETTINGS_SAVE_GUARD: awsAdminApiComposesWrites(config)
      ? input.signInGuards?.settingsSave
      : undefined,
    ADMIN_SIGN_IN_CHANGE_GUARD: awsAdminApiComposesWrites(config)
      ? input.signInGuards?.change
      : undefined,
    // The clients' discovery aliases, in the Lookup database through its writer role, and the
    // client-owned configuration check of a client delete. Composed from the route profile only.
    LOOKUP_ALIAS_DIRECTORY: input.databases.lookup
      ? createSqlLookupAliasDirectory({
          database: input.databases.lookup,
          routeProjection: () => AWS_ADMIN_DISCOVERY_ROUTE_PROJECTION,
        })
      : undefined,
    CLIENT_OWNED_CONFIGURATION: writesLookup
      ? createAwsAdminClientConfiguration(input.databases.admin)
      : undefined,
    ADMIN_WEBAUTHN_CHALLENGE_STORE: createAwsAdminWebAuthnChallengeStore({
      state: input.state,
      tenantId: input.tenantId,
    }),
    // Read by the WebAuthn origin check (with ISSUER_URL) and the reserved-UI-host check.
    ADMIN_UI_URL: config.origin,
    // Read by CORS (ar-management, ar-auth) and CSRF. The shared middleware also merges the
    // tenant's own `tenant.allowed_origins` setting and the issuer, as it does on Cloudflare, so
    // this alone is not an admin-only boundary: the router that hands requests to this Env must
    // refuse an Origin other than the console's before delegating.
    ALLOWED_ORIGINS: config.origin,
    LOGGING_CURSOR_HMAC_SECRET: input.loggingCursorHmacSecret,
    RUNTIME_DATA_PORTS: input.dataPorts,
    // Only getReleaseMigrationRolloutStatus is offered; every other Control method is absent, so
    // shared code that needs one refuses by name. With no Control database the port answers "no
    // rollout", which it only builds for a read-only Admin API.
    CONTROL: input.control ?? createNoRolloutControlReadPort({ env: { ADMIN_API_MODE: mode } }),
    // Never the base's: a restored tenant's event port takes three-segment types only.
    EVENT_RUNTIME_PORTS: createAwsEventRuntimePorts({
      tenantId: config.profile === 'm6_tenants' ? '*' : input.tenantId,
      audit: input.audit,
      typePattern: ADMIN_EVENT_TYPE,
    }),
  } satisfies Record<(typeof AWS_ADMIN_ENV_KEYS)[number], unknown>);
  if (env.ADMIN_API_READ_ONLY_SETUP_ENROLMENT === undefined)
    delete env.ADMIN_API_READ_ONLY_SETUP_ENROLMENT;
  if (env.ADMIN_DIRECTORY_AUDIT_CO_COMMIT === undefined) delete env.ADMIN_DIRECTORY_AUDIT_CO_COMMIT;
  if (env.ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS === undefined)
    delete env.ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS;
  if (env.ADMIN_SETTINGS_SAVE_GUARD === undefined) delete env.ADMIN_SETTINGS_SAVE_GUARD;
  if (env.ADMIN_SIGN_IN_CHANGE_GUARD === undefined) delete env.ADMIN_SIGN_IN_CHANGE_GUARD;
  if (env.LOOKUP_ALIAS_DIRECTORY === undefined) delete env.LOOKUP_ALIAS_DIRECTORY;
  if (env.CLIENT_OWNED_CONFIGURATION === undefined) delete env.CLIENT_OWNED_CONFIGURATION;
  return env as unknown as Env;
}

/** Derive the admin Env. Pure: it opens nothing (the adapters connect on their first query). */
export function createAwsAdminEnv(input: CreateAwsAdminEnvInput): Env {
  const config = normalizeAwsAdminApiConfig(input.config);
  if (input.tenantEnv.DEFAULT_TENANT_ID !== input.tenantId)
    throw new Error('aws_admin_env_tenant_conflict');
  // A separate host keeps admin passkeys (rpID) and the admin session cookie off the tenant host.
  if (sharesAwsAdminHost(config.origin, String(input.tenantEnv.ISSUER_URL)))
    throw new Error('aws_admin_api_origin_conflict');
  return composeAwsAdminEnv(input.tenantEnv as unknown as Record<string, unknown>, {
    tenantId: input.tenantId,
    config,
    databases: input.databases,
    dataPorts: createAwsRuntimeDataPorts([adminInventory(input.inventory, input.databases)]),
    state: input.state,
    loggingCursorHmacSecret: input.loggingCursorHmacSecret,
    // The tenant's own audit writer (bootstrap.ts sets it on the tenant Env), for this tenant.
    audit: input.tenantEnv.AUDIT_RUNTIME_PORTS as AuditRuntimePorts,
  });
}

export interface AwsAdminRuntime {
  readonly config: AwsAdminApiConfig;
  /**
   * The admin side's own readiness: the imported snapshot, the runtime schema and the transient
   * state store (admin challenges and the sign-in limiter live there). Not the tenant's SAML
   * login readiness: a broken SAML flow must not take the console down.
   */
  assertReady(this: void): Promise<void>;
  /** The runtime's rate-limit store (the same one the tenant's auth routes use). */
  readonly rateLimit: RateLimitStore;
  /** The admin Env, built on first use and reused for the life of the Lambda instance. */
  env(): Env;
  /**
   * A profile that writes users (`m5_users`): the Env the in-process account directory runs with
   * (the admin Env over the separate Core publication connection), built with `env()`. Absent, or
   * answering undefined, under every other profile.
   */
  accountDirectoryEnv?(this: void): Env | undefined;
  /**
   * Whether the first platform administrator has enrolled (admin-setup-state.ts), read through
   * the admin Env's Admin database. Only "closed" is cached. Used by the `m0_setup` routes.
   */
  isSetupClosed(this: void): Promise<boolean>;
  /** Closes the admin connections; called with the tenant runtime's own close. */
  close(): Promise<void>;
}

export interface CreateAwsAdminRuntimeInput {
  tenantEnv: Env;
  tenantId: string;
  config: AwsAdminApiConfig;
  inventory: AwsDataTenantInventory;
  state: AwsAdminChallengeKeyStore;
  assertReady(this: void): Promise<void>;
  rateLimit: RateLimitStore;
  /** The restricted Admin runtime role's URL (deployment secret adminDatabaseUrl). */
  adminDatabaseUrl: string;
  /** The SELECT-only Core reader role's URL (deployment secret adminCoreDatabaseUrl). */
  adminCoreDatabaseUrl: string;
  /** The SELECT-only PII reader role's URL (deployment secret adminPiiDatabaseUrl). */
  adminPiiDatabaseUrl: string;
  loggingCursorHmacSecret: string;
  /** Test seam; production uses the bounded int8-as-number adapter. */
  createDatabase?: (connectionString: string) => DatabaseAdapter & { close(): Promise<void> };
}

/** Lazy, once-per-instance admin composition; nothing is opened until `env()` is first called. */
export function createAwsAdminRuntime(input: CreateAwsAdminRuntimeInput): AwsAdminRuntime {
  return createLazyAwsAdminRuntime({
    config: input.config,
    assertReady: input.assertReady,
    rateLimit: input.rateLimit,
    adminDatabaseUrl: input.adminDatabaseUrl,
    adminCoreDatabaseUrl: input.adminCoreDatabaseUrl,
    adminPiiDatabaseUrl: input.adminPiiDatabaseUrl,
    ...(input.createDatabase ? { createDatabase: input.createDatabase } : {}),
    compose: (config, databases) =>
      createAwsAdminEnv({
        tenantEnv: input.tenantEnv,
        tenantId: input.tenantId,
        config,
        databases,
        inventory: input.inventory,
        state: input.state,
        loggingCursorHmacSecret: input.loggingCursorHmacSecret,
      }),
  });
}

export interface CreateLazyAwsAdminRuntimeInput {
  config: AwsAdminApiConfig;
  assertReady(this: void): Promise<void>;
  rateLimit: RateLimitStore;
  adminDatabaseUrl: string;
  adminCoreDatabaseUrl: string;
  adminPiiDatabaseUrl: string;
  /**
   * The Admin API's Core writer role's URL; required by a profile that writes the Core database
   * (`m3_directory`, a fresh environment only) and connected in place of the reader, never otherwise.
   */
  adminCoreWriterDatabaseUrl?: string;
  /**
   * The Admin API's Lookup writer role's URL; required by a profile that writes the Lookup database
   * (`m4_clients`, a fresh environment only) and opened by it alone.
   */
  adminLookupWriterDatabaseUrl?: string;
  /**
   * The Admin API's PII writer role's URL; required by a profile that writes the PII database (a
   * fresh environment only) and connected in place of the PII reader, never otherwise.
   */
  adminPiiWriterDatabaseUrl?: string;
  /** The Control database's runtime role URL; a fresh environment with that family only. */
  controlDatabaseUrl?: string;
  createDatabase?: AwsAdminDatabaseFactory;
  /** Builds the admin Env over the admin connections (createAwsAdminEnv or the fresh one). */
  compose(this: void, config: AwsAdminApiConfig, databases: AwsAdminDatabases): Env;
  /**
   * A profile that writes users: builds the in-process account directory's Env from the admin Env
   * and the connections (the fresh one only). Required by such a profile, which refuses without it.
   */
  composeAccountDirectory?(
    this: void,
    config: AwsAdminApiConfig,
    databases: AwsAdminDatabases,
    env: Env
  ): Env;
}

/** Opens one admin connection; the options are given only to the `m5_users` writer connections. */
export type AwsAdminDatabaseFactory = (
  connectionString: string,
  options?: AwsAdminDatabaseOptions
) => DatabaseAdapter & { close(): Promise<void> };

export const AWS_ADMIN_API_ACCOUNT_DIRECTORY_REQUIRED = 'aws_admin_api_account_directory_required';

/**
 * The lazy runtime both paths share. Only the URLs given here are ever opened: the restricted
 * Admin runtime role, the SELECT-only Core and PII readers (the Core writer role instead of the
 * Core reader under `m3_directory`) and, when given, the Control database's SELECT-only runtime
 * role.
 */
export function createLazyAwsAdminRuntime(input: CreateLazyAwsAdminRuntimeInput): AwsAdminRuntime {
  const config = normalizeAwsAdminApiConfig(input.config);
  const coreUrl = awsAdminCoreDatabaseUrl(config, {
    adminCoreDatabaseUrl: input.adminCoreDatabaseUrl,
    ...(input.adminCoreWriterDatabaseUrl !== undefined
      ? { adminCoreWriterDatabaseUrl: input.adminCoreWriterDatabaseUrl }
      : {}),
  });
  const piiUrl = awsAdminPiiDatabaseUrl(config, {
    adminPiiDatabaseUrl: input.adminPiiDatabaseUrl,
    ...(input.adminPiiWriterDatabaseUrl !== undefined
      ? { adminPiiWriterDatabaseUrl: input.adminPiiWriterDatabaseUrl }
      : {}),
  });
  const lookupUrl = awsAdminLookupDatabaseUrl(config, {
    ...(input.adminLookupWriterDatabaseUrl !== undefined
      ? { adminLookupWriterDatabaseUrl: input.adminLookupWriterDatabaseUrl }
      : {}),
  });
  const createDatabase = input.createDatabase ?? createAwsAdminDatabaseAdapter;
  // The writer connections that create and delete users bound each statement (7.3); every other
  // connection, and every connection of another profile, is opened exactly as before.
  const writesUsers = AWS_ADMIN_API_PROFILE_WRITES_PII[config.profile];
  if (writesUsers && !input.composeAccountDirectory)
    throw new Error(AWS_ADMIN_API_ACCOUNT_DIRECTORY_REQUIRED);
  const openWriter = (url: string) =>
    writesUsers
      ? createDatabase(url, { statementTimeoutMs: AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS })
      : createDatabase(url);
  const opened: Array<{ close(): Promise<void> }> = [];
  let built: Env | undefined;
  let directoryEnv: Env | undefined;
  let setupClosed: (() => Promise<boolean>) | undefined;
  let closed = false;
  const runtime: AwsAdminRuntime = {
    config,
    assertReady: input.assertReady,
    rateLimit: input.rateLimit,
    env() {
      if (closed) throw new Error('aws_admin_runtime_closed');
      if (built) return built;
      const admin = createDatabase(input.adminDatabaseUrl);
      const core = openWriter(coreUrl);
      const pii = openWriter(piiUrl);
      opened.push(admin, core, pii);
      const databases: AwsAdminDatabases = { admin, core, pii };
      if (writesUsers) {
        const corePublication = openWriter(coreUrl);
        opened.push(corePublication);
        databases.corePublication = corePublication;
      }
      if (input.controlDatabaseUrl !== undefined) {
        const control = createDatabase(input.controlDatabaseUrl);
        opened.push(control);
        databases.control = control;
      }
      if (lookupUrl !== undefined) {
        const lookup = openWriter(lookupUrl);
        opened.push(lookup);
        databases.lookup = lookup;
      }
      try {
        const env = input.compose(config, databases);
        directoryEnv =
          writesUsers && input.composeAccountDirectory
            ? input.composeAccountDirectory(config, databases, env)
            : undefined;
        built = env;
        setupClosed ??= createAdminSetupClosedCheck(databases.admin);
      } catch (error) {
        const failed = opened.splice(0);
        void Promise.allSettled(failed.map((db) => db.close()));
        throw error;
      }
      return built;
    },
    accountDirectoryEnv() {
      runtime.env();
      return directoryEnv;
    },
    async isSetupClosed() {
      runtime.env();
      if (!setupClosed) throw new Error('aws_admin_runtime_closed');
      return setupClosed();
    },
    async close() {
      if (closed) return;
      closed = true;
      (built?.LOG_ARCHIVE as { close?: () => void } | undefined)?.close?.();
      built = undefined;
      directoryEnv = undefined;
      await Promise.allSettled(opened.splice(0).map((db) => db.close()));
    },
  };
  return runtime;
}
