/**
 * Build the serving runtime of a fresh environment: no restored backup; the Admin API's console
 * host for the platform tenant `default`, and, when the manifest has its `oidc` block, the
 * tenant runtime of that tenant (tenant/fresh-tenant-env.ts) beside it.
 *
 * Opened for serving: the restricted Admin runtime role, the SELECT-only Core and PII readers
 * (lazily, by the admin runtime) and the state database (rate limits, Admin WebAuthn challenges,
 * admin sessions' transient state and the audit writer), exactly as a restored tenant's admin
 * side uses them. The tenant Core and PII owner URLs are not part of this input at all. With the
 * Control database, also its SELECT-only runtime role (the release rollout fence's read); never
 * its owner. The tenant runtime opens only its own roles, all lazily, and KMS for Decrypt; the
 * console's startup never waits for it. Both sides use the one state pool, and every role
 * connection takes a slot of the instance's connection budget (connection-budget.ts).
 */
import { Pool } from 'pg';
import { KMSClient } from '@aws-sdk/client-kms';
import { type Env } from '@authrim/ar-lib-core';
import type { AwsAdminTaskPlatformMaintenanceHooks } from '@authrim/ar-management/aws-admin-api';
import { createAwsAccountProvisioner } from '@authrim/ar-management/aws-account-provisioner';
import { createAwsExternalIdpAccountProvisioner } from '@authrim/ar-management/aws-external-idp-account-provisioner';
import type { AwsAccountSelfServiceOverlay } from '@authrim/ar-management/aws-account-self-service';
import type { LookupBlindIndexKey } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { withReplicationSqlQueries } from '@authrim/ar-lib-core/services/deployment-replication/write-effects';
import { withTenantBackupBackgroundMutation } from '@authrim/ar-lib-core/services/tenant-portability/covered-mutation';
import { createAwsMaintenanceAccountStoreResolver } from '../admin/admin-account-stores';
import {
  AWS_ADMIN_AUDIT_STORE_ENV_KEYS,
  type AwsAdminDatabases,
  type AwsAdminRuntime,
} from '../admin/admin-env';
import { createAwsAdminSettingsStore } from '../admin/admin-settings-store';
import { createAwsAdminTenantConfigStore } from '../admin/admin-tenant-provisioner';
import { createAuthRuntimePorts } from '../auth-runtime';
import type { AwsTenantAdminApiInput } from '../bootstrap';
import { createAwsExternalIdpHttpPort } from '../egress/external-idp-http';
import type { EgressRelayInvoker } from '../egress/relay-contract';
import { createAwsExternalIdpOverlay, pruneExternalSignInStates } from '../tenant/external-idp';
import {
  createAwsSesClient,
  createAwsSesNotificationDeliveryPort,
  createDisabledNotificationDeliveryPort,
  type AwsSesEmailClient,
} from '../email/ses-notification-delivery';
import { assertAwsRuntimeSchemaReady } from '../import/aws-schema-bootstrap';
import {
  assertAwsFreshMaintenanceGrantsReady,
  createAwsFreshAdminRuntime,
  createAwsScheduledJobsConfigStore,
  type CreateAwsFreshAdminRuntimeInput,
} from '../admin/admin-fresh-env';
import { PLATFORM_TENANT_ID } from '../admin/admin-setup-state';
import type { AwsPlatformAdminRuntime } from '../http-runtime';
import type { AwsAdminIngress } from '../admin/admin-http';
import type { AwsAdminAuditLogStore } from '../admin/admin-audit-store';
import type { AwsAdminChallengeKeyStore } from '../admin/admin-webauthn-challenge-store';
import { createAwsAdminTaskStateSweep, type AwsAdminTaskStateSweep } from '../admin/admin-task';
import {
  createLocalControlMaintenancePort,
  pruneLocalControlBackupPermits,
} from '../control/local-control-port';
import {
  composeAwsLogArchiveEnv,
  createAwsMaintenanceAuditDataPorts,
  drainAwsPostgresAuditEventsToLogStore,
  registerMissingAwsLogIcebergRetentionScopes,
  type AwsLogArchiveConfig,
} from '../logging/aws-log-archive';
import { createAwsStateStores } from '../storage/create-state-stores';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import type { PostgresQueryClient } from '../storage/postgres-transient-state';
import {
  AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
  createAwsAdminDatabaseAdapter,
  type AwsAdminDatabaseOptions,
} from '../admin/admin-database';
import type { AwsFreshIngressOptions } from '../http-runtime';
import { createKmsKeyStateDataKeys, type KmsKeyStateClient } from '../keys/kms-data-keys';
import { logDatabaseConnectionLost } from '../logging/diagnostics';
import { createServingConnectionBudget } from './connection-budget';
import type { AwsFreshEmailManifest, AwsFreshOidcManifest } from './deployment-config';
import { awsSignInCapabilities } from './sign-in-capabilities';
import {
  createAwsFreshTenantRuntime,
  type AwsFreshTenantRuntime,
  type AwsFreshTenantRuntimeOptions,
} from '../tenant/fresh-tenant-env';
import type { AwsTenantLoginFlowCheck } from '../tenant/tenant-readiness';

/** The tenant runtime's inputs, from the manifest's `oidc` block and the pinned secret. */
export interface LoadAwsFreshTenantInput {
  manifest: AwsFreshOidcManifest;
  /** `<core database>_end_user` (deployment secret tenantCoreEndUserDatabaseUrl). */
  coreEndUserDatabaseUrl: string;
  /** `<admin database>_settings_reader` (deployment secret adminSettingsReaderDatabaseUrl). */
  settingsReaderDatabaseUrl: string;
  /** `<pii database>_end_user` (deployment secret tenantPiiEndUserDatabaseUrl). */
  piiEndUserDatabaseUrl: string;
  /**
   * `<core database>_end_user_route` (deployment secret
   * tenantCoreEndUserPublicationDatabaseUrl).
   */
  coreEndUserPublicationDatabaseUrl: string;
  /**
   * `<lookup database>_end_user_route` (deployment secret
   * tenantLookupEndUserPublicationDatabaseUrl).
   */
  lookupEndUserPublicationDatabaseUrl: string;
  /** `<admin database>_mapping_reader` (deployment secret adminIdentityMappingReaderDatabaseUrl). */
  identityMappingReaderDatabaseUrl: string;
  /**
   * `<admin database>_mapping_review` (deployment secret
   * adminIdentityMappingReviewWriterDatabaseUrl).
   */
  identityMappingReviewWriterDatabaseUrl: string;
  flowHmacSecret: string;
  loginUiProxySecret: string;
}

/**
 * The state database's pool, shared by the console and the tenant. One connection is enough: every
 * state store sends single statements through `pool.query`, so none waits for a second connection
 * while it holds the first.
 */
const STATE_POOL_MAX = 1;
const MAX_CACHED_DYNAMIC_TENANTS = 128;
const DYNAMIC_TENANT_ACTIVE_TTL_MS = 5_000;

export interface LoadAwsFreshEnvironmentInput {
  environmentName: string;
  adminApi: AwsTenantAdminApiInput;
  /** The state database (deployment secret stateDatabaseUrl), as a restored tenant uses it. */
  state: { connectionString: string };
  lookupReadKeys: readonly LookupBlindIndexKey[];
  /** The CloudFront hop's origin-verify secret: the console host is served behind it only. */
  ingress: AwsAdminIngress;
  /** The Control database's runtime role (deployment secret controlDatabaseUrl), where present. */
  control?: { connectionString: string };
  /** The admin audit log store (deployment secret adminAuditLogStore), where present. */
  adminAuditLogStore?: AwsAdminAuditLogStore;
  /** The 256-bit base64url HMAC secret for hashing email OTP codes at rest, where present. */
  otpHmacSecret?: string;
  /** Outbound email configuration (`disabled` by default; `ses` when opted in). */
  email?: AwsFreshEmailManifest;
  /** Optional S3 Iceberg cold log archive configuration (`AUTHRIM_AWS_LOG_ARCHIVE_BUCKET`). */
  logArchive?: AwsLogArchiveConfig;
  /**
   * Dedicated `<family>_maintenance` PostgreSQL connection strings used exclusively by the
   * scheduled `platform-maintenance` stage on `AdminTaskFunction` while preserving the existing
   * `adminApi` writer connections for user and tenant provisioning stages.
   */
  maintenanceDatabases?: {
    adminDatabaseUrl: string;
    coreDatabaseUrl: string;
    piiDatabaseUrl: string;
    controlDatabaseUrl: string;
  };
  /** The manifest's `oidc` block with its secrets, where present. */
  tenant?: LoadAwsFreshTenantInput;
}

export interface LoadAwsFreshEnvironmentDependencies {
  /**
   * The admin connections (Control included); production uses the admin adapter within the
   * connection budget (the admin task: the statement-bounded one, outside it). Also a test seam.
   */
  createDatabase?: (connectionString: string) => DatabaseAdapter & { close(): Promise<void> };
  /** The state database of both sides; production uses a pool of one. Also a test seam. */
  createStateDb?: (connectionString: string) => PostgresQueryClient & { end(): Promise<void> };
  /** Skip the tenant runtime even when the input has one (the admin task function). */
  withoutTenant?: boolean;
  /** The tenant's role connections; production uses the admin adapter within the budget. */
  createTenantDatabase?: (connectionString: string) => DatabaseAdapter & { close(): Promise<void> };
  /** The KMS client of the tenant's key state (Decrypt only); production: the SDK client. */
  createKmsClient?: () => KmsKeyStateClient;
  /** The SES v2 client when `email.provider === 'ses'`; production: the SDK client. */
  createSesClient?: (region: string) => AwsSesEmailClient;
  /**
   * The relay requests to external identity providers leave through (egress/relay-contract.ts).
   * Absent: external sign-in is not served and a tenant that asks for it is not ready.
   */
  externalIdpRelay?: EgressRelayInvoker;
  /** See tenant/tenant-readiness.ts; default: the passkey-only tenant-default Flow check. */
  tenantLoginFlow?: AwsTenantLoginFlowCheck;
  tenantOptions?: AwsFreshTenantRuntimeOptions;
  /** Optional grant-check test seams forwarded to createAwsFreshAdminRuntime. */
  assertAdminGrantsReady?: CreateAwsFreshAdminRuntimeInput['assertAdminGrantsReady'];
  assertCoreWriterGrantsReady?: CreateAwsFreshAdminRuntimeInput['assertCoreWriterGrantsReady'];
  assertLookupWriterGrantsReady?: CreateAwsFreshAdminRuntimeInput['assertLookupWriterGrantsReady'];
  assertPiiWriterGrantsReady?: CreateAwsFreshAdminRuntimeInput['assertPiiWriterGrantsReady'];
  assertMaintenanceGrantsReady?: (databases: AwsAdminDatabases) => Promise<void>;
}

export interface LoadedAwsFreshEnvironment {
  platformAdmin: AwsPlatformAdminRuntime;
  /**
   * The state database's transient store, where the admin task keeps its cursors (always set by
   * loadAwsFreshEnvironment; optional for the loader seam's stand-ins).
   */
  transientState?: AwsAdminChallengeKeyStore;
  /** The state database's sweep of expired sign-in state (the admin task's state-sweep stage). */
  stateSweep?: AwsAdminTaskStateSweep;
  /** Shared scheduled platform maintenance hooks (audit drain, S3 Iceberg offload, permit GC). */
  platformMaintenance?: AwsAdminTaskPlatformMaintenanceHooks;
  /** The tenant runtime, where the manifest has its `oidc` block (and not withoutTenant). */
  tenant?: AwsFreshTenantRuntime;
  /** Set exactly when `tenant` is; pass both to createAwsSamlRuntime. */
  freshIngress?: AwsFreshIngressOptions;
  close(): Promise<void>;
}

function createStateDb(connectionString: string) {
  const pool = new Pool({
    connectionString,
    max: STATE_POOL_MAX,
    connectionTimeoutMillis: 5_000,
    // Does not run while the instance is frozen; the pool then drops a connection the server closed
    // when it learns of it, and the listener keeps that event from ending the process.
    idleTimeoutMillis: 10_000,
  });
  pool.on('error', logDatabaseConnectionLost('state'));
  return withReplicationSqlQueries(pool);
}

function createKmsClient(): KmsKeyStateClient {
  return new KMSClient({
    region: process.env.AWS_REGION,
    maxAttempts: 2,
    ignoreConfiguredEndpointUrls: true,
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 10_000 },
  });
}

/** Startup requires the admin side's readiness; each admin request asks it again. */
export async function loadAwsFreshEnvironment(
  input: LoadAwsFreshEnvironmentInput,
  dependencies: LoadAwsFreshEnvironmentDependencies = {}
): Promise<LoadedAwsFreshEnvironment> {
  const cleanup: Array<() => Promise<void>> = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.allSettled(cleanup.map((release) => release()));
  };
  try {
    const stateDb = (dependencies.createStateDb ?? createStateDb)(input.state.connectionString);
    cleanup.push(() => stateDb.end());
    const budget = createServingConnectionBudget({ reserved: STATE_POOL_MAX });
    const openRoleDatabase = (connectionString: string, options: AwsAdminDatabaseOptions = {}) =>
      createAwsAdminDatabaseAdapter(connectionString, { ...options, budget });
    const stores = createAwsStateStores({ backend: 'postgresql', db: stateDb });
    const multiTenant = input.adminApi.config.profile === 'm6_tenants';
    let cachedSesClient: AwsSesEmailClient | undefined;
    const notificationDeliveryPort =
      input.email?.provider === 'ses'
        ? createAwsSesNotificationDeliveryPort({
            client: {
              send: (command) => {
                cachedSesClient ??= (dependencies.createSesClient ?? createAwsSesClient)(
                  process.env.AWS_REGION ?? ''
                );
                return cachedSesClient.send(command);
              },
            },
            fromAddress: input.email.fromAddress,
            ...(input.email.fromName !== undefined ? { fromName: input.email.fromName } : {}),
            ...(input.email.configurationSetName !== undefined
              ? { configurationSetName: input.email.configurationSetName }
              : {}),
          })
        : createDisabledNotificationDeliveryPort();
    const emailEnvConfig = {
      notificationDeliveryPort,
      ...(input.email?.provider === 'ses'
        ? {
            emailFrom: input.email.fromAddress,
            ...(input.email.fromName !== undefined ? { emailFromName: input.email.fromName } : {}),
          }
        : {}),
      ...(input.otpHmacSecret !== undefined ? { otpHmacSecret: input.otpHmacSecret } : {}),
    };
    let cachedDataKeys: ReturnType<typeof createKmsKeyStateDataKeys> | undefined;
    const ensureDataKeys = () => {
      if (!input.tenant) throw new Error('aws_fresh_tenant_input_invalid');
      cachedDataKeys ??= createKmsKeyStateDataKeys({
        client: (dependencies.createKmsClient ?? createKmsClient)(),
        keyId: input.tenant.manifest.keyState.kmsKeyArn,
      });
      return cachedDataKeys;
    };
    const lazyDataKeys =
      input.tenant !== undefined
        ? {
            generateDataKey: (
              ...args: Parameters<ReturnType<typeof createKmsKeyStateDataKeys>['generateDataKey']>
            ) => ensureDataKeys().generateDataKey(...args),
            unwrapDataKey: (
              ...args: Parameters<ReturnType<typeof createKmsKeyStateDataKeys>['unwrapDataKey']>
            ) => ensureDataKeys().unwrapDataKey(...args),
          }
        : undefined;
    const admin = createAwsFreshAdminRuntime({
      config: input.adminApi.config,
      environmentName: input.environmentName,
      state: stores.state,
      rateLimit: stores.rateLimit,
      auth: createAuthRuntimePorts({
        state: stores.state,
        accountAuthentication: stores.accountAuthentication,
        authorizationCodes: stores.authorizationCodes,
        rateLimit: stores.rateLimit,
        replayGuard: stores.replayGuard,
        // Ending a user's sessions from the console reads which apps each session signed in to.
        ...(stores.sessionClients ? { sessionClients: stores.sessionClients } : {}),
        // Revoking a user's refresh tokens from the console, alone or with a consent.
        ...(stores.refreshFamilies ? { refreshTokens: stores.refreshFamilies } : {}),
        // The platform admin runtime serves no end-user accounts: no Core lifecycle to read.
        lifecycleCore: null,
        // Ending the sign-ins of a user without an authentication state yet: the admin side's own
        // Core connection, open by the time a request asks.
        revocationCore: async () => admin.env().DB,
      }),
      audit: createPostgresAuditRuntimePorts(stateDb, multiTenant ? '*' : [PLATFORM_TENANT_ID], {
        checkDrainedReceipt: true,
      }),
      lookupReadKeys: input.lookupReadKeys,
      adminDatabaseUrl: input.adminApi.adminDatabaseUrl,
      adminCoreDatabaseUrl: input.adminApi.adminCoreDatabaseUrl,
      adminPiiDatabaseUrl: input.adminApi.adminPiiDatabaseUrl,
      ...(input.adminApi.adminCoreWriterDatabaseUrl !== undefined
        ? { adminCoreWriterDatabaseUrl: input.adminApi.adminCoreWriterDatabaseUrl }
        : {}),
      ...(input.adminApi.adminLookupWriterDatabaseUrl !== undefined
        ? { adminLookupWriterDatabaseUrl: input.adminApi.adminLookupWriterDatabaseUrl }
        : {}),
      ...(input.adminApi.adminPiiWriterDatabaseUrl !== undefined
        ? { adminPiiWriterDatabaseUrl: input.adminApi.adminPiiWriterDatabaseUrl }
        : {}),
      ...(input.adminApi.tombstoneHmacKeyring !== undefined
        ? { tombstoneHmacKeyring: input.adminApi.tombstoneHmacKeyring }
        : {}),
      ...(input.control ? { controlDatabaseUrl: input.control.connectionString } : {}),
      loggingCursorHmacSecret: input.adminApi.loggingCursorHmacSecret,
      ...(input.adminAuditLogStore ? { adminAuditLogStore: input.adminAuditLogStore } : {}),
      ...(input.logArchive ? { logArchive: input.logArchive } : {}),
      ...emailEnvConfig,
      // From the manifest's `oidc` block: the tenant info screen's issuer origin (without setting
      // ISSUER_URL) and the login UI origin a passkey enrolment link is issued for.
      ...(input.tenant
        ? {
            issuerOrigin: input.tenant.manifest.issuerOrigin,
            loginUiOrigin: input.tenant.manifest.loginUiOrigin,
            ...(multiTenant && lazyDataKeys
              ? {
                  tenantProvisioning: {
                    tokenFamilyId: input.tenant.manifest.tokenFamilyId,
                    dataKeys: lazyDataKeys,
                  },
                }
              : {}),
          }
        : {}),
      ...(dependencies.externalIdpRelay ? { externalIdpRelay: dependencies.externalIdpRelay } : {}),
      assertStateReady: () => assertAwsRuntimeSchemaReady(stateDb),
      createDatabase: dependencies.createDatabase ?? openRoleDatabase,
      ...(dependencies.assertAdminGrantsReady
        ? { assertAdminGrantsReady: dependencies.assertAdminGrantsReady }
        : {}),
      ...(dependencies.assertCoreWriterGrantsReady
        ? { assertCoreWriterGrantsReady: dependencies.assertCoreWriterGrantsReady }
        : {}),
      ...(dependencies.assertLookupWriterGrantsReady
        ? { assertLookupWriterGrantsReady: dependencies.assertLookupWriterGrantsReady }
        : {}),
      ...(dependencies.assertPiiWriterGrantsReady
        ? { assertPiiWriterGrantsReady: dependencies.assertPiiWriterGrantsReady }
        : {}),
    });
    cleanup.push(() => admin.close());
    await admin.assertReady();
    let platformMaintenance: AwsAdminTaskPlatformMaintenanceHooks | undefined;
    if (input.maintenanceDatabases) {
      const openDb =
        dependencies.createDatabase ??
        ((connectionString: string) =>
          createAwsAdminDatabaseAdapter(connectionString, {
            statementTimeoutMs: AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
          }));
      const adminMaint = openDb(input.maintenanceDatabases.adminDatabaseUrl);
      cleanup.push(() => adminMaint.close());
      const coreMaint = openDb(input.maintenanceDatabases.coreDatabaseUrl);
      cleanup.push(() => coreMaint.close());
      const piiMaint = openDb(input.maintenanceDatabases.piiDatabaseUrl);
      cleanup.push(() => piiMaint.close());
      const controlMaint = openDb(input.maintenanceDatabases.controlDatabaseUrl);
      cleanup.push(() => controlMaint.close());
      await (dependencies.assertMaintenanceGrantsReady ?? assertAwsFreshMaintenanceGrantsReady)({
        admin: adminMaint,
        core: coreMaint,
        pii: piiMaint,
        control: controlMaint,
      });
      const controlMaintPort = createLocalControlMaintenancePort({
        database: controlMaint,
        environmentId: input.environmentName,
      });
      const maintLogEnv = input.adminAuditLogStore
        ? composeAwsLogArchiveEnv({
            store: input.adminAuditLogStore,
            environmentName: input.environmentName,
            adminDb: adminMaint,
            coreDb: coreMaint,
            controlPort: controlMaintPort,
            ...(input.logArchive ? { archive: input.logArchive } : {}),
            maintenanceMode: true,
          })
        : {};
      if (maintLogEnv.LOG_ARCHIVE) {
        cleanup.push(async () => {
          (maintLogEnv.LOG_ARCHIVE as { close?: () => void }).close?.();
        });
      }
      const maintenanceEnv = withTenantBackupBackgroundMutation({
        ...admin.env(),
        AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE: undefined,
        ACCOUNT_DIRECTORY: undefined,
        LOOKUP_ALIAS_DIRECTORY: undefined,
        CLIENT_OWNED_CONFIGURATION: undefined,
        DB: coreMaint,
        DB_ADMIN: adminMaint,
        DB_PII: piiMaint,
        RUNTIME_DATA_PORTS: createAwsMaintenanceAuditDataPorts({
          core: coreMaint,
          pii: piiMaint,
        }),
        SETTINGS: createAwsAdminSettingsStore(adminMaint),
        CONTROL: controlMaintPort,
        TENANT_BACKUP_WRAPPING_KEY: 'required',
        AUTHRIM_CONFIG: createAwsScheduledJobsConfigStore(stores.state, {
          writable: true,
          ...(multiTenant ? { delegate: createAwsAdminTenantConfigStore(adminMaint) } : {}),
        }),
        ACCOUNT_STORES: createAwsMaintenanceAccountStoreResolver({
          core: coreMaint,
          pii: piiMaint,
        }),
        ...maintLogEnv,
      }) as unknown as Env;

      platformMaintenance = {
        env: maintenanceEnv,
        ...(input.adminAuditLogStore
          ? {
              drainAuditEvents: ({ env, deadlineMs, clock }) =>
                drainAwsPostgresAuditEventsToLogStore({
                  stateDb,
                  adminDb: adminMaint,
                  env,
                  deadlineMs,
                  clock,
                }),
              registerRetentionScopes: ({ env, deadlineMs, clock }) =>
                registerMissingAwsLogIcebergRetentionScopes(env, adminMaint, {
                  deadlineMs,
                  clock,
                }),
            }
          : {}),
        pruneControlPermits: (nowMs) =>
          pruneLocalControlBackupPermits({
            database: controlMaint,
            environmentId: input.environmentName,
            nowMs,
          }),
        pruneExternalSignInStates: (nowMs) => pruneExternalSignInStates(coreMaint, nowMs),
      };
    }
    // Built after the console is ready and never asked for readiness here: nothing it does can
    // delay or fail the console's startup (its connections open on first use).
    const tenant =
      input.tenant !== undefined && dependencies.withoutTenant !== true
        ? openTenant(
            input,
            input.tenant,
            dependencies,
            stateDb,
            dependencies.createTenantDatabase ?? openRoleDatabase,
            cleanup,
            ensureDataKeys(),
            admin,
            emailEnvConfig
          )
        : undefined;
    return {
      platformAdmin: {
        tenantId: PLATFORM_TENANT_ID,
        admin,
        ingress: { ...input.ingress },
        ...(multiTenant ? { multiTenant: true } : {}),
      },
      transientState: stores.state,
      stateSweep: createAwsAdminTaskStateSweep(stateDb),
      ...(platformMaintenance ? { platformMaintenance } : {}),
      ...(tenant ? { tenant, freshIngress: tenant.freshIngress } : {}),
      close,
    };
  } catch {
    await close();
    throw new Error('aws_fresh_environment_load_failed');
  }
}

/**
 * The tenant's Env with the admin side's writer connections and what a user's change needs beside
 * them (the account directory's keys, the audit log store).
 */
function withAdminWriters(tenantEnv: Env, writer: Env): Env {
  const adminEnv = writer as unknown as Record<string, unknown>;
  const merged: Record<string, unknown> = {
    ...(tenantEnv as unknown as Record<string, unknown>),
    RUNTIME_DATA_PORTS: adminEnv.RUNTIME_DATA_PORTS,
    ACCOUNT_STORES: adminEnv.ACCOUNT_STORES,
    LOOKUP_HMAC_KEYS: adminEnv.LOOKUP_HMAC_KEYS,
    ACCOUNT_EVENT_TARGETS: adminEnv.ACCOUNT_EVENT_TARGETS,
    TOMBSTONE_HMAC_KEYRING: adminEnv.TOMBSTONE_HMAC_KEYRING,
    DB_ADMIN: adminEnv.DB_ADMIN,
    LOGGING_CURSOR_HMAC_SECRET: adminEnv.LOGGING_CURSOR_HMAC_SECRET,
  };
  for (const key of AWS_ADMIN_AUDIT_STORE_ENV_KEYS) {
    if (adminEnv[key] !== undefined) {
      merged[key] = adminEnv[key];
    }
  }
  return merged as unknown as Env;
}

function openTenant(
  input: LoadAwsFreshEnvironmentInput,
  tenant: LoadAwsFreshTenantInput,
  dependencies: LoadAwsFreshEnvironmentDependencies,
  stateDb: PostgresQueryClient,
  openDatabase: NonNullable<LoadAwsFreshEnvironmentDependencies['createTenantDatabase']>,
  cleanup: Array<() => Promise<void>>,
  dataKeys: ReturnType<typeof createKmsKeyStateDataKeys>,
  admin: AwsAdminRuntime,
  emailEnvConfig: {
    notificationDeliveryPort: ReturnType<typeof createDisabledNotificationDeliveryPort>;
    emailFrom?: string;
    emailFromName?: string;
    otpHmacSecret?: string;
  }
): AwsFreshTenantRuntime {
  const coreEndUserDb = openDatabase(tenant.coreEndUserDatabaseUrl);
  cleanup.push(() => coreEndUserDb.close());
  const settingsReaderDb = openDatabase(tenant.settingsReaderDatabaseUrl);
  cleanup.push(() => settingsReaderDb.close());
  const piiEndUserDb = openDatabase(tenant.piiEndUserDatabaseUrl);
  cleanup.push(() => piiEndUserDb.close());
  const coreEndUserPublicationDb = openDatabase(tenant.coreEndUserPublicationDatabaseUrl);
  cleanup.push(() => coreEndUserPublicationDb.close());
  const lookupEndUserPublicationDb = openDatabase(tenant.lookupEndUserPublicationDatabaseUrl);
  cleanup.push(() => lookupEndUserPublicationDb.close());
  const identityMappingReaderDb = openDatabase(tenant.identityMappingReaderDatabaseUrl);
  cleanup.push(() => identityMappingReaderDb.close());
  const identityMappingReviewWriterDb = openDatabase(tenant.identityMappingReviewWriterDatabaseUrl);
  cleanup.push(() => identityMappingReviewWriterDb.close());
  const stateStores = createAwsStateStores({ backend: 'postgresql', db: stateDb });
  const audit = createPostgresAuditRuntimePorts(stateDb, '*', {
    checkDrainedReceipt: true,
  });
  const assertStateReady = () => assertAwsRuntimeSchemaReady(stateDb);
  const { provisionsAccounts, reachesExternalProviders } = awsSignInCapabilities({
    profile: input.adminApi.config.profile,
    egressRelay: dependencies.externalIdpRelay !== undefined,
  });
  const provisionerInput = {
    getEnv: () => admin.env(),
    getDirectoryEnv: () => admin.accountDirectoryEnv?.() ?? admin.env(),
    directoryBudgetMs: 20_000,
  };
  const accountProvisioner = provisionsAccounts
    ? createAwsAccountProvisioner(provisionerInput)
    : undefined;
  const externalIdpOverlay =
    reachesExternalProviders && dependencies.externalIdpRelay
      ? createAwsExternalIdpOverlay({
          writerEnv: (tenantEnv) => withAdminWriters(tenantEnv, admin.env()),
          provisioner: createAwsExternalIdpAccountProvisioner(provisionerInput),
          http: createAwsExternalIdpHttpPort(dependencies.externalIdpRelay),
        })
      : undefined;
  const selfServiceOverlay: AwsAccountSelfServiceOverlay | undefined = provisionsAccounts
    ? {
        getSelfServiceEnv: (tenantEnv: Env): Env => withAdminWriters(tenantEnv, admin.env()),
        getDirectoryEnv(_tenantEnv: Env): Env {
          return admin.accountDirectoryEnv?.() ?? admin.env();
        },
      }
    : undefined;
  const sharedTenantPorts = {
    ...emailEnvConfig,
    ...(accountProvisioner ? { accountProvisioner } : {}),
    ...(selfServiceOverlay ? { selfServiceOverlay } : {}),
    ...(externalIdpOverlay ? { externalIdpOverlay } : {}),
  };
  const issuerHost = new URL(tenant.manifest.issuerOrigin).host;
  const dynamicCache = new Map<
    string,
    { runtime: AwsFreshTenantRuntime; verifiedActiveUntilMs: number }
  >();

  async function resolveDynamicTenant(tenantId: string) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(tenantId) || tenantId === 'default') {
      return undefined;
    }
    const nowMs = Date.now();
    const cached = dynamicCache.get(tenantId);
    if (cached && nowMs < cached.verifiedActiveUntilMs) {
      dynamicCache.delete(tenantId);
      dynamicCache.set(tenantId, cached);
      return {
        ...cached.runtime,
        readiness: cached.runtime.freshIngress.readiness,
      };
    }
    const row = await coreEndUserDb.queryOne<{ lifecycle_state: string }>(
      'SELECT lifecycle_state FROM tenants WHERE id = ? LIMIT 1',
      [tenantId]
    );
    if (!row || row.lifecycle_state !== 'active') {
      dynamicCache.delete(tenantId);
      return undefined;
    }
    if (cached) {
      dynamicCache.delete(tenantId);
      const refreshed = { ...cached, verifiedActiveUntilMs: nowMs + DYNAMIC_TENANT_ACTIVE_TTL_MS };
      dynamicCache.set(tenantId, refreshed);
      return {
        ...refreshed.runtime,
        readiness: refreshed.runtime.freshIngress.readiness,
      };
    }
    const tenantOrigin = `https://${tenantId}.${issuerHost}`;
    const built = createAwsFreshTenantRuntime({
      manifest: {
        ...tenant.manifest,
        tenantId,
        issuerOrigin: tenantOrigin,
        loginUiOrigin: tenantOrigin,
      },
      environmentName: input.environmentName,
      coreEndUserDb,
      settingsReaderDb,
      piiEndUserDb,
      coreEndUserPublicationDb,
      lookupEndUserPublicationDb,
      identityMappingReaderDb,
      identityMappingReviewWriterDb,
      stateStores,
      audit,
      assertStateReady,
      lookupReadKeys: input.lookupReadKeys,
      dataKeys,
      flowHmacSecret: tenant.flowHmacSecret,
      loginUiProxySecret: tenant.loginUiProxySecret,
      ...sharedTenantPorts,
      ...(dependencies.tenantLoginFlow ? { loginFlow: dependencies.tenantLoginFlow } : {}),
      ...(dependencies.tenantOptions ? { options: dependencies.tenantOptions } : {}),
    });
    if (dynamicCache.size >= MAX_CACHED_DYNAMIC_TENANTS) {
      const oldestKey = dynamicCache.keys().next().value;
      if (oldestKey !== undefined) dynamicCache.delete(oldestKey);
    }
    dynamicCache.set(tenantId, {
      runtime: built,
      verifiedActiveUntilMs: nowMs + DYNAMIC_TENANT_ACTIVE_TTL_MS,
    });
    return {
      ...built,
      readiness: built.freshIngress.readiness,
    };
  }

  const defaultTenant = createAwsFreshTenantRuntime({
    manifest: tenant.manifest,
    environmentName: input.environmentName,
    coreEndUserDb,
    settingsReaderDb,
    piiEndUserDb,
    coreEndUserPublicationDb,
    lookupEndUserPublicationDb,
    identityMappingReaderDb,
    identityMappingReviewWriterDb,
    stateStores,
    audit,
    assertStateReady,
    lookupReadKeys: input.lookupReadKeys,
    dataKeys,
    flowHmacSecret: tenant.flowHmacSecret,
    loginUiProxySecret: tenant.loginUiProxySecret,
    ...sharedTenantPorts,
    ...(dependencies.tenantLoginFlow ? { loginFlow: dependencies.tenantLoginFlow } : {}),
    ...(dependencies.tenantOptions ? { options: dependencies.tenantOptions } : {}),
  });
  return {
    ...defaultTenant,
    freshIngress: {
      ...defaultTenant.freshIngress,
      resolveDynamicTenant,
    },
  };
}
