/**
 * The admin Env of a fresh environment: no restored tenant, so no tenant Env to derive it from.
 *
 * The base below is built from scratch and holds only what the admin entry points need besides
 * the admin keys composeAwsAdminEnv adds (admin-env.ts, shared with the restored path). What a
 * restored tenant's Env would have contributed is supplied as follows; nothing else is present:
 *
 * - `DEFAULT_TENANT_ID`: the platform tenant `default` (the row the Core baseline seeds).
 * - `ISSUER_URL`: absent. The administrator WebAuthn origin check then allows the console's origin
 *   (`ADMIN_UI_URL`) alone. Where the environment has an issuer (`issuerOrigin`, from the
 *   manifest's `oidc` block), `TENANT_INFO_ISSUER` supplies it for the read-only tenant info screen
 *   (`GET /api/admin/tenants/:id/info`) without setting `ISSUER_URL`. It also says which login UI
 *   pages and which endpoints of the issuer host this build serves, from the route inventory, so
 *   that screen shows no other.
 * - `UI_URL`: the login UI's origin (the manifest's `oidc` block `loginUiOrigin`) where the
 *   environment has one, absent otherwise, with `LOGIN_UI_EXECUTION_HOST_MODE` `dedicated` and
 *   `LOGIN_UI_ENABLED` `true` (`false` otherwise). A
 *   passkey enrolment link is issued for the tenant's login origin (resolveTenantLoginOrigin):
 *   with no BASE_DOMAIN and no ISSUER_URL, that mode is what makes it UI_URL, which is
 *   `loginUiOrigin` whether the login UI has its own host or shares the issuer's, the same origin
 *   the tenant Env resolves. Without them issuing a link answers 503 `login_ui_unavailable`. The
 *   administrator WebAuthn origin check reads neither.
 * - `SETTINGS`: the Admin database's canonical settings documents (`settings_documents`), read
 *   through the restricted Admin runtime connection on every call (admin-settings-store.ts). A
 *   setting with no saved document takes its code default, the secure option; nothing can be
 *   written through the binding.
 * - `ADMIN_SETTINGS_SAVE_GUARD` (composed by composeAwsAdminEnv for a profile that writes, where
 *   the environment has both origins): refuses a settings save the tenant runtime could not serve
 *   (admin-settings-save-guard.ts). `ADMIN_SIGN_IN_CHANGE_GUARD`, beside it, refuses such a change
 *   of a service flow, its assignment, a screen or an app.
 * - `AUTHRIM_CONFIG`: a reader with no keys (no snapshot of the older store exists).
 * - `AUTH_RUNTIME_PORTS`: real PostgreSQL ports over the state database (rate limits, sessions,
 *   replay guard), as the restored tenant's are. Its presence also keeps the shared rate limiter
 *   on the AWS path, which trusts only the gateway's source IP.
 * - `AUDIT_RUNTIME_PORTS`: the durable PostgreSQL audit writer on the state database for the
 *   platform tenant. `EVENT_RUNTIME_PORTS` (events recorded through it, two-segment types such as
 *   admin sign-out's `user.logout` accepted) is composed by composeAwsAdminEnv, as for a restored
 *   tenant's admin Env.
 * - `RUNTIME_DATA_PORTS`: account routing over the admin Core and PII connections, named by the
 *   account store names (`PLATFORM_TDB_DEFAULT` / `PLATFORM_TDB_PII_DEFAULT`, admin-account-stores.ts),
 *   with no Lookup rows: a fresh environment has no accounts, so directory lists are empty and
 *   every single-account route answers "not found".
 * - `KEY_RUNTIME_PORTS` and `MAPPING_HASH_KEY_PROVISIONER`: under `m6_tenants` only, which has the
 *   deployment's data keys. The tenants' sealed key state, read over the admin Core connection with
 *   no cache, as the tenant runtime reads it, so an attribute mapping an administrator tries out
 *   hashes with the same key; and what makes the mapping hash key of a
 *   tenant that has none (keys/mapping-hash-key.ts). The sign-in guards read the same ports.
 * - `EMAIL_DOMAIN_HASH_SECRETS`: with them, what each tenant's sign-in hashes an address's domain
 *   with, so a role assignment rule an administrator tries out matches as it does at sign-in.
 * - `SIGNING_KEY_ADMIN`: with them, the signing key status and rotation the KeyManager answers on
 *   Cloudflare, over the same sealed key state (keys/signing-key-admin.ts).
 * - `ENABLE_LOGIN_RUNTIME_FLOW`: `false`.
 * - `SAML_RUNTIME_PORTS`, `STATE_STORE`, `KV`, `FLOW_RUNTIME_HMAC_SECRET`, the SAML and replication
 *   bindings: absent. No admin route of the `m0`/`m0_setup` profiles reads them.
 * - `CONTROL` (composed by composeAwsAdminEnv): with the Control database, the real release
 *   rollout read (createLocalControlReadPort) over its SELECT-only runtime role, for this
 *   environment's name; without it, the no-rollout port, which only a read-only Admin API may
 *   compose. Either offers getReleaseMigrationRolloutStatus alone.
 * - The admin audit log store (composed by composeAwsAdminEnv, admin-audit-store.ts): with the
 *   deployment secret's `adminAuditLogStore`, the hot-only log store's keys and configuration and
 *   `ADMIN_SETTINGS_AUDIT_CO_COMMIT=enabled`; absent otherwise. The `m1_settings` profile needs it.
 *
 * A profile that writes users (`m5_users`) adds AWS_FRESH_ADMIN_USERS_KEYS: the single-store
 * account resolver over the Core, PII and Lookup writer connections (`ACCOUNT_STORES`), the one
 * Lookup key from the deployment secret (`LOOKUP_HMAC_KEYS`), no lifecycle event targets
 * (`ACCOUNT_EVENT_TARGETS`) and the deleted-email keyring (`TOMBSTONE_HMAC_KEYRING`); `CONTROL`
 * then also offers the stateless account route allocation, and the directory reads its live
 * Lookup membership. The in-process account directory runs with createAwsFreshAccountDirectoryEnv.
 */
import type { Env, NotificationDeliveryPort, TenantInfoIssuerPort } from '@authrim/ar-lib-core';
import type { AuditRuntimePorts } from '@authrim/ar-lib-core/types/audit-runtime-ports';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type { LookupBlindIndexKey } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CONTROL_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  adminDirectoryWriterPrivileges,
  adminWriterReadTablesFor,
  maintenanceRolePrivileges,
  runtimeRolePrivileges,
  type AdminWriterLevel,
  type RuntimeDatabaseProfile,
  type RuntimeRolePermissionManifest,
  type RuntimeRolePrivilege,
} from '@authrim/ar-lib-core/db/runtime-role-permissions';
import { createLocalControlReadPort } from '../control/local-control-port';
import { composeAwsLogArchiveEnv, type AwsLogArchiveConfig } from '../logging/aws-log-archive';
import { createAwsSingleStoreAccountAllocation } from '../control/local-account-allocation';
import {
  createAwsSingleStoreTenantProvisioning,
  type AwsLocalRuntimeRegistryKeys,
} from '../control/local-tenant-provisioning';
import {
  createAwsLiveLookupMembershipReader,
  createAwsRuntimeDataPorts,
  type AwsDataTenantInventory,
  type AwsDynamicMultiTenantDataConfig,
} from '../data-runtime';
import { CONTROL_ROLLOUT_READER_TABLES } from '../control/control-rollout-tables';
import { isAdminPath, isServedApiPath, isServedLoginUiPath } from '../ingress/route-inventory';
import { AWS_RUNTIME_STAGE } from '../stage';
import { awsSignInCapabilities } from '../startup/sign-in-capabilities';
import type { RateLimitStore } from '../storage/state-ports';
import {
  AWS_ADMIN_API_ALLOWLISTS,
  AWS_ADMIN_API_PROFILE_WRITES_CORE,
  AWS_ADMIN_API_PROFILE_WRITES_LOOKUP,
  AWS_ADMIN_API_PROFILE_WRITES_PII,
  awsAdminApiComposesWrites,
  type AwsAdminApiConfig,
} from './admin-api-config';
import {
  AWS_ACCOUNT_CORE_STORE,
  AWS_ACCOUNT_PII_STORE,
  createAwsAccountEventTargets,
  createAwsSingleStoreAccountResolver,
} from './admin-account-stores';
import { createAwsLookupHmacKeyProvider } from './admin-lookup-keys';
import type { AwsAdminAuditLogStore } from './admin-audit-store';
import { awsAdminAuditLogStoreEnv } from './admin-audit-store';
import {
  createAwsAdminSignInGuards,
  moveAwsSignInSettingsFence,
} from './admin-settings-save-guard';
import { createAwsAdminSettingsStore } from './admin-settings-store';
import {
  createAwsAdminTenantConfigStore,
  createAwsTenantRuntimeProvisioner,
  createInMemoryRuntimeRegistryKv,
  tenantSubdomainOriginOf,
} from './admin-tenant-provisioner';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import {
  composeAwsAdminEnv,
  createLazyAwsAdminRuntime,
  type AwsAdminDatabaseFactory,
  type AwsAdminDatabases,
  type AwsAdminRuntime,
} from './admin-env';
import { createAwsExternalIdpAdmin } from './admin-external-idp';
import { createAwsExternalIdpHttpPort } from '../egress/external-idp-http';
import { createAwsKeyRuntimePorts } from '../keys/key-runtime-ports';
import { createAwsSigningKeyAdmin } from '../keys/signing-key-admin';
import { createKeyStateStore } from '../keys/key-state-store';
import { createAwsEmailDomainHashSecrets } from '../keys/external-idp-token-key';
import { createAwsMappingHashKeyProvisioner } from '../keys/mapping-hash-key';
import type { EgressRelayInvoker } from '../egress/relay-contract';
import { PLATFORM_SUPER_ADMIN_ROLE_ID, PLATFORM_TENANT_ID } from './admin-setup-state';
import type { AwsAdminChallengeKeyStore } from './admin-webauthn-challenge-store';

/** The base bindings of a fresh admin Env, before composeAwsAdminEnv adds the admin keys. */
export const AWS_FRESH_ADMIN_BASE_KEYS = [
  'DEFAULT_TENANT_ID',
  'ENVIRONMENT',
  'AUTHRIM_ENVIRONMENT_NAME',
  'LOGIN_UI_ENABLED',
  'ENABLE_LOGIN_RUNTIME_FLOW',
  'SETTINGS',
  'AUTHRIM_CONFIG',
  'AUTH_RUNTIME_PORTS',
  'AUDIT_RUNTIME_PORTS',
] as const;

/** What a profile that writes users adds to the base (and nothing else does). */
export const AWS_FRESH_ADMIN_USERS_KEYS = [
  'ACCOUNT_STORES',
  'LOOKUP_HMAC_KEYS',
  'ACCOUNT_EVENT_TARGETS',
  'TOMBSTONE_HMAC_KEYRING',
] as const;

export const AWS_FRESH_ADMIN_USERS_COMPOSITION_INVALID =
  'aws_fresh_admin_users_composition_invalid';

/** No snapshot of the older configuration store exists in a fresh environment. */
const NO_KEYS = Object.freeze({
  get: async (_key: string): Promise<string | null> => null,
  getWithMetadata: async (_key: string) => ({ value: null, metadata: null, cacheStatus: null }),
  list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
});

const JOBS_CONFIG_STATE_PREFIX = 'authrim-config:';
/** Within `PostgresTransientStateStore` `MAX_TTL_MS` (30 days); refreshed by 15-minute ticks. */
const JOBS_CONFIG_STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface AwsConfigKvListOptions {
  prefix?: string;
  limit?: number;
  cursor?: string;
}

export interface AwsConfigKvListResult {
  keys: Array<{ name: string; expiration?: number; metadata?: unknown }>;
  list_complete: boolean;
  cursor?: string;
  cacheStatus?: string | null;
}

export interface AwsConfigKvDelegate {
  get(key: string, options?: unknown): Promise<unknown>;
  getWithMetadata?(
    key: string,
    options?: unknown
  ): Promise<{ value: unknown; metadata: unknown; cacheStatus?: string | null }>;
  list?(options?: AwsConfigKvListOptions): Promise<AwsConfigKvListResult>;
  put?(key: string, value: string, options?: unknown): Promise<void>;
  delete?(key: string): Promise<void>;
}

function parseScheduledJobKvValue(raw: string | null, getOptions: unknown): unknown {
  if (raw === null) return null;
  const wantsJson =
    getOptions === 'json' ||
    (typeof getOptions === 'object' &&
      getOptions !== null &&
      (getOptions as { type?: unknown }).type === 'json');
  return wantsJson ? (JSON.parse(raw) as unknown) : raw;
}

/**
 * KV-compatible `AUTHRIM_CONFIG` view for scheduled job state (`jobs:*`):
 * - Intercepts only `jobs:*` keys against the state database (`writable: false` on serving
 *   `RuntimeFunction`, `writable: true` on `AdminTaskFunction`).
 * - Preserves the full delegate KV contract (`get`, `getWithMetadata`, `list`, `put`, and
 *   `delete`) for every non-`jobs:*` key even when `writable: false`.
 */
export function createAwsScheduledJobsConfigStore(
  state: AwsAdminChallengeKeyStore,
  options: {
    writable: boolean;
    delegate?: AwsConfigKvDelegate;
  }
) {
  const canPut = options.writable || typeof options.delegate?.put === 'function';
  const canDelete = options.writable || typeof options.delegate?.delete === 'function';
  return {
    async get(key: string, getOptions?: unknown): Promise<unknown> {
      if (key.startsWith('jobs:')) {
        const raw = await state.getKey({
          tenantId: PLATFORM_TENANT_ID,
          key: `${JOBS_CONFIG_STATE_PREFIX}${key}`,
        });
        return parseScheduledJobKvValue(raw, getOptions);
      }
      return options.delegate ? options.delegate.get(key, getOptions) : null;
    },
    async getWithMetadata(
      key: string,
      getOptions?: unknown
    ): Promise<{ value: unknown; metadata: unknown; cacheStatus: string | null }> {
      if (key.startsWith('jobs:')) {
        const raw = await state.getKey({
          tenantId: PLATFORM_TENANT_ID,
          key: `${JOBS_CONFIG_STATE_PREFIX}${key}`,
        });
        return {
          value: parseScheduledJobKvValue(raw, getOptions),
          metadata: null,
          cacheStatus: null,
        };
      }
      if (options.delegate?.getWithMetadata) {
        const delegated = await options.delegate.getWithMetadata(key, getOptions);
        return {
          value: delegated.value,
          metadata: delegated.metadata ?? null,
          cacheStatus: delegated.cacheStatus ?? null,
        };
      }
      if (options.delegate) {
        return {
          value: await options.delegate.get(key, getOptions),
          metadata: null,
          cacheStatus: null,
        };
      }
      return { value: null, metadata: null, cacheStatus: null };
    },
    async list(listOptions?: AwsConfigKvListOptions): Promise<AwsConfigKvListResult> {
      const requestedPrefix = listOptions?.prefix ?? '';
      const rawLimit = listOptions?.limit ?? 1000;
      const limit =
        Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 1000;
      const cursorPrefix = 'authrim-kv-cursor:v1:';
      const encodeKeyCursor = (afterKey: string): string =>
        `${cursorPrefix}${encodeURIComponent(afterKey)}`;
      const decodeKeyCursor = (cursor: string | undefined): string | null => {
        if (cursor === undefined || cursor === '') return '';
        if (!cursor.startsWith(cursorPrefix)) return null;
        try {
          return decodeURIComponent(cursor.slice(cursorPrefix.length));
        } catch {
          return null;
        }
      };

      const overlapsJobs =
        requestedPrefix.startsWith('jobs:') || 'jobs:'.startsWith(requestedPrefix);
      if (!overlapsJobs) {
        if (options.delegate?.list) {
          const listed = await options.delegate.list(listOptions);
          return {
            ...listed,
            keys: listed.keys.filter((item) => !item.name.startsWith('jobs:')),
          };
        }
        return { keys: [], list_complete: true, cacheStatus: null };
      }

      const afterKey = decodeKeyCursor(listOptions?.cursor);
      if (afterKey === null || afterKey.length > 3900) {
        throw new Error('aws_scheduled_jobs_config_cursor_invalid');
      }

      const listJobs = async (
        jobsPrefix: string
      ): Promise<{ items: Array<{ name: string }>; complete: boolean }> => {
        if (!state.listKeys) {
          return { items: [], complete: true };
        }
        const statePrefix = `${JOBS_CONFIG_STATE_PREFIX}${jobsPrefix}`;
        const stateAfter = afterKey !== '' ? `${JOBS_CONFIG_STATE_PREFIX}${afterKey}` : undefined;
        const ids = await state.listKeys({
          tenantId: PLATFORM_TENANT_ID,
          prefix: statePrefix,
          ...(stateAfter !== undefined ? { after: stateAfter } : {}),
          limit: limit + 1,
        });
        const items = ids
          .filter((id) => id.startsWith(JOBS_CONFIG_STATE_PREFIX))
          .map((id) => id.slice(JOBS_CONFIG_STATE_PREFIX.length))
          .filter((name) => name.startsWith('jobs:') && (afterKey === '' || name > afterKey))
          .map((name) => ({ name }));
        return {
          items,
          complete: ids.length <= limit,
        };
      };

      if (requestedPrefix.startsWith('jobs:')) {
        const jobsPage = await listJobs(requestedPrefix);
        const pageKeys = jobsPage.items.slice(0, limit);
        const complete = jobsPage.complete && jobsPage.items.length <= limit;
        const lastKey = pageKeys[pageKeys.length - 1]?.name;
        return {
          keys: pageKeys,
          list_complete: complete,
          ...(!complete && lastKey ? { cursor: encodeKeyCursor(lastKey) } : {}),
          cacheStatus: null,
        };
      }

      const jobsPage = await listJobs('jobs:');
      const delegateItems: Array<{ name: string; expiration?: number; metadata?: unknown }> = [];
      let delegateCacheStatus: string | null | undefined = null;
      if (options.delegate?.list) {
        let delegateCursor: string | undefined;
        let guardPages = 0;
        while (guardPages < 100) {
          guardPages += 1;
          const listed = await options.delegate.list({
            ...(requestedPrefix !== '' ? { prefix: requestedPrefix } : {}),
            ...(delegateCursor !== undefined ? { cursor: delegateCursor } : {}),
          });
          if (delegateCacheStatus === null && listed.cacheStatus !== undefined) {
            delegateCacheStatus = listed.cacheStatus;
          }
          for (const item of listed.keys) {
            if (!item.name.startsWith('jobs:') && (afterKey === '' || item.name > afterKey)) {
              delegateItems.push(item);
            }
          }
          if (listed.list_complete || !listed.cursor) break;
          delegateCursor = listed.cursor;
        }
      }

      const merged = [...delegateItems, ...jobsPage.items].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      );
      const pageKeys = merged.slice(0, limit);
      const complete = jobsPage.complete && merged.length <= limit;
      const lastKey = pageKeys[pageKeys.length - 1]?.name;
      return {
        keys: pageKeys,
        list_complete: complete,
        ...(!complete && lastKey ? { cursor: encodeKeyCursor(lastKey) } : {}),
        cacheStatus: delegateCacheStatus ?? null,
      };
    },
    ...(canPut
      ? {
          async put(key: string, value: string, putOptions?: unknown): Promise<void> {
            if (key.startsWith('jobs:')) {
              if (!options.writable) {
                throw new Error('aws_scheduled_jobs_config_read_only');
              }
              await state.putKey({
                tenantId: PLATFORM_TENANT_ID,
                key: `${JOBS_CONFIG_STATE_PREFIX}${key}`,
                value,
                ttlMs: JOBS_CONFIG_STATE_TTL_MS,
              });
              return;
            }
            if (options.delegate?.put) {
              await options.delegate.put(key, value, putOptions);
            }
          },
        }
      : {}),
    ...(canDelete
      ? {
          async delete(key: string): Promise<void> {
            if (key.startsWith('jobs:')) {
              if (!options.writable) {
                throw new Error('aws_scheduled_jobs_config_read_only');
              }
              await state.deleteKey({
                tenantId: PLATFORM_TENANT_ID,
                key: `${JOBS_CONFIG_STATE_PREFIX}${key}`,
              });
              return;
            }
            if (options.delegate?.delete) {
              await options.delegate.delete(key);
            }
          },
        }
      : {}),
  };
}

export interface CreateAwsFreshAdminEnvInput {
  config: AwsAdminApiConfig;
  environmentName: string;
  databases: AwsAdminDatabases;
  state: AwsAdminChallengeKeyStore;
  auth: AuthRuntimePorts;
  audit: AuditRuntimePorts;
  /** The deployment's Lookup read keys (no Lookup rows exist yet). */
  lookupReadKeys: readonly LookupBlindIndexKey[];
  loggingCursorHmacSecret: string;
  /** The deployment secret's admin audit log store, where the environment has one. */
  auditStore?: AwsAdminAuditLogStore;
  /**
   * The deployment secret's deleted-email keyring; required by a profile that writes users, and
   * given by no other.
   */
  tombstoneHmacKeyring?: string;
  /** The tenant's issuer origin (for `GET /api/admin/tenants/:id/info` only, never `ISSUER_URL`). */
  issuerOrigin?: string;
  /** The login UI's origin (`UI_URL`), where the environment has a sign-in side. */
  loginUiOrigin?: string;
  /**
   * Required under `m6_tenants`: seals KMS signing keys and sign-in secrets and writes the
   * runtime bootstrap `enabled` phase for newly created tenants.
   */
  tenantProvisioning?: {
    tokenFamilyId: string;
    dataKeys: KeyStateDataKeyPort;
    registryKeys?: AwsLocalRuntimeRegistryKeys;
  };
  /**
   * The relay requests to external identity providers leave through. Absent: none can be reached,
   * and none can be set up.
   */
  externalIdpRelay?: EgressRelayInvoker;
  /** Optional outbound notification delivery port (disabled by default; Amazon SES when enabled). */
  notificationDeliveryPort?: NotificationDeliveryPort;
  emailFrom?: string;
  emailFromName?: string;
  otpHmacSecret?: string;
  /** Optional S3 Iceberg cold log archive configuration (`AUTHRIM_AWS_LOG_ARCHIVE_BUCKET`). */
  logArchive?: AwsLogArchiveConfig;
}

/** An `https` origin and nothing else (no path, query, fragment or credentials). */
function httpsOriginOf(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('aws_fresh_admin_env_invalid');
  }
  if (url.protocol !== 'https:' || url.origin !== value)
    throw new Error('aws_fresh_admin_env_invalid');
  return url.origin;
}

function createPlatformTenantInfoIssuer(
  issuerOrigin: string,
  options: { multiTenant: boolean; loginUiOrigin?: string; adminApi: AwsAdminApiConfig }
): TenantInfoIssuerPort {
  // A tenant's own subdomain is its login origin too; the platform's issuer host is one only when
  // the login UI has no host of its own.
  const isLoginOrigin = (tenantId: string): boolean =>
    tenantId !== PLATFORM_TENANT_ID || (options.loginUiOrigin ?? issuerOrigin) === issuerOrigin;
  return Object.freeze({
    issuerOriginOf: (tenantId: string): string | undefined => {
      if (tenantId === PLATFORM_TENANT_ID) return issuerOrigin;
      if (!options.multiTenant) return undefined;
      return tenantSubdomainOriginOf(issuerOrigin, tenantId);
    },
    ...(options.multiTenant
      ? {
          loginOriginOf: (tenantId: string): string | undefined => {
            if (tenantId === PLATFORM_TENANT_ID) {
              return options.loginUiOrigin ?? issuerOrigin;
            }
            return tenantSubdomainOriginOf(issuerOrigin, tenantId);
          },
        }
      : {}),
    servesLoginUiPath: (path: string): boolean => isServedLoginUiPath(path, AWS_RUNTIME_STAGE),
    // As the host dispatch answers it: an issuer host has the API and the login UI, and the console
    // and its Admin API only where it is the console's host too (never a tenant's own subdomain).
    // There the Admin API answers what the allowlist of this Env's own route profile has.
    servesPath: async (tenantId: string, path: string): Promise<boolean> => {
      if (!isAdminPath(path))
        return (
          isServedApiPath('GET', path, AWS_RUNTIME_STAGE) ||
          isServedLoginUiPath(path, AWS_RUNTIME_STAGE, isLoginOrigin(tenantId))
        );
      if (tenantId !== PLATFORM_TENANT_ID || options.adminApi.origin !== issuerOrigin) return false;
      // Where the Admin API begins: every profile serves paths below it, this info read among them.
      if (path === '/api/admin/') return true;
      // Loaded here, not at start-up: the module brings the whole Admin API, which only an admin
      // request (the one asking) needs.
      const { isAwsAdminApiRoute } = await import('@authrim/ar-management/aws-admin-api');
      return isAwsAdminApiRoute('GET', path, AWS_ADMIN_API_ALLOWLISTS[options.adminApi.profile]);
    },
  });
}

function dynamicTenantDataConfig(
  input: CreateAwsFreshAdminEnvInput,
  core: DatabaseAdapter,
  writesUsers: boolean
): AwsDynamicMultiTenantDataConfig {
  return {
    metadataCoreDb: core,
    accountCoreByBindingRef: { [AWS_ACCOUNT_CORE_STORE.bindingRef]: core },
    accountPiiByBindingRef: { [AWS_ACCOUNT_PII_STORE.bindingRef]: input.databases.pii },
    lookupReadKeys: input.lookupReadKeys,
    ...(writesUsers && input.databases.lookup
      ? {
          lookupMembershipReader: createAwsLiveLookupMembershipReader({
            lookup: input.databases.lookup,
            core,
          }),
        }
      : {}),
  };
}

/**
 * The account routing inventory of the platform tenant over the given Core connection. Under a
 * profile that writes users the directory reads its live Lookup membership (createAwsLiveLookupMembershipReader).
 */
function platformInventory(
  input: CreateAwsFreshAdminEnvInput,
  core: DatabaseAdapter,
  writesUsers: boolean
): AwsDataTenantInventory {
  return {
    tenantId: PLATFORM_TENANT_ID,
    // The isolation policy the Core baseline seeds for the platform tenant.
    allocationScope: 'tenant_exclusive',
    metadataCoreDb: core,
    // One name per store: the names an account's route names (admin-account-stores.ts). Without
    // live membership no Lookup row names them; the directory lists then answer empty.
    accountCoreByBindingRef: { [AWS_ACCOUNT_CORE_STORE.bindingRef]: core },
    accountPiiByBindingRef: { [AWS_ACCOUNT_PII_STORE.bindingRef]: input.databases.pii },
    lookupRows: [],
    coreAccountRouteGenerations: {},
    lookupReadKeys: input.lookupReadKeys,
    ...(writesUsers && input.databases.lookup
      ? {
          lookupMembershipReader: createAwsLiveLookupMembershipReader({
            lookup: input.databases.lookup,
            core,
          }),
        }
      : {}),
  };
}

/** Pure, like createAwsAdminEnv: it opens nothing. */
export function createAwsFreshAdminEnv(input: CreateAwsFreshAdminEnvInput): Env {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(input.environmentName))
    throw new Error('aws_fresh_admin_env_invalid');
  // Rows are selected by environment id: Control's RPC uses the caller's environment name.
  const control = input.databases.control
    ? createLocalControlReadPort({
        database: input.databases.control,
        environmentId: input.environmentName,
      })
    : undefined;
  const writesUsers = AWS_ADMIN_API_PROFILE_WRITES_PII[input.config.profile];
  const writesTenants = input.config.profile === 'm6_tenants';
  // The users composition and its inputs come together or not at all.
  if (
    writesUsers
      ? !input.databases.corePublication ||
        !input.databases.lookup ||
        !control ||
        typeof input.tombstoneHmacKeyring !== 'string' ||
        input.tombstoneHmacKeyring.length === 0
      : input.databases.corePublication !== undefined || input.tombstoneHmacKeyring !== undefined
  )
    throw new Error(AWS_FRESH_ADMIN_USERS_COMPOSITION_INVALID);
  if (
    writesTenants
      ? !input.issuerOrigin ||
        !input.loginUiOrigin ||
        !input.auditStore ||
        !input.tenantProvisioning?.tokenFamilyId ||
        !input.tenantProvisioning?.dataKeys
      : input.tenantProvisioning !== undefined
  ) {
    throw new Error('aws_fresh_admin_tenants_composition_invalid');
  }
  const users =
    writesUsers && input.databases.lookup
      ? ({
          ACCOUNT_STORES: createAwsSingleStoreAccountResolver({
            core: input.databases.core,
            pii: input.databases.pii,
            lookup: input.databases.lookup,
          }),
          LOOKUP_HMAC_KEYS: createAwsLookupHmacKeyProvider({
            environmentId: input.environmentName,
            lookupReadKeys: input.lookupReadKeys,
          }),
          ACCOUNT_EVENT_TARGETS: createAwsAccountEventTargets(),
          TOMBSTONE_HMAC_KEYRING: input.tombstoneHmacKeyring,
        } satisfies Record<(typeof AWS_FRESH_ADMIN_USERS_KEYS)[number], unknown>)
      : {};
  const base = {
    ...users,
    DEFAULT_TENANT_ID: PLATFORM_TENANT_ID,
    ENVIRONMENT: 'production',
    AUTHRIM_ENVIRONMENT_NAME: input.environmentName,
    LOGIN_UI_ENABLED: 'false',
    ENABLE_LOGIN_RUNTIME_FLOW: 'false',
    SETTINGS: createAwsAdminSettingsStore(input.databases.admin),
    AUTHRIM_CONFIG:
      input.logArchive !== undefined
        ? createAwsScheduledJobsConfigStore(input.state, {
            writable: false,
            ...(writesTenants
              ? { delegate: createAwsAdminTenantConfigStore(input.databases.admin) }
              : {}),
          })
        : writesTenants
          ? createAwsAdminTenantConfigStore(input.databases.admin)
          : NO_KEYS,
    AUTH_RUNTIME_PORTS: input.auth,
    AUDIT_RUNTIME_PORTS: input.audit,
  } satisfies Record<(typeof AWS_FRESH_ADMIN_BASE_KEYS)[number], unknown>;
  const login =
    input.loginUiOrigin === undefined
      ? {}
      : {
          LOGIN_UI_ENABLED: 'true',
          UI_URL: httpsOriginOf(input.loginUiOrigin),
          LOGIN_UI_EXECUTION_HOST_MODE: 'dedicated' as const,
        };
  const verifiedIssuerOrigin =
    input.issuerOrigin === undefined ? undefined : httpsOriginOf(input.issuerOrigin);
  const verifiedLoginOrigin =
    input.loginUiOrigin === undefined ? undefined : httpsOriginOf(input.loginUiOrigin);
  const issuer =
    verifiedIssuerOrigin === undefined
      ? {}
      : {
          TENANT_INFO_ISSUER: createPlatformTenantInfoIssuer(verifiedIssuerOrigin, {
            multiTenant: writesTenants,
            adminApi: input.config,
            ...(verifiedLoginOrigin ? { loginUiOrigin: verifiedLoginOrigin } : {}),
          }),
        };
  const tenantProvisioningControl = writesTenants
    ? createAwsSingleStoreTenantProvisioning({
        environmentId: input.environmentName,
        secret: input.loggingCursorHmacSecret,
        adminDb: input.databases.admin,
        ...(input.tenantProvisioning?.registryKeys
          ? { registryKeys: input.tenantProvisioning.registryKeys }
          : {}),
      })
    : undefined;
  const auditStoreEnv = input.auditStore
    ? composeAwsLogArchiveEnv({
        store: input.auditStore,
        environmentName: input.environmentName,
        adminDb: input.databases.admin,
        coreDb: input.databases.core,
        ...(input.logArchive ? { archive: input.logArchive } : {}),
        maintenanceMode: false,
      })
    : undefined;
  const tenantsEnv =
    writesTenants &&
    verifiedIssuerOrigin &&
    input.auditStore &&
    input.tenantProvisioning &&
    tenantProvisioningControl
      ? {
          BASE_DOMAIN: new URL(verifiedIssuerOrigin).host,
          NAKED_DOMAIN_AS_ISSUER: 'true',
          PRIMARY_TENANT_ID: PLATFORM_TENANT_ID,
          [AWS_ACCOUNT_CORE_STORE.bindingRef]: input.databases.core,
          [AWS_ACCOUNT_PII_STORE.bindingRef]: input.databases.pii,
          TENANT_RUNTIME_REGISTRY: createInMemoryRuntimeRegistryKv(input.databases.admin),
          TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWK:
            tenantProvisioningControl.verifyingPublicJwkJson,
          TENANT_RUNTIME_PROVISIONER: createAwsTenantRuntimeProvisioner({
            issuerHost: new URL(verifiedIssuerOrigin).host,
            tokenFamilyId: input.tenantProvisioning.tokenFamilyId,
            dataKeys: input.tenantProvisioning.dataKeys,
            adminAuditLogEnv: awsAdminAuditLogStoreEnv(input.auditStore),
            moveSettingsFence: moveAwsSignInSettingsFence,
            reservedHosts: new Set(
              [input.config.origin, verifiedIssuerOrigin, verifiedLoginOrigin]
                .filter((origin): origin is string => typeof origin === 'string' && origin !== '')
                .map((origin) => new URL(origin).hostname.toLowerCase())
            ),
          }),
        }
      : {};
  const tenantKeys = input.tenantProvisioning
    ? createAwsKeyRuntimePorts({
        store: createKeyStateStore(input.databases.core),
        dataKeys: input.tenantProvisioning.dataKeys,
        cacheTtlMs: 0,
      })
    : undefined;
  const keysEnv =
    tenantKeys && input.tenantProvisioning
      ? {
          KEY_RUNTIME_PORTS: tenantKeys,
          EMAIL_DOMAIN_HASH_SECRETS: createAwsEmailDomainHashSecrets(tenantKeys),
          SIGNING_KEY_ADMIN: createAwsSigningKeyAdmin({
            core: input.databases.core,
            dataKeys: input.tenantProvisioning.dataKeys,
          }),
          MAPPING_HASH_KEY_PROVISIONER: createAwsMappingHashKeyProvisioner({
            core: input.databases.core,
            dataKeys: input.tenantProvisioning.dataKeys,
            keys: tenantKeys,
          }),
        }
      : {};
  // Providers are managed under the profile that has the data keys their secrets are sealed with.
  const externalIdpEnv =
    input.externalIdpRelay && input.tenantProvisioning
      ? {
          EXTERNAL_IDP_ADMIN_LOCAL: createAwsExternalIdpAdmin({
            core: input.databases.core,
            dataKeys: input.tenantProvisioning.dataKeys,
            http: createAwsExternalIdpHttpPort(input.externalIdpRelay),
          }),
        }
      : {};
  const emailEnv = {
    ...(input.notificationDeliveryPort !== undefined
      ? { NOTIFICATION_DELIVERY_PORT: input.notificationDeliveryPort }
      : {}),
    ...(input.emailFrom !== undefined ? { EMAIL_FROM: input.emailFrom } : {}),
    ...(input.emailFromName !== undefined ? { EMAIL_FROM_NAME: input.emailFromName } : {}),
    ...(input.otpHmacSecret !== undefined ? { OTP_HMAC_SECRET: input.otpHmacSecret } : {}),
  };
  const dataPorts = createAwsRuntimeDataPorts(
    [platformInventory(input, input.databases.core, writesUsers)],
    writesTenants
      ? {
          dynamicTenants: dynamicTenantDataConfig(input, input.databases.core, writesUsers),
        }
      : {}
  );
  return composeAwsAdminEnv(
    { ...base, ...login, ...issuer, ...tenantsEnv, ...keysEnv, ...externalIdpEnv, ...emailEnv },
    {
      tenantId: PLATFORM_TENANT_ID,
      config: input.config,
      databases: input.databases,
      dataPorts,
      // The tenant runtime of the environment (its origins, and account provisioning where the
      // profile writes users) is what a settings save or a change is judged against; none without `oidc`.
      ...(verifiedIssuerOrigin && verifiedLoginOrigin
        ? {
            signInGuards: createAwsAdminSignInGuards({
              admin: input.databases.admin,
              core: input.databases.core,
              dataPorts,
              issuerOrigin: verifiedIssuerOrigin,
              loginUiOrigin: verifiedLoginOrigin,
              ...awsSignInCapabilities({
                profile: input.config.profile,
                egressRelay: input.externalIdpRelay !== undefined,
              }),
              ...(tenantKeys ? { keys: tenantKeys } : {}),
            }),
          }
        : {}),
      state: input.state,
      loggingCursorHmacSecret: input.loggingCursorHmacSecret,
      audit: input.audit,
      // Under `m5_users` / `m6_tenants` Control also allocates account routes (stateless: the
      // creation operation's saved publication is the durable record).
      ...(control
        ? {
            control: writesUsers
              ? {
                  ...control,
                  ...createAwsSingleStoreAccountAllocation({
                    tenantId: writesTenants ? '*' : PLATFORM_TENANT_ID,
                  }),
                  ...(tenantProvisioningControl ? tenantProvisioningControl.control : {}),
                }
              : control,
          }
        : {}),
      ...(input.auditStore
        ? {
            auditStore: input.auditStore,
            ...(auditStoreEnv ? { auditStoreEnv } : {}),
          }
        : {}),
    }
  );
}

/**
 * The Env the in-process account directory of a profile that writes users runs with: the admin
 * Env with every Core reach (`DB`, the data ports, the account stores) over the separate Core
 * publication connection, so the publication or removal a request stopped waiting for runs on its
 * own connection to the end.
 */
export function createAwsFreshAccountDirectoryEnv(
  input: CreateAwsFreshAdminEnvInput,
  env: Env
): Env {
  const { corePublication, lookup, pii } = input.databases;
  if (!AWS_ADMIN_API_PROFILE_WRITES_PII[input.config.profile] || !corePublication || !lookup)
    throw new Error(AWS_FRESH_ADMIN_USERS_COMPOSITION_INVALID);
  const writesTenants = input.config.profile === 'm6_tenants';
  return {
    ...env,
    DB: corePublication,
    RUNTIME_DATA_PORTS: createAwsRuntimeDataPorts(
      [platformInventory(input, corePublication, true)],
      writesTenants ? { dynamicTenants: dynamicTenantDataConfig(input, corePublication, true) } : {}
    ),
    ACCOUNT_STORES: createAwsSingleStoreAccountResolver({ core: corePublication, pii, lookup }),
  } as unknown as Env;
}

/**
 * The fresh environment's readiness, asked at startup and on every admin request: each admin
 * connection answers with the schema and seed rows the maintenance initialise left (the Admin
 * baseline's platform role, the Core baseline's platform tenant, the PII baseline's table), and
 * the state database has the AWS runtime schema. Nothing here depends on a restored snapshot.
 * A writing composition also checks the Admin role's grants (assertAwsFreshAdminGrantsReady).
 */
export async function assertAwsFreshAdminDatabasesReady(
  databases: AwsAdminDatabases
): Promise<void> {
  const [role, tenant] = await Promise.all([
    databases.admin.queryOne<{ id: string }>('SELECT id FROM admin_roles WHERE id = ?', [
      PLATFORM_SUPER_ADMIN_ROLE_ID,
    ]),
    databases.core.queryOne<{ id: string }>('SELECT id FROM tenants WHERE id = ?', [
      PLATFORM_TENANT_ID,
    ]),
    databases.pii.query('SELECT tenant_id FROM account_pii_records WHERE tenant_id = ? LIMIT 1', [
      PLATFORM_TENANT_ID,
    ]),
  ]);
  if (role?.id !== PLATFORM_SUPER_ADMIN_ROLE_ID || tenant?.id !== PLATFORM_TENANT_ID)
    throw new Error('aws_fresh_admin_schema_not_ready');
  if (databases.control) await assertAwsFreshControlDatabaseReady(databases.control);
}

/**
 * The Control database as initialise left it: each table the release rollout fence reads exists
 * and the runtime role may SELECT it. The tables hold no seed rows (no rollout recorded is the
 * honest state of a new environment), so readability is the whole check; any error fails it.
 */
export async function assertAwsFreshControlDatabaseReady(control: DatabaseAdapter): Promise<void> {
  for (const table of CONTROL_ROLLOUT_READER_TABLES)
    await control.query(`SELECT 1 AS present FROM ${table} LIMIT 1`, []);
}

export const AWS_FRESH_ADMIN_GRANTS_NOT_READY = 'aws_fresh_admin_grants_not_ready';
export const AWS_FRESH_ADMIN_GRANTS_ENGINE_UNSUPPORTED =
  'aws_fresh_admin_grants_engine_unsupported';
/** The Admin database grant profile each writing route profile needs, exactly. */
export const AWS_FRESH_ADMIN_WRITING_GRANT_PROFILES = {
  m1_settings: 'settings',
  m2_admin: 'administration',
  m3_directory: 'directory',
  m4_clients: 'clients',
  m5_users: 'users',
  m6_tenants: 'tenants',
} as const satisfies Partial<Record<AwsAdminApiConfig['profile'], RuntimeDatabaseProfile>>;
/** The grant profile of `m1_settings`, the default of assertAwsFreshAdminGrantsReady. */
export const AWS_FRESH_ADMIN_WRITING_GRANT_PROFILE =
  AWS_FRESH_ADMIN_WRITING_GRANT_PROFILES.m1_settings;

/** The grant profile a writing composition's route profile needs; a profile without one throws. */
export function awsFreshAdminWritingGrantProfile(
  config: AwsAdminApiConfig
): RuntimeDatabaseProfile {
  const profile = (
    AWS_FRESH_ADMIN_WRITING_GRANT_PROFILES as Partial<Record<string, RuntimeDatabaseProfile>>
  )[config.profile];
  if (profile === undefined) throw new Error(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
  return profile;
}
/** The audit tables the Admin runtime role must never delete from, whatever its profile. */
export const AWS_ADMIN_AUDIT_TABLES = ['log_iceberg_records', 'admin_audit_log'] as const;

/**
 * The connected Admin runtime role holds exactly what a writing composition relies on: every
 * privilege the maintenance grants give the profile (runtimeRolePrivileges, read from the same
 * manifest as those grants), and nothing on the audit tables that could destroy or rewrite a
 * record: no DELETE, no TRUNCATE, no table-level UPDATE, and no UPDATE of any column the manifest
 * does not list for the profile (a role granted more than initialise left is not ready either).
 * The columns are enumerated from `information_schema.columns` (the manifest lists tables, not
 * their columns), which shows the role every column of a table it may SELECT.
 *
 * The role must also have no other way to reach more: it is a member of no role at all (`SET ROLE`
 * reaches a granted role's privileges even with `INHERIT FALSE`, so `has_*_privilege` on the role
 * itself would not show them; the bootstrap refuses any membership too), it owns neither audit
 * table nor `settings_documents` (an owner can grant itself anything there), it owns neither the
 * schema `public` that holds them nor the current database and may not CREATE in that schema (an
 * owner can DROP the audit tables), and it has none of the attributes the bootstrap refuses
 * (superuser, CREATEROLE, CREATEDB, REPLICATION, BYPASSRLS). One query of PostgreSQL's catalogue
 * functions and of `pg_roles`, `pg_auth_members`, `pg_class`, `pg_namespace` and `pg_database` on
 * `current_user`, all of which an unprivileged role may read.
 * PostgreSQL only: any other engine is refused, never skipped (tests over another engine replace
 * this function through the runtime's `assertAdminGrantsReady` seam).
 */
export async function assertAwsFreshAdminGrantsReady(
  admin: DatabaseAdapter,
  profile: RuntimeDatabaseProfile = AWS_FRESH_ADMIN_WRITING_GRANT_PROFILE
): Promise<void> {
  if (admin.getType() !== 'postgres') throw new Error(AWS_FRESH_ADMIN_GRANTS_ENGINE_UNSUPPORTED);
  const granted = runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, profile);
  const params: unknown[] = [];
  const columns: string[] = [];
  const held: boolean[] = [];
  const add = (sql: string, values: unknown[], expected: boolean) => {
    columns.push(`${sql} AS c${columns.length}`);
    params.push(...values);
    held.push(expected);
  };
  for (const check of granted) {
    if (check.column === undefined)
      add(
        'has_table_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT))',
        [`public.${check.table}`, check.privilege],
        true
      );
    else
      add(
        'has_column_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT))',
        [`public.${check.table}`, check.column, check.privilege],
        true
      );
  }
  for (const table of AWS_ADMIN_AUDIT_TABLES) {
    for (const privilege of ['DELETE', 'TRUNCATE', 'UPDATE'] as const)
      add(
        'has_table_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT))',
        [`public.${table}`, privilege],
        false
      );
    // No UPDATE of a column beyond the manifest's for this profile.
    const allowed = granted
      .filter((item) => item.table === table && item.privilege === 'UPDATE' && item.column)
      .map((item) => item.column as string);
    add(
      `EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = CAST(? AS TEXT)${
        allowed.length
          ? ` AND column_name NOT IN (${allowed.map(() => 'CAST(? AS TEXT)').join(', ')})`
          : ''
      } AND has_column_privilege(current_user, CAST(? AS TEXT), CAST(column_name AS TEXT), 'UPDATE'))`,
      [table, ...allowed, `public.${table}`],
      false
    );
  }
  // No membership of any role: SET ROLE would reach its privileges, INHERIT FALSE or not.
  add(
    'EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = current_user)',
    [],
    false
  );
  add(
    'EXISTS(SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))',
    [],
    false
  );
  const owned = [...AWS_ADMIN_AUDIT_TABLES, 'settings_documents'];
  add(
    `EXISTS(SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_roles r ON r.oid = t.relowner WHERE n.nspname = 'public' AND r.rolname = current_user AND t.relname IN (${owned
      .map(() => 'CAST(? AS TEXT)')
      .join(', ')}))`,
    owned,
    false
  );
  // Nor may it own the schema holding those tables or the database (an owner can DROP the audit
  // tables, whatever their own grants say), or CREATE in that schema (initialise revokes it from
  // PUBLIC and grants the role USAGE only).
  add(
    "EXISTS(SELECT 1 FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public' AND r.rolname = current_user)",
    [],
    false
  );
  add(
    'EXISTS(SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE d.datname = current_database() AND r.rolname = current_user)',
    [],
    false
  );
  add("has_schema_privilege(current_user, CAST(? AS TEXT), 'CREATE')", ['public'], false);
  const row = await admin.queryOne<Record<string, unknown>>(`SELECT ${columns.join(', ')}`, params);
  if (!row || held.some((expected, index) => (row[`c${index}`] === true) !== expected))
    throw new Error(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
}

export const AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY =
  'aws_fresh_admin_core_writer_grants_not_ready';
export const AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY =
  'aws_fresh_admin_lookup_writer_grants_not_ready';
export const AWS_FRESH_ADMIN_PII_WRITER_GRANTS_NOT_READY =
  'aws_fresh_admin_pii_writer_grants_not_ready';
export const AWS_FRESH_MAINTENANCE_GRANTS_NOT_READY = 'aws_fresh_maintenance_grants_not_ready';

/**
 * The writer level each route profile that writes the Core database needs, as the maintenance
 * grants give it for the matching Admin database profile (maintenance/database.ts).
 */
export const AWS_FRESH_ADMIN_WRITER_LEVELS = {
  m3_directory: 'directory',
  m4_clients: 'clients',
  m5_users: 'users',
  m6_tenants: 'tenants',
} as const satisfies Partial<Record<AwsAdminApiConfig['profile'], AdminWriterLevel>>;

/** The writer level of a route profile that writes the Core database; any other throws. */
export function awsFreshAdminWriterLevel(config: AwsAdminApiConfig): AdminWriterLevel {
  const level = (AWS_FRESH_ADMIN_WRITER_LEVELS as Partial<Record<string, AdminWriterLevel>>)[
    config.profile
  ];
  if (level === undefined) throw new Error(AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY);
  return level;
}

/**
 * The connected Core writer role (`<core database>_admin_writer`) holds exactly its grant set for
 * the writer level: `clients` (`m4_clients`) adds the client create and delete to the directory
 * writes, `users` the user create and delete (assertAwsFreshAdminWriterGrantsReady).
 */
export async function assertAwsFreshCoreWriterGrantsReady(
  core: DatabaseAdapter,
  level: AdminWriterLevel = 'directory'
): Promise<void> {
  await assertAwsFreshAdminWriterGrantsReady(core, {
    manifest: CORE_RUNTIME_PERMISSION_MANIFEST,
    level,
    notReady: AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY,
  });
}

/**
 * The connected Lookup writer role (`<lookup database>_admin_writer`, `clients` and `users` levels
 * only) holds exactly its grant set: the clients' discovery alias writes and SELECT on the two
 * tables they read; at `users` also the account directory's writes and SELECT on the identifier
 * rows and claims; SELECT on nothing else (assertAwsFreshAdminWriterGrantsReady).
 */
export async function assertAwsFreshLookupWriterGrantsReady(
  lookup: DatabaseAdapter,
  level: Exclude<AdminWriterLevel, 'directory'> = 'clients'
): Promise<void> {
  await assertAwsFreshAdminWriterGrantsReady(lookup, {
    manifest: LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    level,
    notReady: AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY,
  });
}

/**
 * The connected PII writer role (`<pii database>_admin_writer`, the `users` level only) holds
 * exactly its grant set: SELECT as the PII reader has, and the PII writes of creating and deleting
 * a user (assertAwsFreshAdminWriterGrantsReady).
 */
export async function assertAwsFreshPiiWriterGrantsReady(
  pii: DatabaseAdapter,
  level: Exclude<AdminWriterLevel, 'directory' | 'clients'> = 'users'
): Promise<void> {
  await assertAwsFreshAdminWriterGrantsReady(pii, {
    manifest: PII_RUNTIME_PERMISSION_MANIFEST,
    level,
    notReady: AWS_FRESH_ADMIN_PII_WRITER_GRANTS_NOT_READY,
  });
}

/**
 * The connected Admin API writer role of a database family holds exactly its grant set
 * (adminDirectoryWriterPrivileges, read from the same manifest lists as the maintenance grants):
 * SELECT on every manifest table (only on the level's adminWriterReadTablesFor where the family
 * lists them), and on no table or view of `public` outside those (or outside the manifest's tables
 * and views), its listed writes, and on every other table no INSERT
 * (not by column either), UPDATE (of any column), DELETE or TRUNCATE, and no such write right on
 * any other table or view of `public`; no TRUNCATE anywhere; on a table whose UPDATE is
 * granted by column, no UPDATE of an unlisted column. Like the Admin role it must be a member of no
 * role, have none of the refused attributes, own no table, neither the schema `public` nor the
 * database, and may not CREATE in `public`. One query; PostgreSQL only, any other engine refused.
 */
async function assertAwsFreshAdminWriterGrantsReady(
  database: DatabaseAdapter,
  input: { manifest: RuntimeRolePermissionManifest; level: AdminWriterLevel; notReady: string }
): Promise<void> {
  const manifest = input.manifest;
  const known = [...manifest.tables, ...manifest.views];
  await assertExactRolePrivileges(database, {
    manifest,
    granted: adminDirectoryWriterPrivileges(manifest, input.level),
    readable: adminWriterReadTablesFor(manifest, input.level) ?? known,
    notReady: input.notReady,
  });
}

/**
 * Verifies that each `<family>_maintenance` connection used by `AdminTaskFunction` holds its exact
 * manifest maintenance privilege set (`maintenanceRolePrivileges`) — and never `DELETE`, `TRUNCATE`,
 * or table-wide `UPDATE` on `admin_audit_log`, nor any access to `migration_metadata`.
 */
export async function assertAwsFreshMaintenanceGrantsReady(
  databases: AwsAdminDatabases
): Promise<void> {
  const checks: Array<Promise<void>> = [
    assertExactRolePrivileges(databases.admin, {
      manifest: ADMIN_RUNTIME_PERMISSION_MANIFEST,
      granted: maintenanceRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST),
      readable: [
        ...ADMIN_RUNTIME_PERMISSION_MANIFEST.tables,
        ...ADMIN_RUNTIME_PERMISSION_MANIFEST.views,
      ],
      forbidAuditDestructionTables: ['admin_audit_log'],
      notReady: AWS_FRESH_MAINTENANCE_GRANTS_NOT_READY,
    }),
    assertExactRolePrivileges(databases.core, {
      manifest: CORE_RUNTIME_PERMISSION_MANIFEST,
      granted: maintenanceRolePrivileges(CORE_RUNTIME_PERMISSION_MANIFEST),
      readable: [
        ...CORE_RUNTIME_PERMISSION_MANIFEST.tables,
        ...CORE_RUNTIME_PERMISSION_MANIFEST.views,
      ],
      notReady: AWS_FRESH_MAINTENANCE_GRANTS_NOT_READY,
    }),
    assertExactRolePrivileges(databases.pii, {
      manifest: PII_RUNTIME_PERMISSION_MANIFEST,
      granted: maintenanceRolePrivileges(PII_RUNTIME_PERMISSION_MANIFEST),
      readable: [
        ...PII_RUNTIME_PERMISSION_MANIFEST.tables,
        ...PII_RUNTIME_PERMISSION_MANIFEST.views,
      ],
      notReady: AWS_FRESH_MAINTENANCE_GRANTS_NOT_READY,
    }),
  ];
  if (databases.control) {
    checks.push(
      assertExactRolePrivileges(databases.control, {
        manifest: CONTROL_RUNTIME_PERMISSION_MANIFEST,
        granted: maintenanceRolePrivileges(CONTROL_RUNTIME_PERMISSION_MANIFEST),
        readable: CONTROL_RUNTIME_PERMISSION_MANIFEST.maintenanceReadTables ?? [
          ...CONTROL_RUNTIME_PERMISSION_MANIFEST.tables,
        ],
        notReady: AWS_FRESH_MAINTENANCE_GRANTS_NOT_READY,
      })
    );
  }
  await Promise.all(checks);
}

async function assertExactRolePrivileges(
  database: DatabaseAdapter,
  input: {
    manifest: RuntimeRolePermissionManifest;
    granted: readonly RuntimeRolePrivilege[];
    readable: readonly string[];
    forbidAuditDestructionTables?: readonly string[];
    notReady: string;
  }
): Promise<void> {
  if (database.getType() !== 'postgres') throw new Error(AWS_FRESH_ADMIN_GRANTS_ENGINE_UNSUPPORTED);
  const manifest = input.manifest;
  const granted = input.granted;
  const params: unknown[] = [];
  const columns: string[] = [];
  const held: boolean[] = [];
  const add = (sql: string, values: unknown[], expected: boolean) => {
    columns.push(`${sql} AS c${columns.length}`);
    params.push(...values);
    held.push(expected);
  };
  const table = (name: string, privilege: string, expected: boolean) =>
    add(
      'has_table_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT))',
      [`public.${name}`, privilege],
      expected
    );
  for (const check of granted) {
    if (check.column === undefined) table(check.table, check.privilege, true);
    else
      add(
        'has_column_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT))',
        [`public.${check.table}`, check.column, check.privilege],
        true
      );
  }
  for (const auditTable of input.forbidAuditDestructionTables ?? []) {
    for (const privilege of ['DELETE', 'TRUNCATE', 'UPDATE'] as const) {
      table(auditTable, privilege, false);
    }
  }
  const whole = (name: string, privilege: string) =>
    granted.some(
      (item) => item.table === name && item.privilege === privilege && item.column === undefined
    );
  for (const name of manifest.tables) {
    table(name, 'TRUNCATE', false);
    for (const privilege of ['INSERT', 'DELETE'] as const)
      if (!whole(name, privilege)) table(name, privilege, false);
    // No INSERT of any unlisted column when whole-table INSERT is not granted.
    if (!whole(name, 'INSERT')) {
      const allowedInsert = granted
        .filter((item) => item.table === name && item.privilege === 'INSERT' && item.column)
        .map((item) => item.column as string);
      if (allowedInsert.length === 0)
        add(
          "has_any_column_privilege(current_user, CAST(? AS TEXT), 'INSERT')",
          [`public.${name}`],
          false
        );
      else
        add(
          `EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = CAST(? AS TEXT) AND column_name NOT IN (${allowedInsert
            .map(() => 'CAST(? AS TEXT)')
            .join(
              ', '
            )}) AND has_column_privilege(current_user, CAST(? AS TEXT), CAST(column_name AS TEXT), 'INSERT'))`,
          [name, ...allowedInsert, `public.${name}`],
          false
        );
    }
    const allowed = granted
      .filter((item) => item.table === name && item.privilege === 'UPDATE' && item.column)
      .map((item) => item.column as string);
    if (allowed.length === 0)
      add(
        "has_any_column_privilege(current_user, CAST(? AS TEXT), 'UPDATE')",
        [`public.${name}`],
        false
      );
    else
      add(
        `EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = CAST(? AS TEXT) AND column_name NOT IN (${allowed
          .map(() => 'CAST(? AS TEXT)')
          .join(
            ', '
          )}) AND has_column_privilege(current_user, CAST(? AS TEXT), CAST(column_name AS TEXT), 'UPDATE'))`,
        [name, ...allowed, `public.${name}`],
        false
      );
  }
  const known = [...manifest.tables, ...manifest.views];
  add(
    `EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm') AND c.relname NOT IN (${known
      .map(() => 'CAST(? AS TEXT)')
      .join(
        ', '
      )}) AND (has_table_privilege(current_user, c.oid, 'INSERT') OR has_table_privilege(current_user, c.oid, 'UPDATE') OR has_table_privilege(current_user, c.oid, 'DELETE') OR has_table_privilege(current_user, c.oid, 'TRUNCATE') OR has_any_column_privilege(current_user, c.oid, 'INSERT') OR has_any_column_privilege(current_user, c.oid, 'UPDATE')))`,
    known,
    false
  );
  const readable = input.readable;
  add(
    `EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm') AND c.relname NOT IN (${readable
      .map(() => 'CAST(? AS TEXT)')
      .join(
        ', '
      )}) AND (has_table_privilege(current_user, c.oid, 'SELECT') OR has_any_column_privilege(current_user, c.oid, 'SELECT')))`,
    [...readable],
    false
  );
  add(
    'EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = current_user)',
    [],
    false
  );
  add(
    'EXISTS(SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))',
    [],
    false
  );
  add(
    "EXISTS(SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_roles r ON r.oid = t.relowner WHERE n.nspname = 'public' AND r.rolname = current_user)",
    [],
    false
  );
  add(
    "EXISTS(SELECT 1 FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public' AND r.rolname = current_user)",
    [],
    false
  );
  add(
    'EXISTS(SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE d.datname = current_database() AND r.rolname = current_user)',
    [],
    false
  );
  add("has_schema_privilege(current_user, CAST(? AS TEXT), 'CREATE')", ['public'], false);
  const row = await database.queryOne<Record<string, unknown>>(
    `SELECT ${columns.join(', ')}`,
    params
  );
  if (!row || held.some((expected, index) => (row[`c${index}`] === true) !== expected))
    throw new Error(input.notReady);
}

export interface CreateAwsFreshAdminRuntimeInput {
  config: AwsAdminApiConfig;
  environmentName: string;
  state: AwsAdminChallengeKeyStore;
  rateLimit: RateLimitStore;
  auth: AuthRuntimePorts;
  audit: AuditRuntimePorts;
  lookupReadKeys: readonly LookupBlindIndexKey[];
  /** The restricted Admin runtime role's URL (deployment secret adminDatabaseUrl). */
  adminDatabaseUrl: string;
  /** The SELECT-only Core and PII reader roles' URLs; never the owner URLs. */
  adminCoreDatabaseUrl: string;
  adminPiiDatabaseUrl: string;
  /**
   * The Core writer role's URL (deployment secret adminCoreWriterDatabaseUrl): connected in place of
   * the Core reader under `m3_directory`, which refuses to compose without it; never otherwise.
   */
  adminCoreWriterDatabaseUrl?: string;
  /**
   * The Lookup writer role's URL (deployment secret adminLookupWriterDatabaseUrl): connected under
   * `m4_clients` only, which refuses to compose without it.
   */
  adminLookupWriterDatabaseUrl?: string;
  /**
   * The PII writer role's URL (deployment secret adminPiiWriterDatabaseUrl): connected in place of
   * the PII reader by a profile that writes the PII database, which refuses to compose without it;
   * never otherwise.
   */
  adminPiiWriterDatabaseUrl?: string;
  /**
   * The keyring of deleted accounts' email fingerprints (deployment secret tombstoneHmacKeyring),
   * given with the PII writer only, for the user deletions of a profile that writes the PII
   * database.
   */
  tombstoneHmacKeyring?: string;
  /**
   * The Control database's SELECT-only runtime role URL (deployment secret controlDatabaseUrl),
   * where the environment has that family; never its owner URL.
   */
  controlDatabaseUrl?: string;
  loggingCursorHmacSecret: string;
  /** The deployment secret's admin audit log store, where the environment has one. */
  adminAuditLogStore?: AwsAdminAuditLogStore;
  /** The tenant's issuer origin (the manifest's `oidc` block), where the environment has one. */
  issuerOrigin?: string;
  /** The login UI's origin (the manifest's `oidc` block), where the environment has one. */
  loginUiOrigin?: string;
  /** Required under `m6_tenants`: KMS data keys and token family id for new tenant provisioning. */
  tenantProvisioning?: CreateAwsFreshAdminEnvInput['tenantProvisioning'];
  /** See CreateAwsFreshAdminEnvInput. */
  externalIdpRelay?: EgressRelayInvoker;
  /** Optional outbound notification delivery port (disabled by default; Amazon SES when enabled). */
  notificationDeliveryPort?: NotificationDeliveryPort;
  emailFrom?: string;
  emailFromName?: string;
  otpHmacSecret?: string;
  /** Optional S3 Iceberg cold log archive configuration (`AUTHRIM_AWS_LOG_ARCHIVE_BUCKET`). */
  logArchive?: AwsLogArchiveConfig;
  /** The state database's AWS runtime schema check (assertAwsRuntimeSchemaReady). */
  assertStateReady(this: void): Promise<void>;
  /** Test seam; production uses the bounded int8-as-number adapter. */
  createDatabase?: AwsAdminDatabaseFactory;
  /**
   * Test seam for the grant check of a writing composition; production (and the PostgreSQL test)
   * uses assertAwsFreshAdminGrantsReady. A test over SQLite, which has no privilege catalogue,
   * must pass its own: the real check refuses any engine but PostgreSQL.
   */
  assertAdminGrantsReady?: (
    admin: DatabaseAdapter,
    profile: RuntimeDatabaseProfile
  ) => Promise<void>;
  /**
   * Test seam for the Core writer's grant check under `m3_directory`; production (and the
   * PostgreSQL test) uses assertAwsFreshCoreWriterGrantsReady, which refuses any other engine.
   */
  assertCoreWriterGrantsReady?: (core: DatabaseAdapter, level: AdminWriterLevel) => Promise<void>;
  /**
   * Test seam for the Lookup writer's grant check under `m4_clients`; production (and the
   * PostgreSQL test) uses assertAwsFreshLookupWriterGrantsReady, which refuses any other engine.
   */
  assertLookupWriterGrantsReady?: (
    lookup: DatabaseAdapter,
    level: Exclude<AdminWriterLevel, 'directory'>
  ) => Promise<void>;
  /**
   * Test seam for the PII writer's grant check under a profile that writes the PII database;
   * production (and the PostgreSQL test) uses assertAwsFreshPiiWriterGrantsReady.
   */
  assertPiiWriterGrantsReady?: (pii: DatabaseAdapter) => Promise<void>;
}

/** The same lazy runtime as a restored tenant's, composed without a tenant. */
export function createAwsFreshAdminRuntime(
  input: CreateAwsFreshAdminRuntimeInput
): AwsAdminRuntime {
  let databases: AwsAdminDatabases | undefined;
  const runtime: AwsAdminRuntime = createLazyAwsAdminRuntime({
    config: input.config,
    rateLimit: input.rateLimit,
    adminDatabaseUrl: input.adminDatabaseUrl,
    adminCoreDatabaseUrl: input.adminCoreDatabaseUrl,
    adminPiiDatabaseUrl: input.adminPiiDatabaseUrl,
    ...(input.adminCoreWriterDatabaseUrl !== undefined
      ? { adminCoreWriterDatabaseUrl: input.adminCoreWriterDatabaseUrl }
      : {}),
    ...(input.adminLookupWriterDatabaseUrl !== undefined
      ? { adminLookupWriterDatabaseUrl: input.adminLookupWriterDatabaseUrl }
      : {}),
    ...(input.adminPiiWriterDatabaseUrl !== undefined
      ? { adminPiiWriterDatabaseUrl: input.adminPiiWriterDatabaseUrl }
      : {}),
    ...(input.controlDatabaseUrl !== undefined
      ? { controlDatabaseUrl: input.controlDatabaseUrl }
      : {}),
    ...(input.createDatabase ? { createDatabase: input.createDatabase } : {}),
    async assertReady() {
      runtime.env();
      if (!databases) throw new Error('aws_admin_runtime_closed');
      const ready = [assertAwsFreshAdminDatabasesReady(databases), input.assertStateReady()];
      // A writing composition also needs the Admin role's grants for its route profile, exactly.
      if (awsAdminApiComposesWrites(input.config))
        ready.push(
          (input.assertAdminGrantsReady ?? assertAwsFreshAdminGrantsReady)(
            databases.admin,
            awsFreshAdminWritingGrantProfile(input.config)
          )
        );
      // A profile that writes the Core database also needs the Core writer's grants for its
      // level, exactly.
      if (AWS_ADMIN_API_PROFILE_WRITES_CORE[input.config.profile])
        ready.push(
          (input.assertCoreWriterGrantsReady ?? assertAwsFreshCoreWriterGrantsReady)(
            databases.core,
            awsFreshAdminWriterLevel(input.config)
          )
        );
      // A profile that writes the Lookup database also needs the Lookup writer's grants, exactly.
      if (AWS_ADMIN_API_PROFILE_WRITES_LOOKUP[input.config.profile]) {
        if (!databases.lookup) throw new Error('aws_admin_api_lookup_database_required');
        const level = awsFreshAdminWriterLevel(input.config);
        if (level === 'directory') throw new Error(AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY);
        ready.push(
          (input.assertLookupWriterGrantsReady ?? assertAwsFreshLookupWriterGrantsReady)(
            databases.lookup,
            level
          )
        );
      }
      // A profile that writes the PII database also needs the PII writer's grants, exactly.
      if (AWS_ADMIN_API_PROFILE_WRITES_PII[input.config.profile])
        ready.push(
          (input.assertPiiWriterGrantsReady ?? assertAwsFreshPiiWriterGrantsReady)(databases.pii)
        );
      await Promise.all(ready);
    },
    compose(config, opened) {
      const env = createAwsFreshAdminEnv(envInput(config, opened));
      databases = opened;
      return env;
    },
    composeAccountDirectory: (config, opened, env) =>
      createAwsFreshAccountDirectoryEnv(envInput(config, opened), env),
  });
  function envInput(
    config: AwsAdminApiConfig,
    opened: AwsAdminDatabases
  ): CreateAwsFreshAdminEnvInput {
    return {
      config,
      environmentName: input.environmentName,
      databases: opened,
      state: input.state,
      auth: input.auth,
      audit: input.audit,
      lookupReadKeys: input.lookupReadKeys,
      loggingCursorHmacSecret: input.loggingCursorHmacSecret,
      ...(input.adminAuditLogStore ? { auditStore: input.adminAuditLogStore } : {}),
      ...(input.issuerOrigin !== undefined ? { issuerOrigin: input.issuerOrigin } : {}),
      ...(input.loginUiOrigin !== undefined ? { loginUiOrigin: input.loginUiOrigin } : {}),
      ...(input.config.profile === 'm6_tenants' && input.tenantProvisioning
        ? { tenantProvisioning: input.tenantProvisioning }
        : {}),
      ...(input.externalIdpRelay ? { externalIdpRelay: input.externalIdpRelay } : {}),
      ...(input.notificationDeliveryPort !== undefined
        ? { notificationDeliveryPort: input.notificationDeliveryPort }
        : {}),
      ...(input.emailFrom !== undefined ? { emailFrom: input.emailFrom } : {}),
      ...(input.emailFromName !== undefined ? { emailFromName: input.emailFromName } : {}),
      ...(input.otpHmacSecret !== undefined ? { otpHmacSecret: input.otpHmacSecret } : {}),
      ...(input.logArchive ? { logArchive: input.logArchive } : {}),
      // Given to the profile that writes users only (its composition refuses it otherwise).
      ...(AWS_ADMIN_API_PROFILE_WRITES_PII[config.profile] && input.tombstoneHmacKeyring
        ? { tombstoneHmacKeyring: input.tombstoneHmacKeyring }
        : {}),
    };
  }
  return runtime;
}
