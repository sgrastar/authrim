import { equivalentMappingSnapshotHashes } from './mapping-snapshot-equivalence';
import {
  parseStoredAuthoringGraph,
  parseStoredJsonArray,
  type StoredAuthoringGraph,
  type StoredCatalogEntry,
  type StoredCompiledMappingSnapshot,
  type StoredFieldMappingActivation,
} from './mapping-graph-snapshot';
import {
  readMappingReference,
  validateMappingRuleGraph,
  TRANSFORM_OPERATION_SCHEMAS,
  analyzeMappingDependencies,
  withMappingGraph,
} from '@authrim/ar-lib-field-mapping/authoring';
import type {
  Cardinality,
  FieldCatalogBundle,
  FieldRef,
  FieldMappingSet,
  MappingRuleEdge,
  MappingTransformStep,
  MappingRuleGraph,
  RedactionClassification,
  TargetType,
  ValidationRule,
  ValidationRuleKind,
} from '@authrim/ar-lib-field-mapping/contract';
import type { DatabaseAdapter } from '../db/adapter';
import {
  PLATFORM_MAPPING_TENANT_ID,
  RuntimeIdentityMappingOwnerError,
} from './identity-mapping-owner';
import {
  catalogReferenceResolver,
  isDestinationOnlyTargetType,
  findConflictingSourceIds,
  mappingDestinationProfileIds,
  mappingReferenceCatalogEntryId,
  mappingReferencePath,
  mappingReferenceProfileId,
  normalizeDestinationProfileReference,
  resolveSourceClassification,
  sensitiveClassificationRank,
} from './identity-mapping-source-reads';

export type RuntimeIdentityMappingProtocol = 'saml' | 'oidc' | 'vc' | string;
export type RuntimeIdentityMappingRole = 'idp' | 'sp' | 'op' | 'rp' | string;

export interface RuntimeIdentityMappingResolutionContext {
  /** The tenant the call is made for. Activation scopes are matched against it. */
  tenantId: string;
  /**
   * The tenant ID that owns the Mapping Set and every row under it, when that is not the calling
   * tenant: only `PLATFORM_MAPPING_TENANT_ID` is accepted, and only together with
   * `fieldMappingSetId` (the platform's sets are read when one is named, and never searched for).
   * Unset, the calling tenant owns them.
   */
  ownerTenantId?: string;
  protocol: RuntimeIdentityMappingProtocol;
  role: RuntimeIdentityMappingRole;
  fieldMappingSetId?: string;
  fieldMappingVersionId?: string;
  localEntityId?: string;
  partnerEntityId?: string;
  clientId?: string;
  providerId?: string;
  credentialProfileId?: string;
  credentialConfigurationId?: string;
  direction?: 'issuance' | 'verification' | string;
  destinationProfileId?: string;
  /**
   * Give a snapshot compiled against the tenant's canonical fields (a catalog version derived on
   * the fly, with nothing stored under it) the stored default canonical catalog's entries, so the
   * classification of its sources can be told. Off, such a catalog stays empty, as it always was
   * for the callers that do not judge sources by it.
   */
  resolveCanonicalCatalog?: boolean;
  /**
   * Resolve the mapping's references against the catalog the way a Mapping Set the platform owns
   * is judged (see `catalogReferenceResolver`): an entry's row ID is brought to the stable ID the
   * runtime catalog carries, and a source that names no place reads the place of its entry. Off,
   * every reference is returned
   * as stored, as for every caller before it; the read of a Mapping Set the platform owns for OIDC
   * turns it on.
   */
  normalizeCatalogEntryIds?: boolean;
  /** Include stored profile-tagged targets for administrative binding validation. */
  includeStoredProfileTargets?: boolean;
}

export interface RuntimeIdentityMappingBinding {
  graphRules?: MappingRuleGraph[];
  /** Stored target profile references for binding validation, separate from executable FieldRefs. */
  storedProfileTargets?: Array<FieldRef & { profileId: string }>;
  id: string;
  /** The tenant ID that owns the activation (the calling tenant unless `ownerTenantId` was given). */
  tenantId: string;
  fieldMappingSetId: string;
  fieldMappingVersionId: string;
  mappingSnapshotHash: string;
  /** Restored snapshots cannot authorize historical pins until compiled by this server. */
  mappingSnapshotPinTrusted?: boolean;
  /** Previous hashes of this exact snapshot, recorded by the format-only migration. */
  equivalentMappingSnapshotHashes?: string[];
  catalog: FieldCatalogBundle;
  edges: MappingRuleEdge[];
  transforms: MappingTransformStep[];
  validationRules: ValidationRule[];
  fieldMappingSet: FieldMappingSet;
  activationScope: Record<string, unknown>;
  destinationNamespace?: string;
  sourceProfileId?: string;
  destinationProfileId?: string;
  destinationProfileIds: string[];
}

export interface RuntimeDestinationReleaseField {
  key: string;
  classification: string;
  requiredScopes: string[];
}

/** Why a mapping may not release a field (named in audit events and logs; never carries a value). */
export type RuntimeIdentityMappingReleaseSafetyReason =
  | 'classification_lowered'
  | 'scope_required'
  | 'source_classification_unknown'
  | 'edge_reference_invalid'
  | 'source_reference_conflict';

export class RuntimeIdentityMappingReleaseSafetyError extends Error {
  constructor(
    message: string,
    readonly field: string,
    readonly reason: RuntimeIdentityMappingReleaseSafetyReason = 'classification_lowered'
  ) {
    super(message);
    this.name = 'RuntimeIdentityMappingReleaseSafetyError';
  }
}

export interface RuntimeIdentityMappingReleaseSafetyOptions {
  /**
   * Refuse a field whose source classification cannot be told (a source the catalog does not
   * describe and the runtime does not define), instead of letting it through unchecked.
   */
  requireKnownSources?: boolean;
}

export function assertRuntimeIdentityMappingReleaseSafety(
  binding: Pick<RuntimeIdentityMappingBinding, 'catalog' | 'edges' | 'graphRules'>,
  destinationFields: RuntimeDestinationReleaseField[],
  requireSensitiveScopes: boolean,
  options: RuntimeIdentityMappingReleaseSafetyOptions = {}
): void {
  if (binding.graphRules) {
    binding = {
      ...binding,
      edges: binding.graphRules.flatMap((rule) => {
        const dependencies = analyzeMappingDependencies({ ...rule, edgeCount: rule.edges.length });
        return [...dependencies.edgeIndexes].map((index) => ({
          ...rule.edges[index],
          targetRef: rule.targetRef,
        }));
      }),
    };
  }
  const destinationByKey = new Map(destinationFields.map((field) => [field.key, field]));
  if (options.requireKnownSources) {
    assertKnownSourcesReleaseSafety(binding, destinationByKey, requireSensitiveScopes);
    return;
  }
  for (const edge of binding.edges) {
    if (edge.sourceRef.side !== 'source' || edge.targetRef.side !== 'destination') continue;
    const destination = destinationByKey.get(edge.targetRef.path);
    const source = findCatalogEntry(binding.catalog, edge.sourceRef);
    if (!source || !destination) continue;
    assertReleaseAllowed(
      source.classification,
      destination,
      edge.targetRef.path,
      requireSensitiveScopes
    );
  }
}

/**
 * The strict check: every edge is judged by what it reads, whether or not its destination is a
 * field of the profile (a value made for an edge can be matched to another edge, so an edge that
 * is not itself released is not exempt).
 * - An edge's sides must be what they are called: a source reference that says it is a
 *   destination (or the reverse) is not skipped, it is refused.
 * - The classification of a source is that of the place it reads (resolveSourceClassification);
 *   when that cannot be told, or the entry id it names is another place's, the edge is refused.
 * - One catalog entry id for two different reads is refused.
 */
function assertKnownSourcesReleaseSafety(
  binding: Pick<RuntimeIdentityMappingBinding, 'catalog' | 'edges'>,
  destinationByKey: Map<string, RuntimeDestinationReleaseField>,
  requireSensitiveScopes: boolean
): void {
  for (const edge of binding.edges) {
    if (edge.sourceRef.side !== 'source' || edge.targetRef.side !== 'destination') {
      throw new RuntimeIdentityMappingReleaseSafetyError(
        `Identity mapping edge references are not a source and a destination for ${edge.targetRef.path}`,
        edge.targetRef.path,
        'edge_reference_invalid'
      );
    }
  }
  const [conflict] = findConflictingSourceIds(binding.edges.map((edge) => edge.sourceRef));
  if (conflict) {
    throw new RuntimeIdentityMappingReleaseSafetyError(
      `Identity mapping names one catalog entry for different reads: ${conflict}`,
      conflict,
      'source_reference_conflict'
    );
  }
  const entries = binding.catalog.entries.map((entry) => ({
    ids: [entry.id],
    namespace: entry.namespace,
    path: entry.path,
    classification: entry.classification,
    targetType: entry.targetType,
  }));
  for (const edge of binding.edges) {
    const classification = resolveSourceClassification(entries, edge.sourceRef);
    if (classification === null) {
      throw new RuntimeIdentityMappingReleaseSafetyError(
        `Identity mapping source classification is unknown for ${edge.targetRef.path}`,
        edge.targetRef.path,
        'source_classification_unknown'
      );
    }
    const destination = destinationByKey.get(edge.targetRef.path);
    if (destination) {
      assertReleaseAllowed(
        classification,
        destination,
        edge.targetRef.path,
        requireSensitiveScopes
      );
    }
  }
}

function assertReleaseAllowed(
  sourceClassification: string,
  destination: RuntimeDestinationReleaseField,
  field: string,
  requireSensitiveScopes: boolean
): void {
  const sourceSensitivity = sensitiveClassificationRank(sourceClassification);
  if (sourceSensitivity === 0) return;
  if (sensitiveClassificationRank(destination.classification) < sourceSensitivity) {
    throw new RuntimeIdentityMappingReleaseSafetyError(
      `Identity mapping cannot lower sensitive classification for ${field}`,
      field,
      'classification_lowered'
    );
  }
  if (requireSensitiveScopes && destination.requiredScopes.length === 0) {
    throw new RuntimeIdentityMappingReleaseSafetyError(
      `Sensitive destination field must require at least one scope: ${field}`,
      field,
      'scope_required'
    );
  }
}

interface ActiveActivationRow {
  activation_id: string;
  tenant_id: string;
  field_mapping_set_id: string;
  field_mapping_version_id: string;
  activation_scope_json: string;
  version_label: string;
  field_mapping_hash: string;
  field_mapping_compatibility_range: string | null;
  authoring_graph_json: string;
  catalog_version_id: string | null;
  catalog_version_label: string | null;
  catalog_bundle_hash: string | null;
  catalog_compatibility_range: string | null;
  catalog_entries_json?: string | null;
  snapshot_hash: string;
  snapshot_metadata_json?: string | null;
  snapshot_pin_state?: string;
}

interface CatalogEntryRow {
  id: string;
  stable_field_id: string;
  namespace: string;
  path: string;
  target_taxonomy: string;
  value_type: string;
  cardinality: string;
  classification: string;
  aliases_json: string | null;
  validation_json: string | null;
}

interface EdgeRow {
  rule_id?: string;
  id: string;
  source_ref_json: string;
  target_ref_json: string;
  edge_kind: string | null;
  display_order: number;
}

interface TransformRow {
  rule_id?: string;
  id: string;
  step_order: number;
  operation: string;
  parameters_json: string | null;
  target_ref_json: string | null;
}

interface ValidationRuleRow {
  id: string;
  target_ref_json: string;
  validation_kind: string;
  severity: string;
  parameters_json: string | null;
}

interface FieldMappingRuleRow {
  id: string;
  action: string;
  priority: number;
  scope_json: string | null;
  metadata_json: string | null;
  target_ref_json: string | null;
  output_edge_id: string | null;
  output_step_id: string | null;
}

/**
 * The tenant ID whose rows the call reads. Another owner than the calling tenant is the
 * platform's, and only for a Mapping Set the call names: an activation search over the platform's
 * rows would hand every tenant a platform activation it never chose.
 */
function resolveOwnerTenantId(context: RuntimeIdentityMappingResolutionContext): string {
  if (context.ownerTenantId === undefined) return context.tenantId;
  if (
    context.ownerTenantId !== context.tenantId &&
    context.ownerTenantId !== PLATFORM_MAPPING_TENANT_ID
  ) {
    throw new RuntimeIdentityMappingOwnerError(
      'Identity mapping owner must be the calling tenant or the platform'
    );
  }
  if (!context.fieldMappingSetId) {
    throw new RuntimeIdentityMappingOwnerError(
      'Identity mapping owner can only be set together with a Mapping Set ID'
    );
  }
  return context.ownerTenantId;
}

export async function resolveRuntimeIdentityMappingBinding(
  adapter: DatabaseAdapter,
  context: RuntimeIdentityMappingResolutionContext
): Promise<RuntimeIdentityMappingBinding | null> {
  const ownerTenantId = resolveOwnerTenantId(context);
  const activeRows = await loadActiveActivationRows(adapter, ownerTenantId, context);
  const rankedRows = rankActivations(activeRows, context);
  let selected: ActiveActivationRow | undefined = rankedRows[0];
  let selectedExtracted: ReturnType<typeof extractAuthoringComponents> | undefined;
  if (context.destinationProfileId) {
    selected = undefined;
    for (const candidate of rankedRows) {
      const extracted = extractAuthoringComponents(
        parseStoredAuthoringGraph(candidate.authoring_graph_json)
      );
      if (
        mappingDestinationProfileIds([
          ...extracted.fieldMappingRules.flatMap((rule) =>
            rule.target_ref_json ? [parseJsonObject(rule.target_ref_json)] : []
          ),
          ...extracted.edges.map((edge) => parseJsonObject(edge.target_ref_json)),
          ...extracted.transforms.flatMap((step) =>
            step.target_ref_json ? [parseJsonObject(step.target_ref_json)] : []
          ),
        ]).some((profileId) =>
          destinationProfileReferencesMatch(profileId, context.destinationProfileId as string)
        )
      ) {
        selected = candidate;
        selectedExtracted = extracted;
        break;
      }
    }
  }
  if (!selected || !selected.catalog_version_id) {
    return null;
  }

  const catalogEntries = await loadCatalogEntries(
    adapter,
    ownerTenantId,
    selected.catalog_version_id,
    context.resolveCanonicalCatalog === true,
    selected.catalog_entries_json
  );
  const { edges, transforms, validationRules, fieldMappingRules, inputs } =
    selectedExtracted ??
    extractAuthoringComponents(parseStoredAuthoringGraph(selected.authoring_graph_json));
  const resolveCatalogReference = catalogReferenceResolver(
    catalogEntries.map((entry) => ({
      ids: [entry.id, entry.stable_field_id || entry.id],
      namespace: entry.namespace,
      path: entry.path,
      classification: entry.classification,
      targetType: normalizeTargetType(entry.target_taxonomy),
    }))
  );
  // Only a set the platform owns is read this way (see `normalizeCatalogEntryIds`); the place of a
  // source that names none is taken from its catalog entry. A destination's path is its own name.
  const withCatalogReference = (ref: FieldRef): FieldRef =>
    context.normalizeCatalogEntryIds && ref.catalogEntryId
      ? {
          ...ref,
          ...resolveCatalogReference(
            { namespace: ref.namespace, path: ref.path, catalogEntryId: ref.catalogEntryId },
            { completePlace: ref.side === 'source', destination: ref.side === 'destination' }
          ),
        }
      : ref;
  const storedGraphs = buildRuntimeGraphs(fieldMappingRules, edges, transforms, inputs);
  if (storedGraphs.some((rule) => validateMappingRuleGraph(rule).length > 0))
    throw new Error('invalid_transform: stored graph is invalid');
  const graph = withMappingGraph({
    edges: [],
    transforms: [],
    graphRules: storedGraphs.map((rule) => ({
      ...rule,
      targetRef: withCatalogReference(rule.targetRef),
      edges: rule.edges.map((edge) => ({
        ...edge,
        sourceRef: withCatalogReference(edge.sourceRef),
        targetRef: withCatalogReference(edge.targetRef),
      })),
    })),
  });
  const activationScope = parseJsonObject(selected.activation_scope_json);
  const destinationProfileIds = runtimeDestinationProfileIds(
    [
      ...fieldMappingRules.flatMap((rule) =>
        rule.target_ref_json ? [parseJsonObject(rule.target_ref_json)] : []
      ),
      ...edges.map((edge) => parseJsonObject(edge.target_ref_json)),
      // Rule targets are also exposed for zero-input generating steps.
      ...transforms.flatMap((step) =>
        step.target_ref_json ? [parseJsonObject(step.target_ref_json)] : []
      ),
    ],
    activationScope
  );
  const scopedDestinationProfileId = readString(activationScope.destinationProfileId);
  // FieldRef deliberately describes executable value references, not authoring profiles. Keep
  // these separately so protocol binding checks can also judge profile-tagged canonical targets.
  const storedProfileTargets = context.includeStoredProfileTargets
    ? [
        ...fieldMappingRules.flatMap((rule) =>
          rule.target_ref_json ? [parseJsonObject(rule.target_ref_json)] : []
        ),
        ...edges.map((edge) => parseJsonObject(edge.target_ref_json)),
        ...transforms.flatMap((step) =>
          step.target_ref_json ? [parseJsonObject(step.target_ref_json)] : []
        ),
      ].flatMap((target) => {
        const profileId = mappingReferenceProfileId(target);
        return profileId ? [{ ...withCatalogReference(normalizeFieldRef(target)), profileId }] : [];
      })
    : undefined;

  return {
    ...(storedProfileTargets ? { storedProfileTargets } : {}),
    id: selected.activation_id,
    tenantId: selected.tenant_id,
    fieldMappingSetId: selected.field_mapping_set_id,
    fieldMappingVersionId: selected.field_mapping_version_id,
    mappingSnapshotHash: selected.snapshot_hash,
    mappingSnapshotPinTrusted: selected.snapshot_pin_state !== 'requires_recompile',
    equivalentMappingSnapshotHashes: equivalentMappingSnapshotHashes(
      selected.snapshot_metadata_json,
      selected.snapshot_hash
    ),
    catalog: {
      identity: {
        id: selected.catalog_version_id,
        version: selected.catalog_version_label ?? selected.field_mapping_version_id,
        contentHash: selected.catalog_bundle_hash ?? selected.field_mapping_hash,
        compatibilityRange:
          selected.catalog_compatibility_range ??
          selected.field_mapping_compatibility_range ??
          '^0.3.0',
      },
      entries: catalogEntries.map(toCatalogEntry),
    },
    ...graph,
    validationRules: validationRules.map((rule) => ({
      id: rule.id,
      kind: rule.validation_kind as ValidationRuleKind,
      targetRef: withCatalogReference(parseFieldRef(rule.target_ref_json)),
      defaultSeverity: rule.severity as ValidationRule['defaultSeverity'],
      parameters: parseJsonObject(rule.parameters_json ?? '{}'),
    })),
    fieldMappingSet: {
      id: selected.field_mapping_version_id,
      rules: fieldMappingRules.map((rule) => ({
        id: rule.id,
        scope: toFieldMappingScope(rule.scope_json, activationScope),
        action: toFieldMappingAction(rule.action),
        priority: rule.priority,
        targetRef: parseFieldMappingTargetRef(rule.metadata_json),
      })),
    },
    activationScope,
    destinationNamespace: readString(activationScope.destinationNamespace),
    sourceProfileId: readString(activationScope.sourceProfileId),
    destinationProfileId: context.destinationProfileId
      ? destinationProfileIds.some((profileId) =>
          destinationProfileReferencesMatch(profileId, context.destinationProfileId as string)
        )
        ? context.destinationProfileId
        : scopedDestinationProfileId
      : destinationProfileIds.length === 1
        ? destinationProfileIds[0]
        : scopedDestinationProfileId,
    destinationProfileIds,
  };
}

/**
 * The Destination Profiles a mapping releases into, as the runtime counts them: the ones its
 * edges name (once each, without the prefix some authors give), and the one the activation's
 * scope names (`destinationProfileId`) when that is not already among them, compared as it was
 * written. A caller that needs exactly one counts this set, so a scope that names another profile
 * than the edges is two.
 */
export function runtimeDestinationProfileIds(
  targetRefs: ReadonlyArray<Record<string, unknown>>,
  activationScope: Record<string, unknown>
): string[] {
  const ids = mappingDestinationProfileIds(targetRefs);
  const scoped = readString(activationScope.destinationProfileId);
  if (scoped && !ids.includes(scoped)) ids.unshift(scoped);
  return ids;
}

/**
 * The Destination Profiles a version releases into: those its edges name and those a step with no
 * input edge (a persistent identifier) names as its own output target.
 */

interface SetVersionJoinRow {
  tenant_id: string;
  field_mapping_set_id: string;
  activations_json: string;
  field_mapping_version_id: string;
  version_label: string;
  field_mapping_hash: string;
  field_mapping_compatibility_range: string | null;
  authoring_graph_json: string;
  compiled_snapshots_json: string;
  active_snapshot_id: string | null;
  catalog_version_id: string | null;
  compiled_snapshot_hash: string | null;
  compiled_snapshot_state: string | null;
  catalog_version_label: string | null;
  catalog_bundle_hash: string | null;
  catalog_compatibility_range: string | null;
  catalog_entries_json: string | null;
}

function selectActiveSnapshot(row: SetVersionJoinRow): StoredCompiledMappingSnapshot | null {
  const snapshots = parseStoredJsonArray<StoredCompiledMappingSnapshot>(
    row.compiled_snapshots_json
  );
  const active = snapshots.find((item) => item.lifecycle_state === 'active');
  if (active) return active;
  if (row.compiled_snapshot_state === 'active' && row.compiled_snapshot_hash) {
    return {
      id: row.active_snapshot_id ?? `snap_${row.field_mapping_version_id}`,
      catalog_version_id: row.catalog_version_id,
      snapshot_hash: row.compiled_snapshot_hash,
      compatibility_range: row.field_mapping_compatibility_range,
      artifact_ref: null,
      lifecycle_state: 'active',
      compiled_at: 0,
      activated_at: null,
      expires_at: null,
      metadata_json: null,
    };
  }
  return null;
}

function extractSnapshotMetadata(snapshot: StoredCompiledMappingSnapshot | null): {
  pinState?: string;
  metadataJson: string | null;
} {
  if (!snapshot?.metadata_json) return { metadataJson: null };
  const meta = parseJsonObject(snapshot.metadata_json);
  const pinState = readString(meta.snapshotPinState);
  const migration023 = isRecord(meta.graphMigration023) ? meta.graphMigration023 : null;
  const migrationMatches =
    snapshot.lifecycle_state === 'active' &&
    migration023 !== null &&
    readString(migration023.snapshotHash) === snapshot.snapshot_hash &&
    (!meta.dependencyGraphId || readString(meta.dependencyGraphId) === `graph_023_${snapshot.id}`);
  return {
    ...(pinState ? { pinState } : {}),
    metadataJson: migrationMatches ? snapshot.metadata_json : null,
  };
}

async function loadActiveActivationRows(
  adapter: DatabaseAdapter,
  ownerTenantId: string,
  context: RuntimeIdentityMappingResolutionContext
): Promise<ActiveActivationRow[]> {
  const params: unknown[] = [ownerTenantId];
  const setFilter = context.fieldMappingSetId ? 'AND s.id = ?' : '';
  if (context.fieldMappingSetId) {
    params.push(context.fieldMappingSetId);
  }
  const versionFilter = context.fieldMappingVersionId ? 'AND v.id = ?' : '';
  if (context.fieldMappingVersionId) {
    params.push(context.fieldMappingVersionId);
  }
  const rows = await adapter.query<SetVersionJoinRow>(
    `SELECT s.tenant_id,
            s.id AS field_mapping_set_id,
            s.activations_json,
            v.id AS field_mapping_version_id,
            v.version_label,
            v.field_mapping_hash,
            v.compatibility_range AS field_mapping_compatibility_range,
            v.authoring_graph_json,
            v.compiled_snapshots_json,
            v.active_snapshot_id,
            v.catalog_version_id,
            v.compiled_snapshot_hash,
            v.compiled_snapshot_state,
            cv.version_label AS catalog_version_label,
            cv.bundle_hash AS catalog_bundle_hash,
            cv.compatibility_range AS catalog_compatibility_range,
            cv.entries_json AS catalog_entries_json
       FROM field_mapping_sets s
       JOIN field_mapping_versions v
         ON v.tenant_id = s.tenant_id
        AND v.field_mapping_set_id = s.id
       LEFT JOIN schema_catalog_versions cv
         ON cv.tenant_id = v.tenant_id
        AND cv.id = v.catalog_version_id
        AND cv.version_kind = 'catalog_version'
      WHERE s.tenant_id = ?
        AND s.is_template = 0
        ${setFilter}
        ${versionFilter}`,
    params
  );

  const candidates: Array<{
    activatedAt: number;
    createdAt: number;
    row: ActiveActivationRow;
  }> = [];

  for (const row of rows) {
    const activations = parseStoredJsonArray<StoredFieldMappingActivation>(row.activations_json);
    const snapshot = selectActiveSnapshot(row);
    const catalogVersionId = snapshot?.catalog_version_id ?? row.catalog_version_id;
    let catalogLabel = row.catalog_version_label;
    let catalogBundleHash = row.catalog_bundle_hash;
    let catalogCompatibilityRange = row.catalog_compatibility_range;
    let catalogEntriesJson = row.catalog_entries_json;
    if (catalogVersionId && catalogVersionId !== row.catalog_version_id) {
      const cv = await adapter.queryOne<{
        version_label: string;
        bundle_hash: string;
        compatibility_range: string | null;
        entries_json: string;
      }>(
        `SELECT version_label, bundle_hash, compatibility_range, entries_json
           FROM schema_catalog_versions
          WHERE tenant_id = ? AND id = ? AND version_kind = 'catalog_version'
          LIMIT 1`,
        [ownerTenantId, catalogVersionId]
      );
      catalogLabel = cv?.version_label ?? null;
      catalogBundleHash = cv?.bundle_hash ?? null;
      catalogCompatibilityRange = cv?.compatibility_range ?? null;
      catalogEntriesJson = cv?.entries_json ?? null;
    }
    const snapshotMeta = extractSnapshotMetadata(snapshot);

    for (const activation of activations) {
      if (activation.lifecycle_state !== 'active') continue;
      if (activation.field_mapping_version_id !== row.field_mapping_version_id) continue;
      candidates.push({
        activatedAt: Number(activation.activated_at ?? 0),
        createdAt: Number(activation.created_at ?? 0),
        row: {
          activation_id: activation.id,
          tenant_id: row.tenant_id,
          field_mapping_set_id: row.field_mapping_set_id,
          field_mapping_version_id: row.field_mapping_version_id,
          activation_scope_json: activation.activation_scope_json,
          version_label: row.version_label,
          field_mapping_hash: row.field_mapping_hash,
          field_mapping_compatibility_range: row.field_mapping_compatibility_range,
          authoring_graph_json: row.authoring_graph_json,
          catalog_version_id: snapshot ? catalogVersionId : null,
          catalog_version_label: catalogLabel,
          catalog_bundle_hash: catalogBundleHash,
          catalog_compatibility_range: catalogCompatibilityRange,
          catalog_entries_json: catalogEntriesJson,
          snapshot_hash: snapshot?.snapshot_hash ?? '',
          snapshot_metadata_json: snapshotMeta.metadataJson,
          ...(snapshotMeta.pinState ? { snapshot_pin_state: snapshotMeta.pinState } : {}),
        },
      });
    }
  }

  candidates.sort(
    (left, right) => right.activatedAt - left.activatedAt || right.createdAt - left.createdAt
  );
  return candidates.map((item) => item.row);
}

function rankActivations(
  rows: ActiveActivationRow[],
  context: RuntimeIdentityMappingResolutionContext
): ActiveActivationRow[] {
  return rows
    .map((row) => ({
      row,
      score: activationScore(parseJsonObject(row.activation_scope_json), context),
    }))
    .filter((candidate) => candidate.score >= 0)
    .sort((left, right) => right.score - left.score)
    .map((candidate) => candidate.row);
}

function destinationProfileReferencesMatch(left: string, right: string): boolean {
  return normalizeDestinationProfileReference(left) === normalizeDestinationProfileReference(right);
}

/**
 * Whether an activation with this scope applies to a call in this context: the rule `rankActivations`
 * ranks by, shared so that what judges a scope before it is saved is what the runtime will do.
 */
export function activationScopeApplies(
  scope: Record<string, unknown>,
  context: RuntimeIdentityMappingResolutionContext
): boolean {
  return activationScore(scope, context) >= 0;
}

function activationScore(
  scope: Record<string, unknown>,
  context: RuntimeIdentityMappingResolutionContext
): number {
  let score = 0;
  const checks: Array<[string | undefined, string | undefined, number]> = [
    [readString(scope.tenantId) ?? readString(scope.id), context.tenantId, 1],
    [readString(scope.protocol), context.protocol, 2],
    [readString(scope.role), context.role, 4],
    [
      readString(scope.localEntityId) ?? readString(scope.local_entity_id),
      context.localEntityId,
      8,
    ],
    [
      readString(scope.partnerEntityId) ??
        readString(scope.partner_entity_id) ??
        readString(scope.spEntityId) ??
        readString(scope.rpClientId),
      context.partnerEntityId ?? context.clientId,
      16,
    ],
    [readString(scope.clientId) ?? readString(scope.client_id), context.clientId, 16],
    [readString(scope.providerId) ?? readString(scope.provider_id), context.providerId, 16],
    [
      readString(scope.credentialProfileId) ?? readString(scope.credential_profile_id),
      context.credentialProfileId,
      32,
    ],
    [
      readString(scope.credentialConfigurationId) ?? readString(scope.credential_configuration_id),
      context.credentialConfigurationId,
      64,
    ],
    [readString(scope.direction), context.direction, 128],
  ];

  for (const [scopeValue, contextValue, weight] of checks) {
    if (!scopeValue) {
      continue;
    }
    if (scopeValue !== contextValue) {
      return -1;
    }
    score += weight;
  }

  return score;
}

/** The catalog id a snapshot of the tenant's canonical fields is compiled against (control plane). */
const DEFAULT_CANONICAL_CATALOG_ID = 'system_default_canonical_catalog';
const VIRTUAL_CANONICAL_CATALOG_VERSION = /^system_default_canonical_catalog_schema_v\d+$/;

/** Whether a catalog version is the tenant-fields catalog the control plane derives on the fly. */
export function isVirtualCanonicalCatalogVersion(catalogVersionId: string): boolean {
  return VIRTUAL_CANONICAL_CATALOG_VERSION.test(catalogVersionId);
}

function sortCatalogEntries(entries: StoredCatalogEntry[]): CatalogEntryRow[] {
  return [...entries]
    .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.path.localeCompare(b.path))
    .map((entry) => ({
      id: entry.id,
      stable_field_id: entry.stable_field_id,
      namespace: entry.namespace,
      path: entry.path,
      target_taxonomy: entry.target_taxonomy,
      value_type: entry.value_type,
      cardinality: entry.cardinality,
      classification: entry.classification,
      aliases_json: entry.aliases_json ?? null,
      validation_json: entry.validation_json ?? null,
    }));
}

async function loadCatalogEntries(
  adapter: DatabaseAdapter,
  tenantId: string,
  catalogVersionId: string,
  resolveCanonicalCatalog: boolean,
  preloadedEntriesJson?: string | null
): Promise<CatalogEntryRow[]> {
  let entries = parseStoredJsonArray<StoredCatalogEntry>(preloadedEntriesJson);
  if (entries.length === 0 && preloadedEntriesJson === undefined) {
    const versionRow = await adapter.queryOne<{ entries_json: string }>(
      `SELECT entries_json
         FROM schema_catalog_versions
        WHERE tenant_id = ? AND id = ? AND version_kind = 'catalog_version'
        LIMIT 1`,
      [tenantId, catalogVersionId]
    );
    entries = parseStoredJsonArray<StoredCatalogEntry>(versionRow?.entries_json);
  }
  if (
    entries.length > 0 ||
    !resolveCanonicalCatalog ||
    !isVirtualCanonicalCatalogVersion(catalogVersionId)
  ) {
    return sortCatalogEntries(entries);
  }
  // A snapshot compiled against the tenant's canonical fields names a version the control plane
  // derives on the fly: nothing is stored under it. The fields it stands for are the stored
  // default canonical catalog's (the tenant's own fields are added by the caller that can read
  // them).
  const fallback = await adapter.queryOne<{ entries_json: string }>(
    `SELECT entries_json
       FROM schema_catalog_versions
      WHERE tenant_id = ?
        AND catalog_id = ?
        AND version_kind = 'catalog_version'
        AND lifecycle_state = 'active'
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [tenantId, DEFAULT_CANONICAL_CATALOG_ID]
  );
  return sortCatalogEntries(parseStoredJsonArray<StoredCatalogEntry>(fallback?.entries_json));
}

interface CustomClaimSchemaRow {
  id: string;
  field_key: string;
  active_field_key: string | null;
  field_type: string | null;
  cardinality: string | null;
  is_pii: number | boolean | null;
}

/**
 * The tenant's own fields as canonical catalog entries (what the control plane compiles a
 * snapshot's virtual canonical catalog from): `field.canonical.<key>`, personal data when the
 * field is marked PII. `adapter` is the core database, where the field schemas live.
 */
export async function loadCustomClaimSchemaCatalogEntries(
  adapter: DatabaseAdapter,
  tenantId: string
): Promise<FieldCatalogBundle['entries']> {
  const rows = await adapter.query<CustomClaimSchemaRow>(
    `SELECT id, field_key, active_field_key, field_type, cardinality, is_pii
       FROM custom_claim_schemas
      WHERE tenant_id = ?
        AND is_active = 1
        AND operation_status = 'active'`,
    [tenantId]
  );
  return rows.flatMap((row) => {
    const key = (row.active_field_key ?? row.field_key)?.trim();
    if (!key) return [];
    return [
      {
        id: `field.canonical.${key}`,
        namespace: 'authrim.canonical',
        path: key,
        valueType:
          row.field_type === 'boolean' || row.field_type === 'number' || row.field_type === 'json'
            ? row.field_type
            : 'string',
        cardinality: normalizeCardinality(row.cardinality ?? 'single'),
        classification: row.is_pii === true || row.is_pii === 1 ? 'pii' : 'internal',
        targetType: 'canonical' as const,
      },
    ];
  });
}

/**
 * `entries` plus the entries the tenant's own fields add: an entry already there keeps the more
 * sensitive of the two classifications, so merging can only make a release stricter.
 */
export function mergeCanonicalCatalogEntries(
  entries: FieldCatalogBundle['entries'],
  additions: FieldCatalogBundle['entries']
): FieldCatalogBundle['entries'] {
  const merged = [...entries];
  const indexById = new Map(merged.map((entry, index) => [entry.id, index]));
  for (const addition of additions) {
    const index = indexById.get(addition.id);
    if (index === undefined) {
      indexById.set(addition.id, merged.length);
      merged.push(addition);
    } else if (
      sensitiveClassificationRank(addition.classification) >
      sensitiveClassificationRank(merged[index].classification)
    ) {
      merged[index] = { ...merged[index], classification: addition.classification };
    }
  }
  return merged;
}

interface StepInputRow {
  step_id: string;
  position: number;
  edge_id: string | null;
  input_step_id: string | null;
  name: string | null;
}

function extractAuthoringComponents(graph: StoredAuthoringGraph): {
  edges: EdgeRow[];
  transforms: TransformRow[];
  validationRules: ValidationRuleRow[];
  fieldMappingRules: FieldMappingRuleRow[];
  inputs: StepInputRow[];
} {
  const orderedRules = [...(graph.rules ?? [])]
    .map((rule, index) => ({ rule, index }))
    .sort(
      (a, b) =>
        a.rule.priority - b.rule.priority ||
        a.rule.created_at - b.rule.created_at ||
        a.index - b.index
    )
    .map(({ rule }) => rule);

  const edges: EdgeRow[] = [];
  const transforms: TransformRow[] = [];
  const validationRules: ValidationRuleRow[] = [];
  const fieldMappingRules: FieldMappingRuleRow[] = [];
  const inputs: StepInputRow[] = [];

  const rulePriorityById = new Map<string, number>();
  for (const rule of orderedRules) {
    rulePriorityById.set(rule.id, rule.priority);
    fieldMappingRules.push({
      id: rule.id,
      action: rule.action,
      priority: rule.priority,
      scope_json: rule.scope_json ?? null,
      metadata_json: rule.metadata_json ?? null,
      target_ref_json: rule.target_ref_json ?? null,
      output_edge_id: rule.output_edge_id ?? null,
      output_step_id: rule.output_step_id ?? null,
    });
    const sortedEdges = [...(rule.edges ?? [])].sort((a, b) => a.display_order - b.display_order);
    for (const edge of sortedEdges) {
      edges.push({
        id: edge.id,
        rule_id: rule.id,
        source_ref_json: edge.source_ref_json,
        target_ref_json: edge.target_ref_json,
        edge_kind: edge.edge_kind ?? null,
        display_order: edge.display_order,
      });
    }
    const sortedSteps = [...(rule.steps ?? [])].sort((a, b) => a.step_order - b.step_order);
    for (const step of sortedSteps) {
      transforms.push({
        id: step.id,
        rule_id: rule.id,
        step_order: step.step_order,
        operation: step.operation,
        parameters_json: step.parameters_json ?? null,
        target_ref_json: step.target_ref_json ?? rule.target_ref_json ?? null,
      });
      const sortedInputs = [...(step.inputs ?? [])].sort((a, b) => a.position - b.position);
      for (const input of sortedInputs) {
        inputs.push({
          step_id: step.id,
          position: input.position,
          edge_id: input.edge_id ?? null,
          input_step_id: input.input_step_id ?? null,
          name: input.name ?? null,
        });
      }
    }
    const ruleValidation = [...(rule.validation_rules ?? [])].sort(
      (a, b) => a.created_at - b.created_at
    );
    for (const vr of ruleValidation) {
      validationRules.push({
        id: vr.id,
        target_ref_json: vr.target_ref_json,
        validation_kind: vr.validation_kind,
        severity: vr.severity,
        parameters_json: vr.parameters_json ?? null,
      });
    }
  }

  for (const vr of [...(graph.validation_rules ?? [])].sort(
    (a, b) =>
      (rulePriorityById.get(a.rule_id ?? '') ?? 0) - (rulePriorityById.get(b.rule_id ?? '') ?? 0) ||
      a.created_at - b.created_at
  )) {
    if (vr.rule_id && !rulePriorityById.has(vr.rule_id)) continue;
    if (validationRules.some((existing) => existing.id === vr.id)) continue;
    validationRules.push({
      id: vr.id,
      target_ref_json: vr.target_ref_json,
      validation_kind: vr.validation_kind,
      severity: vr.severity,
      parameters_json: vr.parameters_json ?? null,
    });
  }

  inputs.sort((a, b) => a.step_id.localeCompare(b.step_id) || a.position - b.position);
  return { edges, transforms, validationRules, fieldMappingRules, inputs };
}

function toCatalogEntry(row: CatalogEntryRow): FieldCatalogBundle['entries'][number] {
  const validation = parseJsonObject(row.validation_json ?? '{}');
  return {
    id: row.stable_field_id || row.id,
    namespace: row.namespace,
    path: row.path,
    aliases: parseAliasList(row.aliases_json),
    targetType: normalizeTargetType(row.target_taxonomy),
    valueType: row.value_type,
    cardinality: normalizeCardinality(row.cardinality),
    classification: normalizeClassification(row.classification),
    required: readBoolean(validation.required),
    nullable: readBoolean(validation.nullable),
    allowedValues: parseStringArray(validation.allowedValues),
  };
}

function findCatalogEntry(catalog: FieldCatalogBundle, ref: FieldRef) {
  if (ref.catalogEntryId) {
    const exact = catalog.entries.find((entry) => entry.id === ref.catalogEntryId);
    if (exact) return exact;
  }
  return catalog.entries.find(
    (entry) =>
      (entry.namespace === ref.namespace && entry.path === ref.path) ||
      entry.aliases?.some((alias) => alias.namespace === ref.namespace && alias.path === ref.path)
  );
}

function toRuntimeEdges(edges: EdgeRow[]): MappingRuleEdge[] {
  return edges.map((edge) => ({
    id: edge.id,
    ruleId: edge.rule_id,
    sourceRef: parseFieldRef(edge.source_ref_json),
    targetRef: parseFieldRef(edge.target_ref_json),
    edgeKind: edge.edge_kind ?? undefined,
  }));
}

/** Load explicit rule boundaries and references; no legacy row reconstruction is supported. */
function buildRuntimeGraphs(
  rules: FieldMappingRuleRow[],
  edges: EdgeRow[],
  transforms: TransformRow[],
  inputs: StepInputRow[]
): MappingRuleGraph[] {
  return rules
    .flatMap<MappingRuleGraph>((rule) => {
      const ruleEdges = toRuntimeEdges(edges.filter((edge) => edge.rule_id === rule.id));
      const steps = transforms.filter((step) => step.rule_id === rule.id);
      if (
        !ruleEdges.length &&
        !steps.length &&
        rule.output_edge_id === null &&
        rule.output_step_id === null
      )
        return [];
      if (!rule.target_ref_json)
        throw new Error('invalid_reference: stored rule target is missing');
      const edgeIds = ruleEdges.map((edge) => edge.id);
      const stepIds = steps.map((step) => step.id);
      return [
        {
          id: rule.id,
          targetRef: parseFieldRef(rule.target_ref_json),
          edges: ruleEdges,
          // Legacy writer order was all direct outputs followed by transformed outputs.
          writerOrder:
            rule.output_edge_id !== null
              ? edges.findIndex((edge) => edge.id === rule.output_edge_id)
              : edges.length + transforms.findIndex((step) => step.id === rule.output_step_id),
          edgeValueReferences: 'target',
          transforms: steps.map((step, index) => {
            const schema = TRANSFORM_OPERATION_SCHEMAS.find(
              (item) => item.operation === step.operation
            );
            if (!schema) throw new Error('invalid_transform: stored operation is unknown');
            return {
              id: step.id,
              operation: schema.operation,
              parameters: parseJsonObject(step.parameters_json ?? '{}'),
              inputs: inputs
                .filter((ref) => ref.step_id === step.id)
                .map((ref, position) => {
                  if (ref.position !== position)
                    throw new Error('invalid_reference: input positions must be contiguous');
                  return readMappingReference(ref, edgeIds, stepIds, index);
                }),
            };
          }),
          output: readMappingReference(
            { edge_id: rule.output_edge_id, input_step_id: rule.output_step_id },
            edgeIds,
            stepIds
          ),
        },
      ];
    })
    .sort((a, b) => (a.writerOrder ?? 0) - (b.writerOrder ?? 0));
}

/** The graph used by compile and protocol runtime, with dependency views for async preparation. */
export async function loadRuntimeMappingGraph(
  adapter: DatabaseAdapter,
  ownerTenantId: string,
  fieldMappingVersionId: string
): Promise<{
  edges: MappingRuleEdge[];
  transforms: MappingTransformStep[];
  graphRules: MappingRuleGraph[];
}> {
  const versionRow = await adapter.queryOne<{ authoring_graph_json: string }>(
    `SELECT authoring_graph_json
       FROM field_mapping_versions
      WHERE tenant_id = ? AND id = ?
      LIMIT 1`,
    [ownerTenantId, fieldMappingVersionId]
  );
  const { edges, transforms, fieldMappingRules, inputs } = extractAuthoringComponents(
    parseStoredAuthoringGraph(versionRow?.authoring_graph_json)
  );
  const graphRules = buildRuntimeGraphs(fieldMappingRules, edges, transforms, inputs);
  if (graphRules.some((rule) => validateMappingRuleGraph(rule).length > 0))
    throw new Error('invalid_transform: stored graph is invalid');
  return withMappingGraph({ edges: [], transforms: [], graphRules });
}

function parseFieldMappingTargetRef(metadataJson: string | null): FieldRef | undefined {
  const metadata = parseJsonObject(metadataJson ?? '{}');
  const targetRef = metadata.targetRef;
  return isRecord(targetRef) ? normalizeFieldRef(targetRef) : undefined;
}

function toFieldMappingScope(
  scopeJson: string | null,
  fallbackScope: Record<string, unknown>
): FieldMappingSet['rules'][number]['scope'] {
  const scope = parseJsonObject(scopeJson ?? '{}');
  return {
    kind: (readString(scope.kind) ??
      readString(fallbackScope.kind) ??
      'tenant') as FieldMappingSet['rules'][number]['scope']['kind'],
    id: readString(scope.id) ?? readString(fallbackScope.id) ?? 'default',
  };
}

function toFieldMappingAction(action: string): FieldMappingSet['rules'][number]['action'] {
  return action === 'deny' || action === 'lock' ? action : 'allow';
}

function parseFieldRef(json: string): FieldRef {
  return normalizeFieldRef(parseJsonObject(json));
}

function normalizeFieldRef(value: Record<string, unknown>): FieldRef {
  return {
    side: (readString(value.side) ?? 'source') as FieldRef['side'],
    namespace: readString(value.namespace) ?? 'unknown',
    path: mappingReferencePath(value) ?? 'unknown',
    catalogEntryId: mappingReferenceCatalogEntryId(value),
    valueType: readString(value.valueType) ?? readString(value.value_type),
  };
}

function parseJsonObject(json: string | null | undefined): Record<string, unknown> {
  if (!json) {
    return {};
  }
  try {
    const parsed = JSON.parse(json);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseAliasList(json: string | null): FieldCatalogBundle['entries'][number]['aliases'] {
  let parsed: unknown;
  try {
    parsed = json ? JSON.parse(json) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  return parsed
    .filter(isRecord)
    .map((alias) => ({
      namespace: readString(alias.namespace) ?? 'unknown',
      path: readString(alias.path) ?? 'unknown',
    }))
    .filter((alias) => alias.namespace !== 'unknown' && alias.path !== 'unknown');
}

function parseStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : undefined;
}

function normalizeTargetType(value: string): TargetType {
  return value === 'custom' || value === 'derived' || value === 'review-only'
    ? value
    : isDestinationOnlyTargetType(value)
      ? 'destination-only'
      : 'canonical';
}

function normalizeCardinality(value: string): Cardinality {
  return value === 'multi' ? 'multi' : 'single';
}

function normalizeClassification(value: string): RedactionClassification {
  return value === 'public' ||
    value === 'pii' ||
    value === 'secret' ||
    value === 'regulated' ||
    value === 'credential' ||
    value === 'token' ||
    value === 'key_material'
    ? value
    : 'internal';
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
