import { executeTenantMapping } from './mapping-hash';
import {
  analyzeMappingDependencies,
  withMappingGraph,
} from '@authrim/ar-lib-field-mapping/authoring';
import { lastWriterMappingValues } from '@authrim/ar-lib-field-mapping/runtime';
import type { FieldRef, SourceValueEnvelope } from '@authrim/ar-lib-field-mapping/contract';
import {
  computeBuiltInPairwiseSubject,
  mappedPairwiseSubject,
  createIdentifierExceptionReader,
  createIdentifierSourceReader,
  createStoredIdentifierLookup,
  isInfrastructureIdentifierFailure,
  prepareMappedIdentifiers,
  resolvePairwiseSector,
} from './mapped-identifiers';
import {
  DEFAULT_IDENTIFIER_SALT_REF,
  readTenantImportedIdentifierSalt,
} from './identifier-salt-refs';
import type { DatabaseAdapter } from '../db/adapter';
import { ensureDatabaseAdapter } from '../db/adapter-source';
import type { Env } from '../types/env';
import type { OIDCIdentityMappingFieldMappingSelector } from '../types/oidc';
import type { IdentityMappingFailureContext } from './identity-mapping-failures';
import {
  createCustomClaimSchemaResolverFromSources,
  loadFeatureConfig,
} from './custom-claims/resolver';
import { resolveCustomClaimRuntimeSourcesFromEnv } from './custom-claims/runtime-sources';
import { requireDedicatedAdminDatabaseAdapter } from './admin-database-adapter';
import { PLATFORM_MAPPING_TENANT_ID } from './identity-mapping-owner';
import { isNonAccountSubject } from '../utils/id';
import {
  filterOidcClaimsByDestinationConsent,
  filterOidcClaimsWithoutDestinationProfile,
  isProtectedIdentityMappingDestinationClaim,
  loadDestinationProfileConsentDescriptor,
  type DestinationProfileReader,
  type OidcDestinationReleaseTrace,
} from './destination-profile-consent';
import {
  resolveOidcIdentityMappingBinding,
  type OidcIdentityMappingResolution,
} from './identity-mapping-resolution';
import {
  IdentityMappingSelectionError,
  type IdentityMappingSelection,
} from './identity-mapping-selection';
import {
  IdentityMappingResolutionError,
  type IdentityMappingTier,
} from './identity-mapping-set-binding';
import {
  assertRuntimeIdentityMappingReleaseSafety,
  isVirtualCanonicalCatalogVersion,
  loadCustomClaimSchemaCatalogEntries,
  mergeCanonicalCatalogEntries,
  type RuntimeIdentityMappingBinding,
} from './identity-mapping-runtime-resolver';

export interface ApplyOIDCIdentityMappingInput {
  /** The tenant Core database: the user's consent and attributes. Never read for a mapping. */
  adapter: DatabaseAdapter;
  /**
   * SETTINGS decides which Mapping Set applies (the tenant's and the platform's default); DB_ADMIN
   * holds the set. A selection of none reads neither database, so it needs no DB_ADMIN; one that
   * names a set fails without it (there is no fallback to `adapter`).
   */
  env: Partial<Env>;
  /** The tenant the request is for. Consent, custom fields and identifiers stay with it. */
  tenantId: string;
  clientId: string;
  /**
   * The app's registered `subject_type`. Required, so a caller that holds the client cannot forget
   * it: a pairwise app's sub is always pairwise (see `pairwiseSubject`), whatever its mapping does.
   */
  subjectType: 'public' | 'pairwise';
  /**
   * The sub the response must carry, already recorded (the sub of the access token UserInfo
   * answers for): it is not derived again (no salt, sector or sub step is read), and the account
   * the claims name is still the one every lookup uses. A mapping that writes sub does not change it.
   */
  fixedSubject?: string;
  sectorIdentifier?: string | null;
  /** The client's registered redirect URIs: the pairwise sector when it has no sector URI. */
  redirectUris?: readonly string[] | null;
  /**
   * The app's `identity_mapping`: its own Mapping Set, `{ mode: 'none' }`, or nothing (the tenant's
   * default, else the platform's, else no mapping). What it does not name is never looked up by
   * an activation's scope.
   */
  selector?: OIDCIdentityMappingFieldMappingSelector | null;
  destinationSurface?: 'id_token' | 'userinfo';
  grantedScopes?: string[];
  /**
   * Set when the caller has already authorized the standard claims `claims` carries against the
   * request (their scope, the claims parameter, the client's claims policy), as the authorization
   * endpoint does for the ID token it issues. For those claims the Destination Profile counts
   * the OIDC scope that releases the claim (email for email, ...) as granted, so a claim the
   * claims parameter requested is not dropped for lacking it. A scope of the profile's own is
   * still required; claims the mapping adds or whose value it replaced are held to the scopes;
   * every other profile rule still applies.
   */
  claimsAuthorizedByRequest?: boolean;
  /**
   * The same, for only the claims named here (the caller authorized just these against the
   * request, such as eduperson_assurance, which the authorization server computed after the
   * scopes and the client's claims policy allowed it). Every other claim is held to the scopes as
   * before. Ignored when `claimsAuthorizedByRequest` is set, which covers them all.
   */
  authorizedClaimNames?: readonly string[];
  /** Consent-candidate computation only: see filterOidcClaimsByDestinationConsent. */
  serverComputedPending?: boolean;
  /**
   * Set when the ID token is all the response gives the app (response_type=id_token carries no
   * access token to call UserInfo with), so the claims the profile lists for UserInfo are
   * released in it too, as OIDC Core 5.4 requires for the scope claims. Only for the id_token
   * surface.
   */
  userInfoClaimsInIdToken?: boolean;
  /**
   * What the token or response carries: the claims the mapping starts from and the output keeps.
   * The mapping reads these as sources too, but they depend on the scopes and the request, so a
   * mapping that reads only them would derive another sub for the same user from one request to
   * the next. `sourceAttributes` is the stable source.
   */
  claims: Record<string, unknown>;
  /**
   * The user's attributes (standard claims) the mapping reads from, whatever `claims` carries, so
   * the same user is mapped the same way on every path. Used only for the attributes the mapping
   * reads that `claims` lacks, and only those are taken from it: nothing else is read or released.
   * A function is called, with those attribute names, only when there are any, so a mapping that
   * reads no attribute (or only claims already present) loads nothing. Null: the user has none.
   */
  sourceAttributes?:
    | Record<string, unknown>
    | ((names: string[]) => Promise<Record<string, unknown> | null>);
  /** For an explanation: filled with what each step decided (see `OIDCReleaseTrace`). */
  trace?: OIDCReleaseTrace;
  /**
   * Filled with the optional fields of the app's Destination Profile among the claims returned.
   * Every applicable field is returned; the caller holds them to the grant's information release
   * approval (information-release-consent.ts). Without a profile every claim is required.
   */
  releaseOptionalOut?: Set<string>;
  /** Scalar failure coordinates for issuance; never a trace, claim value or account identifier. */
  failureContext?: IdentityMappingFailureContext;
  /**
   * Read the settings that decide the Mapping Set past the cache (a view that must show a value
   * just saved). An issuance leaves it unset.
   */
  fresh?: boolean;
  /** For an explanation for a test user (see `OIDCReleaseFixture`). Never set by an issuance. */
  fixture?: OIDCReleaseFixture;
}

/**
 * What the release of claims decided, step by step, for an explanation (the Admin API's), never
 * for an issuance. It holds names and decisions only: no value of a claim or an attribute.
 */
export interface OIDCReleaseTrace {
  /** The selection the release made (the one its claims follow). */
  selection?: IdentityMappingSelection;
  /** The Mapping Set the selection named and how it was read; null for a selection of none. */
  binding?: {
    fieldMappingSetId: string;
    fieldMappingVersionId: string;
    ownerTenantId: string;
    destinationProfileId: string | null;
  } | null;
  /**
   * Each claim the mapping fills: the source attributes it reads, and whether the mapping gave it
   * a value. `notEvaluated`: the value comes from a step the explanation did not run (a persistent
   * identifier, for a test user).
   */
  mapping?: Array<{ claim: string; sources: string[]; produced: boolean; notEvaluated?: true }>;
  /** The claims after the mapping and before the release filter: which have a value, and which an empty one. */
  beforeRelease?: Record<string, 'present' | 'empty'>;
  /** The Destination Profile's fields as the release filter judged them; absent without a profile. */
  release?: OidcDestinationReleaseTrace;
  /** Why the selection, or the reading of the set it chose, failed (the release then stops). */
  resolutionFailure?: { code: string; tier?: IdentityMappingTier };
}

/**
 * The subject is a made-up test user, not an account (an explanation of the release): only
 * `sourceAttributes` are read for it, so nothing is looked up by its ID (no custom field, no
 * consent record, no persistent identifier secret), and its selection of the Destination
 * Profile's optional fields is the one given (`all` or `none`). A claim made from a persistent
 * identifier is reported as not evaluated.
 */
export interface OIDCReleaseFixture {
  consent: 'all' | 'none';
}

/**
 * The placeholder a persistent identifier takes for a test user (never derived): new for each
 * call, so no attribute a test user holds can be taken for it. A claim whose final value is it is
 * reported as not evaluated, and its value is not judged by the profile.
 */
function fixturePersistentIdentifier(): string {
  return `authrim:not-evaluated:${crypto.randomUUID()}`;
}

export interface ApplyOIDCIdentityMappingResult {
  claims: Record<string, unknown>;
  binding: RuntimeIdentityMappingBinding | null;
}

/**
 * The sub an app's ID tokens carry for a user: `claims.sub` (the user's id) unless the app's
 * identity mapping issues another (pairwise or persistent identifiers, or one derived from the
 * user's claims, which `claims` should then hold as at issuance). Only the subject is derived:
 * the other fields' validation and release consent do not apply. A mapping that produces no sub
 * leaves `claims.sub`.
 */
export async function deriveOIDCSubject(input: ApplyOIDCIdentityMappingInput): Promise<string> {
  const userId = typeof input.claims.sub === 'string' ? input.claims.sub : '';
  const { claims } = await applyOIDCIdentityMapping({ ...input, subjectOnly: true });
  return typeof claims.sub === 'string' ? claims.sub : userId;
}

/**
 * The built-in pairwise sub of a pairwise app (OIDC Core §8.1): `authrim_sha256` over the sector
 * and the user's id with the tenant's default salt, as a `persistent_identifier` step with those
 * settings makes it. A test user (an explanation) gets the placeholder, reported as not evaluated.
 * Throws when it cannot be made: the user's id is never released instead.
 */
async function builtInPairwiseSubject(
  input: ApplyOIDCIdentityMappingInput,
  placeholder: string | null
): Promise<string> {
  if (placeholder) return placeholder;
  return computeBuiltInPairwiseSubject({
    accountId: typeof input.claims.sub === 'string' && input.claims.sub ? input.claims.sub : null,
    clientId: input.clientId,
    sector: resolvePairwiseSector({
      sectorIdentifierUri: input.sectorIdentifier,
      redirectUris: input.redirectUris,
    }),
    loadDefaultSalt: () => loadDefaultIdentifierSalt(input.env, input.tenantId),
  });
}

function oidcMappingGraph(binding: RuntimeIdentityMappingBinding, pairwiseSubject: boolean) {
  return withMappingGraph({
    ...binding,
    graphRules: binding.graphRules?.map((rule) => ({ ...rule, pairwiseSubject })),
  });
}

export async function applyOIDCIdentityMapping(
  input: ApplyOIDCIdentityMappingInput & { subjectOnly?: boolean }
): Promise<ApplyOIDCIdentityMappingResult> {
  // Which Mapping Set applies is decided by what is named, never by an activation's scope: the
  // app's own choice, else the tenant's default, else the platform's, else none. A level that is
  // set and cannot be used fails here (the request is not answered without the mapping); a
  // selection of none reads no database.
  let resolution: OidcIdentityMappingResolution;
  try {
    resolution = await resolveOidcIdentityMappingBinding({
      env: input.env,
      tenantId: input.tenantId,
      clientId: input.clientId,
      clientSelector: input.selector,
      ...(input.fresh ? { fresh: true } : {}),
    });
  } catch (error) {
    if (
      input.failureContext &&
      (error instanceof IdentityMappingSelectionError ||
        error instanceof IdentityMappingResolutionError)
    ) {
      input.failureContext.code = error.code;
      if (error.tier) input.failureContext.tier = error.tier;
      if (error instanceof IdentityMappingResolutionError) input.failureContext.setId = error.setId;
    }
    if (
      input.trace &&
      (error instanceof IdentityMappingSelectionError ||
        error instanceof IdentityMappingResolutionError)
    ) {
      // The code and level of the failure, before it becomes the release's error.
      input.trace.resolutionFailure = {
        code: error.code,
        ...(error.tier ? { tier: error.tier } : {}),
      };
    }
    throw toOidcIdentityMappingRuntimeError(error, { clientId: input.clientId });
  }
  const { selection } = resolution;
  let binding = resolution.binding
    ? oidcMappingGraph(resolution.binding, input.subjectType === 'pairwise')
    : null;
  if (input.failureContext && selection.kind === 'bound') {
    input.failureContext.tier = selection.tier;
    input.failureContext.setId = selection.setId;
  }
  if (input.trace) {
    input.trace.selection = selection;
    input.trace.binding = binding
      ? {
          fieldMappingSetId: binding.fieldMappingSetId,
          fieldMappingVersionId: binding.fieldMappingVersionId,
          ownerTenantId: binding.tenantId,
          destinationProfileId: binding.destinationProfileId ?? null,
        }
      : null;
  }

  if (!binding) {
    const noMappingPlaceholder = input.fixture ? fixturePersistentIdentifier() : null;
    const baseClaims =
      input.fixedSubject !== undefined
        ? { ...input.claims, sub: input.fixedSubject }
        : input.subjectType === 'pairwise'
          ? { ...input.claims, sub: await builtInPairwiseSubject(input, noMappingPlaceholder) }
          : input.claims;
    if (input.subjectOnly) return { claims: baseClaims, binding: null };
    if (input.trace) {
      input.trace.mapping = [];
      input.trace.beforeRelease = tracePresence(baseClaims);
    }
    return {
      claims: await applyOIDCDestinationFieldConsent(
        input,
        baseClaims,
        null,
        noMappingPlaceholder && input.subjectType === 'pairwise' ? new Set(['sub']) : undefined
      ),
      binding: null,
    };
  }
  if (binding.destinationProfileIds.length !== 1 || !binding.destinationProfileId) {
    throw new OIDCIdentityMappingRuntimeError(
      'OIDC identity mapping must reference exactly one Destination Profile',
      {
        code: 'policy.invalid_destination_profile_binding',
        fieldMappingSetId: binding.fieldMappingSetId,
        fieldMappingVersionId: binding.fieldMappingVersionId,
        clientId: input.clientId,
      }
    );
  }

  // The binding carries the tenant ID that owns the set: the calling tenant's, or the platform's.
  // A mapping the platform owns releases into a Destination Profile the platform owns: the
  // profile is looked up under its owner, so a profile a tenant owns is never taken for it.
  const ownedByPlatform = binding.tenantId === PLATFORM_MAPPING_TENANT_ID;
  const destinationOwnerTenantId = ownedByPlatform ? PLATFORM_MAPPING_TENANT_ID : input.tenantId;
  const destinationDescriptor = input.env.IDENTITY_MAPPING_READ_PORTS
    ? await input.env.IDENTITY_MAPPING_READ_PORTS.loadDestinationProfile({
        tenantId: destinationOwnerTenantId,
        profileId: binding.destinationProfileId,
      })
    : await loadDestinationProfileConsentDescriptor(
        requireDedicatedAdminDatabaseAdapter(input.env, 'oidc-destination-profile-safety'),
        destinationOwnerTenantId,
        binding.destinationProfileId
      );
  // The app's namespace applies only where the app chose the set.
  const destinationNamespace =
    (selection.kind === 'bound' ? selection.selector?.destinationNamespace : undefined) ??
    binding.destinationNamespace ??
    'oidc.claim';

  // The console's canonical catalog is derived from tenant schema, not stored in DB_ADMIN.
  // Its Destination Profile is also the authority for output fields, including generated sub.
  if (!ownedByPlatform && isVirtualCanonicalCatalogVersion(binding.catalog.identity?.id ?? '')) {
    const sources = await resolveCustomClaimRuntimeSourcesFromEnv(input.env as Env, input.tenantId);
    binding.catalog = {
      ...binding.catalog,
      entries: mergeCanonicalCatalogEntries(
        binding.catalog.entries,
        await loadCustomClaimSchemaCatalogEntries(
          ensureDatabaseAdapter(sources.schemaDb, 'oidc-canonical-catalog'),
          input.tenantId
        )
      ),
    };
  }
  if (destinationDescriptor?.destinationType === 'oidc') {
    const known = new Set(
      binding.catalog.entries.flatMap((entry) => [
        `${entry.namespace}:${entry.path}`,
        ...(entry.aliases ?? []),
      ])
    );
    binding.catalog = {
      ...binding.catalog,
      entries: [
        ...binding.catalog.entries,
        ...destinationDescriptor.fields
          .filter((field) => !known.has(`${destinationNamespace}:${field.key}`))
          .map((field) => ({
            id: `destination.oidc.${destinationDescriptor.profileId}.${field.key}`,
            namespace: destinationNamespace,
            path: field.key,
            valueType: field.valueType ?? 'string',
            cardinality: field.valueMultiplicity ?? 'single',
            classification:
              field.classification as RuntimeIdentityMappingBinding['catalog']['entries'][number]['classification'],
            targetType: 'destination-only' as const,
          })),
      ],
    };
  }
  // Keep hydration when the graph is rebuilt after asynchronous identifier preparation.
  if (resolution.binding) resolution.binding.catalog = binding.catalog;
  if (destinationDescriptor?.destinationType === 'oidc') {
    if (ownedByPlatform) {
      // One mapping serves every tenant, so a source whose classification cannot be told is
      // refused rather than let through.
      assertRuntimeIdentityMappingReleaseSafety(binding, destinationDescriptor.fields, true, {
        requireKnownSources: true,
      });
    } else {
      assertRuntimeIdentityMappingReleaseSafety(binding, destinationDescriptor.fields, true);
    }
  }

  const sourceClaims = await loadMappedCustomClaimSources(input, binding);
  const placeholder = input.fixture ? fixturePersistentIdentifier() : null;
  const sourceValues = toOIDCSourceValues(sourceClaims, binding);
  // With a recorded sub, the steps that make the sub are not run: they take the recorded one.
  const isSubjectStep = (step: { operation: string; outputTargetRef: FieldRef }) =>
    step.operation === 'persistent_identifier' &&
    step.outputTargetRef.side === 'destination' &&
    step.outputTargetRef.namespace === destinationNamespace &&
    step.outputTargetRef.path === 'sub';
  const preparedTransforms =
    input.fixedSubject !== undefined
      ? (binding.transforms ?? []).filter((step) => !isSubjectStep(step))
      : binding.transforms;
  const mappedIdentifiers = await prepareMappedIdentifiers({
    transforms: preparedTransforms,
    // The authenticated account's ID as the runtime holds it (the user ID: `claims.sub` before
    // any mapping), supplied here directly, never read through the mapping's custom claims.
    accountId: typeof input.claims.sub === 'string' && input.claims.sub ? input.claims.sub : null,
    recipient: {
      protocol: 'oidc',
      clientId: input.clientId,
      sector: resolvePairwiseSector({
        sectorIdentifierUri: input.sectorIdentifier,
        redirectUris: input.redirectUris,
      }),
    },
    loadDefaultSalt: () => loadDefaultIdentifierSalt(input.env, input.tenantId),
    loadImportedSalt: (name) => readTenantImportedIdentifierSalt(input.env, input.tenantId, name),
    ...identifierLookups(input.env, input.tenantId),
    placeholder,
  });
  // Preparation awaits external reads. Rebuild the graph view from the selected binding so a
  // settings replacement during that await is validated, never masked by a prepared identifier.
  if (resolution.binding) {
    binding = oidcMappingGraph(resolution.binding, input.subjectType === 'pairwise');
  }
  if (input.fixedSubject !== undefined) {
    for (const step of binding.transforms ?? []) {
      if (isSubjectStep(step)) mappedIdentifiers.identifiers[step.id] = input.fixedSubject;
    }
  }
  const runtimeResult = await executeTenantMapping(input.env, input.tenantId, {
    catalog: binding.catalog,
    graphRules: binding.graphRules,
    sourceValues,
    edges: binding.edges,
    transforms: binding.transforms,
    validationRules: binding.validationRules,
    fieldMappingSet: binding.fieldMappingSet,
    runtimeContext: {
      oidc: {
        clientId: input.clientId,
      },
      identifiers: mappedIdentifiers.identifiers,
      suppressedIdentifiers: mappedIdentifiers.suppressed,
    },
  });
  // An identifier that could not be made stops the sub as well as the claims: no other value
  // (the user's id) may stand in for it.
  // Every identifier the mapping makes must be among what it released, where it said: an
  // identifier dropped on the way (a target the catalog lacks, another namespace) would leave the
  // user's id in its place.
  const identifierMissing = (binding.transforms ?? []).some((step) => {
    if (step.operation !== 'persistent_identifier') return false;
    // Suppressed by an exception: no identifier, and no value in its place (checked below).
    if (mappedIdentifiers.suppressed[step.id]) return false;
    const made = mappedIdentifiers.identifiers[step.id];
    const graph = binding.graphRules?.find((rule) => {
      const dependencies = analyzeMappingDependencies({ ...rule, edgeCount: rule.edges.length });
      return dependencies.stepIndexes.some((index) => rule.transforms[index].id === step.id);
    });
    const target = graph?.targetRef ?? step.outputTargetRef;
    return (
      !made ||
      // A target without its side is read as a source by the runtime: never a release.
      target.side !== 'destination' ||
      target.namespace !== destinationNamespace ||
      !(runtimeResult.values ?? []).some(
        (value) =>
          (graph !== undefined || value.value === made) &&
          value.sourceRef.side === 'destination' &&
          value.sourceRef.namespace === target.namespace &&
          value.sourceRef.path === target.path
      )
    );
  });
  if (
    identifierMissing ||
    (runtimeResult.reasons ?? []).some(
      (reason) => reason.code === 'transform.identifier_unavailable'
    )
  ) {
    throw new OIDCIdentityMappingRuntimeError('OIDC persistent identifier could not be made', {
      code: 'policy.persistent_identifier_unavailable',
      fieldMappingSetId: binding.fieldMappingSetId,
      fieldMappingVersionId: binding.fieldMappingVersionId,
      clientId: input.clientId,
      // The salt, a key or a lookup failed (not a block or a setting): a fault of the
      // infrastructure, which a caller that tells the two apart answers as the server's.
      ...(Object.values(mappedIdentifiers.failures).some(isInfrastructureIdentifierFailure)
        ? { infrastructure: true }
        : {}),
    });
  }

  // A suppressed identifier is not made, and its target holds no value: the sub is required (a
  // block on the step that makes it fails the mapping), any other claim is left out below.
  const suppressedTargets = (binding.transforms ?? []).filter(
    (step) =>
      step.operation === 'persistent_identifier' &&
      mappedIdentifiers.suppressed[step.id] &&
      step.outputTargetRef.side === 'destination' &&
      step.outputTargetRef.namespace === destinationNamespace
  );
  if (suppressedTargets.some((step) => step.outputTargetRef.path === 'sub')) {
    throw new OIDCIdentityMappingRuntimeError('OIDC persistent identifier could not be made', {
      code: 'policy.persistent_identifier_unavailable',
      fieldMappingSetId: binding.fieldMappingSetId,
      fieldMappingVersionId: binding.fieldMappingVersionId,
      clientId: input.clientId,
    });
  }

  // A step that cannot run (an operation that no longer exists, a saved version from an older
  // release) fails the mapping for the subject alone as well (id_token_hint matching): other
  // fields failing validation do not.
  if (
    input.subjectOnly &&
    (runtimeResult.reasons ?? []).some(
      (reason) => reason.category === 'transform' && reason.severity === 'critical'
    )
  ) {
    throw new OIDCIdentityMappingRuntimeError('OIDC identity mapping failed', {
      code: 'policy.identity_mapping_failed',
      fieldMappingSetId: binding.fieldMappingSetId,
      fieldMappingVersionId: binding.fieldMappingVersionId,
      clientId: input.clientId,
    });
  }

  if (input.subjectOnly) {
    // Graph rules emit only their final values; legacy conflict policies retain writer order.
    let subject: unknown = input.claims.sub;
    for (const value of lastWriterMappingValues(runtimeResult.values)) {
      if (
        value.sourceRef.side === 'destination' &&
        value.sourceRef.namespace === destinationNamespace &&
        value.sourceRef.path === 'sub'
      ) {
        subject = value.value;
      }
    }
    if (input.fixedSubject !== undefined) {
      subject = input.fixedSubject;
    } else if (input.subjectType === 'pairwise') {
      subject =
        mappedPairwiseSubject({
          graphRules: binding.graphRules,
          transforms: binding.transforms,
          identifiers: mappedIdentifiers.identifiers,
          destinationNamespace,
          finalSubject: subject,
        }) ?? (await builtInPairwiseSubject(input, placeholder));
    }
    assertMappedSubjectNotReserved(input, binding, subject);
    return { claims: { sub: subject }, binding };
  }

  if (runtimeResult.status === 'failed') {
    throw new OIDCIdentityMappingRuntimeError('OIDC identity mapping failed', {
      code: 'policy.identity_mapping_failed',
      fieldMappingSetId: binding.fieldMappingSetId,
      fieldMappingVersionId: binding.fieldMappingVersionId,
      clientId: input.clientId,
    });
  }

  const mappedClaims = { ...input.claims };
  const produced = new Set<string>();
  for (const value of lastWriterMappingValues(runtimeResult.values)) {
    if (value.sourceRef.side !== 'destination') {
      continue;
    }
    if (value.sourceRef.namespace !== destinationNamespace) {
      continue;
    }
    if (isProtectedIdentityMappingDestinationClaim('oidc.claim', value.sourceRef.path)) {
      continue;
    }
    mappedClaims[value.sourceRef.path] = value.value;
    produced.add(value.sourceRef.path);
  }
  // What an exception suppressed has no value: not the claim the request began with either.
  for (const step of suppressedTargets) {
    delete mappedClaims[step.outputTargetRef.path];
    produced.delete(step.outputTargetRef.path);
  }
  if (input.fixedSubject !== undefined) {
    mappedClaims.sub = input.fixedSubject;
    produced.add('sub');
  } else if (input.subjectType === 'pairwise') {
    // The mapping's own sub stands only when one sector-audience persistent identifier step made
    // it and nothing wrote over it; every other value (a copy of the user's id, other steps) is
    // replaced by the built-in pairwise value.
    mappedClaims.sub =
      mappedPairwiseSubject({
        graphRules: binding.graphRules,
        transforms: binding.transforms,
        identifiers: mappedIdentifiers.identifiers,
        destinationNamespace,
        finalSubject: mappedClaims.sub,
      }) ?? (await builtInPairwiseSubject(input, placeholder));
    produced.add('sub');
  }
  // For a test user, the claims whose final value is still the placeholder of a persistent
  // identifier (a later step that wrote another value over it is judged as usual).
  const unevaluated = input.fixture
    ? new Set(
        Object.keys(mappedClaims).filter(
          (claim) => mappedClaims[claim] === placeholder && produced.has(claim)
        )
      )
    : undefined;
  if (input.trace) {
    input.trace.mapping = traceMappingTargets(
      binding,
      destinationNamespace,
      produced,
      unevaluated ?? new Set()
    );
    input.trace.beforeRelease = tracePresence(mappedClaims);
  }
  assertMappedSubjectNotReserved(input, binding, mappedClaims.sub);

  return {
    claims: await applyOIDCDestinationFieldConsent(input, mappedClaims, binding, unevaluated),
    binding,
  };
}

async function loadMappedCustomClaimSources(
  input: ApplyOIDCIdentityMappingInput,
  binding: RuntimeIdentityMappingBinding
): Promise<Record<string, unknown>> {
  let claims = withCanonicalProfileAliases(input.claims);
  const referencedKeys = Array.from(new Set(mappingSourceRefs(binding).map((ref) => ref.path)));
  const missingKeys = () =>
    referencedKeys.filter((path) => !Object.prototype.hasOwnProperty.call(claims, path));

  // The user's own attributes first: the same ones whatever this request's claims carry.
  if (input.sourceAttributes && missingKeys().length > 0) {
    const attributes = withCanonicalProfileAliases(
      (typeof input.sourceAttributes === 'function'
        ? await input.sourceAttributes(missingKeys())
        : input.sourceAttributes) ?? {}
    );
    for (const key of missingKeys()) {
      // Own keys only: a field called `constructor` must not read Object's.
      if (Object.hasOwn(attributes, key) && attributes[key] != null) {
        claims = { ...claims, [key]: attributes[key] };
      }
    }
  }

  // A test user is its attributes alone: nothing is looked up by its ID.
  if (input.fixture) return claims;

  // The platform's mapping is saved without tenant-defined fields, so a key it reads that the
  // claims lack is a standard one. Looking it up among the calling tenant's custom fields would
  // let a tenant's field of the same name stand in for it.
  if (binding.tenantId === PLATFORM_MAPPING_TENANT_ID) return claims;
  const subjectId = typeof input.claims.sub === 'string' ? input.claims.sub : '';
  if (!subjectId) return claims;

  const customKeys = missingKeys();
  if (customKeys.length === 0) return claims;

  const featureConfig = await loadFeatureConfig(input.env, input.tenantId);
  if (!featureConfig.enabled) return claims;
  const sources = await resolveCustomClaimRuntimeSourcesFromEnv(input.env as Env, input.tenantId, {
    accountId: subjectId,
  });
  const resolver = createCustomClaimSchemaResolverFromSources({
    schemaDb: sources.schemaDb,
    nonPiiDb: sources.nonPiiDb,
    piiDb: sources.piiDb,
    cache: input.env.AUTHRIM_CONFIG || null,
    featureConfig,
  });
  const custom = await resolver.resolveFieldValues(input.tenantId, subjectId, customKeys);
  return { ...claims, ...custom.claims };
}

function withCanonicalProfileAliases(claims: Record<string, unknown>): Record<string, unknown> {
  const aliased = { ...claims };
  if (!Object.prototype.hasOwnProperty.call(aliased, 'display_name') && aliased.name != null) {
    aliased.display_name = aliased.name;
  }
  if (!Object.prototype.hasOwnProperty.call(aliased, 'picture_url') && aliased.picture != null) {
    aliased.picture_url = aliased.picture;
  }
  return aliased;
}

async function applyOIDCDestinationFieldConsent(
  input: ApplyOIDCIdentityMappingInput,
  claims: Record<string, unknown>,
  binding: RuntimeIdentityMappingBinding | null,
  unevaluated?: ReadonlySet<string>
): Promise<Record<string, unknown>> {
  // Only a Mapping Set that was selected brings a Destination Profile. An app whose selector names
  // only a profile (no set) never gets here: the selection fails for it (a selector of that older
  // kind is not a choice), so the profile's gate is not dropped in silence.
  const profileId = binding?.destinationProfileId;
  const subjectId = typeof input.claims.sub === 'string' ? input.claims.sub : '';
  const authorizedClaimNames = input.authorizedClaimNames ?? [];
  if (!profileId) return filterOidcClaimsWithoutDestinationProfile(claims);
  if (!subjectId) {
    throw new OIDCIdentityMappingRuntimeError(
      'OIDC destination release requires a subject identifier',
      {
        code: 'policy.missing_destination_subject',
        fieldMappingSetId: binding?.fieldMappingSetId,
        clientId: input.clientId,
      }
    );
  }
  return filterOidcClaimsByDestinationConsent({
    coreAdapter: input.adapter,
    ...destinationProfileSource(input.env),
    tenantId: input.tenantId,
    subjectId,
    clientId: input.clientId,
    profileId,
    surface: input.destinationSurface,
    ...(input.userInfoClaimsInIdToken && input.destinationSurface === 'id_token'
      ? { alsoSurfaces: ['userinfo' as const] }
      : {}),
    grantedScopes: input.grantedScopes,
    ...(input.fixture
      ? { assumedConsent: input.fixture.consent, unevaluatedClaims: unevaluated ?? new Set() }
      : {}),
    ...(input.serverComputedPending ? { serverComputedPending: true } : {}),
    ...(input.trace ? { trace: input.trace } : {}),
    ...(input.releaseOptionalOut ? { optionalOut: input.releaseOptionalOut } : {}),
    ...(input.claimsAuthorizedByRequest
      ? { authorizedClaims: unchangedClaimNames(input.claims, claims) }
      : authorizedClaimNames.length > 0
        ? {
            authorizedClaims: new Set(
              [...unchangedClaimNames(input.claims, claims)].filter((name) =>
                authorizedClaimNames.includes(name)
              )
            ),
          }
        : {}),
    claims,
  });
}

/**
 * The claims the caller handed in that the mapping left with the value it was given. Only these
 * are the ones the caller authorized; a claim the mapping replaced is the mapping's own output.
 */
function unchangedClaimNames(
  authorized: Record<string, unknown>,
  mapped: Record<string, unknown>
): Set<string> {
  const names = new Set<string>();
  for (const [name, value] of Object.entries(authorized)) {
    if (!Object.prototype.hasOwnProperty.call(mapped, name)) continue;
    if (claimValuesEqual(mapped[name], value)) names.add(name);
  }
  return names;
}

/** Equal as JSON values are: arrays in order, object members in any order (address, say). */
function claimValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => claimValuesEqual(item, right[index]))
    );
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const leftEntries = Object.entries(left as Record<string, unknown>);
    const rightRecord = right as Record<string, unknown>;
    return (
      leftEntries.length === Object.keys(rightRecord).length &&
      leftEntries.every(
        ([key, item]) =>
          Object.prototype.hasOwnProperty.call(rightRecord, key) &&
          claimValuesEqual(item, rightRecord[key])
      )
    );
  }
  return false;
}

/**
 * Where the consent filter reads the Destination Profile: `IDENTITY_MAPPING_READ_PORTS` where the
 * runtime has it, else DB_ADMIN, which must then be bound.
 */
function destinationProfileSource(
  env: Partial<Env>
): { profileReader: DestinationProfileReader } | { adminAdapter: DatabaseAdapter } {
  const ports = env.IDENTITY_MAPPING_READ_PORTS;
  if (ports) {
    return {
      profileReader: {
        load: (tenantId, profileId) => ports.loadDestinationProfile({ tenantId, profileId }),
      },
    };
  }
  return {
    adminAdapter: requireDedicatedAdminDatabaseAdapter(env, 'oidc-destination-profile-consent'),
  };
}

/**
 * The stored identifier, source value and exception lookups of the tenant: through
 * `IDENTITY_MAPPING_READ_PORTS` where the runtime has it, else DB_ADMIN (bound when a lookup is
 * made, as before).
 */
function identifierLookups(env: Partial<Env>, tenantId: string) {
  const ports = env.IDENTITY_MAPPING_READ_PORTS;
  if (ports) {
    return {
      lookupStoredIdentifier: (store: string, audience: string, accountId: string) =>
        ports.lookupStoredIdentifier({ tenantId, store, audience, accountId }),
      lookupSourceValue: (source: string, accountId: string) =>
        ports.lookupSourceValue({ tenantId, source, accountId }),
      lookupException: (list: string, accountId: string, audience: string) =>
        ports.lookupException({ tenantId, list, accountId, audience }),
    };
  }
  return {
    lookupStoredIdentifier: (store: string, audience: string, accountId: string) =>
      createStoredIdentifierLookup(
        requireDedicatedAdminDatabaseAdapter(env, 'mapped-identifier-store'),
        tenantId
      )(store, audience, accountId),
    lookupSourceValue: (source: string, accountId: string) =>
      createIdentifierSourceReader(
        requireDedicatedAdminDatabaseAdapter(env, 'identifier-source-values'),
        tenantId
      )(source, accountId),
    lookupException: (list: string, accountId: string, audience: string) =>
      createIdentifierExceptionReader(
        requireDedicatedAdminDatabaseAdapter(env, 'identifier-exceptions'),
        tenantId
      )(list, accountId, audience),
  };
}

/**
 * The tenant's own identifier salt. Where tenant secrets are read through `KEY_RUNTIME_PORTS` it
 * is read from the key state and never made (the tenant's setup writes it); otherwise from its key
 * manager, made on first use.
 */
async function loadDefaultIdentifierSalt(
  env: Partial<Env>,
  tenantId: string
): Promise<string | null> {
  if (env.KEY_RUNTIME_PORTS) {
    const secret = await env.KEY_RUNTIME_PORTS.getSecret({
      tenantId,
      secretRef: DEFAULT_IDENTIFIER_SALT_REF,
    });
    return typeof secret?.active?.value === 'string' ? secret.active.value : null;
  }
  if (!env.KEY_MANAGER) return null;
  return getPersistentIdentifierSecret(env.KEY_MANAGER, tenantId, DEFAULT_IDENTIFIER_SALT_REF);
}

async function getPersistentIdentifierSecret(
  keyManagerNamespace: Env['KEY_MANAGER'],
  tenantId: string,
  secretRef: string
): Promise<string | null> {
  const keyManagerId = keyManagerNamespace.idFromName(`${tenantId}-v3`);
  const keyManager = keyManagerNamespace.get(keyManagerId) as unknown as {
    getOrCreateSecretRpc: (secretRef: string) => Promise<{ active?: { value?: unknown } }>;
  };
  const secret = await keyManager.getOrCreateSecretRpc(secretRef);
  return typeof secret?.active?.value === 'string' ? secret.active.value : null;
}

/** Which claims have a value and which an empty one (null, '' or []); never the value. */
function tracePresence(claims: Record<string, unknown>): Record<string, 'present' | 'empty'> {
  const presence: Record<string, 'present' | 'empty'> = {};
  for (const [claim, value] of Object.entries(claims)) {
    if (value === undefined) continue;
    presence[claim] =
      value === null || value === '' || (Array.isArray(value) && value.length === 0)
        ? 'empty'
        : 'present';
  }
  return presence;
}

/**
 * The claims a mapping fills in the namespace it releases into, with the source attributes each
 * reads (through its edges, and through the edges a transform takes), and whether it gave a value.
 */
function traceMappingTargets(
  binding: RuntimeIdentityMappingBinding,
  destinationNamespace: string,
  produced: ReadonlySet<string>,
  unevaluated: ReadonlySet<string>
): NonNullable<OIDCReleaseTrace['mapping']> {
  const edgeSources = new Map(
    binding.edges.map((edge) => [
      edge.id,
      edge.sourceRef.side === 'source' ? edge.sourceRef.path : '',
    ])
  );
  const targets = new Map<string, { sources: Set<string> }>();
  const target = (claim: string) => {
    let entry = targets.get(claim);
    if (!entry) {
      entry = { sources: new Set() };
      targets.set(claim, entry);
    }
    return entry;
  };
  const releases = (ref: { side: string; namespace: string; path: string }) =>
    ref.side === 'destination' &&
    ref.namespace === destinationNamespace &&
    !isProtectedIdentityMappingDestinationClaim('oidc.claim', ref.path);
  for (const edge of binding.edges) {
    if (!releases(edge.targetRef)) continue;
    const source = edgeSources.get(edge.id);
    const entry = target(edge.targetRef.path);
    if (source) entry.sources.add(source);
  }
  for (const step of binding.transforms ?? []) {
    if (!releases(step.outputTargetRef)) continue;
    const entry = target(step.outputTargetRef.path);
    for (const edgeId of step.inputEdgeIds) {
      const source = edgeSources.get(edgeId);
      if (source) entry.sources.add(source);
    }
  }
  for (const rule of binding.graphRules ?? []) {
    if (!releases(rule.targetRef)) continue;
    const entry = target(rule.targetRef.path);
    const dependencies = analyzeMappingDependencies({ ...rule, edgeCount: rule.edges.length });
    for (const index of dependencies.edgeIndexes) {
      const ref = rule.edges[index].sourceRef;
      if (ref.side === 'source') entry.sources.add(ref.path);
    }
  }
  return [...targets].map(([claim, entry]) => ({
    claim,
    sources: [...entry.sources].sort(),
    produced: produced.has(claim),
    ...(unevaluated.has(claim) ? { notEvaluated: true as const } : {}),
  }));
}

/**
 * Every source field a mapping reads, from the one place that decides it: the sources of its
 * edges (which its transforms read through the edges they take) and the source fields its
 * validation rules check. The attributes to load for a mapping, and the values it is handed,
 * both come from this list, so a field a mapping reads cannot be left unloaded or unpassed.
 */
export function mappingSourceRefs(
  binding: Pick<RuntimeIdentityMappingBinding, 'edges' | 'validationRules'>
): FieldRef[] {
  const refs: FieldRef[] = [];
  const seen = new Set<string>();
  const add = (ref: FieldRef) => {
    if (ref.side !== 'source' || !ref.path) return;
    const key = `${ref.namespace}:${ref.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  for (const edge of binding.edges) add(edge.sourceRef);
  for (const rule of binding.validationRules ?? []) add(rule.targetRef);
  return refs;
}

function toOIDCSourceValues(
  claims: Record<string, unknown>,
  binding: RuntimeIdentityMappingBinding
): SourceValueEnvelope[] {
  const values: SourceValueEnvelope[] = [];
  const seen = new Set<string>();
  for (const ref of mappingSourceRefs(binding)) {
    if (!Object.prototype.hasOwnProperty.call(claims, ref.path)) continue;
    const key = `${ref.namespace}:${ref.path}`;
    if (seen.has(key)) continue;
    values.push({ value: claims[ref.path], sourceRef: ref });
    seen.add(key);
  }
  return values;
}

/**
 * A mapped sub must not take a client or admin principal namespace (client:, machine:,
 * admin_user:), which only those issuance paths use: a token with such a sub would be taken for a
 * non-account subject.
 */
function assertMappedSubjectNotReserved(
  input: ApplyOIDCIdentityMappingInput,
  binding: RuntimeIdentityMappingBinding,
  subject: unknown
): void {
  if (subject === input.claims.sub || typeof subject !== 'string') return;
  if (!isNonAccountSubject(subject)) return;
  throw new OIDCIdentityMappingRuntimeError('OIDC identity mapping produced a reserved subject', {
    code: 'policy.identity_mapping_reserved_subject',
    fieldMappingSetId: binding.fieldMappingSetId,
    fieldMappingVersionId: binding.fieldMappingVersionId,
    clientId: input.clientId,
  });
}

/**
 * The error the release of claims answers with for a failure of the selection or of reading the
 * set it chose: 400 `invalid_client` / `invalid_client_metadata` for a configuration the app
 * cannot be served with (the set it names is gone or inactive, its Destination Profile is not one,
 * a default or the app's own choice is not a value), 500 for a database or settings that cannot be
 * read. Anything else is returned as it is.
 */
export function toOidcIdentityMappingRuntimeError(
  error: unknown,
  context: { clientId?: string } = {}
): unknown {
  if (error instanceof IdentityMappingResolutionError) {
    switch (error.code) {
      case 'set_missing':
      case 'set_inactive':
        return new OIDCIdentityMappingRuntimeError(
          'No active OIDC identity mapping binding found for selected policy',
          {
            code: 'policy.missing_identity_mapping_binding',
            fieldMappingSetId: error.setId,
            clientId: context.clientId,
          }
        );
      case 'destination_profile_invalid':
        return new OIDCIdentityMappingRuntimeError(
          'OIDC identity mapping must reference exactly one Destination Profile',
          {
            code: 'policy.invalid_destination_profile_binding',
            fieldMappingSetId: error.setId,
            clientId: context.clientId,
          }
        );
      default:
        // The Admin database could not be read: not a fault of the app's configuration.
        return error;
    }
  }
  if (error instanceof IdentityMappingSelectionError) {
    if (error.code === 'default_setting_invalid' || error.code === 'client_selector_invalid') {
      return new OIDCIdentityMappingRuntimeError(
        error.code === 'default_setting_invalid'
          ? 'The default OIDC identity mapping is not usable'
          : 'The OIDC identity mapping of the client is not usable',
        {
          code:
            error.code === 'default_setting_invalid'
              ? 'policy.invalid_default_identity_mapping'
              : 'policy.invalid_client_identity_mapping',
          clientId: context.clientId,
        }
      );
    }
  }
  return error;
}

export class OIDCIdentityMappingRuntimeError extends Error {
  constructor(
    message: string,
    public readonly details: {
      code: string;
      fieldMappingSetId?: string;
      fieldMappingVersionId?: string;
      clientId?: string;
      /** The cause is a fault of the infrastructure (a salt, key or lookup), not of the mapping. */
      infrastructure?: boolean;
    }
  ) {
    super(message);
    this.name = 'OIDCIdentityMappingRuntimeError';
  }
}
