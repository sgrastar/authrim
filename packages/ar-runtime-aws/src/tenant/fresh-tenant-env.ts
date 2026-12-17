/**
 * The tenant runtime of a new environment (tenant `default`, created with it, nothing restored):
 * its Env, its preparation phase, its readiness and the `/health/ready` answer that aggregates the
 * console's readiness with the tenant's.
 *
 * Connections: the Core end-user role (reads, and the writes of consuming a passkey enrolment
 * link), the Admin settings reader and the PII end-user role (both SELECT-only), the two roles that
 * publish an enrolled passkey's Lookup route, and the state stores. Never an owner, never the Admin
 * runtime role, never an Admin API writer. Nothing here opens a connection: the adapters are given,
 * and they connect on first use.
 *
 * Not available at this stage, each refusing by name rather than answering empty: the PII audit
 * port (`account_pii_unavailable`), the persistent KV store (`tenant_kv_unavailable`) and sealing
 * new key state from the serving path (`key_state_seal_unavailable`; the serving path only ever
 * opens key state).
 */
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { AuditRuntimePorts } from '@authrim/ar-lib-core/types/audit-runtime-ports';
import type { RuntimeDataPorts } from '@authrim/ar-lib-core/types/runtime-data-ports';
import type { LookupBlindIndexKey } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import { createAuthRuntimePorts } from '../auth-runtime';
import { createConfigKv } from '../config-kv';
import {
  createAwsLiveLookupMembershipReader,
  createAwsRuntimeDataPorts,
  type LookupMembershipReader,
} from '../data-runtime';
import { createAwsEventRuntimePorts } from '../event-runtime';
import { createAwsAdminSettingsStore } from '../admin/admin-settings-store';
import {
  AWS_ACCOUNT_CORE_STORE,
  AWS_ACCOUNT_PII_STORE,
  createAwsSingleStoreAccountResolver,
} from '../admin/admin-account-stores';
import { createAwsLookupHmacKeyProvider } from '../admin/admin-lookup-keys';
import { fetchAwsAdminReadiness } from '../admin/admin-http';
import type { AwsFreshIngressOptions, AwsFreshReadiness, AwsTenantRuntime } from '../http-runtime';
import type { AwsHostLayout } from '../ingress/host-map';
import { createAwsKeyRuntimePorts } from '../keys/key-runtime-ports';
import { createKeyStateStore } from '../keys/key-state-store';
import { createKmsProbe, type KmsProbe } from '../keys/kms-probe';
import type { AbortableKeyStateDataKeyPort } from '../keys/kms-data-keys';
import { createSAMLTransientStateKV } from '../saml-runtime';
import type { AwsFreshOidcManifest } from '../startup/deployment-config';
import type { AwsStateStores } from '../storage/state-ports';
import { awsOidcSurface } from './oidc-surface';
import { createTenantRuntimeConfigLoader } from './tenant-config-kv';
import {
  TENANT_BOOTSTRAP_INCOMPLETE,
  createTenantPhaseReader,
  type TenantPhase,
  type TenantPhaseReader,
} from './tenant-phase';
import {
  createAwsTenantReadiness,
  type AwsTenantLoginFlowCheck,
  type AwsTenantReadinessInput,
  type TenantReadiness,
} from './tenant-readiness';

export const ACCOUNT_PII_UNAVAILABLE = 'account_pii_unavailable';
export const TENANT_KV_UNAVAILABLE = 'tenant_kv_unavailable';
export const KEY_STATE_SEAL_UNAVAILABLE = 'key_state_seal_unavailable';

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

export interface CreateAwsFreshTenantRuntimeInput {
  manifest: AwsFreshOidcManifest;
  environmentName: string;
  /** `<core database>_end_user`: SELECT on the Core manifest tables. */
  coreEndUserDb: DatabaseAdapter;
  /** `<admin database>_settings_reader`: SELECT on settings documents and coordination rows. */
  settingsReaderDb: DatabaseAdapter;
  /**
   * `<pii database>_end_user`: SELECT on the account PII record and the two identifier tables.
   * Serves the default PII binding for account reads.
   */
  piiEndUserDb: DatabaseAdapter;
  /**
   * `<core database>_end_user_route`: reads the account, its passkeys and the route rows,
   * and moves an enrolled passkey's route row on. Only the passkey route publication uses it.
   */
  coreEndUserPublicationDb: DatabaseAdapter;
  /**
   * `<lookup database>_end_user_route`: the identifier claim, identifier row and bucket
   * counter writes of that publication, and the reads of the account membership reader.
   */
  lookupEndUserPublicationDb: DatabaseAdapter;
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

/**
 * The data ports over the Core and PII end-user roles. Tenant metadata, Core account reads and
 * account PII reads are real, and which account a request names comes from the live Lookup
 * membership; the PII audit port refuses (`account_pii_unavailable`), because it hands out the
 * database an audit row is written through and this role can only read. The account directory
 * (an admin port) is not offered.
 */
function tenantDataPorts(input: CreateAwsFreshTenantEnvInput) {
  const ports = createAwsRuntimeDataPorts([
    {
      tenantId: input.manifest.tenantId,
      // The isolation policy the Core baseline seeds for the platform tenant.
      allocationScope: 'tenant_exclusive',
      metadataCoreDb: input.coreEndUserDb,
      accountCoreByBindingRef: { [AWS_ACCOUNT_CORE_STORE.bindingRef]: input.coreEndUserDb },
      accountPiiByBindingRef: { [AWS_ACCOUNT_PII_STORE.bindingRef]: input.piiEndUserDb },
      lookupRows: [],
      coreAccountRouteGenerations: {},
      lookupReadKeys: input.lookupReadKeys,
      lookupMembershipReader:
        input.lookupMembershipReader ??
        createAwsLiveLookupMembershipReader({
          lookup: input.lookupEndUserPublicationDb,
          core: input.coreEndUserDb,
        }),
    },
  ]);
  return {
    resolveTenant: (tenantId: string) => ports.resolveTenant(tenantId),
    resolveAccountCore: (request: Parameters<RuntimeDataPorts['resolveAccountCore']>[0]) =>
      ports.resolveAccountCore(request),
    resolveAccountCoreForLifecycleGate: (
      request: Parameters<typeof ports.resolveAccountCoreForLifecycleGate>[0]
    ) => ports.resolveAccountCoreForLifecycleGate(request),
    resolveAccount: (request: Parameters<RuntimeDataPorts['resolveAccount']>[0]) =>
      ports.resolveAccount(request),
    resolveAccountPiiForAudit: () => Promise.reject(new Error(ACCOUNT_PII_UNAVAILABLE)),
  } satisfies RuntimeDataPorts & Pick<typeof ports, 'resolveAccountCoreForLifecycleGate'>;
}

/** How long an enrolment's route publication may wait for the account directory. */
export const AWS_PASSKEY_ENROLMENT_DIRECTORY_BUDGET_MS = 5_000;

/**
 * The route publication of a passkey enrolled through a link (`PASSKEY_ENROLMENT_PUBLICATION`):
 * the route row and the Lookup rows over the two publication roles, the account resolved through
 * the tenant's own data ports. Loaded on first use; the Lookup keys are built then too, so a key
 * set the publication cannot use refuses the enrolment rather than the runtime's start.
 */
function passkeyEnrolmentPublication(input: CreateAwsFreshTenantEnvInput, tenantEnv: () => Env) {
  const accountStores = createAwsSingleStoreAccountResolver({
    core: input.coreEndUserPublicationDb,
    pii: input.piiEndUserDb,
    lookup: input.lookupEndUserPublicationDb,
  });
  type Publication =
    import('@authrim/ar-management/aws-passkey-enrolment-publication').AwsPasskeyEnrolmentPublication;
  let loaded: Promise<Publication> | undefined;
  const publication = () =>
    (loaded ??= import('@authrim/ar-management/aws-passkey-enrolment-publication')
      .then(({ createAwsPasskeyEnrolmentPublication }) =>
        createAwsPasskeyEnrolmentPublication({
          env: tenantEnv(),
          tenantCoreUsers: input.coreEndUserPublicationDb,
          accountStores,
          lookupHmacKeys: createAwsLookupHmacKeyProvider({
            environmentId: input.environmentName,
            lookupReadKeys: input.lookupReadKeys,
          }),
          directoryBudgetMs: AWS_PASSKEY_ENROLMENT_DIRECTORY_BUDGET_MS,
          ...(input.now ? { nowMs: input.now } : {}),
        })
      )
      .catch((error: unknown) => {
        loaded = undefined;
        throw error;
      }));
  return {
    prepare: async (route: Parameters<Publication['prepare']>[0]) =>
      (await publication()).prepare(route),
    publish: async (route: Parameters<Publication['publish']>[0]) =>
      (await publication()).publish(route),
  };
}

/** No persistent KV key is reached by the routes this stage serves. */
const UNAVAILABLE_KV = Object.freeze({
  get: () => Promise.reject(new Error(TENANT_KV_UNAVAILABLE)),
  put: () => Promise.reject(new Error(TENANT_KV_UNAVAILABLE)),
  delete: () => Promise.reject(new Error(TENANT_KV_UNAVAILABLE)),
  list: () => Promise.reject(new Error(TENANT_KV_UNAVAILABLE)),
});

/** Opening key state only: the serving path never seals (never asks KMS for a new data key). */
export function unwrapOnlyDataKeys(
  dataKeys: AbortableKeyStateDataKeyPort
): AbortableKeyStateDataKeyPort {
  return {
    generateDataKey: () => Promise.reject(new Error(KEY_STATE_SEAL_UNAVAILABLE)),
    unwrapDataKey: (unwrap) => dataKeys.unwrapDataKey(unwrap),
  };
}

/** What the tenant's Env is built from: the runtime's input without its ingress parts. */
export type CreateAwsFreshTenantEnvInput = Omit<
  CreateAwsFreshTenantRuntimeInput,
  'manifest' | 'loginUiProxySecret' | 'loginFlow' | 'assertGrantsReady'
> & {
  manifest: Pick<
    AwsFreshOidcManifest,
    'tenantId' | 'issuerOrigin' | 'loginUiOrigin' | 'tokenFamilyId' | 'keyState' | 'stage'
  >;
};

function validEnvInput(input: CreateAwsFreshTenantEnvInput): boolean {
  return (
    input.manifest.tenantId === 'default' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(input.environmentName) &&
    typeof input.flowHmacSecret === 'string' &&
    input.flowHmacSecret.length >= 32 &&
    input.lookupReadKeys.length >= 1 &&
    typeof input.audit?.append === 'function' &&
    typeof input.assertStateReady === 'function' &&
    // Five roles, each over its own connection: one connection serving two of them would hide a
    // role that holds more than the others.
    new Set([
      input.coreEndUserDb,
      input.settingsReaderDb,
      input.piiEndUserDb,
      input.coreEndUserPublicationDb,
      input.lookupEndUserPublicationDb,
    ]).size === 5 &&
    [input.coreEndUserPublicationDb, input.lookupEndUserPublicationDb].every(
      (db) => typeof db?.query === 'function'
    )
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
  const data = tenantDataPorts(input);
  const stores = input.stateStores;
  const loginOnIssuer = manifest.loginUiOrigin === manifest.issuerOrigin;
  const env = {
    DEFAULT_TENANT_ID: tenantId,
    ISSUER_URL: manifest.issuerOrigin,
    UI_URL: manifest.loginUiOrigin,
    ALLOWED_ORIGINS: loginOnIssuer
      ? manifest.issuerOrigin
      : `${manifest.issuerOrigin},${manifest.loginUiOrigin}`,
    LOGIN_UI_ENABLED: 'true',
    LOGIN_UI_EXECUTION_HOST_MODE: loginOnIssuer ? 'issuer' : 'dedicated',
    ENABLE_LOGIN_RUNTIME_FLOW: 'true',
    FLOW_RUNTIME_HMAC_SECRET: input.flowHmacSecret,
    ENVIRONMENT: 'production',
    AUTHRIM_ENVIRONMENT_NAME: input.environmentName,
    AUTHRIM_TOKEN_FAMILY_ID: manifest.tokenFamilyId,
    RUNTIME_DATA_PORTS: data,
    AUTH_RUNTIME_PORTS: createAuthRuntimePorts({
      state: stores.state,
      accountAuthentication: stores.accountAuthentication,
      authorizationCodes: stores.authorizationCodes,
      rateLimit: stores.rateLimit,
      replayGuard: stores.replayGuard,
      lifecycleCore: (accountTenantId, accountId) =>
        data.resolveAccountCoreForLifecycleGate({ tenantId: accountTenantId, accountId }),
    }),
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
    EVENT_RUNTIME_PORTS: createAwsEventRuntimePorts({ tenantId, audit: input.audit }),
    SETTINGS: createAwsAdminSettingsStore(input.settingsReaderDb),
    AUTHRIM_CONFIG: createConfigKv({
      binding: 'AUTHRIM_CONFIG',
      loadTenantConfig: createTenantRuntimeConfigLoader(input.settingsReaderDb),
      transient: stores.state,
      ...(options.configCacheTtlMs !== undefined ? { cacheTtlMs: options.configCacheTtlMs } : {}),
      ...(now ? { now } : {}),
    }),
    STATE_STORE: createSAMLTransientStateKV(stores.state),
    KV: UNAVAILABLE_KV,
    OIDC_PROTOCOL_SURFACE: surface,
    PASSKEY_ENROLMENT_PUBLICATION: passkeyEnrolmentPublication(input, () => env),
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

function health(status: number, body: Record<string, string>): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * `GET /health/ready` on a host with the issuer role: the console's readiness first (its own
 * answer where the host is also the console's; a failure answers 503 as before), then the
 * tenant's:
 * - `bootstrapping` (no phase row yet): 200, `tenant: 'bootstrapping'`;
 * - a phase that cannot be read: 503, `tenant: 'unavailable'` (its routes refuse as not enabled);
 * - `prepared` and ready: 200, `tenant: 'bootstrapping'` (its routes still refuse);
 * - `enabled` and ready: 200, `tenant: 'ready'`;
 * - `prepared` or `enabled` and not ready: 503, `tenant: 'unavailable'`.
 * The body never says why; the reason is the readiness code, kept out of public answers.
 */
export function createAwsFreshHealthReadiness(tenant: {
  phase: TenantPhaseReader;
  readiness: TenantReadiness;
}): AwsFreshReadiness {
  return async ({ request, host, platformAdmin }) => {
    if (host.roles.has('admin')) {
      const admin = await fetchAwsAdminReadiness(request, platformAdmin);
      if (!admin.ok) return admin;
    } else {
      try {
        await platformAdmin.admin.assertReady();
      } catch {
        return health(503, { error: 'temporarily_unavailable' });
      }
    }
    let phase: TenantPhase;
    try {
      phase = await tenant.phase.read();
    } catch {
      // No row reads as `bootstrapping`; only a failed read lands here. The reader never keeps a
      // failure, so the next request reads again.
      return health(503, { status: 'unavailable', admin: 'ready', tenant: 'unavailable' });
    }
    if (phase === 'bootstrapping')
      return health(200, { status: 'ready', admin: 'ready', tenant: 'bootstrapping' });
    try {
      await tenant.readiness.check();
    } catch {
      return health(503, { status: 'unavailable', admin: 'ready', tenant: 'unavailable' });
    }
    return health(200, {
      status: 'ready',
      admin: 'ready',
      tenant: phase === 'enabled' ? 'ready' : 'bootstrapping',
    });
  };
}
