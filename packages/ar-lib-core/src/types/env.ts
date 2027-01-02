// Import DO classes for type-safe RPC bindings
import type { KeyManager } from '../durable-objects/KeyManager';
import type { AdminWebAuthnChallengeStore } from '../utils/admin-webauthn-challenge-store';
import type { VersionManager } from '../durable-objects/VersionManager';
import type { SessionStore } from '../durable-objects/SessionStore';
import type { SessionRevocationStore } from '../durable-objects/SessionRevocationStore';
import type { SessionClientStore } from '../durable-objects/SessionClientStore';
import type { AuthorizationCodeStore } from '../durable-objects/AuthorizationCodeStore';
import type { RefreshTokenRotator } from '../durable-objects/RefreshTokenRotator';
import type { RateLimiterCounter } from '../durable-objects/RateLimiterCounter';
import type { PARRequestStore } from '../durable-objects/PARRequestStore';
import type { ChallengeStore } from '../durable-objects/ChallengeStore';
import type { SAMLAggregateMetadataStore } from '../durable-objects/SAMLAggregateMetadataStore';
import type { LitePolicyStore } from '../durable-objects/LitePolicyStore';
import type { LiteTxnStore } from '../durable-objects/LiteTxnStore';
import type { JWK } from 'jose';
import type { LogIcebergSettingsEnv } from '../services/log-iceberg-config';
import type { SAMLRuntimePorts } from './saml-runtime-ports';
import type { AuthRuntimePorts } from './auth-runtime-ports';
import type { RuntimeDataPorts } from './runtime-data-ports';
import type { AuditRuntimePorts } from './audit-runtime-ports';
import type { EventRuntimePorts } from './event-runtime-ports';
import type { VcRuntimePorts } from './vc-runtime-ports';
import type { KeyRuntimePorts } from './key-runtime-ports';
import type {
  AccountEventTargetResolver,
  AccountStoreResolver,
  LookupHmacKeyProvider,
} from './account-stores';
import type {
  AdminCredentialEligibilityServiceBinding,
  VCIssuerServiceBinding,
} from './vc-service';
import type { ControlServiceBinding } from '../services/control-plane/control-plane-contracts';
import type { AccountDirectoryServiceBinding } from '../services/lookup-directory/publication';
import type { LookupAliasDirectoryPort } from '../services/lookup-directory/tenant-alias-directory';
import type {
  AuthAccountProvisioningServiceBinding,
  ExternalIdpAccountProvisioningServiceBinding,
} from '../services/account-provisioning';
import type { SettingScope } from '../utils/settings-manager';
import type { DatabaseAdapter } from '../db/adapter';
import type {
  FencedOutsideWrite,
  OutsideWriteFence,
  SettingsWriteFence,
} from '../services/settings-write-fence';
import type { ExternalIdpAdminServiceBinding } from '../services/external-idp-token-revocation';

export interface KeyManagerPublicServiceBinding {
  getAllPublicKeys(tenantId: string): Promise<JWK[]>;
}

export interface EmailServiceBinding {
  send(message: {
    to: string | string[];
    from: string | { email: string; name: string };
    subject: string;
    html?: string;
    text?: string;
    cc?: string | string[];
    bcc?: string | string[];
    replyTo?: string | { email: string; name: string };
    headers?: Record<string, string>;
  }): Promise<{ messageId?: string }>;
}

export type ImmediateNotificationDeliveryResult = 'delivered' | 'pending' | 'permanent_failure';

export interface ImmediateNotificationDeliveryInput {
  tenantId: string;
  intentId: string;
  outboxId: string;
  pluginInstallationId: string;
  bindingRef: string;
}

export interface HumanVerificationHookInput {
  tenantId: string;
  pluginInstallationId: string;
  requestId: string;
  action: 'login' | 'signup' | 'reauth';
  responseToken: string;
  remoteIp?: string;
}

export interface PolicyDecisionHookInput {
  tenantId: string;
  pluginInstallationId: string;
  requestId: string;
  subjectId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  attributes: Record<string, string | number | boolean>;
}

export interface FlowHookInput {
  tenantId: string;
  pluginInstallationId: string;
  requestId: string;
  flowId: string;
  hookName: string;
  accountId?: string;
  stateVersion: number;
}

export interface PluginRunnerDecisionResult {
  decision: 'allow' | 'deny';
  reasonCode: string;
}

export interface PluginRunnerFlowResult {
  decision: 'continue' | 'deny';
  reasonCode: string;
}

export interface ConfigureNotificationInstallationInput {
  installationId: string;
  tenantId: string;
  pluginId: string;
  backendKind: 'in_process' | 'dynamic_worker';
  scriptName?: string;
  enabled: boolean;
}

export interface ConfigureNotificationInstallationResult {
  installationId: string;
  tenantId: string;
  pluginId: string;
  state: 'enabled' | 'disabled';
  configVersion: number;
}

export interface ConfigureDynamicPluginInstallationInput {
  tenantId: string;
  pluginId: string;
  enabled: boolean;
  activationRequestId?: string;
}

export interface StageDynamicPluginActivationInput {
  tenantId: string;
  pluginId: string;
  activationRequestId: string;
}

export interface StageDynamicPluginActivationResult {
  installationId: string;
  tenantId: string;
  pluginId: string;
  activationRequestId: string;
  state: 'pending';
}

export interface DynamicPluginInstallationResult {
  installationId: string;
  tenantId: string;
  pluginId: string;
  state: 'enabled' | 'disabled';
  configVersion: number;
  pinnedVersionDigest: string | null;
}

export interface ApprovedDynamicPlugin {
  pluginId: string;
  capabilityManifestDigest: string;
  activeVersionDigest: string;
  visibility: 'tenant' | 'platform';
  capabilities: string[];
  credentials: Array<{ configKey: string; required: boolean }>;
  resources: Array<{
    logicalResourceId: string;
    binding: string;
    kind: 'd1' | 'kv_namespace' | 'r2_bucket';
    access: 'read_only' | 'read_write';
    allowExisting: boolean;
  }>;
  updatedAt: number;
}

export interface DynamicPluginInstallationStatus {
  installationId: string;
  tenantId: string;
  pluginId: string;
  state: 'absent' | 'enabled' | 'disabled' | 'blocked';
  configVersion: number;
  configuredKeys: string[];
  missingRequiredFields: string[];
  pinnedVersionDigest: string | null;
}

export interface DynamicPluginRolloutBatchInput {
  operationId: string;
  pluginId: string;
  batchSize: number;
}

export interface DynamicPluginRolloutBatchResult {
  operationId: string;
  pluginId: string;
  targetVersionDigest: string;
  state: 'running' | 'completed' | 'completed_with_errors' | 'blocked';
  cursorInstallationId: string | null;
  processedThisBatch: number;
  succeededCount: number;
  blockedCount: number;
  failedCount: number;
  hasMore: boolean;
  lastErrorCode: string | null;
}

export interface ReplaceDynamicPluginCredentialsInput {
  operationId: string;
  tenantId: string;
  pluginId: string;
  expectedConfigVersion: number;
  credentials: Record<string, string>;
}

export interface PortableDynamicPluginResource {
  logicalResourceId: string;
  binding: string;
  kind: 'd1' | 'kv_namespace' | 'r2_bucket';
  access: 'read_only' | 'read_write';
}

export interface PortableDynamicPluginConfiguration {
  tenantId: string;
  sourceInstallationId: string;
  pluginId: string;
  versionDigest: string;
  contractVersion: 1;
  enabled: boolean;
  credentials: Record<string, string>;
  resources: PortableDynamicPluginResource[];
  mutationScopes: string[];
}

export interface RestoreDynamicPluginBackupInput {
  operationId: string;
  configuration: PortableDynamicPluginConfiguration;
}

export interface RestoreDynamicPluginBackupResult {
  installationId: string;
  state: 'enabled' | 'disabled';
  configVersion: number;
}

export interface PluginCredentialInput {
  configKey: string;
  destinationHost: string;
  injectionKind: 'header' | 'bearer' | 'json_field' | 'form_field';
  injectionName: string;
  value: string;
}

export interface ConfigureHumanVerificationInstallationInput {
  operationId: string;
  installationId: string;
  tenantId: string;
  pluginId: string;
  enabled: boolean;
  config?: {
    siteKey: string;
    secretKey: string;
    expectedHostname?: string;
    widgetMode?: 'managed' | 'checkbox' | 'invisible' | 'score';
    scoreThreshold?: number;
  };
}

export interface ConfigureHumanVerificationInstallationResult {
  installationId: string;
  tenantId: string;
  pluginId: string;
  state: 'enabled' | 'disabled';
  configVersion: number;
}

export interface ReplacePluginCredentialsInput {
  operationId: string;
  tenantId: string;
  installationId: string;
  expectedConfigVersion: number;
  credentials: PluginCredentialInput[];
}

export interface ReplacePluginCredentialsResult {
  operationId: string;
  installationId: string;
  configVersion: number;
  credentialCount: number;
}

export interface ReplaceNotificationProviderOrderInput {
  operationId: string;
  tenantId: string;
  channel: 'email' | 'sms' | 'push';
  expectedConfigVersion: number;
  installationIds: string[];
}

export interface ResolveNotificationProviderOrderInput {
  tenantId: string;
  channel: 'email' | 'sms' | 'push';
}

export interface NotificationProviderOrder {
  tenantId: string;
  channel: 'email' | 'sms' | 'push';
  configVersion: number;
  state: 'enabled' | 'disabled';
  installationIds: string[];
}

export interface ResolveAccountEventInstallationsInput {
  tenantId: string;
  eventType: 'account.created';
}

export interface AccountEventInstallation {
  installationId: string;
  capability: 'hook.account.lifecycle';
}

/** A tenant's gate for external (dynamic worker) plugin code in ar-plugin-runner. */
export interface TenantExternalGate {
  tenantId: string;
  allowed: boolean;
  /** Grows by one for each change of `allowed`; 0 when the tenant has no row (closed). */
  generation: number;
}

export interface PluginRunnerServiceBinding {
  runHumanVerification(input: HumanVerificationHookInput): Promise<PluginRunnerDecisionResult>;
  runPolicyDecision(input: PolicyDecisionHookInput): Promise<PluginRunnerDecisionResult>;
  runFlowHook(input: FlowHookInput): Promise<PluginRunnerFlowResult>;
  deliverNotification(
    input: ImmediateNotificationDeliveryInput
  ): Promise<ImmediateNotificationDeliveryResult>;
  configureNotificationInstallation(
    input: ConfigureNotificationInstallationInput
  ): Promise<ConfigureNotificationInstallationResult>;
  configureHumanVerificationInstallation(
    input: ConfigureHumanVerificationInstallationInput
  ): Promise<ConfigureHumanVerificationInstallationResult>;
  configureDynamicPluginInstallation(
    input: ConfigureDynamicPluginInstallationInput
  ): Promise<DynamicPluginInstallationResult>;
  stageDynamicPluginActivation(
    input: StageDynamicPluginActivationInput
  ): Promise<StageDynamicPluginActivationResult>;
  rolloutDynamicPluginInstallation(
    input: ConfigureDynamicPluginInstallationInput
  ): Promise<DynamicPluginInstallationResult>;
  rolloutDynamicPluginBatch(
    input: DynamicPluginRolloutBatchInput
  ): Promise<DynamicPluginRolloutBatchResult>;
  listApprovedDynamicPlugins(): Promise<ApprovedDynamicPlugin[]>;
  getDynamicPluginInstallationStatus(input: {
    tenantId: string;
    pluginId: string;
  }): Promise<DynamicPluginInstallationStatus>;
  replaceDynamicPluginCredentials(
    input: ReplaceDynamicPluginCredentialsInput
  ): Promise<ReplacePluginCredentialsResult>;
  exportDynamicPluginBackup(input: {
    tenantId: string;
    pluginId: string;
  }): Promise<PortableDynamicPluginConfiguration | null>;
  restoreDynamicPluginBackup(
    input: RestoreDynamicPluginBackupInput
  ): Promise<RestoreDynamicPluginBackupResult>;
  verifyDynamicPluginBackup(input: {
    configuration: PortableDynamicPluginConfiguration;
  }): Promise<boolean>;
  replacePluginCredentials(
    input: ReplacePluginCredentialsInput
  ): Promise<ReplacePluginCredentialsResult>;
  replaceNotificationProviderOrder(
    input: ReplaceNotificationProviderOrderInput
  ): Promise<NotificationProviderOrder>;
  resolveNotificationProviderOrder(
    input: ResolveNotificationProviderOrderInput
  ): Promise<NotificationProviderOrder>;
  encryptNotificationPayload(input: {
    context: {
      environmentId: string;
      tenantId: string;
      intentId: string;
      notificationKind: string;
      payloadVersion: 1;
    };
    payload: unknown;
  }): Promise<{
    activeKeyId: string;
    envelope: string;
  }>;
  resolveAccountEventInstallations(
    input: ResolveAccountEventInstallationsInput
  ): Promise<AccountEventInstallation[]>;
  /**
   * The runner-side enforcement point of the tenant's `plugin.enabled`: no external installation
   * of the tenant is resolved for execution unless its gate is open (no row means closed).
   */
  setTenantExternalGate(input: {
    tenantId: string;
    allowed: boolean;
    /**
     * Required to open, and never with a close: the generation the opener read before it read the
     * saved setting. A gate written since (any close advances it) refuses the open.
     */
    ifGeneration?: number;
  }): Promise<TenantExternalGate>;
  getTenantExternalGate(input: { tenantId: string }): Promise<TenantExternalGate>;
  /**
   * Tenants whose gate may not match their setting, by tenant id after `after`: those with an open
   * gate, and those with an enabled external installation but no open gate.
   */
  listTenantExternalGateCandidates(input: {
    limit?: number;
    after?: string | null;
  }): Promise<TenantExternalGate[]>;
}

/**
 * Cloudflare Workers Environment Bindings
 *
 * Durable Object bindings use generic type parameters for RPC type safety.
 * Example: DurableObjectNamespace<SessionStore> enables stub.getSessionRpc()
 *
 * ## Environment Variable Naming Conventions
 *
 * ### Time-related variables:
 * - Token/Auth: `*_EXPIRY` (OAuth/OIDC RFC compliant, unit: seconds)
 * - Cache: `*_CACHE_TTL` (industry standard, unit: seconds)
 * - Timeout: `*_TIMEOUT_MS` (operation timeout, unit: milliseconds)
 * - Window: `*_WINDOW_SECONDS` (time window, unit explicit)
 *
 * ### Feature flags:
 * - All flags use `ENABLE_*` prefix (e.g., ENABLE_RATE_LIMIT)
 * - Value: "true" to enable, "false" or omit to disable
 *
 * ### Prefixes:
 * - None: Core settings (ISSUER_URL, BASE_DOMAIN)
 * - AUTHRIM_: Authrim-specific (sharding, config)
 * - SCIM_: SCIM settings
 * - RBAC_: RBAC settings
 * - API_: API settings
 * - PII_: PII encryption settings
 */
/** Deletes the configuration a client owns (its client-scoped settings), before the client. */
export interface ClientOwnedConfigurationPort {
  deleteClientConfiguration(tenantId: string, clientId: string): Promise<void>;
}

/** One settings document as a save would leave it. */
export interface AdminSettingsSaveCandidate {
  category: string;
  scope: SettingScope;
  /**
   * Reads the scope's document and answers it as the save would leave it. Asked by the guard, so
   * that everything the decision rests on is read after its fence.
   */
  document(this: void): Promise<Readonly<Record<string, unknown>>>;
}

/**
 * Whether a Core database write the fence names is decided: committed, or never to be. Given by the
 * caller of a guard, the side that makes such writes, and asked with the guard's own connection.
 */
export type AdminOutsideWriteDecided = (
  write: FencedOutsideWrite,
  core: DatabaseAdapter
) => Promise<boolean>;

/**
 * Asked by the Settings API before it writes anything, with every document the save would leave
 * (more than one where they are saved together). Answers:
 *
 * - `refusal`: the code of what would stop a tenant's sign-in, or of why that could not be told;
 * - `commitWith`: the save may go ahead, but only together with this fence, in its own batch:
 *   another judged save that commits first moves the fence, and this one must then save nothing;
 * - `conflict`: a judged change of the Core database (AdminSignInChangeGuard) is still being made,
 *   so nothing can be judged yet: answered as a conflict, to be tried again;
 * - null: nothing to judge, or a `dryRun` (which saves nothing) that would not be refused.
 */
export type AdminSettingsSaveGuard = (
  candidates: readonly AdminSettingsSaveCandidate[],
  options?: { dryRun?: boolean; writeDecided?: AdminOutsideWriteDecided }
) => Promise<{ refusal: string } | { conflict: true } | { commitWith: SettingsWriteFence } | null>;

type AdminSignInRowValues = Readonly<Record<string, string | number | null>>;

/**
 * The tables whose rows decide whether a tenant's sign-in can be served: of the Core database, and
 * of the Admin database those that say which attribute mapping is in use (`field_mapping_*`).
 */
export type AdminSignInTable =
  | 'field_mapping_sets'
  | 'field_mapping_versions'
  | 'flow_assignments'
  | 'flows'
  | 'flow_versions'
  | 'screens'
  | 'oauth_clients'
  | 'web_origin_registry';

/**
 * One change a write makes to one of these tables, in the values the columns store: a row added, or the
 * rows whose columns equal `where` (null: IS NULL) set or deleted.
 */
export type AdminSignInRowChange = { readonly table: AdminSignInTable } & (
  | { readonly insert: AdminSignInRowValues }
  | { readonly where: AdminSignInRowValues; readonly set: AdminSignInRowValues }
  | { readonly where: AdminSignInRowValues; readonly delete: true }
);

/**
 * Asked by the Admin API before a write that may touch what a tenant signs in with, with the
 * changes it would make, in order. `tenantId` is the owner of the rows; a mapping the platform owns
 * (`PLATFORM_MAPPING_TENANT_ID`) is judged for every tenant. Answers as AdminSettingsSaveGuard does,
 * except that the fence of a write of the Core database must commit with the write's audit intent,
 * naming it (`statementsNaming`), before the write itself is made; a write of the Admin database
 * has the fence's `statements` in its own batch. It does for a change that can only bring a sign-in
 * back, too, which is not judged; null: the changes touch nothing a sign-in is judged by.
 */
export type AdminSignInChangeGuard = (input: {
  tenantId: string;
  changes: readonly AdminSignInRowChange[];
  writeDecided: AdminOutsideWriteDecided;
}) => Promise<{ refusal: string } | { conflict: true } | { commitWith: OutsideWriteFence } | null>;

/**
 * Resolves a tenant's canonical issuer origin for the Admin API's read-only tenant info display
 * (`GET /api/admin/tenants/:id/info`) when `ISSUER_URL` and `BASE_DOMAIN` are deliberately omitted
 * from the admin runtime environment.
 */
export interface TenantInfoIssuerPort {
  issuerOriginOf(tenantId: string): string | undefined;
  loginOriginOf?(tenantId: string): string | undefined;
  /**
   * Whether this deployment serves the login UI page at `path` (a URL pathname), so the info read
   * offers no address that answers 404. Absent: every login UI page is served.
   */
  servesLoginUiPath?(path: string): boolean;
  /**
   * Whether the tenant's issuer address answers at `path` (a URL pathname; one ending in `/` asks
   * for the paths below it). The info read leaves out an endpoint it does not answer. Absent:
   * every endpoint is served.
   */
  servesPath?(tenantId: string, path: string): boolean | Promise<boolean>;
}

/**
 * Cloud-portable notification delivery port (for example Amazon SES on AWS) used by
 * `produceNotificationDelivery` / `isNotificationDeliveryAvailable` when the Cloudflare
 * `PLUGIN_RUNNER` service binding and encrypted outbox intents are not composed.
 */
export interface NotificationDeliveryPort {
  isAvailable(
    owner: { owner: 'tenant'; tenantId: string } | { owner: 'platform' }
  ): Promise<boolean>;
  deliver(input: {
    owner: { owner: 'tenant'; tenantId: string } | { owner: 'platform' };
    intentId: string;
    outboxId: string;
    notificationKind: string;
    idempotencyKey: string;
    expiresAt: number;
    accountId?: string;
    abortSignal?: AbortSignal;
    payload: {
      channel: 'email' | 'sms' | 'push';
      to: string;
      from?: string;
      replyTo?: string;
      cc?: string[];
      bcc?: string[];
      subject?: string;
      body: string;
      templateId?: string;
      templateVars?: Record<string, unknown>;
      locale?: string;
      metadata?: Record<string, unknown>;
    };
  }): Promise<{ delivery: ImmediateNotificationDeliveryResult; messageId?: string }>;
}

export interface TenantRuntimeProvisionerPort {
  /** Isolation policies supported by this deployment's storage backend (defaults to both). */
  readonly supportedIsolationPolicies?: readonly ('shared_pool' | 'tenant_exclusive')[];
  /**
   * Told once the tenant's row exists (`provisioning`), before any of its settings are written. A
   * failure fails the provisioning step, which is tried again; it may be told more than once.
   */
  tenantRowCreated?(input: {
    tenantId: string;
    adminAdapter: import('../db/adapter').DatabaseAdapter;
  }): Promise<void>;
  seedTenantRuntime(input: {
    tenantId: string;
    coreAdapter: import('../db/adapter').DatabaseAdapter;
    adminAdapter: import('../db/adapter').DatabaseAdapter;
    hasSelectedLoginFlow: boolean;
    nowMs: number;
    shouldYield?: () => boolean;
    resumeFromSubstep?: number;
    substepBase?: number;
  }): Promise<void>;
  /** Told just before the tenant's row becomes `active`; a failure leaves it `provisioning`. */
  activateTenantRuntime?(input: {
    tenantId: string;
    coreAdapter: import('../db/adapter').DatabaseAdapter;
    adminAdapter: import('../db/adapter').DatabaseAdapter;
    nowMs: number;
  }): Promise<void>;
  readAppliedSchemaVersion?(input: {
    bindingRef: string;
    source: import('../db').DatabaseSource;
  }): Promise<{ provider: 'd1' | 'postgres'; schemaVersion: number }>;
}

export interface Env extends LogIcebergSettingsEnv {
  LOG_ARCHIVE?: R2Bucket;
  LOG_ARCHIVE_STREAM?: import('cloudflare:pipelines').Pipeline;
  LOG_ARCHIVE_CATALOG_READ_TOKEN?: string;
  LOG_ARCHIVE_CATALOG_WRITE_TOKEN?: string;
  /** R2 SQL read token for the log screens (only when the archive query engine is r2_sql). */
  LOG_ARCHIVE_R2_SQL_READ_TOKEN?: string;
  /** R2 SQL read token for the cold bucket; when absent the hot bucket's token is tried instead. */
  LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN?: string;
  /** Separate cold archive (ar-management only); see log-archive-cold-compaction.ts. */
  LOG_ARCHIVE_COLD?: R2Bucket;
  LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN?: string;
  AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID?: string;
  AUTHRIM_LOG_ARCHIVE_COLD_BUCKET?: string;
  AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI?: string;
  AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE?: string;
  AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE?: string;
  AUTHRIM_LOG_ARCHIVE_COLD_TABLE?: string;
  AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID?: string;
  AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT?: string;
  /** `on` lets the maintenance copy closed days from the hot to the cold log archive (default off). */
  AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER?: string;
  /** Seconds per minute for the archive snapshot clean-up (5-40; the setting overrides it). */
  AUTHRIM_LOG_ARCHIVE_SNAPSHOT_MAINTENANCE_SECONDS?: string;
  /** `on` makes the admin log screens read days the cold transfer completed from the cold archive (default off). */
  AUTHRIM_LOG_ARCHIVE_COLD_READ?: string;
  /** Hours a replaced cold snapshot is kept before the reaper expires it (default 24, 1 to 2160). */
  AUTHRIM_LOG_ARCHIVE_COLD_SNAPSHOT_RETENTION_HOURS?: string;
  LOG_ARCHIVE_CONTENT_HMAC_KEY?: string;
  /** Private log-only master history; never expose in config or API responses. */
  LOG_ARCHIVE_ROOT_KEYRING?: string;
  LOG_ARCHIVE_WRITER?: import('../services/log-iceberg-runtime').LogArchiveWriteServiceBinding;
  /** Optional deployment-owned database routing. Cloudflare continues using its registry. */
  RUNTIME_DATA_PORTS?: RuntimeDataPorts;
  AUDIT_RUNTIME_PORTS?: AuditRuntimePorts;
  EVENT_RUNTIME_PORTS?: EventRuntimePorts;
  /** Optional narrow SAML IdP state/key ports for non-Worker runtimes. */
  SAML_RUNTIME_PORTS?: SAMLRuntimePorts;
  /** Optional tenant-scoped sign-in state ports for non-Worker runtimes. */
  AUTH_RUNTIME_PORTS?: AuthRuntimePorts;
  /** The OIDC protocol surface a runtime mounts; absent on Cloudflare (everything mounted). */
  OIDC_PROTOCOL_SURFACE?: import('./oidc-protocol-surface').OidcProtocolSurface;
  /** Optional HAIP / administrator-credential ports for non-Worker runtimes (absent on Cloudflare). */
  VC_RUNTIME_PORTS?: VcRuntimePorts;
  /** Optional tenant key and secret reads for non-Worker runtimes (absent on Cloudflare). */
  KEY_RUNTIME_PORTS?: KeyRuntimePorts;
  /** Optional maker of a tenant's mapping hash key for non-Worker runtimes (absent on Cloudflare). */
  MAPPING_HASH_KEY_PROVISIONER?: import('./key-runtime-ports').MappingHashKeyProvisioner;
  /** Optional reader of a tenant's email domain hash secret for non-Worker runtimes (absent on Cloudflare). */
  EMAIL_DOMAIN_HASH_SECRETS?: import('./key-runtime-ports').EmailDomainHashSecrets;
  /** Optional signing key status and rotation for runtimes without KEY_MANAGER (absent on Cloudflare). */
  SIGNING_KEY_ADMIN?: import('./key-runtime-ports').SigningKeyAdminPort;
  /** Optional identity mapping reads for runtimes without DB_ADMIN (absent on Cloudflare). */
  IDENTITY_MAPPING_READ_PORTS?: import('./identity-mapping-ports').IdentityMappingReadPorts;
  /** Optional mapping failure counting for runtimes without DB_ADMIN (absent on Cloudflare). */
  IDENTITY_MAPPING_REVIEW_WRITE_PORTS?: import('./identity-mapping-ports').IdentityMappingReviewWritePorts;
  /** Optional named profile reads for runtimes without DB_ADMIN (absent on Cloudflare). */
  NAMED_PROFILE_READ_PORTS?: import('./identity-mapping-ports').NamedProfileReadPorts;
  /** Optional account store resolution for non-Worker runtimes (absent on Cloudflare). */
  ACCOUNT_STORES?: AccountStoreResolver;
  /** Optional Lookup HMAC key provider for non-Worker runtimes (absent on Cloudflare). */
  LOOKUP_HMAC_KEYS?: LookupHmacKeyProvider;
  /** Optional account lifecycle event targets without a plugin runner (absent on Cloudflare). */
  ACCOUNT_EVENT_TARGETS?: AccountEventTargetResolver;
  /** Optional tenant runtime provisioner for non-Worker runtimes (absent on Cloudflare). */
  TENANT_RUNTIME_PROVISIONER?: TenantRuntimeProvisionerPort;
  /** Setup-generated binding identity metadata; not a user-configurable backup option. */
  AUTHRIM_FIXED_DATABASE_IDS?: string;
  // D1 Databases
  DB: D1Database; // Fixed platform metadata, profile registry, and non-PII audit store; never a tenant identity route
  PLATFORM_NOTIFICATION_DB?: D1Database; // Platform-owned notification intent store; never a tenant route
  DB_PII: D1Database; // Fixed PII audit and anonymization store; never a tenant identity route
  DB_ADMIN: D1Database; // Admin DB (admin_users, admin_roles, admin_sessions, admin_audit_log, admin_ip_allowlist)
  LOOKUP_DB?: D1Database; // Account and tenant discovery directory owned by ar-management
  LOGGING_INDEX_DB?: D1Database; // Optional tenant-local hot chunk index DB binding

  // R2 Buckets
  PUBLIC_ASSETS?: R2Bucket; // Public Login UI assets and tenant-scoped user avatars
  DIAGNOSTIC_LOGS?: R2Bucket; // Diagnostic logs for debugging and OIDF conformance testing
  AUDIT_ARCHIVE?: R2Bucket; // Canonical R2 archive for audit/admin audit/runtime log chunks and DLQ backup
  IMPORT_ARTIFACTS?: R2Bucket; // Dedicated import input artifacts
  EXPORT_ARTIFACTS?: R2Bucket; // Generated export/output artifacts
  SENSITIVE_DETAILS?: R2Bucket; // Encrypted sensitive detail payloads (admin audit, webhook payloads, etc.)

  // KV Namespaces
  STATE_STORE: KVNamespace;
  NONCE_STORE: KVNamespace;
  CLIENTS_CACHE: KVNamespace; // Client metadata cache (Read-Through from D1, 1 hour TTL)
  USER_CACHE?: KVNamespace; // User metadata cache (Read-Through from D1, 1 hour TTL, with invalidation hook)
  CONSENT_CACHE?: KVNamespace; // Consent status cache (Read-Through from D1, 24 hour TTL)
  INITIAL_ACCESS_TOKENS?: KVNamespace; // For Dynamic Client Registration (RFC 7591)
  AUTHRIM_CONFIG?: KVNamespace; // Dynamic configuration (shard count, feature flags, etc.)
  TENANT_RUNTIME_REGISTRY?: KVNamespace; // Tenant DB runtime snapshots and lightweight generation keys

  // KV Namespaces for Phase 5
  JWKS_CACHE?: KVNamespace; // JWKs cache (from KeyManager DO)
  MAGIC_LINKS?: KVNamespace; // Magic Link tokens (TTL: 15 min)
  KV?: KVNamespace; // General purpose KV for session tokens and other data
  SETTINGS?: KVNamespace; // System settings storage
  REBAC_CACHE?: KVNamespace; // RBAC claims cache (Read-Through from D1, 5 min TTL)

  // Durable Objects with RPC type support
  KEY_MANAGER: DurableObjectNamespace<KeyManager>;
  SESSION_STORE: DurableObjectNamespace<SessionStore>;
  SESSION_REVOCATION_STORE: DurableObjectNamespace<SessionRevocationStore>;
  SESSION_CLIENT_STORE?: DurableObjectNamespace<SessionClientStore>;
  AUTH_CODE_STORE: DurableObjectNamespace<AuthorizationCodeStore>;
  REFRESH_TOKEN_ROTATOR: DurableObjectNamespace<RefreshTokenRotator>;
  CHALLENGE_STORE: DurableObjectNamespace<ChallengeStore>;
  RATE_LIMITER: DurableObjectNamespace<RateLimiterCounter>; // #6: Atomic rate limiting
  USER_CODE_RATE_LIMITER: DurableObjectNamespace; // Device flow user code rate limiting
  /** Per-tenant lite Login UI policy (LitePolicyStore). Absent: no tenant can be in lite mode. */
  LITE_POLICY_STORE?: DurableObjectNamespace<LitePolicyStore>;
  /** The lite Login UI's transactions (LiteTxnStore, one instance per tenant and browser). */
  LITE_TXN_STORE?: DurableObjectNamespace<LiteTxnStore>;
  PAR_REQUEST_STORE: DurableObjectNamespace<PARRequestStore>; // #11: PAR request_uri single-use
  DPOP_JTI_STORE: DurableObjectNamespace; // #12: DPoP JTI replay protection
  TOKEN_REVOCATION_STORE: DurableObjectNamespace; // Token revocation list
  DEVICE_CODE_STORE: DurableObjectNamespace; // RFC 8628: Device Authorization Grant
  CIBA_REQUEST_STORE: DurableObjectNamespace; // OpenID Connect CIBA Flow
  DEVICE_SECRET_ROUTE_STORE?: DurableObjectNamespace; // Native SSO secret-hash routing hints
  VERSION_MANAGER: DurableObjectNamespace<VersionManager>; // Worker bundle version management
  SAML_REQUEST_STORE: DurableObjectNamespace; // SAML 2.0 request/artifact store
  SAML_AGGREGATE_METADATA_STORE?: DurableObjectNamespace<SAMLAggregateMetadataStore>; // SAML aggregate metadata previews and batch imports
  PERMISSION_CHANGE_HUB?: DurableObjectNamespace; // Phase 8.3: Real-time permission change notifications
  FLOW_STATE_STORE?: DurableObjectNamespace; // Track C: Flow Engine state management
  DIRECTORY_CONNECTOR_RELAY?: DurableObjectNamespace; // Wordwarden outbound connector relay

  // Service Bindings (Worker-to-Worker communication)
  KEY_MANAGER_PUBLIC?: KeyManagerPublicServiceBinding; // Public-key-only KeyManager RPC facade
  EXTERNAL_IDP?: Fetcher; // External IdP worker (ar-bridge) for social login and enterprise IdP (public routes only)
  /**
   * ar-bridge's admin API, reached only through the named ExternalIdpAdminEntrypoint (props-authenticated).
   * ar-bridge's public fetch refuses /api/admin/*, so the management step-up gate cannot be bypassed.
   * Its one RPC revokes a user's upstream tokens before a PII-only deletion erases them.
   */
  EXTERNAL_IDP_ADMIN?: ExternalIdpAdminServiceBinding;
  CONTROL?: ControlServiceBinding; // Narrow Control Worker RPC facade for ar-management
  ACCOUNT_DIRECTORY?: AccountDirectoryServiceBinding; // Named ar-management directory coordinator RPC
  GUEST_UPGRADE_READINESS?: {
    read(tenantId: string): Promise<{ tenantId: string; email: boolean }>;
  };
  ACCOUNT_PROVISIONER?: AuthAccountProvisioningServiceBinding; // Narrow ar-auth account-creation RPC
  SAML_ACCOUNT_PROVISIONER?: AuthAccountProvisioningServiceBinding &
    Pick<ExternalIdpAccountProvisioningServiceBinding, 'publishExternalIdpRoute'>;
  EXTERNAL_IDP_ACCOUNT_PROVISIONER?: ExternalIdpAccountProvisioningServiceBinding;
  /** How external IdP sign-in reaches providers; absent on Cloudflare (the global `fetch`). */
  EXTERNAL_IDP_HTTP_PORT?: import('./external-idp-http').ExternalIdpHttpPort;
  /** Commits a provider change with its audit record; absent on Cloudflare. */
  EXTERNAL_PROVIDER_WRITE_PORT?: import('./external-provider-admin').ExternalProviderWritePort;
  /** Provider administration in this process; absent on Cloudflare, where the bridge is bound. */
  EXTERNAL_IDP_ADMIN_LOCAL?: import('./external-provider-admin').ExternalIdpAdminLocalPort;
  PLUGIN_RUNNER?: PluginRunnerServiceBinding; // Narrow Plugin Runner RPC facade
  VC_ISSUER?: VCIssuerServiceBinding; // Least-privilege credential-offer creation facade
  ADMIN_CREDENTIAL_ELIGIBILITY?: AdminCredentialEligibilityServiceBinding; // ar-vc → ar-management issuance-time admin eligibility re-check
  VC_PROFILE_CONTRACT_HMAC_SECRET?: string;
  VC_ATTRIBUTE_ELEVATION_AUDIENCE?: string;
  EMAIL?: EmailServiceBinding; // Cloudflare Email Service send_email binding

  // ============================================================
  // Environment Variables - Token/Auth Expiry (unit: seconds)
  // ============================================================
  ISSUER_URL: string;
  SAML_ENTITY_ID_STYLE?: string; // metadata_url (default) or role_url for generated local SAML entityID values
  SAML_INTERACTIVE_LOGIN_URL_POLICY?: string; // tenant_host (default) or ui_base_url for SAML interactive login redirects
  SAML_METADATA_SIGNING?: string; // "enabled"/"true"/"1" to sign generated IdP/SP metadata XML
  SAML_AGGREGATE_METADATA_SIGNATURE_POLICY?: string; // strict, warn, or disabled (default: strict in production, warn otherwise)
  ALLOWED_ORIGINS?: string; // Comma-separated list of allowed origins (CORS + WebAuthn RP ID)
  ACCESS_TOKEN_EXPIRY: string; // Access token lifetime in seconds (default: 3600)
  AUTH_CODE_EXPIRY: string; // Authorization code lifetime in seconds (default: 60, OAuth 2.0 BCP)
  HANDOFF_ARTIFACT_TTL_SECONDS?: string; // Handoff artifact lifetime in seconds (default: 60, clamped 30-300)
  STATE_EXPIRY: string; // OAuth state parameter lifetime in seconds (default: 300)
  NONCE_EXPIRY: string; // OIDC nonce lifetime in seconds (default: 300)
  REFRESH_TOKEN_EXPIRY: string; // Refresh token lifetime in seconds (default: 7776000 = 90 days)
  AUTH_CODE_CLEANUP_INTERVAL?: string; // Auth code cleanup interval in seconds (default: 30)
  AUTHRIM_R2_MAINTENANCE_CRON_ENABLED?: string; // setup-owned proof that the 6-hour maintenance trigger is deployed

  // ============================================================
  // Feature Flags (ENABLE_* prefix)
  // ============================================================

  // Core OAuth/OIDC Features
  ENABLE_REFRESH_TOKEN_ROTATION?: string; // "false" to disable token rotation (for load testing only!)
  HTTPS_REDIRECT_ONLY?: string; // security.https_redirect_only: "false" allows a web app's http loopback (development)
  ALLOW_LOCALHOST?: string; // "true" or "1" to allow localhost origins in handoff verify (development only)
  ENABLE_STATE_REQUIRED?: string; // "true" to require state parameter (CSRF protection)
  ENABLE_USERINFO_REQUIRE_OPENID_SCOPE?: string; // "false" to allow UserInfo without openid scope (OAuth 2.0 compatibility)
  ENABLE_OPEN_REGISTRATION?: string; // "true" to allow registration without Initial Access Token
  ENABLE_CONFORMANCE_MODE?: string; // "true" to enable conformance-test-only behaviour (never in production)
  OAUTH_SSO_ENABLED?: string; // "true" to enable SSO (session sharing) at tenant level (default: "false")
  OAUTH_PROMPT_CREATE_ENABLED?: string; // exactly "true" to act on prompt=create (sign-up page first) and list it in discovery (default: off)
  CLIENT_SSO_ENABLED?: string; // "true" to enable SSO (session sharing) at client level (default: "false")
  ENABLE_IFRAME_OIDC_AUTH?: string; // "true" to allow iframe-based OIDC auth after tenant/client origin opt-in

  // API & Versioning
  ENABLE_API_VERSIONING?: string; // "false" to disable API versioning middleware (default: enabled)
  API_DEFAULT_VERSION?: string; // Default API version when not specified (YYYY-MM-DD format, default: "2024-12-01")
  API_CURRENT_STABLE_VERSION?: string; // Current stable version (YYYY-MM-DD format, default: "2024-12-01")
  API_SUPPORTED_VERSIONS?: string; // Comma-separated list of supported versions (YYYY-MM-DD format)
  API_UNKNOWN_VERSION_MODE?: string; // "fallback" | "warn" | "reject" - how to handle unknown versions (default: "fallback")
  ENABLE_DEPRECATION_HEADERS?: string; // "false" to disable deprecation headers (default: enabled)
  ENABLE_SDK_COMPATIBILITY_CHECK?: string; // "true" to enable SDK compatibility checking

  // Rate Limiting
  RATE_LIMIT_PROFILE?: string; // "loadTest" to use 10000 req/min instead of default limits
  ENABLE_RATE_LIMIT?: string; // "false" to completely disable rate limiting (default: enabled)

  // SCIM Authentication Rate Limiting (RFC 7644)
  SCIM_AUTH_MAX_FAILED_ATTEMPTS?: string; // Max failures before lockout (default: 5)
  SCIM_AUTH_WINDOW_SECONDS?: string; // Time window for counting failures (default: 300)
  SCIM_AUTH_LOCKOUT_SECONDS?: string; // Lockout duration after exceeding limit (default: 900)
  SCIM_AUTH_FAILURE_DELAY_MS?: string; // Base delay on failure in ms (default: 200)
  ENABLE_SCIM_AUTH_RATE_LIMIT?: string; // "false" to disable rate limiting (default: enabled)

  // Test Endpoints
  ENABLE_TEST_ENDPOINTS?: string; // "true" to enable /api/admin/test/* endpoints (default: disabled for security)

  // Advanced OAuth Features
  ENABLE_HTTPS_REQUEST_URI?: string; // "true" to enable external HTTPS request_uri (SSRF risk, disabled by default)
  FAPI_ALLOW_PUBLIC_CLIENTS?: string; // "false" to refuse public clients in FAPI mode (default: allowed)
  HTTPS_REQUEST_URI_ALLOWED_DOMAINS?: string; // Comma-separated list of allowed domains
  HTTPS_REQUEST_URI_TIMEOUT_MS?: string; // Fetch timeout in milliseconds (default: 5000)
  HTTPS_REQUEST_URI_MAX_SIZE_BYTES?: string; // Maximum response body size in bytes (default: 102400 = 100KB)

  ENABLE_TOKEN_EXCHANGE?: string; // "true" to enable RFC 8693 Token Exchange
  TOKEN_EXCHANGE_ALLOWED_TYPES?: string; // Comma-separated: access_token, jwt, id_token (default: access_token)
  TOKEN_EXCHANGE_MAX_RESOURCE_PARAMS?: string; // Max resource parameters (default: 10)
  TOKEN_EXCHANGE_MAX_AUDIENCE_PARAMS?: string; // Max audience parameters (default: 10)

  ENABLE_CLIENT_CREDENTIALS?: string; // "true" to enable RFC 6749 Section 4.4 Client Credentials Grant
  ENABLE_RAR?: string; // "true" to enable RFC 9396 Rich Authorization Requests
  ENABLE_LOGIN_RUNTIME_FLOW?: string; // "true" to enable new LoginUI runtime Flow interactions
  FLOW_RUNTIME_HMAC_SECRET?: string; // HMAC secret for Flow runtime contract signatures

  // AI Ephemeral Auth Features
  ENABLE_AI_SCOPES?: string; // "true" to enable ai:* scope namespace (ai:read, ai:write, ai:execute, ai:admin)
  ENABLE_AI_EPHEMERAL_AUTH?: string; // "true" to enable AI Ephemeral Auth tenant profile

  // SD-JWT and Custom Claims
  ENABLE_SD_JWT?: string; // "true" to enable RFC 9901 SD-JWT ID tokens
  ENABLE_POLICY_EMBEDDING?: string; // "true" to enable policy evaluation and permission embedding
  ENABLE_CUSTOM_CLAIMS?: string; // "true" to enable custom claim rules
  ENABLE_ID_LEVEL_PERMISSIONS?: string; // "true" to enable ID-level resource permissions
  USER_ID_FORMAT?: string; // "nanoid" or "uuid" for generated end-user IDs

  // External IdP Integration
  ENABLE_IDENTITY_STITCHING?: string; // "true" to enable automatic identity stitching
  ENABLE_IDENTITY_STITCHING_REQUIRE_VERIFIED_EMAIL?: string; // "false" to allow unverified emails (not recommended)
  RP_TOKEN_ENCRYPTION_KEY?: string; // Encryption key for external IdP tokens (32-byte hex string)
  /** Experimental source capture remains unavailable until all writers can be verified. */
  ENABLE_SAML_DR_EXPORT?: string;
  /**
   * Comma-separated lower-case hex SHA-256 fingerprints of the Authrim issuing CA certificates a
   * VC signing key's `x5c` chain may end in. Unset or empty: no chain can be attached to a key.
   */
  VC_X5C_ISSUING_CA_SHA256?: string;
  /**
   * Optional comma-separated lower-case hex SHA-256 fingerprints of dedicated 2-tier ISO/IEC
   * 18013-5 IACA root certificates used to sign mdoc DS and CWT status list leaf certificates.
   */
  VC_MDOC_IACA_SHA256?: string;
  /** Opt-in cross-provider writer authority. Partial configuration fails closed. */
  AUTHRIM_REPLICATION_WRITER?: string;
  AUTHRIM_REPLICATION_WRITER_SECRET?: string;
  SAML_DR_MUTATION_CONTROL?: Pick<
    ControlServiceBinding,
    'acquireEnvironmentBackupMutationPermit' | 'completeEnvironmentBackupMutationPermit'
  >;
  TENANT_BACKUP_WRAPPING_KEY?: string; // Dedicated 32-byte hex key for temporary backup operation secrets
  ADMIN_CREDENTIAL_ENCRYPTION_KEY?: string; // Encryption key for Admin-managed external credentials

  // PII Encryption
  ENABLE_PII_ENCRYPTION?: string; // "true" to enable PII field encryption
  PII_ENCRYPTION_KEY?: string; // 32-byte hex string (64 characters) for AES-256
  PII_ENCRYPTION_ALGORITHM?: string; // AES-256-GCM (default) or NONE
  PII_ENCRYPTION_FIELDS?: string; // Comma-separated list of fields to encrypt
  PII_ENCRYPTION_KEY_VERSION?: string; // Key version for rotation (default: 1)

  // Object Artifact Encryption
  OBJECT_ENCRYPTION_ROOT_KEY?: string; // 32-byte hex string (64 characters) for object plane envelope encryption
  OBJECT_ENCRYPTION_KEY_VERSION?: string; // Key version for object plane encryption (default: 1)
  AGENT_ELEVATION_ENCRYPTION_KEY?: string; // Dedicated 32-byte hex key for Agent elevation payloads
  AGENT_ELEVATION_KEY_VERSION?: string; // Agent elevation envelope key version (default: v1)
  LOGGING_TENANT_KEY_SALT?: string; // Optional salt while logging tenant_key is derived before registry-backed keys
  PII_CACHE_MODE?: string; // merged, encrypted_short_ttl, or no_cross_request_pii
  PII_CACHE_TTL?: string; // Encrypted PII cache TTL in seconds (default: 300)

  // Downstream Grant Service Integration
  USERINFO_PROTECTED_RESOURCE_AUDIENCE?: string; // Expected audience for protected customer profile reads
  DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_ID?: string; // Optional client_id for downstream online introspection
  DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_SECRET?: string; // Optional client_secret for downstream online introspection

  // Token Introspection
  ENABLE_INTROSPECTION_STRICT_VALIDATION?: string; // "true" to enable strict audience/client_id validation
  INTROSPECTION_EXPECTED_AUDIENCE?: string; // Expected audience value (null = use ISSUER_URL)

  // Multi-tenant Configuration
  // Multi-tenant mode is always enabled when BASE_DOMAIN is set.
  // Each environment runs as a separate Workers instance with its own BASE_DOMAIN.
  BASE_DOMAIN?: string; // Base domain for multi-tenant mode (e.g., "authrim.com", "example.com")
  DEFAULT_TENANT_ID?: string; // Default tenant ID (default: "default")
  PRIMARY_TENANT_ID?: string; // Tenant ID for naked domain access (e.g., example.com → tenantA)
  NAKED_DOMAIN_AS_ISSUER?: string; // "true" to use naked domain as issuer (e.g., https://example.com instead of https://tenant.example.com)
  AUTHRIM_TRUST_FORWARDED_HOST?: string; // "true" when this Worker is reachable only behind ar-router service bindings

  // Check API (Phase 8.3)
  ENABLE_CHECK_API?: string; // "true" to enable Check API endpoints
  ENABLE_CHECK_API_DEBUG?: string; // "true" to include debug info in responses
  ENABLE_CHECK_API_WEBSOCKET?: string; // "true" to enable WebSocket Push
  ENABLE_CHECK_API_AUDIT?: string; // "true" to enable audit logging (default: enabled)

  // Runtime Profile Registry / Defaults
  PROFILE_REGISTRY_BACKEND?: string; // "kv" | "database"
  DEFAULT_AUDIT_PROFILE_ID?: string; // Environment default audit profile pointer
  DEFAULT_RESIDENCY_PROFILE_ID?: string; // Environment default residency profile pointer
  AUTHRIM_REGISTERED_SCHEMA_REFS?: string; // JSON list of setup-managed binding/connection release-stream registrations

  // Mock Authentication
  ENABLE_MOCK_AUTH?: string; // "true" to enable mock authentication (NEVER in production!)

  // ID-JAG (draft-ietf-oauth-identity-assertion-authz-grant)
  ENABLE_ID_JAG?: string; // "true" to enable ID-JAG token type in Token Exchange
  ID_JAG_ALLOWED_ISSUERS?: string; // Comma-separated list of trusted IdP issuers
  ID_JAG_MAX_TOKEN_LIFETIME?: string; // Maximum token lifetime in seconds (default: 3600)

  // NIST SP 800-63-4 Assurance Levels
  ENABLE_NIST_ASSURANCE_LEVELS?: string; // "true" to enable explicit AAL/FAL/IAL tracking
  DEFAULT_AAL?: string; // Default Authentication Assurance Level (AAL1-3)
  DEFAULT_FAL?: string; // Default Federation Assurance Level (FAL1-3)
  DEFAULT_IAL?: string; // Default Identity Assurance Level (IAL1-3)
  // Deleted accounts (settings account-lifecycle.deletion.*; KV takes precedence)
  TOMBSTONE_HMAC_KEYRING?: string; // Secret: deleted emails' fingerprint keys (JSON keyring)
  /** Secret (ar-auth): the lite Login UI's proof-of-work keys (JSON keyring, 32-byte keys). */
  HUMAN_VERIFICATION_POW_HMAC_KEYRING?: string;
  /** Secret (ar-vc, ar-management): the end-user identity credential's claims digest keys (JSON keyring). */
  VC_CLAIMS_DIGEST_HMAC_KEYRING?: string;
  INVESTIGATION_SUBJECT_HMAC_KEYRING?: string; // Secret: failed sign-in attempts' subject hash keys (JSON keyring)
  ACCOUNT_TOMBSTONE_RETENTION_DAYS?: string; // Days a deletion record is kept (1-3650, default 90)
  ACCOUNT_TOMBSTONE_BLOCK_REREGISTRATION?: string; // 'true' blocks sign-up with a deleted address

  // ============================================================
  // Sharding Configuration (AUTHRIM_* prefix)
  // ============================================================
  AUTHRIM_CODE_SHARDS?: string; // Number of auth code DO shards (default: 4)
  AUTHRIM_SESSION_SHARDS?: string; // Number of session DO shards (default: 4)
  AUTHRIM_CHALLENGE_SHARDS?: string; // Number of challenge DO shards (default: 4)
  AUTHRIM_REVOCATION_SHARDS?: string; // Number of token revocation DO shards (default: 4)

  // Region-aware sharding settings (Priority: KV -> env -> defaults)
  REGION_SHARD_TOTAL_SHARDS?: string; // Total number of shards (default: 4)
  REGION_SHARD_GENERATION?: string; // Current generation for migration (default: 1)
  REGION_SHARD_ENAM_PERCENT?: string; // North America East percentage (default: 25)
  REGION_SHARD_WEUR_PERCENT?: string; // Western Europe percentage (default: 25)
  REGION_SHARD_APAC_PERCENT?: string; // Asia-Pacific region percentage (default: 25)
  REGION_SHARD_WNAM_PERCENT?: string; // North America West percentage (default: 25)
  REGION_SHARD_GROUPS_JSON?: string; // Colocation groups as JSON (optional)

  // ============================================================
  // Cache TTL Configuration (unit: seconds)
  // ============================================================
  MAX_CODES_PER_USER?: string; // Max authorization codes per user (default: 100)
  USER_CACHE_TTL?: string; // User cache TTL in seconds (default: 3600 = 1 hour)
  CONSENT_CACHE_TTL?: string; // Consent cache TTL in seconds (default: 86400 = 24 hours)
  CONFIG_CACHE_TTL?: string; // Config in-memory cache TTL in seconds (default: 180 = 3 minutes)
  SETTINGS_CACHE_TTL?: string; // Settings/config in-memory cache TTL in seconds (default: 300 = 5 minutes)
  AUTHENTICATION_METHODS_CACHE_TTL?: string; // Browser/client TTL for public authentication methods (default: 60)
  AUTHENTICATION_METHODS_EDGE_CACHE_TTL?: string; // Edge Cache API TTL for public authentication methods (default: 86400)
  AUTHENTICATION_METHODS_ROUTER_CACHE_TTL?: string; // Router Cache API TTL for public authentication methods (default: edge TTL)
  ROUTER_FORM_BODY_MAX_BYTES?: string; // Router: max form body bytes buffered to reject access_token fields (default: 262144, range 4096-1048576)

  // Unified Identity Mapping runtime cutover guard
  ENABLE_CANONICAL_IDENTITY_RUNTIME?: string; // "true" to read SCIM user runtime projection from canonical identity tables

  // ============================================================
  // RBAC Configuration
  // ============================================================
  RBAC_ID_TOKEN_CLAIMS?: string; // Default: "roles,groups,permissions,user_type", "none" to skip
  RBAC_ACCESS_TOKEN_CLAIMS?: string; // Default: "roles,groups", "none" to skip
  RBAC_CACHE_TTL?: string; // Cache TTL in seconds (default: 600)
  RBAC_CACHE_VERSION?: string; // Cache version for invalidation (default: 1)

  // RBAC Consent Screen Configuration
  ENABLE_RBAC_CONSENT_ACTING_AS?: string; // "true" to enable acting-as (delegation) feature
  ENABLE_RBAC_CONSENT_SHOW_ROLES?: string; // "true" to display user's roles on consent screen

  // Token Bloat Protection (Phase 8.2)
  MAX_EMBEDDED_PERMISSIONS?: string; // Max type-level permissions (default: 50)
  MAX_RESOURCE_PERMISSIONS?: string; // Max ID-level permissions (default: 100)
  MAX_CUSTOM_CLAIMS?: string; // Max custom claims (default: 20)

  // ============================================================
  // Secrets (cryptographic keys)
  // ============================================================
  PRIVATE_KEY_PEM?: string;
  PUBLIC_JWK_JSON?: string; // Public JWK as JSON string
  KEY_ID?: string;
  PAIRWISE_SALT?: string; // Pairwise subject identifier salt (OIDC Core 8.1)
  OTP_HMAC_SECRET?: string; // Email OTP HMAC secret for code hashing
  KEY_MANAGER_SECRET?: string; // Legacy HTTP compatibility only; new deployments use the DO RPC binding
  LOGGING_CURSOR_HMAC_SECRET?: string; // HMAC secret for opaque logging Admin API cursors
  LOOKUP_HMAC_KEY_SLOT_A?: string; // Dedicated Lookup blind-index HMAC key slot A
  LOOKUP_HMAC_KEY_SLOT_B?: string; // Dedicated Lookup blind-index HMAC key slot B
  LOOKUP_HMAC_ACTIVE_SLOT?: string; // Active Lookup blind-index key slot (A or B)
  LOOKUP_HMAC_ACTIVE_GENERATION?: string; // Positive integer generation for the active slot
  PLUGIN_ENCRYPTION_KEY?: string; // Dedicated encryption key for plugin configuration secrets
  NOTIFICATION_PAYLOAD_ENCRYPTION_PUBLIC_JWKS?: string; // Public-only RSA-OAEP keys for notification intents
  NOTIFICATION_PAYLOAD_ENCRYPTION_ACTIVE_KID?: string; // Current notification payload encryption key id
  NOTIFICATION_INTENT_HMAC_KEY?: string; // Notification intent idempotency fingerprint key
  PLUGIN_ENCRYPTION_SALT?: string; // Optional salt override for plugin configuration secret encryption
  VERSION_MANAGER_SECRET?: string; // Legacy HTTP compatibility only; new deployments use the DO RPC binding
  TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWK?: string; // Ed25519 public JWK for runtime snapshot verification
  TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS?: string; // JWKS with current/previous runtime snapshot verification keys
  TENANT_RUNTIME_REGISTRY_PREVIOUS_VERIFYING_PUBLIC_JWK?: string; // Optional previous public JWK during key rotation
  EMAIL_DOMAIN_HASH_SECRET?: string; // HMAC secret for email domain blind index
  CLOUDFLARE_API_TOKEN?: string; // Cloudflare Custom Hostnames automation token
  CLOUDFLARE_D1_API_TOKEN?: string; // Optional Cloudflare D1 read/provisioning token
  CLOUDFLARE_WORKERS_API_TOKEN?: string; // Optional Workers Scripts read/edit token for generated binding deployment
  CLOUDFLARE_ACCOUNT_ID?: string; // Cloudflare account ID for account-scoped APIs
  CF_ACCOUNT_ID?: string; // Legacy/setup-compatible Cloudflare account ID alias

  // ============================================================
  // Email Configuration
  // ============================================================
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  EMAIL_FROM_NAME?: string;
  NOTIFICATION_DELIVERY_PORT?: NotificationDeliveryPort;

  // ============================================================
  // URL Configuration
  // ============================================================
  DEFAULT_REDIRECT_URL?: string; // Default redirect URL for magic link verification
  UI_URL?: string; // URL of the Login UI deployment (e.g., https://login.example.com)
  /**
   * `read_only`: this deployment's Admin API answers reads and refuses changes (a copy kept for
   * disaster recovery). Unset or `read_write`: changes are allowed. Any other value is taken as
   * `read_only`. Read from the deployment's environment only, never from the settings store.
   */
  /**
   * A runtime's own short-lived store for Admin WebAuthn challenges. Unset on Cloudflare, where
   * they are kept in AUTHRIM_CONFIG.
   */
  ADMIN_WEBAUTHN_CHALLENGE_STORE?: AdminWebAuthnChallengeStore;
  ADMIN_API_MODE?: string;
  /**
   * Deployment composition only (never KV; set per request by the AWS Admin API ingress at
   * `m5_users`): exactly `aws_m5_users` refuses an admin user update that changes the e-mail
   * address or whose tenant has an active custom claim schema (ar-management
   * aws-admin-user-update-restrictions.ts). Unset (Cloudflare): no such refusal. Any other value
   * refuses every admin user update.
   */
  ADMIN_USER_UPDATE_RESTRICTIONS?: string;
  /**
   * Deployment composition only (never KV; set by the AWS runtime's admin Env for the profiles
   * that save settings): exactly `refuse_changes` refuses a settings save that would change a
   * human verification setting, whose providers live in the plugin subsystem that deployment does
   * not have (ar-management aws-admin-human-verification-restrictions.ts). Unset (Cloudflare): no
   * such refusal. Any other value fails every save of the authentication methods.
   */
  ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS?: string;
  /**
   * Deployment composition only (set by the AWS runtime's admin Env for the profiles that save
   * settings): asked before a settings save, refuses one that would stop a tenant's sign-in
   * (AdminSettingsSaveGuard). Unset (Cloudflare): no such refusal.
   */
  ADMIN_SETTINGS_SAVE_GUARD?: AdminSettingsSaveGuard;
  /**
   * Deployment composition only (set beside ADMIN_SETTINGS_SAVE_GUARD, whose fence it shares):
   * asked before a write of a service flow, its assignment, a screen, an app or an attribute
   * mapping, refuses one that would stop a tenant's sign-in (AdminSignInChangeGuard). Unset (Cloudflare): no such refusal.
   */
  ADMIN_SIGN_IN_CHANGE_GUARD?: AdminSignInChangeGuard;
  /**
   * Deployment composition only (never KV; set per request by the AWS Admin API ingress): the
   * moment (epoch milliseconds) by which work a request starts in the background must hand over.
   * A host that waits for that work inside the request's own time limit sets it, so tenant
   * provisioning started by a request saves its position and leaves the rest to the scheduled
   * task. Unset (Cloudflare): no bound from the request.
   */
  REQUEST_BACKGROUND_DEADLINE_MS?: number;
  /**
   * Deployment composition only (never KV; set per request by an ingress that serves a subset of
   * the Admin API): the routes it serves, as `METHOD /path` entries and, for paths with
   * parameters, RegExp sources. The Admin console reads it so as not to send requests the ingress
   * would refuse; it grants nothing. While set, approval requests other than two-person approval
   * are not decided or cancelled. Unset where the whole API is served.
   */
  ADMIN_API_SURFACE?: {
    exact: readonly string[];
    patterns: ReadonlyArray<{ methods: readonly string[]; path: string }>;
  };
  /**
   * Deployment composition only (never KV): exactly `enabled` lets a read-only Admin API also take
   * the three setup-token enrolment requests (see middleware/admin-api-read-only.ts).
   */
  ADMIN_API_READ_ONLY_SETUP_ENROLMENT?: string;
  /**
   * Deployment composition only (never KV): exactly `enabled` commits a Settings API change and
   * its admin audit record (encrypted record and receipt, scheduled log store mode) in one
   * database batch, or neither; no post-save audit is written for it. Unset (Cloudflare): the
   * audit is written after the save, as before. Any other value refuses every settings change.
   * Set by the AWS runtime's admin Env.
   */
  ADMIN_SETTINGS_AUDIT_CO_COMMIT?: string;
  /**
   * Deployment composition only (never KV): exactly `enabled` records a tenant or client write of
   * the Admin API (tenant update, client update, client secret rotation) as an intent committed in
   * the Admin database before the Core change, a marker committed with the Core change and an
   * outcome after it (ar-management admin-directory-audited-mutation.ts). Unset (Cloudflare): the
   * audit is written after the change, as before. Any other value refuses those writes. Set by the
   * AWS runtime's admin Env for its `m3_directory` route profile only.
   */
  ADMIN_DIRECTORY_AUDIT_CO_COMMIT?: string;
  /**
   * Deployment composition only: the tenant alias directory the Admin API writes discovery aliases
   * through (ar-lib-core lookup-directory/tenant-alias-directory.ts). Absent (Cloudflare): the
   * binding-routed directory (the signed shard registry and its Lookup bindings), as before.
   */
  LOOKUP_ALIAS_DIRECTORY?: LookupAliasDirectoryPort;
  /**
   * Deployment composition only: where a client's own configuration is deleted with the client
   * (Admin API client delete). Absent (Cloudflare): the `SETTINGS` and `AUTHRIM_CONFIG` KV keys of
   * the client, as before.
   */
  CLIENT_OWNED_CONFIGURATION?: ClientOwnedConfigurationPort;
  /**
   * Deployment composition only: a tenant's canonical issuer origin for the Admin API's tenant
   * info read (`GET /api/admin/tenants/:id/info`), where the admin runtime deliberately leaves
   * `ISSUER_URL` and `BASE_DOMAIN` unset so administrator WebAuthn origin checks stay scoped to
   * `ADMIN_UI_URL` alone. Absent (Cloudflare, or a restored tenant with `ISSUER_URL`): derived
   * from `ISSUER_URL` / `BASE_DOMAIN`, as before.
   */
  TENANT_INFO_ISSUER?: TenantInfoIssuerPort;
  ADMIN_UI_URL?: string; // URL of the Admin UI deployment (e.g., https://admin.example.com)
  ADMIN_WEBAUTHN_ALLOWED_ORIGINS?: string; // Optional extra Admin WebAuthn origins
  LOGIN_UI_ENABLED?: string; // "true" when Login UI is deployed/enabled for this environment
  // Where browser Login UI flows execute: 'issuer' keeps the stable tenant issuer origin.
  // When unset, legacy deployments infer issuer hosting from BASE_DOMAIN.
  LOGIN_UI_EXECUTION_HOST_MODE?: 'issuer' | 'dedicated';
  TRUSTED_JWT_ISSUERS?: string; // Comma-separated list of trusted issuers for JWT Bearer flow
  TRUSTED_DOMAINS?: string; // Comma-separated trusted client domains

  // ============================================================
  // Cookie Security Configuration
  // ============================================================
  // SameSite attribute for cookies. Auto-detected if not set:
  // - Same origin (ISSUER_URL == UI_URL) -> 'Lax' (more secure)
  // - Cross origin -> 'None' (required for cross-origin)
  COOKIE_SAME_SITE?: string; // 'Strict', 'Lax', or 'None' (general override)
  ADMIN_COOKIE_SAME_SITE?: string; // Override for admin session cookies
  BROWSER_STATE_COOKIE_SAME_SITE?: string; // Override for OIDC browser state cookies

  // ============================================================
  // Logging Configuration
  // ============================================================
  LOG_LEVEL?: string; // "debug", "info", "warn", "error" (default: "info")
  LOG_FORMAT?: string; // "json" (structured), "pretty" (human-readable) (default: "json")
  ENABLE_LOG_HASH_USER_ID?: string; // "true" to hash user IDs in logs for privacy
  AUTHRIM_DIAGNOSTIC_TIMING_ENABLED?: string; // "true" to allow header-gated Server-Timing diagnostics
  AUTHRIM_FLOW_RUNTIME_TIMING?: string; // Temporary: "true" to emit Flow runtime timing diagnostics

  // ============================================================
  // Environment Detection & Version Management
  // ============================================================
  ENVIRONMENT?: string; // "production", "staging", "development"
  AUTHRIM_ENVIRONMENT_NAME?: string; // Stable deployment label for public product metadata
  // Comma-separated 22-character base64url token family ids (first minted, every one refused as
  // an own assertion); generated once by setup, only ever appended to. Not a secret.
  AUTHRIM_TOKEN_FAMILY_ID?: string;
  NODE_ENV?: string; // "production", "development" (fallback for ENVIRONMENT)
  CODE_VERSION_UUID?: string; // UUID v4 identifying this deployed bundle (set by deploy script)
  DEPLOY_TIME_UTC?: string; // ISO 8601 timestamp of deployment (set by deploy script)

  // ============================================================
  // OIDC ACR Configuration
  // ============================================================
  SUPPORTED_ACR_VALUES?: string; // Comma-separated list of supported ACR values

  // ============================================================
  // Queue and Archive Bindings
  // ============================================================
  CHECK_CACHE_KV?: KVNamespace; // Cache for permission check results
  AUDIT_QUEUE?: Queue; // Cloudflare Queue for async audit log processing
  LOGGING_DELIVERY_CRITICAL_QUEUE?: Queue; // High-priority logging delivery queue
  LOGGING_DELIVERY_QUEUE?: Queue; // Default logging delivery queue
  LOGGING_DELIVERY_BULK_QUEUE?: Queue; // Bulk logging delivery queue
  LOGGING_DELIVERY_QUEUE_NAMES?: string; // Comma-separated generated queue names for routing
}
