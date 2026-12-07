import { withExplicitMappingGraphs } from '@authrim/ar-lib-field-mapping/test-support';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldCatalogEntry } from '@authrim/ar-lib-field-mapping/contract';

const mocks = vi.hoisted(() => ({
  loadFeatureConfig: vi.fn(),
  resolveSources: vi.fn(),
  createResolver: vi.fn(),
  resolveFieldValues: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    loadFeatureConfig: mocks.loadFeatureConfig,
    resolveCustomClaimRuntimeSourcesFromEnv: mocks.resolveSources,
    createCustomClaimSchemaResolverFromSources: mocks.createResolver,
  };
});

import { PLATFORM_MAPPING_TENANT_ID, type CustomClaimSchema, type Env } from '@authrim/ar-lib-core';
import type {
  SAMLAttributeSubject,
  SAMLIdentityMappingReleaseConfig,
  SAMLIdentityMappingRuntimeContext,
} from '../attributes';
import { withSAMLTenantFieldAttributes } from '../tenant-field-release';

const TENANT = 'tenant-a';
const USER = 'user-1';
const IDP = 'https://idp.example.test';
const SP = 'https://sp.example.test';
const KV = { get: vi.fn(), put: vi.fn() };
const ENV = { AUTHRIM_CONFIG: KV } as unknown as Env;
const CONTEXT: SAMLIdentityMappingRuntimeContext = {
  role: 'idp',
  tenantId: TENANT,
  localEntityId: IDP,
  partnerEntityId: SP,
};

function canonical(
  id: string,
  path: string,
  classification: FieldCatalogEntry['classification'] = 'internal'
): FieldCatalogEntry {
  return {
    id,
    namespace: 'authrim.canonical',
    path,
    valueType: 'string',
    cardinality: 'single',
    classification,
    targetType: 'canonical',
  };
}

function destination(path: string, namespace = 'saml.attribute'): FieldCatalogEntry {
  return {
    id: `dest.${path}`,
    namespace,
    path,
    valueType: 'string',
    cardinality: 'single',
    classification: 'internal',
    targetType: 'destination-only',
  };
}

/** A schema row as the resolver reads it, with only what the judgement looks at. */
function schema(fieldKey: string, pii: boolean): CustomClaimSchema {
  return { field_key: fieldKey, is_pii: pii ? 1 : 0 } as CustomClaimSchema;
}

/** The judgement the last read passed to the resolver. */
function lastAccept(): (row: CustomClaimSchema) => boolean {
  const call = mocks.resolveFieldValues.mock.calls.at(-1) as
    | [string, string, string[], { accept: (row: CustomClaimSchema) => boolean }]
    | undefined;
  if (!call) throw new Error('no read');
  return call[3].accept;
}

/** A mapping that releases each source (`authrim.canonical`, by its entry) as `attr-<path>`. */
function mapping(
  sources: Array<{
    path: string;
    entryId: string;
    classification?: FieldCatalogEntry['classification'];
    destinationNamespace?: string;
  }>,
  extra: Partial<SAMLIdentityMappingReleaseConfig> = {}
): SAMLIdentityMappingReleaseConfig {
  return withExplicitMappingGraphs(
    {
      role: 'idp' as const,
      tenantId: TENANT,
      ownerTenantId: TENANT,
      localEntityId: IDP,
      partnerEntityId: SP,
      catalog: {
        identity: { id: 'c', version: '1', contentHash: 'h', compatibilityRange: '*' },
        entries: [
          ...sources.map((source) => canonical(source.entryId, source.path, source.classification)),
          ...sources.map((source) =>
            destination(`attr-${source.path}`, source.destinationNamespace)
          ),
        ],
      },
      edges: sources.map((source) => ({
        id: `e.${source.path}`,
        sourceRef: {
          side: 'source' as const,
          namespace: 'authrim.canonical',
          path: source.path,
          catalogEntryId: source.entryId,
        },
        targetRef: {
          side: 'destination' as const,
          namespace: source.destinationNamespace ?? 'saml.attribute',
          path: `attr-${source.path}`,
        },
      })),
      ...extra,
    },
    true
  );
}

const AFFILIATION = { path: 'affiliation', entryId: 'field.canonical.affiliation' };
const SUBJECT: SAMLAttributeSubject = {
  id: USER,
  email: 'a@b.c',
  customClaims: { affiliation: 'shadow' },
  // Whatever arrives under tenantFields is not the release's: it is dropped.
  tenantFields: { affiliation: 'spoofed' },
};

function run(config: SAMLIdentityMappingReleaseConfig | undefined, fixture = false) {
  const onError = vi.fn();
  return withSAMLTenantFieldAttributes(SUBJECT, {
    env: ENV,
    tenantId: TENANT,
    userId: USER,
    identityMapping: config,
    mappingContext: CONTEXT,
    onError,
    fixture,
  }).then((subject) => ({ subject, onError }));
}

describe('withSAMLTenantFieldAttributes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadFeatureConfig.mockResolvedValue({ enabled: true, maxClaimsPerTarget: 50 });
    mocks.resolveSources.mockResolvedValue({ schemaDb: 'schema', nonPiiDb: 'core', piiDb: 'pii' });
    mocks.createResolver.mockReturnValue({ resolveFieldValues: mocks.resolveFieldValues });
    mocks.resolveFieldValues.mockResolvedValue({ claims: { affiliation: 'student' } });
  });

  it('reads the tenant fields the mapping names, by their schemas, into tenantFields', async () => {
    const { subject, onError } = await run(mapping([AFFILIATION]));
    expect(mocks.resolveSources).toHaveBeenCalledWith(ENV, TENANT, { accountId: USER });
    expect(mocks.createResolver).toHaveBeenCalledWith(
      expect.objectContaining({ schemaDb: 'schema', nonPiiDb: 'core', piiDb: 'pii', cache: null })
    );
    expect(mocks.resolveFieldValues).toHaveBeenCalledWith(
      TENANT,
      USER,
      ['affiliation'],
      // Every field the mapping names, past the cap of one read.
      expect.objectContaining({ everyField: true })
    );
    expect(typeof lastAccept()).toBe('function');
    expect(subject.tenantFields).toEqual({ affiliation: 'student' });
    // The rest of the subject is as it came, custom claims included.
    expect(subject.email).toBe('a@b.c');
    expect(subject.customClaims).toEqual({ affiliation: 'shadow' });
    expect(onError).not.toHaveBeenCalled();
  });

  it('judges each field on the schema row the resolver reads it with: never looser than the catalog', async () => {
    await run(mapping([AFFILIATION]));
    const internalCatalog = lastAccept();
    // Schema internal, catalog internal: read. Schema PII, catalog internal: not read.
    expect(internalCatalog(schema('affiliation', false))).toBe(true);
    expect(internalCatalog(schema('affiliation', true))).toBe(false);
    // A row of a field the mapping did not name is never read, whatever its classification.
    expect(internalCatalog(schema('department', false))).toBe(false);

    await run(mapping([{ ...AFFILIATION, classification: 'pii' }]));
    const piiCatalog = lastAccept();
    // A catalog as strict as the schema, or stricter, reads it.
    expect(piiCatalog(schema('affiliation', true))).toBe(true);
    expect(piiCatalog(schema('affiliation', false))).toBe(true);

    await run(mapping([{ ...AFFILIATION, classification: 'public' }]));
    // A public entry is looser than an internal schema: not read.
    expect(lastAccept()(schema('affiliation', false))).toBe(false);

    // Personal data by the fetcher's own test, whatever the row holds for it.
    await run(mapping([AFFILIATION]));
    expect(lastAccept()({ field_key: 'affiliation', is_pii: 2 } as CustomClaimSchema)).toBe(false);
  });

  it('reads nothing for a source that is not a tenant-defined field, and drops what arrived', async () => {
    const { subject } = await run(
      mapping([
        // A standard canonical field, though the seeded catalog gives it the same id form.
        { path: 'locale', entryId: 'field.canonical.locale' },
        // An entry of another id form.
        { path: 'email', entryId: 'profile.email' },
        // A system source.
        { path: 'lifecycle_state', entryId: 'system.identity.lifecycle_state' },
      ])
    );
    expect(mocks.resolveSources).not.toHaveBeenCalled();
    expect(subject.tenantFields).toBeUndefined();
  });

  it('reads nothing when the only destination of the field is hidden', async () => {
    const { subject } = await run(
      mapping([AFFILIATION], { destinationFieldPolicies: { 'attr-affiliation': 'hidden' } })
    );
    expect(mocks.resolveSources).not.toHaveBeenCalled();
    expect(subject.tenantFields).toBeUndefined();
  });

  it('reads a field copied into the NameID whatever the attribute policies hide', async () => {
    const { subject } = await run(
      mapping([{ ...AFFILIATION, destinationNamespace: 'saml.nameid' }], {
        destinationFieldPolicies: { 'attr-affiliation': 'hidden' },
      })
    );
    expect(mocks.resolveFieldValues).toHaveBeenCalledWith(
      TENANT,
      USER,
      ['affiliation'],
      expect.anything()
    );
    expect(subject.tenantFields).toEqual({ affiliation: 'student' });
  });

  it("reads nothing for the platform's mapping, or one whose owner is not recorded", async () => {
    for (const ownerTenantId of [PLATFORM_MAPPING_TENANT_ID, 'tenant-b', undefined]) {
      const { subject } = await run(mapping([AFFILIATION], { ownerTenantId }));
      expect(mocks.resolveSources).not.toHaveBeenCalled();
      expect(subject.tenantFields).toBeUndefined();
    }
  });

  it('reads nothing while the custom claim schemas feature is off', async () => {
    mocks.loadFeatureConfig.mockResolvedValue({ enabled: false, maxClaimsPerTarget: 50 });
    const { subject } = await run(mapping([AFFILIATION]));
    expect(mocks.resolveSources).not.toHaveBeenCalled();
    expect(subject.tenantFields).toBeUndefined();
  });

  it('reads nothing for a test user: its given fields stand in, through the same owner gate', async () => {
    // The mapping the tenant owns: the fields the mapping names, from what the preview gave.
    const { subject } = await run(mapping([AFFILIATION]), true);
    expect(mocks.loadFeatureConfig).not.toHaveBeenCalled();
    expect(subject.tenantFields).toEqual({ affiliation: 'spoofed' });
    // A field the mapping does not name is not kept.
    const other = await run(
      mapping([{ path: 'department', entryId: 'field.canonical.department' }]),
      true
    );
    expect(other.subject.tenantFields).toBeUndefined();
    // The platform's mapping: no fields, as for a person.
    const platform = await run(
      mapping([AFFILIATION], { ownerTenantId: PLATFORM_MAPPING_TENANT_ID }),
      true
    );
    expect(platform.subject.tenantFields).toBeUndefined();
  });

  it('reports a failed read and releases without the fields', async () => {
    mocks.resolveSources.mockRejectedValue(new Error('route'));
    const { subject, onError } = await run(mapping([AFFILIATION]));
    expect(onError).toHaveBeenCalledWith(
      'Failed to read the tenant fields the mapping releases',
      expect.any(Error)
    );
    expect(subject.tenantFields).toBeUndefined();
  });

  it('sets nothing when no field has a value (or the tenant no longer defines it)', async () => {
    mocks.resolveFieldValues.mockResolvedValue({ claims: {} });
    const { subject } = await run(mapping([AFFILIATION]));
    expect(subject.tenantFields).toBeUndefined();
  });

  it('does nothing without a mapping', async () => {
    const { subject } = await run(undefined);
    expect(mocks.loadFeatureConfig).not.toHaveBeenCalled();
    expect(subject.tenantFields).toBeUndefined();
  });
});
