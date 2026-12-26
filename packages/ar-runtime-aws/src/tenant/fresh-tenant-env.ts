/**
 * The tenant runtime of a new environment (tenant `default`, created with it, nothing restored):
 * its Env, its preparation phase and its readiness. The connections are one per login role
 * (tenant-connections.ts), the ports are built over them (tenant-ports.ts), and the
 * `/health/ready` answer aggregates the console's readiness with the tenant's
 * (fresh-health-readiness.ts). Nothing here opens a connection or reads anything.
 */
import type {
  AuthAccountProvisioningServiceBinding,
  Env,
  NotificationDeliveryPort,
} from '@authrim/ar-lib-core';
import {
  AWS_ACCOUNT_SELF_SERVICE_OVERLAY_KEY,
  type AwsAccountSelfServiceOverlay,
} from '@authrim/ar-management/aws-account-self-service';
import type { AuditRuntimePorts } from '@authrim/ar-lib-core/types/audit-runtime-ports';
import type { LookupBlindIndexKey } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import { createConfigKv } from '../config-kv';
import { createDisabledNotificationDeliveryPort } from '../email/ses-notification-delivery';
import type { LookupMembershipReader } from '../data-runtime';
import { createAwsEventRuntimePorts, OIDC_TENANT_EVENT_TYPE } from '../event-runtime';
import { createAwsAdminSettingsStore } from '../admin/admin-settings-store';
import type { AwsFreshIngressOptions, AwsTenantRuntime } from '../http-runtime';
import type { AwsHostLayout } from '../ingress/host-map';
import { createAwsKeyRuntimePorts } from '../keys/key-runtime-ports';
import { createKeyStateStore } from '../keys/key-state-store';
import { createKmsProbe, type KmsProbe } from '../keys/kms-probe';
import type { AbortableKeyStateDataKeyPort } from '../keys/kms-data-keys';
import { createSAMLTransientStateKV } from '../saml-runtime';
import type { AwsFreshOidcManifest } from '../startup/deployment-config';
import type { AwsStateStores } from '../storage/state-ports';
import {
  AWS_EXTERNAL_IDP_OVERLAY_KEY,
  createAwsExternalIdpListingFetcher,
  type AwsExternalIdpOverlay,
} from './external-idp';
import { createAwsFreshHealthReadiness } from './fresh-health-readiness';
import { awsOidcSurface } from './oidc-surface';
import { awsTenantSignInOriginEnv } from './sign-in-origin-env';
import { createTenantRuntimeConfigLoader } from './tenant-config-kv';
import { distinctTenantRoleConnections, type AwsTenantRoleConnections } from './tenant-connections';
import {
  TENANT_BOOTSTRAP_INCOMPLETE,
  createTenantPhaseReader,
  type TenantPhaseReader,
} from './tenant-phase';
import {
  UNAVAILABLE_KV,
  passkeyEnrolmentPublication,
  tenantAuthRuntimePorts,
  tenantDataPorts,
  tenantIdentityMappingPorts,
  unwrapOnlyDataKeys,
  type AwsTenantPortsInput,
} from './tenant-ports';
import {
  createAwsTenantReadiness,
  type AwsTenantLoginFlowCheck,
  type AwsTenantReadinessInput,
  type TenantReadiness,
} from './tenant-readiness';

export {
  ACCOUNT_PII_UNAVAILABLE,
  AWS_PASSKEY_ENROLMENT_DIRECTORY_BUDGET_MS,
  KEY_STATE_SEAL_UNAVAILABLE,
  TENANT_AUTH_STORES_UNAVAILABLE,
  TENANT_KV_UNAVAILABLE,
  unwrapOnlyDataKeys,
} from './tenant-ports';
export { createAwsFreshHealthReadiness } from './fresh-health-readiness';
export type { AwsTenantRoleConnections } from './tenant-connections';

/** Cache lifetimes and probe bounds; each has a default (see the modules named). */
export interface AwsFreshTenantRuntimeOptions {
  /** tenant-phase.ts; default 5 s. */
  phaseCacheTtlMs?: number;
  /** tenant-readiness.ts; default 5 s, failures at most 5 s. */
  readinessCacheTtlMs?: number;
  readinessFailureTtlMs?: number;
  /** keys/key-runtime-ports.ts; default 30 s. */
  keyStateCacheTtlMs?: number;
  /** config-kv.ts; default 5 s. */
  configCacheTtlMs?: number;
  /** keys/kms-probe.ts; defaults 2 s, 30 s, 5 s. */
  kmsProbeTimeoutMs?: number;
  kmsProbeSuccessTtlMs?: number;
  kmsProbeFailureTtlMs?: number;
}

export type AwsFreshTenantRuntimeManifest = Omit<AwsFreshOidcManifest, 'tenantId'> & {
  tenantId: string;
};

export interface CreateAwsFreshTenantRuntimeInput extends AwsTenantRoleConnections {
  manifest: AwsFreshTenantRuntimeManifest;
  environmentName: string;
  /**
   * Test seam; default: the live Lookup membership reader (Lookup rows over the Lookup publication
   * role, the account's route generation over the Core end-user role; PostgreSQL only).
   */
  lookupMembershipReader?: LookupMembershipReader;
  /** The tenant's own state stores (its own pool on the state database). */
  stateStores: AwsStateStores;
  audit: AuditRuntimePorts;
  /** The state database's AWS runtime schema check (assertAwsRuntimeSchemaReady). */
  assertStateReady(this: void): Promise<void>;
  lookupReadKeys: readonly LookupBlindIndexKey[];
  /** The KMS data key port of the manifest's key; only its unwrap is ever used here. */
  dataKeys: AbortableKeyStateDataKeyPort;
  flowHmacSecret: string;
  /** Verifies the login UI server's signed statements (base64url, 43-128 characters). */
  loginUiProxySecret: string;
  /** Outbound notification delivery port (disabled by default; Amazon SES when enabled). */
  notificationDeliveryPort?: NotificationDeliveryPort;
  emailFrom?: string;
  emailFromName?: string;
  otpHmacSecret?: string;
  /** In-process account provisioning adapter when the environment writes users (`m5_users` / `m6_tenants`). */
  accountProvisioner?: AuthAccountProvisioningServiceBinding;
  /** Writer-backed overlay for `/api/account/*` self-service mutations when the environment writes users. */
  selfServiceOverlay?: AwsAccountSelfServiceOverlay;
  /**
   * The Env external sign-in runs with; absent where providers cannot be reached or accounts are
   * not created. The tenant then has no external sign-in at all.
   */
  externalIdpOverlay?: AwsExternalIdpOverlay;
  /** See tenant-readiness.ts; default: the passkey-only tenant-default Flow check. */
  loginFlow?: AwsTenantLoginFlowCheck;
  /** Test seam; default: the PostgreSQL grant check (tenant/end-user-grants.ts). */
  assertGrantsReady?: AwsTenantReadinessInput['assertGrantsReady'];
  options?: AwsFreshTenantRuntimeOptions;
  now?: () => number;
}

export interface AwsFreshTenantRuntime extends AwsTenantRuntime {
  fresh: true;
  phase: TenantPhaseReader;
  readiness: TenantReadiness;
  layout: AwsHostLayout;
  /** What createAwsSamlRuntime needs to serve this tenant (layout, login UI secret, readiness). */
  freshIngress: AwsFreshIngressOptions;
}

function refuse(code: string): never {
  throw new Error(code);
}

/** What the tenant's Env is built from: the runtime's input without its ingress parts. */
export type CreateAwsFreshTenantEnvInput = Omit<
  CreateAwsFreshTenantRuntimeInput,
  'manifest' | 'loginUiProxySecret' | 'loginFlow' | 'assertGrantsReady'
> & {
  manifest: Pick<
    AwsFreshTenantRuntimeManifest,
    'tenantId' | 'issuerOrigin' | 'loginUiOrigin' | 'tokenFamilyId' | 'keyState' | 'stage'
  >;
};

const FRESH_TENANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

function validEnvInput(input: CreateAwsFreshTenantEnvInput): boolean {
  return (
    FRESH_TENANT_ID.test(input.manifest.tenantId) &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(input.environmentName) &&
    typeof input.flowHmacSecret === 'string' &&
    input.flowHmacSecret.length >= 32 &&
    input.lookupReadKeys.length >= 1 &&
    typeof input.audit?.append === 'function' &&
    typeof input.assertStateReady === 'function' &&
    distinctTenantRoleConnections(input)
  );
}

/**
 * The tenant's Env and the KMS probe of its key state, as the tenant runtime uses them (and as
 * environment maintenance checks the tenant's readiness before enabling it). Pure: opens nothing,
 * reads nothing.
 */
export function createAwsFreshTenantEnv(input: CreateAwsFreshTenantEnvInput): {
  env: Env;
  kmsProbe: KmsProbe;
} {
  if (!validEnvInput(input)) refuse('aws_fresh_tenant_input_invalid');
  const options = input.options ?? {};
  const now = input.now;
  const { manifest } = input;
  const tenantId = manifest.tenantId;
  const surface = awsOidcSurface(manifest.stage);
  const keyStore = createKeyStateStore(input.coreEndUserDb);
  const servingDataKeys = unwrapOnlyDataKeys(input.dataKeys);
  const ports: AwsTenantPortsInput = { ...input, tenantId };
  const data = tenantDataPorts(ports);
  const stores = input.stateStores;
  const env = {
    ...awsTenantSignInOriginEnv(manifest),
    FLOW_RUNTIME_HMAC_SECRET: input.flowHmacSecret,
    AUTHRIM_ENVIRONMENT_NAME: input.environmentName,
    AUTHRIM_TOKEN_FAMILY_ID: manifest.tokenFamilyId,
    RUNTIME_DATA_PORTS: data,
    AUTH_RUNTIME_PORTS: tenantAuthRuntimePorts(stores, (accountTenantId, accountId) =>
      data.resolveAccountCoreForLifecycleGate({ tenantId: accountTenantId, accountId })
    ),
    KEY_RUNTIME_PORTS: createAwsKeyRuntimePorts({
      store: keyStore,
      dataKeys: servingDataKeys,
      ...(options.keyStateCacheTtlMs !== undefined
        ? { cacheTtlMs: options.keyStateCacheTtlMs }
        : {}),
      ...(now ? { now } : {}),
      // Request object encryption keys are published only where the surface mounts the feature.
      publicSetFilter: surface.features.includes('request_object_encryption')
        ? 'none'
        : 'exclude_request_object_encryption',
    }),
    AUDIT_RUNTIME_PORTS: input.audit,
    EVENT_RUNTIME_PORTS: createAwsEventRuntimePorts({
      tenantId,
      audit: input.audit,
      typePattern: OIDC_TENANT_EVENT_TYPE,
    }),
    SETTINGS: createAwsAdminSettingsStore(input.settingsReaderDb),
    AUTHRIM_CONFIG: createConfigKv({
      binding: 'AUTHRIM_CONFIG',
      loadTenantConfig: createTenantRuntimeConfigLoader(input.settingsReaderDb),
      transient: stores.state,
      // A platform-wide key (no tenant id in it) is the environment's one tenant's: read from its
      // settings, absent unless written there, instead of refused.
      platformTenantId: tenantId,
      ...(options.configCacheTtlMs !== undefined ? { cacheTtlMs: options.configCacheTtlMs } : {}),
      ...(now ? { now } : {}),
    }),
    STATE_STORE: createSAMLTransientStateKV(stores.state),
    KV: UNAVAILABLE_KV,
    OIDC_PROTOCOL_SURFACE: surface,
    PASSKEY_ENROLMENT_PUBLICATION: passkeyEnrolmentPublication(ports, () => env),
    NOTIFICATION_DELIVERY_PORT:
      input.notificationDeliveryPort ?? createDisabledNotificationDeliveryPort(),
    ...(input.emailFrom !== undefined ? { EMAIL_FROM: input.emailFrom } : {}),
    ...(input.emailFromName !== undefined ? { EMAIL_FROM_NAME: input.emailFromName } : {}),
    ...(input.otpHmacSecret !== undefined ? { OTP_HMAC_SECRET: input.otpHmacSecret } : {}),
    ...(input.accountProvisioner !== undefined
      ? { ACCOUNT_PROVISIONER: input.accountProvisioner }
      : {}),
    ...(input.selfServiceOverlay !== undefined
      ? { [AWS_ACCOUNT_SELF_SERVICE_OVERLAY_KEY]: input.selfServiceOverlay }
      : {}),
    ...(input.externalIdpOverlay !== undefined
      ? {
          [AWS_EXTERNAL_IDP_OVERLAY_KEY]: input.externalIdpOverlay,
          EXTERNAL_IDP: createAwsExternalIdpListingFetcher(() => env, tenantId),
        }
      : {}),
    ...tenantIdentityMappingPorts(ports),
  } as unknown as Env;
  const kmsProbe = createKmsProbe({
    store: keyStore,
    dataKeys: servingDataKeys,
    ...(options.kmsProbeTimeoutMs !== undefined ? { timeoutMs: options.kmsProbeTimeoutMs } : {}),
    ...(options.kmsProbeSuccessTtlMs !== undefined
      ? { successTtlMs: options.kmsProbeSuccessTtlMs }
      : {}),
    ...(options.kmsProbeFailureTtlMs !== undefined
      ? { failureTtlMs: options.kmsProbeFailureTtlMs }
      : {}),
    ...(now ? { now } : {}),
  });
  return { env, kmsProbe };
}

/** Pure: opens nothing, reads nothing. */
export function createAwsFreshTenantRuntime(
  input: CreateAwsFreshTenantRuntimeInput
): AwsFreshTenantRuntime {
  if (!/^[A-Za-z0-9_-]{43,128}$/u.test(input.loginUiProxySecret))
    refuse('aws_fresh_tenant_input_invalid');
  const { env, kmsProbe } = createAwsFreshTenantEnv(input);
  const options = input.options ?? {};
  const now = input.now;
  const { manifest } = input;
  const tenantId = manifest.tenantId;
  const layout: AwsHostLayout = {
    issuerOrigin: manifest.issuerOrigin,
    loginUiOrigin: manifest.loginUiOrigin,
    adminUiOrigin: manifest.adminUiOrigin,
  };

  const phase = createTenantPhaseReader({
    db: input.settingsReaderDb,
    tenantId,
    ...(options.phaseCacheTtlMs !== undefined ? { cacheTtlMs: options.phaseCacheTtlMs } : {}),
    ...(now ? { now } : {}),
  });
  const readiness = createAwsTenantReadiness({
    tenantId,
    env,
    coreEndUserDb: input.coreEndUserDb,
    settingsReaderDb: input.settingsReaderDb,
    piiEndUserDb: input.piiEndUserDb,
    coreEndUserPublicationDb: input.coreEndUserPublicationDb,
    lookupEndUserPublicationDb: input.lookupEndUserPublicationDb,
    identityMappingReaderDb: input.identityMappingReaderDb,
    identityMappingReviewWriterDb: input.identityMappingReviewWriterDb,
    loginUiOrigin: manifest.loginUiOrigin,
    assertStateReady: input.assertStateReady,
    kmsProbe,
    ...(input.loginFlow ? { loginFlow: input.loginFlow } : {}),
    ...(input.assertGrantsReady ? { assertGrantsReady: input.assertGrantsReady } : {}),
    ...(options.readinessCacheTtlMs !== undefined
      ? { cacheTtlMs: options.readinessCacheTtlMs }
      : {}),
    ...(options.readinessFailureTtlMs !== undefined
      ? { failureTtlMs: options.readinessFailureTtlMs }
      : {}),
    ...(now ? { now } : {}),
  });

  const runtime: AwsFreshTenantRuntime = {
    tenantId,
    origin: manifest.issuerOrigin,
    env,
    fresh: true,
    phase,
    readiness,
    layout,
    freshIngress: {
      layout,
      loginUiProxySecret: input.loginUiProxySecret,
      readiness: createAwsFreshHealthReadiness({ phase, readiness }),
    },
    // Served only once enabled, and only while ready.
    async assertReady() {
      if ((await phase.read()) !== 'enabled') throw new Error(TENANT_BOOTSTRAP_INCOMPLETE);
      await readiness.check();
    },
  };
  return runtime;
}
