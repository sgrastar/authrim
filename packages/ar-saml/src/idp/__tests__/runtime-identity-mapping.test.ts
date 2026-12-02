import { withExplicitMappingGraphs } from '@authrim/ar-lib-field-mapping/test-support';

// These runtime tests supply the binding directly; owner lookup is covered with real Admin rows.
vi.mock('../../mapping-set-owner', () => ({
  resolveSAMLMappingSetOwner: vi.fn(async (_adapter: unknown, tenantId: string) => tenantId),
}));
/**
 * The identity mapping of an SP as a deployed tenant has it: only the Field Mapping Set is named,
 * and the runtime catalog (the compiled snapshot's virtual canonical catalog) has no entry for the
 * SAML attributes released to. The mapping runtime drops a value whose destination has no catalog
 * entry, so resolving the mapping adds one per field of the SP's release policy.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SAMLRuntimeImportedSPRelease } from '@authrim/ar-lib-core/types/saml-runtime-ports';
import { createEvidenceDb, type EvidenceDb } from './helpers/evidence-db';
import {
  emptyCoreAdapter,
  OID_EDU_PERSON_ASSURANCE,
  OID_ENTITLEMENT,
  OID_MAIL,
  OID_SURNAME,
  PRODUCTION_DESTINATION_SCHEMA,
  PRODUCTION_DESTINATION_PROFILE_ID,
  PRODUCTION_SP_ENTITY_ID,
  productionAdminAdapter,
  productionBinding,
  PRODUCTION_EDGES,
  PRODUCTION_INPUT_EDGES,
  PRODUCTION_SAML_INPUT_EDGE,
  PRODUCTION_SAML_INPUT_REQUIRED_RULE,
  productionSpConfig,
  seededCanonicalEntries,
} from '../__fixtures__/production-shaped-mapping';

const EMAIL_FORMAT = NAMEID_FORMATS.EMAIL;

const mocks = vi.hoisted(() => ({
  binding: null as unknown,
  admin: null as unknown,
  core: null as unknown,
  resolveBinding: vi.fn(),
  assuranceSettings: {} as Record<string, unknown>,
  evidenceAdapter: null as unknown,
  getAdapter: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    requireAdminDatabaseAdapter: vi.fn(() => mocks.admin),
    resolveAuthCorePersistenceAdapterFromEnv: vi.fn(async () => mocks.core),
    resolveRuntimeIdentityMappingBinding: mocks.resolveBinding,
    resolveEffectiveSettings: vi.fn(async () => mocks.assuranceSettings),
  };
});
vi.mock('../../common/user-store', () => ({ getSamlUserCoreAdapter: mocks.getAdapter }));

import {
  filterSamlAttributesByDestinationProfile,
  RELEASE_APPROVE_ALL,
  RELEASE_APPROVE_REQUIRED,
} from '@authrim/ar-lib-core';
import { NAMEID_FORMATS } from '../../common/constants';
import {
  applySAMLReleaseApproval,
  samlAttributeItemKey,
  samlNameIdItemKey,
  type SAMLAttributeRelease,
} from '../release-items';
import {
  buildIdentityMappingSourceValues,
  buildSAMLAttributesForSPWithDiagnostics,
  resolveSAMLIdentityMappingFieldMappingBinding,
  type SAMLAttributeSubject,
} from '../attributes';
import { withSAMLAssuranceAttributes } from '../identity-assurance';
import {
  assertSAMLImportedSPRelease,
  compileSAMLImportedSPRelease,
  destinationCatalogEntries,
  findRenamedAttributeDescriptors,
  resolveSAMLRuntimeIdentityMapping,
} from '../runtime-identity-mapping';

const destinationEntries = (
  mapping: { catalog?: { entries: Array<{ namespace: string; path: string }> } } | undefined
) => (mapping?.catalog?.entries ?? []).filter((entry) => entry.namespace === 'saml.attribute');

const IAL1_URI = 'https://example.org/assurance/IAL1';
const IAL2_URI = 'https://example.org/assurance/IAL2';
const env = {} as never;

function importedRelease(): SAMLRuntimeImportedSPRelease {
  const field = 'urn:oid:0.9.2342.19200300.100.1.3';
  const selector = {
    fieldMappingSetId: 'set-a',
    fieldMappingVersionId: 'version-a',
    destinationProfileId: 'profile-a',
    destinationFieldPolicies: { [field]: 'required' as const },
  };
  return {
    tenantId: 'tenant-a',
    entityId: 'https://sp.example.test',
    sourceSelector: selector,
    sourceBindingRef: {
      activationId: 'activation-a',
      fieldMappingSetId: 'set-a',
      fieldMappingVersionId: 'version-a',
      mappingSnapshotHash: 'hash-a',
      destinationProfileId: 'profile-a',
      destinationProfileVersionId: 'profile-version-a',
    },
    binding: withExplicitMappingGraphs(
      {
        id: 'activation-a',
        role: 'idp',
        tenantId: 'tenant-a',
        localEntityId: 'https://tenant-a.example.test/saml/idp/metadata',
        partnerEntityId: 'https://sp.example.test',
        fieldMappingSetId: 'set-a',
        fieldMappingVersionId: 'version-a',
        mappingSnapshotHash: 'hash-a',
        destinationProfileId: 'profile-a',
        destinationProfileIds: ['profile-a'],
        destinationFieldPolicies: selector.destinationFieldPolicies,
        catalog: { identity: { id: 'catalog-a', contentHash: 'hash-a' }, entries: [] },
        edges: [
          {
            id: 'edge-a',
            sourceRef: { side: 'source', namespace: 'authrim.profile', path: 'email' },
            targetRef: { side: 'destination', namespace: 'saml.attribute', path: field },
          },
        ],
        transforms: [],
        validationRules: [],
        fieldMappingSet: { id: 'version-a', rules: [] },
      },
      true
    ),
    destinationProfile: {
      profileId: 'profile-a',
      profileVersionId: 'profile-version-a',
      destinationType: 'saml',
      fields: [
        {
          key: field,
          label: 'mail',
          required: false,
          nullable: false,
          classification: 'pii',
          surfaces: [],
          requiredScopes: [],
          valueType: 'string',
          valueMultiplicity: 'single',
          allowedValues: [],
        },
      ],
    },
  };
}

describe('portable imported SAML release boundary', () => {
  const context = {
    tenantId: 'tenant-a',
    spEntityId: 'https://sp.example.test',
    idpEntityId: 'https://tenant-a.example.test/saml/idp/metadata',
  };

  it('accepts only a single compiled binding for the exact selected SP', () => {
    const release = importedRelease();
    expect(
      assertSAMLImportedSPRelease(release, {
        ...context,
        sourceSelector: release.sourceSelector ?? undefined,
      })
    ).toBe(release.binding);

    const nested = importedRelease();
    (nested.binding as Record<string, unknown>).bindings = [
      withExplicitMappingGraphs(
        { ...(nested.binding as Record<string, unknown>), edges: [] },
        true
      ),
    ];
    expect(() =>
      assertSAMLImportedSPRelease(nested, {
        ...context,
        sourceSelector: nested.sourceSelector ?? undefined,
      })
    ).toThrow('saml_idp_runtime_imported_release_invalid');

    const defaultBinding = importedRelease();
    (defaultBinding.binding as Record<string, unknown>).defaultBinding = defaultBinding.binding;
    expect(() =>
      assertSAMLImportedSPRelease(defaultBinding, {
        ...context,
        sourceSelector: defaultBinding.sourceSelector ?? undefined,
      })
    ).toThrow('saml_idp_runtime_imported_release_invalid');
  });

  it('refuses a persistent_identifier step in any graph of an imported release', () => {
    const step = { id: 's', operation: 'persistent_identifier', inputEdgeIds: [], parameters: {} };
    for (const place of ['transforms', 'nameId', 'otherGraph']) {
      const release = importedRelease();
      const binding = release.binding as Record<string, unknown>;
      if (place === 'transforms') binding.transforms = [step];
      else
        binding[place] = withExplicitMappingGraphs(
          { edges: [], transforms: [step], validationRules: [] },
          true
        );
      expect(
        () =>
          assertSAMLImportedSPRelease(release, {
            ...context,
            sourceSelector: release.sourceSelector ?? undefined,
          }),
        place
      ).toThrow('saml_idp_runtime_imported_release_invalid');
    }
  });

  it('rejects incomplete release policy and output attribute renaming', () => {
    const incomplete = importedRelease();
    const selector = incomplete.sourceSelector as NonNullable<typeof incomplete.sourceSelector>;
    selector.destinationFieldPolicies = {};
    (incomplete.binding as Record<string, unknown>).destinationFieldPolicies = {};
    expect(() =>
      assertSAMLImportedSPRelease(incomplete, {
        ...context,
        sourceSelector: incomplete.sourceSelector ?? undefined,
      })
    ).toThrow('saml_idp_runtime_imported_release_invalid');

    const renamed = importedRelease();
    const descriptors = {
      [renamed.destinationProfile.fields[0].key]: { name: 'lower_classification_field' },
    };
    (renamed.sourceSelector as Record<string, unknown>).attributeDescriptors = descriptors;
    (renamed.binding as Record<string, unknown>).attributeDescriptors = descriptors;
    expect(() =>
      assertSAMLImportedSPRelease(renamed, {
        ...context,
        sourceSelector: renamed.sourceSelector ?? undefined,
      })
    ).toThrow('saml_idp_runtime_imported_release_invalid');
  });

  it('rejects imported tenant, provider, version, and profile mismatches', () => {
    const wrongTenant = importedRelease();
    wrongTenant.tenantId = 'tenant-b';
    expect(() =>
      assertSAMLImportedSPRelease(wrongTenant, {
        ...context,
        sourceSelector: wrongTenant.sourceSelector ?? undefined,
      })
    ).toThrow('saml_idp_runtime_imported_release_invalid');

    const wrongProvider = importedRelease();
    (wrongProvider.binding as Record<string, unknown>).partnerEntityId =
      'https://other-sp.example.test';
    expect(() =>
      assertSAMLImportedSPRelease(wrongProvider, {
        ...context,
        sourceSelector: wrongProvider.sourceSelector ?? undefined,
      })
    ).toThrow('saml_idp_runtime_imported_release_invalid');

    const wrongVersion = importedRelease();
    (wrongVersion.binding as Record<string, unknown>).fieldMappingVersionId = 'other-version';
    expect(() =>
      assertSAMLImportedSPRelease(wrongVersion, {
        ...context,
        sourceSelector: wrongVersion.sourceSelector ?? undefined,
      })
    ).toThrow('saml_idp_runtime_imported_release_invalid');

    const wrongProfile = importedRelease();
    wrongProfile.destinationProfile.profileVersionId = 'other-profile-version';
    expect(() =>
      assertSAMLImportedSPRelease(wrongProfile, {
        ...context,
        sourceSelector: wrongProfile.sourceSelector ?? undefined,
      })
    ).toThrow('saml_idp_runtime_imported_release_invalid');
  });
});

describe('destinationCatalogEntries', () => {
  const fields = [
    { key: 'a', classification: 'pii', valueMultiplicity: 'single' as const },
    { key: 'b', classification: 'public', valueMultiplicity: 'multi' as const },
    { key: 'c', classification: 'weird', valueMultiplicity: null },
  ];

  it('adds a destination-only entry for each policy key the profile lists', () => {
    const added = destinationCatalogEntries({
      namespace: 'saml.attribute',
      policyKeys: ['a', 'b', 'c'],
      profileFields: fields,
      existing: [],
    });
    expect(added).toEqual([
      expect.objectContaining({
        id: 'dest.saml.a',
        namespace: 'saml.attribute',
        path: 'a',
        cardinality: 'single',
        classification: 'pii',
        targetType: 'destination-only',
      }),
      expect.objectContaining({
        id: 'dest.saml.b',
        cardinality: 'multi',
        classification: 'public',
      }),
      // A classification the catalog does not know is the plain internal one.
      expect.objectContaining({
        id: 'dest.saml.c',
        cardinality: 'single',
        classification: 'internal',
      }),
    ]);
  });

  it('adds nothing for a key the profile does not list, or that has an entry already', () => {
    const existing = [
      {
        id: 'x',
        namespace: 'saml.attribute',
        path: 'a',
        valueType: 'string',
        cardinality: 'single' as const,
        classification: 'pii' as const,
        targetType: 'destination-only' as const,
      },
    ];
    const added = destinationCatalogEntries({
      namespace: 'saml.attribute',
      policyKeys: ['a', 'unlisted', 'b', 'b'],
      profileFields: fields,
      existing,
    });
    expect(added.map((entry) => entry.path)).toEqual(['b']);
  });

  it('uses the namespace it is given, so the entry matches the edge it serves', () => {
    const added = destinationCatalogEntries({
      namespace: 'vendor.saml',
      policyKeys: ['a'],
      profileFields: fields,
      existing: [],
    });
    expect(added[0]?.namespace).toBe('vendor.saml');
  });
});

describe('the identity mapping of an SP in a deployed tenant', () => {
  let evidence: EvidenceDb;

  beforeAll(async () => {
    evidence = await createEvidenceDb('user-a');
  });
  afterAll(() => undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    evidence.clearEvidence();
    evidence.resetReads();
    mocks.binding = productionBinding();
    mocks.admin = productionAdminAdapter();
    mocks.core = emptyCoreAdapter();
    mocks.resolveBinding.mockImplementation(async () => {
      const value = mocks.binding;
      if (!value || typeof value !== 'object') return null;
      return withExplicitMappingGraphs(Object.fromEntries(Object.entries(value)), true);
    });
    mocks.evidenceAdapter = evidence.adapter;
    mocks.getAdapter.mockImplementation(async () => mocks.evidenceAdapter);
    mocks.assuranceSettings = {
      'assurance.enabled': true,
      'assurance.ial_assurance_values': JSON.stringify({
        IAL1: [IAL1_URI],
        IAL2: [IAL2_URI, IAL1_URI],
      }),
    };
  });

  const resolve = (spConfig = productionSpConfig()) =>
    resolveSAMLRuntimeIdentityMapping(
      env,
      'tenant-a',
      'https://idp.example.test',
      spConfig as never
    );

  it('compiles the imported release through the same mapping path as CF issuance', async () => {
    const spConfig = productionSpConfig();
    const cfBinding = await resolve(spConfig);
    const imported = await compileSAMLImportedSPRelease({
      adminAdapter: mocks.admin as never,
      coreAdapter: mocks.core as never,
      tenantId: 'tenant-a',
      idpEntityId: 'https://idp.example.test',
      spConfig: spConfig as never,
    });
    expect(imported.binding).toMatchObject({
      ...cfBinding,
      mappingSnapshotHash: 'snapshot-hash',
      destinationProfileIds: [PRODUCTION_DESTINATION_PROFILE_ID],
    });
    expect(
      assertSAMLImportedSPRelease(imported, {
        tenantId: 'tenant-a',
        spEntityId: PRODUCTION_SP_ENTITY_ID,
        idpEntityId: 'https://idp.example.test',
        sourceSelector: spConfig.identityMapping,
      })
    ).toBe(imported.binding);
  });

  /** The last release the helper below made (its attributes, and which of them the SP requires). */
  let lastRelease: Awaited<ReturnType<typeof filterSamlAttributesByDestinationProfile>> | null =
    null;

  /** What the SSO endpoints do from the resolved mapping to the attributes released. */
  async function release(
    spConfig = productionSpConfig(),
    user = {
      id: 'user-a',
      email: 'user@example.test',
      family_name: 'Example',
      unlisted: 'private-value',
    }
  ) {
    const identityMapping = await resolve(spConfig);
    const subject = await withSAMLAssuranceAttributes(user, {
      requestScope: {},
      env,
      tenantId: 'tenant-a',
      userId: 'user-a',
      identityMapping,
      mappingContext: {
        role: 'idp',
        tenantId: 'tenant-a',
        localEntityId: 'https://idp.example.test',
        partnerEntityId: PRODUCTION_SP_ENTITY_ID,
      },
      onError: vi.fn(),
    });
    const built = buildSAMLAttributesForSPWithDiagnostics(subject, {
      ...spConfig,
      tenantId: 'tenant-a',
      localEntityId: 'https://idp.example.test',
      identityMapping,
    } as never);
    const filtered = await filterSamlAttributesByDestinationProfile({
      adminAdapter: mocks.admin as never,
      tenantId: 'tenant-a',
      profileId: identityMapping!.destinationProfileId!,
      fieldPolicies: identityMapping!.destinationFieldPolicies,
      releaseSafetyBinding: resolveSAMLIdentityMappingFieldMappingBinding(identityMapping!, {
        role: 'idp',
        tenantId: 'tenant-a',
        localEntityId: 'https://idp.example.test',
        partnerEntityId: PRODUCTION_SP_ENTITY_ID,
      }),
      attributes: built.attributes,
    });
    lastRelease = filtered;
    return filtered.attributes;
  }

  it('releases mail and the assurance values over the stored default canonical catalog', async () => {
    evidence.addEvidence('ev-1', 'IAL2');

    const attributes = await release();

    expect(attributes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: OID_MAIL, values: ['user@example.test'] }),
        expect.objectContaining({
          name: OID_EDU_PERSON_ASSURANCE,
          values: [IAL1_URI, IAL2_URI],
        }),
      ])
    );
  });

  it('asks for the canonical catalog’s entries, which the release judges its sources by', async () => {
    await resolve();
    expect(mocks.resolveBinding).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ resolveCanonicalCatalog: true })
    );
  });

  it('adds the destination entries to the catalog of the mapping, one per profile field of the policy', async () => {
    const mapping = await resolve();
    expect(
      destinationEntries(mapping)
        .map((entry) => entry.path)
        .sort()
    ).toEqual([OID_MAIL, OID_SURNAME, OID_EDU_PERSON_ASSURANCE, OID_ENTITLEMENT].sort());
    const assurance = mapping?.catalog?.entries.find(
      (entry) => entry.path === OID_EDU_PERSON_ASSURANCE
    );
    expect(assurance).toMatchObject({
      namespace: 'saml.attribute',
      cardinality: 'multi',
      classification: 'public',
      targetType: 'destination-only',
    });
  });

  it('offers an attribute the SP’s policy makes optional as an optional item: required-only approval leaves it out, an approval of everything releases it', async () => {
    evidence.addEvidence('ev-1', 'IAL2');
    const names = (await release()).map((attribute) => attribute.name);
    // The release no longer drops it on its own: the person's (or the SP's trust's) approval does.
    expect(names).toContain(OID_SURNAME);
    expect(lastRelease?.required.has(OID_SURNAME)).toBe(false);
    expect(lastRelease?.required.has(OID_MAIL)).toBe(true);

    const offered: SAMLAttributeRelease = {
      attributes: (lastRelease?.attributes ?? []) as SAMLAttributeRelease['attributes'],
      required: lastRelease?.required ?? new Set<string>(),
      labels: lastRelease?.labels ?? new Map<string, string>(),
      deferred: new Set<string>(),
      withheldScopedValues: [],
      optionalMissingAttributes: [],
    };
    const requiredOnly = applySAMLReleaseApproval(
      offered,
      [RELEASE_APPROVE_REQUIRED],
      EMAIL_FORMAT
    );
    expect(requiredOnly.ok).toBe(true);
    const requiredNames = requiredOnly.ok ? requiredOnly.attributes.map((a) => a.name) : [];
    expect(requiredNames).not.toContain(OID_SURNAME);
    expect(requiredNames).toContain(OID_MAIL);

    const everything = applySAMLReleaseApproval(offered, [RELEASE_APPROVE_ALL], EMAIL_FORMAT);
    expect(everything.ok && everything.attributes.map((a) => a.name)).toContain(OID_SURNAME);
  });

  it('does not release a hidden attribute, and does not read the evidence for a hidden assurance field', async () => {
    evidence.addEvidence('ev-1', 'IAL2');
    const attributes = await release(
      productionSpConfig({
        [OID_MAIL]: 'hidden',
        [OID_SURNAME]: 'optional',
        [OID_EDU_PERSON_ASSURANCE]: 'hidden',
        [OID_ENTITLEMENT]: 'optional',
      })
    );
    // Only the optional attribute that has a value is offered; nothing is required.
    expect(attributes.map((attribute) => attribute.name)).toEqual([OID_SURNAME]);
    expect(lastRelease?.required.size).toBe(0);
    expect(evidence.evidenceReads()).toBe(0);
  });

  it('keeps a required attribute without a value a failure', async () => {
    evidence.addEvidence('ev-1', 'IAL2');
    // The person has no email: mail is required, so nothing may be released without it.
    await expect(release(productionSpConfig(), { id: 'user-a' } as never)).rejects.toMatchObject({
      name: 'MissingRequiredSAMLAttributeError',
    });
  });

  it('keeps a required assurance attribute a failure while no values are configured', async () => {
    mocks.assuranceSettings = { 'assurance.enabled': true, 'assurance.ial_assurance_values': '{}' };
    await expect(release()).rejects.toMatchObject({ name: 'MissingRequiredSAMLAttributeError' });
    expect(evidence.evidenceReads()).toBe(0);
  });

  it('changes nothing for an SP without a release policy: no profile read, no entries added', async () => {
    const admin = productionAdminAdapter();
    const queryOne = vi.fn(admin.queryOne);
    mocks.admin = { ...admin, queryOne };
    const spConfig = productionSpConfig({}) as { identityMapping: Record<string, unknown> };
    delete spConfig.identityMapping.destinationFieldPolicies;
    const mapping = await resolve(spConfig as never);
    expect(queryOne).not.toHaveBeenCalled();
    expect(mapping?.catalog?.entries).toEqual(seededCanonicalEntries());
  });

  describe('an SP the federation resolves at sign-in (a mapping set, no release policy)', () => {
    const federationSpConfig = () => {
      const spConfig = productionSpConfig(
        {},
        {
          aggregateImport: {
            aggregateEntityId: PRODUCTION_SP_ENTITY_ID,
            federationTrustProfileId: 'federation_trust_source_00000000',
            verification: { status: 'verified', policy: 'strict' },
            runtimeResolved: true,
          },
        }
      ) as { identityMapping: Record<string, unknown> };
      delete spConfig.identityMapping.destinationFieldPolicies;
      return spConfig;
    };

    it('takes the profile’s own fields as its policy (a SAML profile requires none: all optional)', async () => {
      const mapping = await resolve(federationSpConfig() as never);
      expect(mapping?.destinationFieldPolicies).toEqual({
        [OID_MAIL]: 'optional',
        [OID_SURNAME]: 'optional',
        [OID_EDU_PERSON_ASSURANCE]: 'optional',
        [OID_ENTITLEMENT]: 'optional',
      });
      expect(
        destinationEntries(mapping)
          .map((entry) => entry.path)
          .sort()
      ).toEqual([OID_MAIL, OID_SURNAME, OID_EDU_PERSON_ASSURANCE, OID_ENTITLEMENT].sort());
    });

    it('offers mail as an optional item, which an SP without a policy would drop: required-only approval sends nothing, choosing it sends it', async () => {
      const released = await release(federationSpConfig() as never);
      expect(released.map((attribute) => attribute.name)).toContain(OID_MAIL);
      expect(lastRelease?.required).toEqual(new Set());
      const offered: SAMLAttributeRelease = {
        attributes: released,
        required: new Set<string>(),
        labels: lastRelease?.labels ?? new Map<string, string>(),
        deferred: new Set<string>(),
        withheldScopedValues: [],
        optionalMissingAttributes: [],
      };
      const requiredOnly = applySAMLReleaseApproval(
        offered,
        [RELEASE_APPROVE_REQUIRED],
        EMAIL_FORMAT
      );
      expect(requiredOnly).toEqual({ ok: true, attributes: [] });
      const chosen = applySAMLReleaseApproval(
        offered,
        [samlNameIdItemKey(EMAIL_FORMAT), samlAttributeItemKey({ name: OID_MAIL })],
        EMAIL_FORMAT
      );
      expect(chosen.ok && chosen.attributes.map((attribute) => attribute.name)).toEqual([OID_MAIL]);
    });

    it('releases the attributes the federation requires as required, and ignores names the profile lacks', async () => {
      const spConfig = federationSpConfig();
      spConfig.identityMapping.federationRequiredAttributes = [OID_MAIL, 'urn:oid:not-in-profile'];
      const mapping = await resolve(spConfig as never);
      expect(mapping?.destinationFieldPolicies).toEqual({
        [OID_MAIL]: 'required',
        [OID_SURNAME]: 'optional',
        [OID_EDU_PERSON_ASSURANCE]: 'optional',
        [OID_ENTITLEMENT]: 'optional',
      });
      const released = await release(spConfig as never);
      expect(released.map((attribute) => attribute.name)).toContain(OID_MAIL);
      expect(lastRelease?.required.has(OID_MAIL)).toBe(true);
      expect(lastRelease?.required.has(OID_SURNAME)).toBe(false);
    });

    it('ignores federation-required names on a stored provider (no mark)', async () => {
      const spConfig = federationSpConfig() as unknown as {
        aggregateImport: Record<string, unknown>;
        identityMapping: Record<string, unknown>;
      };
      delete spConfig.aggregateImport.runtimeResolved;
      spConfig.identityMapping.federationRequiredAttributes = [OID_MAIL];
      const mapping = await resolve(spConfig as never);
      expect(mapping?.destinationFieldPolicies).toBeUndefined();
    });

    it('gives nothing to a stored provider made from the federation (no mark), as before', async () => {
      const spConfig = federationSpConfig() as unknown as {
        aggregateImport: Record<string, unknown>;
      };
      delete spConfig.aggregateImport.runtimeResolved;
      const mapping = await resolve(spConfig as never);
      expect(mapping?.destinationFieldPolicies).toBeUndefined();
      expect(mapping?.catalog?.entries).toEqual(seededCanonicalEntries());
    });

    it('keeps a policy the SP carries, so a materialized SP is not changed', async () => {
      const spConfig = productionSpConfig(
        { [OID_MAIL]: 'hidden' },
        {
          aggregateImport: { aggregateEntityId: PRODUCTION_SP_ENTITY_ID },
        }
      );
      const mapping = await resolve(spConfig);
      expect(mapping?.destinationFieldPolicies).toEqual({ [OID_MAIL]: 'hidden' });
    });

    it('still adds nothing when the profile cannot be read', async () => {
      mocks.admin = { ...productionAdminAdapter(), queryOne: async () => null };
      const mapping = await resolve(federationSpConfig() as never);
      expect(mapping?.destinationFieldPolicies).toBeUndefined();
      expect(destinationEntries(mapping)).toEqual([]);
    });
  });

  it('adds nothing when the destination profile cannot be read, leaving the release to fail as before', async () => {
    mocks.admin = { ...productionAdminAdapter(), queryOne: async () => null };
    const mapping = await resolve();
    expect(destinationEntries(mapping)).toEqual([]);
  });

  it('adds nothing for a policy field the profile does not list', async () => {
    mocks.admin = productionAdminAdapter({
      ...PRODUCTION_DESTINATION_SCHEMA,
      attributes: PRODUCTION_DESTINATION_SCHEMA.attributes.filter(
        (attribute) => attribute.name === OID_MAIL
      ),
    });
    const mapping = await resolve();
    expect(destinationEntries(mapping).map((entry) => entry.path)).toEqual([OID_MAIL]);
  });

  describe('a set that holds the rules of both directions (the shape the Admin UI saves)', () => {
    const outputOf = (attributes: Array<{ name: string; values: string[] }>) =>
      attributes.map((attribute) => [attribute.name, attribute.values]);

    it('releases the same attributes whether or not it also holds the rules that bring a source profile in', async () => {
      evidence.addEvidence('ev-1', 'IAL2');
      mocks.binding = productionBinding({ withInputEdges: false });
      const withoutInput = outputOf(await release());
      mocks.binding = productionBinding({ withInputEdges: true });
      const withInput = outputOf(await release());

      expect(withInput).toEqual(withoutInput);
      expect(withInput).toEqual(
        expect.arrayContaining([
          [OID_MAIL, ['user@example.test']],
          [OID_EDU_PERSON_ASSURANCE, [IAL1_URI, IAL2_URI]],
        ])
      );
    });

    it('runs only the edges that release: the source profile’s rules are not part of the mapping', async () => {
      mocks.binding = productionBinding({ withInputEdges: true });
      const mapping = await resolve();
      expect(mapping?.edges?.map((edge) => edge.id)).toEqual(
        PRODUCTION_EDGES.map((edge) => edge.id)
      );
    });

    it('is not stopped by an input rule whose source the canonical catalog does not describe', async () => {
      evidence.addEvidence('ev-1', 'IAL2');
      mocks.binding = productionBinding({ withInputEdges: true });
      await expect(release()).resolves.toBeDefined();
    });

    it('still refuses an edge that releases from a source it cannot classify', async () => {
      mocks.binding = withExplicitMappingGraphs(
        {
          ...productionBinding({ withInputEdges: true }),
          edges: [
            ...PRODUCTION_INPUT_EDGES,
            {
              id: 'edge_unlisted',
              sourceRef: { side: 'source', namespace: 'authrim.claim', path: 'unlisted' },
              targetRef: {
                side: 'destination',
                namespace: 'saml.attribute',
                path: OID_EDU_PERSON_ASSURANCE,
              },
            },
          ],
        },
        true
      );
      await expect(
        release(
          productionSpConfig({
            [OID_MAIL]: 'optional',
            [OID_SURNAME]: 'optional',
            [OID_EDU_PERSON_ASSURANCE]: 'required',
            [OID_ENTITLEMENT]: 'optional',
          })
        )
      ).rejects.toMatchObject({ reason: 'source_classification_unknown' });
    });

    it('still refuses one catalog entry id for two reads among the edges that release', async () => {
      mocks.binding = withExplicitMappingGraphs(
        {
          ...productionBinding({ withInputEdges: true }),
          edges: [
            ...PRODUCTION_INPUT_EDGES,
            {
              id: 'e1',
              sourceRef: {
                side: 'source',
                namespace: 'authrim.profile',
                path: 'email',
                catalogEntryId: 'field.canonical.locale',
              },
              targetRef: { side: 'destination', namespace: 'saml.attribute', path: 'urn:oid:x' },
            },
            {
              id: 'e2',
              sourceRef: {
                side: 'source',
                namespace: 'authrim.profile',
                path: 'locale',
                catalogEntryId: 'field.canonical.locale',
              },
              targetRef: {
                side: 'destination',
                namespace: 'saml.attribute',
                path: OID_EDU_PERSON_ASSURANCE,
              },
            },
          ],
        },
        true
      );
      await expect(
        release(productionSpConfig(), { id: 'user-a', email: 'a@b.c', locale: 'ja' } as never)
      ).rejects.toMatchObject({ name: 'SAMLIdentityMappingRuntimeError' });
    });
  });

  describe('validation rules of a set that holds both directions', () => {
    const requiredCritical = (field: Record<string, unknown>) => ({
      id: `validation_${String(field.path)}`,
      kind: 'required',
      targetRef: field,
      defaultSeverity: 'critical',
    });
    const inputSideRequired = requiredCritical({
      side: 'source',
      namespace: 'scim.attribute',
      path: 'userName',
    });
    const outputSideRequired = requiredCritical({
      side: 'source',
      namespace: 'authrim.profile',
      path: 'email',
      catalogEntryId: 'field.canonical.email',
    });

    it('does not apply a required rule on the source profile’s field to the SAML release', async () => {
      evidence.addEvidence('ev-1', 'IAL2');
      mocks.binding = productionBinding({ validationRules: [inputSideRequired] });
      // The subject has no userName: the rule is about what the source profile brings in.
      const attributes = await release();
      expect(attributes.map((attribute) => attribute.name)).toEqual(
        expect.arrayContaining([OID_MAIL, OID_EDU_PERSON_ASSURANCE])
      );
      expect((await resolve())?.validationRules).toEqual([]);
    });

    it('still applies a required rule on a field the release reads: a missing value is refused', async () => {
      evidence.addEvidence('ev-1', 'IAL2');
      mocks.binding = productionBinding({
        validationRules: [outputSideRequired, inputSideRequired],
      });
      expect((await resolve())?.validationRules).toEqual([outputSideRequired]);
      await expect(release(productionSpConfig(), { id: 'user-a' } as never)).rejects.toMatchObject({
        name: 'SAMLIdentityMappingRuntimeError',
      });
      await expect(release()).resolves.toBeDefined();
    });

    it('does not mistake the destination attribute for the source attribute of the same name: the input rule’s validation stays out', async () => {
      evidence.addEvidence('ev-1', 'IAL2');
      mocks.binding = withExplicitMappingGraphs(
        {
          ...productionBinding({ validationRules: [PRODUCTION_SAML_INPUT_REQUIRED_RULE] }),
          edges: [PRODUCTION_SAML_INPUT_EDGE, ...PRODUCTION_EDGES],
        },
        true
      );
      expect((await resolve())?.validationRules).toEqual([]);
      // The subject has the email (and no saml.attribute source): the attribute is released.
      const attributes = await release();
      expect(attributes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: OID_MAIL, values: ['user@example.test'] }),
        ])
      );
    });

    it('keeps a rule that names a field no edge uses', async () => {
      const unknown = requiredCritical({ side: 'source', namespace: 'somewhere.else', path: 'x' });
      mocks.binding = productionBinding({ validationRules: [unknown] });
      expect((await resolve())?.validationRules).toEqual([unknown]);
    });
  });

  describe('fields named like members of Object.prototype', () => {
    const odd = ['constructor', '__proto__', 'toString', 'hasOwnProperty'].map((path) => ({
      id: `field.canonical.${path}`,
      namespace: 'authrim.canonical',
      path,
      valueType: 'string',
      cardinality: 'single' as const,
      classification: 'internal' as const,
      targetType: 'canonical' as const,
    }));

    it('in the catalog, unused, do not stop a release that uses other fields', async () => {
      evidence.addEvidence('ev-1', 'IAL2');
      mocks.binding = {
        ...productionBinding(),
        catalog: {
          ...productionBinding().catalog,
          entries: [...seededCanonicalEntries(), ...odd],
        },
      };
      await expect(release()).resolves.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: OID_MAIL })])
      );
    });

    it('as a destination field are named as they are, and are not taken for a renaming', async () => {
      const identityMapping = withExplicitMappingGraphs(
        {
          role: 'idp' as const,
          tenantId: 'tenant-a',
          localEntityId: 'https://idp.example.test',
          partnerEntityId: PRODUCTION_SP_ENTITY_ID,
          catalog: {
            identity: { id: 'c', version: '1', contentHash: 'h', compatibilityRange: '*' },
            entries: [
              {
                id: 'dest.constructor',
                namespace: 'saml.attribute',
                path: 'constructor',
                valueType: 'string',
                cardinality: 'single' as const,
                classification: 'internal' as const,
                targetType: 'destination-only' as const,
              },
            ],
          },
          edges: [
            {
              id: 'e',
              sourceRef: { side: 'source' as const, namespace: 'authrim.profile', path: 'email' },
              targetRef: {
                side: 'destination' as const,
                namespace: 'saml.attribute',
                path: 'constructor',
              },
            },
          ],
          attributeDescriptors: { [OID_MAIL]: { friendlyName: 'mail' } },
        },
        true
      );
      const { attributes } = buildSAMLAttributesForSPWithDiagnostics(
        { id: 'user-a', email: 'a@b.c' } as never,
        {
          attributeMapping: {},
          ...identityMapping,
          entityId: PRODUCTION_SP_ENTITY_ID,
          identityMapping,
        } as never
      );
      expect(attributes.map((attribute) => attribute.name)).toEqual(['constructor']);
      expect(
        findRenamedAttributeDescriptors(
          [{ namespace: 'saml.attribute', path: 'constructor' }],
          identityMapping.attributeDescriptors
        )
      ).toEqual([]);
    });

    it('are not read from the subject’s prototype', async () => {
      const read = (path: string) =>
        buildSAMLAttributesForSPWithDiagnostics({ id: 'user-a' }, {
          attributeMapping: {},
          tenantId: 'tenant-a',
          localEntityId: 'https://idp.example.test',
          entityId: PRODUCTION_SP_ENTITY_ID,
          identityMapping: withExplicitMappingGraphs(
            {
              role: 'idp',
              tenantId: 'tenant-a',
              localEntityId: 'https://idp.example.test',
              partnerEntityId: PRODUCTION_SP_ENTITY_ID,
              catalog: {
                identity: { id: 'c', version: '1', contentHash: 'h', compatibilityRange: '*' },
                entries: [
                  {
                    id: 'dest.x',
                    namespace: 'saml.attribute',
                    path: 'x',
                    valueType: 'string',
                    cardinality: 'single',
                    classification: 'internal',
                    targetType: 'destination-only',
                  },
                ],
              },
              edges: [
                {
                  id: 'e',
                  sourceRef: { side: 'source', namespace: 'authrim.profile', path },
                  targetRef: { side: 'destination', namespace: 'saml.attribute', path: 'x' },
                },
              ],
            },
            true
          ),
        } as never).attributes;
      for (const path of ['constructor', '__proto__.polluted', 'toString', 'constructor.name']) {
        expect(read(path)).toEqual([]);
      }
    });
  });

  describe('two spellings of one place', () => {
    const custom = (id: string, namespace: string, path: string, classification: string) => ({
      id,
      namespace,
      path,
      valueType: 'string',
      cardinality: 'single' as const,
      classification,
      targetType: 'custom' as const,
    });

    it('are one place: custom_claims.x under the profile is customClaims.x, and its classification is the stricter entry’s', async () => {
      mocks.binding = withExplicitMappingGraphs(
        {
          ...productionBinding(),
          catalog: {
            ...productionBinding().catalog,
            entries: [
              ...seededCanonicalEntries(),
              custom('entry.public', 'authrim.profile', 'custom_claims.entitlement', 'public'),
              custom('entry.secret', 'authrim.custom_claims', 'entitlement', 'secret'),
            ],
          },
          edges: [
            {
              id: 'e',
              sourceRef: {
                side: 'source',
                namespace: 'authrim.profile',
                path: 'custom_claims.entitlement',
                catalogEntryId: 'entry.public',
              },
              targetRef: {
                side: 'destination',
                namespace: 'saml.attribute',
                path: OID_EDU_PERSON_ASSURANCE,
              },
            },
          ],
        },
        true
      );
      // The value released is customClaims.entitlement (the secret one).
      const user = { id: 'user-a', customClaims: { entitlement: 'confidential' } } as never;
      await expect(
        release(
          productionSpConfig({
            [OID_MAIL]: 'optional',
            [OID_SURNAME]: 'optional',
            [OID_EDU_PERSON_ASSURANCE]: 'required',
            [OID_ENTITLEMENT]: 'optional',
          }),
          user
        )
      ).rejects.toMatchObject({
        name: 'RuntimeIdentityMappingReleaseSafetyError',
        reason: 'classification_lowered',
      });
    });

    it('are read as one value: custom_claims.x, customClaims.x and the sub / user_id aliases', async () => {
      const read = async (path: string, user: Record<string, unknown>) => {
        const identityMapping = withExplicitMappingGraphs(
          {
            role: 'idp' as const,
            tenantId: 'tenant-a',
            localEntityId: 'https://idp.example.test',
            partnerEntityId: PRODUCTION_SP_ENTITY_ID,
            catalog: {
              identity: { id: 'c', version: '1', contentHash: 'h', compatibilityRange: '*' },
              entries: [
                {
                  id: 'dest.x',
                  namespace: 'saml.attribute',
                  path: 'x',
                  valueType: 'string',
                  cardinality: 'single' as const,
                  classification: 'internal' as const,
                  targetType: 'destination-only' as const,
                },
              ],
            },
            edges: [
              {
                id: 'e',
                sourceRef: { side: 'source' as const, namespace: 'authrim.profile', path },
                targetRef: { side: 'destination' as const, namespace: 'saml.attribute', path: 'x' },
              },
            ],
          },
          true
        );
        return buildSAMLAttributesForSPWithDiagnostics(
          user as never,
          {
            attributeMapping: {},
            ...identityMapping,
            entityId: PRODUCTION_SP_ENTITY_ID,
            identityMapping,
          } as never
        ).attributes.map((attribute) => attribute.values);
      };
      const user = { id: 'user-a', customClaims: { x: 'one' }, customFields: { y: 'two' } };
      expect(await read('custom_claims.x', user)).toEqual([['one']]);
      expect(await read('customClaims.x', user)).toEqual([['one']]);
      expect(await read('custom_fields.y', user)).toEqual([['two']]);
      expect(await read('sub', user)).toEqual([['user-a']]);
      expect(await read('user_id', user)).toEqual([['user-a']]);
    });

    it('read a tenant-defined field from the prepared tenant fields, never from the custom claims', async () => {
      const read = async (
        path: string,
        entryId: string,
        user: SAMLAttributeSubject,
        namespace = 'authrim.canonical',
        byAlias = false,
        aliased = byAlias
      ) => {
        const identityMapping = withExplicitMappingGraphs(
          {
            role: 'idp' as const,
            tenantId: 'tenant-a',
            localEntityId: 'https://idp.example.test',
            partnerEntityId: PRODUCTION_SP_ENTITY_ID,
            catalog: {
              identity: { id: 'c', version: '1', contentHash: 'h', compatibilityRange: '*' },
              entries: [
                {
                  id: entryId,
                  namespace: 'authrim.canonical',
                  path,
                  ...(aliased ? { aliases: [{ namespace, path }] } : {}),
                  valueType: 'string',
                  cardinality: 'single' as const,
                  classification: 'internal' as const,
                  targetType: 'canonical' as const,
                },
                {
                  id: 'dest.x',
                  namespace: 'saml.attribute',
                  path: 'x',
                  valueType: 'string',
                  cardinality: 'single' as const,
                  classification: 'internal' as const,
                  targetType: 'destination-only' as const,
                },
              ],
            },
            edges: [
              {
                id: 'e',
                sourceRef: {
                  side: 'source' as const,
                  namespace,
                  path,
                  ...(byAlias ? {} : { catalogEntryId: entryId }),
                },
                targetRef: { side: 'destination' as const, namespace: 'saml.attribute', path: 'x' },
              },
            ],
          },
          true
        );
        return buildSAMLAttributesForSPWithDiagnostics(user, {
          attributeMapping: {},
          ...identityMapping,
          entityId: PRODUCTION_SP_ENTITY_ID,
          identityMapping,
        }).attributes.map((attribute) => attribute.values);
      };
      const user: SAMLAttributeSubject = {
        id: 'user-a',
        email: 'a@b.c',
        customClaims: { affiliation: 'shadow', unit: 'shadow' },
        customFields: { department: 'shadow' },
        tenantFields: {
          affiliation: 'student',
          department: 'library',
          email: 'shadow@example.test',
          locale: 'ja',
          uid: 'u-1',
          created_at: '2020-01-01',
        },
      };
      // The tenant's fields (entries made from its schemas), from the prepared values.
      expect(await read('affiliation', 'field.canonical.affiliation', user)).toEqual([['student']]);
      expect(await read('department', 'field.canonical.department', user)).toEqual([['library']]);
      // By the alias the catalog gives the field too, when the reference names the entry, and
      // when it names only the alias (the runtime's entries carry `oidc:<key>`).
      expect(
        await read('affiliation', 'field.canonical.affiliation', user, 'oidc', false, true)
      ).toEqual([['student']]);
      // The runtime's entries carry no alias: the `oidc:<key>` form is known as the field's.
      expect(await read('affiliation', 'field.canonical.affiliation', user, 'oidc')).toEqual([
        ['student'],
      ]);
      expect(await read('affiliation', 'field.canonical.affiliation', user, 'oidc', true)).toEqual([
        ['student'],
      ]);
      // A reference into the custom fields that carries the field's id names another place: it
      // reads nothing by the field's key.
      expect(
        await read('affiliation', 'field.canonical.affiliation', user, 'authrim.custom_fields')
      ).toEqual([]);
      // The subject's own key wins over a tenant field of the same name.
      expect(await read('email', 'field.canonical.email', user)).toEqual([['a@b.c']]);
      // A standard canonical field the subject lacks is not filled from a tenant field, though
      // the seeded catalog gives it an entry of the same id form.
      expect(await read('locale', 'field.canonical.locale', user)).toEqual([]);
      // A tenant's own `uid` field is one; the system's uid (`authrim.system:uid`) reads the id.
      expect(await read('uid', 'field.canonical.uid', user)).toEqual([['u-1']]);
      expect(await read('uid', 'field.canonical.uid', user, 'authrim.system')).toEqual([
        ['user-a'],
      ]);
      // A system reference that carries the field's id names another place: it reads nothing,
      // whatever alias a saved catalog gives the entry.
      expect(
        await read('affiliation', 'field.canonical.affiliation', user, 'authrim.system')
      ).toEqual([]);
      expect(
        await read(
          'affiliation',
          'field.canonical.affiliation',
          user,
          'authrim.system',
          false,
          true
        )
      ).toEqual([]);
      // A tenant's own `created_at` is one (the seed has no such canonical entry); the system's
      // is `authrim.profile:created_at` (`system.identity.created_at`), which reads another place.
      expect(await read('created_at', 'field.canonical.created_at', user)).toEqual([
        ['2020-01-01'],
      ]);
      expect(
        await read('created_at', 'system.identity.created_at', user, 'authrim.profile')
      ).toEqual([]);
      // One id named both for the tenant field and for a system read is a conflict, in either
      // order: the values are matched by id.
      const sameId = (namespace: string) => ({
        side: 'source' as const,
        namespace,
        path: 'affiliation',
        catalogEntryId: 'field.canonical.affiliation',
      });
      const tenantCatalog = {
        identity: { id: 'c', version: '1', contentHash: 'h', compatibilityRange: '*' },
        entries: [
          {
            id: 'field.canonical.affiliation',
            namespace: 'authrim.canonical',
            path: 'affiliation',
            valueType: 'string',
            cardinality: 'single' as const,
            classification: 'internal' as const,
            targetType: 'canonical' as const,
          },
        ],
      };
      const target = (path: string) => ({
        side: 'destination' as const,
        namespace: 'saml.attribute',
        path,
      });
      for (const order of [
        ['authrim.canonical', 'authrim.system'],
        ['authrim.system', 'authrim.canonical'],
      ]) {
        expect(() =>
          buildIdentityMappingSourceValues(
            user,
            order.map((namespace, index) => ({
              id: `e${index}`,
              sourceRef: sameId(namespace),
              targetRef: target(`x${index}`),
            })),
            tenantCatalog
          )
        ).toThrow();
      }
      // So is one place (`oidc:affiliation`) named with the tenant field's id and without any
      // id: a reference without an id is matched to the value by place, in either order.
      const samePlace = (withId: boolean) => ({
        side: 'source' as const,
        namespace: 'oidc',
        path: 'affiliation',
        ...(withId ? { catalogEntryId: 'field.canonical.affiliation' } : {}),
      });
      const twoEntries = {
        ...tenantCatalog,
        entries: [
          ...tenantCatalog.entries,
          {
            id: 'oidc.affiliation',
            namespace: 'oidc',
            path: 'affiliation',
            valueType: 'string',
            cardinality: 'single' as const,
            classification: 'internal' as const,
            targetType: 'canonical' as const,
          },
        ],
      };
      for (const order of [
        [true, false],
        [false, true],
      ]) {
        expect(() =>
          buildIdentityMappingSourceValues(
            user,
            order.map((withId, index) => ({
              id: `p${index}`,
              sourceRef: samePlace(withId),
              targetRef: target(`y${index}`),
            })),
            twoEntries
          )
        ).toThrow();
      }
      // Without the tenant's fields (no owner, the platform's mapping, an SP-carried one), or
      // with none for this field, every reference reads the subject as before: the same edges
      // are no conflict, and both read nothing.
      const { tenantFields: _unused, ...withoutFields } = user;
      for (const subject of [
        withoutFields,
        { ...withoutFields, tenantFields: { department: 'x' } },
      ]) {
        expect(
          buildIdentityMappingSourceValues(
            subject,
            [true, false].map((withId, index) => ({
              id: `p${index}`,
              sourceRef: samePlace(withId),
              targetRef: target(`y${index}`),
            })),
            twoEntries
          ).map((envelope) => envelope.value)
        ).toEqual([undefined, undefined]);
      }
      // The custom claims and custom fields are never read by a canonical key.
      expect(await read('unit', 'field.canonical.unit', user)).toEqual([]);
      // The prepared values are no place of their own: a path into them reads nothing.
      expect(
        buildIdentityMappingSourceValues(
          user,
          [
            {
              id: 'direct',
              sourceRef: {
                side: 'source' as const,
                namespace: 'authrim.profile',
                path: 'tenantFields.affiliation',
              },
              targetRef: { side: 'destination' as const, namespace: 'saml.attribute', path: 'x' },
            },
          ],
          {
            identity: { id: 'c', version: '1', contentHash: 'h', compatibilityRange: '*' },
            entries: [],
          }
        ).map((envelope) => envelope.value)
      ).toEqual([undefined]);
    });
  });

  describe('what a mapping may release, and from what', () => {
    const edgeFrom = (source: Record<string, unknown>, target: string) => ({
      id: `edge_${target}`,
      sourceRef: { side: 'source', ...source },
      targetRef: { side: 'destination', namespace: 'saml.attribute', path: target },
    });
    const useEdges = (...edges: ReturnType<typeof edgeFrom>[]) => {
      mocks.binding = withExplicitMappingGraphs({ ...productionBinding(), edges }, true);
    };
    const required = (...keys: string[]) =>
      productionSpConfig(
        Object.fromEntries(
          [OID_MAIL, OID_SURNAME, OID_EDU_PERSON_ASSURANCE, OID_ENTITLEMENT].map((key) => [
            key,
            keys.includes(key) ? 'required' : 'optional',
          ])
        ) as never
      );
    const unknownSource = {
      name: 'RuntimeIdentityMappingReleaseSafetyError',
      reason: 'source_classification_unknown',
    };

    describe('an attribute descriptor that renames the attribute', () => {
      it('is refused: the release policy and classification are by profile field', async () => {
        const spConfig = productionSpConfig(undefined, {
          identityMapping: {
            ...productionSpConfig().identityMapping,
            attributeDescriptors: { [OID_MAIL]: { name: OID_ENTITLEMENT } },
          },
        });
        await expect(resolve(spConfig)).rejects.toMatchObject({
          name: 'SAMLIdentityMappingRuntimeError',
          reasons: [expect.objectContaining({ code: 'policy.attribute_descriptor_renames_field' })],
        });
      });

      it('is refused whichever key names it', async () => {
        for (const key of ['saml.attribute:' + OID_MAIL, OID_MAIL]) {
          const spConfig = productionSpConfig(undefined, {
            identityMapping: {
              ...productionSpConfig().identityMapping,
              attributeDescriptors: { [key]: { name: 'something-else' } },
            },
          });
          await expect(resolve(spConfig)).rejects.toMatchObject({
            name: 'SAMLIdentityMappingRuntimeError',
          });
        }
      });

      it('may restate the name, and may set the friendly name and format', async () => {
        const spConfig = productionSpConfig(undefined, {
          identityMapping: {
            ...productionSpConfig().identityMapping,
            attributeDescriptors: {
              [OID_MAIL]: { name: OID_MAIL, friendlyName: 'mail' },
              [OID_SURNAME]: { friendlyName: 'sn' },
            },
          },
        });
        await expect(resolve(spConfig)).resolves.toBeDefined();
      });
    });

    describe('a source whose classification cannot be told', () => {
      it.each([
        ['a place no catalog entry describes', { namespace: 'authrim.claim', path: 'unlisted' }],
        [
          'an entry that describes another path than the one it reads',
          {
            namespace: 'authrim.profile',
            path: 'email',
            catalogEntryId: 'field.canonical.locale',
          },
        ],
        [
          'an entry the catalog does not have',
          {
            namespace: 'authrim.profile',
            path: 'email',
            catalogEntryId: 'field.canonical.nothing',
          },
        ],
        [
          'a runtime-defined source that reads another path',
          {
            namespace: 'authrim.profile',
            path: 'email',
            catalogEntryId: 'system.identity.edu_person_assurance',
          },
        ],
        [
          'an invented system.identity source',
          {
            namespace: 'authrim.profile',
            path: 'email',
            catalogEntryId: 'system.identity.invented',
          },
        ],
      ])('is refused, however public the attribute it goes to: %s', async (_name, source) => {
        useEdges(edgeFrom(source, OID_EDU_PERSON_ASSURANCE));
        await expect(release(required(OID_EDU_PERSON_ASSURANCE))).rejects.toMatchObject(
          unknownSource
        );
      });

      it('is refused when nothing is stored for the catalog, whatever the source says', async () => {
        mocks.binding = productionBinding({ catalog: 'empty' });
        await expect(release()).rejects.toMatchObject(unknownSource);
      });

      it('is found by what it reads: another namespace for the same place is the same source', async () => {
        useEdges(edgeFrom({ namespace: 'authrim.claim', path: 'email' }, OID_EDU_PERSON_ASSURANCE));
        // email is personal data, wherever the namespace says it is read from.
        await expect(release(required(OID_EDU_PERSON_ASSURANCE))).rejects.toMatchObject({
          reason: 'classification_lowered',
        });
      });

      it('is refused for an attribute the profile does not list, too: its value could be matched to another edge', async () => {
        useEdges(
          edgeFrom({ namespace: 'authrim.claim', path: 'unlisted' }, 'urn:oid:not-in-profile')
        );
        await expect(release(required())).rejects.toMatchObject(unknownSource);
      });

      it('is not skipped because its sides are swapped: a reference that says it is a destination is refused', async () => {
        useEdges(
          edgeFrom(
            {
              side: 'destination',
              namespace: 'authrim.profile',
              path: 'email',
              catalogEntryId: 'field.canonical.locale',
            },
            OID_EDU_PERSON_ASSURANCE
          )
        );
        await expect(release(required(OID_EDU_PERSON_ASSURANCE))).rejects.toMatchObject({
          name: 'RuntimeIdentityMappingReleaseSafetyError',
          reason: 'edge_reference_invalid',
        });
      });

      it('is not another place’s: the same path under another namespace is judged by the namespace it reads', async () => {
        mocks.binding = withExplicitMappingGraphs(
          {
            ...productionBinding(),
            catalog: {
              ...productionBinding().catalog,
              entries: [
                ...seededCanonicalEntries(),
                {
                  id: 'entry.profile.entitlement',
                  namespace: 'authrim.profile',
                  path: 'entitlement',
                  valueType: 'string',
                  cardinality: 'single',
                  classification: 'public',
                  targetType: 'canonical',
                },
                {
                  id: 'entry.custom.entitlement',
                  namespace: 'authrim.custom_claims',
                  path: 'entitlement',
                  valueType: 'string',
                  cardinality: 'single',
                  classification: 'secret',
                  targetType: 'custom',
                },
              ],
            },
            edges: [
              // Reads customClaims.entitlement (secret), names the public profile entitlement entry.
              edgeFrom(
                {
                  namespace: 'authrim.custom_claims',
                  path: 'entitlement',
                  catalogEntryId: 'entry.profile.entitlement',
                },
                OID_EDU_PERSON_ASSURANCE
              ),
            ],
          },
          true
        );
        const user = { id: 'user-a', customClaims: { entitlement: 'confidential' } } as never;
        await expect(release(required(OID_EDU_PERSON_ASSURANCE), user)).rejects.toMatchObject(
          unknownSource
        );

        // Without the wrong id the secret entry is the one found, and it may not go to a public field.
        mocks.binding = withExplicitMappingGraphs(
          {
            ...(mocks.binding as object),
            edges: [
              edgeFrom(
                { namespace: 'authrim.custom_claims', path: 'entitlement' },
                OID_EDU_PERSON_ASSURANCE
              ),
            ],
          },
          true
        );
        await expect(release(required(OID_EDU_PERSON_ASSURANCE), user)).rejects.toMatchObject({
          reason: 'classification_lowered',
        });
      });

      it('is not mixed with another edge’s: one catalog entry id may not stand for two reads', async () => {
        useEdges(
          // email, under the id of the public locale entry, to a field the profile does not list;
          edgeFrom(
            {
              namespace: 'authrim.profile',
              path: 'email',
              catalogEntryId: 'field.canonical.locale',
            },
            'urn:oid:intermediate'
          ),
          // and locale, under that same id, to a public required attribute.
          edgeFrom(
            {
              namespace: 'authrim.profile',
              path: 'locale',
              catalogEntryId: 'field.canonical.locale',
            },
            OID_EDU_PERSON_ASSURANCE
          )
        );
        const user = { id: 'user-a', email: 'user@example.test', locale: 'ja' } as never;
        await expect(release(required(OID_EDU_PERSON_ASSURANCE), user)).rejects.toMatchObject({
          name: 'SAMLIdentityMappingRuntimeError',
          reasons: [expect.objectContaining({ code: 'policy.mapping_source_reference_conflict' })],
        });
      });
    });

    describe('a source the tenant defines itself', () => {
      const schema = (isPii: number) => ({
        id: 'schema-1',
        field_key: 'employeeNumber',
        active_field_key: null,
        field_type: 'string',
        cardinality: 'single',
        is_pii: isPii,
      });
      const employeeEdge = () =>
        edgeFrom(
          {
            namespace: 'authrim.profile',
            path: 'employeeNumber',
            catalogEntryId: 'field.canonical.employeeNumber',
          },
          OID_ENTITLEMENT
        );
      const employee = { id: 'user-a', employeeNumber: 'E-1' } as never;

      it('is read from the tenant’s field schemas, so it can be released to a profile field that fits', async () => {
        mocks.core = emptyCoreAdapter([schema(0)]);
        useEdges(employeeEdge());
        await expect(release(required(OID_ENTITLEMENT), employee)).resolves.toEqual([
          expect.objectContaining({ name: OID_ENTITLEMENT, values: ['E-1'] }),
        ]);
      });

      it('is held to its schema’s classification: personal data may not go to an internal field', async () => {
        mocks.core = emptyCoreAdapter([schema(1)]);
        useEdges(employeeEdge());
        await expect(release(required(OID_ENTITLEMENT), employee)).rejects.toMatchObject({
          name: 'RuntimeIdentityMappingReleaseSafetyError',
          reason: 'classification_lowered',
        });
      });

      it('is unknown without its schema', async () => {
        useEdges(employeeEdge());
        await expect(release(required(OID_ENTITLEMENT), employee)).rejects.toMatchObject(
          unknownSource
        );
      });
    });

    describe('classifications above personal data', () => {
      it.each(['key_material', 'secret', 'credential', 'token', 'regulated'])(
        'keep a %s source from a public or internal attribute',
        async (classification) => {
          mocks.binding = withExplicitMappingGraphs(
            {
              ...productionBinding(),
              catalog: {
                ...productionBinding().catalog,
                entries: [
                  ...seededCanonicalEntries(),
                  {
                    id: 'field.canonical.vault',
                    namespace: 'authrim.canonical',
                    path: 'vault',
                    valueType: 'string',
                    cardinality: 'single',
                    classification,
                    targetType: 'custom',
                  },
                ],
              },
              edges: [
                edgeFrom(
                  {
                    namespace: 'authrim.profile',
                    path: 'vault',
                    catalogEntryId: 'field.canonical.vault',
                  },
                  OID_EDU_PERSON_ASSURANCE
                ),
              ],
            },
            true
          );
          await expect(
            release(required(OID_EDU_PERSON_ASSURANCE), { id: 'user-a', vault: 'x' } as never)
          ).rejects.toMatchObject({
            name: 'RuntimeIdentityMappingReleaseSafetyError',
            reason: 'classification_lowered',
          });
        }
      );
    });
  });

  it('returns a catalog an SP carries itself untouched', async () => {
    const own = withExplicitMappingGraphs(
      {
        catalog: { identity: { id: 'c' }, entries: [] },
        edges: [],
      },
      true
    );
    const spConfig = productionSpConfig(undefined, { identityMapping: own });
    expect(await resolve(spConfig)).toBe(own);
    expect(mocks.resolveBinding).not.toHaveBeenCalled();
  });

  it('drops the owner an SP-carried mapping names: only the compiler records one', async () => {
    const graph = { catalog: { identity: { id: 'c' }, entries: [] }, edges: [] };
    const own = withExplicitMappingGraphs(
      {
        ...graph,
        ownerTenantId: 'tenant-a',
        defaultBinding: { ...graph, ownerTenantId: 'tenant-a' },
        bindings: [
          { ...graph, partnerEntityId: 'https://sp.example.test', ownerTenantId: 'tenant-a' },
        ],
        nameId: { edges: [], transforms: [], ownerTenantId: 'tenant-a' } as never,
      },
      true
    );
    const resolved = await resolve(productionSpConfig(undefined, { identityMapping: own }));
    expect(resolved).not.toHaveProperty('ownerTenantId');
    expect(resolved?.defaultBinding).not.toHaveProperty('ownerTenantId');
    expect(resolved?.bindings?.[0]).not.toHaveProperty('ownerTenantId');
    expect(resolved?.nameId).not.toHaveProperty('ownerTenantId');
    expect(resolved?.nameId).toEqual({ edges: [], transforms: [] });
    expect(resolved?.bindings?.[0]?.partnerEntityId).toBe('https://sp.example.test');
    expect(mocks.resolveBinding).not.toHaveBeenCalled();
  });

  it('still refuses an SP whose set has no active binding', async () => {
    mocks.binding = null;
    await expect(resolve()).rejects.toMatchObject({ name: 'SAMLIdentityMappingRuntimeError' });
  });
});
