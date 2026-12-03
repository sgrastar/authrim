import {
  createCustomClaimSchemaResolverFromSources,
  loadFeatureConfig,
  PLATFORM_MAPPING_TENANT_ID,
  resolveCustomClaimRuntimeSourcesFromEnv,
  sensitiveClassificationRank,
  type CustomClaimSchema,
  type Env,
} from '@authrim/ar-lib-core';
import {
  findSAMLTenantFieldSourceNeeds,
  type SAMLAttributeSubject,
  type SAMLIdentityMappingReleaseConfig,
  type SAMLIdentityMappingRuntimeContext,
} from './attributes';

/**
 * How strict a classification is: the sensitivity rank, with `public` below `internal` (the rank
 * puts them together, but a public entry must not release a field whose schema keeps it internal).
 */
function strictness(classification: string): number {
  return classification === 'public' ? -1 : sensitiveClassificationRank(classification);
}

/**
 * Fills the subject's `tenantFields` with the values of the fields the tenant defines that the
 * mapping reads: read from the stores their schemas name (personal data from its own store) and
 * cast to their types, as the OIDC release reads them. Only for a mapping the calling tenant owns:
 * the platform's mapping (or another tenant's) is saved without this tenant's fields, so none of
 * them may stand in for a source of the same name.
 *
 * Whatever `tenantFields` the subject arrives with is dropped: the values are the release's to
 * set, never user data's.
 */
export async function withSAMLTenantFieldAttributes(
  subject: SAMLAttributeSubject,
  input: {
    env: Env;
    tenantId: string;
    /** The person (the session's user id): whose fields are read. */
    userId: string;
    identityMapping: SAMLIdentityMappingReleaseConfig | undefined;
    mappingContext: SAMLIdentityMappingRuntimeContext;
    onError: (message: string, error: unknown) => void;
    /**
     * A test user is its attributes alone: nothing is read for it. Its `tenantFields` (the
     * preview's copy of its attributes) stand for the fields, for the mapping that would read a
     * person's, so the preview shows what the release would.
     */
    fixture?: boolean;
  }
): Promise<SAMLAttributeSubject> {
  const base = { ...subject };
  delete base.tenantFields;
  const needs = findSAMLTenantFieldSourceNeeds(input.identityMapping, input.mappingContext);
  if (!needs || needs.fields.length === 0) return base;
  // Only a mapping this tenant owns reads its fields: the platform's (or one whose owner the
  // runtime did not record) is saved without them.
  if (
    needs.ownerTenantId === undefined ||
    needs.ownerTenantId === PLATFORM_MAPPING_TENANT_ID ||
    needs.ownerTenantId !== input.tenantId
  ) {
    return base;
  }
  if (input.fixture) {
    const given = subject.tenantFields;
    const fields = Object.fromEntries(
      needs.fields
        .filter((field) => given !== undefined && Object.hasOwn(given, field.key))
        .map((field) => [field.key, given?.[field.key]])
    );
    return Object.keys(fields).length > 0 ? { ...base, tenantFields: fields } : base;
  }

  try {
    const featureConfig = await loadFeatureConfig(input.env, input.tenantId);
    if (!featureConfig.enabled) return base;
    const sources = await resolveCustomClaimRuntimeSourcesFromEnv(input.env, input.tenantId, {
      accountId: input.userId,
    });
    const resolver = createCustomClaimSchemaResolverFromSources({
      schemaDb: sources.schemaDb,
      nonPiiDb: sources.nonPiiDb,
      piiDb: sources.piiDb,
      // No cached schemas: a field the tenant deactivated, or reclassified, is judged by its
      // current row, not by a copy the cache kept.
      cache: null,
      featureConfig,
    });
    // Only a field the tenant defines now, and only when the mapping's catalog is at least as
    // strict about it as its schema is: a catalog compiled before the field was marked personal
    // data must not release it as internal. Judged on the schema row the value is then read with.
    const limits = new Map(
      needs.fields.map((field) => [field.key, strictness(field.classification)])
    );
    // A field is personal data by the same test the fetcher chooses its store with (any truthy
    // `is_pii`): the value is then judged as the store it was read from classifies it.
    const accept = (schema: CustomClaimSchema): boolean =>
      strictness(schema.is_pii ? 'pii' : 'internal') <= (limits.get(schema.field_key) ?? -1);
    const resolved = await resolver.resolveFieldValues(
      input.tenantId,
      input.userId,
      [...limits.keys()],
      // Every field the mapping names, past the cap of one read: none may go missing.
      { accept, everyField: true }
    );
    return Object.keys(resolved.claims).length > 0
      ? { ...base, tenantFields: resolved.claims }
      : base;
  } catch (error) {
    input.onError('Failed to read the tenant fields the mapping releases', error);
    return base;
  }
}
