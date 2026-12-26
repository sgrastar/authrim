// The maintenance job's context for preparing a tenant, over the SQLite stand-ins: the two owners,
// and the serving runtime's own readiness check.
import { vi } from 'vitest';
import { generateAwsAdminAuditLogStore } from '../admin/admin-audit-store';
import {
  tenantAdminAuditLogEnv,
  type TenantBootstrapContext,
} from '../maintenance/tenant-bootstrap';
import { createAwsFreshTenantEnv } from '../tenant/fresh-tenant-env';
import { assertAwsFreshTenantReady } from '../tenant/tenant-readiness';
import {
  KMS_KEY,
  stubStateStores,
  TENANT,
  type FreshTenantDatabases,
} from './fresh-tenant-fixture';

/** The tenant Env the serving runtime would build for `deployment`. */
export function bootstrapTenantEnv(
  databases: FreshTenantDatabases,
  deployment: { issuerOrigin: string; loginUiOrigin: string; tokenFamilyId: string }
) {
  return createAwsFreshTenantEnv({
    manifest: {
      tenantId: 'default',
      ...deployment,
      keyState: { kmsKeyArn: KMS_KEY },
      stage: 'A',
    },
    environmentName: 'maintenance',
    coreEndUserDb: databases.coreEndUser,
    settingsReaderDb: databases.settingsReader,
    piiEndUserDb: databases.piiEndUser,
    coreEndUserPublicationDb: databases.coreEndUserPublication,
    lookupEndUserPublicationDb: databases.lookupEndUserPublication,
    identityMappingReaderDb: databases.identityMappingReader,
    identityMappingReviewWriterDb: databases.identityMappingReviewWriter,
    stateStores: stubStateStores(),
    audit: { append: vi.fn(async () => undefined) },
    assertStateReady: vi.fn(async () => undefined),
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
    dataKeys: databases.kms.port,
    flowHmacSecret: 'synthetic-flow-key-with-at-least-32-bytes',
    options: { configCacheTtlMs: 0, keyStateCacheTtlMs: 0, kmsProbeSuccessTtlMs: 0 },
  });
}

export function sqliteTenantBootstrapContext(
  databases: FreshTenantDatabases,
  now: () => number
): TenantBootstrapContext {
  let id = 0;
  return {
    tenantId: TENANT,
    adminOwner: databases.settingsReader,
    coreOwner: databases.coreEndUser,
    adminAuditLogEnv: tenantAdminAuditLogEnv(generateAwsAdminAuditLogStore(), {
      adminOwner: databases.settingsReader,
      coreOwner: databases.coreEndUser,
    }),
    signingKeyDataKeys: databases.kms.port,
    now,
    id: () => `00000000-0000-4000-8000-${String((id += 1)).padStart(12, '0')}`,
    reapplyReaderGrants: vi.fn(async () => undefined),
    // The serving runtime's readiness, default login Flow check included.
    assertTenantReady: async (deployment) => {
      const { env, kmsProbe } = bootstrapTenantEnv(databases, deployment);
      await assertAwsFreshTenantReady({
        tenantId: TENANT,
        env,
        coreEndUserDb: databases.coreEndUser,
        settingsReaderDb: databases.settingsReader,
        piiEndUserDb: databases.piiEndUser,
        coreEndUserPublicationDb: databases.coreEndUserPublication,
        lookupEndUserPublicationDb: databases.lookupEndUserPublication,
        identityMappingReaderDb: databases.identityMappingReader,
        identityMappingReviewWriterDb: databases.identityMappingReviewWriter,
        loginUiOrigin: deployment.loginUiOrigin,
        assertStateReady: async () => undefined,
        kmsProbe,
        assertGrantsReady: async () => undefined,
      });
    },
  };
}
