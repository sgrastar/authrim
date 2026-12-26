/**
 * The ports of a fresh environment's tenant Env, each over the connection of the role it needs
 * (tenant-connections.ts): data, auth state, identity mapping, the passkey route publication, and
 * the ports this stage refuses by name rather than answering empty: the PII audit port
 * (`account_pii_unavailable`), the persistent KV store (`tenant_kv_unavailable`) and sealing new
 * key state from the serving path (`key_state_seal_unavailable`; the serving path only ever opens
 * key state).
 */
import type { Env } from '@authrim/ar-lib-core';
import type { RuntimeDataPorts } from '@authrim/ar-lib-core/types/runtime-data-ports';
import type { LookupBlindIndexKey } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import { createAuthRuntimePorts } from '../auth-runtime';
import {
  createAwsLiveLookupMembershipReader,
  createAwsRuntimeDataPorts,
  type LookupMembershipReader,
} from '../data-runtime';
import {
  AWS_ACCOUNT_CORE_STORE,
  AWS_ACCOUNT_PII_STORE,
  createAwsSingleStoreAccountResolver,
} from '../admin/admin-account-stores';
import { createAwsLookupHmacKeyProvider } from '../admin/admin-lookup-keys';
import type { AbortableKeyStateDataKeyPort } from '../keys/kms-data-keys';
import type { AwsStateStores } from '../storage/state-ports';
import { createTokenRevocationObligationSettler } from '../storage/postgres-token-revocation';
import {
  createAwsIdentityMappingReadPorts,
  createAwsIdentityMappingReviewWritePorts,
  createAwsNamedProfileReadPorts,
} from './identity-mapping-ports';
import type { AwsTenantRoleConnections } from './tenant-connections';

export const ACCOUNT_PII_UNAVAILABLE = 'account_pii_unavailable';
export const TENANT_KV_UNAVAILABLE = 'tenant_kv_unavailable';
export const KEY_STATE_SEAL_UNAVAILABLE = 'key_state_seal_unavailable';
/**
 * The state stores lack the token revocation, session client or refresh family store: only the
 * PostgreSQL state backend has them, and the token endpoint of a fresh environment redeems codes
 * and refresh tokens against them.
 */
export const TENANT_AUTH_STORES_UNAVAILABLE = 'aws_fresh_tenant_auth_stores_unavailable';

/** What the ports are built from. */
export interface AwsTenantPortsInput extends AwsTenantRoleConnections {
  tenantId: string;
  environmentName: string;
  stateStores: AwsStateStores;
  lookupReadKeys: readonly LookupBlindIndexKey[];
  /** Test seam; default: the live Lookup membership reader. */
  lookupMembershipReader?: LookupMembershipReader;
  now?: () => number;
}

/**
 * The data ports over the Core and PII end-user roles. Tenant metadata, Core account reads and
 * account PII reads are real, and which account a request names comes from the live Lookup
 * membership (Lookup rows over the Lookup publication role, the account's route generation over
 * the Core end-user role; PostgreSQL only); the PII audit port refuses
 * (`account_pii_unavailable`), because it hands out the database an audit row is written through.
 * The account directory (an admin port) is not offered.
 */
export function tenantDataPorts(input: AwsTenantPortsInput) {
  const ports = createAwsRuntimeDataPorts([
    {
      tenantId: input.tenantId,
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
    invitationTenant: ports.invitationTenant,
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

/**
 * The auth state ports over the tenant's state stores. The token endpoint redeems codes and
 * refresh tokens here, so the code store must be the full authority (PostgreSQL), the revocations
 * a replay owes (access tokens and refresh families) are settled against the revocation and
 * family stores, a session's clients are kept for its logout, and refresh families are kept in
 * their own store. A store set without the revocation, session client or family store (any
 * backend but PostgreSQL) is refused here, so the runtime never starts serving without them.
 */
export function tenantAuthRuntimePorts(
  stores: AwsStateStores,
  lifecycleCore: Parameters<typeof createAuthRuntimePorts>[0]['lifecycleCore']
) {
  const { tokenRevocation, sessionClients, refreshFamilies } = stores;
  if (!tokenRevocation || !sessionClients || !refreshFamilies) {
    throw new Error(TENANT_AUTH_STORES_UNAVAILABLE);
  }
  return createAuthRuntimePorts({
    state: stores.state,
    accountAuthentication: stores.accountAuthentication,
    authorizationCodes: stores.authorizationCodes,
    rateLimit: stores.rateLimit,
    replayGuard: stores.replayGuard,
    lifecycleCore,
    requireAuthorizationCodeAuthority: true,
    tokenRevocation,
    authorizationCodeObligationSettler: createTokenRevocationObligationSettler(
      tokenRevocation,
      refreshFamilies
    ),
    sessionClients,
    refreshTokens: refreshFamilies,
  });
}

/**
 * The identity mapping ports: the mapping reads over the mapping reader, the failure count over
 * the review writer, and the named authentication method and session profiles over the settings
 * reader. Each serves this tenant only.
 */
export function tenantIdentityMappingPorts(input: AwsTenantPortsInput) {
  return {
    IDENTITY_MAPPING_READ_PORTS: createAwsIdentityMappingReadPorts({
      tenantId: input.tenantId,
      reader: input.identityMappingReaderDb,
    }),
    IDENTITY_MAPPING_REVIEW_WRITE_PORTS: createAwsIdentityMappingReviewWritePorts({
      tenantId: input.tenantId,
      writer: input.identityMappingReviewWriterDb,
    }),
    NAMED_PROFILE_READ_PORTS: createAwsNamedProfileReadPorts({
      tenantId: input.tenantId,
      settingsReader: input.settingsReaderDb,
    }),
  } satisfies Pick<
    Env,
    | 'IDENTITY_MAPPING_READ_PORTS'
    | 'IDENTITY_MAPPING_REVIEW_WRITE_PORTS'
    | 'NAMED_PROFILE_READ_PORTS'
  >;
}

/** How long an enrolment's route publication may wait for the account directory. */
export const AWS_PASSKEY_ENROLMENT_DIRECTORY_BUDGET_MS = 5_000;

/**
 * The route publication of a passkey enrolled through a link (`PASSKEY_ENROLMENT_PUBLICATION`):
 * the route row and the Lookup rows over the two publication roles, the account resolved through
 * the tenant's own data ports. Loaded on first use; the Lookup keys are built then too, so a key
 * set the publication cannot use refuses the enrolment rather than the runtime's start.
 */
export function passkeyEnrolmentPublication(input: AwsTenantPortsInput, tenantEnv: () => Env) {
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
export const UNAVAILABLE_KV = Object.freeze({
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
