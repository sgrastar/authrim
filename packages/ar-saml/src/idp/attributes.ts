import {
  analyzeMappingDependencies,
  withMappingGraph,
} from '@authrim/ar-lib-field-mapping/authoring';
import {
  executeRuntimeMapping,
  findCatalogEntry,
  lastWriterMappingValues,
} from '@authrim/ar-lib-field-mapping/runtime';
import type {
  FieldCatalogBundle,
  FieldCatalogEntry,
  FieldRef,
  FieldMappingSet,
  MappingRuleEdge,
  MappingTransformStep,
  MappingRuleGraph,
  ReasonCode,
  SourceValueEnvelope,
  ValidationRule,
} from '@authrim/ar-lib-field-mapping/contract';
import type {
  SAMLAttribute,
  SAMLAttributeValueType,
  SAMLComputedAttribute,
} from '@authrim/ar-lib-core';
import {
  BUILTIN_PROFILE_CLAIM_KEYS,
  findConflictingSourceIds,
  mappingSourceSubjectPath,
  normalizeSubjectReadPath,
} from '@authrim/ar-lib-core';
import {
  applySAMLInstitutionScopePolicy,
  scopedAttributeKind,
  scopedKindFromHints,
  type SAMLInstitutionScopePolicy,
  type SAMLScopedAttributeKind,
  type SAMLWithheldScopedValues,
} from './institution-scope';

export interface SAMLAttributeSubject {
  id: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  display_name?: string;
  given_name?: string;
  family_name?: string;
  preferred_username?: string;
  picture_url?: string;
  locale?: string;
  claims?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  customClaims?: Record<string, unknown>;
  customFields?: Record<string, unknown>;
  /**
   * The fields the tenant defines that a mapping reads (`authrim.canonical`, path = the field
   * key), by key, read from the stores their schemas name and cast to their types. Set only by
   * withSAMLTenantFieldAttributes for a mapping the tenant owns, never from user data and never
   * for the platform's mapping.
   */
  tenantFields?: Record<string, unknown>;
  /**
   * The keys of the person's effective groups (direct memberships and their ancestors, active
   * only), from the canonical memberships. A rule releases it as `memberOf`; strings only, as the
   * attribute normalisation takes primitives.
   */
  memberOf?: string[];
  /**
   * The person's effective IAL ("IAL2"), read from their assurance evidence. Set only by
   * resolveSAMLAssuranceAttributes, never from user data, and only when a mapping releases it.
   */
  assurance_ial?: string;
  /** The assurance values (eduPersonAssurance URIs) of the person's IAL. Set like assurance_ial. */
  edu_person_assurance?: string[];
  /**
   * The tenant's default institution scope (schacHomeOrganization). Set only by
   * withSAMLInstitutionAttributes from the tenant's settings, never from user data, and only when
   * a mapping releases it.
   */
  schac_home_organization?: string;
  /** The tenant's institution name (the organization name, `o`). Set like schac_home_organization. */
  organization_name?: string;
}

export interface SAMLAttributeReleaseConfig {
  entityId?: string;
  localEntityId?: string;
  tenantId?: string;
  attributeMapping: Record<string, string>;
  attributeReleasePolicy?: {
    attributes: SAMLAttributeReleaseRule[];
  };
  identityMapping?: SAMLIdentityMappingReleaseConfig;
  /**
   * The tenant's registered institution scopes, which the scoped attributes (eduPersonScopedAffiliation,
   * eduPersonPrincipalName) must be under. Left out, the values are released as the mapping gives them.
   */
  institutionScope?: SAMLInstitutionScopePolicy;
  /** The names the tenant registered for its institution, which `o` must be one of. */
  institutionNames?: readonly string[];
}

export interface SAMLAttributeReleaseRule {
  name: string;
  nameFormat?: string;
  friendlyName?: string;
  valueType?: SAMLAttributeValueType;
  source: SAMLAttributeReleaseSource;
  claim?: string;
  value?: string | string[];
  computed?: SAMLComputedAttribute;
  required?: boolean;
}

export interface MissingRequiredSAMLAttribute {
  name: string;
  friendlyName?: string;
  source: SAMLAttributeReleaseSource | 'identity_mapping';
  claim?: string;
}

export interface SAMLIdentityMappingAttributeDescriptor {
  name?: string;
  nameFormat?: string;
  friendlyName?: string;
  valueType?: SAMLAttributeValueType;
  required?: boolean;
}

export type SAMLIdentityMappingRole = 'idp' | 'sp';

export interface SAMLIdentityMappingRuntimeContext {
  role: SAMLIdentityMappingRole;
  tenantId?: string;
  localEntityId?: string;
  partnerEntityId?: string;
  runtimeContext?: Record<string, unknown>;
}

export interface SAMLIdentityMappingFieldMappingBinding {
  graphRules?: MappingRuleGraph[];
  id?: string;
  role?: SAMLIdentityMappingRole;
  /** The tenant the binding applies to (the calling tenant at runtime). */
  tenantId?: string;
  /**
   * The tenant that owns the Mapping Set (the activation's), when the runtime compiled it: the
   * platform's is PLATFORM_MAPPING_TENANT_ID. Not the calling tenant: a shared mapping is saved
   * without the calling tenant's own fields.
   */
  ownerTenantId?: string;
  localEntityId?: string;
  partnerEntityId?: string;
  catalog: FieldCatalogBundle;
  edges: MappingRuleEdge[];
  transforms?: MappingTransformStep[];
  validationRules?: ValidationRule[];
  fieldMappingSet?: FieldMappingSet;
  destinationNamespace?: string;
  attributeDescriptors?: Record<string, SAMLIdentityMappingAttributeDescriptor>;
  fieldMappingSetId?: string;
  fieldMappingVersionId?: string;
  sourceProfileId?: string;
  destinationProfileId?: string;
  destinationFieldPolicies?: Record<string, 'required' | 'optional' | 'hidden'>;
  runtimeContext?: Record<string, unknown>;
}

export interface SAMLIdentityMappingReleaseConfig extends Partial<SAMLIdentityMappingFieldMappingBinding> {
  defaultBinding?: SAMLIdentityMappingFieldMappingBinding;
  bindings?: SAMLIdentityMappingFieldMappingBinding[];
  /** Sign-in time, federation-resolved SP only: attributes the federation requires of every SP. */
  federationRequiredAttributes?: string[];
  /** The part of the mapping that makes the persistent NameID (output into `saml.nameid`). */
  nameId?: {
    graphRules?: MappingRuleGraph[];
    edges: MappingRuleEdge[];
    transforms: MappingTransformStep[];
    /** The mapping's checks on what the NameID is made from. */
    validationRules?: SAMLIdentityMappingFieldMappingBinding['validationRules'];
  };
}

export class MissingRequiredSAMLAttributeError extends Error {
  readonly missingAttributes: MissingRequiredSAMLAttribute[];
  /** The scoped values withheld on the way, which may be why an attribute has none left. */
  readonly withheldScopedValues: SAMLWithheldScopedValues[];

  constructor(
    missingAttributes: MissingRequiredSAMLAttribute[],
    withheldScopedValues: SAMLWithheldScopedValues[] = []
  ) {
    super(
      `Missing required SAML attribute value: ${missingAttributes.map((attr) => attr.name).join(', ')}`
    );
    this.name = 'MissingRequiredSAMLAttributeError';
    this.missingAttributes = missingAttributes;
    this.withheldScopedValues = withheldScopedValues;
  }
}

export class SAMLIdentityMappingRuntimeError extends Error {
  readonly reasons: ReasonCode[];

  constructor(reasons: ReasonCode[]) {
    super(`SAML identity mapping failed: ${reasons.map((item) => item.code).join(', ')}`);
    this.name = 'SAMLIdentityMappingRuntimeError';
    this.reasons = reasons;
  }
}

export type SAMLAttributeReleaseSource =
  | 'claim'
  | 'attribute'
  | 'custom_claim'
  | 'custom_field'
  | 'constant'
  | 'computed';

export interface SAMLAttributeReleaseResult {
  attributes: SAMLAttribute[];
  /** Pending consent item names, independent of attribute values and post-transform output. */
  deferredAttributes?: string[];
  optionalMissingAttributes: MissingRequiredSAMLAttribute[];
  /** Scoped values the tenant's institution scopes did not allow (see institution-scope.ts). */
  withheldScopedValues?: SAMLWithheldScopedValues[];
}

type AttributeValue = string | number | boolean;

/**
 * Build SAML attributes from the existing claim-to-SAML attribute mapping.
 *
 * This keeps the current SAMLSPConfig.attributeMapping contract intact while
 * centralizing the release logic so a policy-backed resolver can replace the
 * mapping source later.
 */
export function buildSAMLAttributesFromMapping(
  subject: SAMLAttributeSubject,
  attributeMapping: Record<string, string> = {}
): SAMLAttribute[] {
  const attributes: SAMLAttribute[] = [];

  for (const [sourceClaim, samlAttributeName] of Object.entries(attributeMapping)) {
    const values = normalizeAttributeValues(readSubjectValue(subject, sourceClaim));
    if (values.length === 0) {
      continue;
    }

    attributes.push({
      name: samlAttributeName,
      values,
    });
  }

  return attributes;
}

export function buildSAMLAttributesForSP(
  subject: SAMLAttributeSubject,
  spConfig: SAMLAttributeReleaseConfig
): SAMLAttribute[] {
  return buildSAMLAttributesForSPWithDiagnostics(subject, spConfig).attributes;
}

export function buildSAMLAttributesForSPWithDiagnostics(
  subject: SAMLAttributeSubject,
  spConfig: SAMLAttributeReleaseConfig
): SAMLAttributeReleaseResult {
  if (spConfig.identityMapping && hasSAMLIdentityMappingRuntimeConfig(spConfig.identityMapping)) {
    return buildSAMLAttributesFromIdentityMapping(
      subject,
      spConfig.identityMapping,
      {
        role: 'idp',
        tenantId: spConfig.tenantId,
        localEntityId: spConfig.localEntityId,
        partnerEntityId: spConfig.entityId,
        runtimeContext: spConfig.identityMapping.runtimeContext,
      },
      spConfig.institutionScope,
      spConfig.institutionNames
    );
  }

  throw new SAMLIdentityMappingRuntimeError([
    {
      category: 'policy',
      code: 'policy.missing_identity_mapping_binding',
      severity: 'critical',
    },
  ]);
}

export function hasSAMLIdentityMappingRuntimeConfig(
  config: SAMLIdentityMappingReleaseConfig
): boolean {
  return (
    isCompleteSAMLIdentityMappingBinding(config) ||
    Boolean(config.defaultBinding) ||
    Boolean(config.bindings?.length)
  );
}

function buildSAMLAttributesFromIdentityMapping(
  subject: SAMLAttributeSubject,
  config: SAMLIdentityMappingReleaseConfig,
  context: SAMLIdentityMappingRuntimeContext,
  institutionScope?: SAMLInstitutionScopePolicy,
  institutionNames?: readonly string[]
): SAMLAttributeReleaseResult {
  const binding = withMappingGraph(resolveSAMLIdentityMappingFieldMappingBinding(config, context));
  const destinationNamespace = binding.destinationNamespace ?? 'saml.attribute';
  const sourceValues = buildIdentityMappingSourceValues(subject, binding.edges, binding.catalog);
  const preparedSteps = (context.runtimeContext ?? binding.runtimeContext)?.mappingPreparedSteps;
  const result = executeRuntimeMapping({
    catalog: binding.catalog,
    graphRules: binding.graphRules,
    sourceCatalogValidation: 'receiver',
    sourceValues,
    edges: binding.edges,
    transforms: binding.transforms,
    validationRules: binding.validationRules,
    fieldMappingSet: binding.fieldMappingSet,
    runtimeContext: context.runtimeContext ?? binding.runtimeContext,
    preparedSteps: preparedSteps instanceof Map ? preparedSteps : undefined,
    allowDeferredOutputs:
      (context.runtimeContext ?? binding.runtimeContext)?.mappingAllowDeferredOutputs === true,
    resolveValidationValues: (values) => resolveSAMLValidationValues(values, binding),
  });

  if (result.status === 'failed') {
    throw new SAMLIdentityMappingRuntimeError(result.reasons);
  }

  // Deferred outputs carry identity only. Do not run value validation or institution scope checks
  // against a fabricated string; the approved release performs those checks on the actual output.
  const deferredAttributes = (result.deferredTargets ?? [])
    .filter((ref) => ref.namespace === destinationNamespace)
    .map((ref) => ({ ...mappedAttributeShape(ref, binding), values: [] }));

  const mappedAttributes: Array<{
    attribute: SAMLAttribute;
    kind: SAMLScopedAttributeKind | null;
  }> = [];
  const provenance = mappedProvenance(binding);
  for (const value of result.values) {
    if (value.sourceRef.namespace !== destinationNamespace) continue;
    const attribute = buildAttributeFromMappedValue(value, binding);
    if (!attribute) continue;
    mappedAttributes.push({
      attribute,
      kind: scopedKindOfMappedValue(value.sourceRef, attribute, binding, provenance),
    });
  }
  // What an attribute is does not rest on the name it is released under: the catalog entry, the
  // path and the fields it is read from say so too (see scopedKindOfMappedValue).
  const kindByName = new Map<string, SAMLScopedAttributeKind>();
  for (const { attribute, kind } of mappedAttributes) {
    if (kind && !kindByName.has(attribute.name)) kindByName.set(attribute.name, kind);
  }
  const kindOf = (attribute: SAMLAttribute): SAMLScopedAttributeKind | null =>
    kindByName.get(attribute.name) ?? scopedAttributeKind(attribute);
  const mapped = applyDestinationFieldReleasePolicy(
    mergeSAMLAttributes(mappedAttributes.map(({ attribute }) => attribute)),
    binding.destinationFieldPolicies
  );
  // Before the required attributes are checked: a required scoped attribute none of whose values
  // is under a registered scope is missing, as any other that has no value.
  const { attributes: scopedAttributes, withheld } = institutionScope
    ? applySAMLInstitutionScopePolicy(mapped, institutionScope, kindOf, institutionNames)
    : { attributes: mapped, withheld: [] };
  const pending = applyDestinationFieldReleasePolicy(
    deferredAttributes,
    binding.destinationFieldPolicies
  );
  const attributes = mergeSAMLAttributes([...scopedAttributes, ...pending]);
  const missingAttributes = findMissingRequiredMappedAttributes(
    attributes,
    binding,
    destinationNamespace
  );

  if (missingAttributes.length > 0) {
    throw new MissingRequiredSAMLAttributeError(missingAttributes, withheld);
  }

  return {
    attributes,
    optionalMissingAttributes: [],
    ...(pending.length > 0
      ? { deferredAttributes: pending.map((attribute) => attribute.name) }
      : {}),
    ...(withheld.length > 0 ? { withheldScopedValues: withheld } : {}),
  };
}

export function resolveSAMLIdentityMappingFieldMappingBinding(
  config: SAMLIdentityMappingReleaseConfig,
  context: SAMLIdentityMappingRuntimeContext
): SAMLIdentityMappingFieldMappingBinding {
  const candidates = [
    ...(config.bindings ?? []),
    ...(config.defaultBinding ? [config.defaultBinding] : []),
    ...(isCompleteSAMLIdentityMappingBinding(config) ? [config] : []),
  ] as SAMLIdentityMappingFieldMappingBinding[];
  const exact = selectBestSAMLIdentityMappingFieldMappingBinding(candidates, context, true);
  if (exact) {
    return exact;
  }
  const scopedDefault = selectBestSAMLIdentityMappingFieldMappingBinding(
    candidates,
    context,
    false
  );
  if (scopedDefault) {
    return scopedDefault;
  }
  throw new SAMLIdentityMappingRuntimeError([
    {
      category: 'policy',
      code: 'policy.missing_identity_mapping_binding',
      severity: 'critical',
    },
  ]);
}

/** The subject keys the identity assurance sources of a mapping read (system.identity.*). */
export const SAML_ASSURANCE_SUBJECT_KEYS = {
  ial: 'assurance_ial',
  eduPersonAssurance: 'edu_person_assurance',
} as const;

/** The subject keys the institution sources of a mapping read (system.identity.*). */
export const SAML_INSTITUTION_SUBJECT_KEYS = {
  homeOrganization: 'schac_home_organization',
  organizationName: 'organization_name',
} as const;

export interface SAMLAssuranceSourceNeeds {
  ial: boolean;
  eduPersonAssurance: boolean;
}

/**
 * Which identity assurance sources the mapping that will release attributes reads, so the
 * person's evidence is read only when an attribute built from it can be released: a source that
 * no edge reads, or whose destination field the SP's release policy hides, is not read. Never
 * throws: a mapping that cannot be resolved needs nothing here (the release itself fails on it).
 */
export function findSAMLAssuranceSourceNeeds(
  config: SAMLIdentityMappingReleaseConfig | undefined,
  context: SAMLIdentityMappingRuntimeContext
): SAMLAssuranceSourceNeeds {
  const needs = findSAMLSystemSourceNeeds(config, context, {
    ial: SAML_ASSURANCE_SUBJECT_KEYS.ial,
    eduPersonAssurance: SAML_ASSURANCE_SUBJECT_KEYS.eduPersonAssurance,
  });
  return { ial: needs.ial, eduPersonAssurance: needs.eduPersonAssurance };
}

/**
 * Which of the named subject keys (each a system source the runtime fills) an edge of the mapping
 * reads and releases.
 */
function findSAMLSystemSourceNeeds<Name extends string>(
  config: SAMLIdentityMappingReleaseConfig | undefined,
  context: SAMLIdentityMappingRuntimeContext,
  subjectKeys: Record<Name, string>
): Record<Name, boolean> {
  const needs = Object.fromEntries(
    (Object.keys(subjectKeys) as Name[]).map((name) => [name, false])
  ) as Record<Name, boolean>;
  if (!config || !hasSAMLIdentityMappingRuntimeConfig(config)) return needs;
  const binding = resolvedMappingBinding(config, context);
  if (!binding) return needs;
  for (const edge of mappingSourceEdges(binding)) {
    const sourcePath = mappingSourceSubjectPath(edge.sourceRef);
    const key = (Object.keys(subjectKeys) as Name[]).find(
      (name) => subjectKeys[name] === sourcePath
    );
    if (!key || needs[key]) continue;
    const attributeName = findMappedAttributeDescriptor(edge.targetRef, binding)?.name;
    const hidden =
      binding.destinationFieldPolicies?.[attributeName ?? edge.targetRef.path] === 'hidden';
    if (!hidden) needs[key] = true;
  }
  return needs;
}

/** The binding the context selects, with its graph; nothing when none matches or it is unusable. */
function resolvedMappingBinding(
  config: SAMLIdentityMappingReleaseConfig,
  context: SAMLIdentityMappingRuntimeContext
): SAMLIdentityMappingFieldMappingBinding | null {
  try {
    return withMappingGraph(resolveSAMLIdentityMappingFieldMappingBinding(config, context));
  } catch {
    return null;
  }
}

/** The edges whose sources a mapping reads, each with the destination it ends in. */
function mappingSourceEdges(binding: SAMLIdentityMappingFieldMappingBinding): MappingRuleEdge[] {
  return binding.graphRules
    ? binding.graphRules.flatMap((rule) => {
        const dependencies = analyzeMappingDependencies({ ...rule, edgeCount: rule.edges.length });
        return [...dependencies.edgeIndexes].map((index) => ({
          ...rule.edges[index],
          targetRef: rule.targetRef,
        }));
      })
    : binding.edges;
}

export interface SAMLTenantFieldSourceNeeds {
  /** The tenant that owns the mapping (the activation's), when the runtime recorded it. */
  ownerTenantId: string | undefined;
  /**
   * The tenant-defined fields the mapping reads into a destination that is shown (an attribute
   * the policies hide reads nothing; a NameID is never hidden), each with the classification the
   * mapping's catalog gives it.
   */
  fields: Array<{ key: string; classification: string }>;
}

/**
 * Which fields the tenant defines a mapping reads (tenantDefinedCanonicalSource), so the release
 * can prepare their values; nothing when the config has no usable binding.
 */
export function findSAMLTenantFieldSourceNeeds(
  config: SAMLIdentityMappingReleaseConfig | undefined,
  context: SAMLIdentityMappingRuntimeContext
): SAMLTenantFieldSourceNeeds | null {
  if (!config || !hasSAMLIdentityMappingRuntimeConfig(config)) return null;
  const binding = resolvedMappingBinding(config, context);
  if (!binding) return null;
  const attributeNamespace = binding.destinationNamespace ?? 'saml.attribute';
  const fields = new Map<string, string>();
  for (const edge of mappingSourceEdges(binding)) {
    const entry = tenantDefinedCanonicalSource(binding.catalog, edge.sourceRef);
    if (!entry || fields.has(entry.path)) continue;
    if (edge.targetRef.namespace === attributeNamespace) {
      const attributeName = findMappedAttributeDescriptor(edge.targetRef, binding)?.name;
      if (binding.destinationFieldPolicies?.[attributeName ?? edge.targetRef.path] === 'hidden') {
        continue;
      }
    }
    fields.set(entry.path, entry.classification);
  }
  return {
    ownerTenantId: binding.ownerTenantId,
    fields: [...fields].map(([key, classification]) => ({ key, classification })),
  };
}

function isCompleteSAMLIdentityMappingBinding(
  config: SAMLIdentityMappingReleaseConfig
): config is SAMLIdentityMappingFieldMappingBinding {
  return Boolean(config.catalog && Array.isArray(config.edges));
}

function bindingMatches(
  binding: SAMLIdentityMappingFieldMappingBinding,
  context: SAMLIdentityMappingRuntimeContext,
  requirePartnerMatch: boolean
): boolean {
  if (binding.role && binding.role !== context.role) {
    return false;
  }
  if (!scopeMatches(binding.tenantId, context.tenantId)) {
    return false;
  }
  if (!scopeMatches(binding.localEntityId, context.localEntityId)) {
    return false;
  }
  if (requirePartnerMatch) {
    return Boolean(
      binding.partnerEntityId &&
      context.partnerEntityId &&
      binding.partnerEntityId === context.partnerEntityId
    );
  }
  return !binding.partnerEntityId;
}

function selectBestSAMLIdentityMappingFieldMappingBinding(
  candidates: SAMLIdentityMappingFieldMappingBinding[],
  context: SAMLIdentityMappingRuntimeContext,
  requirePartnerMatch: boolean
): SAMLIdentityMappingFieldMappingBinding | undefined {
  return candidates
    .filter((candidate) => bindingMatches(candidate, context, requirePartnerMatch))
    .sort((left, right) => bindingSpecificity(right) - bindingSpecificity(left))[0];
}

function scopeMatches(bindingScope: string | undefined, contextScope: string | undefined): boolean {
  return !bindingScope || bindingScope === contextScope;
}

function bindingSpecificity(binding: SAMLIdentityMappingFieldMappingBinding): number {
  return (
    (binding.role ? 1 : 0) +
    (binding.tenantId ? 2 : 0) +
    (binding.localEntityId ? 4 : 0) +
    (binding.partnerEntityId ? 8 : 0)
  );
}

export function buildIdentityMappingSourceValues(
  subject: SAMLAttributeSubject,
  edges: MappingRuleEdge[],
  /** The mapping's catalog: without it no source reads the tenant's fields. */
  catalog?: FieldCatalogBundle
): SourceValueEnvelope[] {
  // A value is matched to an edge by the catalog entry id the edge names, so one id may not stand
  // for different reads: the value read for one would be released as the other's. Nor may a read
  // of the tenant's value share a source with another read; a reference that reads no such value
  // here (none prepared, or none for its field) reads the subject as before, whatever its form.
  const sourceRefs = edges.map((edge) => edge.sourceRef);
  if (
    findConflictingSourceIds(sourceRefs).length > 0 ||
    (catalog && findConflictingTenantFieldReads(subject, catalog, sourceRefs).length > 0)
  ) {
    throw new SAMLIdentityMappingRuntimeError([
      {
        category: 'policy',
        code: 'policy.mapping_source_reference_conflict',
        severity: 'critical',
      },
    ]);
  }

  const seen = new Set<string>();
  const values: SourceValueEnvelope[] = [];

  for (const edge of edges) {
    const key = fieldRefKey(edge.sourceRef);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    values.push({
      value: readMappingSourceValue(subject, edge.sourceRef, catalog),
      sourceRef: edge.sourceRef,
      metadata: {
        sourceType: edge.sourceRef.namespace,
        fieldPath: edge.sourceRef.path,
      },
    });
  }

  return values;
}

/** What a mapping keeps about a field that says what it is: its path, catalog entry id and path. */
function fieldHints(
  binding: SAMLIdentityMappingFieldMappingBinding,
  ref: FieldRef,
  withCatalogEntry: boolean
): string[] {
  const hints = [ref.path];
  if (ref.catalogEntryId) hints.push(ref.catalogEntryId);
  if (withCatalogEntry) {
    const entry = findCatalogEntry(binding.catalog, ref);
    if (entry) hints.push(entry.id, entry.path);
  }
  return hints;
}

/**
 * Where each destination's value comes from, by destination (namespace and path): the fields it is read from and
 * the fields it passes through on the way when a transform takes it from its input edges (so a
 * value that goes through a hidden intermediate field and a copy is still known for what it
 * started as). A value read from a field called
 * eduPersonPrincipalName is a principal name whatever it is released as.
 */
function provenanceKey(ref: Pick<FieldRef, 'namespace' | 'path'>): string {
  // The namespace is part of the identity: a field called mail in one namespace is not another's.
  return `${ref.namespace}:${ref.path}`;
}

function mappedProvenance(binding: SAMLIdentityMappingFieldMappingBinding): Map<string, string[]> {
  const byPath = new Map<string, Set<string>>();
  const add = (path: string, hints: readonly string[]): void => {
    const set = byPath.get(path) ?? new Set<string>();
    for (const hint of hints) set.add(hint);
    byPath.set(path, set);
  };
  const edgesById = new Map(binding.edges.map((edge) => [edge.id, edge]));
  for (const edge of binding.edges)
    add(provenanceKey(edge.targetRef), fieldHints(binding, edge.sourceRef, false));
  // A transform's output is what its input edges carry, whatever field they end in (hidden or not).
  for (const step of binding.transforms ?? []) {
    for (const id of step.inputEdgeIds) {
      const edge = edgesById.get(id);
      if (!edge) continue;
      add(provenanceKey(step.outputTargetRef), [
        ...fieldHints(binding, edge.sourceRef, false),
        ...fieldHints(binding, edge.targetRef, true),
      ]);
    }
  }
  for (const rule of binding.graphRules ?? []) {
    const dependencies = analyzeMappingDependencies({ ...rule, edgeCount: rule.edges.length });
    for (const index of dependencies.edgeIndexes) {
      const edge = rule.edges[index];
      add(provenanceKey(rule.targetRef), [
        ...fieldHints(binding, edge.sourceRef, false),
        ...fieldHints(binding, edge.targetRef, true),
      ]);
    }
  }
  return new Map([...byPath].map(([path, hints]) => [path, [...hints]]));
}

/**
 * Which scoped attribute a mapped value is, from everything the mapping keeps about it: the name
 * and friendly name it is released under, the destination's catalog entry and path (what a
 * transform's output names too), and the fields it is read from. Null when none says one.
 */
function scopedKindOfMappedValue(
  target: FieldRef,
  attribute: SAMLAttribute,
  binding: SAMLIdentityMappingFieldMappingBinding,
  provenance: Map<string, string[]>
): SAMLScopedAttributeKind | null {
  const entry = findCatalogEntry(binding.catalog, target);
  return scopedKindFromHints([
    attribute.name,
    attribute.friendlyName,
    target.path,
    target.catalogEntryId,
    entry?.id,
    entry?.path,
    ...(provenance.get(provenanceKey(target)) ?? []),
  ]);
}

function buildAttributeFromMappedValue(
  mappedValue: SourceValueEnvelope,
  config: SAMLIdentityMappingFieldMappingBinding
): SAMLAttribute | null {
  const values = normalizeAttributeValues(mappedValue.value);
  if (values.length === 0) {
    return null;
  }
  return {
    ...mappedAttributeShape(mappedValue.sourceRef, config),
    values,
  };
}

function mappedAttributeShape(
  ref: FieldRef,
  config: SAMLIdentityMappingFieldMappingBinding
): Omit<SAMLAttribute, 'values'> {
  const descriptor = findMappedAttributeDescriptor(ref, config);
  return {
    name: descriptor?.name ?? ref.path,
    nameFormat: descriptor?.nameFormat,
    friendlyName: descriptor?.friendlyName,
    valueType: resolveMappedAttributeValueType(ref, config, descriptor),
  };
}

/** Mirror attribute grouping and deduplication before lexical serialization, retaining value types. */
function resolveSAMLValidationValues(
  values: SourceValueEnvelope[],
  binding: SAMLIdentityMappingFieldMappingBinding
): SourceValueEnvelope[] {
  const namespace = binding.destinationNamespace ?? 'saml.attribute';
  const groups = new Map<
    string,
    {
      refs: Map<string, SourceValueEnvelope>;
      values: Map<string, AttributeValue>;
      multi: boolean;
    }
  >();
  for (const value of values) {
    if (value.sourceRef.namespace !== namespace) continue;
    const key = samlAttributeKey({ ...mappedAttributeShape(value.sourceRef, binding), values: [] });
    const group = groups.get(key) ?? {
      refs: new Map<string, SourceValueEnvelope>(),
      values: new Map<string, AttributeValue>(),
      multi: false,
    };
    group.refs.set(fieldRefKey(value.sourceRef), value);
    const raw = rawAttributeValues(value.value);
    if (raw.length && Array.isArray(value.value)) group.multi = true;
    for (const item of raw) {
      if (!group.values.has(String(item))) group.values.set(String(item), item);
    }
    groups.set(key, group);
  }
  return [
    ...lastWriterMappingValues(values.filter((value) => value.sourceRef.namespace !== namespace)),
    ...[...groups.values()].flatMap((group) => {
      const raw = [...group.values.values()];
      return [...group.refs.values()].map((ref) => ({
        ...ref,
        value: raw.length === 1 && !group.multi ? raw[0] : raw,
      }));
    }),
  ];
}

function resolveMappedAttributeValueType(
  fieldRef: FieldRef,
  config: SAMLIdentityMappingFieldMappingBinding,
  descriptor?: SAMLIdentityMappingAttributeDescriptor
): SAMLAttributeValueType | undefined {
  return (
    descriptor?.valueType ??
    coerceSAMLAttributeValueType((fieldRef as FieldRef & { valueType?: string }).valueType) ??
    coerceSAMLAttributeValueType(findCatalogEntry(config.catalog, fieldRef)?.valueType)
  );
}

function coerceSAMLAttributeValueType(valueType?: string): SAMLAttributeValueType | undefined {
  const normalized = valueType?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === 'saml:persistent-nameid') {
    return 'saml:persistent-nameid';
  }
  if (normalized === 'xs:boolean') {
    return 'xs:boolean';
  }
  if (normalized === 'xs:integer') {
    return 'xs:integer';
  }
  if (normalized === 'xs:datetime') {
    return 'xs:dateTime';
  }
  if (normalized === 'xs:anyuri') {
    return 'xs:anyURI';
  }
  if (normalized === 'xs:string') {
    return 'xs:string';
  }
  return undefined;
}

function mergeSAMLAttributes(attributes: SAMLAttribute[]): SAMLAttribute[] {
  const merged = new Map<string, SAMLAttribute>();

  for (const attribute of attributes) {
    const key = samlAttributeKey(attribute);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...attribute, values: dedupeAttributeValues(attribute.values) });
      continue;
    }
    existing.values = dedupeAttributeValues([...existing.values, ...attribute.values]);
  }

  return Array.from(merged.values());
}

function samlAttributeKey(attribute: SAMLAttribute): string {
  return [
    attribute.name,
    attribute.nameFormat ?? '',
    attribute.friendlyName ?? '',
    attribute.valueType ?? '',
  ].join('\u0000');
}

function dedupeAttributeValues(values: string[]): string[] {
  return Array.from(new Set(values));
}

function findMissingRequiredMappedAttributes(
  attributes: SAMLAttribute[],
  config: SAMLIdentityMappingFieldMappingBinding,
  destinationNamespace: string
): MissingRequiredSAMLAttribute[] {
  const emittedNames = new Set(attributes.map((attribute) => attribute.name));
  return dedupeMissingAttributes(
    Object.entries(config.destinationFieldPolicies ?? {}).flatMap(([name, mode]) => {
      if (mode !== 'required' || emittedNames.has(name)) return [];
      const entry = config.catalog.entries.find(
        (candidate) => candidate.namespace === destinationNamespace && candidate.path === name
      );
      const descriptor = entry
        ? findMappedAttributeDescriptor(
            {
              side: 'destination',
              namespace: entry.namespace,
              path: entry.path,
              catalogEntryId: entry.id,
            },
            config
          )
        : undefined;
      return [
        {
          name,
          friendlyName: descriptor?.friendlyName,
          source: 'identity_mapping' as const,
          claim: entry?.path ?? name,
        },
      ];
    })
  );
}

function applyDestinationFieldReleasePolicy(
  attributes: SAMLAttribute[],
  policies?: Record<string, 'required' | 'optional' | 'hidden'>
): SAMLAttribute[] {
  if (!policies) return attributes;
  return attributes.filter((attribute) => policies[attribute.name] !== 'hidden');
}

function findMappedAttributeDescriptor(
  fieldRef: FieldRef,
  config: SAMLIdentityMappingFieldMappingBinding
): SAMLIdentityMappingAttributeDescriptor | undefined {
  const descriptors = config.attributeDescriptors ?? {};
  // Own keys only: a field may be named constructor or toString, and must not find Object's.
  const own = (key: string) => (Object.hasOwn(descriptors, key) ? descriptors[key] : undefined);
  return (
    (fieldRef.catalogEntryId ? own(fieldRef.catalogEntryId) : undefined) ??
    own(fieldRef.path) ??
    own(`${fieldRef.namespace}:${fieldRef.path}`)
  );
}

function dedupeMissingAttributes(
  missingAttributes: MissingRequiredSAMLAttribute[]
): MissingRequiredSAMLAttribute[] {
  const seen = new Set<string>();
  const deduped: MissingRequiredSAMLAttribute[] = [];
  for (const attribute of missingAttributes) {
    const key = `${attribute.name}:${attribute.friendlyName ?? ''}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(attribute);
  }
  return deduped;
}

function readMappingSourceValue(
  subject: SAMLAttributeSubject,
  fieldRef: FieldRef,
  catalog: FieldCatalogBundle | undefined
): unknown {
  const value = readSubjectValue(subject, mappingSourceSubjectPath(fieldRef));
  if (value !== undefined || !catalog || !tenantDefinedCanonicalSource(catalog, fieldRef)) {
    return value;
  }
  // A field the tenant defines has no place of its own on the subject; the release prepared its
  // value (withSAMLTenantFieldAttributes) under its key.
  const fields = subject.tenantFields;
  return fields && Object.hasOwn(fields, fieldRef.path) ? fields[fieldRef.path] : undefined;
}

/** The id of the catalog entry made from a tenant's field schema (identity-mapping-runtime-resolver). */
const TENANT_FIELD_CATALOG_ENTRY_PREFIX = 'field.canonical.';

/**
 * The canonical paths no tenant field may stand in for when the subject lacks the value: the
 * subject's own keys (its id and the values the release steps set on it), the keys the custom
 * claims API reserves (the built-in profile fields and the standard profile claims), and the
 * paths of the seeded canonical catalog's entries. The seeded entries share the tenant fields' id
 * form (`field.canonical.<path>`), so at release time a reference to one cannot be told from a
 * reference to a tenant field of the same name: a mapping compiled against the standard
 * `lifecycle_state` must not start releasing a field the tenant defines later under that name.
 * Any other key a tenant's schema names is the tenant's own field, `uid` and `created_at`
 * included: the system's value of such a name (`system.identity.created_at`) reads another place
 * and is told apart by its namespace and id, not by its name.
 */
const STANDARD_CANONICAL_PATHS: ReadonlySet<string> = new Set([
  // The built-in profile fields every tenant has (the API reserves their keys).
  ...BUILTIN_PROFILE_CLAIM_KEYS,
  // The subject itself, the aliases of its id, and what the release steps set.
  'id',
  'user_id',
  'sub',
  'account_id',
  'claims',
  'attributes',
  'customClaims',
  'customFields',
  'tenantFields',
  'memberOf',
  'assurance_ial',
  'edu_person_assurance',
  'schac_home_organization',
  'organization_name',
  // The standard profile claims the custom claims API reserves.
  'name',
  'given_name',
  'family_name',
  'middle_name',
  'nickname',
  'preferred_username',
  'email',
  'email_verified',
  'phone_number',
  'phone_number_verified',
  'address',
  'address_formatted',
  'address_street_address',
  'address_locality',
  'address_region',
  'address_postal_code',
  'address_country',
  'profile',
  'picture',
  'website',
  'gender',
  'birthdate',
  'zoneinfo',
  'locale',
  'updated_at',
  // The seeded canonical catalog's other entries (setup), of the tenant fields' id form.
  'group_membership',
  'entitlements',
  'subject_id',
  'linked_identity',
  'lifecycle_state',
]);

/**
 * The catalog entry of a field the tenant defines that a source reads, if it is one: an entry made
 * from the tenant's field schema, read by the field's own key. The entry is the one the reference
 * names (by its id, else by its namespace and path or an alias of the entry's such as
 * `oidc:<key>`), and the reference must name the field's own place (`authrim.canonical:<key>`, or
 * the `oidc:<key>` alias the control plane's catalog gives it) and read the same place as the
 * entry: a reference into the custom fields, or a system reference (`authrim.system:*`), that
 * happens to carry the field's id names another place, whatever aliases a saved catalog holds. A
 * system source (`system.identity.*`) or a standard field is never one, whatever its name.
 */
export function tenantDefinedCanonicalSource(
  catalog: FieldCatalogBundle,
  ref: Pick<FieldRef, 'namespace' | 'path' | 'catalogEntryId'>
): FieldCatalogEntry | undefined {
  if (!ref.path || ref.path.includes('.') || STANDARD_CANONICAL_PATHS.has(ref.path)) {
    return undefined;
  }
  const entry = findCatalogEntry(catalog, ref);
  if (
    !entry ||
    entry.namespace !== 'authrim.canonical' ||
    entry.path !== ref.path ||
    entry.id !== `${TENANT_FIELD_CATALOG_ENTRY_PREFIX}${ref.path}` ||
    !namesTenantFieldPlace(entry, ref) ||
    mappingSourceSubjectPath(ref) !== mappingSourceSubjectPath(entry)
  ) {
    return undefined;
  }
  return entry;
}

/**
 * Whether a reference names a tenant field's own place: the entry's namespace and path, or the
 * `oidc:<key>` alias the control plane gives the field (the runtime's entries do not carry it, so
 * it is known by its form). No other alias a saved catalog holds counts: one of a system name
 * would let a system reference read the tenant's field.
 */
function namesTenantFieldPlace(
  entry: FieldCatalogEntry,
  ref: Pick<FieldRef, 'namespace' | 'path'>
): boolean {
  return entry.path === ref.path && (ref.namespace === entry.namespace || ref.namespace === 'oidc');
}

/**
 * The sources that both a read of the tenant's value and another read are matched to: an edge's
 * value is found by catalog entry id where both name one, else by place (side, namespace and
 * path), so the tenant's value read for one reference would be released as the other's (or the
 * other's nothing as the tenant field's). A reference reads the tenant's value when the subject
 * has none at its place and the prepared fields hold one for it: a reference of the same form
 * whose field has no value reads nothing either way, and is no conflict. Returns the ids and
 * places (`side:namespace:path`) in conflict.
 */
function findConflictingTenantFieldReads(
  subject: SAMLAttributeSubject,
  catalog: FieldCatalogBundle,
  refs: readonly FieldRef[]
): string[] {
  const byId = new Map<string, boolean>();
  const byPlace = new Map<string, { reads: Set<boolean>; withoutId: boolean }>();
  const conflicting = new Set<string>();
  for (const ref of refs) {
    const reads = readsTenantFieldValue(subject, catalog, ref);
    if (ref.catalogEntryId) {
      const existing = byId.get(ref.catalogEntryId);
      if (existing === undefined) byId.set(ref.catalogEntryId, reads);
      else if (existing !== reads) conflicting.add(ref.catalogEntryId);
    }
    const placeKey = `${ref.side}:${ref.namespace}:${ref.path}`;
    const place = byPlace.get(placeKey) ?? { reads: new Set<boolean>(), withoutId: false };
    place.reads.add(reads);
    place.withoutId ||= !ref.catalogEntryId;
    byPlace.set(placeKey, place);
  }
  for (const [placeKey, place] of byPlace) {
    // A reference without an id is matched by place, to any value of the place.
    if (place.withoutId && place.reads.size > 1) conflicting.add(placeKey);
  }
  return [...conflicting];
}

/** Whether a source reads the tenant's value: the subject has none, and the prepared fields one. */
function readsTenantFieldValue(
  subject: SAMLAttributeSubject,
  catalog: FieldCatalogBundle,
  ref: FieldRef
): boolean {
  const fields = subject.tenantFields;
  return (
    fields !== undefined &&
    Object.hasOwn(fields, ref.path) &&
    readSubjectValue(subject, mappingSourceSubjectPath(ref)) === undefined &&
    tenantDefinedCanonicalSource(catalog, ref) !== undefined
  );
}

function fieldRefKey(fieldRef: FieldRef): string {
  return fieldRef.catalogEntryId
    ? `id:${fieldRef.catalogEntryId}`
    : `${fieldRef.side}:${fieldRef.namespace}:${fieldRef.path}`;
}

/**
 * A value of the subject at a key path. The path is normalized first (normalizeSubjectReadPath,
 * shared with the release safety check): this is the only place a path is read, so what is
 * classified and what is read are the same place.
 */
function readSubjectValue(subject: SAMLAttributeSubject, sourceClaim: string): unknown {
  const path = normalizeSubjectReadPath(sourceClaim).split('.');
  // The prepared tenant fields are read only through the tenant-defined source that names them
  // (readMappingSourceValue), under that source's classification: never as a place of their own.
  if (path[0] === 'tenantFields') return undefined;

  if (path.length === 1) {
    return Object.hasOwn(subject, path[0])
      ? subject[path[0] as keyof SAMLAttributeSubject]
      : undefined;
  }

  const [root, ...rest] = path;
  const rootValue = readRootValue(subject, root);
  if (!isRecord(rootValue)) {
    return undefined;
  }

  return readNestedValue(rootValue, rest);
}

function readRootValue(subject: SAMLAttributeSubject, root: string): unknown {
  switch (root) {
    case 'claims':
      return subject.claims;
    case 'attributes':
      return subject.attributes;
    case 'customClaims':
      return subject.customClaims;
    case 'customFields':
      return subject.customFields;
    default:
      return Object.hasOwn(subject, root) ? subject[root as keyof SAMLAttributeSubject] : undefined;
  }
}

function readNestedValue(record: Record<string, unknown>, path: string[]): unknown {
  let current: unknown = record;

  for (const segment of path) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = Object.hasOwn(current, segment) ? current[segment] : undefined;
  }

  return current;
}

function normalizeAttributeValues(value: unknown): string[] {
  return rawAttributeValues(value).map(String);
}

function rawAttributeValues(value: unknown): AttributeValue[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => rawAttributeValues(item));
  }

  if (isAttributeValue(value)) {
    const stringValue = String(value);
    return stringValue.length > 0 ? [value] : [];
  }

  return [];
}

function isAttributeValue(value: unknown): value is AttributeValue {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
