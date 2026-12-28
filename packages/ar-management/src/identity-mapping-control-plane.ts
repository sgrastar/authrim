import { canManageGroupMembership, type MembershipChange } from './group-role-management';
import { SCIM_SOURCE_REF } from './scim-groups';
import { accountStoreHolding } from './rbac-account-stores';
import { isInactiveAccountRouteError } from './account-route-errors';
import {
  bumpTenantRBACCacheVersion,
  invalidateSubjectRBACCache,
} from '@authrim/ar-lib-core/utils/rbac-cache';
import { getAdminAuth } from './admin-tenant-access';
import {
  groupParentCondition,
  lockGroupCatalog,
} from '@authrim/ar-lib-core/services/group-catalog';
import { provisionMappingHashKey } from '@authrim/ar-lib-core/services/mapping-hash';
import {
  assertStoredAuthoringGraphInvariants,
  buildMappingGraphMaterialFromAuthoringGraph,
  parseStoredAuthoringGraph,
  parseStoredJsonArray,
  type StoredAuthoringGraph,
  type StoredAuthoringRule,
  type StoredAuthoringRuleEdge,
  type StoredAuthoringTransformStep,
  type StoredAuthoringValidationRule,
  type StoredCatalogEntry,
  type StoredCompiledMappingSnapshot,
  type StoredDependencyGraphSnapshot,
  type StoredFieldMappingActivation,
  type StoredMappingConflictRule,
  type StoredMappingPolicies,
  type StoredMappingReleaseRule,
} from '@authrim/ar-lib-core/services/mapping-graph-snapshot';
import { readMappingReference } from '@authrim/ar-lib-field-mapping/authoring';
import {
  canonicalMappingRule,
  ruleOutput,
  ruleTarget,
  transformInputs,
  assertMappingGraphContract,
  MappingGraphContractError,
} from './identity-mapping-graph-contract';
import type { MappingValueReference } from '@authrim/ar-lib-field-mapping/contract';
import {
  emitLogIcebergRow,
  prepareLogIcebergRowWrite,
  type LogIcebergRowWrite,
  type LogIcebergSqlGuard,
} from '@authrim/ar-lib-core/services/log-iceberg-emitter';
import {
  coreLogPublicationSource,
  prepareCoreLogPublication,
  type CoreLogPublicationSource,
} from '@authrim/ar-lib-core/services/log-iceberg-core-publication';
import type { Context } from 'hono';
import { requireAdminStepUp } from './admin-step-up-gate';
import { capabilityRefusal } from './capability-authorization';
import type {
  Env,
  AdminAuthContext,
  TransactionContext,
  DatabaseAdapter,
  InternalNotificationEventCategory,
  InternalNotificationEventSeverity,
  PlatformStoredMapping,
  PreparedStatement,
} from '@authrim/ar-lib-core';
import { isSubjectRemovedError } from '@authrim/ar-lib-core';
import {
  carriesMetadataUrl,
  raiseInternalEventConsoleNotice,
  ensureDatabaseAdapter,
  getTenantMetadataContextFromHono,
  findConflictingSourceIds,
  findPlatformMappingCompileViolation,
  findPlatformMappingVersionViolation,
  getTenantIdFromContext,
  isOutputGraphTarget,
  loadRuntimeMappingGraph,
  mappingReferencePath,
  mappingReferenceProfileId,
  normalizePlatformActivationScope,
  OIDC_STANDARD_CLAIM_SCOPE,
  catalogReferenceResolver,
  PLATFORM_MAPPING_TENANT_ID,
  platformDestinationProfileRefs,
  EDUPERSON_ASSURANCE_CLAIM,
  requireDedicatedAdminDatabaseAdapter,
  resolveSourceClassification,
  sensitiveClassificationRank,
  sliceOutputGraph,
  toMappingSourceReference,
  validateExternalUrl,
  ADMIN_ROLES,
  bumpAuthenticationMethodsCacheRevision,
  getLogger,
  createLogger,
  resolveAccountDataContext,
  writeGroupMembership,
  RoleTierBelowWildcardError,
  ROLE_TIER_BELOW_WILDCARD,
  SAML_FEDERATION_MAX_ENTITY_ID_LENGTH,
  SAML_FEDERATION_MAX_EXCLUDED_ENTITY_IDS,
  type AdminSignInRowChange,
  type MembershipSource,
} from '@authrim/ar-lib-core';
import type {
  SAMLFederationIdPSelection,
  SAMLMetadataSourceState,
  SAMLMetadataVerificationStatus,
} from '@authrim/ar-lib-core';
import {
  evaluateFederationRuntimePolicy,
  parseFederationExceptions,
  parseFederationSpRelease,
  SAML_FEDERATION_MAX_SP_REQUIRED_ATTRIBUTES,
  SAML_FEDERATION_MAX_SP_REQUIRED_ATTRIBUTE_LENGTH,
  parseFederationIdPSelection,
  parseFederationRuntimeResolutionPolicy,
} from '@authrim/ar-lib-core/utils/saml-federation-policy';
import {
  isProtectedIdentityMappingDestinationClaim,
  OIDC_PROTOCOL_ENVELOPE_CLAIMS,
  AUTHORIZATION_SERVER_GRANT_CLAIMS,
  AUTHORIZATION_SERVER_PRINCIPAL_CLAIMS,
} from '@authrim/ar-lib-core/services/destination-profile-consent';
import type {
  LifecycleSignalType,
  ProvisioningAssignmentCondition,
  ProvisioningAssignmentContext,
  ProvisioningAssignmentOwnershipContext,
  ProvisioningAssignmentTargetType,
} from './identity-provisioning-assignment';
import {
  decideLifecycleSignalRevocation,
  evaluateProvisioningAssignmentRule,
} from './identity-provisioning-assignment';
import {
  TRANSFORM_LIMITS,
  TRANSFORM_OPERATION_SCHEMAS,
  parseCsvSourceProfile,
  persistentIdentifierSettingsProblem,
  validateCatalogBundle,
  validateTransformStep,
} from '@authrim/ar-lib-field-mapping/authoring';
import type { CsvSourceProfileParserOptions } from '@authrim/ar-lib-field-mapping/authoring';
import type { FieldCatalogEntry } from '@authrim/ar-lib-field-mapping/contract';
import {
  checkDestinationProfileUnreferenced,
  checkSourceProfileUnreferenced,
  type MappingSetConflict,
} from './identity-mapping-set-reference-guard';

import {
  createAccountSuspensionSignalService,
  LifecycleSignalConflictError,
  LifecycleSignalInputError,
  type AccountSuspensionSignalService,
} from './identity-mapping-lifecycle-signal';
import { recordAdminOperationAudit } from './admin-operation-audit';
import type { MappingChangeCommit } from './identity-mapping-audited-commit';

export type AdminContext = Context<{ Bindings: Env }>;

type LifecycleState = 'draft' | 'published' | 'active' | 'scheduled' | 'retired';

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const ACTIVATION_LEASE_TTL_MS = 60 * 1000;
/** The revision of a set that no save of it has been committed to; each one moves it. */
export const CREATED_SET_REVISION = 0;
/**
 * The state of a version whose save has not been confirmed. The batch that confirms the save takes
 * the version out of it; one that a save left behind stays in it, and is not read as a version of
 * the set. (A `draft` is a version that was kept as one, which an off set can be.)
 */
const UNCONFIRMED_VERSION = 'unconfirmed';
const DISCARD_ATTEMPTS = 3;

/**
 * Kept beside a set while a connection in another database is being bound to it: nothing names the
 * set until that is committed, so a change that would take it out of use has to be refused.
 */
export interface MappingBindingHold {
  holderId: string;
  /** Later than the binding can still be committed. Past it the hold counts for nothing. */
  expiresAt: number;
}

const bindingHoldKey = (fieldMappingSetId: string) => `field_mapping:${fieldMappingSetId}:binding`;
/** Another holder's hold on a set (`bindingHeldParams`). */
const BINDING_HELD = `SELECT 1 AS held FROM admin_coordination_state h
      WHERE h.scope_id = ? AND h.namespace = 'mapping_activation_lease' AND h.state_key = ?
        AND h.lease_expires_at > ? AND COALESCE(h.lease_owner, '') <> ?`;
const CSV_SOURCE_PROFILE_MAX_BYTES = 2 * 1024 * 1024;
const CSV_SOURCE_PROFILE_MAX_BASE64_CHARS = Math.ceil(CSV_SOURCE_PROFILE_MAX_BYTES / 3) * 4 + 4;
const CSV_SOURCE_PROFILE_MAX_ROWS = 1000;
const CSV_SOURCE_PROFILE_MAX_COLUMNS = 500;
const PROFILE_SCHEMA_MAX_JSON_BYTES = 128 * 1024;
const PROFILE_SCHEMA_MAX_DEPTH = 12;
const PROFILE_SCHEMA_MAX_NODES = 4000;
const PROFILE_SCHEMA_MAX_ARRAY_ITEMS = 1000;
const PROFILE_SCHEMA_MAX_OBJECT_KEYS = 500;
const PROFILE_SCHEMA_MAX_STRING_CHARS = 4096;
const POLICY_VERSION_MAX_RULES = 250;
const POLICY_RULE_MAX_EDGES = 500;
const POLICY_RULE_MAX_TRANSFORMS = 500;
const POLICY_RULE_MAX_VALIDATION_RULES = 250;
export const POLICY_RULE_MAX_RELEASE_RULES = 250;
export const POLICY_RULE_MAX_CONFLICT_RULES = 100;
const POLICY_SYMBOL_MAX_CHARS = 128;
const POLICY_SYMBOL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:\-]{0,127}$/;
const SAML_METADATA_POLLING_MIN_INTERVAL_SECONDS = 15 * 60;
const SAML_METADATA_POLLING_MAX_INTERVAL_SECONDS = 7 * 24 * 60 * 60;
const SUPPORTED_POLICY_TRANSFORM_OPERATIONS = new Set<string>(
  TRANSFORM_OPERATION_SCHEMAS.map((schema) => schema.operation)
);
const DEFAULT_CANONICAL_CATALOG_ID = 'system_default_canonical_catalog';
const DEFAULT_CANONICAL_CATALOG_KEY = 'authrim.default_canonical';
const DEFAULT_CANONICAL_CATALOG_DISPLAY_NAME = 'Authrim Default Canonical Catalog';
const DEFAULT_CANONICAL_NAMESPACE = 'authrim.canonical';

const SCHEMA_READINESS_INVENTORY: SchemaReadinessInventoryDefinition[] = [
  {
    id: 'UIM-SCH-016',
    objectName: 'field_mapping_sets',
    area: 'Field mapping set root',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation',
    runtimePath: 'field mapping authoring',
    status: 'api_connected',
    gate: 'repo/API/tests; UI in PR12',
    schemaObject: 'field_mapping_sets',
  },
  {
    id: 'UIM-SCH-017',
    objectName: 'field_mapping_versions',
    area: 'Draft/published/active versions',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation',
    runtimePath: 'activation / compile',
    status: 'api_connected',
    gate: 'repo/API/tests; hot-path use in later runtime slices',
    schemaObject: 'field_mapping_versions',
  },
  {
    id: 'UIM-SCH-019',
    objectName: 'mapping_rule_edges',
    area: 'Graph field-to-field edges',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation / PR12 UI',
    runtimePath: 'Svelte Flow graph',
    status: 'api_connected',
    gate: 'API/tests; UI in PR12',
    schemaObject: 'field_mapping_versions',
  },
  {
    id: 'UIM-SCH-024',
    objectName: 'field_mapping_activations',
    area: 'Activation / schedule state',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation',
    runtimePath: 'active snapshot selection',
    status: 'api_connected',
    gate: 'activation API/tests; runtime pointer use in later slices',
    schemaObject: 'field_mapping_sets',
  },
  {
    id: 'UIM-SCH-025',
    objectName: 'compiled_mapping_snapshots',
    area: 'Hot-path compiled field mapping',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation',
    runtimePath: 'hot path',
    status: 'api_connected',
    gate: 'compile/activate API/tests; runtime hot-path use in later slices',
    schemaObject: 'field_mapping_versions',
  },
  {
    id: 'UIM-SCH-030',
    objectName: 'protocol_schema_catalogs',
    area: 'Protocol schema catalog',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation',
    runtimePath: 'adapter validation',
    status: 'api_connected',
    gate: 'API/tests',
    schemaObject: 'schema_catalogs',
  },
  {
    id: 'UIM-SCH-031',
    objectName: 'external_schema_catalogs',
    area: 'Imported external metadata',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation',
    runtimePath: 'draft suggestions',
    status: 'api_connected',
    gate: 'API/tests; import workflow later',
    schemaObject: 'schema_catalogs',
  },
  {
    id: 'UIM-SCH-032',
    objectName: 'mapping_templates',
    area: 'Built-in/custom templates',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation',
    runtimePath: 'field mapping creation',
    status: 'api_connected',
    gate: 'API/tests; UI in PR12',
    schemaObject: 'field_mapping_sets',
  },
  {
    id: 'UIM-SCH-044',
    objectName: 'review_tasks',
    area: 'Manual review queue',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'PR9 consent / review',
    runtimePath: 'linking/conflict/release review',
    status: 'api_connected',
    gate: 'create/transition API + tests; full Admin UI queue in PR12',
    schemaObject: 'identity_mapping_reviews',
  },
  {
    id: 'UIM-SCH-045',
    objectName: 'review_task_groups',
    area: 'Grouped bulk review',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'PR9 consent / review',
    runtimePath: 'bulk import/activation review',
    status: 'api_connected',
    gate: 'group API + tests; full Admin UI queue in PR12',
    schemaObject: 'identity_mapping_reviews',
  },
  {
    id: 'UIM-SCH-047',
    objectName: 'mapping_activation_leases',
    area: 'Activation concurrency lock',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation',
    runtimePath: 'publish/activate/schedule',
    status: 'api_connected',
    gate: 'API/tests',
    schemaObject: 'admin_coordination_state',
  },
  {
    id: 'UIM-SCH-048',
    objectName: 'idempotency_records',
    area: 'Mutation retry safety',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'field mapping foundation',
    runtimePath: 'Admin API mutation',
    status: 'api_connected',
    gate: 'API/tests',
    schemaObject: 'admin_idempotency_records',
  },
  {
    id: 'UIM-SCH-068',
    objectName: 'external_lifecycle_signals',
    area: 'Lifecycle signal ledger',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'PR10 provisioning assignment',
    runtimePath: 'SCIM / VC / CSV / SAML / OIDC implemented source signal intake',
    status: 'api_connected',
    gate: 'implemented lifecycle signals connected; SSF adapter remains deferred',
    schemaObject: 'external_lifecycle_signals',
  },
  {
    id: 'UIM-SCH-071',
    objectName: 'federation_trust_sources',
    area: 'Normalized trust source registry',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'federation metadata PR',
    runtimePath: 'SAML-first trust source; OIDC/VC/SCIM/agent slots reserved',
    status: 'schema_added',
    gate: 'SAML repo + runtime + reserved slots disabled',
    schemaObject: 'federation_trust_sources',
    requiredForTier2Gate: true,
  },
  {
    id: 'UIM-SCH-072',
    objectName: 'federation_trust_anchors',
    area: 'Trust anchors / certificates / issuer roots',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'federation metadata PR',
    runtimePath: 'SAML aggregate / VC issuer validation; OIDC Fed no runtime in initial slice',
    status: 'schema_added',
    gate: 'repo + runtime + tests',
    schemaObject: 'federation_trust_sources',
    requiredForTier2Gate: true,
  },
  {
    id: 'UIM-SCH-073',
    objectName: 'federation_metadata_documents',
    area: 'Fetched/imported metadata document ledger',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'federation metadata PR',
    runtimePath: 'metadata import / refresh / audit',
    status: 'schema_added',
    gate: 'jobs + audit + tests',
    schemaObject: 'federation_trust_sources',
    requiredForTier2Gate: true,
  },
  {
    id: 'UIM-SCH-074',
    objectName: 'federation_entity_statements',
    area: 'OIDC Federation entity statement storage',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'future OIDC Federation PR',
    runtimePath: 'reserved only in initial slice',
    status: 'reserved_planned',
    gate: 'disabled feature + no runtime exposure + documented readiness',
    schemaObject: 'federation_trust_sources',
  },
  {
    id: 'UIM-SCH-075',
    objectName: 'federation_trust_chains',
    area: 'OIDC Federation trust chain resolution results',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'future OIDC Federation PR',
    runtimePath: 'reserved only in initial slice',
    status: 'reserved_planned',
    gate: 'disabled feature + no runtime exposure + documented readiness',
    schemaObject: 'federation_trust_sources',
  },
  {
    id: 'UIM-SCH-076',
    objectName: 'legacy SAML federation trust profile API removal',
    area: 'Legacy SAML aggregate trust profile removal',
    introducedPr: 'removed',
    expectedConnectionPr: 'SAML federation migration PR',
    runtimePath: 'SAML aggregate metadata import / trust validation uses federation_trust_sources',
    status: 'closed',
    gate: 'legacy table and API removed; normalized federation trust API is source of truth',
  },
  {
    id: 'UIM-SCH-083',
    objectName: 'federation_metadata_entity_summaries',
    area: 'Aggregate metadata entity summary index',
    introducedPr: 'schema baseline PR',
    expectedConnectionPr: 'federation metadata PR',
    runtimePath: 'SAML aggregate entity selection / diff',
    status: 'schema_added',
    gate: 'import + UI + tests',
    schemaObject: 'federation_saml_runtime_entities',
    requiredForTier2Gate: true,
  },
  {
    id: 'UIM-SCH-086',
    objectName: 'SSF / CAEP / RISC adapter',
    area: 'Future shared signal protocol adapter',
    introducedPr: 'TBD',
    expectedConnectionPr: 'future lifecycle signal adapter PR',
    runtimePath: 'no runtime exposure in initial slice',
    status: 'adapter_deferred',
    gate: 'disabled feature + no endpoint + resume criteria',
  },
  {
    id: 'UIM-SCH-087',
    objectName: 'existing consent statement integration',
    area: 'Existing consent statement/version/user record APIs',
    introducedPr: 'existing',
    expectedConnectionPr: 'PR9 consent / review',
    runtimePath: 'release decision consent gate',
    status: 'service_connected',
    gate: 'legal basis gate service + tests; live protocol challenge UI later',
  },
  {
    id: 'UIM-SCH-089',
    objectName: 'source_profiles',
    area: 'Source and destination profile registration',
    introducedPr: 'source profile CSV PR',
    expectedConnectionPr: 'PR12 Admin UI',
    runtimePath: 'Source & Destination Profiles / Flow Editor selector',
    status: 'api_connected',
    gate: 'CSV create/list API + Admin UI + tests',
    schemaObject: 'mapping_profiles',
  },
  {
    id: 'UIM-SCH-090',
    objectName: 'source_profile_versions',
    area: 'Versioned source profile schema summaries',
    introducedPr: 'source profile CSV PR',
    expectedConnectionPr: 'PR12 Admin UI',
    runtimePath: 'CSV source profile draft/review/active lifecycle',
    status: 'api_connected',
    gate: 'version lifecycle API + tests; no raw sample persistence',
    schemaObject: 'mapping_profile_versions',
  },
  {
    id: 'UIM-SCH-091',
    objectName: 'source_profile_parse_drafts',
    area: 'Temporary schema-only parse drafts',
    introducedPr: 'source profile CSV PR',
    expectedConnectionPr: 'PR12 Admin UI',
    runtimePath: 'CSV parse preview before save',
    status: 'api_connected',
    gate: 'parse API + expiry metadata + no raw sample persistence tests',
    schemaObject: 'mapping_profile_versions',
  },
  {
    id: 'UIM-SCH-092',
    objectName: 'destination_profiles',
    area: 'Destination profile registration',
    introducedPr: 'destination profile PR',
    expectedConnectionPr: 'Destination profile PR',
    runtimePath: 'Source & Destination Profiles / Flow Editor selector',
    status: 'api_connected',
    gate: 'OIDC/CSV create/list API + Admin UI + tests',
    schemaObject: 'mapping_profiles',
  },
  {
    id: 'UIM-SCH-093',
    objectName: 'destination_profile_versions',
    area: 'Versioned destination release contract summaries',
    introducedPr: 'destination profile PR',
    expectedConnectionPr: 'Destination profile PR',
    runtimePath: 'OIDC/CSV draft/review/active lifecycle',
    status: 'api_connected',
    gate: 'version lifecycle API + release impact tests',
    schemaObject: 'mapping_profile_versions',
  },
  {
    id: 'UIM-SCH-094',
    objectName: 'attribute_group_registry',
    area: 'Attribute group registry',
    introducedPr: 'destination profile PR',
    expectedConnectionPr: 'Destination profile PR',
    runtimePath: 'Destination profile group validation',
    status: 'api_connected',
    gate: 'attribute group API + over-release validation tests',
    schemaObject: 'schema_catalogs',
  },
  {
    id: 'UIM-SCH-095',
    objectName: 'attribute_field_registry',
    area: 'Attribute field registry',
    introducedPr: 'destination profile PR',
    expectedConnectionPr: 'Destination profile PR',
    runtimePath: 'Destination profile field validation',
    status: 'api_connected',
    gate: 'attribute field API + reserved OIDC claim validation tests',
    schemaObject: 'schema_catalog_versions',
  },
];

interface FieldMappingSetRow {
  id: string;
  tenant_id: string;
  field_mapping_key: string;
  display_name: string;
  description: string | null;
  owner_scope_type: string;
  owner_scope_id: string | null;
  is_template?: number;
  template_scope?: string | null;
  template_json?: string | null;
  active_version_id?: string | null;
  activations_json?: string | null;
  revision?: number;
  lifecycle_state: LifecycleState;
  created_at: number;
  updated_at: number;
}

interface FieldMappingVersionRow {
  id: string;
  tenant_id: string;
  field_mapping_set_id: string;
  version_label: string;
  lifecycle_state: LifecycleState;
  field_mapping_hash: string;
  restore_id: string | null;
  compatibility_range: string | null;
  author_id: string | null;
  authoring_graph_json?: string | null;
  policies_json?: string | null;
  compiled_snapshots_json?: string | null;
  dependency_graphs_json?: string | null;
  active_snapshot_id?: string | null;
  catalog_version_id?: string | null;
  compiled_snapshot_hash?: string | null;
  compiled_snapshot_state?: string | null;
  published_at: number | null;
  created_at: number;
  updated_at: number;
}

interface FieldMappingVersionListRow extends FieldMappingVersionRow {
  snapshot_id: string | null;
  snapshot_catalog_version_id: string | null;
  snapshot_lifecycle_state: LifecycleState | null;
  snapshot_compiled_at: number | null;
}

interface FieldMappingRuleSummaryRow {
  field_mapping_version_id: string;
  rule_id: string;
  rule_key: string;
  rule_kind: string;
  action: string;
  priority: number;
  scope_json: string | null;
  condition_json: string | null;
  metadata_json: string | null;
  output_edge_id: string | null;
  output_step_id: string | null;
  rule_target_ref_json: string | null;
  edge_id: string | null;
  source_ref_json: string | null;
  target_ref_json: string | null;
  edge_kind: string | null;
  display_order: number | null;
}

interface FieldMappingTransformSummaryRow {
  field_mapping_version_id: string;
  rule_id: string;
  transform_id: string;
  step_order: number;
  operation: string;
  parameters_json: string | null;
  target_ref_json: string | null;
}

interface FieldMappingValidationSummaryRow {
  field_mapping_version_id: string;
  rule_id: string | null;
  validation_id: string;
  target_ref_json: string;
  validation_kind: string;
  severity: string;
  parameters_json: string | null;
}

interface FieldMappingReleaseSummaryRow {
  field_mapping_version_id: string;
  release_id: string;
  destination_type: string;
  destination_id: string | null;
  source_ref_json: string;
  release_action: string;
  legal_basis: string | null;
  purpose: string | null;
  condition_json: string | null;
  priority: number;
}

interface FieldMappingConflictSummaryRow {
  field_mapping_version_id: string;
  conflict_id: string;
  target_ref_json: string;
  conflict_strategy: string;
  source_priority_json: string | null;
  condition_json: string | null;
}

interface FieldCatalogVersionRow {
  id: string;
  tenant_id: string;
  catalog_id: string;
  version_label: string;
  bundle_hash: string;
  compatibility_range: string | null;
  lifecycle_state: LifecycleState;
  created_at: number;
  updated_at: number;
}

interface FieldCatalogListRow {
  id: string;
  tenant_id: string;
  catalog_key: string;
  display_name: string;
  lifecycle_state: LifecycleState;
  version_id: string | null;
  version_label: string | null;
  bundle_hash: string | null;
  entry_id: string | null;
  stable_field_id: string | null;
  namespace: string | null;
  path: string | null;
  target_taxonomy: string | null;
  value_type: string | null;
  cardinality: string | null;
  classification: string | null;
  aliases_json: string | null;
  validation_json: string | null;
  ui_group_key: string | null;
  ui_group_label: string | null;
  ui_group_order: number | null;
  ui_field_order: number | null;
  examples_json: string | null;
  note: string | null;
}

interface CustomClaimSchemaCatalogRow {
  id: string;
  field_key: string | null;
  active_field_key: string | null;
  display_label: string | null;
  field_type: string | null;
  cardinality: string | null;
  is_pii: number | boolean | null;
  is_required: number | boolean | null;
  validation_rules: string | null;
  description: string | null;
  display_order: number | null;
  ui_group_key: string | null;
  ui_group_label: string | null;
  ui_group_order: number | null;
  ui_field_order: number | null;
  examples_json: string | null;
  schema_version: number | null;
}

interface FieldCatalogEntrySummary {
  id: string;
  stableFieldId: string;
  namespace: string;
  path: string;
  targetTaxonomy: string;
  valueType: string;
  cardinality: string;
  classification: string;
  aliases: Array<{ namespace: string; path: string }>;
  uiGroupKey: string | null;
  uiGroupLabel: string | null;
  uiGroupOrder: number;
  uiFieldOrder: number;
  examples: unknown[];
  note: string | null;
  allowedValues: string[];
  valueMultiplicity: 'single' | 'multi' | null;
  nullable: boolean | null;
  required: boolean | null;
}

interface FieldCatalogSummary {
  id: string;
  tenantId: string;
  catalogKey: string;
  displayName: string;
  lifecycleState: LifecycleState;
  versionId: string | null;
  versionLabel: string | null;
  bundleHash: string | null;
  entries: FieldCatalogEntrySummary[];
}

interface ProtocolSchemaCatalogRow {
  id: string;
  tenant_id: string;
  protocol: string;
  catalog_key?: string;
  schema_key?: string;
  schema_version: string | null;
  schema_json: string;
  lifecycle_state: LifecycleState;
  created_at: number;
  updated_at: number;
}

interface ExternalSchemaCatalogRow {
  id: string;
  tenant_id: string;
  source_type: string;
  source_id: string;
  catalog_key?: string;
  schema_key?: string;
  schema_json: string;
  imported_at: number;
  lifecycle_state: LifecycleState;
  created_at: number;
  updated_at: number;
}

interface MappingTemplateRow {
  id: string;
  tenant_id: string;
  field_mapping_key?: string;
  template_key?: string;
  template_scope: string;
  display_name: string;
  template_json: string;
  lifecycle_state: LifecycleState;
  created_at: number;
  updated_at: number;
}

interface SourceProfileRow {
  id: string;
  tenant_id: string;
  profile_type?: string;
  source_type?: string;
  profile_key: string;
  display_name: string;
  lifecycle_state: string;
  active_version_id: string | null;
  created_at: number;
  updated_at: number;
  version_id: string | null;
  version_label: string | null;
  version_lifecycle_state: string | null;
  schema_hash: string | null;
  schema_json: string | null;
  details_json?: string | null;
  warning_summary_json?: string | null;
}

interface SourceProfileParseDraftRow {
  id: string;
  tenant_id: string;
  source_type: string;
  schema_hash: string;
  schema_json: string;
  details_json?: string | null;
  parser_options_json?: string | null;
  warning_summary_json?: string | null;
  source_metadata_json?: string | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

interface DestinationProfileRow {
  id: string;
  tenant_id: string;
  profile_type?: string;
  destination_type: string;
  profile_key: string;
  display_name: string;
  owner_scope_type: string;
  owner_scope_id: string | null;
  base_profile_id: string | null;
  lifecycle_state: string;
  active_version_id: string | null;
  created_at: number;
  updated_at: number;
  version_id: string | null;
  version_label: string | null;
  version_lifecycle_state: string | null;
  schema_hash: string | null;
  schema_json: string | null;
  details_json?: string | null;
  validation_summary_json?: string | null;
  warning_summary_json?: string | null;
  release_impact_json?: string | null;
}

interface AttributeGroupRegistryRow {
  id: string;
  tenant_id: string;
  owner_scope_type: string;
  owner_scope_id: string | null;
  protocol: string;
  group_type: string;
  catalog_key?: string;
  group_key?: string;
  display_name: string;
  description: string | null;
  schema_json?: string | null;
  field_keys_json?: string;
  lifecycle_state: string;
  created_at: number;
  updated_at: number;
}

interface AttributeFieldRegistryRow {
  id: string;
  tenant_id: string;
  owner_scope_type: string;
  owner_scope_id: string | null;
  protocol: string;
  field_key: string;
  display_name: string;
  value_type: string;
  classification: string;
  surfaces_json: string;
  lifecycle_state: string;
  created_at: number;
  updated_at: number;
}

interface CompiledMappingSnapshotRow {
  id: string;
  tenant_id: string;
  field_mapping_version_id: string;
  catalog_version_id: string | null;
  snapshot_hash: string;
  lifecycle_state: LifecycleState;
}

interface MappingActivationLeaseRow {
  holder_id: string;
  expires_at: number;
}

interface IdempotencyRecordRow {
  request_hash: string;
  response_ref: string | null;
  status: 'in_progress' | 'complete' | 'failed';
}

interface ProvisioningAssignmentRuleRow {
  id: string;
  target_type: ProvisioningAssignmentTargetType;
  target_id: string;
  condition_json: string;
  priority: number;
}

interface ProvisioningAssignmentOwnershipRow {
  id: string;
  updated_at: number;
  assignment_type: string;
  assignment_id: string;
  ownership_policy: string;
  revoke_policy: string;
  protected_until: number | null;
}

interface CreateCatalogRequest {
  catalogKey: string;
  displayName: string;
  versionLabel: string;
  compatibilityRange?: string;
  entries: FieldCatalogEntry[];
  customEntries?: Array<{
    customKey: string;
    displayName: string;
    valueType: string;
    classification?: string;
    catalogEntryId?: string;
  }>;
}

interface CreateFieldMappingSetRequest {
  fieldMappingKey: string;
  displayName: string;
  description?: string;
  ownerScopeType?: string;
  ownerScopeId?: string;
}

interface CreateProtocolSchemaRequest {
  protocol: string;
  schemaKey: string;
  schemaVersion?: string;
  schema: Record<string, unknown>;
}

interface ImportExternalSchemaRequest {
  sourceType: string;
  sourceId: string;
  schemaKey: string;
  schema: Record<string, unknown>;
}

interface CreateMappingTemplateRequest {
  templateKey: string;
  templateScope?: string;
  displayName: string;
  template: Record<string, unknown>;
}

interface ParseCsvSourceProfileRequest {
  contentBase64: string;
  encoding?: string;
  parserOptions?: Record<string, unknown>;
  sourceMetadata?: Record<string, unknown>;
}

interface CreateSourceProfileRequest {
  sourceType: 'csv' | 'scim' | 'saml' | 'directory';
  profileKey: string;
  displayName: string;
  versionLabel?: string;
  parseDraftId?: string;
  schema?: Record<string, unknown>;
  parserOptions?: Record<string, unknown>;
  warningSummary?: Record<string, unknown>;
  sourceMetadata?: Record<string, unknown>;
}

interface UpdateSourceProfileRequest {
  sourceType?: 'csv' | 'scim' | 'saml' | 'directory';
  profileKey?: string;
  displayName?: string;
  versionLabel?: string;
  parseDraftId?: string;
  schema?: Record<string, unknown>;
  parserOptions?: Record<string, unknown>;
  warningSummary?: Record<string, unknown>;
  sourceMetadata?: Record<string, unknown>;
}

interface CreateDestinationProfileRequest {
  destinationType: 'oidc' | 'csv' | 'saml' | 'resource_server';
  profileKey: string;
  displayName: string;
  ownerScopeType?: 'platform' | 'tenant' | 'client';
  ownerScopeId?: string | null;
  baseProfileId?: string | null;
  versionLabel?: string;
  schema: Record<string, unknown>;
  warningSummary?: Record<string, unknown>;
  releaseImpact?: Record<string, unknown>;
}

interface UpdateDestinationProfileRequest {
  destinationType?: 'oidc' | 'csv' | 'saml' | 'resource_server';
  profileKey?: string;
  displayName?: string;
  ownerScopeType?: 'platform' | 'tenant' | 'client';
  ownerScopeId?: string | null;
  baseProfileId?: string | null;
  versionLabel?: string;
  schema?: Record<string, unknown>;
  warningSummary?: Record<string, unknown>;
  releaseImpact?: Record<string, unknown>;
}

interface CreateAttributeGroupRequest {
  ownerScopeType?: 'platform' | 'tenant';
  ownerScopeId?: string | null;
  protocol: 'oidc' | 'saml' | 'vc';
  groupType: string;
  groupKey: string;
  displayName: string;
  description?: string | null;
  fieldKeys: string[];
}

interface CreateAttributeFieldRequest {
  ownerScopeType?: 'platform' | 'tenant';
  ownerScopeId?: string | null;
  protocol: 'oidc' | 'saml' | 'vc';
  fieldKey: string;
  displayName: string;
  valueType?: string;
  classification?: string;
  surfaces?: string[];
}

export interface FieldMappingVersionRuleInput {
  targetRef?: Record<string, unknown>;
  output?: MappingValueReference;
  ruleKey: string;
  ruleKind: string;
  action: string;
  priority?: number;
  scope?: Record<string, unknown>;
  condition?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  edges?: Array<{
    sourceRef: Record<string, unknown>;
    targetRef: Record<string, unknown>;
    edgeKind?: string;
  }>;
  transforms?: Array<{
    inputs?: MappingValueReference[];
    /**
     * Where a step that takes no input edge (the persistent_identifier step) writes its value;
     * every other step writes where its edge does.
     */
    targetRef?: Record<string, unknown>;
    operation: string;
    parameters?: Record<string, unknown>;
  }>;
  validationRules?: Array<{
    targetRef: Record<string, unknown>;
    validationKind: string;
    severity?: string;
    parameters?: Record<string, unknown>;
  }>;
  releaseRules?: Array<{
    destinationType: string;
    destinationId?: string;
    sourceRef: Record<string, unknown>;
    releaseAction: string;
    legalBasis?: string;
    purpose?: string;
    condition?: Record<string, unknown>;
    priority?: number;
  }>;
  conflictRules?: Array<{
    targetRef: Record<string, unknown>;
    conflictStrategy: string;
    sourcePriority?: unknown[];
    condition?: Record<string, unknown>;
  }>;
}

export interface CreateFieldMappingVersionRequest {
  versionLabel: string;
  compatibilityRange?: string;
  authorId?: string;
  sourceProfileIds?: string[];
  rules: FieldMappingVersionRuleInput[];
}

interface CompileFieldMappingRequest {
  catalogVersionId: string;
  compatibilityRange?: string;
  artifactRef?: string;
  metadata?: Record<string, unknown>;
}

interface ActivateFieldMappingRequest {
  snapshotId: string;
  activationScope: Record<string, unknown>;
  holderId?: string;
}

interface CreateSourceAuthorityContractRequest {
  sourceType: string;
  sourceId: string;
  fieldRef: Record<string, unknown>;
  authorityActions: string[];
  condition?: Record<string, unknown>;
  priority?: number;
}

interface EvaluateSourceAuthorityContractRequest {
  sourceType: string;
  sourceId: string;
  fieldRef: Record<string, unknown>;
  authorityAction: string;
}

interface RecordMappingEventRequest {
  eventType: string;
  fieldMappingVersionId?: string;
  subjectId?: string;
  sourceId?: string;
  outcome: string;
  reasonCodes?: string[];
  traceRef?: string;
}

interface EnqueueProjectionOutboxRequest {
  eventType: string;
  subjectId?: string;
  aggregateType: string;
  aggregateId: string;
  payload?: Record<string, unknown>;
  availableAt?: number;
}

interface CreateProjectionJobRequest {
  jobType: string;
  scope: Record<string, unknown>;
}

interface CreateReplayJobRequest {
  replayType: string;
  impactScope: Record<string, unknown>;
}

interface UpsertAdminSearchProjectionRequest {
  id?: string;
  subjectId?: string;
  accountId?: string;
  projectionKind: string;
  projection: Record<string, unknown>;
  classification?: string;
  lifecycleState?: string;
}

interface CreateReviewTaskRequest {
  taskType: string;
  subjectId?: string;
  accountId?: string;
  priority?: number;
  assignedTo?: string;
  payload: Record<string, unknown>;
  dueAt?: number;
}

interface ListReviewTasksOptions {
  status?: string;
  taskType?: string;
  assignedTo?: string;
  limit?: number;
}

type SchemaReadinessStatus =
  | 'tested'
  | 'closed'
  | 'api_connected'
  | 'repo_connected'
  | 'service_connected'
  | 'schema_added'
  | 'reserved_planned'
  | 'adapter_deferred'
  | 'existing_to_migrate'
  | 'breaking_planned';

type SchemaReadinessGateState = 'pass' | 'attention' | 'blocked' | 'deferred';

interface SchemaReadinessInventoryDefinition {
  id: string;
  objectName: string;
  area: string;
  introducedPr: string;
  expectedConnectionPr: string;
  runtimePath: string;
  status: SchemaReadinessStatus;
  gate: string;
  schemaObject?: string;
  requiredForTier2Gate?: boolean;
}

interface TransitionReviewTaskRequest {
  status: string;
  assignedTo?: string | null;
  reasonCodes?: string[];
}

interface CreateReviewTaskGroupRequest {
  groupKey: string;
  summary: Record<string, unknown>;
}

interface EnqueueOperationalNotificationRequest {
  category: string;
  eventType: string;
  severity: string;
  subjectType: string;
  subjectId: string;
  payload: Record<string, unknown>;
  deduplicationKey?: string;
}

interface TransitionOperationalNotificationStateRequest {
  state: string;
  assignedTo?: string | null;
}

interface CreateGroupRequest {
  groupKey: string;
  displayName: string;
  description?: string;
  parentGroupId?: string | null;
  metadata?: Record<string, unknown>;
}

interface CreateGroupMembershipRequest {
  groupId: string;
  subjectId?: string;
  accountId?: string;
  membershipType?: string;
  assignmentSource?: string;
  sourceRef?: string;
  ownershipPolicy?: 'source_owned' | 'manual' | 'protected';
  revokePolicy?: 'auto' | 'review' | 'keep';
  protectedUntil?: number | null;
}

/** The canonical subject an account or subject id names, and the database its memberships are in. */
export interface MembershipAccount {
  /** The canonical subject (the account's legacy user id). */
  subjectId: string;
  /** The canonical account id (`identity_accounts.id`). */
  accountId: string;
  /** The subject's account database (group_memberships rows are there). */
  account: DatabaseAdapter;
}

/**
 * Finds the subject's account database. `inactive`: also an account its route refuses
 * (suspended, locked), for taking a membership away. Null when the tenant has no such account.
 */
export type MembershipAccountResolver = (
  tenantId: string,
  id: { subjectId?: string | null; accountId?: string | null },
  options: { inactive: boolean }
) => Promise<MembershipAccount | null>;

/** The membership a lifecycle signal revokes, on its subject's account database. */
interface LifecycleMembershipTarget extends MembershipAccount {
  membershipId: string;
  membership: { group_id: string };
  /** The row's updated_at when the decision was made: only that row state is revoked. */
  observedUpdatedAt: number;
}

/** What revoking a decided membership found on the subject's account database. */
type DecidedRevocation = 'revoked' | 'already_revoked' | 'membership_changed';

/** Whether a guarded core batch committed; `unknown` when its publication could not be read. */
type CoreCommitState = 'committed' | 'not_committed' | 'unknown';

const MEMBERSHIP_SOURCES: readonly string[] = ['manual', 'scim', 'rule', 'dynamic', 'invitation'];
function isMembershipSource(value: string): value is MembershipSource {
  return MEMBERSHIP_SOURCES.includes(value);
}

/** A membership row written on the subject's account database. */
interface WrittenMembership extends MembershipAccount {
  id: string;
  groupId: string;
  source: MembershipSource;
  sourceRef: string;
  /** The row's updated_at after this write: compensation revokes the row only in that state. */
  stamp: number;
  /** Whether this request made the row or made it active again (from the write itself). */
  changed: boolean;
}

interface GrantEntitlementRequest {
  subjectId?: string;
  accountId?: string;
  entitlementType: string;
  entitlementKey: string;
  sourceId?: string | null;
  value?: Record<string, unknown> | null;
  ownershipPolicy?: 'source_owned' | 'manual' | 'protected';
  revokePolicy?: 'auto' | 'review' | 'keep';
  protectedUntil?: number | null;
}

interface CreateProvisioningAssignmentRuleRequest {
  scopeType?: string;
  scopeId?: string | null;
  ruleType: string;
  targetType: ProvisioningAssignmentTargetType;
  targetId: string;
  condition: ProvisioningAssignmentCondition;
  priority?: number;
  lifecycleState?: 'draft' | 'active' | 'retired';
}

interface EvaluateProvisioningAssignmentRequest extends ProvisioningAssignmentContext {
  subjectId?: string;
  accountId?: string;
  dryRun?: boolean;
}

interface RecordLifecycleSignalRequest {
  sourceType: string;
  sourceId: string;
  sourceEventId: string;
  sourceTimestamp?: number | null;
  bindingVersion?: string | null;
  signalType: LifecycleSignalType;
  subjectId?: string | null;
  accountId?: string | null;
  targetType: 'account' | 'group_membership' | 'entitlement' | 'permission';
  targetId: string;
  payloadRef?: string | null;
  ownership?: ProvisioningAssignmentOwnershipContext | null;
}

interface CreateKeyRegistryRequest {
  keyPurpose: string;
  scope: Record<string, unknown>;
  algorithm: string;
  backendType: string;
  materialRef: string;
  materialMetadata?: Record<string, unknown>;
  actorId?: string;
}

interface RotateKeyRegistryRequest {
  algorithm: string;
  backendType: string;
  materialRef: string;
  materialMetadata?: Record<string, unknown>;
  actorId?: string;
  jobMode?: 'rewrap' | 'blind_index' | 'both' | 'none';
  artifactScope?: Record<string, unknown>;
}

interface RecordKeyAccessRequest {
  keyVersionId?: string | null;
  actorId?: string | null;
  accessType: string;
  outcome: string;
}

interface CreateFederationTrustSourceRequest {
  sourceType: 'saml_aggregate' | 'saml_metadata' | 'saml_federation';
  sourceKey: string;
  displayName: string;
  lifecycleState?: 'draft' | 'active' | 'retired';
  protocolPayload?: Record<string, unknown>;
  anchors?: Array<{
    anchorType: string;
    anchorHash: string;
    anchorRef?: string | null;
    notBefore?: number | null;
    notAfter?: number | null;
  }>;
  scopeBindings?: Array<{
    scopeType: string;
    scopeId?: string | null;
    priority?: number;
  }>;
}

interface UpdateFederationTrustSourceRequest extends CreateFederationTrustSourceRequest {
  expectedUpdatedAt: number;
}

interface RegisterFederationMetadataDocumentRequest {
  trustSourceId: string;
  documentType: string;
  sourceUrl?: string | null;
  documentHash: string;
  documentRef?: string | null;
  validationState?: 'pending' | 'valid' | 'invalid' | 'warning';
  entitySummaries?: Array<{
    entityId: string;
    entityRole: string;
    displayName?: string | null;
    summary?: Record<string, unknown>;
  }>;
}

interface FederationMetadataDocumentListRow {
  id: string;
  trust_source_id: string;
  document_type: string;
  source_url: string | null;
  document_hash: string;
  document_ref: string | null;
  fetched_at: number | null;
  validated_at: number | null;
  validation_state: string;
  created_at: number;
  updated_at: number;
  entity_summary_id: string | null;
  entity_id: string | null;
  entity_role: string | null;
  display_name: string | null;
  summary_json: string | null;
}

const REVIEW_TASK_STATUSES = new Set([
  'open',
  'in_review',
  'approved',
  'rejected',
  'resolved',
  'dismissed',
]);

const OPERATIONAL_NOTIFICATION_STATES = new Set(['open', 'acknowledged', 'resolved']);

const IDENTITY_MAPPING_NOTIFICATION_CATEGORIES = new Set([
  'identity_mapping_signal',
  'identity_mapping_manual_review',
  'identity_mapping_propagation_failure',
  'identity_mapping_bulk_impact',
]);

const OPERATIONAL_NOTIFICATION_SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'info']);
const PROVISIONING_ASSIGNMENT_TARGET_TYPES = new Set(['group', 'entitlement', 'permission']);
const LIFECYCLE_SIGNAL_TYPES = new Set([
  'scim_active_false',
  'scim_group_removed',
  'csv_diff_removed',
  'claim_disappeared',
]);
const KEY_JOB_MODES = new Set(['rewrap', 'blind_index', 'both', 'none']);
const FEDERATION_TRUST_SOURCE_TYPES = new Set([
  'saml_aggregate',
  'saml_metadata',
  'saml_federation',
]);
const INTERNAL_SAML_RUNTIME_DOCUMENT_TYPE = 'saml_aggregate_runtime_snapshot';
const SOURCE_PROFILE_TYPES = new Set(['csv', 'scim', 'saml', 'directory']);
const SOURCE_PROFILE_VERSION_STATES = new Set(['draft', 'reviewed', 'active']);
const DESTINATION_PROFILE_TYPES = new Set(['oidc', 'csv', 'saml', 'resource_server']);
const DESTINATION_PROFILE_VERSION_STATES = new Set(['draft', 'reviewed', 'active']);
const PROFILE_OWNER_SCOPE_TYPES = new Set(['platform', 'tenant', 'client']);
const REGISTRY_OWNER_SCOPE_TYPES = new Set(['platform', 'tenant']);
const OIDC_SURFACES = new Set(['id_token', 'userinfo']);
const OIDC_STANDARD_SCOPES = new Set([
  'openid',
  'profile',
  'email',
  'phone',
  'address',
  'offline_access',
  EDUPERSON_ASSURANCE_CLAIM,
]);
const DIRECTORY_FACTS_EXTERNAL_SCHEMA_ID = 'builtin_directory_facts';
const DIRECTORY_FACTS_SCHEMA = {
  fields: [
    {
      key: 'directory.identity.subject',
      label: 'Directory Subject',
      type: 'string',
      required: true,
      classification: 'internal',
      description: 'Stable subject resolved by the directory connector.',
    },
    {
      key: 'directory.identity.canonical_username',
      label: 'Canonical Username',
      type: 'string',
      required: true,
      classification: 'pii',
      description: 'Normalized username selected from directory facts.',
    },
    {
      key: 'directory.identity.connector_id',
      label: 'Connector ID',
      type: 'string',
      required: true,
      classification: 'internal',
      description: 'Immutable Wordwarden connector identifier.',
    },
    {
      key: 'directory.attributes.mail',
      label: 'Directory Mail',
      type: 'string',
      classification: 'pii',
      description: 'Allowlisted directory mail attribute when requested.',
    },
    {
      key: 'directory.attributes.displayName',
      label: 'Directory Display Name',
      type: 'string',
      classification: 'pii',
      description: 'Allowlisted directory displayName attribute when requested.',
    },
    {
      key: 'directory.groups',
      label: 'Directory Groups',
      type: 'array',
      classification: 'internal',
      valueMultiplicity: 'multi',
      description: 'Opt-in group facts returned by Wordwarden.',
    },
    {
      key: 'directory.evidence.connector_id',
      label: 'Evidence Connector ID',
      type: 'string',
      classification: 'internal',
      description: 'Authrim connector config identifier for audit evidence.',
    },
    {
      key: 'directory.evidence.request_id',
      label: 'Wordwarden Request ID',
      type: 'string',
      classification: 'internal',
      description: 'Wordwarden verification request correlation ID.',
    },
  ],
  metadata: {
    source: 'authrim_wordwarden',
    attributesPolicy: 'allowlisted_only',
    groupsPolicy: 'opt_in',
  },
} satisfies Record<string, unknown>;
const OIDC_RESERVED_NON_PROFILE_CLAIMS = new Set([
  ...OIDC_PROTOCOL_ENVELOPE_CLAIMS,
  ...AUTHORIZATION_SERVER_GRANT_CLAIMS,
  ...AUTHORIZATION_SERVER_PRINCIPAL_CLAIMS,
]);
const OIDC_STANDARD_CLAIMS = new Set([
  'sub',
  'name',
  'given_name',
  'family_name',
  'middle_name',
  'nickname',
  'preferred_username',
  'profile',
  'picture',
  'website',
  'email',
  'email_verified',
  'gender',
  'birthdate',
  'zoneinfo',
  'locale',
  'phone_number',
  'phone_number_verified',
  'address',
  'updated_at',
]);
// scope -> the standard claims it releases (OIDC Core 5.4), from the table the release filter uses.
const OIDC_STANDARD_SCOPE_ALLOWED_CLAIMS = new Map<string, string[]>();
for (const [claimName, scope] of Object.entries(OIDC_STANDARD_CLAIM_SCOPE)) {
  OIDC_STANDARD_SCOPE_ALLOWED_CLAIMS.set(scope, [
    ...(OIDC_STANDARD_SCOPE_ALLOWED_CLAIMS.get(scope) ?? []),
    claimName,
  ]);
}
const FEDERATION_TRUST_LIFECYCLE_STATES = new Set(['draft', 'active', 'retired']);
const FEDERATION_METADATA_VALIDATION_STATES = new Set(['pending', 'valid', 'invalid', 'warning']);
const KEY_ACCESS_TYPES = new Set([
  'registry.create',
  'registry.rotate',
  'material.ref.read',
  'material.unwrap',
  'material.sign',
  'material.verify',
  'blind_index.derive',
  'rewrap.read',
  'debug_metadata.read',
]);
const KEY_ACCESS_OUTCOMES = new Set(['success', 'denied', 'failed']);

interface RepositoryResult<T> {
  result: T;
}

interface SqlExecutor {
  execute(sql: string, params?: unknown[]): Promise<unknown>;
}

interface SqlQueryExecutor extends SqlExecutor, Pick<TransactionContext, 'query'> {
  queryOne<T>(sql: string, params?: unknown[]): Promise<T | null>;
}

/**
 * A write that the set facade made failed with an error, and what it did could not be found out
 * (the database could not be read afterwards): neither done nor not done can be said, so nothing
 * is cleaned up and the caller is told that the result is not known.
 */
export class MappingSaveOutcomeUnknownError extends Error {
  constructor(readonly cause: unknown) {
    super('mapping_save_outcome_unknown');
  }
}

export class IdentityMappingControlPlaneError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    /** Fields added to the error body (the references that made a change a conflict). */
    readonly extra: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

/** A version taken out of use, as the statement that does it leaves the columns a sign-in reads. */
function retiredVersionChange(
  tenantId: string,
  version: FieldMappingVersionRow,
  snapshots: readonly StoredCompiledMappingSnapshot[]
): AdminSignInRowChange {
  const state = version.compiled_snapshot_state ?? null;
  return {
    table: 'field_mapping_versions',
    where: {
      tenant_id: tenantId,
      field_mapping_set_id: version.field_mapping_set_id,
      id: version.id,
    },
    set: {
      compiled_snapshots_json: stableJson(snapshots),
      active_snapshot_id: null,
      compiled_snapshot_state: state === 'active' ? 'retired' : state,
    },
  };
}

function validateSAMLFederationProtocolPayload(payload: Record<string, unknown>): void {
  const metadataUrl = payload.metadataUrl;
  if (metadataUrl !== undefined && metadataUrl !== null) {
    if (typeof metadataUrl !== 'string' || validateExternalUrl(metadataUrl)) {
      throw badRequest('protocolPayload.metadataUrl must be an external HTTPS URL');
    }
  }
  const patterns = payload.metadataUrlPatterns;
  if (
    patterns !== undefined &&
    (!Array.isArray(patterns) || patterns.some((pattern) => typeof pattern !== 'string'))
  ) {
    throw badRequest('protocolPayload.metadataUrlPatterns must be an array of strings');
  }
  if (Array.isArray(patterns)) {
    for (const pattern of patterns as string[]) {
      const normalizedPattern = pattern.trim();
      if (!normalizedPattern || !/^https:\/\//i.test(normalizedPattern)) {
        throw badRequest('protocolPayload.metadataUrlPatterns must contain HTTPS URL patterns');
      }
      if (!normalizedPattern.includes('*') && validateExternalUrl(normalizedPattern)) {
        throw badRequest(
          'protocolPayload.metadataUrlPatterns cannot contain an internal exact URL'
        );
      }
    }
  }
  if (
    payload.policy !== undefined &&
    payload.policy !== 'strict' &&
    payload.policy !== 'warn' &&
    payload.policy !== 'disabled'
  ) {
    throw badRequest('protocolPayload.policy is not supported');
  }
  const exactPatternUrls = Array.isArray(patterns)
    ? patterns.filter(
        (pattern): pattern is string =>
          typeof pattern === 'string' &&
          /^https:\/\//i.test(pattern.trim()) &&
          !pattern.includes('*')
      )
    : [];
  if (payload.polling !== undefined) {
    if (!payload.polling || typeof payload.polling !== 'object' || Array.isArray(payload.polling)) {
      throw badRequest('protocolPayload.polling must be an object');
    }
    const polling = payload.polling as Record<string, unknown>;
    if (polling.mode !== 'automatic' && polling.mode !== 'manual') {
      throw badRequest('protocolPayload.polling.mode must be automatic or manual');
    }
    if (
      typeof polling.intervalSeconds !== 'number' ||
      !Number.isInteger(polling.intervalSeconds) ||
      polling.intervalSeconds < SAML_METADATA_POLLING_MIN_INTERVAL_SECONDS ||
      polling.intervalSeconds > SAML_METADATA_POLLING_MAX_INTERVAL_SECONDS
    ) {
      throw badRequest('protocolPayload.polling.intervalSeconds is outside the supported range');
    }
    if (
      polling.mode === 'automatic' &&
      !(typeof metadataUrl === 'string' && metadataUrl.trim()) &&
      exactPatternUrls.length !== 1
    ) {
      throw badRequest('automatic SAML federation polling requires one exact metadata URL');
    }
  }
  validateSAMLFederationRuntimeResolutionPayload(
    payload.runtimeResolution,
    metadataUrl,
    exactPatternUrls
  );
  validateSAMLFederationExceptionsPayload(payload.exceptions);
  validateSAMLFederationSpReleasePayload(payload.spRelease);
  validateSAMLFederationIdPSelectionPayload(payload.idpSelection);
}

/**
 * `protocolPayload.exceptions`: the entityIDs this source never resolves. A sibling of
 * `runtimeResolution` on purpose: the runtime policy is hashed into the trust context, and a
 * changed hash drops the verified runtime directory until the next refresh. Editing an exception
 * must take effect at once without that.
 */
function validateSAMLFederationExceptionsPayload(input: unknown): void {
  if (input === undefined) return;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw badRequest('protocolPayload.exceptions must be an object');
  }
  const value = input as Record<string, unknown>;
  const ids = value.excludedEntityIds;
  if (!Array.isArray(ids)) {
    throw badRequest('protocolPayload.exceptions.excludedEntityIds must be an array');
  }
  if (ids.length > SAML_FEDERATION_MAX_EXCLUDED_ENTITY_IDS) {
    throw badRequest(
      `protocolPayload.exceptions.excludedEntityIds holds more than ${SAML_FEDERATION_MAX_EXCLUDED_ENTITY_IDS} entries`
    );
  }
  const seen = new Set<string>();
  for (const item of ids) {
    if (typeof item !== 'string') {
      throw badRequest('protocolPayload.exceptions.excludedEntityIds must contain strings');
    }
    const entityId = item.trim();
    if (!entityId || entityId.length > SAML_FEDERATION_MAX_ENTITY_ID_LENGTH) {
      throw badRequest('protocolPayload.exceptions.excludedEntityIds contains an invalid entityID');
    }
    if (seen.has(entityId)) {
      throw badRequest('protocolPayload.exceptions.excludedEntityIds must be unique');
    }
    seen.add(entityId);
  }
}

/**
 * `protocolPayload.spRelease`: attributes required of every SP this source resolves (SP side).
 * A sibling of `runtimeResolution` like `exceptions`, so editing it never changes the trust-context
 * hash (see buildSAMLFederationTrustContext, which leaves it out).
 */
function validateSAMLFederationSpReleasePayload(input: unknown): void {
  if (input === undefined) return;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw badRequest('protocolPayload.spRelease must be an object');
  }
  const names = (input as Record<string, unknown>).requiredAttributes;
  if (!Array.isArray(names)) {
    throw badRequest('protocolPayload.spRelease.requiredAttributes must be an array');
  }
  if (names.length > SAML_FEDERATION_MAX_SP_REQUIRED_ATTRIBUTES) {
    throw badRequest(
      `protocolPayload.spRelease.requiredAttributes holds more than ${SAML_FEDERATION_MAX_SP_REQUIRED_ATTRIBUTES} entries`
    );
  }
  const seen = new Set<string>();
  for (const item of names) {
    if (typeof item !== 'string') {
      throw badRequest('protocolPayload.spRelease.requiredAttributes must contain strings');
    }
    const name = item.trim();
    if (!name || name.length > SAML_FEDERATION_MAX_SP_REQUIRED_ATTRIBUTE_LENGTH) {
      throw badRequest('protocolPayload.spRelease.requiredAttributes contains an invalid name');
    }
    if (seen.has(name)) {
      throw badRequest('protocolPayload.spRelease.requiredAttributes must be unique');
    }
    seen.add(name);
  }
}

/** `protocolPayload.idpSelection`: how a user picks one of this source's IdPs (SP side). */
function validateSAMLFederationIdPSelectionPayload(input: unknown): void {
  if (input === undefined) return;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw badRequest('protocolPayload.idpSelection must be an object');
  }
  const value = input as Record<string, unknown>;
  if (value.mode !== 'authrim_search' && value.mode !== 'external_ds') {
    throw badRequest('protocolPayload.idpSelection.mode is not supported');
  }
  const url = value.discoveryServiceUrl;
  if (value.mode === 'external_ds') {
    if (typeof url !== 'string' || validateExternalUrl(url)) {
      throw badRequest(
        'protocolPayload.idpSelection.discoveryServiceUrl must be an external HTTPS URL'
      );
    }
  } else if (url !== undefined && url !== null) {
    // A stale address left behind after switching back would be a surprise later.
    throw badRequest(
      'protocolPayload.idpSelection.discoveryServiceUrl is only allowed with external_ds'
    );
  }
}

/** The stored shape of exceptions and IdP selection: trimmed, de-duplicated, minimal. */
function normalizeSAMLFederationProtocolPayload(
  payload: Record<string, unknown>
): Record<string, unknown> {
  const normalized = { ...payload };
  if (payload.exceptions !== undefined) {
    const { excludedEntityIds } = parseFederationExceptions(payload);
    if (excludedEntityIds.length > 0) normalized.exceptions = { excludedEntityIds };
    else delete normalized.exceptions;
  }
  if (payload.spRelease !== undefined) {
    // Only requiredAttributes is normalised; the object's other keys are kept as written.
    const { requiredAttributes } = parseFederationSpRelease(payload);
    const { requiredAttributes: _raw, ...rest } = isRecord(payload.spRelease)
      ? payload.spRelease
      : {};
    // An empty list stays beside other keys (what is stored must pass validation again).
    const spRelease =
      requiredAttributes.length > 0 || Object.keys(rest).length > 0
        ? { ...rest, requiredAttributes }
        : null;
    if (spRelease) normalized.spRelease = spRelease;
    else delete normalized.spRelease;
  }
  if (payload.idpSelection !== undefined) {
    const selection = parseFederationIdPSelection(payload);
    if (selection.mode === 'external_ds') normalized.idpSelection = selection;
    else delete normalized.idpSelection;
  }
  return normalized;
}

/** Polling fields that describe what happened, as opposed to what the admin asked for. */
const FEDERATION_POLLING_RUNTIME_FIELDS = [
  'nextRefreshAt',
  'lastAttemptAt',
  'lastSuccessAt',
  'consecutiveFailures',
  'sourceState',
  'lastErrorCode',
  'etag',
  'lastModified',
  'validatorSourceUrl',
  'acceptedValidUntil',
] as const;

/**
 * Keep the polling runtime state of the stored payload when a save does not touch the trust
 * context: an exception or display change must not make the source look never fetched.
 */
function carrySAMLFederationPollingRuntimeState(
  next: Record<string, unknown>,
  previousJson: string | null
): Record<string, unknown> {
  const previous = previousJson ? parseJsonObject(previousJson, {}) : {};
  const previousPolling = previous.polling;
  const nextPolling = next.polling;
  if (
    !previousPolling ||
    typeof previousPolling !== 'object' ||
    Array.isArray(previousPolling) ||
    !nextPolling ||
    typeof nextPolling !== 'object' ||
    Array.isArray(nextPolling)
  ) {
    return next;
  }
  const carried: Record<string, unknown> = { ...(nextPolling as Record<string, unknown>) };
  const previousRecord = previousPolling as Record<string, unknown>;
  // The next fetch time follows the schedule the admin asked for: a changed mode or interval
  // must not wait out the old one (7 days to 15 minutes would otherwise fetch a week late).
  const scheduleUnchanged =
    previousRecord.mode === carried.mode &&
    previousRecord.intervalSeconds === carried.intervalSeconds;
  for (const field of FEDERATION_POLLING_RUNTIME_FIELDS) {
    if (field === 'nextRefreshAt' && !scheduleUnchanged) continue;
    const value = previousRecord[field];
    if (value !== undefined) carried[field] = value;
  }
  return { ...next, polling: carried };
}

function resetSAMLFederationPollingRuntimeState(
  payload: Record<string, unknown>
): Record<string, unknown> {
  const polling = payload.polling;
  if (!polling || typeof polling !== 'object' || Array.isArray(polling)) return { ...payload };
  const value = polling as Record<string, unknown>;
  return {
    ...payload,
    polling: {
      mode: value.mode,
      intervalSeconds: value.intervalSeconds,
      consecutiveFailures: 0,
      sourceState: 'stale',
    },
  };
}

function buildSAMLFederationTrustContext(
  input: CreateFederationTrustSourceRequest,
  protocolPayload: Record<string, unknown> | undefined
): Record<string, unknown> {
  const trustPayload = { ...(protocolPayload ?? {}) };
  const certificates = trustPayload.certificates;
  delete trustPayload.description;
  delete trustPayload.polling;
  delete trustPayload.certificates;
  // Enforcement and UI knobs, not trust anchors: changing them must not retire the verified
  // runtime directory (see validateSAMLFederationExceptionsPayload).
  delete trustPayload.exceptions;
  delete trustPayload.spRelease;
  delete trustPayload.idpSelection;
  const trustCertificates = Array.isArray(certificates)
    ? certificates
        .flatMap((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
          const value = entry as Record<string, unknown>;
          const certificate = typeof value.certificate === 'string' ? value.certificate : null;
          const fingerprintSha256 =
            typeof value.fingerprintSha256 === 'string' ? value.fingerprintSha256 : null;
          return [
            {
              certificate,
              fingerprintSha256,
            },
          ];
        })
        .sort((left, right) =>
          (left.fingerprintSha256 ?? '').localeCompare(right.fingerprintSha256 ?? '')
        )
    : undefined;
  return {
    sourceType: input.sourceType,
    sourceKey: input.sourceKey,
    protocolPayload: protocolPayload
      ? {
          ...trustPayload,
          ...(trustCertificates ? { certificates: trustCertificates } : {}),
        }
      : null,
    anchors: [...(input.anchors ?? [])]
      .map((anchor) => ({
        anchorType: anchor.anchorType,
        anchorHash: anchor.anchorHash,
        notBefore: anchor.notBefore ?? null,
        notAfter: anchor.notAfter ?? null,
      }))
      .sort((left, right) =>
        `${left.anchorType}:${left.anchorHash}`.localeCompare(
          `${right.anchorType}:${right.anchorHash}`
        )
      ),
    scopeBindings: [...(input.scopeBindings ?? [])]
      .map((binding) => ({
        scopeType: binding.scopeType,
        scopeId: binding.scopeId ?? null,
        priority: binding.priority ?? 0,
      }))
      .sort((left, right) =>
        `${left.scopeType}:${left.scopeId ?? ''}:${left.priority}`.localeCompare(
          `${right.scopeType}:${right.scopeId ?? ''}:${right.priority}`
        )
      ),
  };
}

function validateSAMLFederationRuntimeResolutionPayload(
  input: unknown,
  metadataUrl: unknown,
  exactPatternUrls: string[]
): void {
  if (input === undefined) return;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw badRequest('protocolPayload.runtimeResolution must be an object');
  }
  const policy = input as Record<string, unknown>;
  if (policy.mode !== 'inventory_only' && policy.mode !== 'automatic') {
    throw badRequest('protocolPayload.runtimeResolution.mode is not supported');
  }
  if (
    !Array.isArray(policy.roles) ||
    policy.roles.some((role) => role !== 'saml_idp' && role !== 'saml_sp') ||
    new Set(policy.roles).size !== policy.roles.length
  ) {
    throw badRequest('protocolPayload.runtimeResolution.roles is invalid');
  }
  if (
    policy.priority !== undefined &&
    (typeof policy.priority !== 'number' ||
      !Number.isInteger(policy.priority) ||
      policy.priority < -1000 ||
      policy.priority > 1000)
  ) {
    throw badRequest('protocolPayload.runtimeResolution.priority is invalid');
  }
  for (const field of ['idpFieldMappingSetId', 'spFieldMappingSetId'] as const) {
    if (
      policy[field] !== undefined &&
      (typeof policy[field] !== 'string' || !policy[field].trim())
    ) {
      throw badRequest(`protocolPayload.runtimeResolution.${field} is invalid`);
    }
  }
  const presetIds = new Set([
    'basic.v1',
    'academic_publisher.v1',
    'enterprise_saas.v1',
    'research_federation.v1',
  ]);
  if (
    policy.defaultAttributePresetId !== undefined &&
    (typeof policy.defaultAttributePresetId !== 'string' ||
      !presetIds.has(policy.defaultAttributePresetId))
  ) {
    throw badRequest('protocolPayload.runtimeResolution.defaultAttributePresetId is invalid');
  }
  if (
    policy.registrationAuthorities !== undefined &&
    (!Array.isArray(policy.registrationAuthorities) ||
      policy.registrationAuthorities.length > 100 ||
      policy.registrationAuthorities.some(
        (authority) => typeof authority !== 'string' || !authority.trim()
      ))
  ) {
    throw badRequest('protocolPayload.runtimeResolution.registrationAuthorities is invalid');
  }
  if (policy.entityCategoryPolicy !== undefined) {
    const categoryPolicy = policy.entityCategoryPolicy;
    if (!categoryPolicy || typeof categoryPolicy !== 'object' || Array.isArray(categoryPolicy)) {
      throw badRequest('protocolPayload.runtimeResolution.entityCategoryPolicy is invalid');
    }
    const category = categoryPolicy as Record<string, unknown>;
    if (category.defaultDecision !== 'allow' && category.defaultDecision !== 'deny') {
      throw badRequest(
        'protocolPayload.runtimeResolution.entityCategoryPolicy.defaultDecision is invalid'
      );
    }
    if (!Array.isArray(category.rules) || category.rules.length > 100) {
      throw badRequest('protocolPayload.runtimeResolution.entityCategoryPolicy.rules is invalid');
    }
    const seenEntityCategories = new Set<string>();
    for (const item of category.rules) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw badRequest('protocolPayload.runtimeResolution entity category rule is invalid');
      }
      const rule = item as Record<string, unknown>;
      if (
        typeof rule.entityCategory !== 'string' ||
        !rule.entityCategory.trim() ||
        (rule.decision !== 'allow' && rule.decision !== 'deny') ||
        (rule.attributePresetId !== undefined &&
          (typeof rule.attributePresetId !== 'string' || !presetIds.has(rule.attributePresetId)))
      ) {
        throw badRequest('protocolPayload.runtimeResolution entity category rule is invalid');
      }
      const normalizedEntityCategory = rule.entityCategory.trim();
      if (seenEntityCategories.has(normalizedEntityCategory)) {
        throw badRequest('protocolPayload.runtimeResolution entity category rules must be unique');
      }
      seenEntityCategories.add(normalizedEntityCategory);
    }
  }
  if (policy.mode === 'automatic') {
    if (policy.roles.length === 0) {
      throw badRequest('automatic federation runtime resolution requires at least one role');
    }
    if (policy.roles.includes('saml_idp') && !policy.idpFieldMappingSetId) {
      throw badRequest('automatic saml_idp runtime resolution requires idpFieldMappingSetId');
    }
    if (policy.roles.includes('saml_sp') && !policy.spFieldMappingSetId) {
      throw badRequest('automatic saml_sp runtime resolution requires spFieldMappingSetId');
    }
    if (!(typeof metadataUrl === 'string' && metadataUrl.trim()) && exactPatternUrls.length !== 1) {
      throw badRequest('automatic federation runtime resolution requires one exact metadata URL');
    }
  }
}

interface FederationTrustSourceRow {
  id: string;
  source_type: string;
  source_key: string;
  display_name: string;
  lifecycle_state: string;
  protocol_payload_json: string | null;
  active_metadata_document_id: string | null;
  created_at: number;
  updated_at: number;
}

interface FederationEntitySummaryRow {
  entity_id: string;
  entity_role: string;
  display_name: string | null;
  summary_json: string | null;
}

interface FederationRefreshJobRow {
  id: string;
  status: string;
  refresh_mode: string;
  cursor_json: string | null;
  created_at: number;
  updated_at: number;
}

/** What the console shows at a glance for a federation source. */
export interface FederationTrustSourceStatus {
  sourceState: SAMLMetadataSourceState | 'unknown';
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  nextRefreshAt: number | null;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  acceptedValidUntil: string | null;
  activeMetadataDocumentId: string | null;
  /** Entities of the active document. */
  entityCount: number;
  excludedCount: number;
  idpSelection: SAMLFederationIdPSelection;
  lastVerification: { status: SAMLMetadataVerificationStatus; at: number | null } | null;
}

export interface FederationTrustSourceEntityView {
  entityId: string;
  role: 'saml_idp' | 'saml_sp' | 'ambiguous';
  displayName: string | null;
  logoUrl: string | null;
  registrationAuthority: string | null;
  entityCategories: string[];
  validUntil: string | null;
  /** On the source's exception list. */
  excluded: boolean;
  /** Allowed by the registration-authority and entity-category rules (the exception list aside). */
  policyAllowed: boolean;
  /** An explicit connection of this tenant with the same entityID, which always wins. */
  explicitProviderId: string | null;
  explicitProviderType: 'saml_idp' | 'saml_sp' | null;
}

export interface FederationTrustSourceEntitiesQuery {
  q?: string;
  role?: string;
  state?: string;
  /** Keyword tokens (mdui:Keywords) an entity must carry at least one of. */
  keywords?: string[];
  /** What the page is ordered by (name by default) and which way. */
  sort?: string;
  direction?: string;
  limit?: number;
  cursor?: string;
}

/** One keyword of a federation's entities, with how many entities carry it. */
export interface FederationEntityKeywordValue {
  /** The keyword token as it is in the metadata and as the entities filter takes it. */
  value: string;
  /** What is shown for it: the token without its category prefix. */
  label: string;
  count: number;
}

/** The keywords of one kind (a location, an organization type), as a federation groups them. */
export interface FederationEntityKeywordCategory {
  type: string;
  values: FederationEntityKeywordValue[];
}

export interface FederationTrustSourceEntitiesPage {
  items: FederationTrustSourceEntityView[];
  nextCursor: string | null;
  total: number;
  /** False when explicit connections could not be looked up (no tenant core database here). */
  explicitLookupAvailable: boolean;
}

export interface FederationRefreshHistoryItem {
  jobId: string;
  trigger: 'automatic' | 'manual';
  status: 'completed' | 'failed' | 'running';
  startedAt: number;
  finishedAt: number | null;
  changed: boolean | null;
  entityCount: number | null;
  /** Against the previous completed job in the retained history; null for the oldest. */
  entityCountDelta: number | null;
  verificationStatus: SAMLMetadataVerificationStatus | null;
  errorCode: string | null;
  documentId: string | null;
}

const FEDERATION_ENTITY_PAGE_MAX = 200;
const FEDERATION_ENTITY_SEARCH_MAX_LENGTH = 128;
const FEDERATION_ENTITY_ROLE_FILTERS = new Set(['saml_idp', 'saml_sp', 'ambiguous']);
const FEDERATION_ENTITY_STATE_FILTERS = new Set(['participating', 'excluded', 'explicit']);
const FEDERATION_ENTITY_SORTS = new Set(['name', 'entityId']);
const FEDERATION_ENTITY_DIRECTIONS = new Set(['asc', 'desc']);
const FEDERATION_ENTITY_KEYWORDS_MAX = 20;
const FEDERATION_ENTITY_KEYWORD_MAX_LENGTH = 256;
const FEDERATION_ENTITY_KEYWORD_FACET_MAX = 2000;
/** The most distinct attributes listed: a federation's SPs together ask for a few dozen. */
const FEDERATION_REQUESTED_ATTRIBUTES_MAX = 200;

/** One attribute the service providers of a federation ask for, counted over them. */
export interface FederationRequestedAttribute {
  /** The SAML Attribute Name (an OID URN, typically). */
  name: string;
  friendlyName: string | null;
  /** How many service providers ask for it. */
  requestedBy: number;
  /** How many of those mark it required. */
  requiredBy: number;
}

/**
 * What the service providers of a federation's current metadata ask to receive. `spTotal` counts
 * the SPs; `spRead` how many of them carry the list: a snapshot imported before the lists were
 * kept has none until the next refresh, and then `spRead` is lower than `spTotal`.
 */
export interface FederationRequestedAttributes {
  attributes: FederationRequestedAttribute[];
  spTotal: number;
  spRead: number;
}

/**
 * Groups keyword tokens by kind. A federation writes them as `category:<kind>:<value>`
 * (GakuNin: category:location:kanto); any other `a:b…` token is grouped by its first part, and a
 * token with no colon is not a category and is left out.
 */
export function groupFederationEntityKeywords(
  rows: ReadonlyArray<{ keyword: string; count: number }>
): FederationEntityKeywordCategory[] {
  const groups = new Map<string, FederationEntityKeywordValue[]>();
  for (const { keyword, count } of rows) {
    const parts = keyword.split(':');
    if (parts.length < 2 || parts.some((part, index) => index > 0 && part === '')) continue;
    const prefixed = parts[0] === 'category' && parts.length >= 3;
    const type = prefixed ? parts[1] : parts[0];
    const label = (prefixed ? parts.slice(2) : parts.slice(1)).join(':');
    if (!type || !label) continue;
    const values = groups.get(type) ?? [];
    values.push({ value: keyword, label, count });
    groups.set(type, values);
  }
  return [...groups.entries()]
    .map(([type, values]) => ({
      type,
      values: values.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    }))
    .sort((a, b) => a.type.localeCompare(b.type));
}
const SAML_METADATA_SOURCE_STATES = new Set<SAMLMetadataSourceState>([
  'healthy',
  'stale',
  'error',
  'expired',
  'missing',
  'identity_change_pending',
]);
const SAML_METADATA_VERIFICATION_STATUSES = new Set<SAMLMetadataVerificationStatus>([
  'verified',
  'unverified',
  'skipped',
  'failed',
]);

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, (match) => `\\${match}`);
}

function mapFederationTrustSourceRow(tenantId: string, row: FederationTrustSourceRow) {
  return {
    id: row.id,
    tenantId,
    sourceType: row.source_type,
    sourceKey: row.source_key,
    displayName: row.display_name,
    lifecycleState: row.lifecycle_state,
    protocolPayload: row.protocol_payload_json
      ? parseJsonObject(row.protocol_payload_json, {})
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function federationTrustSourceStatus(
  row: FederationTrustSourceRow,
  lastCompletedJob: FederationRefreshJobRow | null,
  entityCount: number
): FederationTrustSourceStatus {
  const payload = row.protocol_payload_json ? parseJsonObject(row.protocol_payload_json, {}) : {};
  const polling =
    payload.polling && typeof payload.polling === 'object' && !Array.isArray(payload.polling)
      ? (payload.polling as Record<string, unknown>)
      : {};
  const numberOrNull = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const stringOrNull = (value: unknown) => (typeof value === 'string' ? value : null);
  const sourceState = SAML_METADATA_SOURCE_STATES.has(
    polling.sourceState as SAMLMetadataSourceState
  )
    ? (polling.sourceState as SAMLMetadataSourceState)
    : 'unknown';
  const lastJob = lastCompletedJob ? mapFederationRefreshJobRow(lastCompletedJob) : null;
  return {
    sourceState,
    lastAttemptAt: numberOrNull(polling.lastAttemptAt),
    lastSuccessAt: numberOrNull(polling.lastSuccessAt),
    nextRefreshAt: numberOrNull(polling.nextRefreshAt),
    consecutiveFailures: numberOrNull(polling.consecutiveFailures) ?? 0,
    lastErrorCode: stringOrNull(polling.lastErrorCode),
    acceptedValidUntil: stringOrNull(polling.acceptedValidUntil),
    activeMetadataDocumentId: row.active_metadata_document_id ?? null,
    entityCount,
    excludedCount: parseFederationExceptions(payload).excludedEntityIds.length,
    idpSelection: parseFederationIdPSelection(payload),
    lastVerification:
      lastJob?.verificationStatus !== null && lastJob?.verificationStatus !== undefined
        ? { status: lastJob.verificationStatus, at: lastJob.finishedAt }
        : null,
  };
}

function mapFederationRefreshJobRow(row: FederationRefreshJobRow): FederationRefreshHistoryItem {
  const cursor = row.cursor_json ? parseJsonObject(row.cursor_json, {}) : {};
  const status: FederationRefreshHistoryItem['status'] =
    row.status === 'completed' || row.status === 'failed' ? row.status : 'running';
  const verification = cursor.verificationStatus;
  return {
    jobId: row.id,
    trigger: row.refresh_mode === 'automatic' ? 'automatic' : 'manual',
    status,
    startedAt: row.created_at,
    finishedAt: status === 'running' ? null : row.updated_at,
    changed:
      typeof cursor.changed === 'boolean'
        ? cursor.changed
        : cursor.notModified === true
          ? false
          : null,
    entityCount:
      typeof cursor.entityCount === 'number' && Number.isFinite(cursor.entityCount)
        ? cursor.entityCount
        : null,
    entityCountDelta: null,
    verificationStatus: SAML_METADATA_VERIFICATION_STATUSES.has(
      verification as SAMLMetadataVerificationStatus
    )
      ? (verification as SAMLMetadataVerificationStatus)
      : null,
    errorCode: typeof cursor.errorCode === 'string' ? cursor.errorCode : null,
    documentId: typeof cursor.documentId === 'string' ? cursor.documentId : null,
  };
}

function normalizeFederationEntityRole(value: string): 'saml_idp' | 'saml_sp' | 'ambiguous' {
  return value === 'saml_idp' || value === 'saml_sp' ? value : 'ambiguous';
}

function encodeFederationEntityCursor(cursor: { sortKey: string; entityId: string }): string {
  return btoa(unescape(encodeURIComponent(JSON.stringify([cursor.sortKey, cursor.entityId]))));
}

function normalizeFederationEntityKeywords(value: string[] | undefined): string[] {
  const keywords = [...new Set((value ?? []).map((keyword) => keyword.trim()).filter(Boolean))];
  if (
    keywords.length > FEDERATION_ENTITY_KEYWORDS_MAX ||
    keywords.some((keyword) => keyword.length > FEDERATION_ENTITY_KEYWORD_MAX_LENGTH)
  ) {
    throw badRequest('keyword is invalid');
  }
  return keywords;
}

function decodeFederationEntityCursor(
  value: string | undefined
): { sortKey: string; entityId: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(escape(atob(value)))) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    ) {
      return { sortKey: parsed[0], entityId: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw badRequest('cursor is invalid');
}

export class IdentityMappingControlPlaneRepository {
  constructor(
    private readonly adapter: DatabaseAdapter,
    private readonly now: () => number = () => Date.now(),
    private readonly coreAdapter?: DatabaseAdapter,
    private readonly accountSuspensionSignals?: AccountSuspensionSignalService,
    private readonly logEnvironment?: Env,
    private readonly corePublicationSource?:
      | CoreLogPublicationSource
      | (() => CoreLogPublicationSource),
    private readonly adminAuth: AdminAuthContext | null = null,
    private readonly membershipAccounts?: MembershipAccountResolver
  ) {}

  private requireLogEnvironment(): Env {
    if (!this.logEnvironment) throw new Error('identity_mapping_log_environment_required');
    return this.logEnvironment;
  }
  private requireCore(): DatabaseAdapter {
    if (!this.coreAdapter) throw new Error('identity_mapping_tenant_metadata_required');
    return this.coreAdapter;
  }
  private prepareCoreEvent(tenantId: string, input: Omit<LogIcebergRowWrite, 'tenantId'>) {
    const source =
      typeof this.corePublicationSource === 'function'
        ? this.corePublicationSource()
        : this.corePublicationSource;
    if (!source || source.tenantId !== tenantId)
      throw new Error('identity_mapping_log_source_required');
    return prepareCoreLogPublication(this.requireLogEnvironment(), this.requireCore(), {
      ...input,
      tenantId,
      source,
    });
  }
  private async finishCoreEvent(
    prepared: Awaited<ReturnType<IdentityMappingControlPlaneRepository['prepareCoreEvent']>>
  ) {
    if (!(await this.coreEventCommitted(prepared)))
      throw conflict('business state changed before log publication');
    await prepared.dispatch();
  }
  /**
   * Whether the guarded batch of the event committed, from its publication row, read twice at
   * most: `unknown` when neither read answered (the batch may have committed).
   */
  private async coreEventState(
    prepared: Awaited<ReturnType<IdentityMappingControlPlaneRepository['prepareCoreEvent']>>
  ): Promise<CoreCommitState> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return (await this.coreEventCommitted(prepared)) ? 'committed' : 'not_committed';
      } catch {
        // Read once more below.
      }
    }
    return 'unknown';
  }
  /** Whether the guarded batch of the event committed (its publication row says so). */
  private async coreEventCommitted(
    prepared: Awaited<ReturnType<IdentityMappingControlPlaneRepository['prepareCoreEvent']>>
  ) {
    const state = await this.requireCore().queryOne<{ state: string | null }>(
      'SELECT iceberg_state AS state FROM core_audit_events WHERE id=?',
      [prepared.publicationId],
      { consistencyClass: 'primary_required' }
    );
    return !!state?.state && ['committed', 'published'].includes(state.state);
  }
  private corePlan(): { statements: PreparedStatement[]; executor: SqlQueryExecutor } {
    const statements: PreparedStatement[] = [];
    return {
      statements,
      executor: {
        query: <T>(sql: string, params?: unknown[]) =>
          this.requireCore().query<T>(sql, params, { consistencyClass: 'primary_required' }),
        queryOne: <T>(sql: string, params?: unknown[]) =>
          this.requireCore().queryOne<T>(sql, params, { consistencyClass: 'primary_required' }),
        execute: async (sql, params) => {
          statements.push({ sql, params });
        },
      },
    };
  }
  /** Only the fixed INSERT VALUES / UPDATE statements constructed by this repository enter here. */
  private guardCoreMutation(
    statement: PreparedStatement,
    guard: LogIcebergSqlGuard
  ): PreparedStatement {
    let sql: string;
    if (/^\s*UPDATE\b/iu.test(statement.sql) && /\bWHERE\b/iu.test(statement.sql))
      sql = `${statement.sql} AND (${guard.where})`;
    else if (
      /^\s*INSERT\b/iu.test(statement.sql) &&
      /\bVALUES\s*\([^()]*\)\s*$/iu.test(statement.sql)
    )
      sql = statement.sql.replace(
        /\bVALUES\s*\(([^()]*)\)\s*$/iu,
        `SELECT $1 WHERE (${guard.where})`
      );
    else throw new Error('identity_mapping_core_mutation_unsupported');
    return { sql, params: [...(statement.params ?? []), ...guard.params] };
  }

  async listSchemaReadiness() {
    let schemaRows: Array<{ name: string }>;
    try {
      schemaRows = await this.adapter.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'index')"
      );
    } catch {
      schemaRows = await this.adapter.query<{ name: string }>(
        `SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema()
         UNION
         SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema()`
      );
    }
    const schemaObjects = new Set(schemaRows.map((row) => row.name));
    const readiness = SCHEMA_READINESS_INVENTORY.map((item) => {
      const schemaPresent = item.schemaObject ? schemaObjects.has(item.schemaObject) : null;
      const gateState = resolveSchemaReadinessGateState(item, schemaPresent);
      return {
        ...item,
        schemaPresent,
        gateState,
      };
    });

    return {
      rows: readiness,
      summary: {
        total: readiness.length,
        pass: readiness.filter((item) => item.gateState === 'pass').length,
        attention: readiness.filter((item) => item.gateState === 'attention').length,
        blocked: readiness.filter((item) => item.gateState === 'blocked').length,
        deferred: readiness.filter((item) => item.gateState === 'deferred').length,
      },
    };
  }

  async createCatalog(tenantId: string, input: CreateCatalogRequest) {
    validateRequiredString(input.catalogKey, 'catalogKey');
    validateRequiredString(input.displayName, 'displayName');
    validateRequiredString(input.versionLabel, 'versionLabel');
    if (!Array.isArray(input.entries) || input.entries.length === 0) {
      throw badRequest('entries must contain at least one catalog entry');
    }
    for (const entry of input.entries) {
      if (
        entry.targetType === 'destination-only' &&
        isProtectedIdentityMappingDestinationClaim(entry.namespace, entry.path)
      ) {
        throw badRequest(`${entry.namespace}:${entry.path} is reserved by the protocol envelope`);
      }
    }

    const catalogId = createId('catalog');
    const versionId = createId('catalog_version');
    const bundleHash = await hashStableJson({
      catalogKey: input.catalogKey,
      versionLabel: input.versionLabel,
      entries: input.entries,
    });
    const catalogBundle = {
      identity: {
        id: catalogId,
        version: input.versionLabel,
        contentHash: bundleHash,
        compatibilityRange: input.compatibilityRange ?? '*',
      },
      entries: input.entries,
    };
    const validation = validateCatalogBundle(catalogBundle);
    if (validation.status === 'failed') {
      throw badRequest('catalog bundle is invalid');
    }
    validateCustomEntries(input.entries, input.customEntries ?? []);
    if (tenantId === PLATFORM_MAPPING_TENANT_ID) {
      // A platform catalog is read by every tenant's mappings, so it holds no field that is one
      // tenant's own.
      if ((input.customEntries ?? []).length > 0) {
        throw badRequest('platform catalog cannot hold custom entries');
      }
      if (input.entries.some((entry) => (entry.targetType as string | undefined) === 'custom')) {
        throw badRequest('platform catalog cannot hold custom fields');
      }
    }

    const now = this.now();
    const storedEntries: StoredCatalogEntry[] = input.entries.map((entry) => ({
      id: createId('catalog_entry'),
      stable_field_id: entry.id,
      namespace: entry.namespace,
      path: entry.path,
      target_taxonomy: entry.targetType ?? 'canonical',
      value_type: entry.valueType,
      cardinality: entry.cardinality,
      classification: entry.classification,
      aliases_json: stableJson(entry.aliases ?? []),
      validation_json: stableJson(catalogEntryValidation(entry)),
      ui_group_key: entry.uiGroupKey ?? null,
      ui_group_label: entry.uiGroupLabel ?? null,
      ui_group_order: entry.uiGroupOrder ?? 0,
      ui_field_order: entry.uiFieldOrder ?? 0,
      examples_json: entry.examples ? stableJson(entry.examples) : null,
      note: (entry as FieldCatalogEntry & { note?: string }).note ?? null,
      created_at: now,
      updated_at: now,
    }));

    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO schema_catalogs (
          id, tenant_id, catalog_kind, catalog_key, display_name, lifecycle_state, created_at, updated_at
        ) VALUES (?, ?, 'field_catalog', ?, ?, ?, ?, ?)`,
        [catalogId, tenantId, input.catalogKey, input.displayName, 'draft', now, now]
      );
      await tx.execute(
        `INSERT INTO schema_catalog_versions (
          id, tenant_id, version_kind, catalog_id, version_label, bundle_hash, compatibility_range,
          entries_json, lifecycle_state, created_at, updated_at
        ) VALUES (?, ?, 'catalog_version', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          versionId,
          tenantId,
          catalogId,
          input.versionLabel,
          bundleHash,
          input.compatibilityRange ?? null,
          stableJson(storedEntries),
          'draft',
          now,
          now,
        ]
      );

      for (const customEntry of input.customEntries ?? []) {
        await tx.execute(
          `INSERT INTO schema_catalog_versions (
            id, tenant_id, version_kind, catalog_entry_id, field_key, display_name, value_type,
            classification, lifecycle_state, created_at, updated_at
          ) VALUES (?, ?, 'custom_field', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            createId('custom_catalog_entry'),
            tenantId,
            customEntry.catalogEntryId ?? null,
            customEntry.customKey,
            customEntry.displayName,
            customEntry.valueType,
            customEntry.classification ?? 'internal',
            'active',
            now,
            now,
          ]
        );
      }
    });

    return {
      id: catalogId,
      tenantId,
      catalogKey: input.catalogKey,
      displayName: input.displayName,
      lifecycleState: 'draft',
      activeVersion: {
        id: versionId,
        versionLabel: input.versionLabel,
        bundleHash,
        compatibilityRange: input.compatibilityRange ?? null,
      },
    };
  }

  async listCatalogs(tenantId: string) {
    const rows = await this.adapter.query<FieldCatalogListRow & { entries_json?: string | null }>(
      `SELECT
          c.id,
          c.tenant_id,
          c.catalog_key,
          c.display_name,
          c.lifecycle_state,
          v.id AS version_id,
          v.version_label,
          v.bundle_hash,
          v.entries_json
         FROM schema_catalogs c
         LEFT JOIN schema_catalog_versions v
           ON v.catalog_id = c.id AND v.version_kind = 'catalog_version'
        WHERE c.tenant_id = ? AND c.catalog_kind = 'field_catalog'
        ORDER BY c.updated_at DESC`,
      [tenantId]
    );
    const catalogs = new Map<string, FieldCatalogSummary>();

    for (const row of rows) {
      const catalog = catalogs.get(row.id) ?? {
        id: row.id,
        tenantId: row.tenant_id,
        catalogKey: row.catalog_key,
        displayName: row.display_name ?? row.catalog_key,
        lifecycleState: row.lifecycle_state,
        versionId: row.version_id,
        versionLabel: row.version_label,
        bundleHash: row.bundle_hash,
        entries: [],
      };
      if (row.entries_json) {
        const storedEntries = [...parseStoredJsonArray<StoredCatalogEntry>(row.entries_json)].sort(
          (a, b) =>
            (a.ui_group_order ?? 0) - (b.ui_group_order ?? 0) ||
            (a.ui_field_order ?? 0) - (b.ui_field_order ?? 0) ||
            String(a.stable_field_id ?? '').localeCompare(String(b.stable_field_id ?? ''))
        );
        for (const entry of storedEntries) {
          if (!entry.id || !entry.stable_field_id || !entry.namespace || !entry.path) continue;
          const validation = parseJsonObject(entry.validation_json ?? '{}', {});
          catalog.entries.push({
            id: entry.id,
            stableFieldId: entry.stable_field_id,
            namespace: entry.namespace,
            path: entry.path,
            targetTaxonomy: entry.target_taxonomy ?? 'canonical',
            valueType: entry.value_type ?? 'string',
            cardinality: entry.cardinality ?? 'single',
            classification: entry.classification ?? 'internal',
            aliases: parseCatalogAliases(entry.aliases_json),
            uiGroupKey: entry.ui_group_key ?? null,
            uiGroupLabel: entry.ui_group_label ?? null,
            uiGroupOrder: entry.ui_group_order ?? 0,
            uiFieldOrder: entry.ui_field_order ?? 0,
            examples: parseJsonUnknownArray(entry.examples_json ?? null),
            note: entry.note ?? null,
            allowedValues: parseStringArray(validation.allowedValues),
            valueMultiplicity:
              validation.valueMultiplicity === 'single' || validation.valueMultiplicity === 'multi'
                ? validation.valueMultiplicity
                : null,
            nullable: typeof validation.nullable === 'boolean' ? validation.nullable : null,
            required: typeof validation.required === 'boolean' ? validation.required : null,
          });
        }
      } else if (row.entry_id && row.stable_field_id && row.namespace && row.path) {
        const validation = parseJsonObject(row.validation_json ?? '{}', {});
        catalog.entries.push({
          id: row.entry_id,
          stableFieldId: row.stable_field_id,
          namespace: row.namespace,
          path: row.path,
          targetTaxonomy: row.target_taxonomy ?? 'canonical',
          valueType: row.value_type ?? 'string',
          cardinality: row.cardinality ?? 'single',
          classification: row.classification ?? 'internal',
          aliases: parseCatalogAliases(row.aliases_json),
          uiGroupKey: row.ui_group_key,
          uiGroupLabel: row.ui_group_label,
          uiGroupOrder: row.ui_group_order ?? 0,
          uiFieldOrder: row.ui_field_order ?? 0,
          examples: parseJsonUnknownArray(row.examples_json),
          note: row.note,
          allowedValues: parseStringArray(validation.allowedValues),
          valueMultiplicity:
            validation.valueMultiplicity === 'single' || validation.valueMultiplicity === 'multi'
              ? validation.valueMultiplicity
              : null,
          nullable: typeof validation.nullable === 'boolean' ? validation.nullable : null,
          required: typeof validation.required === 'boolean' ? validation.required : null,
        });
      }
      catalogs.set(row.id, catalog);
    }

    const storedCatalogs = Array.from(catalogs.values());
    const configuredCanonicalCatalog = await this.loadConfiguredCanonicalCatalog(tenantId);
    if (!configuredCanonicalCatalog) {
      return storedCatalogs;
    }

    return [
      configuredCanonicalCatalog,
      ...storedCatalogs.filter(
        (catalog) =>
          catalog.id !== DEFAULT_CANONICAL_CATALOG_ID &&
          catalog.catalogKey !== DEFAULT_CANONICAL_CATALOG_KEY
      ),
    ];
  }

  private async loadConfiguredCanonicalCatalog(
    tenantId: string
  ): Promise<FieldCatalogSummary | null> {
    // The platform has no custom fields of its own to derive a catalog from.
    if (tenantId === PLATFORM_MAPPING_TENANT_ID) return null;
    let rows: CustomClaimSchemaCatalogRow[];
    try {
      rows = await this.requireCore().query<CustomClaimSchemaCatalogRow>(
        `SELECT
            id,
            field_key,
            active_field_key,
            display_label,
            field_type,
            cardinality,
            is_pii,
            is_required,
            validation_rules,
            description,
            display_order,
            ui_group_key,
            ui_group_label,
            ui_group_order,
            ui_field_order,
            examples_json,
            schema_version
           FROM custom_claim_schemas
          WHERE tenant_id = ?
            AND is_active = 1
            AND operation_status = 'active'
          ORDER BY ui_group_order ASC, ui_field_order ASC, display_order ASC, field_key ASC`,
        [tenantId]
      );
    } catch {
      return null;
    }

    const entries = rows.flatMap((row) => customClaimSchemaToCatalogEntry(row));
    if (entries.length === 0) {
      return null;
    }

    const schemaVersion = rows.reduce(
      (max, row) =>
        typeof row.schema_version === 'number' && Number.isFinite(row.schema_version)
          ? Math.max(max, row.schema_version)
          : max,
      1
    );

    return {
      id: DEFAULT_CANONICAL_CATALOG_ID,
      tenantId,
      catalogKey: DEFAULT_CANONICAL_CATALOG_KEY,
      displayName: DEFAULT_CANONICAL_CATALOG_DISPLAY_NAME,
      lifecycleState: 'active',
      versionId: `${DEFAULT_CANONICAL_CATALOG_ID}_schema_v${schemaVersion}`,
      versionLabel: `v${schemaVersion}`,
      bundleHash: null,
      entries,
    };
  }

  async createProtocolSchema(tenantId: string, input: CreateProtocolSchemaRequest) {
    validateRequiredString(input.protocol, 'protocol');
    validateRequiredString(input.schemaKey, 'schemaKey');
    if (!isRecord(input.schema)) {
      throw badRequest('schema must be an object');
    }
    assertProfileSchemaBudget(input.schema, 'protocolSchema.schema');
    assertProfileFieldConstraints(input.schema, 'protocolSchema.schema');
    const now = this.now();
    const id = createId('protocol_schema');
    await this.adapter.execute(
      `INSERT INTO schema_catalogs (
        id, tenant_id, catalog_kind, protocol, catalog_key, schema_version, schema_json,
        lifecycle_state, created_at, updated_at
      ) VALUES (?, ?, 'protocol_schema', ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        input.protocol,
        input.schemaKey,
        input.schemaVersion ?? null,
        stableJson(input.schema),
        'active',
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      protocol: input.protocol,
      schemaKey: input.schemaKey,
      schemaVersion: input.schemaVersion ?? null,
      lifecycleState: 'active',
    };
  }

  async listProtocolSchemas(tenantId: string) {
    const rows = await this.adapter.query<ProtocolSchemaCatalogRow>(
      `SELECT * FROM schema_catalogs
        WHERE tenant_id = ? AND catalog_kind = 'protocol_schema'
        ORDER BY protocol ASC, catalog_key ASC, updated_at DESC`,
      [tenantId]
    );
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      protocol: row.protocol,
      schemaKey: row.catalog_key ?? row.schema_key ?? '',
      schemaVersion: row.schema_version,
      schema: JSON.parse(row.schema_json) as Record<string, unknown>,
      lifecycleState: row.lifecycle_state,
    }));
  }

  async importExternalSchema(tenantId: string, input: ImportExternalSchemaRequest) {
    validateRequiredString(input.sourceType, 'sourceType');
    validateRequiredString(input.sourceId, 'sourceId');
    validateRequiredString(input.schemaKey, 'schemaKey');
    if (!isRecord(input.schema)) {
      throw badRequest('schema must be an object');
    }
    assertProfileSchemaBudget(input.schema, 'externalSchema.schema');
    assertProfileFieldConstraints(input.schema, 'externalSchema.schema');
    const now = this.now();
    const id = createId('external_schema');
    await this.adapter.execute(
      `INSERT INTO schema_catalogs (
        id, tenant_id, catalog_kind, source_type, source_id, catalog_key, schema_json,
        imported_at, lifecycle_state, created_at, updated_at
      ) VALUES (?, ?, 'external_schema', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        input.sourceType,
        input.sourceId,
        input.schemaKey,
        stableJson(input.schema),
        now,
        'active',
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      schemaKey: input.schemaKey,
      lifecycleState: 'active',
      importedAt: now,
    };
  }

  async listExternalSchemas(tenantId: string) {
    const rows = await this.adapter.query<ExternalSchemaCatalogRow>(
      `SELECT * FROM schema_catalogs
        WHERE tenant_id = ? AND catalog_kind = 'external_schema'
        ORDER BY imported_at DESC`,
      [tenantId]
    );
    return [
      {
        id: DIRECTORY_FACTS_EXTERNAL_SCHEMA_ID,
        tenantId,
        sourceType: 'directory',
        sourceId: 'wordwarden',
        sourceKey: 'directory-facts',
        displayName: 'Directory Facts',
        schemaKey: 'directory-facts',
        schema: DIRECTORY_FACTS_SCHEMA,
        lifecycleState: 'active',
        importedAt: 0,
      },
      ...rows.map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        sourceType: row.source_type,
        sourceId: row.source_id,
        schemaKey: row.catalog_key ?? row.schema_key ?? '',
        schema: JSON.parse(row.schema_json) as Record<string, unknown>,
        lifecycleState: row.lifecycle_state,
        importedAt: row.imported_at,
      })),
    ];
  }

  async parseCsvSourceProfile(tenantId: string, input: ParseCsvSourceProfileRequest) {
    validateRequiredString(input.contentBase64, 'contentBase64');
    assertCsvSourceProfilePayloadBudget(input.contentBase64);
    const now = this.now();
    const encoding = normalizeCsvEncoding(input.encoding);
    assertNoSensitiveMetadata(input.sourceMetadata, 'sourceProfile.parse.sourceMetadata');
    const content = decodeBase64Text(input.contentBase64, encoding);
    const schema = parseCsvSourceProfile(content, normalizeCsvParserOptions(input.parserOptions));
    const schemaHash = await hashStableJson(schema);
    const draftId = createId('source_profile_parse_draft');
    const warningSummary = schema.summary;
    const parserOptions = schema.parser;
    const sourceMetadata = {
      ...(isRecord(input.sourceMetadata) ? input.sourceMetadata : {}),
      encoding,
      rawContentPersisted: false,
    };

    await this.adapter.execute(
      `INSERT INTO mapping_profile_versions (
        id, tenant_id, version_kind, source_type, schema_hash, schema_json,
        details_json, expires_at, created_at, updated_at
      ) VALUES (?, ?, 'source_parse_draft', ?, ?, ?, ?, ?, ?, ?)`,
      [
        draftId,
        tenantId,
        'csv',
        schemaHash,
        stableJson(schema),
        stableJson({
          parser_options: parserOptions,
          warning_summary: warningSummary,
          source_metadata: sourceMetadata,
        }),
        now + 60 * 60 * 1000,
        now,
        now,
      ]
    );

    return {
      parseDraftId: draftId,
      tenantId,
      sourceType: 'csv',
      schemaHash,
      schema,
      parserOptions,
      warningSummary,
      expiresAt: now + 60 * 60 * 1000,
    };
  }

  async createSourceProfile(tenantId: string, input: CreateSourceProfileRequest) {
    validateRequiredString(input.sourceType, 'sourceType');
    validateRequiredString(input.profileKey, 'profileKey');
    validateRequiredString(input.displayName, 'displayName');
    if (!SOURCE_PROFILE_TYPES.has(input.sourceType)) {
      throw badRequest('sourceType must be csv, scim, saml, or directory');
    }
    const duplicate = await this.adapter.queryOne<{ id: string }>(
      `SELECT id
         FROM mapping_profiles
        WHERE tenant_id = ?
          AND profile_kind = 'source'
          AND profile_key = ?`,
      [tenantId, input.profileKey]
    );
    if (duplicate) {
      throw conflict('source profile key already exists');
    }
    const now = this.now();
    const draft = input.parseDraftId
      ? await this.getSourceProfileParseDraft(tenantId, input.parseDraftId, now)
      : null;
    const schema = isRecord(input.schema)
      ? input.schema
      : draft
        ? (JSON.parse(draft.schema_json) as Record<string, unknown>)
        : null;
    if (!schema) {
      throw badRequest('schema or parseDraftId is required');
    }
    assertProfileSchemaBudget(schema, 'sourceProfile.schema');
    assertProfileFieldConstraints(schema, 'sourceProfile.schema');
    assertNoSourceProfileRawSamples(schema, 'sourceProfile.schema');
    assertNoSensitiveMetadata(input.sourceMetadata, 'sourceProfile.sourceMetadata');
    const profileId = createId('source_profile');
    const versionId = createId('source_profile_version');
    const schemaHash = await hashStableJson(schema);
    const parserOptions = isRecord(input.parserOptions)
      ? input.parserOptions
      : draft?.parser_options_json
        ? (JSON.parse(draft.parser_options_json) as Record<string, unknown>)
        : {};
    const warningSummary = normalizeWarningSummary(
      input.warningSummary,
      draft?.warning_summary_json ?? null
    );
    const sourceMetadata = {
      ...(draft?.source_metadata_json
        ? (JSON.parse(draft.source_metadata_json) as Record<string, unknown>)
        : {}),
      ...(isRecord(input.sourceMetadata) ? input.sourceMetadata : {}),
      parseDraftId: input.parseDraftId ?? null,
      rawContentPersisted: false,
    };

    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO mapping_profiles (
          id, tenant_id, profile_kind, profile_type, profile_key, display_name, lifecycle_state,
          active_version_id, created_at, updated_at
        ) VALUES (?, ?, 'source', ?, ?, ?, ?, ?, ?, ?)`,
        [
          profileId,
          tenantId,
          input.sourceType,
          input.profileKey,
          input.displayName,
          'draft',
          null,
          now,
          now,
        ]
      );
      await tx.execute(
        `INSERT INTO mapping_profile_versions (
          id, tenant_id, version_kind, profile_id, version_label, lifecycle_state, schema_hash,
          schema_json, details_json, created_at, updated_at
        ) VALUES (?, ?, 'source_version', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          versionId,
          tenantId,
          profileId,
          input.versionLabel ?? 'v1',
          'draft',
          schemaHash,
          stableJson(schema),
          stableJson({
            parser_options: parserOptions,
            warning_summary: warningSummary,
            source_metadata: sourceMetadata,
          }),
          now,
          now,
        ]
      );
    });

    return {
      id: profileId,
      tenantId,
      sourceType: input.sourceType,
      profileKey: input.profileKey,
      displayName: input.displayName,
      lifecycleState: 'draft',
      version: {
        id: versionId,
        versionLabel: input.versionLabel ?? 'v1',
        lifecycleState: 'draft',
        schemaHash,
        schema,
        warningSummary,
      },
    };
  }

  async listSourceProfiles(tenantId: string) {
    const rows = await this.adapter.query<SourceProfileRow>(
      `SELECT p.*,
              v.id AS version_id,
              v.version_label,
              v.lifecycle_state AS version_lifecycle_state,
              v.schema_hash,
              v.schema_json,
              v.details_json
         FROM mapping_profiles p
         LEFT JOIN mapping_profile_versions v
           ON v.version_kind = 'source_version'
          AND v.id = COALESCE(
            (
              SELECT latest.id
                FROM mapping_profile_versions latest
               WHERE latest.tenant_id = p.tenant_id
                 AND latest.version_kind = 'source_version'
                 AND latest.profile_id = p.id
               ORDER BY latest.updated_at DESC, latest.created_at DESC, latest.id DESC
               LIMIT 1
            ),
            p.active_version_id
          )
        WHERE p.tenant_id = ? AND p.profile_kind = 'source'
        ORDER BY p.updated_at DESC`,
      [tenantId]
    );
    return rows.map((row) => {
      const details = row.details_json ? parseJsonObject(row.details_json, {}) : {};
      const warningSummary = isRecord(details.warning_summary)
        ? details.warning_summary
        : row.warning_summary_json
          ? (JSON.parse(row.warning_summary_json) as Record<string, unknown>)
          : {};
      return {
        id: row.id,
        tenantId: row.tenant_id,
        sourceType: row.profile_type ?? row.source_type ?? '',
        profileKey: row.profile_key,
        displayName: row.display_name,
        lifecycleState: row.lifecycle_state,
        activeVersionId: row.active_version_id,
        version: row.version_id
          ? {
              id: row.version_id,
              versionLabel: row.version_label,
              lifecycleState: row.version_lifecycle_state,
              schemaHash: row.schema_hash,
              schema: row.schema_json
                ? (JSON.parse(row.schema_json) as Record<string, unknown>)
                : {},
              warningSummary,
            }
          : null,
      };
    });
  }

  async updateSourceProfile(
    tenantId: string,
    profileId: string,
    input: UpdateSourceProfileRequest
  ) {
    validateRequiredString(profileId, 'profileId');
    const existing = await this.adapter.queryOne<{
      id: string;
      profile_type?: string;
      source_type?: string;
      profile_key: string;
      display_name: string;
      lifecycle_state: string;
      active_version_id: string | null;
    }>(
      `SELECT id, profile_type AS source_type, profile_key, display_name, lifecycle_state, active_version_id
         FROM mapping_profiles
        WHERE tenant_id = ? AND profile_kind = 'source' AND id = ?`,
      [tenantId, profileId]
    );
    if (!existing) {
      throw notFound('source profile not found');
    }
    const existingSourceType = existing.source_type ?? existing.profile_type ?? '';
    // An active profile keeps serving its active version until the edit is reviewed and activated.
    const keepsActiveVersion =
      existing.lifecycle_state === 'active' && existing.active_version_id !== null;
    const sourceType =
      input.sourceType ?? (existingSourceType as CreateSourceProfileRequest['sourceType']);
    if (!SOURCE_PROFILE_TYPES.has(sourceType)) {
      throw badRequest('sourceType must be csv, scim, saml, or directory');
    }
    const profileKey = input.profileKey ?? existing.profile_key;
    const displayName = input.displayName ?? existing.display_name;
    validateRequiredString(profileKey, 'profileKey');
    validateRequiredString(displayName, 'displayName');
    if (
      keepsActiveVersion &&
      (sourceType !== existingSourceType || profileKey !== existing.profile_key)
    ) {
      throw conflict('source type and profile key cannot be changed while the profile is active');
    }
    const duplicate = await this.adapter.queryOne<{ id: string }>(
      `SELECT id
         FROM mapping_profiles
        WHERE tenant_id = ?
          AND profile_kind = 'source'
          AND profile_key = ?
          AND id <> ?`,
      [tenantId, profileKey, profileId]
    );
    if (duplicate) {
      throw conflict('source profile key already exists');
    }

    const now = this.now();
    const draft = input.parseDraftId
      ? await this.getSourceProfileParseDraft(tenantId, input.parseDraftId, now)
      : null;
    const schema = isRecord(input.schema)
      ? input.schema
      : draft
        ? (JSON.parse(draft.schema_json) as Record<string, unknown>)
        : null;
    if (!schema) {
      throw badRequest('schema or parseDraftId is required');
    }
    assertProfileSchemaBudget(schema, 'sourceProfile.schema');
    assertProfileFieldConstraints(schema, 'sourceProfile.schema');
    assertNoSourceProfileRawSamples(schema, 'sourceProfile.schema');
    assertNoSensitiveMetadata(input.sourceMetadata, 'sourceProfile.sourceMetadata');
    const versionId = createId('source_profile_version');
    const schemaHash = await hashStableJson(schema);
    const parserOptions = isRecord(input.parserOptions)
      ? input.parserOptions
      : draft?.parser_options_json
        ? (JSON.parse(draft.parser_options_json) as Record<string, unknown>)
        : {};
    const warningSummary = normalizeWarningSummary(
      input.warningSummary,
      draft?.warning_summary_json ?? null
    );
    const sourceMetadata = {
      ...(draft?.source_metadata_json
        ? (JSON.parse(draft.source_metadata_json) as Record<string, unknown>)
        : {}),
      ...(isRecord(input.sourceMetadata) ? input.sourceMetadata : {}),
      parseDraftId: input.parseDraftId ?? null,
      rawContentPersisted: false,
    };
    const versionLabel =
      input.versionLabel ??
      (await this.nextProfileVersionLabel('source_version', tenantId, profileId, versionId));

    await this.adapter.transaction(async (tx) => {
      const updatedRow = await tx.execute(
        `UPDATE mapping_profiles
            SET profile_type = ?, profile_key = ?, display_name = ?, lifecycle_state = ?, updated_at = ?
          WHERE tenant_id = ? AND profile_kind = 'source' AND id = ?
            AND lifecycle_state = ? AND COALESCE(active_version_id, '') = ?`,
        [
          sourceType,
          profileKey,
          displayName,
          keepsActiveVersion ? existing.lifecycle_state : 'draft',
          now,
          tenantId,
          profileId,
          existing.lifecycle_state,
          existing.active_version_id ?? '',
        ]
      );
      if (updatedRow.rowsAffected === 0) {
        throw conflict('source profile changed while it was being edited; retry');
      }
      await tx.execute(
        `INSERT INTO mapping_profile_versions (
          id, tenant_id, version_kind, profile_id, version_label, lifecycle_state, schema_hash,
          schema_json, details_json, created_at, updated_at
        ) VALUES (?, ?, 'source_version', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          versionId,
          tenantId,
          profileId,
          versionLabel,
          'draft',
          schemaHash,
          stableJson(schema),
          stableJson({
            parser_options: parserOptions,
            warning_summary: warningSummary,
            source_metadata: sourceMetadata,
          }),
          now,
          now,
        ]
      );
    });

    return {
      id: profileId,
      tenantId,
      sourceType,
      profileKey,
      displayName,
      lifecycleState: keepsActiveVersion ? existing.lifecycle_state : 'draft',
      activeVersionId: keepsActiveVersion ? existing.active_version_id : null,
      version: {
        id: versionId,
        versionLabel,
        lifecycleState: 'draft',
        schemaHash,
        schema,
        warningSummary,
      },
    };
  }

  async reviewSourceProfileVersion(tenantId: string, profileId: string, versionId: string) {
    const row = await this.adapter.queryOne<{
      details_json?: string | null;
      warning_summary_json?: string | null;
      lifecycle_state: string;
    }>(
      `SELECT details_json, lifecycle_state
         FROM mapping_profile_versions
        WHERE tenant_id = ? AND version_kind = 'source_version' AND profile_id = ? AND id = ?`,
      [tenantId, profileId, versionId]
    );
    if (!row) {
      throw notFound('source profile version not found');
    }
    if (!SOURCE_PROFILE_VERSION_STATES.has(row.lifecycle_state)) {
      throw badRequest('source profile version lifecycle state is invalid');
    }
    if (row.lifecycle_state === 'active') {
      throw conflict('an active source profile version cannot be reviewed again');
    }
    const details = row.details_json ? parseJsonObject(row.details_json, {}) : {};
    const warningSummary = isRecord(details.warning_summary)
      ? details.warning_summary
      : row.warning_summary_json
        ? (JSON.parse(row.warning_summary_json) as Record<string, unknown>)
        : {};
    const blockingCount = getNumberProperty(warningSummary, 'blockingWarningCount');
    const confirmedCount = getNumberProperty(warningSummary, 'confirmedBlockingWarningCount');
    if (blockingCount > confirmedCount) {
      throw badRequest('PII and regulated candidates must be confirmed before review');
    }
    const now = this.now();
    const reviewed = await this.adapter.execute(
      `UPDATE mapping_profile_versions
          SET lifecycle_state = ?, reviewed_at = ?, updated_at = ?
        WHERE tenant_id = ? AND version_kind = 'source_version'
          AND profile_id = ? AND id = ? AND lifecycle_state <> 'active'`,
      ['reviewed', now, now, tenantId, profileId, versionId]
    );
    if (reviewed.rowsAffected === 0) {
      throw conflict('an active source profile version cannot be reviewed again');
    }
    return { id: versionId, lifecycleState: 'reviewed', reviewedAt: now };
  }

  async activateSourceProfileVersion(tenantId: string, profileId: string, versionId: string) {
    const row = await this.adapter.queryOne<{ lifecycle_state: string }>(
      `SELECT lifecycle_state
         FROM mapping_profile_versions
        WHERE tenant_id = ? AND version_kind = 'source_version' AND profile_id = ? AND id = ?`,
      [tenantId, profileId, versionId]
    );
    if (!row) {
      throw notFound('source profile version not found');
    }
    if (row.lifecycle_state !== 'reviewed' && row.lifecycle_state !== 'active') {
      throw badRequest('source profile version must be reviewed before activation');
    }
    const now = this.now();
    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        `UPDATE mapping_profile_versions
            SET lifecycle_state = ?, updated_at = ?
          WHERE tenant_id = ? AND version_kind = 'source_version'
            AND profile_id = ? AND lifecycle_state = ?`,
        ['reviewed', now, tenantId, profileId, 'active']
      );
      await tx.execute(
        `UPDATE mapping_profile_versions
            SET lifecycle_state = ?, activated_at = ?, updated_at = ?
          WHERE tenant_id = ? AND version_kind = 'source_version' AND profile_id = ? AND id = ?`,
        ['active', now, now, tenantId, profileId, versionId]
      );
      await tx.execute(
        `UPDATE mapping_profiles
            SET lifecycle_state = ?, active_version_id = ?, updated_at = ?
          WHERE tenant_id = ? AND profile_kind = 'source' AND id = ?`,
        ['active', versionId, now, tenantId, profileId]
      );
    });
    return { id: versionId, lifecycleState: 'active', activatedAt: now };
  }

  async deleteSourceProfile(tenantId: string, profileId: string) {
    validateRequiredString(profileId, 'profileId');
    const existing = await this.adapter.queryOne<{ id: string }>(
      `SELECT id FROM mapping_profiles WHERE tenant_id = ? AND profile_kind = 'source' AND id = ?`,
      [tenantId, profileId]
    );
    if (!existing) {
      throw notFound('source profile not found');
    }
    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        "DELETE FROM mapping_profile_versions WHERE tenant_id = ? AND version_kind = 'source_version' AND profile_id = ?",
        [tenantId, profileId]
      );
      await tx.execute(
        "DELETE FROM mapping_profiles WHERE tenant_id = ? AND profile_kind = 'source' AND id = ?",
        [tenantId, profileId]
      );
    });
    return { id: profileId, deleted: true };
  }

  async createAttributeGroup(tenantId: string, input: CreateAttributeGroupRequest) {
    validateRequiredString(input.protocol, 'protocol');
    validateRequiredString(input.groupType, 'groupType');
    validateRequiredString(input.groupKey, 'groupKey');
    validateRequiredString(input.displayName, 'displayName');
    validateAttributeProtocol(input.protocol);
    validateAttributeKey(input.groupKey, 'groupKey');
    if (!Array.isArray(input.fieldKeys)) {
      throw badRequest('fieldKeys must be an array');
    }
    const owner = normalizeRegistryOwner(tenantId, input.ownerScopeType, input.ownerScopeId);
    const now = this.now();
    const id = createId('attribute_group');
    const fieldKeys = input.fieldKeys.map(String).filter(Boolean);
    await this.adapter.execute(
      `INSERT INTO schema_catalogs (
        id, tenant_id, catalog_kind, owner_scope_type, owner_scope_id, protocol, group_type,
        catalog_key, display_name, description, schema_json, lifecycle_state, created_at, updated_at
      ) VALUES (?, ?, 'attribute_group', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        owner.tenantId,
        owner.ownerScopeType,
        owner.ownerScopeId,
        input.protocol,
        input.groupType,
        input.groupKey,
        input.displayName,
        input.description ?? null,
        stableJson(fieldKeys),
        'active',
        now,
        now,
      ]
    );
    return {
      id,
      tenantId: owner.tenantId,
      ownerScopeType: owner.ownerScopeType,
      ownerScopeId: owner.ownerScopeId,
      protocol: input.protocol,
      groupType: input.groupType,
      groupKey: input.groupKey,
      displayName: input.displayName,
      description: input.description ?? null,
      fieldKeys,
      lifecycleState: 'active',
    };
  }

  async listAttributeGroups(tenantId: string) {
    const rows = await this.adapter.query<AttributeGroupRegistryRow>(
      `SELECT *
         FROM schema_catalogs
        WHERE catalog_kind = 'attribute_group' AND tenant_id IN (?, ?)
        ORDER BY owner_scope_type ASC, protocol ASC, group_type ASC, catalog_key ASC`,
      [tenantId, 'platform']
    );
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      ownerScopeType: row.owner_scope_type,
      ownerScopeId: row.owner_scope_id,
      protocol: row.protocol,
      groupType: row.group_type,
      groupKey: row.catalog_key ?? row.group_key ?? '',
      displayName: row.display_name,
      description: row.description,
      fieldKeys: JSON.parse(row.schema_json ?? row.field_keys_json ?? '[]') as string[],
      lifecycleState: row.lifecycle_state,
    }));
  }

  async createAttributeField(tenantId: string, input: CreateAttributeFieldRequest) {
    validateRequiredString(input.protocol, 'protocol');
    validateRequiredString(input.fieldKey, 'fieldKey');
    validateRequiredString(input.displayName, 'displayName');
    validateAttributeProtocol(input.protocol);
    validateAttributeKey(input.fieldKey, 'fieldKey');
    if (input.protocol === 'oidc') {
      validateOidcClaimName(input.fieldKey);
      if (OIDC_RESERVED_NON_PROFILE_CLAIMS.has(input.fieldKey)) {
        throw badRequest('fieldKey is reserved by the OIDC token envelope');
      }
    }
    const owner = normalizeRegistryOwner(tenantId, input.ownerScopeType, input.ownerScopeId);
    const now = this.now();
    const surfaces =
      input.protocol === 'oidc'
        ? normalizeOidcSurfaces(input.surfaces ?? ['id_token', 'userinfo'])
        : Array.from(new Set((input.surfaces ?? []).map(String).filter(Boolean))).sort();
    const id = createId('attribute_field');
    await this.adapter.execute(
      `INSERT INTO schema_catalog_versions (
        id, tenant_id, version_kind, owner_scope_type, owner_scope_id, protocol, field_key,
        display_name, value_type, classification, surfaces_json, lifecycle_state, created_at, updated_at
      ) VALUES (?, ?, 'attribute_field', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        owner.tenantId,
        owner.ownerScopeType,
        owner.ownerScopeId,
        input.protocol,
        input.fieldKey,
        input.displayName,
        input.valueType ?? 'string',
        input.classification ?? 'internal',
        stableJson(surfaces),
        'active',
        now,
        now,
      ]
    );
    return {
      id,
      tenantId: owner.tenantId,
      ownerScopeType: owner.ownerScopeType,
      ownerScopeId: owner.ownerScopeId,
      protocol: input.protocol,
      fieldKey: input.fieldKey,
      displayName: input.displayName,
      valueType: input.valueType ?? 'string',
      classification: input.classification ?? 'internal',
      surfaces,
      lifecycleState: 'active',
    };
  }

  async listAttributeFields(tenantId: string) {
    const rows = await this.adapter.query<AttributeFieldRegistryRow>(
      `SELECT *
         FROM schema_catalog_versions
        WHERE version_kind = 'attribute_field' AND tenant_id IN (?, ?)
        ORDER BY owner_scope_type ASC, protocol ASC, field_key ASC`,
      [tenantId, 'platform']
    );
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      ownerScopeType: row.owner_scope_type,
      ownerScopeId: row.owner_scope_id,
      protocol: row.protocol,
      fieldKey: row.field_key,
      displayName: row.display_name,
      valueType: row.value_type,
      classification: row.classification,
      surfaces: JSON.parse(row.surfaces_json) as string[],
      lifecycleState: row.lifecycle_state,
    }));
  }

  async createDestinationProfile(tenantId: string, input: CreateDestinationProfileRequest) {
    validateRequiredString(input.destinationType, 'destinationType');
    validateRequiredString(input.profileKey, 'profileKey');
    validateRequiredString(input.displayName, 'displayName');
    if (!DESTINATION_PROFILE_TYPES.has(input.destinationType)) {
      throw badRequest('destinationType must be oidc, csv, saml, or resource_server');
    }
    if (!isRecord(input.schema)) {
      throw badRequest('schema must be an object');
    }
    assertProfileSchemaBudget(input.schema, 'destinationProfile.schema');
    assertProfileFieldConstraints(input.schema, 'destinationProfile.schema');
    assertNoDestinationProfileRawValues(input.schema, 'destinationProfile.schema');

    const owner = normalizeProfileOwner(tenantId, input.ownerScopeType, input.ownerScopeId);
    assertDestinationProfileOwner(input.destinationType, owner);
    const duplicate = await this.adapter.queryOne<{ id: string }>(
      `SELECT id
         FROM mapping_profiles
        WHERE tenant_id = ?
          AND profile_kind = 'destination'
          AND owner_scope_type = ?
          AND COALESCE(owner_scope_id, '') = COALESCE(?, '')
          AND profile_type = ?
          AND profile_key = ?`,
      [
        owner.tenantId,
        owner.ownerScopeType,
        owner.ownerScopeId,
        input.destinationType,
        input.profileKey,
      ]
    );
    if (duplicate) {
      throw conflict('destination profile key already exists for this owner scope');
    }
    const attributeGroups = await this.listAttributeGroups(tenantId);
    const validation = validateDestinationProfileSchema(
      input.destinationType,
      input.schema,
      attributeGroups
    );
    if (validation.errorCount > 0) {
      throw badRequest(`destination profile schema is invalid: ${validation.errors.join('; ')}`);
    }
    const warningSummary = {
      ...validation.warningSummary,
      ...(isRecord(input.warningSummary) ? input.warningSummary : {}),
    };
    const releaseImpact = {
      ...validation.releaseImpact,
      ...(isRecord(input.releaseImpact) ? input.releaseImpact : {}),
    };
    const now = this.now();
    const profileId = createId('destination_profile');
    const versionId = createId('destination_profile_version');
    const schemaHash = await hashStableJson(input.schema);

    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO mapping_profiles (
          id, tenant_id, profile_kind, profile_type, profile_key, display_name, owner_scope_type,
          owner_scope_id, base_profile_id, lifecycle_state, active_version_id, created_at, updated_at
        ) VALUES (?, ?, 'destination', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          profileId,
          owner.tenantId,
          input.destinationType,
          input.profileKey,
          input.displayName,
          owner.ownerScopeType,
          owner.ownerScopeId,
          input.baseProfileId ?? null,
          'draft',
          null,
          now,
          now,
        ]
      );
      await tx.execute(
        `INSERT INTO mapping_profile_versions (
          id, tenant_id, version_kind, profile_id, version_label, lifecycle_state, schema_hash,
          schema_json, details_json, created_at, updated_at
        ) VALUES (?, ?, 'destination_version', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          versionId,
          owner.tenantId,
          profileId,
          input.versionLabel ?? 'v1',
          'draft',
          schemaHash,
          stableJson(input.schema),
          stableJson({
            validation_summary: validation,
            warning_summary: warningSummary,
            release_impact: releaseImpact,
          }),
          now,
          now,
        ]
      );
    });

    return {
      id: profileId,
      tenantId: owner.tenantId,
      destinationType: input.destinationType,
      profileKey: input.profileKey,
      displayName: input.displayName,
      ownerScopeType: owner.ownerScopeType,
      ownerScopeId: owner.ownerScopeId,
      lifecycleState: 'draft',
      version: {
        id: versionId,
        versionLabel: input.versionLabel ?? 'v1',
        lifecycleState: 'draft',
        schemaHash,
        schema: input.schema,
        validationSummary: validation,
        warningSummary,
        releaseImpact,
      },
    };
  }

  async listDestinationProfiles(tenantId: string) {
    const rows = await this.adapter.query<
      DestinationProfileRow & {
        av_id: string | null;
        av_version_label: string | null;
        av_lifecycle_state: string | null;
        av_schema_hash: string | null;
        av_schema_json: string | null;
        av_details_json?: string | null;
        av_validation_summary_json?: string | null;
        av_warning_summary_json?: string | null;
        av_release_impact_json?: string | null;
      }
    >(
      `SELECT p.*,
              p.profile_type AS destination_type,
              v.id AS version_id,
              v.version_label,
              v.lifecycle_state AS version_lifecycle_state,
              v.schema_hash,
              v.schema_json,
              v.details_json,
              av.id AS av_id,
              av.version_label AS av_version_label,
              av.lifecycle_state AS av_lifecycle_state,
              av.schema_hash AS av_schema_hash,
              av.schema_json AS av_schema_json,
              av.details_json AS av_details_json
         FROM mapping_profiles p
         LEFT JOIN mapping_profile_versions v
           ON v.version_kind = 'destination_version'
          AND v.id = COALESCE(
            (
              SELECT latest.id
                FROM mapping_profile_versions latest
               WHERE latest.tenant_id = p.tenant_id
                 AND latest.version_kind = 'destination_version'
                 AND latest.profile_id = p.id
               ORDER BY latest.updated_at DESC, latest.created_at DESC, latest.id DESC
               LIMIT 1
            ),
            p.active_version_id
          )
         LEFT JOIN mapping_profile_versions av
           ON av.version_kind = 'destination_version'
          AND av.id = p.active_version_id
          AND av.tenant_id = p.tenant_id
          AND av.profile_id = p.id
        WHERE p.profile_kind = 'destination' AND p.tenant_id IN (?, ?)
        ORDER BY p.owner_scope_type ASC, p.updated_at DESC`,
      [tenantId, 'platform']
    );
    const json = (value: string | null | undefined) =>
      value ? (JSON.parse(value) as Record<string, unknown>) : {};
    const detailField = (
      detailsJson: string | null | undefined,
      key: string,
      legacyJson: string | null | undefined
    ) => {
      const details = detailsJson ? parseJsonObject(detailsJson, {}) : {};
      return isRecord(details[key]) ? details[key] : json(legacyJson);
    };
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      destinationType: row.destination_type ?? row.profile_type ?? '',
      profileKey: row.profile_key,
      displayName: row.display_name,
      ownerScopeType: row.owner_scope_type,
      ownerScopeId: row.owner_scope_id,
      baseProfileId: row.base_profile_id,
      lifecycleState: row.lifecycle_state,
      activeVersionId: row.active_version_id,
      // The version changed last: the one an editor works on. For an active profile with a pending edit
      // this is the draft, while the version that is serving is `activeVersion`.
      version: row.version_id
        ? {
            id: row.version_id,
            versionLabel: row.version_label,
            lifecycleState: row.version_lifecycle_state,
            schemaHash: row.schema_hash,
            schema: json(row.schema_json),
            validationSummary: detailField(
              row.details_json,
              'validation_summary',
              row.validation_summary_json
            ),
            warningSummary: detailField(
              row.details_json,
              'warning_summary',
              row.warning_summary_json
            ),
            releaseImpact: detailField(row.details_json, 'release_impact', row.release_impact_json),
          }
        : null,
      // The version that serves what uses the profile (null while the profile has none).
      activeVersion: row.av_id
        ? {
            id: row.av_id,
            versionLabel: row.av_version_label,
            lifecycleState: row.av_lifecycle_state,
            schemaHash: row.av_schema_hash,
            schema: json(row.av_schema_json),
            validationSummary: detailField(
              row.av_details_json,
              'validation_summary',
              row.av_validation_summary_json
            ),
            warningSummary: detailField(
              row.av_details_json,
              'warning_summary',
              row.av_warning_summary_json
            ),
            releaseImpact: detailField(
              row.av_details_json,
              'release_impact',
              row.av_release_impact_json
            ),
          }
        : null,
    }));
  }

  /**
   * The label of a version that an edit adds when the caller names none. Labels are unique within
   * a profile, so a fixed one would make the second edit of any profile fail on the constraint.
   */
  private async nextProfileVersionLabel(
    versionKind: 'source_version' | 'destination_version',
    tenantId: string,
    profileId: string,
    versionId: string
  ): Promise<string> {
    const counted = await this.adapter.queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM mapping_profile_versions
        WHERE tenant_id = ? AND version_kind = ? AND profile_id = ?`,
      [tenantId, versionKind, profileId]
    );
    const label = `v${Number(counted?.n ?? 0) + 1}`;
    const taken = await this.adapter.queryOne<{ id: string }>(
      `SELECT id FROM mapping_profile_versions
        WHERE tenant_id = ? AND version_kind = ? AND profile_id = ? AND version_label = ?`,
      [tenantId, versionKind, profileId, label]
    );
    return taken ? `${label}-${versionId.slice(-6)}` : label;
  }

  async updateDestinationProfile(
    tenantId: string,
    profileId: string,
    input: UpdateDestinationProfileRequest,
    allowPlatformScope = false
  ) {
    validateRequiredString(profileId, 'profileId');
    const existing = await this.adapter.queryOne<{
      id: string;
      tenant_id: string;
      profile_type?: string;
      destination_type?: string;
      profile_key: string;
      display_name: string;
      owner_scope_type: string;
      owner_scope_id: string | null;
      base_profile_id: string | null;
      lifecycle_state: string;
      active_version_id: string | null;
    }>(
      `SELECT id, tenant_id, profile_type AS destination_type, profile_key, display_name,
              owner_scope_type, owner_scope_id, base_profile_id,
              lifecycle_state, active_version_id
         FROM mapping_profiles
        WHERE profile_kind = 'destination'
          AND id = ?
          AND (tenant_id = ? OR (? = 1 AND tenant_id = ?))`,
      [profileId, tenantId, allowPlatformScope ? 1 : 0, 'platform']
    );
    if (!existing) {
      throw notFound('destination profile not found');
    }
    const existingDestType = existing.destination_type ?? existing.profile_type ?? '';
    // An active profile keeps serving its active version while the edit waits for review and
    // activation: only a new draft version is added, and the row itself is left as it is.
    const keepsActiveVersion =
      existing.lifecycle_state === 'active' && existing.active_version_id !== null;

    const destinationType =
      input.destinationType ?? (existingDestType as 'oidc' | 'csv' | 'saml' | 'resource_server');
    if (!DESTINATION_PROFILE_TYPES.has(destinationType)) {
      throw badRequest('destinationType must be oidc, csv, saml, or resource_server');
    }
    if (!isRecord(input.schema)) {
      throw badRequest('schema is required');
    }
    assertProfileSchemaBudget(input.schema, 'destinationProfile.schema');
    assertProfileFieldConstraints(input.schema, 'destinationProfile.schema');
    assertNoDestinationProfileRawValues(input.schema, 'destinationProfile.schema');

    const owner = normalizeProfileOwner(
      tenantId,
      input.ownerScopeType ?? existing.owner_scope_type,
      input.ownerScopeId === undefined ? existing.owner_scope_id : input.ownerScopeId
    );
    assertDestinationProfileOwner(destinationType, owner);
    if (owner.tenantId === 'platform' && !allowPlatformScope) {
      throw forbidden('platform owner scope requires platform admin');
    }
    if (owner.tenantId !== existing.tenant_id) {
      throw badRequest('destination profile owner tenant cannot be changed');
    }
    const profileKey = input.profileKey ?? existing.profile_key;
    const displayName = input.displayName ?? existing.display_name;
    validateRequiredString(profileKey, 'profileKey');
    validateRequiredString(displayName, 'displayName');
    if (
      keepsActiveVersion &&
      (destinationType !== existingDestType ||
        owner.ownerScopeType !== existing.owner_scope_type ||
        owner.ownerScopeId !== existing.owner_scope_id ||
        profileKey !== existing.profile_key)
    ) {
      throw conflict(
        'destination type, owner scope and profile key cannot be changed while the profile is active'
      );
    }
    const duplicate = await this.adapter.queryOne<{ id: string }>(
      `SELECT id
         FROM mapping_profiles
        WHERE tenant_id = ?
          AND profile_kind = 'destination'
          AND owner_scope_type = ?
          AND COALESCE(owner_scope_id, '') = COALESCE(?, '')
          AND profile_type = ?
          AND profile_key = ?
          AND id <> ?`,
      [
        owner.tenantId,
        owner.ownerScopeType,
        owner.ownerScopeId,
        destinationType,
        profileKey,
        profileId,
      ]
    );
    if (duplicate) {
      throw conflict('destination profile key already exists for this owner scope');
    }

    const attributeGroups = await this.listAttributeGroups(tenantId);
    const validation = validateDestinationProfileSchema(
      destinationType,
      input.schema,
      attributeGroups
    );
    if (validation.errorCount > 0) {
      throw badRequest(`destination profile schema is invalid: ${validation.errors.join('; ')}`);
    }
    const warningSummary = {
      ...validation.warningSummary,
      ...(isRecord(input.warningSummary) ? input.warningSummary : {}),
    };
    const releaseImpact = {
      ...validation.releaseImpact,
      ...(isRecord(input.releaseImpact) ? input.releaseImpact : {}),
    };
    const now = this.now();
    const versionId = createId('destination_profile_version');
    const versionLabel =
      input.versionLabel ??
      (await this.nextProfileVersionLabel(
        'destination_version',
        existing.tenant_id,
        profileId,
        versionId
      ));
    const schemaHash = await hashStableJson(input.schema);

    await this.adapter.transaction(async (tx) => {
      const updatedRow = await tx.execute(
        `UPDATE mapping_profiles
            SET tenant_id = ?, profile_type = ?, profile_key = ?, display_name = ?,
                owner_scope_type = ?, owner_scope_id = ?, base_profile_id = ?,
                lifecycle_state = ?, updated_at = ?
          WHERE tenant_id = ? AND profile_kind = 'destination' AND id = ?
            AND lifecycle_state = ? AND COALESCE(active_version_id, '') = ?`,
        [
          owner.tenantId,
          destinationType,
          profileKey,
          displayName,
          owner.ownerScopeType,
          owner.ownerScopeId,
          input.baseProfileId === undefined ? existing.base_profile_id : input.baseProfileId,
          keepsActiveVersion ? existing.lifecycle_state : 'draft',
          now,
          existing.tenant_id,
          profileId,
          existing.lifecycle_state,
          existing.active_version_id ?? '',
        ]
      );
      // The state this edit was decided on changed meanwhile (an activation finished): nothing is
      // written, so the row cannot be put back to a draft under a version that is serving.
      if (updatedRow.rowsAffected === 0) {
        throw conflict('destination profile changed while it was being edited; retry');
      }
      await tx.execute(
        `INSERT INTO mapping_profile_versions (
          id, tenant_id, version_kind, profile_id, version_label, lifecycle_state, schema_hash,
          schema_json, details_json, created_at, updated_at
        ) VALUES (?, ?, 'destination_version', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          versionId,
          owner.tenantId,
          profileId,
          versionLabel,
          'draft',
          schemaHash,
          stableJson(input.schema),
          stableJson({
            validation_summary: validation,
            warning_summary: warningSummary,
            release_impact: releaseImpact,
          }),
          now,
          now,
        ]
      );
    });

    return {
      id: profileId,
      tenantId: owner.tenantId,
      destinationType,
      profileKey,
      displayName,
      ownerScopeType: owner.ownerScopeType,
      ownerScopeId: owner.ownerScopeId,
      baseProfileId:
        input.baseProfileId === undefined ? existing.base_profile_id : input.baseProfileId,
      lifecycleState: keepsActiveVersion ? existing.lifecycle_state : 'draft',
      activeVersionId: keepsActiveVersion ? existing.active_version_id : null,
      version: {
        id: versionId,
        versionLabel,
        lifecycleState: 'draft',
        schemaHash,
        schema: input.schema,
        validationSummary: validation,
        warningSummary,
        releaseImpact,
      },
    };
  }

  async reviewDestinationProfileVersion(
    tenantId: string,
    profileId: string,
    versionId: string,
    allowPlatformScope = false
  ) {
    const row = await this.adapter.queryOne<{
      tenant_id: string;
      details_json?: string | null;
      validation_summary_json?: string;
      warning_summary_json?: string;
      release_impact_json?: string;
      lifecycle_state: string;
    }>(
      `SELECT tenant_id, details_json, lifecycle_state
         FROM mapping_profile_versions
        WHERE version_kind = 'destination_version' AND profile_id = ? AND id = ?
          AND (tenant_id = ? OR (? = 1 AND tenant_id = ?))`,
      [profileId, versionId, tenantId, allowPlatformScope ? 1 : 0, 'platform']
    );
    if (!row) {
      throw notFound('destination profile version not found');
    }
    if (!DESTINATION_PROFILE_VERSION_STATES.has(row.lifecycle_state)) {
      throw badRequest('destination profile version lifecycle state is invalid');
    }
    // Reviewing would demote the version that is serving; only a pending version is reviewed.
    if (row.lifecycle_state === 'active') {
      throw conflict('an active destination profile version cannot be reviewed again');
    }
    const details = row.details_json ? parseJsonObject(row.details_json, {}) : {};
    const validationSummary = isRecord(details.validation_summary)
      ? details.validation_summary
      : row.validation_summary_json
        ? (JSON.parse(row.validation_summary_json) as Record<string, unknown>)
        : {};
    const warningSummary = isRecord(details.warning_summary)
      ? details.warning_summary
      : row.warning_summary_json
        ? (JSON.parse(row.warning_summary_json) as Record<string, unknown>)
        : {};
    const releaseImpact = isRecord(details.release_impact)
      ? details.release_impact
      : row.release_impact_json
        ? (JSON.parse(row.release_impact_json) as Record<string, unknown>)
        : {};
    if (getNumberProperty(validationSummary, 'errorCount') > 0) {
      throw badRequest('destination profile validation errors must be resolved before review');
    }
    if (!isRecord(releaseImpact) || Object.keys(releaseImpact).length === 0) {
      throw badRequest('release impact summary is required before review');
    }
    const blockingCount = getNumberProperty(warningSummary, 'blockingWarningCount');
    const confirmedCount = getNumberProperty(warningSummary, 'confirmedBlockingWarningCount');
    if (blockingCount > confirmedCount) {
      throw badRequest('blocking destination release warnings must be confirmed before review');
    }
    const now = this.now();
    const reviewed = await this.adapter.execute(
      `UPDATE mapping_profile_versions
          SET lifecycle_state = ?, reviewed_at = ?, updated_at = ?
        WHERE tenant_id = ? AND version_kind = 'destination_version'
          AND profile_id = ? AND id = ? AND lifecycle_state <> 'active'`,
      ['reviewed', now, now, row.tenant_id, profileId, versionId]
    );
    // An activation finished after the state was read: the serving version is left as it is.
    if (reviewed.rowsAffected === 0) {
      throw conflict('an active destination profile version cannot be reviewed again');
    }
    return { id: versionId, lifecycleState: 'reviewed', reviewedAt: now };
  }

  async activateDestinationProfileVersion(
    tenantId: string,
    profileId: string,
    versionId: string,
    allowPlatformScope = false
  ) {
    const row = await this.adapter.queryOne<{
      tenant_id: string;
      lifecycle_state: string;
      profile_type?: string;
      destination_type?: string;
      owner_scope_type: string;
      owner_scope_id: string | null;
      schema_json: string;
    }>(
      `SELECT v.tenant_id, v.lifecycle_state, v.schema_json,
              p.profile_type AS destination_type, p.owner_scope_type, p.owner_scope_id
         FROM mapping_profile_versions v
         JOIN mapping_profiles p
           ON p.tenant_id = v.tenant_id AND p.id = v.profile_id AND p.profile_kind = 'destination'
        WHERE v.version_kind = 'destination_version' AND v.profile_id = ? AND v.id = ?
          AND (v.tenant_id = ? OR (? = 1 AND v.tenant_id = ?))`,
      [profileId, versionId, tenantId, allowPlatformScope ? 1 : 0, 'platform']
    );
    if (!row) {
      throw notFound('destination profile version not found');
    }
    const destType = row.destination_type ?? row.profile_type ?? '';
    if (row.lifecycle_state !== 'reviewed' && row.lifecycle_state !== 'active') {
      throw badRequest('destination profile version must be reviewed before activation');
    }
    assertDestinationProfileOwner(destType, {
      ownerScopeType: row.owner_scope_type,
      ownerScopeId: row.owner_scope_id,
    });
    let schema: unknown;
    try {
      schema = JSON.parse(row.schema_json) as unknown;
    } catch {
      throw badRequest('destination profile schema is invalid');
    }
    if (!isRecord(schema)) {
      throw badRequest('destination profile schema is invalid');
    }
    const attributeGroups = await this.listAttributeGroups(
      row.tenant_id === 'platform' ? tenantId : row.tenant_id
    );
    const validation = validateDestinationProfileSchema(destType, schema, attributeGroups);
    if (validation.errorCount > 0) {
      throw badRequest(`destination profile schema is invalid: ${validation.errors.join('; ')}`);
    }
    if (destType === 'resource_server') {
      const conflictingProfile = await this.adapter.queryOne<{ id: string }>(
        `SELECT id
           FROM mapping_profiles
          WHERE tenant_id = ?
            AND profile_kind = 'destination'
            AND profile_type = 'resource_server'
            AND owner_scope_type = 'client'
            AND (owner_scope_id = ? OR (owner_scope_id IS NULL AND ? IS NULL))
            AND lifecycle_state = 'active'
            AND id <> ?
          LIMIT 1`,
        [row.tenant_id, row.owner_scope_id, row.owner_scope_id, profileId]
      );
      if (conflictingProfile) {
        throw conflict(
          'another active Resource Server destination profile already owns this client'
        );
      }
    }
    const now = this.now();
    await this.adapter.batch([
      {
        sql: `UPDATE mapping_profile_versions
            SET lifecycle_state = ?, updated_at = ?
          WHERE tenant_id = ? AND version_kind = 'destination_version'
            AND profile_id = ? AND lifecycle_state = ?`,
        params: ['reviewed', now, row.tenant_id, profileId, 'active'],
      },
      {
        sql: `UPDATE mapping_profile_versions
            SET lifecycle_state = ?, activated_at = ?, updated_at = ?
          WHERE tenant_id = ? AND version_kind = 'destination_version'
            AND profile_id = ? AND id = ?`,
        params: ['active', now, now, row.tenant_id, profileId, versionId],
      },
      {
        sql: `UPDATE mapping_profiles
            SET lifecycle_state = ?, active_version_id = ?, updated_at = ?
          WHERE tenant_id = ? AND profile_kind = 'destination' AND id = ?`,
        params: ['active', versionId, now, row.tenant_id, profileId],
      },
    ]);
    return { id: versionId, lifecycleState: 'active', activatedAt: now };
  }

  async deleteDestinationProfile(tenantId: string, profileId: string, allowPlatformScope = false) {
    validateRequiredString(profileId, 'profileId');
    const existing = await this.adapter.queryOne<{ id: string; tenant_id: string }>(
      `SELECT id, tenant_id
         FROM mapping_profiles
        WHERE profile_kind = 'destination' AND id = ?
          AND (tenant_id = ? OR (? = 1 AND tenant_id = ?))`,
      [profileId, tenantId, allowPlatformScope ? 1 : 0, 'platform']
    );
    if (!existing) {
      throw notFound('destination profile not found');
    }
    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        "DELETE FROM mapping_profile_versions WHERE tenant_id = ? AND version_kind = 'destination_version' AND profile_id = ?",
        [existing.tenant_id, profileId]
      );
      await tx.execute(
        "DELETE FROM mapping_profiles WHERE tenant_id = ? AND profile_kind = 'destination' AND id = ?",
        [existing.tenant_id, profileId]
      );
    });
    return { id: profileId, deleted: true };
  }

  async createMappingTemplate(tenantId: string, input: CreateMappingTemplateRequest) {
    validateRequiredString(input.templateKey, 'templateKey');
    validateRequiredString(input.displayName, 'displayName');
    if (!isRecord(input.template)) {
      throw badRequest('template must be an object');
    }
    if (input.templateScope !== undefined) {
      validateRequiredString(input.templateScope, 'templateScope');
    }
    const now = this.now();
    const id = createId('mapping_template');
    await this.adapter.execute(
      `INSERT INTO field_mapping_sets (
        id, tenant_id, is_template, field_mapping_key, template_scope, display_name, template_json,
        lifecycle_state, created_at, updated_at
      ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        input.templateKey,
        input.templateScope ?? 'tenant',
        input.displayName,
        stableJson(input.template),
        'active',
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      templateKey: input.templateKey,
      templateScope: input.templateScope ?? 'tenant',
      displayName: input.displayName,
      lifecycleState: 'active',
    };
  }

  async listMappingTemplates(tenantId: string) {
    const rows = await this.adapter.query<MappingTemplateRow>(
      `SELECT * FROM field_mapping_sets
        WHERE is_template = 1
          AND (tenant_id = ? OR (tenant_id = ? AND template_scope <> 'tenant'))
        ORDER BY template_scope ASC, field_mapping_key ASC`,
      [tenantId, 'default']
    );
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      templateKey: row.field_mapping_key ?? row.template_key ?? '',
      templateScope: row.template_scope,
      displayName: row.display_name,
      template: JSON.parse(row.template_json) as Record<string, unknown>,
      lifecycleState: row.lifecycle_state,
    }));
  }

  /**
   * `tenantId` is the namespace the set is created in: a tenant's, or the platform's. The owner
   * scope follows it (`owner_scope_type = 'platform'` exactly when the tenant ID is the
   * platform's), so a tenant cannot write a set that claims to be the platform's.
   */
  async createFieldMappingSet(tenantId: string, input: CreateFieldMappingSetRequest) {
    validateRequiredString(input.fieldMappingKey, 'fieldMappingKey');
    validateRequiredString(input.displayName, 'displayName');
    const isPlatform = tenantId === PLATFORM_MAPPING_TENANT_ID;
    const ownerScopeType = input.ownerScopeType ?? (isPlatform ? 'platform' : 'tenant');
    if ((ownerScopeType === 'platform') !== isPlatform) {
      throw badRequest(
        isPlatform
          ? 'a platform field mapping set must have the platform owner scope'
          : 'platform owner scope is only for a set the platform owns'
      );
    }
    const ownerScopeId = isPlatform ? null : (input.ownerScopeId ?? null);
    const now = this.now();
    const id = createId('field_mapping');
    await this.adapter.execute(
      `INSERT INTO field_mapping_sets (
        id, tenant_id, is_template, field_mapping_key, display_name, description, owner_scope_type, owner_scope_id,
        lifecycle_state, created_at, updated_at
      ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        input.fieldMappingKey,
        input.displayName,
        input.description ?? null,
        ownerScopeType,
        ownerScopeId,
        'draft',
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      owner: fieldMappingSetOwnerLabel(tenantId),
      fieldMappingKey: input.fieldMappingKey,
      displayName: input.displayName,
      description: input.description ?? null,
      lifecycleState: 'draft',
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * The sets the tenant has and the platform's (each with its owner), which every tenant may read.
   */
  async listFieldMappingSets(tenantId: string) {
    const rows = await this.adapter.query<FieldMappingSetRow>(
      `SELECT * FROM field_mapping_sets
        WHERE is_template = 0 AND tenant_id IN (?, ?)
        ORDER BY updated_at DESC`,
      [tenantId, PLATFORM_MAPPING_TENANT_ID]
    );
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      owner: fieldMappingSetOwnerLabel(row.tenant_id),
      fieldMappingKey: row.field_mapping_key,
      displayName: row.display_name,
      description: row.description,
      lifecycleState: row.lifecycle_state,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * The tenant ID that owns a set the caller may see: the caller's own, or the platform's. A set
   * that does not exist and one another tenant owns are both null, so the answer tells a tenant
   * nothing about the others.
   */
  async findFieldMappingSetOwner(
    contextTenantId: string,
    fieldMappingSetId: string
  ): Promise<string | null> {
    const row = await this.adapter.queryOne<{ tenant_id: string }>(
      `SELECT tenant_id FROM field_mapping_sets
        WHERE id = ? AND is_template = 0 AND tenant_id IN (?, ?)`,
      [fieldMappingSetId, contextTenantId, PLATFORM_MAPPING_TENANT_ID]
    );
    return row?.tenant_id ?? null;
  }

  async deleteFieldMappingSet(tenantId: string, fieldMappingSetId: string) {
    const fieldMappingSet = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
    if (!fieldMappingSet) {
      throw notFound('field mapping set not found');
    }
    const activeActivation =
      Boolean(fieldMappingSet.active_version_id) ||
      parseStoredJsonArray<StoredFieldMappingActivation>(fieldMappingSet.activations_json).some(
        (item) => item.lifecycle_state === 'active'
      );
    if (activeActivation) {
      throw conflict('active field mapping set must be deactivated before deletion');
    }

    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        `DELETE FROM field_mapping_versions WHERE tenant_id = ? AND field_mapping_set_id = ?`,
        [tenantId, fieldMappingSetId]
      );
      await tx.execute(
        `DELETE FROM field_mapping_sets WHERE tenant_id = ? AND id = ? AND is_template = 0`,
        [tenantId, fieldMappingSetId]
      );
    });

    return {
      id: fieldMappingSetId,
      tenantId,
      deleted: true,
    };
  }

  /**
   * Deletes a set that may be switched on, in one atomic batch: the set facade's DELETE, which asks
   * for no separate "switch it off" step. The batch starts with a check that the set is still as
   * the caller read it (its revision, which every committed save moves, and the version in use);
   * when someone saved or switched it since, or a connection is being bound to it, the check fails,
   * nothing is deleted, and the answer is a conflict. Everything that belongs to the set goes in
   * the same batch (the activations, the snapshots, the versions and their rules), so a request
   * that is repeated finds either all of it or none. What names the set from elsewhere is judged by
   * the caller, after it read the revision.
   */
  async deleteFieldMappingSetEndingActivation(
    tenantId: string,
    fieldMappingSetId: string,
    input: {
      /** The set's revision when the caller read it. */
      expectedRevision: number;
      /** The version in use when the caller read the set; null: it was switched off. */
      expectedActiveVersionId: string | null;
      /** When the caller began, before it looked at what names the set. */
      decidedAt?: number;
      /** The caller's own hold on the set, which goes with it. */
      bindingHolderId?: string;
      commit?: MappingChangeCommit;
    }
  ): Promise<{ id: string; tenantId: string; deleted: true; endedActiveVersionId: string | null }> {
    const decidedAt = input.decidedAt ?? this.now();
    const fieldMappingSet = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
    if (!fieldMappingSet) {
      throw notFound('field mapping set not found');
    }
    await this.applyCheckedBatch(
      [
        this.expectedActiveVersionGuard(
          tenantId,
          fieldMappingSetId,
          input.expectedActiveVersionId,
          input.expectedRevision,
          { decidedAt, holderId: input.bindingHolderId }
        ),
        {
          sql: `DELETE FROM field_mapping_versions WHERE tenant_id = ? AND field_mapping_set_id = ?`,
          params: [tenantId, fieldMappingSetId],
        },
        {
          sql: `DELETE FROM field_mapping_sets WHERE tenant_id = ? AND id = ? AND is_template = 0`,
          params: [tenantId, fieldMappingSetId],
        },
        ...(input.bindingHolderId
          ? [this.dropBindingHoldStatement(tenantId, fieldMappingSetId, input.bindingHolderId)]
          : []),
      ],
      input.commit,
      // A set that is off is one no sign-in reads.
      input.expectedActiveVersionId === null
        ? []
        : [
            {
              table: 'field_mapping_versions',
              where: { tenant_id: tenantId, field_mapping_set_id: fieldMappingSetId },
              delete: true,
            },
            {
              table: 'field_mapping_sets',
              where: { tenant_id: tenantId, id: fieldMappingSetId, is_template: 0 },
              delete: true,
            },
          ],
      async () => {
        const remaining = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
        if (!remaining) return 'done';
        return (await this.setChangedSince(tenantId, remaining, {
          expectedRevision: input.expectedRevision,
          expectedActiveVersionId: input.expectedActiveVersionId,
          decidedAt,
          holderId: input.bindingHolderId,
        }))
          ? 'conflict'
          : 'not_done';
      }
    );
    return {
      id: fieldMappingSetId,
      tenantId,
      deleted: true,
      endedActiveVersionId: input.expectedActiveVersionId,
    };
  }

  /**
   * Removes a set whose own first save failed: only while no save of it was ever committed (its
   * revision is still the one it was created with, and it was never put in use) and it has no
   * version but `ownVersionId`. Otherwise it is somebody's by now, so it is left alone and the
   * answer is false. One that is not there is already gone (true).
   */
  async discardUncommittedFieldMappingSet(
    tenantId: string,
    fieldMappingSetId: string,
    ownVersionId: string | null
  ): Promise<boolean> {
    const untouched = async (): Promise<boolean | null> => {
      const set = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
      if (!set) return null;
      const others = await this.adapter.queryOne<{ id: string }>(
        `SELECT id FROM field_mapping_versions
          WHERE tenant_id = ? AND field_mapping_set_id = ? AND id <> ? LIMIT 1`,
        [tenantId, fieldMappingSetId, ownVersionId ?? '']
      );
      return (
        !others &&
        Number(set.revision ?? 0) === CREATED_SET_REVISION &&
        (set.active_version_id ?? null) === null
      );
    };
    const initial = await untouched();
    if (initial !== true) return initial === null;
    try {
      await this.adapter.batch([
        // The revision tells whether another save was committed. A version of one that has not been
        // committed yet is looked for as well; one stored after that look is of a save that then
        // finds no set and fails.
        this.fieldMappingSetCheck(tenantId, fieldMappingSetId, {
          sql: `active_version_id IS NULL AND revision = ?
                AND NOT EXISTS (SELECT 1 FROM field_mapping_versions v
                      WHERE v.tenant_id = ? AND v.field_mapping_set_id = ? AND v.id <> ?)`,
          params: [CREATED_SET_REVISION, tenantId, fieldMappingSetId, ownVersionId ?? ''],
        }),
        {
          sql: `DELETE FROM field_mapping_versions
                 WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
          params: [tenantId, fieldMappingSetId, ownVersionId ?? ''],
        },
        {
          sql: `DELETE FROM field_mapping_sets WHERE tenant_id = ? AND id = ? AND is_template = 0`,
          params: [tenantId, fieldMappingSetId],
        },
      ]);
    } catch (error) {
      const after = await untouched();
      if (after === true) throw error;
      return after === null;
    }
    return true;
  }

  /**
   * The kind of each Destination Profile a mapping's edges release into, as the set facade
   * judges what a set can be switched on for. A profile is read from the owner's namespace or the
   * platform's; one that is not there is `null`. Keys are the references as the edges wrote them.
   */
  async findDestinationProfileTypes(
    ownerTenantId: string,
    profileRefs: readonly string[]
  ): Promise<Map<string, string | null>> {
    const types = new Map<string, string | null>();
    for (const profileRef of profileRefs) {
      const candidates = destinationProfileReferenceCandidates(profileRef);
      const row = await this.adapter.queryOne<{ destination_type: string }>(
        `SELECT profile_type AS destination_type FROM mapping_profiles
          WHERE profile_kind = 'destination'
            AND tenant_id IN (?, ?) AND id IN (${candidates.map(() => '?').join(', ')}) LIMIT 1`,
        [ownerTenantId, PLATFORM_MAPPING_TENANT_ID, ...candidates]
      );
      types.set(profileRef, row?.destination_type ?? null);
    }
    return types;
  }

  /**
   * Each set the caller can see (the tenant's own and the platform's) with the version in use:
   * the active activation's, else none. `current_version_id` is what the set is now: the version
   * in use, else the latest one that was saved (a draft only when nothing else exists). The version
   * of a save that has not been confirmed is not one of them, also when that save never ends.
   */
  async listFieldMappingSetStates(tenantId: string) {
    return this.queryFieldMappingSetStates([tenantId, PLATFORM_MAPPING_TENANT_ID], null);
  }

  /** One set with its state. */
  async findFieldMappingSetState(ownerTenantId: string, fieldMappingSetId: string) {
    const rows = await this.queryFieldMappingSetStates([ownerTenantId], fieldMappingSetId);
    return rows[0] ?? null;
  }

  private async queryFieldMappingSetStates(tenantIds: string[], fieldMappingSetId: string | null) {
    type SetStateRow = FieldMappingSetRow & {
      active_version_id: string | null;
      active_version_label: string | null;
      active_scope_json: string | null;
      current_version_id: string | null;
      current_version_label: string | null;
    };
    const sets = await this.adapter.query<SetStateRow>(
      `SELECT *
         FROM field_mapping_sets s
        WHERE s.is_template = 0
          AND s.tenant_id IN (${tenantIds.map(() => '?').join(', ')})
          ${fieldMappingSetId ? 'AND s.id = ?' : ''}
        ORDER BY s.updated_at DESC, s.id ASC`,
      [...tenantIds, ...(fieldMappingSetId ? [fieldMappingSetId] : [])]
    );
    if (sets.length === 0) return [];
    const versions = await this.adapter.query<{
      id: string;
      tenant_id: string;
      field_mapping_set_id: string;
      version_label: string;
      lifecycle_state: string;
      created_at: number;
    }>(
      `SELECT id, tenant_id, field_mapping_set_id, version_label, lifecycle_state, created_at
         FROM field_mapping_versions
        WHERE tenant_id IN (${tenantIds.map(() => '?').join(', ')})
          AND lifecycle_state <> ?
          ${fieldMappingSetId ? 'AND field_mapping_set_id = ?' : ''}`,
      [...tenantIds, UNCONFIRMED_VERSION, ...(fieldMappingSetId ? [fieldMappingSetId] : [])]
    );
    const versionsBySet = new Map<string, typeof versions>();
    for (const version of versions) {
      const key = `${version.tenant_id}\u0000${version.field_mapping_set_id}`;
      const list = versionsBySet.get(key) ?? [];
      list.push(version);
      versionsBySet.set(key, list);
    }

    const seen = new Set<string>();
    const results: SetStateRow[] = [];
    for (const set of sets) {
      if (seen.has(set.id)) continue;
      seen.add(set.id);
      const setVersions = versionsBySet.get(`${set.tenant_id}\u0000${set.id}`) ?? [];
      const activations = [
        ...parseStoredJsonArray<StoredFieldMappingActivation>(set.activations_json),
      ]
        .filter((item) => item.lifecycle_state === 'active')
        .sort(
          (a, b) =>
            (b.activated_at ?? 0) - (a.activated_at ?? 0) ||
            (b.created_at ?? 0) - (a.created_at ?? 0) ||
            String(b.id ?? '').localeCompare(String(a.id ?? ''))
        );
      const activeActivation = activations[0] ?? null;
      const activeVersionId =
        activeActivation?.field_mapping_version_id ?? set.active_version_id ?? null;
      const activeVersion = activeVersionId
        ? (setVersions.find((item) => item.id === activeVersionId) ?? null)
        : null;
      const latestVersion =
        [...setVersions].sort(
          (a, b) =>
            (a.lifecycle_state === 'draft' ? 1 : 0) - (b.lifecycle_state === 'draft' ? 1 : 0) ||
            b.created_at - a.created_at ||
            b.id.localeCompare(a.id)
        )[0] ?? null;
      const currentVersion = activeVersion ?? latestVersion;
      results.push({
        ...set,
        active_version_id: activeVersionId,
        active_version_label: activeVersion?.version_label ?? set.active_version_label ?? null,
        active_scope_json: activeActivation?.activation_scope_json ?? set.active_scope_json ?? null,
        current_version_id: currentVersion?.id ?? activeVersionId ?? set.current_version_id ?? null,
        current_version_label: currentVersion?.version_label ?? set.current_version_label ?? null,
      });
    }
    return results;
  }

  /** Whether the namespace already has a set with this key (the key is unique in it). */
  async fieldMappingKeyExists(ownerTenantId: string, fieldMappingKey: string): Promise<boolean> {
    const row = await this.adapter.queryOne<{ id: string }>(
      `SELECT id FROM field_mapping_sets
        WHERE tenant_id = ? AND is_template = 0 AND field_mapping_key = ? LIMIT 1`,
      [ownerTenantId, fieldMappingKey]
    );
    return row !== null;
  }

  /** The name and description of a set; its key does not change. */
  async updateFieldMappingSetDetails(
    tenantId: string,
    fieldMappingSetId: string,
    details: { displayName: string; description: string | null }
  ): Promise<void> {
    validateRequiredString(details.displayName, 'displayName');
    await this.adapter.execute(
      `UPDATE field_mapping_sets
          SET display_name = ?, description = ?, revision = revision + 1, updated_at = ?
        WHERE tenant_id = ? AND id = ? AND is_template = 0`,
      [details.displayName, details.description, this.now(), tenantId, fieldMappingSetId]
    );
  }

  /** Lets go of the lock an activation took (the facade does not leave it for its 60 seconds). */
  async releaseActivationLease(
    tenantId: string,
    fieldMappingSetId: string,
    holderId: string
  ): Promise<void> {
    await this.adapter.execute(
      `DELETE FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = 'mapping_activation_lease'
          AND state_key = ? AND lease_owner = ?`,
      [tenantId, `field_mapping:${fieldMappingSetId}:activate`, holderId]
    );
  }

  private dropBindingHoldStatement(
    tenantId: string,
    fieldMappingSetId: string,
    holderId: string
  ): PreparedStatement {
    return {
      sql: `DELETE FROM admin_coordination_state
             WHERE scope_id = ? AND namespace = 'mapping_activation_lease'
               AND state_key = ? AND lease_owner = ?`,
      params: [tenantId, bindingHoldKey(fieldMappingSetId), holderId],
    };
  }

  /**
   * Lets go of the hold a set was put in use with (`MappingBindingHold`), once it is known whether
   * the connection was bound. The set's revision moves with it: a change of the set that looked for
   * connections before this one was bound was decided on what is no longer true, and fails.
   */
  async releaseBindingHold(
    tenantId: string,
    fieldMappingSetId: string,
    holderId: string
  ): Promise<void> {
    await this.adapter.batch([
      {
        sql: `UPDATE field_mapping_sets SET revision = revision + 1
               WHERE tenant_id = ? AND id = ? AND is_template = 0`,
        params: [tenantId, fieldMappingSetId],
      },
      this.dropBindingHoldStatement(tenantId, fieldMappingSetId, holderId),
    ]);
  }

  /**
   * Removes a version that was never put in use (the set facade, when a save fails after it
   * created one). The removal is one atomic batch that starts with a check that the set is as it
   * was when nothing was found to name the version (no activation, not active, no active snapshot):
   * putting it in use moves the set's revision, so the check then fails, the batch changes nothing,
   * and the answer is false. A save of something else moves it as well: it is looked at again. A
   * version that is not there is already gone (true).
   */
  async discardUnusedFieldMappingVersion(
    tenantId: string,
    fieldMappingSetId: string,
    fieldMappingVersionId: string
  ): Promise<boolean> {
    const isVersionInUse = async (): Promise<
      { missing: true } | { missing: false; inUse: boolean; revision: number }
    > => {
      const [setRow, version] = await Promise.all([
        this.getFieldMappingSet(tenantId, fieldMappingSetId),
        this.getFieldMappingVersion(tenantId, fieldMappingSetId, fieldMappingVersionId),
      ]);
      if (!version) return { missing: true };
      const referencedByActivation =
        setRow?.active_version_id === fieldMappingVersionId ||
        parseStoredJsonArray<StoredFieldMappingActivation>(setRow?.activations_json).some(
          (item) => item.field_mapping_version_id === fieldMappingVersionId
        );
      const hasActiveSnapshot =
        version.compiled_snapshot_state === 'active' ||
        parseStoredJsonArray<StoredCompiledMappingSnapshot>(version.compiled_snapshots_json).some(
          (item) => item.lifecycle_state === 'active'
        );
      return {
        missing: false,
        inUse: version.lifecycle_state === 'active' || referencedByActivation || hasActiveSnapshot,
        revision: Number(setRow?.revision ?? 0),
      };
    };

    for (let attempt = 1; ; attempt += 1) {
      const initial = await isVersionInUse();
      if (initial.missing) return true;
      if (initial.inUse) return false;
      try {
        await this.adapter.batch([
          {
            // The batch is applied as one: a version that was put in use meanwhile fails it here. A
            // set that is gone has taken the version along: nothing is left to remove.
            ...this.fieldMappingSetCheck(tenantId, fieldMappingSetId, {
              sql: `COALESCE(active_version_id, '') <> ? AND revision = ?`,
              params: [fieldMappingVersionId, initial.revision],
            }),
            expectedRowsAffected: undefined,
          },
          {
            sql: `DELETE FROM field_mapping_versions
                   WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
            params: [tenantId, fieldMappingSetId, fieldMappingVersionId],
          },
        ]);
        return true;
      } catch (error) {
        const after = await isVersionInUse();
        if (after.missing) return true;
        if (after.inUse) return false;
        if (after.revision === initial.revision || attempt === DISCARD_ATTEMPTS) throw error;
      }
    }
  }

  async listFieldMappingVersions(
    tenantId: string,
    fieldMappingSetId: string,
    options: {
      versionId?: string;
      /** Read-only claim previews use edges, transforms and validation, not release/conflict rules. */
      claimsPreviewOnly?: boolean;
    } = {}
  ) {
    // One version of the set, when asked: the facade reads the one in use, not the history.
    const versionFilter = options.versionId ? ' AND v.id = ?' : '';
    const versionParams = options.versionId
      ? [tenantId, fieldMappingSetId, options.versionId]
      : [tenantId, fieldMappingSetId];
    const versionRows = await this.adapter.query<FieldMappingVersionListRow>(
      `SELECT v.*
         FROM field_mapping_versions v
        WHERE v.tenant_id = ? AND v.field_mapping_set_id = ?${versionFilter}
        ORDER BY v.updated_at DESC, v.created_at DESC`,
      versionParams
    );

    const rows: FieldMappingVersionListRow[] = [];
    const ruleRows: FieldMappingRuleSummaryRow[] = [];
    const transformRows: FieldMappingTransformSummaryRow[] = [];
    const inputRows: Array<{
      step_id: string;
      position: number;
      edge_id: string | null;
      input_step_id: string | null;
      name: string | null;
    }> = [];
    const validationRows: FieldMappingValidationSummaryRow[] = [];
    const releaseRows: FieldMappingReleaseSummaryRow[] = [];
    const conflictRows: FieldMappingConflictSummaryRow[] = [];

    for (const v of versionRows) {
      const snapshots = [
        ...parseStoredJsonArray<StoredCompiledMappingSnapshot>(v.compiled_snapshots_json),
      ].sort((a, b) => (b.compiled_at ?? 0) - (a.compiled_at ?? 0));
      const latestSnapshot = snapshots[0] ?? null;
      rows.push({
        ...v,
        snapshot_id: latestSnapshot?.id ?? v.snapshot_id ?? v.active_snapshot_id ?? null,
        snapshot_catalog_version_id:
          latestSnapshot?.catalog_version_id ??
          v.snapshot_catalog_version_id ??
          v.catalog_version_id ??
          null,
        snapshot_lifecycle_state:
          (latestSnapshot?.lifecycle_state as LifecycleState | undefined) ??
          v.snapshot_lifecycle_state ??
          (v.compiled_snapshot_state as LifecycleState | null | undefined) ??
          null,
        snapshot_compiled_at: latestSnapshot?.compiled_at ?? v.snapshot_compiled_at ?? null,
      });

      const graph = parseStoredAuthoringGraph(v.authoring_graph_json);
      const sortedRules = [...graph.rules]
        .map((rule, index) => ({ rule, index }))
        .sort(
          (a, b) =>
            (a.rule.priority ?? 0) - (b.rule.priority ?? 0) ||
            (a.rule.created_at ?? 0) - (b.rule.created_at ?? 0) ||
            a.index - b.index
        )
        .map(({ rule }) => rule);

      for (const rule of sortedRules) {
        const sortedEdges = [...(rule.edges ?? [])].sort(
          (a, b) => (a.display_order ?? 0) - (b.display_order ?? 0)
        );
        if (sortedEdges.length === 0) {
          ruleRows.push({
            field_mapping_version_id: v.id,
            rule_id: rule.id,
            rule_key: rule.rule_key,
            rule_kind: rule.rule_kind,
            action: rule.action,
            priority: rule.priority ?? 0,
            scope_json: rule.scope_json ?? null,
            condition_json: rule.condition_json ?? null,
            metadata_json: rule.metadata_json ?? null,
            output_edge_id: rule.output_edge_id ?? null,
            output_step_id: rule.output_step_id ?? null,
            rule_target_ref_json: rule.target_ref_json ?? null,
            edge_id: null,
            source_ref_json: null,
            target_ref_json: null,
            edge_kind: null,
            display_order: null,
          });
        } else {
          for (const edge of sortedEdges) {
            ruleRows.push({
              field_mapping_version_id: v.id,
              rule_id: rule.id,
              rule_key: rule.rule_key,
              rule_kind: rule.rule_kind,
              action: rule.action,
              priority: rule.priority ?? 0,
              scope_json: rule.scope_json ?? null,
              condition_json: rule.condition_json ?? null,
              metadata_json: rule.metadata_json ?? null,
              output_edge_id: rule.output_edge_id ?? null,
              output_step_id: rule.output_step_id ?? null,
              rule_target_ref_json: rule.target_ref_json ?? null,
              edge_id: edge.id,
              source_ref_json: edge.source_ref_json,
              target_ref_json: edge.target_ref_json,
              edge_kind: edge.edge_kind,
              display_order: edge.display_order,
            });
          }
        }

        const sortedSteps = [...(rule.steps ?? [])].sort(
          (a, b) => (a.step_order ?? 0) - (b.step_order ?? 0)
        );
        for (const step of sortedSteps) {
          transformRows.push({
            field_mapping_version_id: v.id,
            rule_id: rule.id,
            transform_id: step.id,
            step_order: step.step_order,
            operation: step.operation,
            parameters_json: step.parameters_json ?? null,
            target_ref_json: rule.target_ref_json ?? null,
          });
          for (const stepInput of [...(step.inputs ?? [])].sort(
            (a, b) => a.position - b.position
          )) {
            inputRows.push({
              step_id: step.id,
              position: stepInput.position,
              edge_id: stepInput.edge_id ?? null,
              input_step_id: stepInput.input_step_id ?? null,
              name: stepInput.name ?? null,
            });
          }
        }

        for (const vr of rule.validation_rules ?? []) {
          validationRows.push({
            field_mapping_version_id: v.id,
            rule_id: rule.id,
            validation_id: vr.id,
            target_ref_json: vr.target_ref_json,
            validation_kind: vr.validation_kind,
            severity: vr.severity,
            parameters_json: vr.parameters_json ?? null,
          });
        }
      }

      for (const vr of graph.validation_rules ?? []) {
        if (vr.rule_id) {
          validationRows.push({
            field_mapping_version_id: v.id,
            rule_id: vr.rule_id,
            validation_id: vr.id,
            target_ref_json: vr.target_ref_json,
            validation_kind: vr.validation_kind,
            severity: vr.severity,
            parameters_json: vr.parameters_json ?? null,
          });
        }
      }

      if (!options.claimsPreviewOnly) {
        const policies = (
          v.policies_json ? parseJsonObject(v.policies_json, {}) : {}
        ) as Partial<StoredMappingPolicies>;
        const sortedRelease = [
          ...(Array.isArray(policies.release_rules) ? policies.release_rules : []),
        ]
          .map((rr, index) => ({ rr, index }))
          .sort(
            (a, b) =>
              (a.rr.priority ?? 0) - (b.rr.priority ?? 0) ||
              (a.rr.created_at ?? 0) - (b.rr.created_at ?? 0) ||
              a.index - b.index
          );
        for (const { rr } of sortedRelease) {
          releaseRows.push({
            field_mapping_version_id: v.id,
            release_id: rr.id,
            destination_type: rr.destination_type,
            destination_id: rr.destination_id ?? null,
            source_ref_json: rr.source_ref_json,
            release_action: rr.release_action,
            legal_basis: rr.legal_basis ?? null,
            purpose: rr.purpose ?? null,
            condition_json: rr.condition_json ?? null,
            priority: rr.priority ?? 0,
          });
        }

        const sortedConflict = [
          ...(Array.isArray(policies.conflict_rules) ? policies.conflict_rules : []),
        ]
          .map((cr, index) => ({ cr, index }))
          .sort((a, b) => (a.cr.created_at ?? 0) - (b.cr.created_at ?? 0) || a.index - b.index);
        for (const { cr } of sortedConflict) {
          conflictRows.push({
            field_mapping_version_id: v.id,
            conflict_id: cr.id,
            target_ref_json: cr.target_ref_json,
            conflict_strategy: cr.conflict_strategy,
            source_priority_json: cr.source_priority_json ?? null,
            condition_json: cr.condition_json ?? null,
          });
        }
      }
    }
    const summariesByVersion = new Map<
      string,
      {
        source: boolean;
        destination: boolean;
        sourceProfileIds: Set<string>;
        destinationProfileIds: Set<string>;
        rules: Map<
          string,
          {
            output?: MappingValueReference;
            targetRef?: Record<string, unknown>;
            outputEdgeId: string | null;
            outputStepId: string | null;
            id: string;
            ruleKey: string;
            ruleKind: string;
            action: string;
            priority: number;
            scope: Record<string, unknown>;
            condition: Record<string, unknown>;
            metadata: Record<string, unknown>;
            edges: Array<{
              id: string;
              sourceRef: Record<string, unknown>;
              targetRef: Record<string, unknown>;
              edgeKind: string;
              displayOrder: number;
            }>;
            transforms: Array<{
              inputs: MappingValueReference[];
              id: string;
              /** The step's own output target (a step with no input edge), else null. */
              targetRef: Record<string, unknown> | null;
              stepOrder: number;
              operation: string;
              parameters: Record<string, unknown>;
            }>;
            validationRules: Array<{
              id: string;
              ruleId: string | null;
              targetRef: Record<string, unknown>;
              validationKind: string;
              severity: string;
              parameters: Record<string, unknown>;
            }>;
          }
        >;
        releaseRules: Array<{
          id: string;
          destinationType: string;
          destinationId: string | null;
          sourceRef: Record<string, unknown>;
          releaseAction: string;
          legalBasis: string | null;
          purpose: string | null;
          condition: Record<string, unknown>;
          priority: number;
        }>;
        conflictRules: Array<{
          id: string;
          targetRef: Record<string, unknown>;
          conflictStrategy: string;
          sourcePriority: unknown[];
          condition: Record<string, unknown>;
        }>;
      }
    >();
    for (const row of ruleRows) {
      if (typeof row.rule_kind !== 'string') continue;
      const summary = summariesByVersion.get(row.field_mapping_version_id) ?? {
        source: false,
        destination: false,
        sourceProfileIds: new Set<string>(),
        destinationProfileIds: new Set<string>(),
        rules: new Map(),
        releaseRules: [],
        conflictRules: [],
      };
      if (row.rule_kind.includes('source')) summary.source = true;
      if (row.rule_kind.includes('destination') || row.rule_kind.includes('release')) {
        summary.destination = true;
      }
      for (const profileId of profileIdsFromFieldMappingRefs(
        row.source_ref_json,
        row.target_ref_json
      )) {
        if (
          profileId.startsWith('source-profile-') ||
          profileId.startsWith('source_profile_') ||
          profileId.startsWith('external-source-')
        ) {
          summary.sourceProfileIds.add(normalizeSourceProfileReference(profileId));
        }
        if (
          profileId.startsWith('destination-profile-') ||
          profileId.startsWith('destination_profile_') ||
          profileId.startsWith('protocol-destination-')
        ) {
          summary.destinationProfileIds.add(normalizeDestinationProfileReference(profileId));
        }
      }
      const rule = summary.rules.get(row.rule_id) ?? {
        id: row.rule_id,
        targetRef: row.rule_target_ref_json
          ? parseJsonObject(row.rule_target_ref_json, {})
          : undefined,
        outputEdgeId: row.output_edge_id,
        outputStepId: row.output_step_id,
        ruleKey: row.rule_key,
        ruleKind: row.rule_kind,
        action: row.action,
        priority: row.priority,
        scope: parseJsonObject(row.scope_json ?? '{}', {}),
        condition: parseJsonObject(row.condition_json ?? '{}', {}),
        metadata: parseJsonObject(row.metadata_json ?? '{}', {}),
        edges: [],
        transforms: [],
        validationRules: [],
      };
      if (row.edge_id && row.source_ref_json && row.target_ref_json) {
        rule.edges.push({
          id: row.edge_id,
          sourceRef: parseJsonObject(row.source_ref_json, {}),
          targetRef: parseJsonObject(row.target_ref_json, {}),
          edgeKind: row.edge_kind ?? 'direct',
          displayOrder: row.display_order ?? 0,
        });
      }
      summary.rules.set(row.rule_id, rule);
      summariesByVersion.set(row.field_mapping_version_id, summary);
    }
    for (const row of transformRows) {
      const summary = summariesByVersion.get(row.field_mapping_version_id);
      const rule = summary?.rules.get(row.rule_id);
      if (!summary || !rule) continue;
      // A step with no input edge names its own output target, and so the profile it releases into.
      for (const profileId of profileIdsFromFieldMappingRefs(null, row.target_ref_json ?? null)) {
        if (
          profileId.startsWith('destination-profile-') ||
          profileId.startsWith('destination_profile_') ||
          profileId.startsWith('protocol-destination-')
        ) {
          summary.destinationProfileIds.add(normalizeDestinationProfileReference(profileId));
        }
      }
      rule.transforms.push({
        id: row.transform_id,
        inputs: [],
        targetRef: row.target_ref_json ? parseJsonObject(row.target_ref_json, {}) : null,
        stepOrder: row.step_order,
        operation: row.operation,
        parameters: parseJsonObject(row.parameters_json ?? '{}', {}),
      });
    }
    for (const row of validationRows) {
      const summary = summariesByVersion.get(row.field_mapping_version_id);
      const rule = row.rule_id ? summary?.rules.get(row.rule_id) : null;
      if (!summary || !rule) continue;
      rule.validationRules.push({
        id: row.validation_id,
        ruleId: row.rule_id,
        targetRef: parseJsonObject(row.target_ref_json, {}),
        validationKind: row.validation_kind,
        severity: row.severity,
        parameters: parseJsonObject(row.parameters_json ?? '{}', {}),
      });
    }
    for (const row of releaseRows) {
      const summary = summariesByVersion.get(row.field_mapping_version_id);
      if (!summary) continue;
      summary.destination = true;
      if (row.destination_id && isDestinationProfileMappingReference(row.destination_id)) {
        summary.destinationProfileIds.add(normalizeDestinationProfileReference(row.destination_id));
      }
      summary.releaseRules.push({
        id: row.release_id,
        destinationType: row.destination_type,
        destinationId: row.destination_id,
        sourceRef: parseJsonObject(row.source_ref_json, {}),
        releaseAction: row.release_action,
        legalBasis: row.legal_basis,
        purpose: row.purpose,
        condition: parseJsonObject(row.condition_json ?? '{}', {}),
        priority: row.priority,
      });
    }
    for (const row of conflictRows) {
      const summary = summariesByVersion.get(row.field_mapping_version_id);
      if (!summary) continue;
      summary.conflictRules.push({
        id: row.conflict_id,
        targetRef: parseJsonObject(row.target_ref_json, {}),
        conflictStrategy: row.conflict_strategy,
        sourcePriority: parseJsonUnknownArray(row.source_priority_json),
        condition: parseJsonObject(row.condition_json ?? '{}', {}),
      });
    }
    for (const summary of summariesByVersion.values()) {
      for (const rule of summary.rules.values()) {
        const edgeIds = rule.edges.map((edge) => edge.id);
        const stepIds = rule.transforms.map((step) => step.id);
        if (rule.outputEdgeId !== null || rule.outputStepId !== null) {
          rule.output = readMappingReference(
            { edge_id: rule.outputEdgeId, input_step_id: rule.outputStepId },
            edgeIds,
            stepIds
          );
        } else if (edgeIds.length || stepIds.length) {
          throw badRequest('invalid_reference: stored rule output is missing');
        }
        rule.transforms.forEach((step, index) => {
          const refs = inputRows.filter((row) => row.step_id === step.id);
          step.inputs = refs.map((ref, position) => {
            if (ref.position !== position)
              throw badRequest('invalid_reference: input positions must be contiguous');
            return readMappingReference(ref, edgeIds, stepIds, index);
          });
        });
        try {
          assertMappingGraphContract(
            {
              ruleKey: rule.ruleKey,
              ruleKind: rule.ruleKind,
              action: rule.action,
              targetRef: rule.targetRef,
              edges: rule.edges,
              transforms: rule.transforms.map(({ operation, parameters, inputs }) => ({
                operation,
                parameters,
                inputs,
              })),
              output: rule.output,
            },
            'stored_rule'
          );
        } catch {
          throw badRequest('invalid_transform: stored graph is invalid');
        }
      }
    }
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      fieldMappingSetId: row.field_mapping_set_id,
      versionLabel: row.version_label,
      lifecycleState: row.lifecycle_state,
      fieldMappingHash: row.field_mapping_hash,
      compatibilityRange: row.compatibility_range,
      authorId: row.author_id,
      publishedAt: row.published_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      directions: {
        source: summariesByVersion.get(row.id)?.source ?? false,
        destination: summariesByVersion.get(row.id)?.destination ?? false,
      },
      sourceProfileIds: [...(summariesByVersion.get(row.id)?.sourceProfileIds ?? [])],
      destinationProfileIds: [...(summariesByVersion.get(row.id)?.destinationProfileIds ?? [])],
      rules: [...(summariesByVersion.get(row.id)?.rules.values() ?? [])],
      releaseRules: summariesByVersion.get(row.id)?.releaseRules ?? [],
      conflictRules: summariesByVersion.get(row.id)?.conflictRules ?? [],
      latestSnapshot: row.snapshot_id
        ? {
            id: row.snapshot_id,
            catalogVersionId: row.snapshot_catalog_version_id,
            lifecycleState: row.snapshot_lifecycle_state,
            compiledAt: row.snapshot_compiled_at,
          }
        : null,
    }));
  }

  async createFieldMappingVersion(
    tenantId: string,
    fieldMappingSetId: string,
    input: CreateFieldMappingVersionRequest,
    options: {
      /** The ID, when the caller must know it before the write (to clean up after). */
      versionId?: string;
      /**
       * Stores it as one that is not a version of the set yet: no read takes it for what the set
       * is now until the batch that confirms the save publishes it or puts it in use.
       */
      unconfirmed?: boolean;
    } = {}
  ) {
    validateRequiredString(fieldMappingSetId, 'fieldMappingSetId');
    await this.assertFieldMappingVersionShape(tenantId, input);

    const fieldMappingSet = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
    if (!fieldMappingSet) {
      throw notFound('field mapping set not found');
    }
    await this.assertMappingRequiredSourceFieldsConnected(tenantId, input);
    const existingVersion = await this.adapter.queryOne<{ id: string }>(
      `SELECT id FROM field_mapping_versions
        WHERE tenant_id = ? AND field_mapping_set_id = ? AND version_label = ?`,
      [tenantId, fieldMappingSetId, input.versionLabel]
    );
    if (existingVersion) {
      throw conflict('field mapping version label already exists');
    }

    if (input.rules.some((rule) => rule.transforms?.some((step) => step.operation === 'hash'))) {
      await provisionMappingHashKey(this.requireLogEnvironment(), tenantId, input.rules);
    }
    const now = this.now();
    const versionId = options.versionId ?? createId('field_mapping_version');
    const lifecycleState = options.unconfirmed ? UNCONFIRMED_VERSION : 'draft';
    const fieldMappingHash = await hashStableJson({
      fieldMappingSetId,
      versionLabel: input.versionLabel,
      rules: input.rules,
    });
    const { authoringGraph, policies } = this.buildStoredVersionPayload(input.rules, now);
    assertStoredAuthoringGraphInvariants(authoringGraph);

    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO field_mapping_versions (
          id, tenant_id, field_mapping_set_id, version_label, lifecycle_state, field_mapping_hash,
          compatibility_range, author_id, authoring_graph_json, policies_json, published_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          versionId,
          tenantId,
          fieldMappingSetId,
          input.versionLabel,
          lifecycleState,
          fieldMappingHash,
          input.compatibilityRange ?? null,
          input.authorId ?? null,
          stableJson(authoringGraph),
          stableJson(policies),
          null,
          now,
          now,
        ]
      );
    });

    return {
      id: versionId,
      tenantId,
      fieldMappingSetId,
      versionLabel: input.versionLabel,
      lifecycleState,
      fieldMappingHash,
      compatibilityRange: input.compatibilityRange ?? null,
    };
  }

  /**
   * What a version's content has to be before it is stored (its shape, its size, and for a
   * platform set what the platform may hold). The version create and the set facade
   * (`identity-mapping-set-facade.ts`) judge a version by this one check.
   */
  async assertFieldMappingVersionShape(
    tenantId: string,
    input: CreateFieldMappingVersionRequest
  ): Promise<void> {
    validateRequiredString(input.versionLabel, 'versionLabel');
    if (!Array.isArray(input.rules)) {
      throw badRequest('rules must be an array');
    }
    if (
      input.sourceProfileIds !== undefined &&
      (!Array.isArray(input.sourceProfileIds) ||
        input.sourceProfileIds.some(
          (profileId) => typeof profileId !== 'string' || !profileId.trim()
        ))
    ) {
      throw badRequest('sourceProfileIds must be an array of non-empty strings');
    }
    assertFieldMappingVersionRequestSafe(input);
    if (tenantId === PLATFORM_MAPPING_TENANT_ID) {
      const violation = findPlatformMappingVersionViolation(input.rules, input.sourceProfileIds);
      if (violation) throw badRequest(violation);
      await this.assertPlatformReleaseDestinationProfile(
        tenantId,
        input.rules.flatMap((rule) => (rule.edges ?? []).map((edge) => edge.targetRef)),
        false
      );
    }
  }

  async assertMappingRequiredSourceFieldsConnected(
    tenantId: string,
    input: CreateFieldMappingVersionRequest
  ): Promise<void> {
    const sourceRefs = input.rules.flatMap((rule) =>
      (rule.edges ?? []).map((edge) => edge.sourceRef)
    );
    const profileRefs = new Set(input.sourceProfileIds ?? []);
    for (const sourceRef of sourceRefs) {
      const profileId = readStringValue(sourceRef.profileId);
      if (profileId && isSourceProfileMappingReference(profileId)) {
        profileRefs.add(profileId);
      }
    }
    if (profileRefs.size === 0) return;

    const rows = await this.adapter.query<{
      id: string;
      profile_key: string;
      source_type: string;
      schema_json: string | null;
    }>(
      `SELECT p.id, p.profile_key, p.profile_type AS source_type, v.schema_json
         FROM mapping_profiles p
         LEFT JOIN mapping_profile_versions v
           ON v.version_kind = 'source_version'
          AND v.id = COALESCE(
            (
              SELECT latest.id
                FROM mapping_profile_versions latest
               WHERE latest.tenant_id = p.tenant_id
                 AND latest.version_kind = 'source_version'
                 AND latest.profile_id = p.id
               ORDER BY latest.updated_at DESC, latest.created_at DESC, latest.id DESC
               LIMIT 1
            ),
            p.active_version_id
          )
        WHERE p.tenant_id = ? AND p.profile_kind = 'source'`,
      [tenantId]
    );

    const missing: string[] = [];
    for (const profileRef of profileRefs) {
      if (!isSourceProfileMappingReference(profileRef)) continue;
      const candidates = sourceProfileReferenceCandidates(profileRef);
      const profile = rows.find((row) => candidates.includes(row.id));
      if (!profile?.schema_json) {
        throw badRequest(`source profile referenced by mapping was not found: ${profileRef}`);
      }
      const schema = parseJsonObject(profile.schema_json, {});
      const requiredFields = mappingRequiredSourceFields(schema);
      if (requiredFields.length === 0) continue;

      const connectedPaths = new Set(
        sourceRefs.flatMap((sourceRef) => {
          const sourceRefProfileId = readStringValue(sourceRef.profileId);
          if (
            sourceRefProfileId &&
            !sourceProfileReferenceCandidates(sourceRefProfileId).includes(profile.id)
          ) {
            return [];
          }
          if (!sourceRefProfileId && profileRefs.size > 1) return [];
          const path = readStringValue(sourceRef.path);
          return path ? [path] : [];
        })
      );
      for (const field of requiredFields) {
        if (!field.aliases.some((alias) => connectedPaths.has(alias))) {
          missing.push(`${profile.profile_key}:${field.displayName}`);
        }
      }
    }

    if (missing.length > 0) {
      throw badRequest(`mapping-required source fields are not connected: ${missing.join(', ')}`);
    }
  }

  async publishFieldMappingVersion(
    tenantId: string,
    fieldMappingSetId: string,
    fieldMappingVersionId: string
  ) {
    const version = await this.getFieldMappingVersion(
      tenantId,
      fieldMappingSetId,
      fieldMappingVersionId
    );
    if (!version) {
      throw notFound('field mapping version not found');
    }
    const now = this.now();
    await this.adapter.execute(
      `UPDATE field_mapping_versions
          SET lifecycle_state = ?, published_at = ?, updated_at = ?
        WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
      ['published', now, now, tenantId, fieldMappingSetId, fieldMappingVersionId]
    );
    return {
      id: fieldMappingVersionId,
      tenantId,
      fieldMappingSetId,
      lifecycleState: 'published',
      publishedAt: now,
    };
  }

  async compileFieldMappingVersion(
    tenantId: string,
    fieldMappingSetId: string,
    fieldMappingVersionId: string,
    input: CompileFieldMappingRequest
  ) {
    validateRequiredString(input.catalogVersionId, 'catalogVersionId');
    // Read destination-owned restore provenance from the primary, never from uploaded snapshots.
    const version = await this.adapter.queryOne<FieldMappingVersionRow>(
      `SELECT * FROM field_mapping_versions
        WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
      [tenantId, fieldMappingSetId, fieldMappingVersionId],
      { consistencyClass: 'primary_required' }
    );
    if (!version) {
      throw notFound('field mapping version not found');
    }
    const catalogVersion = await this.getCatalogVersion(tenantId, input.catalogVersionId);
    if (!catalogVersion) {
      throw notFound('catalog version not found');
    }
    assertNoSensitiveMetadata(input.metadata, 'metadata');
    if (tenantId === PLATFORM_MAPPING_TENANT_ID) {
      await this.assertPlatformMappingCompilable(
        tenantId,
        fieldMappingVersionId,
        catalogVersion.id
      );
    }

    const now = this.now();
    const mappingGraph: unknown = buildMappingGraphMaterialFromAuthoringGraph(
      parseStoredAuthoringGraph(version.authoring_graph_json)
    );
    // Imported authoring/catalog hashes cannot prove the original policy. Keep the restore
    // boundary permanent for this version and issue a fresh pin on every subsequent compile.
    const snapshotId = createId('mapping_snapshot');
    const graphId = createId('dependency_graph');
    const dependencyGraph = {
      ...(version.restore_id
        ? { restoreId: version.restore_id, restoredCompilationId: snapshotId }
        : {}),
      mappingGraph,
      fieldMappingVersionId,
      fieldMappingHash: version.field_mapping_hash,
      catalogVersionId: catalogVersion.id,
      catalogHash: catalogVersion.bundle_hash,
      trustContextSnapshotId: null,
    };
    const graphHash = await hashStableJson(dependencyGraph);
    const compatibilityRange =
      input.compatibilityRange ?? version.compatibility_range ?? catalogVersion.compatibility_range;
    const snapshotHash = await hashStableJson({
      type: 'compiled_mapping_snapshot',
      dependencyGraph,
      compatibilityRange,
    });
    const nextDependencyGraphs: StoredDependencyGraphSnapshot[] = [
      ...parseStoredJsonArray<StoredDependencyGraphSnapshot>(version.dependency_graphs_json),
      {
        id: graphId,
        snapshot_hash: graphHash,
        graph_json: stableJson(dependencyGraph),
        created_at: now,
      },
    ];
    const nextCompiledSnapshots: StoredCompiledMappingSnapshot[] = [
      ...parseStoredJsonArray<StoredCompiledMappingSnapshot>(version.compiled_snapshots_json),
      {
        id: snapshotId,
        catalog_version_id: catalogVersion.id,
        snapshot_hash: snapshotHash,
        compatibility_range: compatibilityRange ?? null,
        artifact_ref: input.artifactRef ?? null,
        lifecycle_state: 'draft',
        compiled_at: now,
        activated_at: null,
        expires_at: null,
        metadata_json: stableJson({
          ...(input.metadata ?? {}),
          dependencyGraphId: graphId,
          loadTimeHashVerified: true,
          snapshotPinState: 'compiled',
        }),
      },
    ];
    const hasActiveSnapshot = nextCompiledSnapshots.some((s) => s.lifecycle_state === 'active');
    await this.adapter.execute(
      `UPDATE field_mapping_versions
          SET dependency_graphs_json = ?,
              compiled_snapshots_json = ?,
              catalog_version_id = CASE WHEN active_snapshot_id IS NULL THEN ? ELSE catalog_version_id END,
              compiled_snapshot_hash = CASE WHEN active_snapshot_id IS NULL THEN ? ELSE compiled_snapshot_hash END,
              compiled_snapshot_state = ?,
              updated_at = ?
        WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
      [
        stableJson(nextDependencyGraphs),
        stableJson(nextCompiledSnapshots),
        catalogVersion.id,
        snapshotHash,
        hasActiveSnapshot ? 'active' : 'draft',
        now,
        tenantId,
        fieldMappingSetId,
        fieldMappingVersionId,
      ]
    );

    return {
      id: snapshotId,
      tenantId,
      fieldMappingVersionId,
      catalogVersionId: catalogVersion.id,
      snapshotHash,
      dependencyGraphId: graphId,
      lifecycleState: 'draft',
    };
  }

  /**
   * A statement that fails the batch it starts unless `holds` is true of the set's row. D1 does not
   * stop a batch on an update that changed no row, so the check writes the row's revision back to
   * itself, or NULL where it does not hold, which the column refuses on every engine: the whole
   * batch is undone. Being a write it also holds the row until the batch ends, so where writes run
   * side by side the second one judges by what the first one left. That goes for the row's own
   * columns only: where the statement had to wait, PostgreSQL still reads other tables as they were
   * when it began. So what a change is decided on is compared by `revision`, which every committed
   * change of the set moves, and a read of another table counts only for what moved the revision
   * when it was written. A set that is gone fails the batch by its row count.
   */
  private fieldMappingSetCheck(
    tenantId: string,
    fieldMappingSetId: string,
    holds: { sql: string; params: unknown[] }
  ): PreparedStatement {
    return {
      sql: `UPDATE field_mapping_sets
               SET revision = CASE WHEN ${holds.sql} THEN revision ELSE NULL END
             WHERE tenant_id = ? AND id = ? AND is_template = 0`,
      params: [...holds.params, tenantId, fieldMappingSetId],
      expectedRowsAffected: 1,
    };
  }

  /**
   * The check that the set is as the caller decided on (its revision, and the version in use;
   * `null`: none), and that no connection is being bound to it. A hold counts when it had not run
   * out at `decidedAt`, which is before the caller looked for what names the set: one that had was
   * of a binding that was settled by then, so that look saw it. A hold comes with the revision that
   * put the set in use and goes with another, so who has the revision right also sees the hold.
   */
  private expectedActiveVersionGuard(
    tenantId: string,
    fieldMappingSetId: string,
    expectedVersionId: string | null,
    expectedRevision: number,
    hold: { decidedAt: number; holderId?: string }
  ): PreparedStatement {
    return this.fieldMappingSetCheck(tenantId, fieldMappingSetId, {
      sql: `COALESCE(active_version_id, '') = ? AND revision = ? AND NOT EXISTS (${BINDING_HELD})`,
      params: [
        expectedVersionId ?? '',
        expectedRevision,
        ...this.bindingHeldParams(tenantId, fieldMappingSetId, hold),
      ],
    });
  }

  private bindingHeldParams(
    tenantId: string,
    fieldMappingSetId: string,
    hold: { decidedAt: number; holderId?: string }
  ): unknown[] {
    return [tenantId, bindingHoldKey(fieldMappingSetId), hold.decidedAt, hold.holderId ?? ''];
  }

  /** After a failed batch: whether the check it started with is one that no longer holds. */
  private async setChangedSince(
    tenantId: string,
    set: FieldMappingSetRow,
    expected: {
      expectedRevision: number;
      expectedActiveVersionId: string | null;
      decidedAt: number;
      holderId?: string;
    }
  ): Promise<boolean> {
    if (
      Number(set.revision ?? 0) !== expected.expectedRevision ||
      (set.active_version_id ?? null) !== expected.expectedActiveVersionId
    )
      return true;
    const held = await this.adapter.queryOne<{ held: number }>(
      BINDING_HELD,
      this.bindingHeldParams(tenantId, set.id, expected)
    );
    return held !== null;
  }

  /**
   * Applies a batch that starts with one of these checks. Where the change commits with its audit
   * record (`commit`), the record is in the same batch, and so is the fence of the sign-ins when
   * the change is one they are judged by: moved first, so that writes that take part queue there.
   */
  private async applyCheckedBatch(
    statements: PreparedStatement[],
    commit: MappingChangeCommit | undefined,
    changes: readonly AdminSignInRowChange[],
    check: () => Promise<'done' | 'conflict' | 'not_done'>
  ): Promise<void> {
    const prepared = await commit?.prepare(changes);
    try {
      if (prepared) {
        await this.adapter.batch([...prepared.first, ...statements, ...prepared.last], {
          retry: false,
        });
      } else {
        await this.adapter.batch(statements);
      }
    } catch (error) {
      if (await prepared?.overtaken(error))
        throw conflict('Another change was saved at the same time; nothing was changed');
      await this.settleFailedBatch(error, check);
    }
    try {
      await prepared?.confirm();
    } catch (error) {
      throw new MappingSaveOutcomeUnknownError(error);
    }
  }

  private async currentActiveVersionId(
    tenantId: string,
    fieldMappingSetId: string
  ): Promise<string | null> {
    const row = await this.adapter.queryOne<{
      active_version_id?: string | null;
      activations_json?: string | null;
    }>(
      `SELECT active_version_id, activations_json FROM field_mapping_sets
        WHERE tenant_id = ? AND id = ? AND is_template = 0`,
      [tenantId, fieldMappingSetId]
    );
    if (!row) return null;
    if (row.active_version_id) return row.active_version_id;
    const active = [...parseStoredJsonArray<StoredFieldMappingActivation>(row.activations_json)]
      .filter((item) => item.lifecycle_state === 'active')
      .sort(
        (a, b) =>
          (b.activated_at ?? 0) - (a.activated_at ?? 0) ||
          (b.created_at ?? 0) - (a.created_at ?? 0) ||
          String(b.id ?? '').localeCompare(String(a.id ?? ''))
      )[0];
    return active?.field_mapping_version_id ?? null;
  }

  /** The statement that gives the set a new name and description, in the batch that confirms the save. */
  private setDetailsStatement(
    tenantId: string,
    fieldMappingSetId: string,
    details: { displayName: string; description: string | null },
    now: number
  ): { sql: string; params: unknown[] } {
    return {
      sql: `UPDATE field_mapping_sets SET display_name = ?, description = ?, updated_at = ?
             WHERE tenant_id = ? AND id = ? AND is_template = 0`,
      params: [details.displayName, details.description, now, tenantId, fieldMappingSetId],
    };
  }

  /**
   * The statement that makes the version of a save one of the set's, in the batch that confirms
   * the save: from then on it is what a set that is off is now.
   */
  private publishStatement(
    tenantId: string,
    fieldMappingSetId: string,
    fieldMappingVersionId: string,
    now: number
  ): PreparedStatement {
    return {
      sql: `UPDATE field_mapping_versions
               SET lifecycle_state = ?, published_at = ?, updated_at = ?
             WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
      params: ['published', now, now, tenantId, fieldMappingSetId, fieldMappingVersionId],
      expectedRowsAffected: 1,
    };
  }

  /**
   * A batch the facade wrote guarded failed with an error. The error does not say whether the
   * batch was applied (a database can commit and lose the answer, and the D1 adapter then applies
   * the batch again, which this guard refuses), so the state is looked at: if the batch's own mark
   * is there it was done, and the write stands; if the set is in the state of someone else's save
   * it was not done and this is a conflict; if it is as before, the batch changed nothing and the
   * error stands. If the state cannot be read, the outcome is not known.
   */
  private async settleFailedBatch(
    error: unknown,
    check: () => Promise<'done' | 'conflict' | 'not_done'>
  ): Promise<void> {
    let verdict: 'done' | 'conflict' | 'not_done';
    try {
      verdict = await check();
    } catch {
      throw new MappingSaveOutcomeUnknownError(error);
    }
    if (verdict === 'done') return;
    if (verdict === 'conflict')
      throw conflict('The Mapping Set was changed while it was being saved');
    throw error;
  }

  /**
   * The facade's last write for a set that stays off: a batch that checks that the set is still as
   * the save found it (its revision, and nothing in use), moves the revision, publishes the save's
   * version, and writes the name and description. Without the check a save that is overtaken by another would succeed and mix its
   * name with the other's content; without the move the other would not see that it was overtaken.
   */
  async confirmUnchangedOffSet(
    tenantId: string,
    fieldMappingSetId: string,
    input: {
      /** The set's revision when the save looked. */
      expectedRevision: number;
      /** The version the save made: what the set is from this batch on. */
      savedVersionId: string;
      decidedAt?: number;
      setDetails?: { displayName: string; description: string | null };
      commit?: MappingChangeCommit;
    }
  ): Promise<void> {
    const now = this.now();
    const expected = {
      expectedRevision: input.expectedRevision,
      expectedActiveVersionId: null,
      decidedAt: input.decidedAt ?? now,
    };
    await this.applyCheckedBatch(
      [
        this.expectedActiveVersionGuard(
          tenantId,
          fieldMappingSetId,
          null,
          input.expectedRevision,
          expected
        ),
        {
          sql: `UPDATE field_mapping_sets SET revision = revision + 1, updated_at = ?
                 WHERE tenant_id = ? AND id = ? AND is_template = 0`,
          params: [now, tenantId, fieldMappingSetId],
        },
        this.publishStatement(tenantId, fieldMappingSetId, input.savedVersionId, now),
        ...(input.setDetails
          ? [this.setDetailsStatement(tenantId, fieldMappingSetId, input.setDetails, now)]
          : []),
      ],
      input.commit,
      [],
      async () => {
        const set = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
        if (!set) return 'conflict';
        // The next revision, at this save's time and with nothing in use: this save's own mark.
        if (
          Number(set.revision ?? 0) === input.expectedRevision + 1 &&
          Number(set.updated_at) === now &&
          (set.active_version_id ?? null) === null
        )
          return 'done';
        return (await this.setChangedSince(tenantId, set, expected)) ? 'conflict' : 'not_done';
      }
    );
  }

  async activateFieldMappingVersion(
    tenantId: string,
    fieldMappingSetId: string,
    fieldMappingVersionId: string,
    input: ActivateFieldMappingRequest,
    /**
     * What the set facade adds (the endpoints of the five steps do not): the version in use that
     * the activation was decided against (`null`: none), checked again under the lock and inside
     * the batch that switches, and the name and description confirmed by the same batch.
     */
    options: {
      expectedActiveVersionId?: string | null;
      /** The set's revision that version was read with; only with `expectedActiveVersionId`. */
      expectedRevision?: number;
      /** When the caller began, before it looked at what names the set. */
      decidedAt?: number;
      setDetails?: { displayName: string; description: string | null };
      /** Commits the switch with its audit record; only with `expectedActiveVersionId`. */
      commit?: MappingChangeCommit;
      /** Keeps the set in use until a connection is bound to it; with `expectedActiveVersionId`. */
      bindingHold?: MappingBindingHold;
    } = {}
  ) {
    const decidedAt = options.decidedAt ?? this.now();
    validateRequiredString(input.snapshotId, 'snapshotId');
    let activationScope = input.activationScope;
    const sharedSamlFacadeScope =
      options.expectedActiveVersionId !== undefined &&
      isRecord(activationScope) &&
      Object.keys(activationScope).length === 2 &&
      activationScope.protocol === 'saml' &&
      activationScope.role === 'idp';
    if (tenantId === PLATFORM_MAPPING_TENANT_ID && !sharedSamlFacadeScope) {
      // Legacy platform OIDC activations stay empty. The facade's SAML scope still applies to
      // every tenant and SP; only the protocol and release role are constrained.
      const normalized = normalizePlatformActivationScope(input.activationScope, tenantId);
      if ('violation' in normalized) throw badRequest(normalized.violation);
      activationScope = normalized.scope;
    }
    const version = await this.getFieldMappingVersion(
      tenantId,
      fieldMappingSetId,
      fieldMappingVersionId
    );
    if (!version) {
      throw notFound('field mapping version not found');
    }
    const snapshot = await this.getSnapshot(tenantId, fieldMappingVersionId, input.snapshotId);
    if (!snapshot) {
      throw notFound('compiled snapshot not found');
    }
    await this.assertSensitiveMappingReleaseSafety(
      tenantId,
      fieldMappingVersionId,
      snapshot.catalog_version_id
    );
    if (tenantId === PLATFORM_MAPPING_TENANT_ID && snapshot.catalog_version_id) {
      // The rows may have changed since the snapshot was compiled: judge them again.
      await this.assertPlatformMappingCompilable(
        tenantId,
        fieldMappingVersionId,
        snapshot.catalog_version_id
      );
    }
    const now = this.now();
    // A save that decided against a version in use (the facade) is not let through the
    // already-active path: that path checks nothing and keeps the scope of whoever activated.
    if (snapshot.lifecycle_state === 'active' && options.expectedActiveVersionId === undefined) {
      const preSet = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
      const existingActivation = parseStoredJsonArray<StoredFieldMappingActivation>(
        preSet?.activations_json
      ).find(
        (item) =>
          item.field_mapping_version_id === fieldMappingVersionId &&
          item.lifecycle_state === 'active'
      );
      if (existingActivation) {
        const otherVersions = await this.adapter.query<FieldMappingVersionRow>(
          `SELECT * FROM field_mapping_versions
            WHERE tenant_id = ? AND field_mapping_set_id = ? AND id <> ?`,
          [tenantId, fieldMappingSetId, fieldMappingVersionId]
        );
        const otherRetireStatements = otherVersions
          .filter(
            (v) =>
              v.lifecycle_state === 'active' ||
              v.compiled_snapshot_state === 'active' ||
              parseStoredJsonArray<StoredCompiledMappingSnapshot>(v.compiled_snapshots_json).some(
                (s) => s.lifecycle_state === 'active'
              )
          )
          .map((v) => {
            const retiredSnapshots = parseStoredJsonArray<StoredCompiledMappingSnapshot>(
              v.compiled_snapshots_json
            ).map((s) =>
              s.lifecycle_state === 'active'
                ? { ...s, lifecycle_state: 'retired', activated_at: now }
                : s
            );
            return {
              sql: `UPDATE field_mapping_versions
                       SET lifecycle_state = ?,
                           compiled_snapshots_json = ?,
                           active_snapshot_id = NULL,
                           compiled_snapshot_state = CASE WHEN compiled_snapshot_state = 'active' THEN 'retired' ELSE compiled_snapshot_state END,
                           updated_at = ?
                     WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
              params: [
                v.lifecycle_state === 'active' ? 'published' : v.lifecycle_state,
                stableJson(retiredSnapshots),
                now,
                tenantId,
                fieldMappingSetId,
                v.id,
              ],
            };
          });
        await this.adapter.batch([
          ...otherRetireStatements,
          {
            sql: `UPDATE field_mapping_versions
                SET lifecycle_state = ?, active_snapshot_id = ?, compiled_snapshot_state = 'active', updated_at = ?
              WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
            params: [
              'active',
              input.snapshotId,
              now,
              tenantId,
              fieldMappingSetId,
              fieldMappingVersionId,
            ],
          },
          {
            sql: `UPDATE field_mapping_sets
                SET lifecycle_state = ?, active_version_id = ?, updated_at = ?
              WHERE tenant_id = ? AND id = ? AND is_template = 0`,
            params: ['active', fieldMappingVersionId, now, tenantId, fieldMappingSetId],
          },
          ...(options.setDetails
            ? [this.setDetailsStatement(tenantId, fieldMappingSetId, options.setDetails, now)]
            : []),
        ]);
        return {
          id: existingActivation.id,
          tenantId,
          fieldMappingSetId,
          fieldMappingVersionId,
          snapshotId: input.snapshotId,
          lifecycleState: 'active',
          alreadyActive: true,
        };
      }
      // A snapshot without an activation is not live. Continue through the normal activation
      // transaction so the complete activation record is restored.
    }

    const holderId = input.holderId ?? createId('activation_holder');
    const leaseKey = `field_mapping:${fieldMappingSetId}:activate`;
    await this.acquireActivationLease(tenantId, leaseKey, holderId, now);

    const expectActive = options.expectedActiveVersionId;
    if (
      expectActive !== undefined &&
      (await this.currentActiveVersionId(tenantId, fieldMappingSetId)) !== expectActive
    ) {
      // Looked at with the lock held: whoever switched the set before us has finished.
      throw conflict('The Mapping Set was changed while it was being saved');
    }

    const [freshSet, allVersions] = await Promise.all([
      this.getFieldMappingSet(tenantId, fieldMappingSetId),
      this.adapter.query<FieldMappingVersionRow>(
        `SELECT * FROM field_mapping_versions WHERE tenant_id = ? AND field_mapping_set_id = ?`,
        [tenantId, fieldMappingSetId]
      ),
    ]);
    const currentRevision = options.expectedRevision ?? Number(freshSet?.revision ?? 0);
    const activationId = createId('mapping_activation');
    const nextActivations: StoredFieldMappingActivation[] = [
      ...parseStoredJsonArray<StoredFieldMappingActivation>(freshSet?.activations_json).map(
        (item) =>
          item.lifecycle_state === 'active'
            ? { ...item, lifecycle_state: 'retired', active_until: now, updated_at: now }
            : item
      ),
      {
        id: activationId,
        field_mapping_version_id: fieldMappingVersionId,
        activation_scope_json: stableJson(activationScope),
        lifecycle_state: 'active',
        active_from: now,
        active_until: null,
        activated_at: now,
        created_at: now,
        updated_at: now,
      },
    ];

    const targetVersion = allVersions.find((v) => v.id === fieldMappingVersionId) ?? version;
    const targetSnapshots = parseStoredJsonArray<StoredCompiledMappingSnapshot>(
      targetVersion.compiled_snapshots_json
    ).map((s) => {
      if (s.id === input.snapshotId) {
        return { ...s, lifecycle_state: 'active', activated_at: now };
      }
      if (s.lifecycle_state === 'active') {
        return { ...s, lifecycle_state: 'retired', activated_at: now };
      }
      return s;
    });
    const finalTargetSnapshots = targetSnapshots.some((s) => s.id === input.snapshotId)
      ? targetSnapshots
      : [
          ...targetSnapshots,
          {
            id: snapshot.id,
            catalog_version_id: snapshot.catalog_version_id,
            snapshot_hash: snapshot.snapshot_hash,
            compatibility_range: null,
            artifact_ref: null,
            lifecycle_state: 'active',
            compiled_at: now,
            activated_at: now,
            expires_at: null,
            metadata_json: null,
          },
        ];

    const retiredVersions = allVersions
      .filter(
        (v) =>
          v.id !== fieldMappingVersionId &&
          (v.lifecycle_state === 'active' ||
            v.compiled_snapshot_state === 'active' ||
            parseStoredJsonArray<StoredCompiledMappingSnapshot>(v.compiled_snapshots_json).some(
              (s) => s.lifecycle_state === 'active'
            ))
      )
      .map((v) => ({
        version: v,
        snapshots: parseStoredJsonArray<StoredCompiledMappingSnapshot>(
          v.compiled_snapshots_json
        ).map((s) =>
          s.lifecycle_state === 'active'
            ? { ...s, lifecycle_state: 'retired', activated_at: now }
            : s
        ),
      }));
    const otherVersionStatements = retiredVersions.map(({ version: v, snapshots }) => ({
      sql: `UPDATE field_mapping_versions
                   SET lifecycle_state = ?,
                       compiled_snapshots_json = ?,
                       active_snapshot_id = NULL,
                       compiled_snapshot_state = CASE WHEN compiled_snapshot_state = 'active' THEN 'retired' ELSE compiled_snapshot_state END,
                       updated_at = ?
                 WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
      params: [
        v.lifecycle_state === 'active' ? 'published' : v.lifecycle_state,
        stableJson(snapshots),
        now,
        tenantId,
        fieldMappingSetId,
        v.id,
      ],
    }));

    const activationStatements = [
      ...otherVersionStatements,
      {
        sql: `UPDATE field_mapping_versions
            SET lifecycle_state = ?,
                compiled_snapshots_json = ?,
                active_snapshot_id = ?,
                catalog_version_id = ?,
                compiled_snapshot_hash = ?,
                compiled_snapshot_state = 'active',
                published_at = COALESCE(published_at, ?),
                updated_at = ?
          WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
        params: [
          'active',
          stableJson(finalTargetSnapshots),
          input.snapshotId,
          snapshot.catalog_version_id,
          snapshot.snapshot_hash,
          now,
          now,
          tenantId,
          fieldMappingSetId,
          fieldMappingVersionId,
        ],
      },
      {
        sql: `UPDATE field_mapping_sets
            SET lifecycle_state = ?,
                active_version_id = ?,
                activations_json = ?,
                revision = revision + 1,
                updated_at = ?
          WHERE tenant_id = ? AND id = ? AND is_template = 0`,
        params: [
          'active',
          fieldMappingVersionId,
          stableJson(nextActivations),
          now,
          tenantId,
          fieldMappingSetId,
        ],
      },
      ...(options.setDetails
        ? [this.setDetailsStatement(tenantId, fieldMappingSetId, options.setDetails, now)]
        : []),
    ];
    // What the statements above leave in the columns a sign-in reads the mapping from.
    const activationChanges: AdminSignInRowChange[] = [
      ...retiredVersions.map(({ version: v, snapshots }) =>
        retiredVersionChange(tenantId, v, snapshots)
      ),
      {
        table: 'field_mapping_versions',
        where: {
          tenant_id: tenantId,
          field_mapping_set_id: fieldMappingSetId,
          id: fieldMappingVersionId,
        },
        set: {
          compiled_snapshots_json: stableJson(finalTargetSnapshots),
          active_snapshot_id: input.snapshotId,
          catalog_version_id: snapshot.catalog_version_id,
          compiled_snapshot_hash: snapshot.snapshot_hash,
          compiled_snapshot_state: 'active',
        },
      },
      {
        table: 'field_mapping_sets',
        where: { tenant_id: tenantId, id: fieldMappingSetId, is_template: 0 },
        set: { lifecycle_state: 'active', activations_json: stableJson(nextActivations) },
      },
    ];
    if (expectActive === undefined) {
      await this.adapter.batch(activationStatements);
    } else {
      // The check is part of the switch: a set that was switched by someone else between the look
      // above and this batch fails the batch, which then changes nothing.
      await this.applyCheckedBatch(
        [
          this.expectedActiveVersionGuard(
            tenantId,
            fieldMappingSetId,
            expectActive,
            currentRevision,
            { decidedAt }
          ),
          ...activationStatements,
          ...(options.bindingHold
            ? [
                this.leaseStatement(
                  tenantId,
                  bindingHoldKey(fieldMappingSetId),
                  options.bindingHold.holderId,
                  options.bindingHold.expiresAt,
                  now
                ),
              ]
            : []),
        ],
        options.commit,
        activationChanges,
        async () => {
          // This save's own activation is there: the batch was applied.
          const afterSet = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
          if (!afterSet) return 'conflict';
          const mine = parseStoredJsonArray<StoredFieldMappingActivation>(
            afterSet.activations_json
          ).some((item) => item.id === activationId);
          if (mine) return 'done';
          return (await this.setChangedSince(tenantId, afterSet, {
            expectedRevision: currentRevision,
            expectedActiveVersionId: expectActive,
            decidedAt,
          }))
            ? 'conflict'
            : 'not_done';
        }
      );
    }

    return {
      id: activationId,
      tenantId,
      fieldMappingSetId,
      fieldMappingVersionId,
      snapshotId: input.snapshotId,
      lifecycleState: 'active',
      activatedAt: now,
      holderId,
    };
  }

  async deactivateFieldMappingVersion(
    tenantId: string,
    fieldMappingSetId: string,
    fieldMappingVersionId: string,
    /**
     * What the set facade adds: the version in use must still be this one when the batch is
     * applied (else nothing is changed and the answer is a conflict), and the version the save
     * made, the name and the description are confirmed by the same batch.
     */
    options: {
      requireActive?: boolean;
      /** The set's revision that version was read with; only with `requireActive`. */
      expectedRevision?: number;
      /** The version the save made: what the set is once it is off. */
      savedVersionId?: string;
      /** When the caller began, before it looked at what names the set. */
      decidedAt?: number;
      setDetails?: { displayName: string; description: string | null };
      /** Commits the change with its audit record; only with `requireActive`. */
      commit?: MappingChangeCommit;
    } = {}
  ) {
    const decidedAt = options.decidedAt ?? this.now();
    // The version must be one of this set: its snapshots are found by the version alone.
    const [setRow, version] = await Promise.all([
      this.getFieldMappingSet(tenantId, fieldMappingSetId),
      this.getFieldMappingVersion(tenantId, fieldMappingSetId, fieldMappingVersionId),
    ]);
    if (!version) {
      throw notFound('field mapping version not found');
    }
    const currentRevision = options.expectedRevision ?? Number(setRow?.revision ?? 0);
    const activations = parseStoredJsonArray<StoredFieldMappingActivation>(
      setRow?.activations_json
    );
    const activationToEnd = activations.find(
      (item) =>
        item.field_mapping_version_id === fieldMappingVersionId && item.lifecycle_state === 'active'
    );
    if (
      options.requireActive &&
      !activationToEnd &&
      setRow?.active_version_id !== fieldMappingVersionId
    ) {
      throw conflict('The Mapping Set was changed while it was being saved');
    }

    const now = this.now();
    const nextActivations = activations.map((item) =>
      item.field_mapping_version_id === fieldMappingVersionId && item.lifecycle_state === 'active'
        ? { ...item, lifecycle_state: 'retired', active_until: now, updated_at: now }
        : item
    );
    const remainingActive = nextActivations.find((item) => item.lifecycle_state === 'active');
    const retiredSnapshots = parseStoredJsonArray<StoredCompiledMappingSnapshot>(
      version.compiled_snapshots_json
    ).map((s) =>
      s.lifecycle_state === 'active' ? { ...s, lifecycle_state: 'retired', activated_at: now } : s
    );

    const deactivationStatements = [
      {
        sql: `UPDATE field_mapping_versions
            SET lifecycle_state = CASE WHEN lifecycle_state = ? THEN ? ELSE lifecycle_state END,
                compiled_snapshots_json = ?,
                active_snapshot_id = NULL,
                compiled_snapshot_state = CASE WHEN compiled_snapshot_state = 'active' THEN 'retired' ELSE compiled_snapshot_state END,
                updated_at = ?
          WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
        params: [
          'active',
          'published',
          stableJson(retiredSnapshots),
          now,
          tenantId,
          fieldMappingSetId,
          fieldMappingVersionId,
        ],
      },
      {
        sql: `UPDATE field_mapping_sets
            SET lifecycle_state = ?,
                active_version_id = ?,
                activations_json = ?,
                revision = revision + 1,
                updated_at = ?
          WHERE tenant_id = ? AND id = ? AND is_template = 0`,
        params: [
          remainingActive ? 'active' : 'published',
          remainingActive?.field_mapping_version_id ?? null,
          stableJson(nextActivations),
          now,
          tenantId,
          fieldMappingSetId,
        ],
      },
      ...(options.savedVersionId
        ? [this.publishStatement(tenantId, fieldMappingSetId, options.savedVersionId, now)]
        : []),
      ...(options.setDetails
        ? [this.setDetailsStatement(tenantId, fieldMappingSetId, options.setDetails, now)]
        : []),
    ];
    if (options.requireActive) {
      await this.applyCheckedBatch(
        [
          this.expectedActiveVersionGuard(
            tenantId,
            fieldMappingSetId,
            fieldMappingVersionId,
            currentRevision,
            { decidedAt }
          ),
          ...deactivationStatements,
        ],
        options.commit,
        [
          retiredVersionChange(tenantId, version, retiredSnapshots),
          {
            table: 'field_mapping_sets',
            where: { tenant_id: tenantId, id: fieldMappingSetId, is_template: 0 },
            set: {
              lifecycle_state: remainingActive ? 'active' : 'published',
              activations_json: stableJson(nextActivations),
            },
          },
        ],
        async () => {
          // The activation that was in use is ended at this save's time: the batch was applied.
          const afterSet = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
          if (activationToEnd) {
            const ended = parseStoredJsonArray<StoredFieldMappingActivation>(
              afterSet?.activations_json
            ).find((item) => item.id === activationToEnd.id);
            if (ended?.lifecycle_state === 'retired' && ended.active_until === now) return 'done';
          } else if (afterSet?.active_version_id === null && Number(afterSet.updated_at) === now) {
            return 'done';
          }
          return !afterSet ||
            (await this.setChangedSince(tenantId, afterSet, {
              expectedRevision: currentRevision,
              expectedActiveVersionId: fieldMappingVersionId,
              decidedAt,
            }))
            ? 'conflict'
            : 'not_done';
        }
      );
    } else {
      await this.adapter.batch(deactivationStatements);
    }
    return {
      id: fieldMappingVersionId,
      tenantId,
      fieldMappingSetId,
      lifecycleState: 'published',
      deactivatedAt: now,
    };
  }

  async rollbackFieldMappingSet(tenantId: string, fieldMappingSetId: string) {
    const setRow = await this.getFieldMappingSet(tenantId, fieldMappingSetId);
    const activations = parseStoredJsonArray<StoredFieldMappingActivation>(
      setRow?.activations_json
    );
    const previous = [...activations]
      .filter((item) => item.lifecycle_state === 'retired')
      .sort(
        (a, b) =>
          (b.active_from ?? 0) - (a.active_from ?? 0) ||
          (b.activated_at ?? 0) - (a.activated_at ?? 0)
      )[0];
    if (!previous) {
      throw conflict('no retired activation is available for rollback');
    }
    const now = this.now();
    const nextActivations = activations.map((item) => {
      if (item.id === previous.id) {
        return {
          ...item,
          lifecycle_state: 'active',
          active_until: null,
          activated_at: now,
          updated_at: now,
        };
      }
      if (item.lifecycle_state === 'active') {
        return {
          ...item,
          lifecycle_state: 'retired',
          active_until: now,
          updated_at: now,
        };
      }
      return item;
    });
    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        `UPDATE field_mapping_sets
            SET active_version_id = ?,
                activations_json = ?,
                lifecycle_state = 'active',
                revision = revision + 1,
                updated_at = ?
          WHERE tenant_id = ? AND id = ? AND is_template = 0`,
        [
          previous.field_mapping_version_id,
          stableJson(nextActivations),
          now,
          tenantId,
          fieldMappingSetId,
        ]
      );
      await tx.execute(
        `UPDATE field_mapping_versions
            SET lifecycle_state = ?, updated_at = ?
          WHERE tenant_id = ? AND field_mapping_set_id = ? AND id <> ? AND lifecycle_state = ?`,
        ['published', now, tenantId, fieldMappingSetId, previous.field_mapping_version_id, 'active']
      );
      await tx.execute(
        `UPDATE field_mapping_versions
            SET lifecycle_state = ?, updated_at = ?
          WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
        ['active', now, tenantId, fieldMappingSetId, previous.field_mapping_version_id]
      );
    });
    return {
      id: previous.id,
      tenantId,
      fieldMappingSetId,
      fieldMappingVersionId: previous.field_mapping_version_id,
      lifecycleState: 'active',
      rolledBackAt: now,
    };
  }

  async createSourceAuthorityContract(
    tenantId: string,
    input: CreateSourceAuthorityContractRequest
  ) {
    validateRequiredString(input.sourceType, 'sourceType');
    validateRequiredString(input.sourceId, 'sourceId');
    if (!isRecord(input.fieldRef)) {
      throw badRequest('fieldRef must be an object');
    }
    if (!Array.isArray(input.authorityActions) || input.authorityActions.length === 0) {
      throw badRequest('authorityActions must contain at least one action');
    }
    input.authorityActions.forEach((action) => validateRequiredString(action, 'authorityAction'));
    assertNoSensitiveMetadata(input.fieldRef, 'fieldRef');
    assertNoSensitiveMetadata(input.condition, 'condition');

    const now = this.now();
    const id = createId('source_authority');
    await this.adapter.execute(
      `INSERT INTO mapping_profile_versions (
        id, tenant_id, version_kind, source_type, source_id, schema_json, details_json,
        priority, lifecycle_state, created_at, updated_at
      ) VALUES (?, ?, 'source_authority_contract', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        input.sourceType,
        input.sourceId,
        stableJson(input.fieldRef),
        stableJson({
          authority_actions: input.authorityActions,
          condition: input.condition ?? null,
        }),
        input.priority ?? 0,
        'active',
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      fieldRef: input.fieldRef,
      authorityActions: input.authorityActions,
      priority: input.priority ?? 0,
      lifecycleState: 'active',
    };
  }

  async listSourceAuthorityContracts(tenantId: string) {
    const rows = await this.adapter.query<{
      id: string;
      tenant_id: string;
      source_type: string;
      source_id: string;
      schema_json?: string;
      details_json?: string;
      field_ref_json?: string;
      authority_actions_json?: string;
      condition_json?: string | null;
      priority: number;
      lifecycle_state: string;
    }>(
      `SELECT *
         FROM mapping_profile_versions
        WHERE tenant_id = ? AND version_kind = 'source_authority_contract'
        ORDER BY priority DESC, updated_at DESC`,
      [tenantId]
    );
    return rows.map((row) => {
      const details = row.details_json ? parseJsonObject(row.details_json, {}) : {};
      const fieldRef = row.schema_json
        ? (JSON.parse(row.schema_json) as Record<string, unknown>)
        : row.field_ref_json
          ? (JSON.parse(row.field_ref_json) as Record<string, unknown>)
          : {};
      const authorityActions = Array.isArray(details.authority_actions)
        ? (details.authority_actions as string[])
        : row.authority_actions_json
          ? (JSON.parse(row.authority_actions_json) as string[])
          : [];
      const condition = isRecord(details.condition)
        ? details.condition
        : row.condition_json
          ? (JSON.parse(row.condition_json) as Record<string, unknown>)
          : null;
      return {
        id: row.id,
        tenantId: row.tenant_id,
        sourceType: row.source_type,
        sourceId: row.source_id,
        fieldRef,
        authorityActions,
        condition,
        priority: row.priority,
        lifecycleState: row.lifecycle_state,
      };
    });
  }

  async evaluateSourceAuthorityContract(
    tenantId: string,
    input: EvaluateSourceAuthorityContractRequest
  ) {
    validateRequiredString(input.sourceType, 'sourceType');
    validateRequiredString(input.sourceId, 'sourceId');
    validateRequiredString(input.authorityAction, 'authorityAction');
    if (!isRecord(input.fieldRef)) {
      throw badRequest('fieldRef must be an object');
    }
    assertNoSensitiveMetadata(input.fieldRef, 'fieldRef');

    const requestedFieldRef = stableJson(input.fieldRef);
    const rows = await this.adapter.query<{
      id: string;
      tenant_id: string;
      source_type: string;
      source_id: string;
      schema_json?: string;
      details_json?: string;
      field_ref_json?: string;
      authority_actions_json?: string;
      condition_json?: string | null;
      priority: number;
      lifecycle_state: string;
    }>(
      `SELECT *
         FROM mapping_profile_versions
        WHERE tenant_id = ?
          AND version_kind = 'source_authority_contract'
          AND source_type = ?
          AND source_id = ?
          AND lifecycle_state = ?
        ORDER BY priority DESC, updated_at DESC`,
      [tenantId, input.sourceType, input.sourceId, 'active']
    );

    const matched = rows.find((row) => {
      const details = row.details_json ? parseJsonObject(row.details_json, {}) : {};
      const actions = Array.isArray(details.authority_actions)
        ? (details.authority_actions as string[])
        : row.authority_actions_json
          ? (JSON.parse(row.authority_actions_json) as string[])
          : [];
      const storedFieldRef = row.schema_json ?? row.field_ref_json ?? '';
      return storedFieldRef === requestedFieldRef && actions.includes(input.authorityAction);
    });

    return {
      allowed: Boolean(matched),
      contractId: matched?.id ?? null,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      authorityAction: input.authorityAction,
      fieldRef: input.fieldRef,
      reasonCode: matched
        ? 'source_authority.allowed'
        : 'source_authority.no_matching_active_contract',
    };
  }

  async recordMappingEvent(tenantId: string, input: RecordMappingEventRequest) {
    validateRequiredString(input.eventType, 'eventType');
    validateRequiredString(input.outcome, 'outcome');
    const now = this.now();
    const id = createId('mapping_event');
    await emitLogIcebergRow(this.requireLogEnvironment(), {
      tenantId,
      sourceDataset: 'admin.mapping_events',
      logType: 'normal',
      eventAt: now,
      expiresAt: null,
      overview: {
        action: input.eventType,
        result: input.outcome,
        subject_id: input.subjectId ?? null,
        resource_id: input.fieldMappingVersionId ?? null,
      },
      row: {
        id,
        tenant_id: tenantId,
        event_type: input.eventType,
        field_mapping_version_id: input.fieldMappingVersionId ?? null,
        subject_id: input.subjectId ?? null,
        source_id: input.sourceId ?? null,
        outcome: input.outcome,
        reason_codes_json: stableJson(input.reasonCodes ?? []),
        trace_ref: input.traceRef ?? null,
        created_at: now,
      },
    });
    return {
      id,
      tenantId,
      eventType: input.eventType,
      outcome: input.outcome,
      reasonCodes: input.reasonCodes ?? [],
      createdAt: now,
    };
  }

  async enqueueProjectionOutbox(tenantId: string, input: EnqueueProjectionOutboxRequest) {
    validateRequiredString(input.eventType, 'eventType');
    validateRequiredString(input.aggregateType, 'aggregateType');
    validateRequiredString(input.aggregateId, 'aggregateId');
    assertNoSensitiveMetadata(input.payload, 'payload');
    const now = this.now();
    const id = createId('projection_outbox');
    const availableAt = input.availableAt ?? now;
    await this.adapter.execute(
      `INSERT INTO admin_event_outbox (
        id, tenant_id, topic, event_type, partition_key, subject_id,
        payload_json, status, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, 'identity.projection', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        input.eventType,
        `${input.aggregateType}:${input.aggregateId}`,
        input.subjectId ?? null,
        stableJson({
          aggregateType: input.aggregateType,
          aggregateId: input.aggregateId,
          payload: input.payload ?? null,
        }),
        'pending',
        availableAt,
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      eventType: input.eventType,
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      status: 'pending',
      availableAt,
    };
  }

  async createProjectionJob(tenantId: string, input: CreateProjectionJobRequest) {
    validateRequiredString(input.jobType, 'jobType');
    if (!isRecord(input.scope)) {
      throw badRequest('scope must be an object');
    }
    assertNoSensitiveMetadata(input.scope, 'scope');
    const now = this.now();
    const id = createId('projection_job');
    await this.adapter.execute(
      `INSERT INTO admin_jobs (
        id, tenant_id, job_type, current_step, config, status, cursor_json,
        started_at, completed_at, created_by, created_at, updated_at
      ) VALUES (?, ?, 'projection', ?, ?, ?, ?, ?, ?, 'system', ?, ?)`,
      [
        id,
        tenantId,
        input.jobType,
        stableJson({ projectionJobType: input.jobType, scope: input.scope }),
        'queued',
        null,
        null,
        null,
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      jobType: input.jobType,
      status: 'queued',
    };
  }

  async createReplayJob(tenantId: string, input: CreateReplayJobRequest) {
    validateRequiredString(input.replayType, 'replayType');
    if (!isRecord(input.impactScope)) {
      throw badRequest('impactScope must be an object');
    }
    assertNoSensitiveMetadata(input.impactScope, 'impactScope');
    const now = this.now();
    const id = createId('replay_job');
    await this.adapter.execute(
      `INSERT INTO admin_jobs (
        id, tenant_id, job_type, current_step, config, status, cursor_json,
        result, created_by, created_at, updated_at
      ) VALUES (?, ?, 'replay', ?, ?, ?, ?, ?, 'system', ?, ?)`,
      [
        id,
        tenantId,
        input.replayType,
        stableJson({ replayType: input.replayType, impactScope: input.impactScope }),
        'queued',
        null,
        null,
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      replayType: input.replayType,
      status: 'queued',
    };
  }

  async upsertAdminSearchProjection(tenantId: string, input: UpsertAdminSearchProjectionRequest) {
    validateRequiredString(input.projectionKind, 'projectionKind');
    if (!isRecord(input.projection)) {
      throw badRequest('projection must be an object');
    }
    assertNoSensitiveMetadata(input.projection, 'projection');
    const now = this.now();
    const id = input.id ?? createId('admin_search_projection');
    await this.adapter.execute(
      `INSERT INTO admin_search_projections (
        id, tenant_id, subject_id, account_id, projection_kind, projection_json,
        classification, lifecycle_state, indexed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        projection_json = excluded.projection_json,
        classification = excluded.classification,
        lifecycle_state = excluded.lifecycle_state,
        indexed_at = excluded.indexed_at,
        updated_at = excluded.updated_at`,
      [
        id,
        tenantId,
        input.subjectId ?? null,
        input.accountId ?? null,
        input.projectionKind,
        stableJson(input.projection),
        input.classification ?? 'internal',
        input.lifecycleState ?? 'active',
        now,
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      projectionKind: input.projectionKind,
      classification: input.classification ?? 'internal',
      lifecycleState: input.lifecycleState ?? 'active',
      indexedAt: now,
    };
  }

  async createReviewTask(tenantId: string, input: CreateReviewTaskRequest) {
    validateRequiredString(input.taskType, 'taskType');
    if (!isRecord(input.payload)) {
      throw badRequest('payload must be an object');
    }
    assertNoReviewPayloadRawIdentifiers(input.payload, 'payload');

    const now = this.now();
    const id = createId('review_task');
    await this.adapter.execute(
      `INSERT INTO identity_mapping_reviews (
        id, tenant_id, item_kind, task_type, subject_id, account_id, status, priority,
        assigned_to, payload_json, due_at, created_at, updated_at
      ) VALUES (?, ?, 'review_task', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        input.taskType,
        input.subjectId ?? null,
        input.accountId ?? null,
        'open',
        input.priority ?? 0,
        input.assignedTo ?? null,
        stableJson(input.payload),
        input.dueAt ?? null,
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      taskType: input.taskType,
      status: 'open',
      priority: input.priority ?? 0,
      payload: input.payload,
    };
  }

  async listReviewTasks(tenantId: string, options: ListReviewTasksOptions = {}) {
    const where = ['tenant_id = ?', "item_kind = 'review_task'"];
    const params: Array<string | number> = [tenantId];

    if (options.status) {
      if (!REVIEW_TASK_STATUSES.has(options.status)) {
        throw badRequest('status is not supported for review task filters');
      }
      where.push('status = ?');
      params.push(options.status);
    }
    if (options.taskType) {
      where.push('task_type = ?');
      params.push(options.taskType);
    }
    if (options.assignedTo) {
      where.push('assigned_to = ?');
      params.push(options.assignedTo);
    }

    const limit = clampListLimit(options.limit, 50, 200);
    params.push(limit);

    const rows = await this.adapter.query<{
      id: string;
      tenant_id: string;
      task_type: string;
      subject_id: string | null;
      account_id: string | null;
      status: string;
      priority: number;
      assigned_to: string | null;
      payload_json: string;
      due_at: number | null;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT
        id, tenant_id, task_type, subject_id, account_id, status, priority,
        assigned_to, payload_json, due_at, created_at, updated_at
      FROM identity_mapping_reviews
      WHERE ${where.join(' AND ')}
      ORDER BY priority DESC, created_at ASC
      LIMIT ?`,
      params
    );

    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      taskType: row.task_type,
      subjectId: row.subject_id,
      accountId: row.account_id,
      status: row.status,
      priority: row.priority,
      assignedTo: row.assigned_to,
      payload: parseReviewTaskPayload(row.payload_json),
      dueAt: row.due_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async transitionReviewTask(
    tenantId: string,
    reviewTaskId: string,
    input: TransitionReviewTaskRequest
  ) {
    validateRequiredString(reviewTaskId, 'reviewTaskId');
    validateRequiredString(input.status, 'status');
    if (!REVIEW_TASK_STATUSES.has(input.status)) {
      throw badRequest('status is not supported for review task transitions');
    }
    const existing = await this.adapter.queryOne<{
      id: string;
      status: string;
      subject_id: string | null;
      account_id: string | null;
    }>(
      "SELECT id, status, subject_id, account_id FROM identity_mapping_reviews WHERE tenant_id = ? AND item_kind = 'review_task' AND id = ?",
      [tenantId, reviewTaskId]
    );
    if (!existing) {
      throw notFound('review task not found');
    }
    if (existing.status === input.status) {
      return {
        id: reviewTaskId,
        status: input.status,
        idempotent: true,
      };
    }

    const now = this.now();
    await this.adapter.execute(
      `UPDATE identity_mapping_reviews
          SET status = ?, assigned_to = ?, updated_at = ?
        WHERE tenant_id = ? AND item_kind = 'review_task' AND id = ?`,
      [input.status, input.assignedTo ?? null, now, tenantId, reviewTaskId]
    );
    await this.recordMappingEvent(tenantId, {
      eventType: 'review_task.transition',
      subjectId: existing.subject_id ?? undefined,
      outcome: input.status,
      reasonCodes: input.reasonCodes ?? [],
      traceRef: `review_task:${reviewTaskId}`,
    });
    return {
      id: reviewTaskId,
      previousStatus: existing.status,
      status: input.status,
      idempotent: false,
    };
  }

  async createReviewTaskGroup(tenantId: string, input: CreateReviewTaskGroupRequest) {
    validateRequiredString(input.groupKey, 'groupKey');
    if (!isRecord(input.summary)) {
      throw badRequest('summary must be an object');
    }
    assertNoReviewPayloadRawIdentifiers(input.summary, 'summary');

    const now = this.now();
    const id = createId('review_task_group');
    await this.adapter.execute(
      `INSERT INTO identity_mapping_reviews (
        id, tenant_id, item_kind, group_key, status, payload_json, created_at, updated_at
      ) VALUES (?, ?, 'review_task_group', ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, group_key) WHERE item_kind = 'review_task_group' DO UPDATE SET
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at`,
      [id, tenantId, input.groupKey, 'open', stableJson(input.summary), now, now]
    );
    const group = await this.adapter.queryOne<{
      id: string;
      status: string;
      payload_json?: string | null;
      summary_json?: string | null;
    }>(
      `SELECT id, status, payload_json
         FROM identity_mapping_reviews
        WHERE tenant_id = ? AND item_kind = 'review_task_group' AND group_key = ?
        LIMIT 1`,
      [tenantId, input.groupKey]
    );
    const rawSummary = group?.payload_json ?? group?.summary_json ?? null;
    return {
      id: group?.id ?? id,
      tenantId,
      groupKey: input.groupKey,
      status: group?.status ?? 'open',
      summary: rawSummary ? parseJsonObject(rawSummary, {}) : input.summary,
    };
  }

  async enqueueOperationalNotification(
    tenantId: string,
    input: EnqueueOperationalNotificationRequest
  ) {
    validateRequiredString(input.category, 'category');
    validateRequiredString(input.eventType, 'eventType');
    validateRequiredString(input.severity, 'severity');
    validateRequiredString(input.subjectType, 'subjectType');
    validateRequiredString(input.subjectId, 'subjectId');
    if (!IDENTITY_MAPPING_NOTIFICATION_CATEGORIES.has(input.category)) {
      throw badRequest('category is not supported for identity mapping notifications');
    }
    if (!OPERATIONAL_NOTIFICATION_SEVERITIES.has(input.severity)) {
      throw badRequest('severity is not supported for operational notifications');
    }
    if (!isRecord(input.payload)) {
      throw badRequest('payload must be an object');
    }
    assertNoReviewPayloadRawIdentifiers(input.payload, 'payload');

    const now = this.now();
    const deduplicationKey = input.deduplicationKey
      ? `${tenantId}:${input.deduplicationKey}`
      : null;
    if (deduplicationKey) {
      const existing = await this.adapter.queryOne<{
        id: string;
        notification_event_id: string;
        state: string;
        category: string;
        event_type: string;
        severity: string;
      }>(
        `SELECT s.state_key AS id, s.correlation_id AS notification_event_id,
                s.status AS state, e.category, e.event_type, e.severity
           FROM admin_coordination_state s
           JOIN internal_notification_events e ON e.id = s.correlation_id
          WHERE s.namespace = 'operational_notification'
            AND s.scope_id = ?
            AND e.tenant_id = ?
            AND e.deduplication_key = ?
          LIMIT 1`,
        [tenantId, tenantId, deduplicationKey]
      );
      if (existing) {
        // An event raised before notices existed (or whose notice was not written) gets one now,
        // from what was stored; a resolved one stays closed.
        if (existing.state !== 'resolved') {
          await raiseInternalEventConsoleNotice(
            this.adapter,
            {
              id: existing.notification_event_id,
              tenant_id: tenantId,
              category: existing.category as InternalNotificationEventCategory,
              event_type: existing.event_type,
              severity: existing.severity as InternalNotificationEventSeverity,
            },
            'tenant'
          );
        }
        return {
          id: existing.id,
          tenantId,
          notificationEventId: existing.notification_event_id,
          state: existing.state,
          severity: input.severity,
          category: input.category,
          idempotent: true,
        };
      }
    }

    const notificationEventId = createId('notification_event');
    const stateId = createId('operational_notification_state');
    await this.adapter.execute(
      `INSERT INTO internal_notification_events (
        id, tenant_id, category, event_type, severity, status, deduplication_key,
        payload_json, attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        notificationEventId,
        tenantId,
        input.category,
        input.eventType,
        input.severity,
        'pending',
        deduplicationKey,
        stableJson(input.payload),
        0,
        new Date(now).toISOString(),
        new Date(now).toISOString(),
      ]
    );
    await this.adapter.execute(
      `INSERT INTO admin_coordination_state (
        scope_id, namespace, state_key, status, epoch_or_version, correlation_id,
        lease_owner, value_json, updated_at
      ) VALUES (?, 'operational_notification', ?, 'open', 0, ?, NULL, ?, ?)`,
      [
        tenantId,
        stateId,
        notificationEventId,
        stableJson({
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          acknowledgedAt: null,
          resolvedAt: null,
          createdAt: now,
        }),
        now,
      ]
    );
    await raiseInternalEventConsoleNotice(
      this.adapter,
      {
        id: notificationEventId,
        tenant_id: tenantId,
        category: input.category as InternalNotificationEventCategory,
        event_type: input.eventType,
        severity: input.severity as InternalNotificationEventSeverity,
      },
      'tenant'
    );
    return {
      id: stateId,
      tenantId,
      notificationEventId,
      state: 'open',
      severity: input.severity,
      category: input.category,
    };
  }

  async transitionOperationalNotificationState(
    tenantId: string,
    stateId: string,
    input: TransitionOperationalNotificationStateRequest
  ) {
    validateRequiredString(stateId, 'stateId');
    if (!OPERATIONAL_NOTIFICATION_STATES.has(input.state) || input.state === 'open') {
      throw badRequest('state is not supported for notification state transitions');
    }
    const existing = await this.adapter.queryOne<{
      id: string;
      state: string;
      notification_event_id: string;
      value_json?: string | null;
    }>(
      `SELECT state_key AS id, status AS state, correlation_id AS notification_event_id, value_json
         FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = 'operational_notification' AND state_key = ?`,
      [tenantId, stateId]
    );
    if (!existing) {
      throw notFound('notification state not found');
    }
    const now = this.now();
    // A resolved state takes its console notice with it, in the same batch.
    const closeNotice = {
      // Only this tenant's notice of the event, whatever the event row says.
      sql: `UPDATE admin_notices SET resolved_at = ?, resolved_by = 'system'
             WHERE source_ref = ? AND resolved_at IS NULL
               AND scope_type = 'tenant' AND tenant_id = ?`,
      params: [now, existing.notification_event_id, tenantId],
    };
    if (existing.state === input.state) {
      // A retry of a resolve also closes a notice that was left open.
      if (input.state === 'resolved') await this.adapter.batch([closeNotice]);
      return {
        id: stateId,
        state: input.state,
        idempotent: true,
      };
    }

    const parsedValue = existing.value_json ? parseJsonObject(existing.value_json, {}) : {};
    const nextValueJson = stableJson({
      ...parsedValue,
      acknowledgedAt: input.state === 'acknowledged' ? now : (parsedValue.acknowledgedAt ?? null),
      resolvedAt: input.state === 'resolved' ? now : (parsedValue.resolvedAt ?? null),
    });
    const nextEpoch = input.state === 'resolved' ? 2 : 1;

    const update = {
      sql: `UPDATE admin_coordination_state
          SET status = ?,
              epoch_or_version = ?,
              lease_owner = ?,
              value_json = ?,
              updated_at = ?
        WHERE scope_id = ? AND namespace = 'operational_notification'
          AND state_key = ? AND status <> 'resolved'`,
      params: [
        input.state,
        nextEpoch,
        input.assignedTo ?? null,
        nextValueJson,
        now,
        tenantId,
        stateId,
      ],
    };
    // Resolved is final: an acknowledgement that read the state before it was resolved changes
    // nothing (the console's resolve, or another request, got there first).
    const updated =
      input.state === 'resolved'
        ? (await this.adapter.batch([update, closeNotice]))[0]
        : await this.adapter.execute(update.sql, update.params);
    if ((updated?.rowsAffected ?? 0) === 0) {
      return { id: stateId, state: 'resolved', idempotent: true };
    }
    return {
      id: stateId,
      previousState: existing.state,
      state: input.state,
      idempotent: false,
    };
  }

  async createGroup(tenantId: string, input: CreateGroupRequest) {
    validateRequiredString(input.groupKey, 'groupKey');
    validateRequiredString(input.displayName, 'displayName');
    if (input.metadata) {
      assertNoSensitiveMetadata(input.metadata, 'metadata');
    }
    const group = await this.requireCore().transaction((tx) =>
      this.upsertGroup(tenantId, input, tx)
    );
    // The upsert may have rewritten an existing group's parent (on D1 the statements of this
    // transaction run one by one, so even a concurrent change can have been overwritten): the
    // tenant's cached claims are invalidated after every committed group write.
    await this.bumpTenantClaims(tenantId);
    return group;
  }

  private async upsertGroup(
    tenantId: string,
    input: CreateGroupRequest,
    executor: TransactionContext
  ) {
    const now = this.now();
    const id = createId('group');
    await lockGroupCatalog(executor, tenantId, this.requireCore().getType());
    const current = await executor.queryOne<{ id: string; parent_group_id: string | null }>(
      'SELECT id, parent_group_id FROM "groups" WHERE tenant_id=? AND group_key=?',
      [tenantId, input.groupKey]
    );
    const parentChanged = (current?.parent_group_id ?? null) !== (input.parentGroupId ?? null);
    if (parentChanged) {
      if (current) await this.requireGroupDelegation(tenantId, current.id, executor, 'remove');
      if (input.parentGroupId)
        await this.requireGroupDelegation(tenantId, input.parentGroupId, executor);
    }
    const parent = groupParentCondition(tenantId, input.parentGroupId ?? null, {
      key: input.groupKey,
    });
    const saved = await executor.execute(
      `INSERT INTO "groups" (
        id, tenant_id, group_key, display_name, description, parent_group_id,
        lifecycle_state, metadata_json, created_at, updated_at
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${parent.sql}
      ON CONFLICT(tenant_id, group_key) DO UPDATE SET
        display_name = excluded.display_name,
        description = excluded.description,
        ${
          // Only a request that passed the delegation check above may move the group; an
          // "unchanged" parent is left alone so a concurrent detach is not written back.
          parentChanged ? 'parent_group_id = excluded.parent_group_id,' : ''
        }
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at`,
      [
        id,
        tenantId,
        input.groupKey,
        input.displayName,
        input.description ?? null,
        input.parentGroupId ?? null,
        'active',
        input.metadata ? stableJson(input.metadata) : null,
        now,
        now,
        ...parent.params,
      ]
    );
    if (!saved.rowsAffected) throw badRequest('invalid parent group');
    const group = await executor.queryOne<{
      id: string;
      group_key: string;
      display_name: string;
    }>('SELECT id, group_key, display_name FROM "groups" WHERE tenant_id = ? AND group_key = ?', [
      tenantId,
      input.groupKey,
    ]);
    return {
      id: group?.id ?? id,
      tenantId,
      groupKey: group?.group_key ?? input.groupKey,
      displayName: group?.display_name ?? input.displayName,
    };
  }

  private async requireGroupDelegation(
    tenantId: string,
    groupId: string,
    executor: Pick<TransactionContext, 'query'> = this.requireCore(),
    change: MembershipChange = 'add'
  ) {
    if (!(await canManageGroupMembership(executor, tenantId, this.adminAuth, groupId, change)))
      throw forbidden('role delegation denied');
  }

  /** Cached RBAC claims of the subject are left behind by a membership change. */
  private async invalidateSubjectClaims(tenantId: string, subjectId: string) {
    const cache = this.logEnvironment?.REBAC_CACHE;
    if (cache) await invalidateSubjectRBACCache(cache, tenantId, subjectId);
  }

  /** Cached RBAC claims of every member change when a group's place in the tree changes. */
  private async bumpTenantClaims(tenantId: string) {
    const cache = this.logEnvironment?.REBAC_CACHE;
    if (cache) await bumpTenantRBACCacheVersion(cache, tenantId);
  }

  async createGroupMembership(tenantId: string, input: CreateGroupMembershipRequest) {
    validateRequiredString(input.groupId, 'groupId');
    if (!input.subjectId && !input.accountId) {
      throw badRequest('subjectId or accountId is required');
    }
    // The admin adding a member must be allowed to delegate every role the group carries. A
    // provisioning rule writes memberships without an admin; its author passed this check when
    // the rule was created (createProvisioningAssignmentRule).
    await this.requireGroupDelegation(tenantId, input.groupId);
    // The membership is on the subject's account database and its ownership on the tenant
    // metadata database: the row first (an idempotent upsert on its unique key), then the
    // ownership record, so a retry after a failed second step finds the same row.
    const membership = await this.writeSubjectMembership(tenantId, input);
    try {
      await this.recordAssignmentOwnership(tenantId, {
        assignmentType: 'group_membership',
        assignmentId: membership.id,
        sourceId: input.assignmentSource ?? 'manual',
        ownershipPolicy: input.ownershipPolicy ?? 'manual',
        revokePolicy: input.revokePolicy ?? 'review',
        protectedUntil: input.protectedUntil ?? null,
      });
    } catch (error) {
      await this.undoSubjectMembership(tenantId, membership);
      throw error;
    }
    return {
      id: membership.id,
      tenantId,
      groupId: input.groupId,
      subjectId: membership.subjectId,
      accountId: input.accountId ?? null,
      lifecycleState: 'active',
    };
  }

  /**
   * The subject an account or subject id names, with its account database: from its account
   * route (the Lookup directory), or, for `inactive`, from the tenant's user stores when the
   * route refuses the account (suspended, locked). With both ids, the account decides and its
   * subject must be `subjectId` (400 otherwise); a subject id alone must be the route's own user.
   */
  private async membershipAccount(
    tenantId: string,
    id: { subjectId?: string | null; accountId?: string | null },
    options: { inactive: boolean } = { inactive: false }
  ): Promise<MembershipAccount | null> {
    const found = this.membershipAccounts
      ? await this.membershipAccounts(tenantId, id, options)
      : await this.routedMembershipAccount(tenantId, id, options);
    if (found && id.subjectId && found.subjectId !== id.subjectId) {
      if (id.accountId) throw badRequest('subjectId does not match accountId');
      return null;
    }
    return found;
  }

  private async routedMembershipAccount(
    tenantId: string,
    id: { subjectId?: string | null; accountId?: string | null },
    options: { inactive: boolean }
  ): Promise<MembershipAccount | null> {
    const env = this.requireLogEnvironment();
    const value = id.accountId ?? id.subjectId;
    if (!value) return null;
    try {
      const route = await resolveAccountDataContext(env, { tenantId, accountId: value });
      return {
        subjectId: route.legacyUserId,
        accountId: route.accountId,
        account: ensureDatabaseAdapter(route.coreDb, 'identity-mapping-membership-account'),
      };
    } catch (error) {
      if (options.inactive && isInactiveAccountRouteError(error)) {
        // The account decides when given; its subject is compared with subjectId afterwards (400).
        const userId = id.accountId ? id.accountId.replace(/^account:/u, '') : value;
        const account = await accountStoreHolding(env, tenantId, userId);
        const row = account
          ? await account.queryOne<{ id: string }>(
              `SELECT id FROM identity_accounts WHERE tenant_id = ? AND user_id = ?
                AND lifecycle_state <> 'deleted' LIMIT 1`,
              [tenantId, userId]
            )
          : null;
        if (!account || !row) return null;
        if (id.accountId && row.id !== id.accountId && row.id !== `account:${id.accountId}`)
          return null;
        return { subjectId: userId, accountId: row.id, account };
      }
      if (
        error instanceof Error &&
        [
          'account_data_route_not_found',
          'account_data_account_id_invalid',
          'lookup_destination_revalidation_failed',
        ].includes(error.message)
      )
        return null;
      throw error;
    }
  }

  /**
   * Writes (or reactivates) the membership row on the subject's account database, where every
   * reader (resolveSubjectGroups, launchers, claims) looks, and drops the subject's cached RBAC
   * claims. The upsert is keyed on (tenant, group, subject, source, source_ref), so writing it
   * again finds the same row and id. The group must exist in the tenant metadata database.
   */
  private async writeSubjectMembership(
    tenantId: string,
    input: CreateGroupMembershipRequest
  ): Promise<WrittenMembership> {
    const target = await this.membershipAccount(tenantId, input);
    if (!target) throw badRequest('account has no routable subject');
    const { subjectId, account } = target;
    if (this.adminAuth?.userId === subjectId)
      throw forbidden('an administrator cannot add themself to a group');
    const sourceId = input.assignmentSource ?? 'manual';
    const separator = sourceId.indexOf(':');
    const source = separator < 0 ? sourceId : sourceId.slice(0, separator);
    // A SCIM membership with no reference is the tenant's shared SCIM provisioning domain, the
    // rows SCIM /Groups reads and writes (scim-groups.ts), not a row of its own.
    const sourceRef =
      input.sourceRef ??
      (separator >= 0 ? sourceId.slice(separator + 1) : source === 'scim' ? SCIM_SOURCE_REF : '');
    if (!isMembershipSource(source)) throw badRequest('invalid membership source');
    let written: { id: string; updatedAt: number; changed: boolean };
    try {
      written = await writeGroupMembership(
        { metadata: this.requireCore(), account },
        tenantId,
        subjectId,
        { groupId: input.groupId, source, sourceRef }
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'group_not_found')
        throw notFound('group not found');
      // The shared writer refused: the group hands out a role below its wildcard tier.
      if (isRoleTierBelowWildcardError(error)) throw roleTierBelowWildcard();
      // K3: the subject was deleted (or is being deleted): nothing was written.
      if (isSubjectRemovedError(error))
        throw new IdentityMappingControlPlaneError('user not found', 404, 'user_not_found');
      throw error;
    }
    // From here the row this request wrote is revocable: a failure of anything after the upsert
    // takes it back (undoSubjectMembership).
    const membership: WrittenMembership = {
      ...target,
      id: written.id,
      groupId: input.groupId,
      source,
      sourceRef,
      stamp: written.updatedAt,
      changed: written.changed,
    };
    try {
      await this.invalidateSubjectClaims(tenantId, subjectId);
    } catch (error) {
      await this.undoSubjectMembership(tenantId, membership);
      throw error;
    }
    return membership;
  }

  /**
   * Takes back a membership this request made or reactivated whose ownership step did not commit
   * (the rule changed meanwhile, or a step failed): only while the row is still in the state this
   * request stamped (`updated_at`), so a later successful write of it is never revoked, and not a
   * row that was active before. Best effort; a retry of the request writes it again.
   */
  private async undoSubjectMembership(tenantId: string, membership: WrittenMembership) {
    if (!membership.changed) return;
    try {
      await membership.account.execute(
        `UPDATE group_memberships SET lifecycle_state='revoked', updated_at=?
          WHERE tenant_id=? AND id=? AND updated_at=? AND lifecycle_state='active'`,
        [Math.floor(this.now() / 1000), tenantId, membership.id, membership.stamp]
      );
      await this.invalidateSubjectClaims(tenantId, membership.subjectId);
    } catch {
      // The request fails anyway; the row stays for its retry.
    }
  }

  async grantEntitlement(tenantId: string, input: GrantEntitlementRequest) {
    validateRequiredString(input.entitlementType, 'entitlementType');
    validateRequiredString(input.entitlementKey, 'entitlementKey');
    if (!input.subjectId && !input.accountId) {
      throw badRequest('subjectId or accountId is required');
    }
    if (input.value) {
      assertNoReviewPayloadRawIdentifiers(input.value, 'value');
    }
    return this.requireCore().transaction((tx) => this.upsertEntitlementGrant(tenantId, input, tx));
  }

  private async upsertEntitlementGrant(
    tenantId: string,
    input: GrantEntitlementRequest,
    executor: SqlQueryExecutor
  ) {
    const now = this.now();
    const id = createId('entitlement');
    const subjectType = input.subjectId ? 'user' : 'account';
    const subjectId = input.subjectId ?? '';
    const existing =
      input.accountId == null
        ? await executor.queryOne<{ id: string }>(
            `SELECT id
               FROM resource_permissions
              WHERE tenant_id = ?
                AND permission_kind = 'entitlement'
                AND resource_type = ?
                AND resource_id = ?
                AND subject_id = ?
                AND account_id IS NULL
              LIMIT 1`,
            [tenantId, input.entitlementType, input.entitlementKey, subjectId]
          )
        : await executor.queryOne<{ id: string }>(
            `SELECT id
               FROM resource_permissions
              WHERE tenant_id = ?
                AND permission_kind = 'entitlement'
                AND resource_type = ?
                AND resource_id = ?
                AND subject_id = ?
                AND account_id = ?
              LIMIT 1`,
            [tenantId, input.entitlementType, input.entitlementKey, subjectId, input.accountId]
          );
    if (existing) {
      await executor.execute(
        `UPDATE resource_permissions
            SET source_id = ?,
                lifecycle_state = ?,
                is_active = 1,
                value_json = ?,
                updated_at = ?
          WHERE tenant_id = ? AND permission_kind = 'entitlement' AND id = ?`,
        [
          input.sourceId ?? null,
          'active',
          input.value ? stableJson(input.value) : null,
          now,
          tenantId,
          existing.id,
        ]
      );
    } else {
      await executor.execute(
        `INSERT INTO resource_permissions (
          id, tenant_id, permission_kind, subject_type, subject_id, account_id,
          resource_type, resource_id, actions_json, source_id, lifecycle_state,
          is_active, value_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          tenantId,
          'entitlement',
          subjectType,
          subjectId,
          input.accountId ?? null,
          input.entitlementType,
          input.entitlementKey,
          '[]',
          input.sourceId ?? null,
          'active',
          1,
          input.value ? stableJson(input.value) : null,
          now,
          now,
        ]
      );
    }
    const assignmentId = existing?.id ?? id;
    await this.recordAssignmentOwnership(
      tenantId,
      {
        assignmentType: input.entitlementType === 'permission' ? 'permission' : 'entitlement',
        assignmentId,
        sourceId: input.sourceId ?? null,
        ownershipPolicy: input.ownershipPolicy ?? 'source_owned',
        revokePolicy: input.revokePolicy ?? 'review',
        protectedUntil: input.protectedUntil ?? null,
      },
      executor
    );
    return {
      id: assignmentId,
      tenantId,
      entitlementType: input.entitlementType,
      entitlementKey: input.entitlementKey,
      lifecycleState: 'active',
    };
  }

  async createProvisioningAssignmentRule(
    tenantId: string,
    input: CreateProvisioningAssignmentRuleRequest
  ) {
    validateRequiredString(input.ruleType, 'ruleType');
    validateRequiredString(input.targetType, 'targetType');
    validateRequiredString(input.targetId, 'targetId');
    if (!PROVISIONING_ASSIGNMENT_TARGET_TYPES.has(input.targetType)) {
      throw badRequest('targetType is not supported for provisioning assignment');
    }
    if (!isRecord(input.condition)) {
      throw badRequest('condition must be an object');
    }
    assertNoReviewPayloadRawIdentifiers(input.condition, 'condition');
    if (input.targetType === 'group') await this.requireGroupDelegation(tenantId, input.targetId);
    return this.insertProvisioningAssignmentRule(tenantId, input, this.requireCore());
  }

  private async insertProvisioningAssignmentRule(
    tenantId: string,
    input: CreateProvisioningAssignmentRuleRequest,
    executor: SqlExecutor
  ) {
    const now = this.now();
    const id = createId('provisioning_assignment_rule');
    const lifecycleState = input.lifecycleState ?? 'active';
    await executor.execute(
      `INSERT INTO role_assignment_rules (
        id, tenant_id, rule_kind, name, role_id, scope_type, scope_id,
        provisioning_rule_type, target_type, target_id, conditions_json, actions_json,
        priority, is_active, lifecycle_state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        'provisioning',
        id,
        String(input.targetType) === 'role' ? input.targetId : '',
        input.scopeType ?? 'tenant',
        input.scopeId ?? tenantId,
        input.ruleType,
        input.targetType,
        input.targetId,
        stableJson(input.condition),
        '[]',
        input.priority ?? 0,
        lifecycleState === 'active' ? 1 : 0,
        lifecycleState,
        now,
        now,
      ]
    );
    return {
      id,
      tenantId,
      targetType: input.targetType,
      targetId: input.targetId,
      lifecycleState,
    };
  }

  async evaluateProvisioningAssignmentRule(
    tenantId: string,
    ruleId: string,
    input: EvaluateProvisioningAssignmentRequest
  ) {
    validateRequiredString(ruleId, 'ruleId');
    if (!input.subjectId && !input.accountId) {
      throw badRequest('subjectId or accountId is required');
    }
    const rule = await this.requireCore().queryOne<ProvisioningAssignmentRuleRow>(
      `SELECT id, target_type, target_id, conditions_json AS condition_json, priority
         FROM role_assignment_rules
        WHERE tenant_id = ? AND rule_kind = 'provisioning' AND id = ? AND lifecycle_state = ?`,
      [tenantId, ruleId, 'active']
    );
    if (!rule) {
      throw notFound('provisioning assignment rule not found');
    }
    const evaluation = evaluateProvisioningAssignmentRule(
      {
        id: rule.id,
        targetType: rule.target_type,
        targetId: rule.target_id,
        condition: parseProvisioningAssignmentCondition(rule.condition_json),
        priority: rule.priority,
      },
      input
    );
    const outcome = evaluation.matched ? 'assigned' : 'skipped';
    const event = this.provisioningAssignmentEvent(tenantId, {
      ruleId,
      subjectId: input.subjectId,
      accountId: input.accountId,
      targetType: rule.target_type,
      targetId: rule.target_id,
      outcome,
      reasonCodes: evaluation.reasonCodes,
      traceRef: input.dryRun ? `dry-run:${ruleId}` : `rule:${ruleId}`,
    });
    if (evaluation.matched && !input.dryRun) {
      // The author of the rule passed this check when creating it; an admin applying it by hand
      // must pass it too (an internal run has no admin and relies on the author's check).
      if (rule.target_type === 'group' && this.adminAuth)
        await this.requireGroupDelegation(tenantId, rule.target_id);
      // A group rule writes in two databases, in this order:
      //   (a) the membership row on the subject's account database (applyProvisioningAssignment,
      //       an upsert on its unique key, which also drops the subject's cached claims);
      //   (b) the ownership record and the audit event on the tenant metadata database, in one
      //       batch guarded by the rule still being what was evaluated.
      // A retry after a failure in (b) upserts the same row in (a) and completes (b). When (b)
      // does not commit, a row (a) newly made or reactivated is revoked again (best effort).
      const plan = this.corePlan();
      const assignment = await this.applyProvisioningAssignment(
        tenantId,
        rule,
        input,
        plan.executor
      );
      const membership = 'membership' in assignment ? assignment.membership : null;
      const assignmentType = rule.target_type === 'group' ? 'group_membership' : rule.target_type;
      const sourceId = rule.target_type === 'group' ? `rule:${rule.id}` : rule.id;
      const ruleGuard: LogIcebergSqlGuard = {
        where: `EXISTS(SELECT 1 FROM role_assignment_rules WHERE tenant_id=? AND rule_kind='provisioning' AND id=? AND lifecycle_state='active' AND target_type=? AND target_id=? AND conditions_json=? AND priority=?)`,
        params: [
          tenantId,
          rule.id,
          rule.target_type,
          rule.target_id,
          rule.condition_json,
          rule.priority,
        ],
      };
      // The membership row is on the account database, out of reach of this batch's guard; an
      // entitlement is in the metadata database and must still be active.
      const targetGuard: LogIcebergSqlGuard = membership
        ? { where: '1=1', params: [] }
        : {
            where: `EXISTS(SELECT 1 FROM resource_permissions WHERE tenant_id=? AND permission_kind='entitlement' AND id=? AND lifecycle_state='active')`,
            params: [tenantId, assignment.id],
          };
      let prepared: Awaited<ReturnType<IdentityMappingControlPlaneRepository['prepareCoreEvent']>>;
      try {
        prepared = await this.prepareCoreEvent(tenantId, event);
      } catch (error) {
        if (membership) await this.undoSubjectMembership(tenantId, membership);
        throw error;
      }
      if (prepared.state === 'committed' || prepared.state === 'published') {
        await prepared.dispatch();
      } else {
        const statements = plan.statements.map((statement) =>
          this.guardCoreMutation(
            statement,
            /\brole_assignments\b/iu.test(statement.sql)
              ? {
                  where: `(${ruleGuard.where}) AND (${targetGuard.where})`,
                  params: [...ruleGuard.params, ...targetGuard.params],
                }
              : ruleGuard
          )
        );
        const sourceIdCondition =
          sourceId == null
            ? { sql: 'source_id IS NULL', params: [] as unknown[] }
            : { sql: 'source_id=?', params: [sourceId] };
        const predicate = {
          where: `(${ruleGuard.where}) AND (${targetGuard.where}) AND EXISTS(SELECT 1 FROM role_assignments WHERE tenant_id=? AND scope_type='provisioning_ownership' AND scope_target=? AND subject_id=? AND ${sourceIdCondition.sql} AND ownership_policy='source_owned' AND revoke_policy='review' AND protected_until IS NULL)`,
          params: [
            ...ruleGuard.params,
            ...targetGuard.params,
            tenantId,
            assignmentType,
            assignment.id,
            ...sourceIdCondition.params,
          ],
        };
        let batchError: Error | null = null;
        try {
          await this.requireCore().batch(prepared.wrapBusinessBatch(statements, predicate));
        } catch (error) {
          // The batch may still have committed (a lost response): its publication tells.
          batchError = error instanceof Error ? error : new Error(String(error));
        }
        const state = await this.coreEventState(prepared);
        if (state === 'unknown') {
          // Neither committed nor not: the membership is left for the retry to settle.
          createLogger({ tenantId })
            .module('IDENTITY-MAPPING')
            .warn('Provisioning assignment commit outcome unknown', {
              ruleId: rule.id,
              publicationId: prepared.publicationId,
              membershipId: membership?.id,
            });
          throw new IdentityMappingControlPlaneError(
            'the assignment commit outcome is unknown; retry the request',
            500,
            'commit_outcome_unknown'
          );
        }
        if (state === 'not_committed') {
          if (membership) await this.undoSubjectMembership(tenantId, membership);
          if (batchError) throw batchError;
          throw conflict('business state changed before log publication');
        }
        await prepared.dispatch();
      }
    } else {
      await emitLogIcebergRow(this.requireLogEnvironment(), { tenantId, ...event });
    }
    return {
      ...evaluation,
      outcome,
      dryRun: input.dryRun === true,
    };
  }

  async recordExternalLifecycleSignal(tenantId: string, input: RecordLifecycleSignalRequest) {
    validateRequiredString(input.sourceType, 'sourceType');
    validateRequiredString(input.sourceId, 'sourceId');
    validateRequiredString(input.sourceEventId, 'sourceEventId');
    validateRequiredString(input.signalType, 'signalType');
    validateRequiredString(input.targetType, 'targetType');
    validateRequiredString(input.targetId, 'targetId');
    if (!LIFECYCLE_SIGNAL_TYPES.has(input.signalType)) {
      throw badRequest('signalType is not supported');
    }
    if (
      input.targetType !== 'account' &&
      input.targetType !== 'group_membership' &&
      input.targetType !== 'entitlement' &&
      input.targetType !== 'permission'
    ) {
      throw badRequest('targetType is not supported for lifecycle signals');
    }
    if (input.signalType === 'scim_active_false' && input.targetType === 'account') {
      if (!this.accountSuspensionSignals) {
        throw new Error('lifecycle_signal_account_service_unavailable');
      }
      try {
        return await this.accountSuspensionSignals.record(
          tenantId,
          { ...input, signalType: 'scim_active_false', targetType: 'account' },
          await hashStableJson(input)
        );
      } catch (error) {
        if (error instanceof LifecycleSignalConflictError) throw conflict(error.message);
        if (error instanceof LifecycleSignalInputError) throw badRequest(error.message);
        throw error;
      }
    }
    const now = this.now();
    const dedupeKey = [
      input.sourceType,
      input.sourceId,
      input.sourceEventId,
      input.signalType,
      input.targetType,
      input.targetId,
    ].join(':');
    const existingEvent = await this.requireCore().queryOne<{
      id: string;
      processing_state: string;
      decision: string | null;
      reason_codes_json: string | null;
      subject_id: string | null;
      account_id: string | null;
      propagation_targets_json: string | null;
    }>(
      `SELECT id, processing_state, decision, reason_codes_json, subject_id, account_id, propagation_targets_json
         FROM external_lifecycle_signals
        WHERE tenant_id = ? AND record_kind = 'signal_event' AND source_type = ? AND source_id = ? AND dedupe_key = ?
        LIMIT 1`,
      [tenantId, input.sourceType, input.sourceId, dedupeKey]
    );
    if (existingEvent) {
      if (existingEvent.decision) {
        // The first attempt may have stopped after the decision committed and before the row on
        // the account database was revoked or the cache invalidated: the decision names the
        // account and subject and the row state it saw, so the revocation is completed here.
        const revocation =
          existingEvent.decision === 'revoke' && input.targetType === 'group_membership'
            ? await this.completeDecidedRevocation(tenantId, input.targetId, {
                subject_id: existingEvent.subject_id,
                account_id: existingEvent.account_id,
                propagation_targets_json: existingEvent.propagation_targets_json,
              })
            : null;
        return {
          signalEventId: existingEvent.id,
          decision: existingEvent.decision,
          reasonCodes: parseJsonArray(existingEvent.reason_codes_json),
          idempotent: true,
          ...(revocation === 'membership_changed' ? { notes: ['membership_changed'] } : {}),
        };
      }
      throw conflict('Lifecycle signal has no committed decision');
    }

    const signalEventId = createId('external_lifecycle_signal_event');
    const ownership = input.ownership ?? (await this.findAssignmentOwnership(tenantId, input));
    const decision = decideLifecycleSignalRevocation({
      signalType: input.signalType,
      targetType: input.targetType,
      targetId: input.targetId,
      ownership,
      now,
    });
    const ownershipGuard = input.ownership
      ? { where: '1=1', params: [] }
      : await this.assignmentOwnershipGuard(tenantId, input, ownership);
    const eventGuard: LogIcebergSqlGuard = {
      where: `EXISTS(SELECT 1 FROM external_lifecycle_signals WHERE tenant_id=? AND record_kind='signal_event' AND id=? AND processing_state='processing' AND observed_at=?) AND (${ownershipGuard.where})`,
      params: [tenantId, signalEventId, now, ...ownershipGuard.params],
    };
    const decisionId = createId('external_lifecycle_signal_decision');
    // Revoking a membership writes in two databases, in this order: (a) the event and the
    // decision, which names the subject, on the metadata database in one guarded batch (refused,
    // with nothing revoked, when the ownership changed meanwhile); then (b) the row on the
    // subject's account database is revoked and the subject's cached claims dropped. A retry
    // after a failure in (b) finds the decision and completes (b).
    const membershipTarget =
      decision.decision === 'revoke' && input.targetType === 'group_membership'
        ? await this.lifecycleMembershipTarget(tenantId, input)
        : null;
    const plan = this.corePlan();
    await plan.executor.execute(
      `INSERT INTO external_lifecycle_signals (id,record_kind,tenant_id,source_type,source_id,source_event_id,source_timestamp,observed_at,binding_version,payload_ref,signal_type,dedupe_key,processing_state,subject_id,account_id,target_id,decision,propagation_targets_json,reason_codes_json,decision_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        signalEventId,
        'signal_event',
        tenantId,
        input.sourceType,
        input.sourceId,
        input.sourceEventId,
        input.sourceTimestamp ?? null,
        now,
        input.bindingVersion ?? null,
        input.payloadRef ?? null,
        input.signalType,
        dedupeKey,
        'processing',
        membershipTarget?.subjectId ?? input.subjectId ?? null,
        membershipTarget?.accountId ?? input.accountId ?? null,
        input.targetId,
        decision.decision,
        stableJson([
          {
            targetType: input.targetType,
            targetId: input.targetId,
            ...(membershipTarget
              ? { membershipUpdatedAt: membershipTarget.observedUpdatedAt }
              : {}),
          },
        ]),
        stableJson(decision.reasonCodes),
        stableJson({ id: decisionId, created_at: now }),
        now,
        now,
      ]
    );
    await this.applyLifecycleSignalDecision(
      tenantId,
      input,
      decision,
      plan.executor,
      now,
      membershipTarget
    );
    await plan.executor.execute(
      `UPDATE external_lifecycle_signals SET processing_state=?,updated_at=? WHERE tenant_id=? AND record_kind='signal_event' AND id=?`,
      ['processed', now, tenantId, signalEventId]
    );
    const prepared = await this.prepareCoreEvent(tenantId, {
      sourceDataset: 'core.core_audit_events',
      logType: 'audit',
      eventAt: now,
      expiresAt: null,
      overview: {
        action: 'provisioning.revocation',
        result: decision.decision,
        subject_id: input.subjectId ?? input.accountId ?? undefined,
      },
      row: {
        id: signalEventId + ':revocation',
        tenant_id: tenantId,
        event_category: 'provisioning_revocation',
        event_type: 'provisioning.revocation',
        result: decision.decision,
        subject_id: input.subjectId ?? null,
        account_id: input.accountId ?? null,
        resource_type: input.targetType,
        resource_id: input.targetId,
        payload_json: stableJson({
          source_event_id: signalEventId,
          target_type: input.targetType,
          target_id: input.targetId,
          decision: decision.decision,
          reason_codes: decision.reasonCodes,
        }),
        event_at: now,
        created_at: now,
      },
    });
    let revocation: DecidedRevocation | null = null;
    if (prepared.state === 'committed' || prepared.state === 'published') {
      // Already committed by an earlier attempt: (b) may still be owed.
      if (membershipTarget)
        revocation = await this.revokeDecidedMembership(tenantId, membershipTarget);
      await prepared.dispatch();
    } else {
      const firstGuard = {
        where: `(${ownershipGuard.where}) AND NOT EXISTS(SELECT 1 FROM external_lifecycle_signals WHERE tenant_id=? AND record_kind='signal_event' AND source_type=? AND source_id=? AND dedupe_key=?)`,
        params: [...ownershipGuard.params, tenantId, input.sourceType, input.sourceId, dedupeKey],
      };
      await this.requireCore().batch(
        prepared.wrapBusinessBatch(
          plan.statements.map((statement, index) =>
            this.guardCoreMutation(statement, index === 0 ? firstGuard : eventGuard)
          ),
          {
            where: `EXISTS(SELECT 1 FROM external_lifecycle_signals e WHERE e.tenant_id=? AND e.record_kind='signal_event' AND e.id=? AND e.processing_state='processed' AND e.observed_at=? AND e.decision=? AND e.reason_codes_json=?)`,
            params: [
              tenantId,
              signalEventId,
              now,
              decision.decision,
              stableJson(decision.reasonCodes),
            ],
          }
        )
      );
      if (!(await this.coreEventCommitted(prepared)))
        throw conflict('business state changed before log publication');
      // (b), after the commit and before the log dispatch, whose failure must not leave the
      // membership or its cached roles in place.
      if (membershipTarget)
        revocation = await this.revokeDecidedMembership(tenantId, membershipTarget);
      await prepared.dispatch();
    }
    return {
      signalEventId,
      decision: decision.decision,
      reasonCodes: decision.reasonCodes,
      ...(revocation === 'membership_changed' ? { notes: ['membership_changed'] } : {}),
    };
  }

  async createKeyRegistry(tenantId: string, input: CreateKeyRegistryRequest) {
    validateRequiredString(input.keyPurpose, 'keyPurpose');
    validateRequiredString(input.algorithm, 'algorithm');
    validateRequiredString(input.backendType, 'backendType');
    validateRequiredString(input.materialRef, 'materialRef');
    if (!isRecord(input.scope)) {
      throw badRequest('scope must be an object');
    }
    if (input.materialMetadata) {
      assertNoSensitiveMetadata(input.materialMetadata, 'materialMetadata');
    }
    assertSafeMaterialBackend(input.backendType);
    assertSafeMaterialRef(input.materialRef);

    const now = this.now();
    const registryId = createId('key_registry');
    const versionId = createId('key_version');
    const materialRefId = createId('key_material_ref');
    await this.commitKeyAccessEvent(
      tenantId,
      registryId,
      {
        keyVersionId: versionId,
        actorId: input.actorId ?? null,
        accessType: 'registry.create',
        outcome: 'success',
      },
      async (tx) => {
        await tx.execute(
          `INSERT INTO secret_key_vault (
            id, tenant_id, vault_domain, purpose, scope_json, active_version_id, status, created_at, updated_at
          ) VALUES (?, ?, 'key_registry', ?, ?, ?, ?, ?, ?)`,
          [
            registryId,
            tenantId,
            input.keyPurpose,
            stableJson(input.scope),
            versionId,
            'active',
            now,
            now,
          ]
        );
        await tx.execute(
          `INSERT INTO secret_key_vault (
            id, tenant_id, vault_domain, parent_id, version_number, status, algorithm,
            backend_type, material_ref, metadata_json, material_refs_json,
            activated_at, retired_at, created_at, updated_at
          ) VALUES (?, ?, 'key_version', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            versionId,
            tenantId,
            registryId,
            1,
            'active',
            input.algorithm,
            input.backendType,
            input.materialRef,
            input.materialMetadata ? stableJson(input.materialMetadata) : null,
            stableJson([
              {
                id: materialRefId,
                backend_type: input.backendType,
                material_ref: input.materialRef,
                metadata_json: input.materialMetadata ? stableJson(input.materialMetadata) : null,
                created_at: now,
              },
            ]),
            now,
            null,
            now,
            now,
          ]
        );
      }
    );
    return {
      id: registryId,
      tenantId,
      activeVersionId: versionId,
      keyPurpose: input.keyPurpose,
      status: 'active',
    };
  }

  async listKeyRegistries(tenantId: string) {
    const rows = await this.adapter.query<{
      id: string;
      purpose?: string;
      key_purpose?: string;
      scope_json: string;
      active_version_id: string | null;
      status: string;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT id, purpose AS key_purpose, scope_json, active_version_id, status, created_at, updated_at
         FROM secret_key_vault
        WHERE tenant_id = ? AND vault_domain = 'key_registry'
        ORDER BY updated_at DESC`,
      [tenantId]
    );
    return rows.map((row) => ({
      id: row.id,
      tenantId,
      keyPurpose: row.key_purpose ?? row.purpose ?? '',
      scope: parseJsonObject(row.scope_json, {}),
      activeVersionId: row.active_version_id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async rotateKeyRegistry(
    tenantId: string,
    keyRegistryId: string,
    input: RotateKeyRegistryRequest
  ) {
    validateRequiredString(keyRegistryId, 'keyRegistryId');
    validateRequiredString(input.algorithm, 'algorithm');
    validateRequiredString(input.backendType, 'backendType');
    validateRequiredString(input.materialRef, 'materialRef');
    if (input.materialMetadata) {
      assertNoSensitiveMetadata(input.materialMetadata, 'materialMetadata');
    }
    assertSafeMaterialBackend(input.backendType);
    assertSafeMaterialRef(input.materialRef);
    const jobMode = input.jobMode ?? 'rewrap';
    if (!KEY_JOB_MODES.has(jobMode)) {
      throw badRequest('jobMode is not supported');
    }
    const registry = await this.adapter.queryOne<{ active_version_id: string | null }>(
      `SELECT active_version_id
         FROM secret_key_vault
        WHERE tenant_id = ? AND vault_domain = 'key_registry' AND id = ? AND status = ?`,
      [tenantId, keyRegistryId, 'active']
    );
    if (!registry) {
      throw notFound('key registry not found');
    }
    const latest = await this.adapter.queryOne<{ version?: number; version_number?: number }>(
      `SELECT version_number AS version
         FROM secret_key_vault
        WHERE tenant_id = ? AND vault_domain = 'key_version' AND parent_id = ?
        ORDER BY version_number DESC
        LIMIT 1`,
      [tenantId, keyRegistryId]
    );
    const now = this.now();
    const nextVersion = Number(latest?.version ?? latest?.version_number ?? 0) + 1;
    const versionId = createId('key_version');
    const materialRefId = createId('key_material_ref');
    const jobs: Array<{ id: string; type: 'rewrap' | 'blind_index_rotation' }> = [];
    await this.commitKeyAccessEvent(
      tenantId,
      keyRegistryId,
      {
        keyVersionId: versionId,
        actorId: input.actorId ?? null,
        accessType: 'registry.rotate',
        outcome: 'success',
      },
      async (tx) => {
        await tx.execute(
          `INSERT INTO secret_key_vault (
            id, tenant_id, vault_domain, parent_id, version_number, status, algorithm,
            backend_type, material_ref, metadata_json, material_refs_json,
            activated_at, retired_at, created_at, updated_at
          ) VALUES (?, ?, 'key_version', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            versionId,
            tenantId,
            keyRegistryId,
            nextVersion,
            'active',
            input.algorithm,
            input.backendType,
            input.materialRef,
            input.materialMetadata ? stableJson(input.materialMetadata) : null,
            stableJson([
              {
                id: materialRefId,
                backend_type: input.backendType,
                material_ref: input.materialRef,
                metadata_json: input.materialMetadata ? stableJson(input.materialMetadata) : null,
                created_at: now,
              },
            ]),
            now,
            null,
            now,
            now,
          ]
        );
        if (registry.active_version_id) {
          await tx.execute(
            `UPDATE secret_key_vault
                SET status = ?, retired_at = ?, updated_at = ?
              WHERE tenant_id = ? AND vault_domain = 'key_version' AND id = ?`,
            ['retiring', now, now, tenantId, registry.active_version_id]
          );
        }
        await tx.execute(
          `UPDATE secret_key_vault
              SET active_version_id = ?, updated_at = ?
            WHERE tenant_id = ? AND vault_domain = 'key_registry' AND id = ?`,
          [versionId, now, tenantId, keyRegistryId]
        );
        if (jobMode === 'rewrap' || jobMode === 'both') {
          const jobId = createId('rewrap_job');
          jobs.push({ id: jobId, type: 'rewrap' });
          await tx.execute(
            `INSERT INTO admin_jobs (
            id, tenant_id, job_type, control_operation_id, config, status, cursor_json,
            created_by, created_at, updated_at
          ) VALUES (?, ?, 'rewrap', ?, ?, ?, ?, 'system', ?, ?)`,
            [
              jobId,
              tenantId,
              keyRegistryId,
              stableJson({
                keyRegistryId,
                sourceVersionId: registry.active_version_id ?? null,
                targetVersionId: versionId,
                artifactScope: input.artifactScope ?? { scope: 'registry', keyRegistryId },
              }),
              'queued',
              stableJson({ offset: 0 }),
              now,
              now,
            ]
          );
        }
        if (jobMode === 'blind_index' || jobMode === 'both') {
          const jobId = createId('blind_index_rotation_job');
          jobs.push({ id: jobId, type: 'blind_index_rotation' });
          await tx.execute(
            `INSERT INTO admin_jobs (
            id, tenant_id, job_type, control_operation_id, config, status, cursor_json,
            created_by, created_at, updated_at
          ) VALUES (?, ?, 'blind_index_rotation', ?, ?, ?, ?, 'system', ?, ?)`,
            [
              jobId,
              tenantId,
              keyRegistryId,
              stableJson({
                keyRegistryId,
                sourceVersionId: registry.active_version_id ?? null,
                targetVersionId: versionId,
              }),
              'queued',
              stableJson({ phase: 'dual_read', offset: 0 }),
              now,
              now,
            ]
          );
        }
      }
    );
    return {
      keyRegistryId,
      activeVersionId: versionId,
      version: nextVersion,
      jobs,
    };
  }

  async recordKeyAccess(tenantId: string, keyRegistryId: string, input: RecordKeyAccessRequest) {
    validateRequiredString(keyRegistryId, 'keyRegistryId');
    validateRequiredString(input.accessType, 'accessType');
    validateRequiredString(input.outcome, 'outcome');
    if (!KEY_ACCESS_TYPES.has(input.accessType)) {
      throw badRequest('accessType is not supported for key access events');
    }
    if (!KEY_ACCESS_OUTCOMES.has(input.outcome)) {
      throw badRequest('outcome is not supported for key access events');
    }
    await this.ensureKeyRegistry(tenantId, keyRegistryId);
    if (input.keyVersionId) {
      await this.ensureKeyVersion(tenantId, keyRegistryId, input.keyVersionId);
    }
    await this.commitKeyAccessEvent(tenantId, keyRegistryId, input);
    return { keyRegistryId, recorded: true };
  }

  async createFederationTrustSource(
    tenantId: string,
    input: CreateFederationTrustSourceRequest,
    beforeWrite?: () => Promise<void>
  ) {
    validateRequiredString(input.sourceType, 'sourceType');
    validateRequiredString(input.sourceKey, 'sourceKey');
    validateRequiredString(input.displayName, 'displayName');
    if (!FEDERATION_TRUST_SOURCE_TYPES.has(input.sourceType)) {
      throw badRequest('sourceType is not supported for federation trust');
    }
    const lifecycleState = input.lifecycleState ?? 'draft';
    if (!FEDERATION_TRUST_LIFECYCLE_STATES.has(lifecycleState)) {
      throw badRequest('lifecycleState is not supported for federation trust sources');
    }
    if (input.protocolPayload) {
      assertNoSensitiveMetadata(input.protocolPayload, 'protocolPayload');
      validateSAMLFederationProtocolPayload(input.protocolPayload);
    }
    const protocolPayload = input.protocolPayload
      ? resetSAMLFederationPollingRuntimeState(
          normalizeSAMLFederationProtocolPayload(input.protocolPayload)
        )
      : undefined;
    if (input.anchors !== undefined && !Array.isArray(input.anchors)) {
      throw badRequest('anchors must be an array');
    }
    if (input.scopeBindings !== undefined && !Array.isArray(input.scopeBindings)) {
      throw badRequest('scopeBindings must be an array');
    }
    for (const anchor of input.anchors ?? []) {
      validateRequiredString(anchor.anchorType, 'anchor.anchorType');
      validateRequiredString(anchor.anchorHash, 'anchor.anchorHash');
    }
    for (const binding of input.scopeBindings ?? []) {
      validateRequiredString(binding.scopeType, 'scopeBinding.scopeType');
    }
    const now = this.now();
    const sourceId = createId('federation_trust_source');
    const trustContext = buildSAMLFederationTrustContext(input, protocolPayload);
    const snapshotHash = await hashStableJson(trustContext);
    const storedAnchors = (input.anchors ?? []).map((anchor) => {
      validateRequiredString(anchor.anchorType, 'anchor.anchorType');
      validateRequiredString(anchor.anchorHash, 'anchor.anchorHash');
      return {
        id: createId('federation_trust_anchor'),
        anchor_type: anchor.anchorType,
        anchor_hash: anchor.anchorHash,
        anchor_ref: anchor.anchorRef ?? null,
        not_before: anchor.notBefore ?? null,
        not_after: anchor.notAfter ?? null,
        lifecycle_state: 'active',
        created_at: now,
        updated_at: now,
      };
    });
    const storedBindings = (input.scopeBindings ?? []).map((binding) => {
      validateRequiredString(binding.scopeType, 'scopeBinding.scopeType');
      return {
        id: createId('federation_trust_scope_binding'),
        scope_type: binding.scopeType,
        scope_id: binding.scopeId ?? null,
        priority: binding.priority ?? 0,
        lifecycle_state: 'active',
        created_at: now,
        updated_at: now,
      };
    });
    const storedSnapshots = [
      {
        id: createId('federation_trust_context_snapshot'),
        snapshot_hash: snapshotHash,
        trust_context_json: stableJson(trustContext),
        lifecycle_state: lifecycleState === 'active' ? 'active' : 'draft',
        created_at: now,
        activated_at: lifecycleState === 'active' ? now : null,
      },
    ];
    await beforeWrite?.();
    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO federation_trust_sources (
          id, tenant_id, source_type, source_key, display_name, lifecycle_state,
          protocol_payload_json, active_snapshot_hash, anchors_json, scope_bindings_json,
          snapshots_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sourceId,
          tenantId,
          input.sourceType,
          input.sourceKey,
          input.displayName,
          lifecycleState,
          protocolPayload ? stableJson(protocolPayload) : null,
          snapshotHash,
          stableJson(storedAnchors),
          stableJson(storedBindings),
          stableJson(storedSnapshots),
          now,
          now,
        ]
      );
    });
    return {
      id: sourceId,
      tenantId,
      sourceType: input.sourceType,
      sourceKey: input.sourceKey,
      lifecycleState,
      snapshotHash,
    };
  }

  async updateFederationTrustSource(
    tenantId: string,
    trustSourceId: string,
    input: UpdateFederationTrustSourceRequest,
    beforeWrite?: () => Promise<void>
  ) {
    validateRequiredString(trustSourceId, 'trustSourceId');
    validateRequiredString(input.sourceType, 'sourceType');
    validateRequiredString(input.sourceKey, 'sourceKey');
    validateRequiredString(input.displayName, 'displayName');
    if (!FEDERATION_TRUST_SOURCE_TYPES.has(input.sourceType)) {
      throw badRequest('sourceType is not supported for federation trust');
    }
    const lifecycleState = input.lifecycleState ?? 'draft';
    if (!FEDERATION_TRUST_LIFECYCLE_STATES.has(lifecycleState)) {
      throw badRequest('lifecycleState is not supported for federation trust sources');
    }
    if (input.protocolPayload) {
      assertNoSensitiveMetadata(input.protocolPayload, 'protocolPayload');
      validateSAMLFederationProtocolPayload(input.protocolPayload);
    }
    const requestedPayload = input.protocolPayload
      ? resetSAMLFederationPollingRuntimeState(
          normalizeSAMLFederationProtocolPayload(input.protocolPayload)
        )
      : undefined;
    if (input.anchors !== undefined && !Array.isArray(input.anchors)) {
      throw badRequest('anchors must be an array');
    }
    if (input.scopeBindings !== undefined && !Array.isArray(input.scopeBindings)) {
      throw badRequest('scopeBindings must be an array');
    }
    if (!Number.isSafeInteger(input.expectedUpdatedAt) || input.expectedUpdatedAt < 0) {
      throw badRequest('expectedUpdatedAt must be a non-negative integer');
    }
    for (const anchor of input.anchors ?? []) {
      validateRequiredString(anchor.anchorType, 'anchor.anchorType');
      validateRequiredString(anchor.anchorHash, 'anchor.anchorHash');
    }
    for (const binding of input.scopeBindings ?? []) {
      validateRequiredString(binding.scopeType, 'scopeBinding.scopeType');
    }

    const now = this.now();
    const trustContext = buildSAMLFederationTrustContext(input, requestedPayload);
    const snapshotHash = await hashStableJson(trustContext);
    const current = await this.adapter.queryOne<{
      updated_at: number;
      protocol_payload_json: string | null;
      active_snapshot_hash?: string | null;
      snapshots_json?: string | null;
      snapshot_hash?: string | null;
    }>(
      `SELECT source.updated_at,
              source.protocol_payload_json,
              source.active_snapshot_hash,
              source.snapshots_json
         FROM federation_trust_sources source
        WHERE source.tenant_id = ? AND source.id = ?`,
      [tenantId, trustSourceId]
    );
    if (!current) throw notFound('federation trust source not found');
    if (current.updated_at !== input.expectedUpdatedAt) {
      throw conflict('federation trust source was modified by another operation');
    }
    const existingSnapshots = parseStoredJsonArray<{
      id: string;
      snapshot_hash: string;
      trust_context_json: string;
      lifecycle_state: string;
      created_at: number;
      activated_at: number | null;
    }>(current.snapshots_json);
    const latestSnapshotHash =
      current.active_snapshot_hash ??
      [...existingSnapshots].sort(
        (a, b) =>
          (b.created_at ?? 0) - (a.created_at ?? 0) ||
          String(b.id ?? '').localeCompare(String(a.id ?? ''))
      )[0]?.snapshot_hash ??
      current.snapshot_hash ??
      null;
    const trustContextChanged = latestSnapshotHash !== snapshotHash;
    // The same trust context keeps its fetch history; a new one starts stale, as on create.
    const protocolPayload =
      requestedPayload && !trustContextChanged
        ? carrySAMLFederationPollingRuntimeState(requestedPayload, current.protocol_payload_json)
        : requestedPayload;
    const previousExceptions = parseFederationExceptions(current.protocol_payload_json);
    const nextExceptions = parseFederationExceptions(protocolPayload ?? null);
    const exceptionsChange = {
      added: nextExceptions.excludedEntityIds.filter(
        (entityId) => !previousExceptions.excludedEntityIds.includes(entityId)
      ),
      removed: previousExceptions.excludedEntityIds.filter(
        (entityId) => !nextExceptions.excludedEntityIds.includes(entityId)
      ),
    };
    const previousSelection = parseFederationIdPSelection(current.protocol_payload_json);
    const nextSelection = parseFederationIdPSelection(protocolPayload ?? null);
    const idpSelectionChanged =
      previousSelection.mode !== nextSelection.mode ||
      previousSelection.discoveryServiceUrl !== nextSelection.discoveryServiceUrl;
    const writeTime = Math.max(now, input.expectedUpdatedAt + 1);
    const storedAnchors = (input.anchors ?? []).map((anchor) => ({
      id: createId('federation_trust_anchor'),
      anchor_type: anchor.anchorType,
      anchor_hash: anchor.anchorHash,
      anchor_ref: anchor.anchorRef ?? null,
      not_before: anchor.notBefore ?? null,
      not_after: anchor.notAfter ?? null,
      lifecycle_state: 'active',
      created_at: now,
      updated_at: now,
    }));
    const storedBindings = (input.scopeBindings ?? []).map((binding) => ({
      id: createId('federation_trust_scope_binding'),
      scope_type: binding.scopeType,
      scope_id: binding.scopeId ?? null,
      priority: binding.priority ?? 0,
      lifecycle_state: 'active',
      created_at: now,
      updated_at: now,
    }));
    const nextSnapshots = [
      ...existingSnapshots.map((s) =>
        s.lifecycle_state === 'active' || s.lifecycle_state === 'draft'
          ? { ...s, lifecycle_state: 'retired' }
          : s
      ),
      {
        id: createId('federation_trust_context_snapshot'),
        snapshot_hash: snapshotHash,
        trust_context_json: stableJson(trustContext),
        lifecycle_state: lifecycleState === 'active' ? 'active' : 'draft',
        created_at: now,
        activated_at: lifecycleState === 'active' ? now : null,
      },
    ];
    await beforeWrite?.();
    await this.adapter.transaction(async (tx) => {
      const sourceUpdate = await tx.execute(
        `UPDATE federation_trust_sources
            SET source_type = ?,
                source_key = ?,
                display_name = ?,
                lifecycle_state = ?,
                protocol_payload_json = ?,
                active_metadata_document_id = CASE WHEN ? = 1 THEN NULL
                                                   ELSE active_metadata_document_id END,
                active_snapshot_hash = ?,
                anchors_json = ?,
                scope_bindings_json = ?,
                snapshots_json = ?,
                updated_at = ?
          WHERE tenant_id = ? AND id = ? AND updated_at = ?
            AND (refresh_operation_token IS NULL OR refresh_operation_expires_at <= ?)`,
        [
          input.sourceType,
          input.sourceKey,
          input.displayName,
          lifecycleState,
          protocolPayload ? stableJson(protocolPayload) : null,
          trustContextChanged ? 1 : 0,
          snapshotHash,
          stableJson(storedAnchors),
          stableJson(storedBindings),
          stableJson(nextSnapshots),
          writeTime,
          tenantId,
          trustSourceId,
          input.expectedUpdatedAt,
          now,
        ]
      );
      if (sourceUpdate.rowsAffected !== 1) {
        throw conflict('federation trust source was modified by another operation');
      }
      if (trustContextChanged) {
        // A changed URL, trust anchor, or runtime policy must never inherit entities verified
        // under the previous trust context. A successful refresh repopulates this directory.
        await tx.execute(
          "DELETE FROM federation_saml_runtime_entities WHERE tenant_id = ? AND trust_source_id = ? AND record_kind = 'runtime_entity'",
          [tenantId, trustSourceId]
        );
      }
    });

    return {
      id: trustSourceId,
      tenantId,
      sourceType: input.sourceType,
      sourceKey: input.sourceKey,
      lifecycleState,
      snapshotHash,
      updatedAt: writeTime,
      trustContextChanged,
      exceptionsChange,
      idpSelectionChanged,
    };
  }

  async deleteFederationTrustSource(
    tenantId: string,
    trustSourceId: string,
    beforeWrite?: () => Promise<void>
  ) {
    validateRequiredString(trustSourceId, 'trustSourceId');
    await this.ensureFederationTrustSource(tenantId, trustSourceId);
    await beforeWrite?.();
    const now = this.now();
    await this.adapter.transaction(async (tx) => {
      const retirement = await tx.execute(
        `UPDATE federation_trust_sources
            SET lifecycle_state = 'retired',
                active_metadata_document_id = NULL,
                refresh_operation_token = NULL,
                refresh_operation_expires_at = NULL,
                updated_at = ?
          WHERE tenant_id = ? AND id = ?
            AND (refresh_operation_token IS NULL OR refresh_operation_expires_at <= ?)`,
        [now, tenantId, trustSourceId, now]
      );
      if (retirement.rowsAffected !== 1) {
        throw conflict('federation trust source refresh is in progress');
      }
      await tx.execute(
        `DELETE FROM admin_jobs
          WHERE job_type = 'federation_metadata_refresh'
            AND tenant_id = ?
            AND control_operation_id = ?`,
        [tenantId, trustSourceId]
      );
      await tx.execute(
        `DELETE FROM admin_audit_log
          WHERE event_kind = 'federation_validation'
            AND tenant_id = ?
            AND resource_type = 'federation_trust_source'
            AND resource_id = ?`,
        [tenantId, trustSourceId]
      );
      await tx.execute(
        'DELETE FROM federation_saml_runtime_entities WHERE tenant_id = ? AND trust_source_id = ?',
        [tenantId, trustSourceId]
      );
      await tx.execute('DELETE FROM federation_trust_sources WHERE tenant_id = ? AND id = ?', [
        tenantId,
        trustSourceId,
      ]);
    });
    return { success: true };
  }

  async listFederationTrustSources(tenantId: string) {
    const rows = await this.adapter.query<FederationTrustSourceRow>(
      `SELECT id, source_type, source_key, display_name, lifecycle_state,
              protocol_payload_json, active_metadata_document_id, created_at, updated_at
         FROM federation_trust_sources
        WHERE tenant_id = ?
        ORDER BY updated_at DESC`,
      [tenantId]
    );
    const statuses = await this.federationTrustSourceStatuses(
      tenantId,
      rows.map((row) => row.id)
    );
    return rows.map((row) => ({
      ...mapFederationTrustSourceRow(tenantId, row),
      status: statuses.get(row.id) ?? federationTrustSourceStatus(row, null, 0),
    }));
  }

  /** One source with its status, or 404. */
  async getFederationTrustSource(tenantId: string, trustSourceId: string) {
    validateRequiredString(trustSourceId, 'trustSourceId');
    const row = await this.adapter.queryOne<FederationTrustSourceRow>(
      `SELECT id, source_type, source_key, display_name, lifecycle_state,
              protocol_payload_json, active_metadata_document_id, created_at, updated_at
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, trustSourceId]
    );
    if (!row) throw notFound('federation trust source not found');
    const statuses = await this.federationTrustSourceStatuses(tenantId, [row.id]);
    return {
      federationTrustSource: mapFederationTrustSourceRow(tenantId, row),
      status: statuses.get(row.id) ?? federationTrustSourceStatus(row, null, 0),
    };
  }

  /**
   * The entities of a source's active (verified) document, one page at a time. Search is a
   * substring match on the display name and entityID; the page is keyed by name then entityID so
   * a page never repeats or skips a row while the inventory stays the same.
   */
  async listFederationTrustSourceEntities(
    tenantId: string,
    trustSourceId: string,
    query: FederationTrustSourceEntitiesQuery
  ): Promise<FederationTrustSourceEntitiesPage> {
    validateRequiredString(trustSourceId, 'trustSourceId');
    const limit = Math.min(
      Math.max(Number.isInteger(query.limit) ? (query.limit as number) : 50, 1),
      FEDERATION_ENTITY_PAGE_MAX
    );
    const q = (query.q ?? '').trim().slice(0, FEDERATION_ENTITY_SEARCH_MAX_LENGTH);
    if (query.role !== undefined && !FEDERATION_ENTITY_ROLE_FILTERS.has(query.role)) {
      throw badRequest('role must be saml_idp, saml_sp or ambiguous');
    }
    if (query.state !== undefined && !FEDERATION_ENTITY_STATE_FILTERS.has(query.state)) {
      throw badRequest('state must be participating, excluded or explicit');
    }
    if (query.sort !== undefined && !FEDERATION_ENTITY_SORTS.has(query.sort)) {
      throw badRequest('sort must be name or entityId');
    }
    if (query.direction !== undefined && !FEDERATION_ENTITY_DIRECTIONS.has(query.direction)) {
      throw badRequest('direction must be asc or desc');
    }
    const keywords = normalizeFederationEntityKeywords(query.keywords);
    const sortByEntityId = query.sort === 'entityId';
    const descending = query.direction === 'desc';
    const cursor = decodeFederationEntityCursor(query.cursor);
    const source = await this.adapter.queryOne<FederationTrustSourceRow>(
      `SELECT id, source_type, source_key, display_name, lifecycle_state,
              protocol_payload_json, active_metadata_document_id, created_at, updated_at
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, trustSourceId]
    );
    if (!source) throw notFound('federation trust source not found');
    const { excludedEntityIds } = parseFederationExceptions(source.protocol_payload_json);
    const policy = parseFederationRuntimeResolutionPolicy(source.protocol_payload_json);
    const explicit = await this.explicitSamlProvidersByEntityId(tenantId);
    if (!source.active_metadata_document_id) {
      return { items: [], nextCursor: null, total: 0, explicitLookupAvailable: explicit !== null };
    }

    const where: string[] = [
      'e.tenant_id = ?',
      "e.record_kind = 'entity_summary'",
      'e.metadata_document_id = ?',
    ];
    const params: unknown[] = [tenantId, source.active_metadata_document_id];
    if (q) {
      const like = `%${escapeLike(q)}%`;
      where.push(`(e.display_name LIKE ? ESCAPE '\\' OR e.entity_id LIKE ? ESCAPE '\\')`);
      params.push(like, like);
    }
    if (query.role === 'ambiguous') {
      where.push(`e.entity_role = 'ambiguous'`);
    } else if (query.role) {
      where.push(`e.entity_role IN (?, 'ambiguous')`);
      params.push(query.role);
    }
    const baseWhere = where.join(' AND ');
    const sortExpression = sortByEntityId ? 'e.entity_id' : 'COALESCE(e.display_name, e.entity_id)';
    const comparison = descending ? '<' : '>';
    const direction = descending ? 'DESC' : 'ASC';

    const needsInMemoryFilter = keywords.length > 0 || query.state !== undefined;
    let totalCount = 0;
    let rows: FederationEntitySummaryRow[];

    if (!needsInMemoryFilter) {
      const totalRow = await this.adapter.queryOne<{ total: number | string }>(
        `SELECT COUNT(*) AS total FROM federation_saml_runtime_entities e WHERE ${baseWhere}`,
        params
      );
      totalCount = Number(totalRow?.total ?? 0);
      const pageWhere = cursor
        ? `${baseWhere} AND (${sortExpression} ${comparison} ? OR (${sortExpression} = ? AND e.entity_id ${comparison} ?))`
        : baseWhere;
      const pageParams = cursor
        ? [...params, cursor.sortKey, cursor.sortKey, cursor.entityId]
        : params;
      rows = await this.adapter.query<FederationEntitySummaryRow>(
        `SELECT e.entity_id, e.entity_role, e.display_name, e.summary_json
           FROM federation_saml_runtime_entities e
          WHERE ${pageWhere}
          ORDER BY ${sortExpression} ${direction}, e.entity_id ${direction}
          LIMIT ?`,
        [...pageParams, limit + 1]
      );
    } else {
      const keywordSet = new Set(keywords);
      const excludedSet = new Set(excludedEntityIds);
      const idpSet = new Set(query.role === 'saml_sp' || !explicit ? [] : [...explicit.idp.keys()]);
      const spSet = new Set(query.role === 'saml_idp' || !explicit ? [] : [...explicit.sp.keys()]);
      const allRows = await this.adapter.query<FederationEntitySummaryRow>(
        `SELECT e.entity_id, e.entity_role, e.display_name, e.summary_json
           FROM federation_saml_runtime_entities e
          WHERE ${baseWhere}
          ORDER BY ${sortExpression} ${direction}, e.entity_id ${direction}`,
        params
      );
      const filtered = allRows.filter((row) => {
        if (keywordSet.size > 0) {
          const summary = row.summary_json ? parseJsonObject(row.summary_json, {}) : {};
          const rowKeywords = Array.isArray(summary.keywords) ? summary.keywords : [];
          if (!rowKeywords.some((kw) => typeof kw === 'string' && keywordSet.has(kw))) {
            return false;
          }
        }
        if (query.state === 'excluded') {
          if (!excludedSet.has(row.entity_id)) return false;
        } else if (query.state === 'participating') {
          if (excludedSet.has(row.entity_id)) return false;
        } else if (query.state === 'explicit') {
          const matchesIdp =
            (row.entity_role === 'saml_idp' || row.entity_role === 'ambiguous') &&
            idpSet.has(row.entity_id);
          const matchesSp =
            (row.entity_role === 'saml_sp' || row.entity_role === 'ambiguous') &&
            spSet.has(row.entity_id);
          if (!matchesIdp && !matchesSp) return false;
        }
        return true;
      });
      totalCount = filtered.length;
      const afterCursor = cursor
        ? filtered.filter((row) => {
            const sortKey = sortByEntityId ? row.entity_id : (row.display_name ?? row.entity_id);
            const cmp =
              sortKey < cursor.sortKey
                ? -1
                : sortKey > cursor.sortKey
                  ? 1
                  : row.entity_id < cursor.entityId
                    ? -1
                    : row.entity_id > cursor.entityId
                      ? 1
                      : 0;
            return descending ? cmp < 0 : cmp > 0;
          })
        : filtered;
      rows = afterCursor.slice(0, limit + 1);
    }
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const items = page.map((row) => {
      const summary = row.summary_json ? parseJsonObject(row.summary_json, {}) : {};
      const categories = Array.isArray(summary.entityCategories)
        ? summary.entityCategories.filter((item): item is string => typeof item === 'string')
        : [];
      const registrationAuthority =
        typeof summary.registrationAuthority === 'string' ? summary.registrationAuthority : null;
      const policyAllowed = policy
        ? evaluateFederationRuntimePolicy(
            { ...policy, excludedEntityIds: [] },
            categories,
            registrationAuthority,
            row.entity_id
          ).allowed
        : false;
      const role = normalizeFederationEntityRole(row.entity_role);
      // A row of one role shows that role's provider. An ambiguous row shows the provider of the
      // role filter when there is one, else the IdP's, else the SP's.
      const wantsIdp = role !== 'saml_sp' && query.role !== 'saml_sp';
      const wantsSp = role !== 'saml_idp' && query.role !== 'saml_idp';
      const explicitIdp = wantsIdp ? (explicit?.idp.get(row.entity_id) ?? null) : null;
      const explicitSp = wantsSp ? (explicit?.sp.get(row.entity_id) ?? null) : null;
      const explicitProvider = explicitIdp
        ? { id: explicitIdp, providerType: 'saml_idp' as const }
        : explicitSp
          ? { id: explicitSp, providerType: 'saml_sp' as const }
          : null;
      return {
        entityId: row.entity_id,
        role,
        displayName: row.display_name,
        logoUrl: typeof summary.logoUrl === 'string' ? summary.logoUrl : null,
        registrationAuthority,
        entityCategories: categories,
        validUntil: typeof summary.validUntil === 'string' ? summary.validUntil : null,
        excluded: excludedEntityIds.includes(row.entity_id),
        policyAllowed,
        explicitProviderId: explicitProvider?.id ?? null,
        explicitProviderType: explicitProvider?.providerType ?? null,
      } satisfies FederationTrustSourceEntityView;
    });
    return {
      items,
      nextCursor:
        rows.length > limit && last
          ? encodeFederationEntityCursor({
              sortKey: sortByEntityId ? last.entity_id : (last.display_name ?? last.entity_id),
              entityId: last.entity_id,
            })
          : null,
      total: totalCount,
      explicitLookupAvailable: explicit !== null,
    };
  }

  /**
   * The keywords the entities of a source's active document carry, grouped by kind with how many
   * entities carry each: what the entity list can be narrowed by. A role narrows it as it does the
   * list (an entity of both roles counts under either).
   */
  async listFederationTrustSourceEntityKeywords(
    tenantId: string,
    trustSourceId: string,
    query: { role?: string }
  ): Promise<{ categories: FederationEntityKeywordCategory[] }> {
    validateRequiredString(trustSourceId, 'trustSourceId');
    if (query.role !== undefined && !FEDERATION_ENTITY_ROLE_FILTERS.has(query.role)) {
      throw badRequest('role must be saml_idp, saml_sp or ambiguous');
    }
    const source = await this.adapter.queryOne<{ active_metadata_document_id: string | null }>(
      `SELECT active_metadata_document_id
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, trustSourceId]
    );
    if (!source) throw notFound('federation trust source not found');
    if (!source.active_metadata_document_id) return { categories: [] };
    const params: unknown[] = [tenantId, source.active_metadata_document_id];
    let roleWhere = '';
    if (query.role === 'ambiguous') {
      roleWhere = ` AND e.entity_role = 'ambiguous'`;
    } else if (query.role) {
      roleWhere = ` AND e.entity_role IN (?, 'ambiguous')`;
      params.push(query.role);
    }
    const rows = await this.adapter.query<{
      summary_json?: string | null;
      keyword?: string;
      count?: number | string;
    }>(
      `SELECT e.summary_json
         FROM federation_saml_runtime_entities e
        WHERE e.tenant_id = ?
          AND e.record_kind = 'entity_summary'
          AND e.metadata_document_id = ?${roleWhere}`,
      params
    );
    const countsByKeyword = new Map<string, number>();
    for (const row of rows) {
      if (typeof row.keyword === 'string' && row.count !== undefined) {
        countsByKeyword.set(
          row.keyword,
          (countsByKeyword.get(row.keyword) ?? 0) + Number(row.count)
        );
        continue;
      }
      const summary = row.summary_json ? parseJsonObject(row.summary_json, {}) : {};
      const rowKeywords = Array.isArray(summary.keywords) ? summary.keywords : [];
      for (const kw of rowKeywords) {
        if (typeof kw === 'string') {
          countsByKeyword.set(kw, (countsByKeyword.get(kw) ?? 0) + 1);
        }
      }
    }
    const topKeywords = [...countsByKeyword.entries()]
      .map(([keyword, count]) => ({ keyword, count }))
      .sort(
        (a, b) => b.count - a.count || (a.keyword < b.keyword ? -1 : a.keyword > b.keyword ? 1 : 0)
      )
      .slice(0, FEDERATION_ENTITY_KEYWORD_FACET_MAX);
    return {
      categories: groupFederationEntityKeywords(topKeywords),
    };
  }

  /**
   * The attributes the service providers of a source's active document ask for, each with how many
   * SPs ask for it and how many mark it required (an entity of both roles counts as an SP). The
   * counts come from the lists kept with each entity summary at import.
   */
  async listFederationTrustSourceRequestedAttributes(
    tenantId: string,
    trustSourceId: string
  ): Promise<FederationRequestedAttributes> {
    validateRequiredString(trustSourceId, 'trustSourceId');
    const source = await this.adapter.queryOne<{ active_metadata_document_id: string | null }>(
      `SELECT active_metadata_document_id
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, trustSourceId]
    );
    if (!source) throw notFound('federation trust source not found');
    if (!source.active_metadata_document_id) return { attributes: [], spTotal: 0, spRead: 0 };
    const documentId = source.active_metadata_document_id;
    const rows = await this.adapter.query<{ summary_json: string | null }>(
      `SELECT summary_json
         FROM federation_saml_runtime_entities
        WHERE tenant_id = ?
          AND record_kind = 'entity_summary'
          AND metadata_document_id = ?
          AND entity_role IN ('saml_sp', 'ambiguous')`,
      [tenantId, documentId]
    );
    let spTotal = 0;
    let spRead = 0;
    const byName = new Map<
      string,
      { name: string; friendlyName: string | null; requestedBy: number; requiredBy: number }
    >();
    for (const row of rows) {
      spTotal += 1;
      if (!row.summary_json) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.summary_json);
      } catch {
        continue;
      }
      if (!isRecord(parsed) || !Array.isArray(parsed.requestedAttributes)) continue;
      spRead += 1;
      for (const item of parsed.requestedAttributes) {
        if (!isRecord(item) || typeof item.name !== 'string') continue;
        const entry = byName.get(item.name) ?? {
          name: item.name,
          friendlyName: null,
          requestedBy: 0,
          requiredBy: 0,
        };
        entry.requestedBy += 1;
        if (item.required === true || item.required === 1 || item.required === 'true') {
          entry.requiredBy += 1;
        }
        if (
          typeof item.friendlyName === 'string' &&
          (entry.friendlyName === null || item.friendlyName > entry.friendlyName)
        ) {
          entry.friendlyName = item.friendlyName;
        }
        byName.set(item.name, entry);
      }
    }
    const attributes = [...byName.values()]
      .sort(
        (a, b) =>
          b.requiredBy - a.requiredBy ||
          b.requestedBy - a.requestedBy ||
          (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      )
      .slice(0, FEDERATION_REQUESTED_ATTRIBUTES_MAX);
    return {
      attributes,
      spTotal,
      spRead,
    };
  }

  /** The most recent refresh jobs of a source, newest first, with the entity-count change. */
  async listFederationRefreshHistory(
    tenantId: string,
    trustSourceId: string,
    limit?: number
  ): Promise<FederationRefreshHistoryItem[]> {
    validateRequiredString(trustSourceId, 'trustSourceId');
    await this.ensureFederationTrustSource(tenantId, trustSourceId);
    const bounded = Math.min(Math.max(Number.isInteger(limit) ? (limit as number) : 20, 1), 100);
    const rows = await this.adapter.query<FederationRefreshJobRow>(
      `SELECT id, status, COALESCE(current_step, 'manual') AS refresh_mode,
              cursor_json, created_at, updated_at
         FROM admin_jobs
        WHERE job_type = 'federation_metadata_refresh'
          AND tenant_id = ?
          AND control_operation_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
      [tenantId, trustSourceId, bounded]
    );
    const items = rows.map(mapFederationRefreshJobRow);
    // Walk oldest to newest so each completed job compares with the completed one before it.
    let previousCount: number | null = null;
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item.status === 'completed' && item.entityCount !== null) {
        item.entityCountDelta = previousCount === null ? null : item.entityCount - previousCount;
        previousCount = item.entityCount;
      }
    }
    return items;
  }

  private async federationTrustSourceStatuses(
    tenantId: string,
    sourceIds: string[]
  ): Promise<Map<string, FederationTrustSourceStatus>> {
    const statuses = new Map<string, FederationTrustSourceStatus>();
    if (sourceIds.length === 0) return statuses;
    const placeholders = sourceIds.map(() => '?').join(', ');
    const sources = await this.adapter.query<FederationTrustSourceRow>(
      `SELECT id, source_type, source_key, display_name, lifecycle_state,
              protocol_payload_json, active_metadata_document_id, created_at, updated_at
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id IN (${placeholders})`,
      [tenantId, ...sourceIds]
    );
    const counts = await this.adapter.query<{ trust_source_id: string; total: number | string }>(
      `SELECT s.id AS trust_source_id, COUNT(e.id) AS total
         FROM federation_trust_sources s
         JOIN federation_saml_runtime_entities e
           ON e.tenant_id = s.tenant_id
          AND e.record_kind = 'entity_summary'
          AND e.metadata_document_id = s.active_metadata_document_id
        WHERE s.tenant_id = ? AND s.id IN (${placeholders})
        GROUP BY s.id`,
      [tenantId, ...sourceIds]
    );
    const completedJobs = await this.adapter.query<
      FederationRefreshJobRow & { trust_source_id: string }
    >(
      `SELECT j.id, j.control_operation_id AS trust_source_id, j.status,
              COALESCE(j.current_step, 'manual') AS refresh_mode,
              j.cursor_json, j.created_at, j.updated_at
         FROM admin_jobs j
        WHERE j.job_type = 'federation_metadata_refresh'
          AND j.tenant_id = ?
          AND j.control_operation_id IN (${placeholders})
          AND j.status = 'completed'
        ORDER BY j.created_at DESC, j.id DESC`,
      [tenantId, ...sourceIds]
    );
    const countBySource = new Map<string, number>();
    for (const row of counts) {
      if (typeof row.trust_source_id === 'string') {
        countBySource.set(row.trust_source_id, Number(row.total ?? 0));
      }
    }
    const lastJobBySource = new Map<string, FederationRefreshJobRow>();
    for (const row of completedJobs) {
      if (typeof row.trust_source_id !== 'string' || lastJobBySource.has(row.trust_source_id)) {
        continue;
      }
      const cursor = row.cursor_json ? parseJsonObject(row.cursor_json, {}) : {};
      if (cursor.verificationStatus !== undefined && cursor.verificationStatus !== null) {
        lastJobBySource.set(row.trust_source_id, row);
      }
    }
    for (const row of sources) {
      if (typeof row.id !== 'string') continue;
      statuses.set(
        row.id,
        federationTrustSourceStatus(
          row,
          lastJobBySource.get(row.id) ?? null,
          countBySource.get(row.id) ?? 0
        )
      );
    }
    return statuses;
  }

  /**
   * Explicit SAML providers of the tenant by entityID (from the core database), so an inventory
   * row can say "this one has its own connection". null when this repository has no core adapter.
   */
  private async explicitSamlProvidersByEntityId(
    tenantId: string
  ): Promise<{ idp: Map<string, string>; sp: Map<string, string> } | null> {
    if (!this.coreAdapter) return null;
    const rows = await this.coreAdapter.query<{
      id: string;
      provider_type: string;
      config_json: string;
    }>(
      `SELECT id, provider_type, config_json
         FROM external_identity_providers
        WHERE tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')`,
      [tenantId]
    );
    // Resolution looks providers up per role, so an IdP and an SP may share an entityID.
    const byRole = { idp: new Map<string, string>(), sp: new Map<string, string>() };
    for (const row of rows) {
      if (row.provider_type !== 'saml_idp' && row.provider_type !== 'saml_sp') continue;
      const config = parseJsonObject(row.config_json, {});
      if (typeof config.entityId !== 'string' || !config.entityId) continue;
      byRole[row.provider_type === 'saml_idp' ? 'idp' : 'sp'].set(config.entityId, row.id);
    }
    return byRole;
  }

  async registerFederationMetadataDocument(
    tenantId: string,
    input: RegisterFederationMetadataDocumentRequest
  ) {
    validateRequiredString(input.trustSourceId, 'trustSourceId');
    validateRequiredString(input.documentType, 'documentType');
    if (input.documentType === INTERNAL_SAML_RUNTIME_DOCUMENT_TYPE) {
      throw badRequest('documentType is reserved for managed SAML runtime snapshots');
    }
    validateRequiredString(input.documentHash, 'documentHash');
    const validationState = input.validationState ?? 'pending';
    if (!FEDERATION_METADATA_VALIDATION_STATES.has(validationState)) {
      throw badRequest('validationState is not supported for federation metadata documents');
    }
    if (input.entitySummaries !== undefined && !Array.isArray(input.entitySummaries)) {
      throw badRequest('entitySummaries must be an array');
    }
    const sourceRow = await this.adapter.queryOne<{
      id: string;
      metadata_documents_json?: string | null;
    }>(
      `SELECT id, metadata_documents_json
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, input.trustSourceId]
    );
    if (!sourceRow) {
      throw notFound('federation trust source not found');
    }
    for (const summary of input.entitySummaries ?? []) {
      validateRequiredString(summary.entityId, 'entitySummary.entityId');
      validateRequiredString(summary.entityRole, 'entitySummary.entityRole');
    }
    const now = this.now();
    const documentId = createId('federation_metadata_document');
    const nextDocuments = [
      ...parseStoredJsonArray<Record<string, unknown>>(sourceRow.metadata_documents_json),
      {
        id: documentId,
        trust_source_id: input.trustSourceId,
        document_type: input.documentType,
        source_url: input.sourceUrl ?? null,
        document_hash: input.documentHash,
        document_ref: input.documentRef ?? null,
        fetched_at: now,
        validated_at: validationState !== 'pending' ? now : null,
        validation_state: validationState,
        created_at: now,
        updated_at: now,
      },
    ];
    await this.adapter.transaction(async (tx) => {
      await tx.execute(
        `UPDATE federation_trust_sources
            SET metadata_documents_json = ?, updated_at = ?
          WHERE tenant_id = ? AND id = ?`,
        [stableJson(nextDocuments), now, tenantId, input.trustSourceId]
      );
      await tx.execute(
        `INSERT INTO admin_audit_log (
          id, tenant_id, event_kind, action, resource_type, resource_id,
          result, request_id, metadata_json, created_at
        ) VALUES (?, ?, 'federation_validation', 'federation.metadata_validation', 'federation_trust_source', ?, ?, ?, ?, ?)`,
        [
          createId('federation_metadata_validation_event'),
          tenantId,
          input.trustSourceId,
          validationState,
          `metadata-document:${documentId}`,
          stableJson({
            metadataDocumentId: documentId,
            reasonCodes: [`federation.metadata.${validationState}`],
            traceRef: `metadata-document:${documentId}`,
          }),
          now,
        ]
      );
      for (const summary of input.entitySummaries ?? []) {
        await tx.execute(
          `INSERT INTO federation_saml_runtime_entities (
            id, tenant_id, record_kind, trust_source_id, metadata_document_id, entity_id,
            entity_role, display_name, summary_json, created_at, updated_at
          ) VALUES (?, ?, 'entity_summary', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            createId('federation_metadata_entity_summary'),
            tenantId,
            input.trustSourceId,
            documentId,
            summary.entityId,
            summary.entityRole,
            summary.displayName ?? null,
            summary.summary ? stableJson(summary.summary) : null,
            now,
            now,
          ]
        );
      }
    });
    return {
      id: documentId,
      trustSourceId: input.trustSourceId,
      validationState,
    };
  }

  async listFederationMetadataDocuments(tenantId: string, trustSourceId: string) {
    validateRequiredString(trustSourceId, 'trustSourceId');
    const sourceRow = await this.adapter.queryOne<{
      id: string;
      metadata_documents_json?: string | null;
    }>(
      `SELECT id, metadata_documents_json
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, trustSourceId]
    );
    if (!sourceRow) {
      throw notFound('federation trust source not found');
    }

    const storedDocs = [
      ...parseStoredJsonArray<{
        id: string;
        trust_source_id?: string;
        document_type: string;
        source_url?: string | null;
        document_hash: string;
        document_ref?: string | null;
        fetched_at?: number | null;
        validated_at?: number | null;
        validation_state: string;
        created_at: number;
        updated_at: number;
      }>(sourceRow.metadata_documents_json),
    ].sort(
      (a, b) =>
        (b.fetched_at ?? 0) - (a.fetched_at ?? 0) || (b.created_at ?? 0) - (a.created_at ?? 0)
    );

    const summaryRows = await this.adapter.query<
      FederationMetadataDocumentListRow & { metadata_document_id?: string }
    >(
      `SELECT id AS entity_summary_id,
              metadata_document_id,
              entity_id,
              entity_role,
              display_name,
              summary_json
         FROM federation_saml_runtime_entities
        WHERE tenant_id = ?
          AND trust_source_id = ?
          AND record_kind = 'entity_summary'
        ORDER BY display_name ASC, entity_id ASC`,
      [tenantId, trustSourceId]
    );

    const documents = new Map<
      string,
      {
        id: string;
        tenantId: string;
        trustSourceId: string;
        documentType: string;
        sourceUrl: string | null;
        documentHash: string;
        documentRef: string | null;
        fetchedAt: number | null;
        validatedAt: number | null;
        validationState: string;
        createdAt: number;
        updatedAt: number;
        entitySummaries: Array<{
          id: string;
          entityId: string;
          entityRole: string;
          displayName: string | null;
          summary: Record<string, unknown> | null;
        }>;
      }
    >();

    for (const doc of storedDocs) {
      documents.set(doc.id, {
        id: doc.id,
        tenantId,
        trustSourceId: doc.trust_source_id ?? trustSourceId,
        documentType: doc.document_type,
        sourceUrl: doc.source_url ?? null,
        documentHash: doc.document_hash,
        documentRef: doc.document_ref ?? null,
        fetchedAt: doc.fetched_at ?? null,
        validatedAt: doc.validated_at ?? null,
        validationState: doc.validation_state,
        createdAt: doc.created_at,
        updatedAt: doc.updated_at,
        entitySummaries: [],
      });
    }

    for (const row of summaryRows) {
      const docId = row.metadata_document_id ?? row.id;
      let document = documents.get(docId);
      if (!document && row.document_type) {
        document = {
          id: row.id,
          tenantId,
          trustSourceId: row.trust_source_id ?? trustSourceId,
          documentType: row.document_type,
          sourceUrl: row.source_url ?? null,
          documentHash: row.document_hash,
          documentRef: row.document_ref ?? null,
          fetchedAt: row.fetched_at ?? null,
          validatedAt: row.validated_at ?? null,
          validationState: row.validation_state,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          entitySummaries: [],
        };
        documents.set(row.id, document);
      }
      if (document && row.entity_summary_id && row.entity_id && row.entity_role) {
        document.entitySummaries.push({
          id: row.entity_summary_id,
          entityId: row.entity_id,
          entityRole: row.entity_role,
          displayName: row.display_name,
          summary: row.summary_json ? parseJsonObject(row.summary_json, {}) : null,
        });
      }
    }

    return [...documents.values()];
  }

  private async commitKeyAccessEvent(
    tenantId: string,
    keyRegistryId: string,
    input: RecordKeyAccessRequest,
    business?: (executor: SqlExecutor) => Promise<void>
  ) {
    const now = this.now();
    const prepared = await prepareLogIcebergRowWrite(this.requireLogEnvironment(), this.adapter, {
      tenantId,
      sourceDataset: 'admin.key_access_events',
      logType: 'audit',
      eventAt: now,
      expiresAt: null,
      overview: {
        action: input.accessType,
        result: input.outcome,
        subject_id: input.actorId ?? null,
        resource_id: keyRegistryId,
      },
      row: {
        id: createId('key_access_event'),
        tenant_id: tenantId,
        key_registry_id: keyRegistryId,
        key_version_id: input.keyVersionId ?? null,
        actor_id: input.actorId ?? null,
        access_type: input.accessType,
        outcome: input.outcome,
        created_at: now,
      },
    });
    const statements: PreparedStatement[] = [];
    if (business)
      await business({
        execute: async (sql, params) => {
          statements.push({ sql, params });
        },
      });
    await this.adapter.batch([...statements, ...prepared.statements]);
    await prepared.dispatch();
  }

  private async ensureKeyRegistry(tenantId: string, keyRegistryId: string): Promise<void> {
    const row = await this.adapter.queryOne<{ id: string }>(
      `SELECT id
         FROM secret_key_vault
        WHERE tenant_id = ? AND vault_domain = 'key_registry' AND id = ?`,
      [tenantId, keyRegistryId]
    );
    if (!row) {
      throw notFound('key registry not found');
    }
  }

  private async ensureKeyVersion(
    tenantId: string,
    keyRegistryId: string,
    keyVersionId: string
  ): Promise<void> {
    const row = await this.adapter.queryOne<{ id: string }>(
      `SELECT id
         FROM secret_key_vault
        WHERE tenant_id = ? AND vault_domain = 'key_version' AND parent_id = ? AND id = ?`,
      [tenantId, keyRegistryId, keyVersionId]
    );
    if (!row) {
      throw notFound('key version not found');
    }
  }

  private async ensureFederationTrustSource(
    tenantId: string,
    trustSourceId: string
  ): Promise<void> {
    const row = await this.adapter.queryOne<{ id: string }>(
      `SELECT id
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, trustSourceId]
    );
    if (!row) {
      throw notFound('federation trust source not found');
    }
  }

  /** The metadata URLs a stored federation trust source holds (none when it does not exist). */
  async federationTrustSourceMetadataUrls(
    tenantId: string,
    trustSourceId: string
  ): Promise<string[]> {
    const row = await this.adapter.queryOne<{ protocol_payload_json: string | null }>(
      `SELECT protocol_payload_json
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, trustSourceId]
    );
    if (!row?.protocol_payload_json) return [];
    try {
      return federationSourceMetadataUrls(JSON.parse(row.protocol_payload_json));
    } catch {
      return [];
    }
  }

  private async applyProvisioningAssignment(
    tenantId: string,
    rule: ProvisioningAssignmentRuleRow,
    input: EvaluateProvisioningAssignmentRequest,
    executor: SqlQueryExecutor
  ) {
    if (rule.target_type === 'group') {
      // (a) on the subject's account database now; (b) the ownership record in the plan.
      const membership = await this.writeSubjectMembership(tenantId, {
        groupId: rule.target_id,
        subjectId: input.subjectId,
        accountId: input.accountId,
        assignmentSource: `rule:${rule.id}`,
      });
      try {
        await this.recordAssignmentOwnership(
          tenantId,
          {
            assignmentType: 'group_membership',
            assignmentId: membership.id,
            sourceId: `rule:${rule.id}`,
            ownershipPolicy: 'source_owned',
            revokePolicy: 'review',
            protectedUntil: null,
          },
          executor
        );
      } catch (error) {
        await this.undoSubjectMembership(tenantId, membership);
        throw error;
      }
      return { id: membership.id, subjectId: membership.subjectId, membership };
    }
    return this.upsertEntitlementGrant(
      tenantId,
      {
        subjectId: input.subjectId,
        accountId: input.accountId,
        entitlementType: rule.target_type === 'permission' ? 'permission' : 'entitlement',
        entitlementKey: rule.target_id,
        sourceId: rule.id,
        ownershipPolicy: 'source_owned',
        revokePolicy: 'review',
      },
      executor
    );
  }

  private provisioningAssignmentEvent(
    tenantId: string,
    input: {
      ruleId: string | null;
      subjectId?: string | null;
      accountId?: string | null;
      targetType: string;
      targetId: string;
      outcome: string;
      reasonCodes: string[];
      traceRef: string;
    }
  ): Omit<LogIcebergRowWrite, 'tenantId'> {
    const at = this.now();
    return {
      sourceDataset: 'core.core_audit_events',
      logType: 'audit',
      eventAt: at,
      expiresAt: null,
      overview: {
        action: 'provisioning.assignment',
        result: input.outcome,
        subject_id: input.subjectId ?? input.accountId ?? undefined,
      },
      row: {
        id: createId('provisioning_assignment_event'),
        tenant_id: tenantId,
        event_category: 'provisioning_assignment',
        event_type: 'provisioning.assignment',
        result: input.outcome,
        subject_id: input.subjectId ?? null,
        account_id: input.accountId ?? null,
        resource_type: input.targetType,
        resource_id: input.targetId,
        payload_json: stableJson({
          rule_id: input.ruleId,
          target_type: input.targetType,
          target_id: input.targetId,
          outcome: input.outcome,
          reason_codes: input.reasonCodes,
          trace_ref: input.traceRef,
        }),
        event_at: at,
        created_at: at,
      },
    };
  }

  private async recordAssignmentOwnership(
    tenantId: string,
    input: {
      assignmentType: string;
      assignmentId: string;
      sourceId?: string | null;
      ownershipPolicy: string;
      revokePolicy: string;
      protectedUntil?: number | null;
    },
    executor: SqlQueryExecutor = this.requireCore()
  ) {
    const now = this.now();
    const ownershipPayload = stableJson({
      assignmentType: input.assignmentType,
      assignmentId: input.assignmentId,
      sourceId: input.sourceId ?? null,
      ownershipPolicy: input.ownershipPolicy,
      revokePolicy: input.revokePolicy,
      protectedUntil: input.protectedUntil ?? null,
    });
    const existing =
      input.sourceId == null
        ? await executor.queryOne<{ id: string }>(
            `SELECT id
               FROM role_assignments
              WHERE tenant_id = ?
                AND scope_type = 'provisioning_ownership'
                AND scope_target = ?
                AND subject_id = ?
                AND source_id IS NULL
              LIMIT 1`,
            [tenantId, input.assignmentType, input.assignmentId]
          )
        : await executor.queryOne<{ id: string }>(
            `SELECT id
               FROM role_assignments
              WHERE tenant_id = ?
                AND scope_type = 'provisioning_ownership'
                AND scope_target = ?
                AND subject_id = ?
                AND source_id = ?
              LIMIT 1`,
            [tenantId, input.assignmentType, input.assignmentId, input.sourceId]
          );
    if (existing) {
      await executor.execute(
        `UPDATE role_assignments
            SET ownership_policy = ?,
                revoke_policy = ?,
                protected_until = ?,
                ownership_json = ?,
                updated_at = ?
          WHERE tenant_id = ? AND scope_type = 'provisioning_ownership' AND id = ?`,
        [
          input.ownershipPolicy,
          input.revokePolicy,
          input.protectedUntil ?? null,
          ownershipPayload,
          now,
          tenantId,
          existing.id,
        ]
      );
      return;
    }
    await executor.execute(
      `INSERT INTO role_assignments (
        id, tenant_id, subject_id, role_id, scope_type, scope_target, assignment_source,
        source_id, ownership_policy, revoke_policy, protected_until, ownership_json,
        expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        createId('provisioning_assignment_ownership'),
        tenantId,
        input.assignmentId,
        '__provisioning_ownership__',
        'provisioning_ownership',
        input.assignmentType,
        'provisioning',
        input.sourceId ?? null,
        input.ownershipPolicy,
        input.revokePolicy,
        input.protectedUntil ?? null,
        ownershipPayload,
        0,
        now,
        now,
      ]
    );
  }

  private async findAssignmentOwnership(
    tenantId: string,
    input: Pick<RecordLifecycleSignalRequest, 'targetType' | 'targetId'>,
    executor: SqlQueryExecutor = this.requireCore()
  ): Promise<ProvisioningAssignmentOwnershipContext | null> {
    const row = await executor.queryOne<ProvisioningAssignmentOwnershipRow>(
      `SELECT id, updated_at, scope_target AS assignment_type, subject_id AS assignment_id,
              ownership_policy, revoke_policy, protected_until
         FROM role_assignments
        WHERE tenant_id = ? AND scope_type = 'provisioning_ownership'
          AND scope_target = ? AND subject_id = ?
        ORDER BY updated_at DESC, id DESC
        LIMIT 1`,
      [tenantId, input.targetType, input.targetId]
    );
    if (!row) {
      return null;
    }
    return {
      assignmentType: row.assignment_type,
      assignmentId: row.assignment_id,
      ownershipPolicy: row.ownership_policy,
      revokePolicy: row.revoke_policy,
      protectedUntil: row.protected_until,
    };
  }

  private async assignmentOwnershipGuard(
    tenantId: string,
    input: Pick<RecordLifecycleSignalRequest, 'targetType' | 'targetId'>,
    expected: ProvisioningAssignmentOwnershipContext | null
  ): Promise<LogIcebergSqlGuard> {
    const row = await this.requireCore().queryOne<ProvisioningAssignmentOwnershipRow>(
      `SELECT id, updated_at, scope_target AS assignment_type, subject_id AS assignment_id,
              ownership_policy, revoke_policy, protected_until
         FROM role_assignments
        WHERE tenant_id = ? AND scope_type = 'provisioning_ownership'
          AND scope_target = ? AND subject_id = ?
        ORDER BY updated_at DESC, id DESC
        LIMIT 1`,
      [tenantId, input.targetType, input.targetId],
      { consistencyClass: 'primary_required' }
    );
    if (!row) {
      if (expected) throw conflict('Assignment ownership changed');
      return {
        where: `NOT EXISTS(SELECT 1 FROM role_assignments WHERE tenant_id=? AND scope_type='provisioning_ownership' AND scope_target=? AND subject_id=?)`,
        params: [tenantId, input.targetType, input.targetId],
      };
    }
    if (
      !expected ||
      expected.ownershipPolicy !== row.ownership_policy ||
      expected.revokePolicy !== row.revoke_policy ||
      expected.protectedUntil !== row.protected_until
    )
      throw conflict('Assignment ownership changed');
    const protectedCondition =
      row.protected_until === null
        ? { sql: 'o.protected_until IS NULL', params: [] as unknown[] }
        : { sql: 'o.protected_until=?', params: [row.protected_until] };
    return {
      where: `EXISTS(SELECT 1 FROM role_assignments o WHERE o.tenant_id=? AND o.scope_type='provisioning_ownership' AND o.id=? AND o.scope_target=? AND o.subject_id=? AND o.ownership_policy=? AND o.revoke_policy=? AND ${protectedCondition.sql} AND o.updated_at=? AND NOT EXISTS(SELECT 1 FROM role_assignments n WHERE n.tenant_id=o.tenant_id AND n.scope_type='provisioning_ownership' AND n.scope_target=o.scope_target AND n.subject_id=o.subject_id AND (n.updated_at>o.updated_at OR (n.updated_at=o.updated_at AND n.id>o.id))))`,
      params: [
        tenantId,
        row.id,
        input.targetType,
        input.targetId,
        row.ownership_policy,
        row.revoke_policy,
        ...protectedCondition.params,
        row.updated_at,
      ],
    };
  }

  private async applyLifecycleSignalDecision(
    tenantId: string,
    input: RecordLifecycleSignalRequest,
    decision: { decision: string; reasonCodes: string[] },
    executor: SqlExecutor,
    at: number,
    membershipTarget: LifecycleMembershipTarget | null
  ): Promise<void> {
    if (decision.decision === 'suspend_account')
      throw new Error('lifecycle_signal_account_service_required');
    if (decision.decision !== 'revoke') return;
    if (input.targetType === 'group_membership') {
      if (!membershipTarget) throw new Error('lifecycle_signal_membership_target_required');
      // An admin revoking by hand needs the delegation the membership's group requires. The row
      // itself is revoked once the decision has committed (revokeDecidedMembership).
      if (this.adminAuth)
        await this.requireGroupDelegation(
          tenantId,
          membershipTarget.membership.group_id,
          undefined,
          'remove'
        );
      return;
    }
    await executor.execute(
      `UPDATE resource_permissions SET lifecycle_state=?,is_active=0,updated_at=? WHERE tenant_id=? AND permission_kind='entitlement' AND id=?`,
      ['revoked', at, tenantId, input.targetId]
    );
  }

  /**
   * The membership a lifecycle signal revokes, read on its subject's account database: the
   * signal must name the subject (subjectId or accountId), whose route (or, for a suspended or
   * locked account, the user store holding it) gives the database. Its updated_at is recorded
   * with the decision.
   */
  private async lifecycleMembershipTarget(
    tenantId: string,
    input: RecordLifecycleSignalRequest
  ): Promise<LifecycleMembershipTarget> {
    if (!input.subjectId && !input.accountId)
      throw badRequest('subjectId or accountId is required to revoke a group membership');
    const target = await this.membershipAccount(tenantId, input, { inactive: true });
    if (!target) throw notFound('group membership not found');
    const membership = await target.account.queryOne<{
      group_id: string;
      updated_at: number | string;
    }>(
      `SELECT group_id, updated_at FROM group_memberships
        WHERE tenant_id=? AND id=? AND subject_id=?`,
      [tenantId, input.targetId, target.subjectId]
    );
    if (!membership) throw notFound('group membership not found');
    return {
      ...target,
      membershipId: input.targetId,
      membership: { group_id: membership.group_id },
      observedUpdatedAt: Number(membership.updated_at),
    };
  }

  /**
   * Completes, for a retried signal, the revocation its committed decision recorded: the account
   * is resolved again from the decision's account id and must still be the decision's subject.
   * An account that cannot be resolved, or resolves to another subject, is an error (409), never
   * an idempotent success.
   */
  private async completeDecidedRevocation(
    tenantId: string,
    membershipId: string,
    decision: {
      subject_id: string | null;
      account_id: string | null;
      propagation_targets_json: string | null;
    }
  ): Promise<DecidedRevocation> {
    let targets: unknown = null;
    try {
      targets = JSON.parse(decision.propagation_targets_json ?? 'null');
    } catch {
      // Recorded below as incomplete.
    }
    const recorded = (Array.isArray(targets) ? (targets as unknown[]) : []).find(
      (target): target is { targetId: string; membershipUpdatedAt: number } =>
        isRecord(target) &&
        target.targetId === membershipId &&
        typeof target.membershipUpdatedAt === 'number'
    );
    if (!decision.subject_id || !decision.account_id || !recorded)
      throw new IdentityMappingControlPlaneError(
        'the revocation decision does not record the membership it revoked',
        409,
        'lifecycle_decision_incomplete'
      );
    let target: MembershipAccount | null;
    try {
      target = await this.membershipAccount(
        tenantId,
        { subjectId: decision.subject_id, accountId: decision.account_id },
        { inactive: true }
      );
    } catch (error) {
      if (error instanceof IdentityMappingControlPlaneError && error.status === 400)
        throw new IdentityMappingControlPlaneError(
          'the account of the revocation decision now names another subject',
          409,
          'membership_account_changed'
        );
      throw error;
    }
    if (!target)
      throw new IdentityMappingControlPlaneError(
        'the account of the revocation decision cannot be reached',
        409,
        'membership_account_unreachable'
      );
    return this.revokeDecidedMembership(tenantId, {
      ...target,
      membershipId,
      observedUpdatedAt: recorded.membershipUpdatedAt,
    });
  }

  /**
   * Revokes, on the subject's account database, the membership a committed decision revoked,
   * only in the state the decision saw (`updated_at` exactly as observed), and drops the
   * subject's cached claims. A row changed since (given again, even within the same second of
   * the decision's own revocation stamp) is left alone: `membership_changed`, logged. A query
   * that cannot reach the database fails the request.
   */
  private async revokeDecidedMembership(
    tenantId: string,
    target: Pick<LifecycleMembershipTarget, 'account' | 'subjectId' | 'membershipId'> & {
      observedUpdatedAt: number;
    }
  ): Promise<DecidedRevocation> {
    const now = Math.floor(this.now() / 1000);
    const updated = await target.account.execute(
      `UPDATE group_memberships SET lifecycle_state='revoked', updated_at=?
        WHERE tenant_id=? AND id=? AND subject_id=? AND lifecycle_state='active' AND updated_at=?`,
      [now, tenantId, target.membershipId, target.subjectId, target.observedUpdatedAt]
    );
    let outcome: DecidedRevocation = 'revoked';
    if (!updated.rowsAffected) {
      const row = await target.account.queryOne<{ lifecycle_state: string }>(
        'SELECT lifecycle_state FROM group_memberships WHERE tenant_id=? AND id=? AND subject_id=?',
        [tenantId, target.membershipId, target.subjectId]
      );
      outcome = row?.lifecycle_state === 'active' ? 'membership_changed' : 'already_revoked';
      if (outcome === 'membership_changed')
        createLogger({ tenantId })
          .module('IDENTITY-MAPPING')
          .warn('Decided membership revocation skipped: the membership changed', {
            membershipId: target.membershipId,
          });
    }
    await this.invalidateSubjectClaims(tenantId, target.subjectId);
    return outcome;
  }

  async runIdempotent<T>(
    tenantId: string,
    operationKey: string,
    idempotencyKey: string | null,
    requestBody: unknown,
    operation: () => Promise<T>
  ): Promise<RepositoryResult<T>> {
    if (!idempotencyKey) {
      throw badRequest('Idempotency-Key header is required');
    }
    const requestHash = await hashStableJson(requestBody);
    const existing = await this.adapter.queryOne<IdempotencyRecordRow>(
      `SELECT request_hash, response_ref, status
         FROM admin_idempotency_records
        WHERE record_kind = 'api' AND tenant_id = ? AND scope_key = ? AND idempotency_key = ?`,
      [tenantId, operationKey, idempotencyKey]
    );
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw conflict('Idempotency-Key was already used for a different request');
      }
      if (existing.status === 'complete' && existing.response_ref) {
        const result: unknown = JSON.parse(existing.response_ref);
        if (
          operationKey === 'lifecycle-signal.record' &&
          isRecord(requestBody) &&
          requestBody.signalType === 'scim_active_false' &&
          requestBody.targetType === 'account'
        ) {
          if (
            !isRecord(result) ||
            typeof result.signalEventId !== 'string' ||
            result.decision !== 'suspend_account' ||
            stableJson(result.reasonCodes) !== stableJson(['lifecycle_signal.scim_active_false'])
          ) {
            throw conflict('Cached lifecycle signal result cannot be confirmed');
          }
          const {
            sourceType,
            sourceId,
            sourceEventId,
            targetId,
            sourceTimestamp,
            bindingVersion,
            payloadRef,
            accountId,
            subjectId,
          } = requestBody;
          if (
            !this.accountSuspensionSignals ||
            typeof sourceType !== 'string' ||
            typeof sourceId !== 'string' ||
            typeof sourceEventId !== 'string' ||
            typeof targetId !== 'string' ||
            (sourceTimestamp != null && typeof sourceTimestamp !== 'number') ||
            (bindingVersion != null && typeof bindingVersion !== 'string') ||
            (payloadRef != null && typeof payloadRef !== 'string') ||
            (accountId != null && typeof accountId !== 'string') ||
            (subjectId != null && typeof subjectId !== 'string')
          ) {
            throw conflict('Cached lifecycle signal result cannot be confirmed');
          }
          try {
            await this.accountSuspensionSignals.record(
              tenantId,
              {
                sourceType,
                sourceId,
                sourceEventId,
                targetId,
                signalType: 'scim_active_false',
                targetType: 'account',
                sourceTimestamp: sourceTimestamp ?? null,
                bindingVersion: bindingVersion ?? null,
                payloadRef: payloadRef ?? null,
                accountId: accountId ?? null,
                subjectId: subjectId ?? null,
              },
              requestHash,
              { eventId: result.signalEventId }
            );
          } catch (error) {
            if (
              error instanceof LifecycleSignalConflictError ||
              error instanceof LifecycleSignalInputError
            ) {
              throw conflict('Cached lifecycle signal result cannot be confirmed');
            }
            throw error;
          }
        }
        return { result: result as T };
      }
      if (existing.status === 'in_progress') {
        throw conflict('Idempotent operation is already in progress');
      }
    } else {
      const now = this.now();
      await this.adapter.execute(
        `INSERT INTO admin_idempotency_records (
          id, tenant_id, idempotency_key, scope_key, record_kind, request_hash, response_ref,
          status, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'api', ?, ?, ?, ?, ?, ?)`,
        [
          createId('idempotency'),
          tenantId,
          idempotencyKey,
          operationKey,
          requestHash,
          null,
          'in_progress',
          now + IDEMPOTENCY_TTL_MS,
          now,
          now,
        ]
      );
    }

    try {
      const result = await operation();
      await this.adapter.execute(
        `UPDATE admin_idempotency_records
            SET status = ?, response_ref = ?, updated_at = ?
          WHERE record_kind = 'api' AND tenant_id = ? AND scope_key = ? AND idempotency_key = ?`,
        ['complete', stableJson(result), this.now(), tenantId, operationKey, idempotencyKey]
      );
      return { result };
    } catch (error) {
      await this.adapter.execute(
        `UPDATE admin_idempotency_records
            SET status = ?, updated_at = ?
          WHERE record_kind = 'api' AND tenant_id = ? AND scope_key = ? AND idempotency_key = ?`,
        ['failed', this.now(), tenantId, operationKey, idempotencyKey]
      );
      throw error;
    }
  }

  private async getFieldMappingSet(tenantId: string, fieldMappingSetId: string) {
    return this.adapter.queryOne<FieldMappingSetRow>(
      `SELECT * FROM field_mapping_sets WHERE tenant_id = ? AND id = ? AND is_template = 0`,
      [tenantId, fieldMappingSetId]
    );
  }

  private async getFieldMappingVersion(
    tenantId: string,
    fieldMappingSetId: string,
    fieldMappingVersionId: string
  ) {
    return this.adapter.queryOne<FieldMappingVersionRow>(
      `SELECT * FROM field_mapping_versions
        WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
      [tenantId, fieldMappingSetId, fieldMappingVersionId]
    );
  }

  async getCatalogVersion(tenantId: string, catalogVersionId: string) {
    const storedCatalogVersion = await this.adapter.queryOne<FieldCatalogVersionRow>(
      `SELECT * FROM schema_catalog_versions
        WHERE tenant_id = ? AND id = ? AND version_kind = 'catalog_version'`,
      [tenantId, catalogVersionId]
    );
    if (storedCatalogVersion) {
      return storedCatalogVersion;
    }

    const configuredCanonicalCatalog = await this.loadConfiguredCanonicalCatalog(tenantId);
    if (configuredCanonicalCatalog?.versionId !== catalogVersionId) {
      return null;
    }
    const bundleHash = await hashStableJson({
      catalogKey: configuredCanonicalCatalog.catalogKey,
      versionLabel: configuredCanonicalCatalog.versionLabel,
      entries: configuredCanonicalCatalog.entries ?? [],
    });
    const now = this.now();
    return {
      id: catalogVersionId,
      tenant_id: tenantId,
      catalog_id: configuredCanonicalCatalog.id,
      version_label: configuredCanonicalCatalog.versionLabel ?? catalogVersionId,
      bundle_hash: bundleHash,
      compatibility_range: '*',
      lifecycle_state: 'active' as LifecycleState,
      created_at: now,
      updated_at: now,
    };
  }

  private async getSnapshot(
    tenantId: string,
    fieldMappingVersionId: string,
    snapshotId: string
  ): Promise<CompiledMappingSnapshotRow | null> {
    const row = await this.adapter.queryOne<{
      id: string;
      tenant_id?: string;
      field_mapping_version_id?: string;
      catalog_version_id?: string | null;
      snapshot_hash?: string;
      lifecycle_state?: LifecycleState;
      compiled_snapshots_json?: string | null;
    }>(
      `SELECT id, tenant_id, catalog_version_id, compiled_snapshots_json
         FROM field_mapping_versions
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, fieldMappingVersionId]
    );
    if (!row) return null;
    if (row.compiled_snapshots_json !== undefined) {
      const snap = parseStoredJsonArray<StoredCompiledMappingSnapshot>(
        row.compiled_snapshots_json
      ).find((item) => item.id === snapshotId);
      if (!snap) return null;
      return {
        id: snap.id,
        tenant_id: row.tenant_id ?? tenantId,
        field_mapping_version_id: fieldMappingVersionId,
        catalog_version_id: snap.catalog_version_id ?? row.catalog_version_id ?? null,
        snapshot_hash: snap.snapshot_hash,
        lifecycle_state: snap.lifecycle_state as LifecycleState,
      };
    }
    if (row.id === snapshotId && row.snapshot_hash && row.lifecycle_state) {
      return {
        id: row.id,
        tenant_id: row.tenant_id ?? tenantId,
        field_mapping_version_id: row.field_mapping_version_id ?? fieldMappingVersionId,
        catalog_version_id: row.catalog_version_id ?? null,
        snapshot_hash: row.snapshot_hash,
        lifecycle_state: row.lifecycle_state,
      };
    }
    return null;
  }

  private async assertSensitiveMappingReleaseSafety(
    tenantId: string,
    fieldMappingVersionId: string,
    catalogVersionId: string | null
  ): Promise<void> {
    const versionRow = await this.adapter.queryOne<{ authoring_graph_json?: string | null }>(
      `SELECT authoring_graph_json
         FROM field_mapping_versions
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, fieldMappingVersionId]
    );
    const graph = parseStoredAuthoringGraph(versionRow?.authoring_graph_json);
    const edges = graph.rules.flatMap((rule) =>
      (rule.edges ?? []).map((edge) => ({
        id: edge.id,
        sourceRef: parseJsonObject(edge.source_ref_json, {}),
        targetRef: parseJsonObject(edge.target_ref_json, {}),
      }))
    );
    const needsSamlGraph =
      tenantId !== PLATFORM_MAPPING_TENANT_ID &&
      edges.some(
        ({ targetRef }) =>
          (targetRef.namespace === 'saml.attribute' || targetRef.namespace === 'saml.nameid') &&
          !isOutputGraphTarget({ profileId: mappingReferenceProfileId(targetRef) })
      );
    const samlOutputEdgeIds = new Set<string>();
    if (needsSamlGraph) {
      // Read path/fieldKey/nodeId and catalog-entry aliases through the runtime resolver, then
      // use its output cut. An edge in a rule for another destination is not a SAML release.
      const runtimeGraph = await loadRuntimeMappingGraph(
        this.adapter,
        tenantId,
        fieldMappingVersionId
      );
      for (const destinationNamespace of ['saml.attribute', 'saml.nameid']) {
        for (const edge of sliceOutputGraph({ ...runtimeGraph, destinationNamespace }).edges) {
          samlOutputEdgeIds.add(edge.id);
        }
      }
    }
    await this.assertSensitiveEdgesReleaseSafety(
      tenantId,
      edges.filter(
        ({ id, targetRef }) =>
          !needsSamlGraph ||
          (targetRef.namespace !== 'saml.attribute' && targetRef.namespace !== 'saml.nameid') ||
          isOutputGraphTarget({ profileId: mappingReferenceProfileId(targetRef) }) ||
          samlOutputEdgeIds.has(id)
      ),
      catalogVersionId
    );
  }

  /**
   * The release safety of a mapping's edges, as they are stored or as they are about to be (the
   * activation judges the stored ones; the set facade judges the content it is given before it
   * writes anything, so that what cannot be activated is not saved).
   */
  async assertSensitiveEdgesReleaseSafety(
    tenantId: string,
    edges: ReadonlyArray<{
      sourceRef: Record<string, unknown>;
      targetRef: Record<string, unknown>;
    }>,
    catalogVersionId: string | null
  ): Promise<void> {
    const releaseEdges = edges.filter(
      ({ targetRef }) =>
        // The edges that release to a destination (the cut the SAML IdP runs); the rules that
        // bring a source profile's fields into the canonical ones are not judged here.
        isOutputGraphTarget({
          namespace: readStringValue(targetRef.namespace) ?? undefined,
          profileId: mappingReferenceProfileId(targetRef),
        }) ||
        targetRef.namespace === 'saml.attribute' ||
        targetRef.namespace === 'saml.nameid'
    );
    if (tenantId === PLATFORM_MAPPING_TENANT_ID) {
      // The runtime counts the profile of every edge, not only the ones judged below.
      await this.assertPlatformReleaseDestinationProfile(
        tenantId,
        edges.map((edge) => edge.targetRef),
        true
      );
    }
    if (releaseEdges.length === 0) return;
    if (!catalogVersionId) {
      throw badRequest('sensitive destination mappings require a compiled catalog snapshot');
    }

    const sourceEntries = await this.loadCatalogEntriesForActivation(tenantId, catalogVersionId);
    const classifyingEntries = sourceEntries.map((entry) => ({
      ids: [entry.id, entry.stableFieldId],
      namespace: entry.namespace,
      path: entry.path,
      classification: entry.classification,
      targetType: entry.targetTaxonomy,
    }));
    // A source reference is judged by what it reads (see identity-mapping-source-reads): the
    // sides must be what they are called, and one catalog entry id may not stand for two reads.
    for (const { sourceRef, targetRef } of releaseEdges) {
      const sourceSide = readStringValue(sourceRef.side) ?? 'source';
      const targetSide = readStringValue(targetRef.side) ?? 'destination';
      if (sourceSide !== 'source' || targetSide !== 'destination') {
        throw badRequest(
          `mapping edge references must be a source and a destination: ${mappingReferencePath(targetRef) ?? 'unknown'}`
        );
      }
    }
    // A platform set is resolved against its catalog as the compile check and the runtime do (a
    // source that names only its catalog entry reads the entry's place); a tenant's is judged as
    // it is written.
    const resolveReference = catalogReferenceResolver(classifyingEntries);
    const sourceReference = (sourceRef: Record<string, unknown>) =>
      tenantId === PLATFORM_MAPPING_TENANT_ID
        ? resolveReference(toMappingSourceReference(sourceRef), { completePlace: true })
        : toMappingSourceReference(sourceRef);
    const conflictingSourceId = findConflictingSourceIds(
      releaseEdges.map(({ sourceRef }) => sourceReference(sourceRef))
    )[0];
    if (conflictingSourceId) {
      throw badRequest(
        `mapping names one catalog entry for different sources: ${conflictingSourceId}`
      );
    }
    const profileCache = new Map<string, DestinationProfileRow | null>();
    for (const { sourceRef, targetRef } of releaseEdges) {
      const sourceClassification = resolveSourceClassification(
        classifyingEntries,
        sourceReference(sourceRef)
      );
      const sourceNamespace = readStringValue(sourceRef.namespace);
      if (sourceClassification === null) {
        if (tenantId === PLATFORM_MAPPING_TENANT_ID) {
          // Every tenant is released to by this mapping, so a source that cannot be classified is
          // never let through (a tenant's own OIDC mapping may skip it).
          throw badRequest(
            `platform mapping source classification is unknown: ${mappingReferencePath(sourceRef) ?? 'unknown'}`
          );
        }
        if (sourceNamespace === 'authrim.profile') {
          throw badRequest(
            `mapping source field is missing from compiled catalog: ${mappingReferencePath(sourceRef) ?? 'unknown'}`
          );
        }
        // A SAML attribute is released only from a source whose classification is known.
        const unknownSourceProfileRef = mappingReferenceProfileId(targetRef);
        if (unknownSourceProfileRef) {
          let unknownSourceProfile = profileCache.get(unknownSourceProfileRef);
          if (unknownSourceProfile === undefined) {
            unknownSourceProfile = await this.loadActiveDestinationProfileForActivation(
              tenantId,
              unknownSourceProfileRef
            );
            profileCache.set(unknownSourceProfileRef, unknownSourceProfile);
          }
          if (unknownSourceProfile?.destination_type === 'saml') {
            throw badRequest(
              `mapping source classification is unknown: ${mappingReferencePath(sourceRef) ?? 'unknown'}`
            );
          }
        }
        continue;
      }
      const sourceSensitivity = sensitiveClassificationRank(sourceClassification);
      if (sourceSensitivity === 0) continue;

      const profileRef = mappingReferenceProfileId(targetRef);
      const targetPath = mappingReferencePath(targetRef);
      if (!profileRef || !targetPath) {
        throw badRequest('sensitive destination mapping must reference a profile field');
      }
      let profile = profileCache.get(profileRef);
      if (profile === undefined) {
        profile = await this.loadActiveDestinationProfileForActivation(tenantId, profileRef);
        profileCache.set(profileRef, profile);
      }
      if (!profile || !profile.schema_json) {
        throw badRequest(`sensitive destination mapping profile is unavailable: ${profileRef}`);
      }
      const targetField = findDestinationProfileField(
        profile.destination_type,
        parseJsonObject(profile.schema_json, {}),
        targetPath,
        readStringValue(targetRef.namespace) ?? undefined
      );
      if (!targetField) {
        throw badRequest(`sensitive destination profile field is unavailable: ${targetPath}`);
      }
      const targetClassification = readStringValue(targetField.classification) ?? 'internal';
      if (sensitiveClassificationRank(targetClassification) < sourceSensitivity) {
        throw badRequest(
          `sensitive mapping cannot lower classification from ${sourceClassification} to ${targetClassification}: ${targetPath}`
        );
      }
      if (
        (profile.destination_type === 'oidc' || profile.destination_type === 'resource_server') &&
        readStringArrayValue(targetField.requiredScopes).length === 0
      ) {
        throw badRequest(
          `sensitive destination field must require at least one scope: ${targetPath}`
        );
      }
    }
  }

  /**
   * A platform Mapping Set releases into exactly one OIDC Destination Profile, and that profile is
   * the platform's: a profile a tenant owns is not visible to the other tenants this mapping runs
   * for. The profiles are counted as the runtime resolver counts them (every target reference, by
   * `profileId` or `profile_id`). While a version is being written the profile may not be active
   * yet; at activation it must be.
   */
  private async assertPlatformReleaseDestinationProfile(
    platformTenantId: string,
    targetRefs: Array<Record<string, unknown>>,
    requireActive: boolean
  ): Promise<void> {
    const refs = platformDestinationProfileRefs(targetRefs);
    if ('violation' in refs) throw badRequest(refs.violation);
    const [profileRef] = refs.profileIds;
    // Looked up under the platform ID alone, so a profile with a tenant owner is not found.
    const destinationType = requireActive
      ? ((await this.loadActiveDestinationProfileForActivation(platformTenantId, profileRef))
          ?.destination_type ?? null)
      : (
          await this.adapter.queryOne<{ destination_type?: string; profile_type?: string }>(
            `SELECT profile_type AS destination_type
               FROM mapping_profiles
              WHERE profile_kind = 'destination'
                AND tenant_id = ?
                AND id IN (${destinationProfileReferenceCandidates(profileRef)
                  .map(() => '?')
                  .join(', ')})
              LIMIT 1`,
            [platformTenantId, ...destinationProfileReferenceCandidates(profileRef)]
          )
        )?.destination_type;
    if (!destinationType) {
      throw badRequest(
        `platform mapping must reference ${requireActive ? 'an active ' : 'a '}platform-owned Destination Profile: ${profileRef}`
      );
    }
    if (destinationType !== 'oidc' && destinationType !== 'saml') {
      throw badRequest(
        `platform mapping must reference an OIDC or SAML Destination Profile: ${profileRef}`
      );
    }
  }

  /** What the platform catalog backs of a stored version (see findPlatformMappingCompileViolation). */
  private async assertPlatformMappingCompilable(
    platformTenantId: string,
    fieldMappingVersionId: string,
    catalogVersionId: string
  ): Promise<void> {
    const versionRow = await this.adapter.queryOne<{ authoring_graph_json?: string | null }>(
      `SELECT authoring_graph_json
         FROM field_mapping_versions
        WHERE tenant_id = ? AND id = ?`,
      [platformTenantId, fieldMappingVersionId]
    );
    const graph = parseStoredAuthoringGraph(versionRow?.authoring_graph_json);
    const edges = graph.rules.flatMap((rule) =>
      (rule.edges ?? []).map((edge) => ({
        sourceRef: parseJsonObject(edge.source_ref_json, {}),
        targetRef: parseJsonObject(edge.target_ref_json, {}),
      }))
    );
    const validationRules = [
      ...graph.rules.flatMap((rule) => rule.validation_rules ?? []),
      ...(graph.validation_rules ?? []),
    ].map((vr) => ({
      targetRef: parseJsonObject(vr.target_ref_json, {}),
    }));
    const transforms = graph.rules.flatMap((rule) =>
      (rule.steps ?? []).map((step) => ({
        operation: step.operation,
        parameters: parseJsonObject(step.parameters_json ?? '{}', {}),
      }))
    );
    await this.assertPlatformMappingContentCompilable(
      platformTenantId,
      {
        edges,
        validationRules,
        transforms,
      },
      catalogVersionId
    );
  }

  /**
   * What the platform catalog backs of a platform mapping's content, stored or about to be (see
   * findPlatformMappingCompileViolation).
   */
  async assertPlatformMappingContentCompilable(
    platformTenantId: string,
    mapping: PlatformStoredMapping,
    catalogVersionId: string
  ): Promise<void> {
    const entries = await this.loadCatalogEntriesForActivation(platformTenantId, catalogVersionId);
    const violation = findPlatformMappingCompileViolation(
      mapping,
      entries.map((entry) => ({
        ids: [entry.id, entry.stableFieldId],
        namespace: entry.namespace,
        path: entry.path,
        classification: entry.classification,
        targetType: entry.targetTaxonomy,
        targetTaxonomy: entry.targetTaxonomy,
      }))
    );
    if (violation) throw badRequest(violation);
    await this.assertPlatformReleaseDestinationProfile(
      platformTenantId,
      mapping.edges.map((edge) => edge.targetRef),
      false
    );
  }

  private async loadCatalogEntriesForActivation(
    tenantId: string,
    catalogVersionId: string
  ): Promise<FieldCatalogEntrySummary[]> {
    const configuredCatalog = await this.loadConfiguredCanonicalCatalog(tenantId);
    if (configuredCatalog?.versionId === catalogVersionId) return configuredCatalog.entries;

    const versionRow = await this.adapter.queryOne<{ entries_json?: string | null }>(
      `SELECT entries_json
         FROM schema_catalog_versions
        WHERE tenant_id = ? AND id = ? AND version_kind = 'catalog_version'`,
      [tenantId, catalogVersionId]
    );
    const storedEntries = parseStoredJsonArray<StoredCatalogEntry>(versionRow?.entries_json);
    return storedEntries.flatMap((row) => {
      if (!row.id || !row.stable_field_id || !row.namespace || !row.path) return [];
      const validation = parseJsonObject(row.validation_json ?? '{}', {});
      return [
        {
          id: row.id,
          stableFieldId: row.stable_field_id,
          namespace: row.namespace,
          path: row.path,
          targetTaxonomy: row.target_taxonomy ?? 'canonical',
          valueType: row.value_type ?? 'string',
          cardinality: row.cardinality ?? 'single',
          classification: row.classification ?? 'internal',
          aliases: parseCatalogAliases(row.aliases_json),
          uiGroupKey: row.ui_group_key ?? null,
          uiGroupLabel: row.ui_group_label ?? null,
          uiGroupOrder: row.ui_group_order ?? 0,
          uiFieldOrder: row.ui_field_order ?? 0,
          examples: parseJsonUnknownArray(row.examples_json ?? null),
          note: row.note ?? null,
          allowedValues: parseStringArray(validation.allowedValues),
          valueMultiplicity:
            validation.valueMultiplicity === 'single' || validation.valueMultiplicity === 'multi'
              ? validation.valueMultiplicity
              : null,
          nullable: typeof validation.nullable === 'boolean' ? validation.nullable : null,
          required: typeof validation.required === 'boolean' ? validation.required : null,
        },
      ];
    });
  }

  private async loadActiveDestinationProfileForActivation(
    tenantId: string,
    profileRef: string
  ): Promise<DestinationProfileRow | null> {
    const profileIds = destinationProfileReferenceCandidates(profileRef);
    const rows = await this.adapter.query<DestinationProfileRow>(
      `SELECT p.*,
              p.profile_type AS destination_type,
              v.id AS version_id,
              v.version_label,
              v.lifecycle_state AS version_lifecycle_state,
              v.schema_hash,
              v.schema_json,
              v.details_json
         FROM mapping_profiles p
         JOIN mapping_profile_versions v
           ON v.version_kind = 'destination_version'
          AND v.id = p.active_version_id
          AND v.profile_id = p.id
          AND v.tenant_id = p.tenant_id
        WHERE p.profile_kind = 'destination'
          AND p.tenant_id IN (?, 'platform')
          AND p.id IN (${profileIds.map(() => '?').join(', ')})
          AND p.lifecycle_state = 'active'
          AND v.lifecycle_state = 'active'
        LIMIT 1`,
      [tenantId, ...profileIds]
    );
    const row = rows[0];
    if (!row) return null;
    const details = row.details_json ? parseJsonObject(row.details_json, {}) : {};
    return {
      ...row,
      destination_type: row.destination_type ?? row.profile_type ?? '',
      validation_summary_json: isRecord(details.validation_summary)
        ? stableJson(details.validation_summary)
        : (row.validation_summary_json ?? null),
      warning_summary_json: isRecord(details.warning_summary)
        ? stableJson(details.warning_summary)
        : (row.warning_summary_json ?? null),
      release_impact_json: isRecord(details.release_impact)
        ? stableJson(details.release_impact)
        : (row.release_impact_json ?? null),
    };
  }

  private buildStoredVersionPayload(
    rules: ReadonlyArray<FieldMappingVersionRuleInput>,
    now: number
  ): { authoringGraph: StoredAuthoringGraph; policies: StoredMappingPolicies } {
    const storedRules: StoredAuthoringRule[] = [];
    const releaseRules: StoredMappingReleaseRule[] = [];
    const conflictRules: StoredMappingConflictRule[] = [];

    for (const rule of rules) {
      validateRequiredString(rule.ruleKey, 'ruleKey');
      validateRequiredString(rule.ruleKind, 'ruleKind');
      validateRequiredString(rule.action, 'action');
      const ruleId = createId('mapping_rule');
      const edgeIds = (rule.edges ?? []).map(() => createId('mapping_edge'));
      const stepIds = (rule.transforms ?? []).map(() => createId('mapping_transform'));
      const output = ruleOutput(rule);
      const target =
        rule.targetRef ?? rule.edges?.[0]?.targetRef ?? rule.transforms?.at(-1)?.targetRef;

      const edges: StoredAuthoringRuleEdge[] = (rule.edges ?? []).map((edge, index) => ({
        id: edgeIds[index],
        source_ref_json: stableJson(edge.sourceRef),
        target_ref_json: stableJson(edge.targetRef),
        edge_kind: edge.edgeKind ?? 'direct',
        display_order: index,
        created_at: now,
        updated_at: now,
      }));

      const steps: StoredAuthoringTransformStep[] = (rule.transforms ?? []).map(
        (transform, index) => ({
          id: stepIds[index],
          step_order: index,
          operation: transform.operation,
          parameters_json: stableJson(transform.parameters ?? {}),
          created_at: now,
          updated_at: now,
          inputs: transformInputs(transform).map((ref, position) => ({
            position,
            edge_id: 'edgeIndex' in ref ? (edgeIds[ref.edgeIndex] ?? null) : null,
            input_step_id: 'stepIndex' in ref ? (stepIds[ref.stepIndex] ?? null) : null,
            name: ref.name ?? null,
          })),
        })
      );

      const validation_rules: StoredAuthoringValidationRule[] = (rule.validationRules ?? []).map(
        (vr) => ({
          id: createId('mapping_validation'),
          rule_id: ruleId,
          target_ref_json: stableJson(vr.targetRef),
          validation_kind: vr.validationKind,
          severity: vr.severity ?? 'error',
          parameters_json: stableJson(vr.parameters ?? {}),
          created_at: now,
          updated_at: now,
        })
      );

      storedRules.push({
        id: ruleId,
        rule_key: rule.ruleKey,
        rule_kind: rule.ruleKind,
        action: rule.action,
        priority: rule.priority ?? 0,
        scope_json: stableJson(rule.scope ?? {}),
        condition_json: stableJson(rule.condition ?? {}),
        metadata_json: stableJson(rule.metadata ?? {}),
        output_edge_id:
          output && 'edgeIndex' in output ? (edgeIds[output.edgeIndex] ?? null) : null,
        output_step_id:
          output && 'stepIndex' in output ? (stepIds[output.stepIndex] ?? null) : null,
        target_ref_json: target ? stableJson(target) : null,
        created_at: now,
        updated_at: now,
        edges,
        steps,
        ...(validation_rules.length > 0 ? { validation_rules } : {}),
      });

      for (const releaseRule of rule.releaseRules ?? []) {
        releaseRules.push({
          id: createId('mapping_release'),
          destination_type: releaseRule.destinationType,
          destination_id: releaseRule.destinationId ?? null,
          source_ref_json: stableJson(releaseRule.sourceRef),
          release_action: releaseRule.releaseAction,
          legal_basis: releaseRule.legalBasis ?? null,
          purpose: releaseRule.purpose ?? null,
          condition_json: stableJson(releaseRule.condition ?? {}),
          priority: releaseRule.priority ?? 0,
          created_at: now,
          updated_at: now,
        });
      }

      for (const conflictRule of rule.conflictRules ?? []) {
        conflictRules.push({
          id: createId('mapping_conflict'),
          target_ref_json: stableJson(conflictRule.targetRef),
          conflict_strategy: conflictRule.conflictStrategy,
          source_priority_json: stableJson(conflictRule.sourcePriority ?? []),
          condition_json: stableJson(conflictRule.condition ?? {}),
          created_at: now,
          updated_at: now,
        });
      }
    }

    return {
      authoringGraph: { rules: storedRules },
      policies: {
        release_rules: releaseRules,
        conflict_rules: conflictRules,
      },
    };
  }

  private async getSourceProfileParseDraft(
    tenantId: string,
    draftId: string,
    now: number
  ): Promise<SourceProfileParseDraftRow> {
    const draft = await this.adapter.queryOne<SourceProfileParseDraftRow>(
      `SELECT *
         FROM mapping_profile_versions
        WHERE tenant_id = ? AND version_kind = 'source_parse_draft' AND id = ?`,
      [tenantId, draftId]
    );
    if (!draft) {
      throw notFound('source profile parse draft not found');
    }
    if (draft.expires_at <= now) {
      throw badRequest('source profile parse draft has expired');
    }
    const details = draft.details_json ? parseJsonObject(draft.details_json, {}) : {};
    return {
      ...draft,
      parser_options_json: isRecord(details.parser_options)
        ? stableJson(details.parser_options)
        : (draft.parser_options_json ?? null),
      warning_summary_json: isRecord(details.warning_summary)
        ? stableJson(details.warning_summary)
        : (draft.warning_summary_json ?? null),
      source_metadata_json: isRecord(details.source_metadata)
        ? stableJson(details.source_metadata)
        : (draft.source_metadata_json ?? null),
    };
  }

  private async acquireActivationLease(
    tenantId: string,
    leaseKey: string,
    holderId: string,
    now: number
  ) {
    const lease = await this.adapter.queryOne<MappingActivationLeaseRow>(
      `SELECT lease_owner AS holder_id, lease_expires_at AS expires_at
         FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = 'mapping_activation_lease' AND state_key = ?`,
      [tenantId, leaseKey]
    );
    if (lease && lease.expires_at > now && lease.holder_id !== holderId) {
      throw conflict('field mapping set activation is already locked by another holder');
    }
    const { sql, params } = this.leaseStatement(
      tenantId,
      leaseKey,
      holderId,
      now + ACTIVATION_LEASE_TTL_MS,
      now
    );
    await this.adapter.execute(sql, params);
  }

  private leaseStatement(
    tenantId: string,
    leaseKey: string,
    holderId: string,
    expiresAt: number,
    now: number
  ): { sql: string; params: unknown[] } {
    return {
      sql: `INSERT INTO admin_coordination_state (
        scope_id, namespace, state_key, epoch_or_version, lease_owner, lease_expires_at,
        value_json, updated_at
      ) VALUES (?, 'mapping_activation_lease', ?, 1, ?, ?, '{}', ?)
      ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
        lease_owner = excluded.lease_owner,
        lease_expires_at = excluded.lease_expires_at,
        updated_at = excluded.updated_at`,
      params: [tenantId, leaseKey, holderId, expiresAt, now],
    };
  }
}

/** Who owns a set (or a row under it), from the tenant ID it is stored under. */
function fieldMappingSetOwnerLabel(ownerTenantId: string): 'tenant' | 'platform' {
  return ownerTenantId === PLATFORM_MAPPING_TENANT_ID ? 'platform' : 'tenant';
}

function catalogEntryValidation(entry: FieldCatalogEntry): Record<string, unknown> {
  const input = entry as FieldCatalogEntry & {
    allowedValues?: unknown;
    valueMultiplicity?: unknown;
    nullable?: unknown;
    required?: unknown;
  };
  return {
    ...(parseStringArray(input.allowedValues).length > 0
      ? { allowedValues: parseStringArray(input.allowedValues) }
      : {}),
    ...(input.valueMultiplicity === 'single' || input.valueMultiplicity === 'multi'
      ? { valueMultiplicity: input.valueMultiplicity }
      : {}),
    ...(typeof input.nullable === 'boolean' ? { nullable: input.nullable } : {}),
    ...(typeof input.required === 'boolean' ? { required: input.required } : {}),
  };
}

function customClaimSchemaToCatalogEntry(
  row: CustomClaimSchemaCatalogRow
): FieldCatalogEntrySummary[] {
  const fieldKey = normalizeCatalogFieldKey(row.active_field_key ?? row.field_key);
  if (!fieldKey) {
    return [];
  }

  const validation = parseJsonObject(row.validation_rules ?? '{}', {});
  const allowedValuesFromCatalog = parseStringArray(validation.allowedValues);
  const enumValues = parseStringArray(validation.enum_values);
  const required = readDatabaseBoolean(row.is_required);

  return [
    {
      id: `custom_claim_schema:${row.id}`,
      stableFieldId: `field.canonical.${fieldKey}`,
      namespace: DEFAULT_CANONICAL_NAMESPACE,
      path: fieldKey,
      targetTaxonomy: 'canonical',
      valueType: normalizeCatalogValueType(row.field_type),
      cardinality: row.cardinality === 'multi' ? 'multi' : 'single',
      classification: readDatabaseBoolean(row.is_pii) ? 'pii' : 'internal',
      aliases: [{ namespace: 'oidc', path: fieldKey }],
      uiGroupKey: row.ui_group_key,
      uiGroupLabel: row.ui_group_label,
      uiGroupOrder: row.ui_group_order ?? 90,
      uiFieldOrder: row.ui_field_order ?? row.display_order ?? 100,
      examples: parseJsonUnknownArray(row.examples_json),
      note: row.description,
      allowedValues: allowedValuesFromCatalog.length > 0 ? allowedValuesFromCatalog : enumValues,
      valueMultiplicity:
        row.cardinality === 'multi'
          ? 'multi'
          : validation.valueMultiplicity === 'single' || validation.valueMultiplicity === 'multi'
            ? validation.valueMultiplicity
            : 'single',
      nullable: !required,
      required,
    },
  ];
}

function normalizeCatalogFieldKey(value: string | null): string | null {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return normalized ? normalized : null;
}

function normalizeCatalogValueType(value: string | null): string {
  switch (value) {
    case 'boolean':
    case 'number':
    case 'date':
      return value;
    case 'enum':
    case 'string':
    default:
      return 'string';
  }
}

function readDatabaseBoolean(value: number | boolean | null): boolean {
  return value === true || value === 1;
}

export async function adminIdentityMappingCatalogsListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    catalogs: await repository.listCatalogs(tenantId),
  }));
}

export async function adminIdentityMappingCatalogCreateHandler(c: AdminContext) {
  return handleMutation(c, 'catalog.create', async (repository, tenantId, body) =>
    repository.createCatalog(tenantId, body as CreateCatalogRequest)
  );
}

export async function adminIdentityMappingProtocolSchemasListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    protocolSchemas: await repository.listProtocolSchemas(tenantId),
  }));
}

export async function adminIdentityMappingProtocolSchemaCreateHandler(c: AdminContext) {
  return handleMutation(c, 'protocol-schema.create', async (repository, tenantId, body) =>
    repository.createProtocolSchema(tenantId, body as CreateProtocolSchemaRequest)
  );
}

export async function adminIdentityMappingExternalSchemasListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    externalSchemas: await repository.listExternalSchemas(tenantId),
  }));
}

export async function adminIdentityMappingExternalSchemaImportHandler(c: AdminContext) {
  return handleMutation(c, 'external-schema.import', async (repository, tenantId, body) =>
    repository.importExternalSchema(tenantId, body as ImportExternalSchemaRequest)
  );
}

export async function adminIdentityMappingSourceProfilesListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    sourceProfiles: await repository.listSourceProfiles(tenantId),
  }));
}

export async function adminIdentityMappingCsvSourceProfileParseHandler(c: AdminContext) {
  return handleMutation(c, 'source-profile.csv.parse', async (repository, tenantId, body) =>
    repository.parseCsvSourceProfile(tenantId, body as ParseCsvSourceProfileRequest)
  );
}

export async function adminIdentityMappingSourceProfileCreateHandler(c: AdminContext) {
  return handleMutation(c, 'source-profile.create', async (repository, tenantId, body) =>
    repository.createSourceProfile(tenantId, body as CreateSourceProfileRequest)
  );
}

export async function adminIdentityMappingSourceProfileUpdateHandler(c: AdminContext) {
  return handleMutation(c, 'source-profile.update', async (repository, tenantId, body) =>
    repository.updateSourceProfile(
      tenantId,
      requiredParam(c, 'sourceProfileId'),
      body as UpdateSourceProfileRequest
    )
  );
}

export async function adminIdentityMappingSourceProfileReviewHandler(c: AdminContext) {
  return handleMutation(c, 'source-profile.review', async (repository, tenantId) =>
    repository.reviewSourceProfileVersion(
      tenantId,
      requiredParam(c, 'sourceProfileId'),
      requiredParam(c, 'sourceProfileVersionId')
    )
  );
}

export async function adminIdentityMappingSourceProfileActivateHandler(c: AdminContext) {
  return handleMutation(c, 'source-profile.activate', async (repository, tenantId) =>
    repository.activateSourceProfileVersion(
      tenantId,
      requiredParam(c, 'sourceProfileId'),
      requiredParam(c, 'sourceProfileVersionId')
    )
  );
}

export async function adminIdentityMappingSourceProfileDeleteHandler(c: AdminContext) {
  return handleMutation(c, 'source-profile.delete', async (repository, tenantId) => {
    const profileId = requiredParam(c, 'sourceProfileId');
    // A profile that a Mapping Set version or an app still reads from cannot go.
    refuseIfInUse(await checkSourceProfileUnreferenced(c, { profileId }));
    return repository.deleteSourceProfile(tenantId, profileId);
  });
}

export async function adminIdentityMappingDestinationProfilesListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    destinationProfiles: await repository.listDestinationProfiles(tenantId),
  }));
}

export async function adminIdentityMappingDestinationProfileCreateHandler(c: AdminContext) {
  return handleMutation(c, 'destination-profile.create', async (repository, tenantId, body) => {
    assertPlatformOwnerScopeAllowed(c, body);
    return repository.createDestinationProfile(tenantId, body as CreateDestinationProfileRequest);
  });
}

export async function adminIdentityMappingDestinationProfileUpdateHandler(c: AdminContext) {
  return handleMutation(c, 'destination-profile.update', async (repository, tenantId, body) => {
    assertPlatformOwnerScopeAllowed(c, body);
    return repository.updateDestinationProfile(
      tenantId,
      requiredParam(c, 'destinationProfileId'),
      body as UpdateDestinationProfileRequest,
      hasPlatformOwnerScopeAuthority(c)
    );
  });
}

export async function adminIdentityMappingDestinationProfileReviewHandler(c: AdminContext) {
  return handleMutation(c, 'destination-profile.review', async (repository, tenantId) =>
    repository.reviewDestinationProfileVersion(
      tenantId,
      requiredParam(c, 'destinationProfileId'),
      requiredParam(c, 'destinationProfileVersionId'),
      hasPlatformOwnerScopeAuthority(c)
    )
  );
}

export async function adminIdentityMappingDestinationProfileActivateHandler(c: AdminContext) {
  return handleMutation(c, 'destination-profile.activate', async (repository, tenantId) =>
    repository.activateDestinationProfileVersion(
      tenantId,
      requiredParam(c, 'destinationProfileId'),
      requiredParam(c, 'destinationProfileVersionId'),
      hasPlatformOwnerScopeAuthority(c)
    )
  );
}

export async function adminIdentityMappingDestinationProfileDeleteHandler(c: AdminContext) {
  return handleMutation(c, 'destination-profile.delete', async (repository, tenantId) => {
    const profileId = requiredParam(c, 'destinationProfileId');
    const allowPlatformScope = hasPlatformOwnerScopeAuthority(c);
    // A profile that a Mapping Set in use releases into cannot go.
    refuseIfInUse(await checkDestinationProfileUnreferenced(c, { profileId, allowPlatformScope }));
    return repository.deleteDestinationProfile(tenantId, profileId, allowPlatformScope);
  });
}

export async function adminIdentityMappingAttributeGroupsListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    attributeGroups: await repository.listAttributeGroups(tenantId),
  }));
}

export async function adminIdentityMappingAttributeGroupCreateHandler(c: AdminContext) {
  return handleMutation(c, 'attribute-group.create', async (repository, tenantId, body) => {
    assertPlatformOwnerScopeAllowed(c, body);
    return repository.createAttributeGroup(tenantId, body as CreateAttributeGroupRequest);
  });
}

export async function adminIdentityMappingAttributeFieldsListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    attributeFields: await repository.listAttributeFields(tenantId),
  }));
}

export async function adminIdentityMappingAttributeFieldCreateHandler(c: AdminContext) {
  return handleMutation(c, 'attribute-field.create', async (repository, tenantId, body) => {
    assertPlatformOwnerScopeAllowed(c, body);
    return repository.createAttributeField(tenantId, body as CreateAttributeFieldRequest);
  });
}

export async function adminIdentityMappingTemplatesListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    templates: await repository.listMappingTemplates(tenantId),
  }));
}

export async function adminIdentityMappingTemplateCreateHandler(c: AdminContext) {
  return handleMutation(c, 'template.create', async (repository, tenantId, body) => {
    // The default tenant's templates other than its own (`tenant` scope) are shared with every
    // tenant, so offering one takes platform authority.
    if (isRecord(body) && body.templateScope !== undefined) {
      if (typeof body.templateScope !== 'string' || body.templateScope.length === 0) {
        throw badRequest('templateScope must be a non-empty string');
      }
      if (body.templateScope !== 'tenant' && !hasPlatformOwnerScopeAuthority(c)) {
        throw forbidden('a shared mapping template requires platform admin authority');
      }
    }
    return repository.createMappingTemplate(tenantId, body as CreateMappingTemplateRequest);
  });
}

export async function adminIdentityMappingSourceAuthorityContractsListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    sourceAuthorityContracts: await repository.listSourceAuthorityContracts(tenantId),
  }));
}

export async function adminIdentityMappingSourceAuthorityContractCreateHandler(c: AdminContext) {
  return handleMutation(c, 'source-authority-contract.create', async (repository, tenantId, body) =>
    repository.createSourceAuthorityContract(tenantId, body as CreateSourceAuthorityContractRequest)
  );
}

export async function adminIdentityMappingSourceAuthorityEvaluateHandler(c: AdminContext) {
  return handleMutation(
    c,
    'source-authority-contract.evaluate',
    async (repository, tenantId, body) =>
      repository.evaluateSourceAuthorityContract(
        tenantId,
        body as EvaluateSourceAuthorityContractRequest
      )
  );
}

export async function adminIdentityMappingSchemaReadinessHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository) => repository.listSchemaReadiness());
}

export async function adminIdentityMappingReviewTasksListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    reviewTasks: await repository.listReviewTasks(tenantId, {
      status: c.req.query('status'),
      taskType: c.req.query('taskType'),
      assignedTo: c.req.query('assignedTo'),
      limit: parseOptionalInteger(c.req.query('limit')),
    }),
  }));
}

export async function adminIdentityMappingReviewTaskCreateHandler(c: AdminContext) {
  return handleMutation(c, 'review-task.create', async (repository, tenantId, body) =>
    repository.createReviewTask(tenantId, body as CreateReviewTaskRequest)
  );
}

export async function adminIdentityMappingReviewTaskTransitionHandler(c: AdminContext) {
  const reviewTaskId = c.req.param('reviewTaskId') ?? '';
  return handleMutation(c, 'review-task.transition', async (repository, tenantId, body) =>
    repository.transitionReviewTask(tenantId, reviewTaskId, body as TransitionReviewTaskRequest)
  );
}

export async function adminIdentityMappingReviewTaskGroupCreateHandler(c: AdminContext) {
  return handleMutation(c, 'review-task-group.create', async (repository, tenantId, body) =>
    repository.createReviewTaskGroup(tenantId, body as CreateReviewTaskGroupRequest)
  );
}

export async function adminIdentityMappingOperationalNotificationCreateHandler(c: AdminContext) {
  return handleMutation(c, 'operational-notification.create', async (repository, tenantId, body) =>
    repository.enqueueOperationalNotification(
      tenantId,
      body as EnqueueOperationalNotificationRequest
    )
  );
}

export async function adminIdentityMappingOperationalNotificationAcknowledgeHandler(
  c: AdminContext
) {
  const stateId = c.req.param('stateId') ?? '';
  return handleMutation(
    c,
    'operational-notification.acknowledge',
    async (repository, tenantId, body) =>
      repository.transitionOperationalNotificationState(tenantId, stateId, {
        ...(body as Omit<TransitionOperationalNotificationStateRequest, 'state'>),
        state: 'acknowledged',
      })
  );
}

export async function adminIdentityMappingOperationalNotificationResolveHandler(c: AdminContext) {
  const stateId = c.req.param('stateId') ?? '';
  return handleMutation(c, 'operational-notification.resolve', async (repository, tenantId, body) =>
    repository.transitionOperationalNotificationState(tenantId, stateId, {
      ...(body as Omit<TransitionOperationalNotificationStateRequest, 'state'>),
      state: 'resolved',
    })
  );
}

export async function adminIdentityMappingEntitlementGrantHandler(c: AdminContext) {
  return handleMutation(c, 'entitlement.grant', async (repository, tenantId, body) =>
    repository.grantEntitlement(tenantId, body as GrantEntitlementRequest)
  );
}

export async function adminIdentityMappingProvisioningAssignmentRuleCreateHandler(c: AdminContext) {
  return handleMutation(
    c,
    'provisioning-assignment-rule.create',
    async (repository, tenantId, body) =>
      repository.createProvisioningAssignmentRule(
        tenantId,
        body as CreateProvisioningAssignmentRuleRequest
      )
  );
}

export async function adminIdentityMappingProvisioningAssignmentRuleEvaluateHandler(
  c: AdminContext
) {
  return handleMutation(
    c,
    'provisioning-assignment-rule.evaluate',
    async (repository, tenantId, body) =>
      repository.evaluateProvisioningAssignmentRule(
        tenantId,
        requiredParam(c, 'ruleId'),
        body as EvaluateProvisioningAssignmentRequest
      )
  );
}

export async function adminIdentityMappingLifecycleSignalRecordHandler(c: AdminContext) {
  return handleMutation(c, 'lifecycle-signal.record', async (repository, tenantId, body) =>
    repository.recordExternalLifecycleSignal(tenantId, body as RecordLifecycleSignalRequest)
  );
}

export async function adminIdentityMappingKeyRegistryCreateHandler(c: AdminContext) {
  return handleMutation(c, 'key-registry.create', async (repository, tenantId, body) =>
    repository.createKeyRegistry(tenantId, body as CreateKeyRegistryRequest)
  );
}

export async function adminIdentityMappingKeyRegistriesListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    keyRegistries: await repository.listKeyRegistries(tenantId),
  }));
}

export async function adminIdentityMappingKeyRegistryRotateHandler(c: AdminContext) {
  return handleMutation(c, 'key-registry.rotate', async (repository, tenantId, body) =>
    repository.rotateKeyRegistry(
      tenantId,
      requiredParam(c, 'keyRegistryId'),
      body as RotateKeyRegistryRequest
    )
  );
}

export async function adminIdentityMappingKeyAccessRecordHandler(c: AdminContext) {
  return handleMutation(c, 'key-access.record', async (repository, tenantId, body) =>
    repository.recordKeyAccess(
      tenantId,
      requiredParam(c, 'keyRegistryId'),
      body as RecordKeyAccessRequest
    )
  );
}

/** A step-up refusal raised inside a repository write, answered with its own response. */
class AdminStepUpRefusal extends Error {
  constructor(readonly response: Response) {
    super('admin_step_up_refused');
  }
}

/**
 * The metadata URLs a federation source's protocol payload names that the scheduled poller would
 * fetch: its metadata URL and its exact (no wildcard) URL patterns.
 */
function federationSourceMetadataUrls(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const { metadataUrl, metadataUrlPatterns } = payload as Record<string, unknown>;
  // A value that is not a string (or a pattern list that is not an array of strings) is kept as its
  // JSON so that it compares by value and always counts as a URL.
  const asUrl = (value: unknown): string =>
    typeof value === 'string' ? value.trim() : (JSON.stringify(value) ?? 'unserializable');
  const urls: string[] = [];
  if (carriesMetadataUrl(metadataUrl)) urls.push(asUrl(metadataUrl));
  if (metadataUrlPatterns !== undefined && metadataUrlPatterns !== null) {
    if (!Array.isArray(metadataUrlPatterns)) {
      urls.push(asUrl(metadataUrlPatterns));
    } else {
      for (const pattern of metadataUrlPatterns) {
        if (typeof pattern !== 'string') urls.push(asUrl(pattern));
        else if (pattern.trim() && !pattern.includes('*')) urls.push(pattern.trim());
      }
    }
  }
  return urls;
}

/**
 * While the platform has `saml_metadata_url` off, a federation source write may not add a metadata
 * URL the source does not already hold (the scheduled poller would fetch it). Keeping or clearing
 * the stored URLs stays allowed, and a source without any URL is not judged. Throws the refusal.
 */
async function requireFederationSourceUrlCapability(
  c: AdminContext,
  tenantId: string,
  trustSourceId: string | null,
  body: unknown
): Promise<void> {
  const payload =
    body && typeof body === 'object'
      ? (body as { protocolPayload?: unknown }).protocolPayload
      : null;
  const requested = federationSourceMetadataUrls(payload);
  if (!requested.length) return;
  const stored = trustSourceId
    ? await createRepository(c).federationTrustSourceMetadataUrls(tenantId, trustSourceId)
    : [];
  if (requested.every((url) => stored.includes(url))) return;
  const refusal = await capabilityRefusal(
    c.env,
    (c as unknown as { get: (key: string) => unknown }).get('adminAuth') as
      | Parameters<typeof capabilityRefusal>[1]
      | undefined,
    'saml_metadata_url'
  );
  if (!refusal) return;
  throw new AdminStepUpRefusal(
    c.json(refusal.body, refusal.status, refusal.status === 503 ? { 'Retry-After': '5' } : {})
  );
}

/**
 * The step-up for a federation trust source write (`federation.trust.update`): the repository
 * calls it after validating the request, just before its first write. The request is bound as a
 * digest of its stable JSON (it carries certificates and trust policy).
 */
function federationTrustStepUp(
  c: AdminContext,
  tenantId: string,
  action: 'create' | 'update' | 'delete',
  trustSourceId: string | null,
  body: unknown
): () => Promise<void> {
  return async () => {
    // Judged before the step-up: a write the platform refuses is not worth a prompt.
    if (action !== 'delete') {
      await requireFederationSourceUrlCapability(c, tenantId, trustSourceId, body);
    }
    const refused = await requireAdminStepUp(c as never, {
      operation: 'federation.trust.update',
      targetTenantId: tenantId,
      targetIds: trustSourceId ? [trustSourceId] : [],
      params: {
        kind: `federation_trust_source.${action}`,
        trust_source_id: trustSourceId,
        body_sha256: action === 'delete' ? null : await hashStableJson(body),
      },
    });
    if (refused) throw new AdminStepUpRefusal(refused);
  };
}

/**
 * A federation source can appear on the login screen (as the SP-side "sign in through this
 * federation" entry), so every write invalidates the authentication-methods cache. A failed bump
 * is logged, not raised: the write itself succeeded and the cache expires on its own.
 */
async function bumpAuthenticationMethodsAfterFederationWrite(
  c: AdminContext,
  tenantId: string
): Promise<void> {
  try {
    await bumpAuthenticationMethodsCacheRevision(c.env, tenantId);
  } catch (error) {
    getLogger(c)
      .module('IDENTITY-MAPPING')
      .warn('Failed to bump authentication methods cache after federation write', {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
  }
}

export async function adminIdentityMappingFederationTrustSourceCreateHandler(c: AdminContext) {
  return handleMutation(c, 'federation-trust-source.create', async (repository, tenantId, body) => {
    const result = await repository.createFederationTrustSource(
      tenantId,
      body as CreateFederationTrustSourceRequest,
      federationTrustStepUp(c, tenantId, 'create', null, body)
    );
    await bumpAuthenticationMethodsAfterFederationWrite(c, tenantId);
    return result;
  });
}

export async function adminIdentityMappingFederationTrustSourcesListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    federationTrustSources: await repository.listFederationTrustSources(tenantId),
  }));
}

export async function adminIdentityMappingFederationTrustSourceGetHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) =>
    repository.getFederationTrustSource(tenantId, requiredParam(c, 'trustSourceId'))
  );
}

export async function adminIdentityMappingFederationTrustSourceEntitiesHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => {
    const limitParam = c.req.query('limit');
    return repository.listFederationTrustSourceEntities(
      tenantId,
      requiredParam(c, 'trustSourceId'),
      {
        q: c.req.query('q') ?? undefined,
        role: c.req.query('role') ?? undefined,
        state: c.req.query('state') ?? undefined,
        keywords: c.req.queries('keyword') ?? undefined,
        sort: c.req.query('sort') ?? undefined,
        direction: c.req.query('direction') ?? undefined,
        limit: limitParam === undefined ? undefined : Number(limitParam),
        cursor: c.req.query('cursor') ?? undefined,
      }
    );
  });
}

export async function adminIdentityMappingFederationTrustSourceEntityKeywordsHandler(
  c: AdminContext
) {
  return handleControlPlane(c, async (repository, tenantId) =>
    repository.listFederationTrustSourceEntityKeywords(
      tenantId,
      requiredParam(c, 'trustSourceId'),
      {
        role: c.req.query('role') ?? undefined,
      }
    )
  );
}

export async function adminIdentityMappingFederationTrustSourceRequestedAttributesHandler(
  c: AdminContext
) {
  return handleControlPlane(c, async (repository, tenantId) =>
    repository.listFederationTrustSourceRequestedAttributes(
      tenantId,
      requiredParam(c, 'trustSourceId')
    )
  );
}

export async function adminIdentityMappingFederationTrustSourceRefreshHistoryHandler(
  c: AdminContext
) {
  return handleControlPlane(c, async (repository, tenantId) => {
    const limitParam = c.req.query('limit');
    return {
      refreshHistory: await repository.listFederationRefreshHistory(
        tenantId,
        requiredParam(c, 'trustSourceId'),
        limitParam === undefined ? undefined : Number(limitParam)
      ),
    };
  });
}

export async function adminIdentityMappingFederationTrustSourceUpdateHandler(c: AdminContext) {
  return handleMutation(c, 'federation-trust-source.update', async (repository, tenantId, body) => {
    const trustSourceId = requiredParam(c, 'trustSourceId');
    const result = await repository.updateFederationTrustSource(
      tenantId,
      trustSourceId,
      body as UpdateFederationTrustSourceRequest,
      federationTrustStepUp(c, tenantId, 'update', trustSourceId, body)
    );
    await bumpAuthenticationMethodsAfterFederationWrite(c, tenantId);
    // The trust-context flag is internal; the response keeps the documented fields only.
    const { exceptionsChange, idpSelectionChanged, trustContextChanged, ...response } = result;
    void trustContextChanged;
    if (exceptionsChange.added.length > 0 || exceptionsChange.removed.length > 0) {
      // An exception changes who may authenticate without a trust-context change, so it gets
      // its own, searchable audit entry.
      await recordAdminOperationAudit(c, {
        action: 'saml.federation.exceptions_updated',
        resourceType: 'federation_trust_source',
        resourceId: trustSourceId,
        metadata: {
          added_entity_ids: exceptionsChange.added,
          removed_entity_ids: exceptionsChange.removed,
        },
        severity: 'warning',
      });
    }
    if (idpSelectionChanged) {
      await recordAdminOperationAudit(c, {
        action: 'saml.federation.idp_selection_updated',
        resourceType: 'federation_trust_source',
        resourceId: trustSourceId,
        metadata: {},
      });
    }
    return response;
  });
}

export async function adminIdentityMappingFederationTrustSourceDeleteHandler(c: AdminContext) {
  return handleMutation(c, 'federation-trust-source.delete', async (repository, tenantId) => {
    const result = await repository.deleteFederationTrustSource(
      tenantId,
      requiredParam(c, 'trustSourceId'),
      federationTrustStepUp(c, tenantId, 'delete', requiredParam(c, 'trustSourceId'), null)
    );
    await bumpAuthenticationMethodsAfterFederationWrite(c, tenantId);
    return result;
  });
}

export async function adminIdentityMappingFederationMetadataDocumentsListHandler(c: AdminContext) {
  return handleControlPlane(c, async (repository, tenantId) => ({
    federationMetadataDocuments: await repository.listFederationMetadataDocuments(
      tenantId,
      requiredParam(c, 'trustSourceId')
    ),
  }));
}

export async function adminIdentityMappingFederationMetadataDocumentCreateHandler(c: AdminContext) {
  return handleMutation(
    c,
    'federation-metadata-document.create',
    async (repository, tenantId, body) =>
      repository.registerFederationMetadataDocument(
        tenantId,
        body as RegisterFederationMetadataDocumentRequest
      )
  );
}

export async function handleControlPlane<T>(
  c: AdminContext,
  operation: (repository: IdentityMappingControlPlaneRepository, tenantId: string) => Promise<T>
): Promise<Response> {
  try {
    const tenantId = getTenantIdFromContext(c);
    const repository = createRepository(c);
    return c.json(await operation(repository, tenantId));
  } catch (error) {
    return controlPlaneErrorResponse(c, error);
  }
}

export async function handleMutation<T>(
  c: AdminContext,
  operationKey: string,
  operation: (
    repository: IdentityMappingControlPlaneRepository,
    tenantId: string,
    body: unknown
  ) => Promise<T>
): Promise<Response> {
  try {
    const body = await readJsonBody(c);
    const tenantId = getTenantIdFromContext(c);
    const repository = createRepository(c);
    const idempotencyKey = c.req.header('Idempotency-Key');
    const { result } = await repository.runIdempotent(
      tenantId,
      operationKey,
      idempotencyKey ?? null,
      body,
      () => operation(repository, tenantId, body)
    );
    return c.json({ result });
  } catch (error) {
    if (error instanceof AdminStepUpRefusal) return error.response;
    return controlPlaneErrorResponse(c, error);
  }
}

export function createRepository(c: AdminContext): IdentityMappingControlPlaneRepository {
  const tenantId = getTenantIdFromContext(c);
  const metadata = getTenantMetadataContextFromHono(c);
  if (metadata && metadata.tenantId !== tenantId)
    throw new Error('identity_mapping_tenant_metadata_mismatch');
  const coreAdapter = metadata
    ? ensureDatabaseAdapter(metadata.coreDb, 'identity-mapping-tenant-metadata')
    : undefined;
  return new IdentityMappingControlPlaneRepository(
    requireDedicatedAdminDatabaseAdapter(c.env, 'identity-mapping-control-plane'),
    () => Date.now(),
    coreAdapter,
    createAccountSuspensionSignalService(c, coreAdapter),
    c.env,
    metadata ? () => coreLogPublicationSource(c.env, metadata.route) : undefined,
    getAdminAuth(c) ?? null
  );
}

export function assertPlatformOwnerScopeAllowed(c: AdminContext, body: unknown): void {
  if (!isRecord(body) || body.ownerScopeType !== 'platform') {
    return;
  }
  if (hasPlatformOwnerScopeAuthority(c)) {
    return;
  }
  throw forbidden('platform owner scope requires platform admin authority');
}

/**
 * The namespace (tenant ID) a request for a set runs in: the owner of the set, found from its ID
 * among the caller's sets and the platform's. A set that does not exist and one another tenant
 * owns are both "not found". The platform's sets are readable by every tenant admin, and changed
 * only with platform authority.
 */
export async function resolveFieldMappingSetOwner(
  c: AdminContext,
  repository: IdentityMappingControlPlaneRepository,
  contextTenantId: string,
  fieldMappingSetId: string,
  access: 'read' | 'write'
): Promise<string> {
  const ownerTenantId = await repository.findFieldMappingSetOwner(
    contextTenantId,
    fieldMappingSetId
  );
  if (!ownerTenantId) {
    throw notFound('field mapping set not found');
  }
  if (
    ownerTenantId === PLATFORM_MAPPING_TENANT_ID &&
    access === 'write' &&
    !hasPlatformOwnerScopeAuthority(c)
  ) {
    throw forbidden('platform field mapping set requires platform admin authority');
  }
  return ownerTenantId;
}

/**
 * Whether the caller may change what the platform owns: a platform-level role or permission that
 * holds for every tenant, and a global tenant scope. Both come from the same place. The roles and
 * permissions the admin-auth middleware puts in `roles` / `permissions` add up every assignment
 * that applies to the request, so a role held only for this tenant is among them; the platform's
 * data is decided on `globalRoles` / `globalPermissions` instead, which only global assignments
 * (or a token whose tenant scope is global) feed. (`is_platform_admin` is a field of the session
 * status response and is not part of the auth context, so it is not read.)
 */
export function hasPlatformOwnerScopeAuthority(c: AdminContext): boolean {
  const auth = (c as unknown as { get(key: string): unknown }).get('adminAuth') as
    | {
        globalRoles?: string[];
        globalPermissions?: string[];
        tenantScope?: string[];
        tenantExclusionActive?: boolean;
      }
    | undefined;
  const globalRoles = auth?.globalRoles ?? [];
  const globalPermissions = auth?.globalPermissions ?? [];
  const hasPlatformRole =
    globalRoles.includes(ADMIN_ROLES.SUPER_ADMIN) ||
    (globalPermissions.includes('*') && auth?.tenantExclusionActive !== true);
  const hasGlobalScope = Array.isArray(auth?.tenantScope) && auth.tenantScope.includes('*');
  return hasPlatformRole && hasGlobalScope;
}

async function readJsonBody(c: AdminContext): Promise<unknown> {
  try {
    const text = await c.req.text();
    if (!text.trim()) {
      return {};
    }
    const body = JSON.parse(text) as unknown;
    if (!isRecord(body)) {
      throw badRequest('Request body must be an object');
    }
    return body;
  } catch (error) {
    if (error instanceof IdentityMappingControlPlaneError) {
      throw error;
    }
    throw badRequest('Request body must be valid JSON');
  }
}

export function controlPlaneErrorResponse(c: AdminContext, error: unknown): Response {
  // A refusal of the shared membership writer that reached here unmapped is still a 409.
  if (isRoleTierBelowWildcardError(error)) error = roleTierBelowWildcard();
  if (error instanceof IdentityMappingControlPlaneError) {
    return c.json(
      {
        error: error.code,
        error_description: error.message,
        ...error.extra,
      },
      error.status as 400 | 404 | 409 | 500
    );
  }
  // The answer says nothing of the cause: it is kept in the log (the message, never the request).
  try {
    getLogger(c)
      .module('IDENTITY-MAPPING')
      .error('Identity mapping control plane operation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
  } catch {
    // Logging must not turn an answer into another failure.
  }
  return c.json(
    {
      error: 'internal_error',
      error_description: 'Identity mapping control plane operation failed',
    },
    500
  );
}

function validateRequiredString(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badRequest(`${field} is required`);
  }
}

function normalizeCsvEncoding(value: unknown): string {
  const encoding = typeof value === 'string' ? value.trim().toLowerCase() : 'utf-8';
  if (encoding === 'utf8' || encoding === 'utf-8-bom') return 'utf-8';
  if (['utf-8', 'shift_jis', 'shift-jis', 'cp932', 'euc-jp'].includes(encoding)) {
    return encoding;
  }
  throw badRequest('encoding must be utf-8, shift_jis, cp932, or euc-jp');
}

function normalizeCsvParserOptions(value: unknown): CsvSourceProfileParserOptions {
  if (!isRecord(value)) return {};
  const options: CsvSourceProfileParserOptions = {};
  if (isCsvDelimiter(value.delimiter)) options.delimiter = value.delimiter;
  if (value.quote === '"' || value.quote === "'") options.quote = value.quote;
  if (value.escape === '"' || value.escape === "'" || value.escape === '\\') {
    options.escape = value.escape;
  }
  if (value.newline === 'auto' || value.newline === '\n' || value.newline === '\r\n') {
    options.newline = value.newline;
  }
  if (
    value.headerMode === 'auto' ||
    value.headerMode === 'first_row' ||
    value.headerMode === 'none'
  ) {
    options.headerMode = value.headerMode;
  }
  if (typeof value.maxRows === 'number') {
    const maxRows = Math.trunc(value.maxRows);
    if (maxRows < 1 || maxRows > CSV_SOURCE_PROFILE_MAX_ROWS) {
      throw badRequest(`maxRows must be between 1 and ${CSV_SOURCE_PROFILE_MAX_ROWS}`);
    }
    options.maxRows = maxRows;
  }
  if (typeof value.maxColumns === 'number') {
    const maxColumns = Math.trunc(value.maxColumns);
    if (maxColumns < 1 || maxColumns > CSV_SOURCE_PROFILE_MAX_COLUMNS) {
      throw badRequest(`maxColumns must be between 1 and ${CSV_SOURCE_PROFILE_MAX_COLUMNS}`);
    }
    options.maxColumns = maxColumns;
  }
  return options;
}

function isCsvDelimiter(
  value: unknown
): value is NonNullable<CsvSourceProfileParserOptions['delimiter']> {
  return value === 'auto' || value === ',' || value === '\t' || value === ';' || value === '|';
}

function decodeBase64Text(contentBase64: string, encoding: string): string {
  try {
    const binary = atob(contentBase64);
    if (binary.length > CSV_SOURCE_PROFILE_MAX_BYTES) {
      throw badRequest(
        `contentBase64 decoded payload must be at most ${CSV_SOURCE_PROFILE_MAX_BYTES} bytes`
      );
    }
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder(encoding, { fatal: false, ignoreBOM: false }).decode(bytes);
  } catch (error) {
    if (error instanceof IdentityMappingControlPlaneError) {
      throw error;
    }
    throw badRequest('contentBase64 could not be decoded with the selected encoding');
  }
}

function assertCsvSourceProfilePayloadBudget(contentBase64: string): void {
  if (contentBase64.length > CSV_SOURCE_PROFILE_MAX_BASE64_CHARS) {
    throw badRequest(
      `contentBase64 encoded payload must be at most ${CSV_SOURCE_PROFILE_MAX_BASE64_CHARS} characters`
    );
  }
}

function normalizeWarningSummary(
  value: unknown,
  fallbackJson?: string | null
): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (!fallbackJson) return {};
  const parsed = JSON.parse(fallbackJson) as unknown;
  return isRecord(parsed) ? parsed : {};
}

function getNumberProperty(value: Record<string, unknown>, key: string): number {
  const candidate = value[key];
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : 0;
}

function normalizeProfileOwner(
  tenantId: string,
  ownerScopeType?: string,
  ownerScopeId?: string | null
) {
  const normalizedOwnerScopeType = ownerScopeType ?? 'tenant';
  if (!PROFILE_OWNER_SCOPE_TYPES.has(normalizedOwnerScopeType)) {
    throw badRequest('ownerScopeType must be platform, tenant, or client');
  }
  return {
    tenantId: normalizedOwnerScopeType === 'platform' ? 'platform' : tenantId,
    ownerScopeType: normalizedOwnerScopeType,
    ownerScopeId: normalizedOwnerScopeType === 'tenant' ? null : (ownerScopeId ?? null),
  };
}

function assertDestinationProfileOwner(
  destinationType: string,
  owner: { ownerScopeType: string; ownerScopeId: string | null }
): void {
  if (destinationType !== 'resource_server') return;
  if (owner.ownerScopeType !== 'client' || !owner.ownerScopeId) {
    throw badRequest('resource_server destination profiles must be owned by a specific client');
  }
}

function normalizeRegistryOwner(
  tenantId: string,
  ownerScopeType?: string,
  ownerScopeId?: string | null
) {
  const normalizedOwnerScopeType = ownerScopeType ?? 'tenant';
  if (!REGISTRY_OWNER_SCOPE_TYPES.has(normalizedOwnerScopeType)) {
    throw badRequest('ownerScopeType must be platform or tenant');
  }
  return {
    tenantId: normalizedOwnerScopeType === 'platform' ? 'platform' : tenantId,
    ownerScopeType: normalizedOwnerScopeType,
    ownerScopeId: normalizedOwnerScopeType === 'tenant' ? null : (ownerScopeId ?? null),
  };
}

/** An attribute key and an OIDC claim name, as the control plane accepts them. */
export const ATTRIBUTE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_:.~-]{0,127}$/;
export const OIDC_CLAIM_NAME_PATTERN = ATTRIBUTE_KEY_PATTERN;

function validateOidcClaimName(value: string): void {
  if (!OIDC_CLAIM_NAME_PATTERN.test(value)) {
    throw badRequest('claimName must be a valid OIDC claim name');
  }
}

function validateAttributeProtocol(value: string): void {
  if (!['oidc', 'saml', 'vc'].includes(value)) {
    throw badRequest('protocol must be oidc, saml, or vc');
  }
}

function validateAttributeKey(value: string, fieldName: string): void {
  if (!ATTRIBUTE_KEY_PATTERN.test(value)) {
    throw badRequest(`${fieldName} must be a valid attribute key`);
  }
}

function normalizeOidcSurfaces(value: unknown[]): string[] {
  const surfaces = value.map(String).filter((surface) => OIDC_SURFACES.has(surface));
  if (surfaces.length === 0) {
    throw badRequest('surfaces must include id_token or userinfo');
  }
  return Array.from(new Set(surfaces)).sort();
}

function validateDestinationProfileSchema(
  destinationType: string,
  schema: Record<string, unknown>,
  attributeGroups: Array<{
    protocol: string;
    groupType: string;
    groupKey: string;
    fieldKeys: string[];
  }>
) {
  switch (destinationType) {
    case 'oidc':
      return validateOidcDestinationProfileSchema(schema, attributeGroups);
    case 'csv':
      return validateCsvDestinationProfileSchema(schema);
    case 'saml':
      return validateSamlDestinationProfileSchema(schema);
    case 'resource_server':
      return validateResourceServerDestinationProfileSchema(schema);
    default:
      throw badRequest('destinationType must be oidc, csv, saml, or resource_server');
  }
}

function validateResourceServerDestinationProfileSchema(schema: Record<string, unknown>) {
  const claims = Array.isArray(schema.claims)
    ? schema.claims.filter(isRecord)
    : ([] as Record<string, unknown>[]);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (schema.destinationType !== 'resource_server') {
    errors.push('destinationType must be resource_server');
  }

  const activeClaim = claims.find((claim) => claim.claimName === 'active');
  if (!activeClaim) {
    errors.push('Resource Server destination profile must include active');
  } else {
    if (activeClaim.required === false) {
      errors.push('Introspection active claim must be required');
    }
    if (
      Array.isArray(activeClaim.requiredScopes) &&
      activeClaim.requiredScopes.map(String).some(Boolean)
    ) {
      errors.push('Introspection active claim must not depend on optional scopes');
    }
  }

  const claimNames = new Set<string>();
  let piiClaimCount = 0;
  let regulatedClaimCount = 0;
  let requiredClaimCount = 0;
  for (const claim of claims) {
    const claimName = String(claim.claimName ?? '');
    if (!claimName) {
      errors.push('claimName is required');
      continue;
    }
    if (claimNames.has(claimName)) errors.push(`${claimName} appears more than once`);
    claimNames.add(claimName);
    try {
      validateOidcClaimName(claimName);
    } catch {
      errors.push(`${claimName} is not a valid introspection claim name`);
    }
    validateFieldConstraintDefinition(claim, `claim ${claimName}`, errors);
    if (claim.required === true || claimName === 'active') requiredClaimCount += 1;
    const requiredScopes = Array.isArray(claim.requiredScopes)
      ? claim.requiredScopes.map(String).filter(Boolean)
      : [];
    const classification = String(claim.classification ?? 'internal');
    if (classification === 'pii') piiClaimCount += 1;
    if (classification === 'regulated') regulatedClaimCount += 1;
    if (
      claimName !== 'active' &&
      (classification === 'pii' || classification === 'regulated') &&
      requiredScopes.length === 0
    ) {
      errors.push(`${claimName} must require at least one scope before releasing sensitive data`);
    }
  }

  return {
    errorCount: errors.length,
    errors,
    warningCount: warnings.length,
    warnings,
    warningSummary: {
      warningCount: warnings.length,
      blockingWarningCount: 0,
      overReleaseWarningCount: 0,
    },
    releaseImpact: {
      destinationType: 'resource_server',
      claimCount: claims.length,
      requiredClaimCount,
      surfaces: ['introspection'],
      piiClaimCount,
      regulatedClaimCount,
    },
  };
}

function validateOidcDestinationProfileSchema(
  schema: Record<string, unknown>,
  attributeGroups: Array<{
    protocol: string;
    groupType: string;
    groupKey: string;
    fieldKeys: string[];
  }>
) {
  const claims = Array.isArray(schema.claims)
    ? schema.claims.filter(isRecord)
    : ([] as Record<string, unknown>[]);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (schema.destinationType !== 'oidc') errors.push('destinationType must be oidc');
  if (!claims.some((claim) => claim.claimName === 'sub')) {
    errors.push('OIDC destination profile must include sub');
  }
  if (claims.some((claim) => claim.claimName === 'sub' && claim.required === false)) {
    errors.push('OIDC sub claim must be required');
  }
  const subjectClaims = claims.filter((claim) => claim.claimName === 'sub');
  for (const subjectClaim of subjectClaims) {
    const surfaces = Array.isArray(subjectClaim.surfaces) ? subjectClaim.surfaces.map(String) : [];
    if (!surfaces.includes('id_token') || !surfaces.includes('userinfo')) {
      errors.push('OIDC sub claim must target both id_token and userinfo');
    }
    if (
      Array.isArray(subjectClaim.requiredScopes) &&
      subjectClaim.requiredScopes.map(String).some(Boolean)
    ) {
      errors.push('OIDC sub claim must not depend on optional scopes');
    }
    if (subjectClaim.nullable === true) {
      errors.push('OIDC sub claim must not be nullable');
    }
  }

  const claimNames = new Set<string>();
  const attributeGroupFields = new Map(
    attributeGroups
      .filter((group) => group.protocol === 'oidc' && group.groupType === 'scope')
      .map((group) => [group.groupKey, group.fieldKeys])
  );
  let piiClaimCount = 0;
  let regulatedClaimCount = 0;
  let blockingWarningCount = 0;
  let overReleaseWarningCount = 0;
  let claimsParameterClaimCount = 0;
  let essentialClaimCount = 0;
  let requiredClaimCount = 0;

  for (const claim of claims) {
    const claimName = String(claim.claimName ?? '');
    if (!claimName) {
      errors.push('claimName is required');
      continue;
    }
    claimNames.add(claimName);
    try {
      validateOidcClaimName(claimName);
    } catch {
      errors.push(`${claimName} is not a valid OIDC claim name`);
    }
    if (OIDC_RESERVED_NON_PROFILE_CLAIMS.has(claimName)) {
      errors.push(`${claimName} is reserved by the OIDC token envelope`);
    }
    validateFieldConstraintDefinition(claim, `claim ${claimName}`, errors);
    if (claim.required === true || claimName === 'sub') requiredClaimCount += 1;
    const surfaces = Array.isArray(claim.surfaces) ? claim.surfaces.map(String) : [];
    if (surfaces.length === 0 || surfaces.some((surface) => !OIDC_SURFACES.has(surface))) {
      errors.push(`${claimName} must target id_token or userinfo`);
    }
    const requiredScopes = Array.isArray(claim.requiredScopes)
      ? claim.requiredScopes.map(String).filter(Boolean)
      : [];
    for (const scope of requiredScopes) {
      if (!OIDC_STANDARD_SCOPES.has(scope) && !attributeGroupFields.has(scope)) {
        warnings.push(`${claimName} references unknown attribute group ${scope}`);
      }
    }
    const classification = String(claim.classification ?? 'internal');
    if (classification === 'pii') piiClaimCount += 1;
    if (classification === 'regulated') regulatedClaimCount += 1;
    if (
      (classification === 'pii' || classification === 'regulated') &&
      requiredScopes.length === 0
    ) {
      errors.push(`${claimName} must require at least one scope before releasing sensitive data`);
    }
    if (
      claimName !== 'sub' &&
      OIDC_STANDARD_CLAIMS.has(claimName) &&
      requiredScopes.includes('openid')
    ) {
      // `openid` is on every OIDC request: the way to release a standard claim whatever the scopes.
      overReleaseWarningCount += 1;
      warnings.push(`${claimName} is released on every OIDC request (scope openid)`);
    } else if (isOverReleasedOidcClaim(claimName, requiredScopes, attributeGroupFields)) {
      overReleaseWarningCount += 1;
      warnings.push(`${claimName} is not covered by its configured scopes`);
    }
  }

  if (isRecord(schema.claimsParameter)) {
    const claimsParameter = schema.claimsParameter;
    for (const surface of ['id_token', 'userinfo']) {
      const surfaceClaims = claimsParameter[surface];
      if (!isRecord(surfaceClaims)) continue;
      for (const [claimName, requestConfig] of Object.entries(surfaceClaims)) {
        claimsParameterClaimCount += 1;
        if (!claimNames.has(claimName)) {
          errors.push(
            `claimsParameter.${surface}.${claimName} must reference a defined profile claim`
          );
        }
        if (isRecord(requestConfig) && requestConfig.essential === true) {
          essentialClaimCount += 1;
          warnings.push(`${claimName} uses OIDC claims essential syntax`);
        }
      }
    }
    if (claimsParameter.acr_values !== undefined || claimsParameter.acr !== undefined) {
      warnings.push('claimsParameter includes acr constraints for dry-run trace');
    }
    if (claimsParameter.ui_locales !== undefined || claimsParameter.locale !== undefined) {
      warnings.push('claimsParameter includes locale constraints for dry-run trace');
    }
  }

  return {
    errorCount: errors.length,
    errors,
    warningCount: warnings.length,
    warnings,
    warningSummary: {
      warningCount: warnings.length,
      blockingWarningCount,
      overReleaseWarningCount,
      essentialClaimCount,
    },
    releaseImpact: {
      destinationType: 'oidc',
      claimCount: claims.length,
      claimsParameterClaimCount,
      essentialClaimCount,
      requiredClaimCount,
      surfaces: ['id_token', 'userinfo'].filter((surface) =>
        claims.some((claim) => Array.isArray(claim.surfaces) && claim.surfaces.includes(surface))
      ),
      piiClaimCount,
      regulatedClaimCount,
    },
  };
}

function isOverReleasedOidcClaim(
  claimName: string,
  requiredScopes: string[],
  customScopeClaims: Map<string, string[]>
): boolean {
  if (claimName === 'sub') return false;
  // A claim with a scope of its own in the release filter's table (eduperson_assurance) is judged
  // like a standard claim; any other non-standard claim is released by an attribute group's scope.
  if (
    !OIDC_STANDARD_CLAIMS.has(claimName) &&
    !Object.hasOwn(OIDC_STANDARD_CLAIM_SCOPE, claimName)
  ) {
    return !requiredScopes.some((scope) => customScopeClaims.get(scope)?.includes(claimName));
  }
  // No scope listed: the release filter then requires the standard claim's own scope.
  if (requiredScopes.length === 0) return false;
  for (const scope of requiredScopes) {
    if (OIDC_STANDARD_SCOPE_ALLOWED_CLAIMS.get(scope)?.includes(claimName)) return false;
  }
  return !requiredScopes.some((scope) => customScopeClaims.get(scope)?.includes(claimName));
}

function validateCsvDestinationProfileSchema(schema: Record<string, unknown>) {
  const columns = Array.isArray(schema.columns)
    ? schema.columns.filter(isRecord)
    : ([] as Record<string, unknown>[]);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (schema.destinationType !== 'csv') errors.push('destinationType must be csv');
  if (columns.length === 0) errors.push('CSV destination profile must include columns');
  const seenNames = new Set<string>();
  let piiColumnCount = 0;
  let regulatedColumnCount = 0;
  let blockingWarningCount = 0;
  for (const column of columns) {
    const columnName = String(column.columnName ?? '');
    if (!columnName) {
      errors.push('columnName is required');
      continue;
    }
    if (seenNames.has(columnName)) errors.push(`${columnName} appears more than once`);
    seenNames.add(columnName);
    validateFieldConstraintDefinition(column, `column ${columnName}`, errors);
    const classification = String(column.classification ?? 'internal');
    if (classification === 'pii') piiColumnCount += 1;
    if (classification === 'regulated') regulatedColumnCount += 1;
    if (
      (classification === 'pii' || classification === 'regulated') &&
      !isRecord(column.exportPolicy)
    ) {
      blockingWarningCount += 1;
      warnings.push(`${columnName} releases sensitive data without export policy`);
    }
  }
  return {
    errorCount: errors.length,
    errors,
    warningCount: warnings.length,
    warnings,
    warningSummary: {
      warningCount: warnings.length,
      blockingWarningCount,
    },
    releaseImpact: {
      destinationType: 'csv',
      columnCount: columns.length,
      encodingDefault: String(isRecord(schema.defaults) ? schema.defaults.encoding : 'utf-8'),
      piiColumnCount,
      regulatedColumnCount,
    },
  };
}

function validateSamlDestinationProfileSchema(schema: Record<string, unknown>) {
  const attributes = Array.isArray(schema.attributes)
    ? schema.attributes.filter(isRecord)
    : ([] as Record<string, unknown>[]);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (schema.destinationType !== 'saml') errors.push('destinationType must be saml');
  if (!isRecord(schema.nameId)) {
    errors.push('SAML destination profile must include nameId');
  }
  if (attributes.length === 0) errors.push('SAML destination profile must include attributes');

  const seenNames = new Set<string>();
  let piiAttributeCount = 0;
  let regulatedAttributeCount = 0;
  let blockingWarningCount = 0;

  for (const attribute of attributes) {
    const name = String(attribute.name ?? '');
    if (!name) {
      errors.push('SAML attribute name is required');
      continue;
    }
    if (seenNames.has(name)) errors.push(`${name} appears more than once`);
    seenNames.add(name);
    if (attribute.required !== undefined) {
      errors.push(
        `${name}.required must be configured on the SAML SP, not the Destination Profile`
      );
    }
    validateFieldConstraintDefinition(attribute, `SAML attribute ${name}`, errors);
    const classification = String(attribute.classification ?? 'internal');
    if (classification === 'pii') piiAttributeCount += 1;
    if (classification === 'regulated') regulatedAttributeCount += 1;
    if (
      (classification === 'pii' || classification === 'regulated') &&
      !isRecord(attribute.releasePolicy)
    ) {
      blockingWarningCount += 1;
      warnings.push(`${name} releases sensitive data without release policy`);
    }
  }

  return {
    errorCount: errors.length,
    errors,
    warningCount: warnings.length,
    warnings,
    warningSummary: {
      warningCount: warnings.length,
      blockingWarningCount,
    },
    releaseImpact: {
      destinationType: 'saml',
      attributeCount: attributes.length,
      nameIdFormat: isRecord(schema.nameId) ? String(schema.nameId.format ?? '') : '',
      piiAttributeCount,
      regulatedAttributeCount,
    },
  };
}

export function requiredParam(c: AdminContext, name: string): string {
  const value = c.req.param(name);
  validateRequiredString(value, name);
  return value;
}

function validateCustomEntries(
  entries: FieldCatalogEntry[],
  customEntries: NonNullable<CreateCatalogRequest['customEntries']>
) {
  const lockedKeys = new Set<string>();
  for (const entry of entries) {
    lockedKeys.add(entry.id);
    lockedKeys.add(`${entry.namespace}:${entry.path}`);
    for (const alias of entry.aliases ?? []) {
      lockedKeys.add(`${alias.namespace}:${alias.path}`);
    }
  }
  const seenCustomKeys = new Set<string>();
  for (const customEntry of customEntries) {
    validateRequiredString(customEntry.customKey, 'customKey');
    validateRequiredString(customEntry.displayName, 'customEntry.displayName');
    validateRequiredString(customEntry.valueType, 'customEntry.valueType');
    if (lockedKeys.has(customEntry.customKey)) {
      throw badRequest('custom field cannot shadow a built-in catalog field');
    }
    if (seenCustomKeys.has(customEntry.customKey)) {
      throw badRequest('custom field keys must be unique');
    }
    seenCustomKeys.add(customEntry.customKey);
  }
}

function assertNoSensitiveMetadata(value: unknown, path: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSensitiveMetadata(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, '');
    if (
      normalized === 'value' ||
      normalized === 'rawvalue' ||
      normalized.includes('password') ||
      normalized.includes('secret') ||
      normalized.includes('token') ||
      normalized.includes('credential') ||
      normalized.includes('privatekey') ||
      normalized.includes('keymaterial')
    ) {
      throw badRequest(`${path}.${key} is not allowed in identity mapping metadata`);
    }
    assertNoSensitiveMetadata(item, `${path}.${key}`);
  }
}

function assertNoSourceProfileRawSamples(value: unknown, path: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSourceProfileRawSamples(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, '');
    if (
      normalized === 'samplevalues' ||
      normalized === 'rawvalues' ||
      normalized === 'rawrows' ||
      normalized === 'rawcsv' ||
      normalized === 'contentbase64'
    ) {
      throw badRequest(`${path}.${key} is not allowed in source profile schema`);
    }
    assertNoSourceProfileRawSamples(item, `${path}.${key}`);
  }
}

function assertProfileFieldConstraints(value: unknown, path: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertProfileFieldConstraints(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  validateFieldConstraintDefinition(value, path);
  for (const [key, item] of Object.entries(value)) {
    assertProfileFieldConstraints(item, `${path}.${key}`);
  }
}

function validateFieldConstraintDefinition(
  definition: Record<string, unknown>,
  path: string,
  errors?: string[]
): void {
  const report = (message: string) => {
    if (errors) {
      errors.push(message);
      return;
    }
    throw badRequest(message);
  };

  if (definition.allowedValues !== undefined) {
    if (
      !Array.isArray(definition.allowedValues) ||
      definition.allowedValues.some((value) => typeof value !== 'string')
    ) {
      report(`${path}.allowedValues must be an array of strings`);
    }
  }
  if (
    definition.valueMultiplicity !== undefined &&
    definition.valueMultiplicity !== 'single' &&
    definition.valueMultiplicity !== 'multi'
  ) {
    report(`${path}.valueMultiplicity must be single or multi`);
  }
  if (definition.nullable !== undefined && typeof definition.nullable !== 'boolean') {
    report(`${path}.nullable must be boolean`);
  }
  if (definition.required !== undefined && typeof definition.required !== 'boolean') {
    report(`${path}.required must be boolean`);
  }
  if (definition.mappingRequired !== undefined && typeof definition.mappingRequired !== 'boolean') {
    report(`${path}.mappingRequired must be boolean`);
  }
}

interface MappingRequiredSourceField {
  displayName: string;
  aliases: string[];
}

function mappingRequiredSourceFields(
  schema: Record<string, unknown>
): MappingRequiredSourceField[] {
  const fields = [schema.attributes, schema.fields, schema.columns].flatMap((definitions) =>
    Array.isArray(definitions)
      ? definitions.filter(isRecord).flatMap(mappingRequiredSourceFieldFromDefinition)
      : []
  );
  for (const value of [schema.claims, schema.properties]) {
    if (!isRecord(value)) continue;
    fields.push(
      ...Object.entries(value).flatMap(([key, definition]) => {
        if (!isRecord(definition) || definition.mappingRequired !== true) return [];
        return [{ displayName: key, aliases: [key] }];
      })
    );
  }
  return fields;
}

function mappingRequiredSourceFieldFromDefinition(
  definition: Record<string, unknown>
): MappingRequiredSourceField[] {
  if (definition.mappingRequired !== true) return [];
  const aliases = [
    definition.name,
    definition.key,
    definition.claimName,
    definition.columnName,
    definition.headerName,
    definition.id,
    definition.stableColumnId,
  ]
    .map(readStringValue)
    .filter((value): value is string => value !== null);
  const uniqueAliases = [...new Set(aliases)];
  if (uniqueAliases.length === 0) return [];
  return [{ displayName: uniqueAliases[0], aliases: uniqueAliases }];
}

function isSourceProfileMappingReference(profileId: string): boolean {
  return profileId.startsWith('source-profile-') || profileId.startsWith('source_profile_');
}

function sourceProfileReferenceCandidates(profileId: string): string[] {
  const candidates = new Set([profileId, normalizeSourceProfileReference(profileId)]);
  return [...candidates];
}

function normalizeSourceProfileReference(profileId: string): string {
  return profileId.startsWith('source-profile-')
    ? profileId.slice('source-profile-'.length)
    : profileId;
}

function isDestinationProfileMappingReference(profileId: string | null): boolean {
  return Boolean(
    profileId &&
    (profileId.startsWith('destination-profile-') || profileId.startsWith('destination_profile_'))
  );
}

function destinationProfileReferenceCandidates(profileId: string): string[] {
  const candidates = new Set([profileId, normalizeDestinationProfileReference(profileId)]);
  return [...candidates];
}

function normalizeDestinationProfileReference(profileId: string): string {
  return profileId.startsWith('destination-profile-')
    ? profileId.slice('destination-profile-'.length)
    : profileId;
}

function findDestinationProfileField(
  destinationType: string,
  schema: Record<string, unknown>,
  path: string,
  namespace?: string
): Record<string, unknown> | null {
  if (destinationType === 'saml' && namespace === 'saml.nameid' && isRecord(schema.nameId)) {
    return schema.nameId;
  }
  const definitions =
    destinationType === 'saml'
      ? schema.attributes
      : destinationType === 'csv'
        ? schema.columns
        : schema.claims;
  if (!Array.isArray(definitions)) return null;
  const key =
    destinationType === 'saml' ? 'name' : destinationType === 'csv' ? 'columnName' : 'claimName';
  return (
    definitions.filter(isRecord).find((definition) => readStringValue(definition[key]) === path) ??
    null
  );
}

function readStringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readStringArrayValue(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

function assertProfileSchemaBudget(value: unknown, path: string, allowMappingTables = false): void {
  const seen = new WeakSet<object>();
  let nodeCount = 0;

  const visit = (
    item: unknown,
    currentPath: string,
    depth: number,
    context?:
      | 'mappingVersion'
      | 'rules'
      | 'rule'
      | 'transforms'
      | 'transform'
      | 'valueMapParameters'
      | 'valueMapEntries'
  ): void => {
    nodeCount += 1;
    if (nodeCount > PROFILE_SCHEMA_MAX_NODES) {
      throw badRequest(`${path} must contain at most ${PROFILE_SCHEMA_MAX_NODES} JSON nodes`);
    }
    if (depth > PROFILE_SCHEMA_MAX_DEPTH) {
      throw badRequest(`${currentPath} exceeds maximum depth ${PROFILE_SCHEMA_MAX_DEPTH}`);
    }
    if (typeof item === 'string' && context === 'valueMapEntries') {
      if (
        item.length > TRANSFORM_LIMITS.tableBytes ||
        new TextEncoder().encode(item).byteLength > TRANSFORM_LIMITS.tableBytes
      ) {
        throw badRequest(`${currentPath} must be at most ${TRANSFORM_LIMITS.tableBytes} bytes`);
      }
    } else if (typeof item === 'string' && item.length > PROFILE_SCHEMA_MAX_STRING_CHARS) {
      throw badRequest(
        `${currentPath} string value must be at most ${PROFILE_SCHEMA_MAX_STRING_CHARS} characters`
      );
    }
    if (item === undefined || item === null || typeof item !== 'object') {
      return;
    }
    if (seen.has(item)) {
      throw badRequest(`${currentPath} must not contain circular references`);
    }
    seen.add(item);

    if (Array.isArray(item)) {
      if (item.length > PROFILE_SCHEMA_MAX_ARRAY_ITEMS) {
        throw badRequest(
          `${currentPath} array must contain at most ${PROFILE_SCHEMA_MAX_ARRAY_ITEMS} items`
        );
      }
      const childContext =
        context === 'rules' ? 'rule' : context === 'transforms' ? 'transform' : undefined;
      item.forEach((child, index) =>
        visit(child, `${currentPath}[${index}]`, depth + 1, childContext)
      );
      return;
    }

    const entries = Object.entries(item);
    if (entries.length > PROFILE_SCHEMA_MAX_OBJECT_KEYS) {
      throw badRequest(
        `${currentPath} object must contain at most ${PROFILE_SCHEMA_MAX_OBJECT_KEYS} keys`
      );
    }
    entries.forEach(([key, child]) => {
      const childContext =
        context === 'mappingVersion' && key === 'rules'
          ? 'rules'
          : context === 'rule' && key === 'transforms'
            ? 'transforms'
            : context === 'transform' &&
                key === 'parameters' &&
                ['value_map', 'conditional'].includes(String(Reflect.get(item, 'operation')))
              ? 'valueMapParameters'
              : context === 'valueMapParameters' && (key === 'entries' || key === 'condition')
                ? 'valueMapEntries'
                : undefined;
      visit(child, `${currentPath}.${key}`, depth + 1, childContext);
    });
  };

  visit(value, path, 0, allowMappingTables ? 'mappingVersion' : undefined);
  const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  if (bytes > PROFILE_SCHEMA_MAX_JSON_BYTES) {
    throw badRequest(`${path} JSON must be at most ${PROFILE_SCHEMA_MAX_JSON_BYTES} bytes`);
  }
}

function assertFieldMappingVersionRequestSafe(input: CreateFieldMappingVersionRequest): void {
  assertProfileSchemaBudget(
    { ...input, rules: input.rules.map(canonicalMappingRule) },
    'fieldMappingVersion',
    true
  );
  assertNoSensitiveMetadata(input, 'fieldMappingVersion');
  if (input.rules.length > POLICY_VERSION_MAX_RULES) {
    throw badRequest(`rules must contain at most ${POLICY_VERSION_MAX_RULES} items`);
  }
  const ruleKeys = new Set<string>();
  input.rules.forEach((rule, index) => {
    assertFieldMappingRuleSafe(rule, `rules[${index}]`);
    if (ruleKeys.has(rule.ruleKey)) {
      throw badRequest(`rules[${index}].ruleKey must be unique`);
    }
    ruleKeys.add(rule.ruleKey);
  });
  // A persistent identifier's target is written by that step alone, across the rules of the set as
  // well: another rule writing it would put a second value there, which goes out when the
  // identifier is suppressed, or stands next to it.
  const key = (target: Record<string, unknown> | undefined) =>
    `${String(target?.namespace)}\u0000${target ? mappingReferencePath(target) : ''}`;
  const writers = new Map<string, number>();
  input.rules.forEach((rule) => {
    const target = ruleTarget(rule);
    if (target && ruleOutput(rule)) writers.set(key(target), (writers.get(key(target)) ?? 0) + 1);
  });
  input.rules.forEach((rule, ruleIndex) => {
    rule.transforms?.forEach((transform, index) => {
      if (
        transform.operation === 'persistent_identifier' &&
        (writers.get(key(ruleTarget(rule))) ?? 0) > 1
      ) {
        throw badRequest(
          `rules[${ruleIndex}].transforms[${index}] output is also written by another edge or step of the set`
        );
      }
    });
  });
  // Explicit conflict policies preserve ordered writers across separate rule outputs.
  const targetOwners = new Map<string, number>();
  for (const [index, rule] of input.rules.entries()) {
    const targetRef = ruleTarget(rule);
    const refs = targetRef && ruleOutput(rule) ? [targetRef] : [];
    for (const ref of refs) {
      const target = key(ref);
      const owner = targetOwners.get(target);
      if (
        owner !== undefined &&
        owner !== index &&
        !input.rules.some((candidate) =>
          candidate.conflictRules?.some((conflict) => key(conflict.targetRef) === target)
        )
      ) {
        throw new IdentityMappingControlPlaneError(
          'Several rules write one target',
          400,
          'duplicate_target'
        );
      }
      targetOwners.set(target, index);
    }
  }
}

function assertFieldMappingRuleSafe(rule: FieldMappingVersionRuleInput, path: string): void {
  try {
    assertMappingGraphContract(rule, path);
  } catch (error) {
    if (error instanceof MappingGraphContractError) {
      if (error.reason === 'identifier_post_transform_not_allowed') {
        throw new IdentityMappingControlPlaneError(error.message, 400, error.reason);
      }
      throw badRequest(error.message);
    }
    throw error;
  }
  const outputTarget = ruleTarget(rule);
  if (outputTarget) {
    assertNonEmptyRecord(outputTarget, `${path}.targetRef`);
    const namespace = readStringValue(outputTarget.namespace) ?? 'unknown';
    if (
      [outputTarget.path, outputTarget.fieldKey, outputTarget.nodeId].some(
        (name) =>
          typeof name === 'string' && isProtectedIdentityMappingDestinationClaim(namespace, name)
      )
    ) {
      throw badRequest(`${path}.targetRef targets a claim reserved by the protocol envelope`);
    }
  }
  if (outputTarget?.namespace === 'saml.nameid') {
    const output = ruleOutput(rule);
    const plainCopy = output && 'edgeIndex' in output && (rule.transforms?.length ?? 0) === 0;
    const identifier =
      output &&
      'stepIndex' in output &&
      rule.transforms?.length === 1 &&
      rule.transforms[output.stepIndex]?.operation === 'persistent_identifier' &&
      rule.transforms[output.stepIndex]?.parameters?.format === 'plain';
    if (!plainCopy && !identifier) {
      throw badRequest(
        `${path}: saml.nameid requires a plain copy or a plain persistent identifier`
      );
    }
  }
  validatePolicySymbol(rule.ruleKey, `${path}.ruleKey`);
  validatePolicySymbol(rule.ruleKind, `${path}.ruleKind`);
  validatePolicySymbol(rule.action, `${path}.action`);

  assertArrayLimit(rule.edges, POLICY_RULE_MAX_EDGES, `${path}.edges`);
  assertArrayLimit(rule.transforms, POLICY_RULE_MAX_TRANSFORMS, `${path}.transforms`);
  assertArrayLimit(
    rule.validationRules,
    POLICY_RULE_MAX_VALIDATION_RULES,
    `${path}.validationRules`
  );
  assertArrayLimit(rule.releaseRules, POLICY_RULE_MAX_RELEASE_RULES, `${path}.releaseRules`);
  assertArrayLimit(rule.conflictRules, POLICY_RULE_MAX_CONFLICT_RULES, `${path}.conflictRules`);

  rule.edges?.forEach((edge, index) => {
    assertNonEmptyRecord(edge.sourceRef, `${path}.edges[${index}].sourceRef`);
    assertNonEmptyRecord(edge.targetRef, `${path}.edges[${index}].targetRef`);
    // The runtime reads a reference's claim name from path, else fieldKey, else nodeId (and a
    // missing namespace as 'unknown'): every spelling is checked, so none registers a reserved
    // claim that the runtime would then have to refuse.
    const targetNamespace = readStringValue(edge.targetRef.namespace) ?? 'unknown';
    const targetNames = [
      edge.targetRef.path,
      edge.targetRef.fieldKey,
      edge.targetRef.nodeId,
    ].flatMap((name) => readStringValue(name) ?? []);
    if (
      targetNames.some((name) => isProtectedIdentityMappingDestinationClaim(targetNamespace, name))
    ) {
      throw badRequest(
        `${path}.edges[${index}].targetRef targets a claim reserved by the protocol envelope`
      );
    }
    if (edge.edgeKind !== undefined) {
      validatePolicySymbol(edge.edgeKind, `${path}.edges[${index}].edgeKind`);
    }
  });

  rule.transforms?.forEach((transform, index) => {
    validatePolicySymbol(transform.operation, `${path}.transforms[${index}].operation`);
    if (!SUPPORTED_POLICY_TRANSFORM_OPERATIONS.has(transform.operation)) {
      throw badRequest(`${path}.transforms[${index}].operation is not supported`);
    }
    if (transform.operation !== 'persistent_identifier' && transform.targetRef !== undefined) {
      throw badRequest(`${path}.transforms[${index}].targetRef is only for persistent_identifier`);
    }
    if (transform.operation === 'persistent_identifier') {
      // Takes no input edge: it is made from the account's ID or an identifier source, which the
      // runtime reads. It says itself where its value goes, and its settings are checked as the
      // runtime checks them, so a set that could never make an identifier is not saved.
      if (transformInputs(transform).length > 0) {
        throw badRequest(`${path}.transforms[${index}] takes no input edge`);
      }
      const target = ruleTarget(rule);
      if (!target || typeof target !== 'object' || Array.isArray(target)) {
        throw badRequest(`${path}.transforms[${index}].targetRef is required`);
      }
      assertNonEmptyRecord(target, `${path}.transforms[${index}].targetRef`);
      const targetNamespace = readStringValue(target.namespace) ?? 'unknown';
      const targetNames = [target.path, target.fieldKey, target.nodeId].flatMap(
        (name) => readStringValue(name) ?? []
      );
      if (
        targetNames.some((name) =>
          isProtectedIdentityMappingDestinationClaim(targetNamespace, name)
        )
      ) {
        throw badRequest(
          `${path}.transforms[${index}].targetRef targets a claim reserved by the protocol envelope`
        );
      }
      const checked = validateTransformStep({
        id: `${path}.transforms[${index}]`,
        operation: 'persistent_identifier',
        inputEdgeIds: [],
        parameters: transform.parameters ?? undefined,
        outputTargetRef: { side: 'destination', namespace: 'check', path: 'check' },
      });
      if (
        checked.reasons.length > 0 ||
        persistentIdentifierSettingsProblem(transform.parameters ?? undefined) !== null
      ) {
        throw badRequest(`${path}.transforms[${index}].parameters are not valid`);
      }
      const namespace = typeof target.namespace === 'string' ? target.namespace : '';
      const parameters = transform.parameters ?? {};
      // The output must say it is a destination: without a side the runtime reads a source.
      if (target.side !== 'destination') {
        throw badRequest(`${path}.transforms[${index}] output must be a destination field`);
      }
      const oidc = namespace.startsWith('oidc.');
      const saml = namespace.startsWith('saml.');
      if (
        (!oidc && !saml) ||
        (oidc &&
          (parameters.format !== 'plain' ||
            parameters.audience === 'sp_entity_id' ||
            // SimpleSAMLphp's identifiers are SAML ones (made with the IdP's entity ID).
            String(parameters.algorithm).startsWith('simplesamlphp_'))) ||
        (saml && parameters.audience === 'sector') ||
        // The NameID is the identifier itself, framed by the assertion.
        (namespace === 'saml.nameid' && parameters.format !== 'plain')
      ) {
        throw badRequest(
          `${path}.transforms[${index}].parameters do not fit where the identifier goes`
        );
      }
    }
  });

  rule.validationRules?.forEach((validationRule, index) => {
    assertNonEmptyRecord(validationRule.targetRef, `${path}.validationRules[${index}].targetRef`);
    validatePolicySymbol(
      validationRule.validationKind,
      `${path}.validationRules[${index}].validationKind`
    );
    if (validationRule.severity !== undefined) {
      validatePolicySymbol(validationRule.severity, `${path}.validationRules[${index}].severity`);
    }
  });

  rule.releaseRules?.forEach((releaseRule, index) => {
    validatePolicySymbol(
      releaseRule.destinationType,
      `${path}.releaseRules[${index}].destinationType`
    );
    assertNonEmptyRecord(releaseRule.sourceRef, `${path}.releaseRules[${index}].sourceRef`);
    validatePolicySymbol(releaseRule.releaseAction, `${path}.releaseRules[${index}].releaseAction`);
    if (releaseRule.legalBasis !== undefined) {
      validatePolicySymbol(releaseRule.legalBasis, `${path}.releaseRules[${index}].legalBasis`);
    }
    if (releaseRule.purpose !== undefined) {
      validatePolicySymbol(releaseRule.purpose, `${path}.releaseRules[${index}].purpose`);
    }
  });

  rule.conflictRules?.forEach((conflictRule, index) => {
    assertNonEmptyRecord(conflictRule.targetRef, `${path}.conflictRules[${index}].targetRef`);
    validatePolicySymbol(
      conflictRule.conflictStrategy,
      `${path}.conflictRules[${index}].conflictStrategy`
    );
  });
}

function assertArrayLimit(value: unknown[] | undefined, limit: number, path: string): void {
  if (value !== undefined && value.length > limit) {
    throw badRequest(`${path} must contain at most ${limit} items`);
  }
}

function assertNonEmptyRecord(value: unknown, path: string): void {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw badRequest(`${path} must be a non-empty object`);
  }
}

function validatePolicySymbol(value: unknown, path: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw badRequest(`${path} is required`);
  }
  if (value.length > POLICY_SYMBOL_MAX_CHARS || !POLICY_SYMBOL_PATTERN.test(value)) {
    throw badRequest(`${path} must be a stable symbolic identifier`);
  }
}

function assertNoDestinationProfileRawValues(value: unknown, path: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoDestinationProfileRawValues(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, '');
    if (
      normalized === 'samplevalues' ||
      normalized === 'rawvalues' ||
      normalized === 'rawclaims' ||
      normalized === 'rawrows' ||
      normalized === 'rawcsv'
    ) {
      throw badRequest(`${path}.${key} is not allowed in destination profile schema`);
    }
    assertNoDestinationProfileRawValues(item, `${path}.${key}`);
  }
}

function assertNoReviewPayloadRawIdentifiers(value: unknown, path: string): void {
  assertNoSensitiveMetadata(value, path);
  if (value === undefined || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoReviewPayloadRawIdentifiers(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, '');
    if (
      normalized === 'email' ||
      normalized === 'mail' ||
      normalized === 'nameid' ||
      normalized === 'phone' ||
      normalized === 'phonenumber' ||
      normalized === 'sub' ||
      normalized === 'uid' ||
      normalized === 'userid'
    ) {
      throw badRequest(`${path}.${key} is not allowed in identity mapping review payloads`);
    }
    assertNoReviewPayloadRawIdentifiers(item, `${path}.${key}`);
  }
}

function resolveSchemaReadinessGateState(
  item: SchemaReadinessInventoryDefinition,
  schemaPresent: boolean | null
): SchemaReadinessGateState {
  if (item.status === 'reserved_planned' || item.status === 'adapter_deferred') {
    return 'deferred';
  }
  if (schemaPresent === false) {
    return 'blocked';
  }
  if (
    item.status === 'schema_added' ||
    item.status === 'existing_to_migrate' ||
    item.status === 'breaking_planned'
  ) {
    return item.requiredForTier2Gate ? 'blocked' : 'attention';
  }
  return 'pass';
}

export function createId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function parseOptionalInteger(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) {
    return undefined;
  }
  const parsed = Number.parseInt(normalized, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function clampListLimit(value: number | undefined, defaultValue: number, maxValue: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return defaultValue;
  }
  return Math.max(1, Math.min(Math.trunc(value), maxValue));
}

function parseJsonObject(
  value: string,
  fallback: Record<string, unknown>
): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseReviewTaskPayload(value: string): Record<string, unknown> {
  const payload = parseJsonObject(value, {});
  assertNoReviewPayloadRawIdentifiers(payload, 'payload');
  return payload;
}

function parseProvisioningAssignmentCondition(value: string): ProvisioningAssignmentCondition {
  try {
    const parsed = JSON.parse(value);
    if (!isRecord(parsed)) {
      throw badRequest('provisioning assignment rule condition must be an object');
    }
    return parsed;
  } catch (error) {
    if (error instanceof IdentityMappingControlPlaneError) {
      throw error;
    }
    throw badRequest('provisioning assignment rule condition is invalid JSON');
  }
}

function parseJsonArray(value: string | null): string[] {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return Array.from(
    new Set(
      value
        .map(String)
        .map((item) => item.trim())
        .filter(Boolean)
    )
  );
}

function parseJsonUnknownArray(value: string | null): unknown[] {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed;
    }
    if (isRecord(parsed) && Array.isArray(parsed.values)) {
      return parsed.values;
    }
    return [];
  } catch {
    return [];
  }
}

function parseCatalogAliases(value: string | null): Array<{ namespace: string; path: string }> {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.flatMap((item) => {
      if (!isRecord(item) || typeof item.namespace !== 'string' || typeof item.path !== 'string') {
        return [];
      }
      return [{ namespace: item.namespace, path: item.path }];
    });
  } catch {
    return [];
  }
}

function profileIdsFromFieldMappingRefs(...values: Array<string | null>): string[] {
  const ids: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const parsed = parseJsonObject(value, {});
    const profileId = parsed.profileId;
    if (typeof profileId === 'string' && profileId.length > 0 && !ids.includes(profileId)) {
      ids.push(profileId);
    }
  }
  return ids;
}

function assertSafeMaterialRef(materialRef: string): void {
  const normalized = materialRef.trim().toLowerCase();
  if (!normalized.includes('://') && !normalized.startsWith('wrangler-secret:')) {
    throw badRequest('materialRef must be an external reference, not inline key material');
  }
  if (
    /-----begin [^-]+key-----/i.test(materialRef) ||
    /-----begin certificate-----/i.test(materialRef) ||
    normalized.includes('private_key=') ||
    normalized.includes('client_secret=') ||
    normalized.includes('password=') ||
    normalized.includes('token=')
  ) {
    throw badRequest('materialRef must not contain inline key material or secrets');
  }
}

function assertSafeMaterialBackend(backendType: string): void {
  const normalized = backendType.trim().toLowerCase().replace(/[_-]/g, '');
  if (normalized === 'inline' || normalized === 'localfile' || normalized === 'plaintext') {
    throw badRequest('backendType must reference an external key material backend');
  }
}

export async function hashStableJson(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(stableJson(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export function stableJson(value: unknown): string {
  return JSON.stringify(sortForStableJson(value));
}

function sortForStableJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortForStableJson);
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.keys(value)
    .sort()
    .reduce<Record<string, unknown>>((sorted, key) => {
      const item = value[key];
      if (item !== undefined) {
        sorted[key] = sortForStableJson(item);
      }
      return sorted;
    }, {});
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function badRequest(message: string): IdentityMappingControlPlaneError {
  return new IdentityMappingControlPlaneError(message, 400, 'invalid_request');
}

export function notFound(message: string): IdentityMappingControlPlaneError {
  return new IdentityMappingControlPlaneError(message, 404, 'not_found');
}

export function forbidden(message: string): IdentityMappingControlPlaneError {
  return new IdentityMappingControlPlaneError(message, 403, 'forbidden');
}

export function conflict(message: string): IdentityMappingControlPlaneError {
  return new IdentityMappingControlPlaneError(message, 409, 'conflict');
}

/** The shared membership writer's refusal (RoleTierBelowWildcardError), however it is thrown. */
function isRoleTierBelowWildcardError(error: unknown): boolean {
  return (
    error instanceof RoleTierBelowWildcardError ||
    (error instanceof Error && error.message === ROLE_TIER_BELOW_WILDCARD)
  );
}

/** 409, as the groups API answers it: the group hands out a role below its wildcard tier. */
function roleTierBelowWildcard(): IdentityMappingControlPlaneError {
  return new IdentityMappingControlPlaneError(
    'The group (or a group above it) carries a role whose grant_tier is below what its wildcard permissions need: no member can be added',
    409,
    ROLE_TIER_BELOW_WILDCARD
  );
}

/** Refuses the change when the reference check found a reason to (see the reference guard). */
export function refuseIfInUse(conflicted: MappingSetConflict | null): void {
  if (conflicted) {
    throw new IdentityMappingControlPlaneError(
      conflicted.message,
      409,
      'conflict',
      conflicted.extra
    );
  }
}
