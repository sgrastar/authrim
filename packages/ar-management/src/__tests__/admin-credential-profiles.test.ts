import { storedVCGraphBinding } from '@authrim/ar-lib-core/test-support/mapping-graph';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({
  adminDb: {} as DatabaseAdapter,
  coreDb: {} as DatabaseAdapter,
  resolveMapping: vi.fn(),
  audit: vi.fn(),
  preAuthorized: vi.fn(),
  resolveMetadata: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: () => 'tenant-1',
    requireDedicatedAdminDatabaseAdapter: () => mocks.adminDb,
    createAuthContextFromHono: () => ({ coreAdapter: mocks.coreDb }),
    createPIIContextFromHono: () => ({ defaultPiiAdapter: {} }),
    CanonicalSensitiveValueResolver: class {},
    CanonicalRuntimeUserProjectionRepository: class {
      async findByLegacyUserId() {
        return {};
      }
    },
    canonicalProjectionToOIDCClaimsUser: () => ({ age_over_18: true }),
    resolveRuntimeIdentityMappingBinding: mocks.resolveMapping,
    createAuditLogFromContext: mocks.audit,
    getLogger: () => ({ module: () => ({ warn: vi.fn(), error: vi.fn() }) }),
    resolveTenantMetadataContext: mocks.resolveMetadata,
    ensureDatabaseAdapter: (db: unknown) => db,
    loadPreAuthorizedIssuanceEnabled: mocks.preAuthorized,
  };
});

vi.mock('../request-issuer', () => ({
  getCanonicalTenantBaseUrlAsync: async () => 'https://issuer.example.test',
}));

import {
  adminCredentialOfferCreateHandler,
  adminCredentialOfferIssuanceGate,
  adminCredentialProfilePublishHandler,
} from '../admin-credential-profiles';

// Admin operations are recorded through the forwarding shim (see the helper).
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));

function context(
  env: Record<string, unknown> = {},
  body: Record<string, unknown> = {}
): Context<{ Bindings: Env }> {
  return {
    env,
    req: {
      json: async () => body,
      param: (name: string) => (name === 'id' ? 'profile-1' : 'version-1'),
    },
    get: () => ({ userId: 'admin-1' }),
    header: () => undefined,
    set: vi.fn(),
    json: (body: unknown, status = 200) => Response.json(body, { status }),
  } as unknown as Context<{ Bindings: Env }>;
}

const profile = {
  id: 'profile-1',
  tenant_id: 'tenant-1',
  lifecycle_state: 'draft',
};
const version = {
  id: 'version-1',
  tenant_id: 'tenant-1',
  credential_profile_id: 'profile-1',
  version_number: 1,
  lifecycle_state: 'draft',
  credential_configuration_id: 'AgeCredential',
  issuance_flow_id: 'flow-issue',
  verification_flow_id: 'flow-verify',
  issuance_mapping_set_id: 'mapping-issue',
  verification_mapping_set_id: 'mapping-verify',
  claim_allowlist_json: '["age_over_18"]',
  offer_ttl_seconds: 300,
  maximum_attribute_age_seconds: 3600,
  transaction_code_required: 0,
};

describe('credential profile publication', () => {
  beforeEach(() => {
    mocks.audit.mockReset().mockResolvedValue(undefined);
    mocks.resolveMapping.mockReset();
    mocks.preAuthorized.mockReset().mockResolvedValue(true);
    mocks.resolveMetadata.mockReset().mockResolvedValue({ coreDb: 'metadata-db' });
    mocks.adminDb = {
      queryOne: vi.fn(async (sql: string) =>
        sql.includes('FROM mapping_profiles WHERE') ? profile : version
      ),
      transaction: vi.fn(async (callback) =>
        callback({ execute: vi.fn().mockResolvedValue({ rowsAffected: 1 }) })
      ),
    } as unknown as DatabaseAdapter;
    mocks.coreDb = {
      queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('credential_configurations'))
          return { configuration_id: 'AgeCredential', is_active: 1 };
        if (sql.includes('FROM flows')) {
          return {
            id: params?.[1],
            published_version_id: String(params?.[1]).includes('issue')
              ? 'flow-version-issue'
              : 'flow-version-verify',
            status: 'published',
            kind: String(params?.[1]).includes('issue')
              ? 'credential_issuance'
              : 'attribute_elevation',
          };
        }
        if (sql.includes('FROM flow_versions')) {
          const issuance = String(params?.[1]).includes('issue');
          return {
            runtime_snapshot_json: JSON.stringify({
              flow_kind: issuance ? 'credential_issuance' : 'attribute_elevation',
              ui: {
                steps: issuance
                  ? [
                      {
                        id: 'claims',
                        source_node_id: 'n1',
                        component: 'credential_claims',
                        render: false,
                        config: { credential_profile_ref: 'profile-1' },
                      },
                      {
                        id: 'offer',
                        source_node_id: 'n2',
                        component: 'credential_offer',
                        render: false,
                        config: { credential_profile_ref: 'profile-1' },
                      },
                    ]
                  : [
                      {
                        id: 'presentation',
                        source_node_id: 'n1',
                        component: 'credential_presentation',
                        render: false,
                        config: { credential_profile_ref: 'profile-1' },
                      },
                      {
                        id: 'commit',
                        source_node_id: 'n2',
                        component: 'verified_attribute',
                        render: false,
                        config: { credential_profile_ref: 'profile-1' },
                      },
                    ],
              },
            }),
          };
        }
        return null;
      }),
    } as unknown as DatabaseAdapter;
    mocks.resolveMapping
      .mockResolvedValueOnce({
        fieldMappingVersionId: 'mapping-version-issue',
        mappingSnapshotHash: 'mapping-snapshot-issue',
        edges: [
          {
            targetRef: {
              side: 'destination',
              namespace: 'vc.claims.AgeCredential',
              path: 'age_over_18',
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        fieldMappingVersionId: 'mapping-version-verify',
        mappingSnapshotHash: 'mapping-snapshot-verify',
      });
  });

  it('pins only published flows and exact active mapping snapshots', async () => {
    const response = await adminCredentialProfilePublishHandler(context());
    const body = (await response.json()) as { snapshot_hash: string };
    expect(response.status).toBe(200);
    expect(body.snapshot_hash).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(mocks.adminDb.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.anything(),
      'credential_profile.published',
      'credential_profile',
      'profile-1',
      expect.objectContaining({ version_id: 'version-1' })
    );
  });

  it.each([true, false])(
    'requires trusted pins when issuing from stored graphs (trusted=%s)',
    async (trusted) => {
      const binding = {
        ...(await storedVCGraphBinding('vc.claims.AgeCredential')),
        mappingSnapshotPinTrusted: trusted,
      };
      mocks.resolveMapping.mockReset().mockResolvedValue(binding);
      vi.mocked(mocks.adminDb.queryOne).mockImplementation(async (sql: string) =>
        sql.includes('FROM mapping_profiles WHERE')
          ? { ...profile, lifecycle_state: 'published', current_published_version_id: version.id }
          : {
              ...version,
              lifecycle_state: 'published',
              snapshot_hash: 'profile-snapshot',
              issuance_flow_version_id: 'flow-version-issue',
              issuance_mapping_version_id: binding.fieldMappingVersionId,
              issuance_mapping_snapshot_hash: binding.mappingSnapshotHash,
            }
      );
      const createCredentialOffer = vi.fn(async () => ({ offerId: 'offer-1' }));
      const response = await adminCredentialOfferCreateHandler(
        context(
          {
            VC_ISSUER: { createCredentialOffer },
            VC_PROFILE_CONTRACT_HMAC_SECRET: 'test-profile-contract-secret-at-least-32-characters',
          },
          { user_id: 'user-1' }
        )
      );
      if (!trusted) {
        expect(response.status).toBe(409);
        expect(createCredentialOffer).not.toHaveBeenCalled();
        return;
      }
      expect(response.status).toBe(201);
      expect(createCredentialOffer).toHaveBeenCalledWith(
        expect.objectContaining({
          claims: { age_over_18: true },
          mappingVersionId: binding.fieldMappingVersionId,
          mappingSnapshotHash: binding.mappingSnapshotHash,
        })
      );
    }
  );

  it.each(['issuance', 'verification'])(
    'refuses publishing an imported %s mapping before recompilation',
    async (direction) => {
      const binding = await storedVCGraphBinding('vc.claims.AgeCredential');
      mocks.resolveMapping
        .mockReset()
        .mockResolvedValueOnce({ ...binding, mappingSnapshotPinTrusted: direction !== 'issuance' })
        .mockResolvedValueOnce({
          ...binding,
          mappingSnapshotPinTrusted: direction !== 'verification',
        });
      const response = await adminCredentialProfilePublishHandler(context());
      expect(response.status).toBe(409);
      expect(mocks.adminDb.transaction).not.toHaveBeenCalled();
    }
  );

  it('fails closed without mutating state when an issuance Flow is not published', async () => {
    vi.mocked(mocks.coreDb.queryOne).mockImplementation(async (sql: string) => {
      if (sql.includes('credential_configurations'))
        return { configuration_id: 'AgeCredential', is_active: 1 };
      if (sql.includes('FROM flows'))
        return {
          id: 'flow-issue',
          published_version_id: null,
          status: 'draft',
          kind: 'credential_issuance',
        };
      return null;
    });
    const response = await adminCredentialProfilePublishHandler(context());
    expect(response.status).toBe(409);
    expect(mocks.adminDb.transaction).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe('credential offers from a profile: pre-authorized gate', () => {
  const published = (credential_configuration_id: string) => {
    mocks.adminDb = {
      queryOne: vi.fn(async (sql: string) =>
        sql.includes('FROM mapping_profiles WHERE')
          ? { ...profile, lifecycle_state: 'published', current_published_version_id: version.id }
          : {
              ...version,
              credential_configuration_id,
              lifecycle_state: 'published',
              snapshot_hash: 'profile-snapshot',
              issuance_flow_version_id: 'flow-version-issue',
              issuance_mapping_version_id: 'mapping-version-issue',
              issuance_mapping_snapshot_hash: 'mapping-snapshot-issue',
            }
      ),
    } as unknown as DatabaseAdapter;
  };

  beforeEach(() => {
    mocks.preAuthorized.mockReset().mockResolvedValue(true);
    mocks.resolveMetadata.mockReset().mockResolvedValue({ coreDb: 'metadata-db' });
    mocks.resolveMapping.mockReset();
  });

  it.each(['AuthrimIdentityCredential', 'AuthrimAdminCredential'])(
    'refuses an offer for the HAIP-only configuration %s before any claim is read',
    async (configurationId) => {
      published(configurationId);
      const createCredentialOffer = vi.fn();
      const response = await adminCredentialOfferCreateHandler(
        context({ VC_ISSUER: { createCredentialOffer } }, { user_id: 'user-1' })
      );
      expect(response.status).toBe(409);
      expect(mocks.resolveMapping).not.toHaveBeenCalled();
      expect(createCredentialOffer).not.toHaveBeenCalled();
    }
  );

  it('refuses an offer while the tenant has pre-authorized issuance off, read from its metadata database', async () => {
    published('AgeCredential');
    mocks.preAuthorized.mockResolvedValue(false);
    const createCredentialOffer = vi.fn();
    const response = await adminCredentialOfferCreateHandler(
      context({ VC_ISSUER: { createCredentialOffer } }, { user_id: 'user-1' })
    );
    expect(response.status).toBe(409);
    expect(mocks.resolveMetadata).toHaveBeenCalledWith(expect.anything(), 'tenant-1');
    expect(mocks.preAuthorized).toHaveBeenCalledWith('metadata-db', 'tenant-1');
    expect(mocks.resolveMapping).not.toHaveBeenCalled();
    expect(createCredentialOffer).not.toHaveBeenCalled();
  });

  it('answers a retryable 503, not a refusal, when the switch cannot be read', async () => {
    published('AgeCredential');
    mocks.preAuthorized.mockRejectedValue(new Error('corrupt'));
    const createCredentialOffer = vi.fn();
    const response = await adminCredentialOfferCreateHandler(
      context({ VC_ISSUER: { createCredentialOffer } }, { user_id: 'user-1' })
    );
    expect(response.status).toBe(503);
    expect(createCredentialOffer).not.toHaveBeenCalled();
  });

  it('refuses ahead of the idempotency middleware, and lets an allowed offer through', async () => {
    const next = vi.fn(async () => undefined);
    published('AuthrimIdentityCredential');
    expect(((await adminCredentialOfferIssuanceGate(context(), next)) as Response).status).toBe(
      409
    );
    published('AgeCredential');
    mocks.preAuthorized.mockResolvedValue(false);
    expect(((await adminCredentialOfferIssuanceGate(context(), next)) as Response).status).toBe(
      409
    );
    mocks.preAuthorized.mockRejectedValue(new Error('corrupt'));
    expect(((await adminCredentialOfferIssuanceGate(context(), next)) as Response).status).toBe(
      503
    );
    expect(next).not.toHaveBeenCalled();
    mocks.preAuthorized.mockResolvedValue(true);
    expect(await adminCredentialOfferIssuanceGate(context(), next)).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('lets only a published, allowed profile reach the idempotency key', async () => {
    const next = vi.fn(async () => undefined);
    mocks.adminDb = {
      queryOne: vi.fn(async () => ({ ...profile, lifecycle_state: 'disabled' })),
    } as unknown as DatabaseAdapter;
    expect(((await adminCredentialOfferIssuanceGate(context(), next)) as Response).status).toBe(
      404
    );
    mocks.adminDb = {
      queryOne: vi.fn(async () => {
        throw new Error('db down');
      }),
    } as unknown as DatabaseAdapter;
    expect(((await adminCredentialOfferIssuanceGate(context(), next)) as Response).status).toBe(
      503
    );
    mocks.adminDb = {
      queryOne: vi.fn(async (sql: string) =>
        sql.includes('FROM mapping_profiles WHERE')
          ? { ...profile, lifecycle_state: 'published', current_published_version_id: version.id }
          : null
      ),
    } as unknown as DatabaseAdapter;
    expect(((await adminCredentialOfferIssuanceGate(context(), next)) as Response).status).toBe(
      409
    );
    // A published version without its issuance flow version is not usable either.
    mocks.adminDb = {
      queryOne: vi.fn(async (sql: string) =>
        sql.includes('FROM mapping_profiles WHERE')
          ? { ...profile, lifecycle_state: 'published', current_published_version_id: version.id }
          : {
              ...version,
              lifecycle_state: 'published',
              snapshot_hash: 'profile-snapshot',
              issuance_flow_version_id: null,
              issuance_mapping_version_id: 'mapping-version-issue',
              issuance_mapping_snapshot_hash: 'mapping-snapshot-issue',
            }
      ),
    } as unknown as DatabaseAdapter;
    expect(((await adminCredentialOfferIssuanceGate(context(), next)) as Response).status).toBe(
      409
    );
    expect(next).not.toHaveBeenCalled();
  });
});
