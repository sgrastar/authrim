/**
 * Connection-owned incoming mapping DTO. Does not call the outgoing Mapping Set facade.
 *
 * A save writes two databases: the mapping is stored and put in use in the Admin database, then
 * the provider's row in the Core database is bound to it. In that order, so a provider is never
 * bound to a mapping that is not in use. Where changes commit with their audit record (the AWS
 * runtime), each of the two commits has its own:
 *
 * 1. Admin: the activation, the record that this mapping was saved and put in use for the
 *    connection, the fence of the sign-ins (identity-mapping-audited-commit.ts), and a hold on the
 *    mapping. When it fails, what was built is removed; no provider was touched.
 * 2. Admin: the intent of the change of the provider (admin-directory-audited-mutation.ts). When it
 *    cannot be recorded, the provider is not touched and the mapping is removed.
 * 3. Core: the provider's row with the marker of that intent, or neither. When the row has changed
 *    since it was read, the mapping is removed. When it is not known whether it committed, the
 *    mapping stays, since the provider may be bound to it.
 * 4. Admin: the outcome. When it is not written, the next audited change of the tenant's Core rows
 *    writes it from the marker.
 *
 * Until 3 nothing names the mapping, so a delete of it, or a save that switches it off or puts
 * another version in use, would find no reason not to. The hold (MappingBindingHold) is that reason:
 * each of them checks it in its own batch and answers a conflict. It is let go of once it is known
 * whether the provider was bound: with the revision of the mapping moved when it was, so that a
 * change that looked for connections before then fails; with the mapping itself when it was not.
 * Everything here but the audit records is the same on every deployment.
 *
 * What a request that ends leaves:
 *
 * - before 1: rows no sign-in reads, and no hold;
 * - between 1 and 3: the mapping in use with no provider bound to it, which nothing reads; its
 *   record names the connection. The hold runs out by itself, and the mapping can then be deleted;
 * - after 3, before the hold is let go of: the provider bound to a mapping in use, as saved. The
 *   mapping cannot be changed until the hold runs out, and after that not while the provider names
 *   it. The same holds where it is not known whether 3 committed.
 *
 * The hold runs out later than 3 can still commit: 3 is not begun with less than
 * ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS of it left, and no Core transaction runs that long. What
 * is removed after a failure is only what this request made: a mapping that was saved again since
 * is left alone. The mapping the provider was bound to before is left as it was.
 */
import {
  getTenantIdFromContext,
  requireDedicatedAdminDatabaseAdapter,
  resolveAuthCorePersistenceAdapterFromEnv,
  readRequestTextWithLimit,
  bumpAuthenticationMethodsCacheRevision,
  AuditLogDeliveryError,
  createLogger,
  isResponseMarkedRetryable,
  type DatabaseAdapter,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import {
  assertInboundMappingGraph,
  defaultInboundSources,
  inboundProfileTargets,
  inboundSourceField,
  evaluateInboundMapping,
  oidcInboundSources,
  samlInboundAttributeValue,
  type InboundMappingProtocol,
} from '@authrim/ar-lib-core/services/inbound-identity-mapping';
import {
  resolveRuntimeIdentityMappingBinding,
  loadCustomClaimSchemaCatalogEntries,
} from '@authrim/ar-lib-core/services/identity-mapping-runtime-resolver';
import {
  TRANSFORM_OPERATION_SCHEMAS,
  withMappingGraph,
} from '@authrim/ar-lib-field-mapping/authoring';
import type {
  FieldCatalogBundle,
  FieldCatalogEntry,
  FieldRef,
  MappingRuleGraph,
  SourceValueEnvelope,
} from '@authrim/ar-lib-field-mapping/contract';
import {
  badRequest,
  conflict,
  notFound,
  isRecord,
  hashStableJson,
  createId,
  createRepository,
  controlPlaneErrorResponse,
  type AdminContext,
  CREATED_SET_REVISION,
  IdentityMappingControlPlaneError,
  type IdentityMappingControlPlaneRepository,
  type FieldMappingVersionRuleInput,
} from './identity-mapping-control-plane';
import {
  parseMappingSetContent,
  contentFromStoredVersion,
} from './identity-mapping-set-facade-content';
import { createReplayIdempotency } from './admin-replay-idempotency';
import { requireExternalProviderStepUp } from './external-providers';
import { recordAdminOperationAudit } from './admin-operation-audit';
import { runAuditedCoreBatch } from './admin-audited-core-batch';
import {
  ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS,
  adminDirectoryAuditCoCommitEnabled,
} from './admin-directory-audited-mutation';
import { mappingChangeCommit } from './identity-mapping-audited-commit';

declare module 'hono' {
  interface ContextVariableMap {
    connectionInboundMappingStarted?: boolean;
  }
}

const BODY_LIMIT = 128 * 1024;
const STARTED = 'connectionInboundMappingStarted';
export const inboundMappingIdempotency = createReplayIdempotency({
  partition: 'connection-inbound-mapping',
  logModule: 'INBOUND_MAPPING',
  subject: 'Incoming mapping save',
  operation: (principal) => `connection.inbound.save:${principal}`,
  tenantId: (c) => getTenantIdFromContext(c),
  requestScope: (c) => `${c.req.method} ${c.req.path}`,
  ttlMs: 15 * 60 * 1000,
  bodyLimitBytes: BODY_LIMIT,
  startedKey: STARTED,
  bindToAuthority: true,
  unknownMessage: 'Read the connection before retrying with a new key',
});

interface ProviderRow {
  id: string;
  settings: string | null;
  updated_at: number;
  enabled: number;
  legacy_mapping?: string;
}
function objectJson(text: string | null): Record<string, unknown> {
  const value: unknown = JSON.parse(text ?? '{}');
  if (!isRecord(value)) throw badRequest('Invalid stored provider configuration');
  return value;
}
async function connection(c: AdminContext) {
  const value = c.req.param('kind') ?? (c.req.routePath.includes('/inbound/op/') ? 'op' : 'idp');
  const kind: 'op' | 'idp' =
    value === 'op'
      ? 'op'
      : value === 'idp'
        ? 'idp'
        : (() => {
            throw notFound('Connection not found');
          })();
  const id = c.req.param('id');
  if (!id || id.length > 200) throw notFound('Connection not found');
  const tenantId = getTenantIdFromContext(c);
  const protocol: InboundMappingProtocol = kind === 'op' ? 'oidc' : 'saml';
  const core = await resolveAuthCorePersistenceAdapterFromEnv(c.env, 'connection-inbound-mapping', {
    tenantId,
  });
  // Select only the settings used here; credentials and customer records never enter this API.
  const row =
    kind === 'op'
      ? await core.queryOne<ProviderRow>(
          `SELECT id, provider_quirks AS settings, updated_at, enabled, attribute_mapping AS legacy_mapping
         FROM external_identity_providers WHERE tenant_id = ? AND id = ? AND protocol = 'oidc' AND provider_type = 'oidc'`,
          [tenantId, id]
        )
      : await core.queryOne<ProviderRow>(
          `SELECT id, config_json AS settings, updated_at, enabled FROM external_identity_providers
         WHERE tenant_id = ? AND id = ? AND provider_type = 'saml_idp'`,
          [tenantId, id]
        );
  if (!row) throw notFound('Connection not found');
  const settings = objectJson(row.settings);
  const configured = kind === 'op' ? settings.inboundIdentityMapping : settings.identityMapping;
  if (configured !== undefined && !isRecord(configured))
    throw badRequest('Invalid incoming mapping binding');
  const mapping = isRecord(configured) ? configured : undefined;
  const revision = await hashStableJson({ settings: row.settings, updatedAt: row.updated_at });
  const targets = inboundProfileTargets(await loadCustomClaimSchemaCatalogEntries(core, tenantId));
  return { kind, id, tenantId, protocol, core, row, settings, mapping, revision, targets };
}
type Connection = Awaited<ReturnType<typeof connection>>;
function resolution(input: Connection) {
  const setId = input.mapping?.fieldMappingSetId;
  const versionId = input.mapping?.fieldMappingVersionId;
  if (
    typeof setId !== 'string' ||
    !setId ||
    (versionId !== undefined && typeof versionId !== 'string')
  )
    throw badRequest('Invalid incoming mapping binding');
  return {
    tenantId: input.tenantId,
    protocol: input.protocol,
    role: input.protocol === 'oidc' ? 'rp' : 'sp',
    fieldMappingSetId: setId,
    fieldMappingVersionId: versionId,
    ...(input.kind === 'op'
      ? { providerId: input.id }
      : {
          partnerEntityId:
            typeof input.settings.entityId === 'string' ? input.settings.entityId : '',
        }),
  };
}
async function document(c: AdminContext, input: Connection) {
  const empty = parseMappingSetContent({ catalogVersionId: 'inbound', rules: [] });
  let storedContent = empty;
  let sources = defaultInboundSources(input.protocol);
  let editable = true;
  if (input.mapping) {
    const context = resolution(input);
    const binding = await resolveRuntimeIdentityMappingBinding(
      requireDedicatedAdminDatabaseAdapter(c.env, 'connection-inbound-read'),
      {
        ...context,
        fieldMappingSetId: context.fieldMappingSetId,
        fieldMappingVersionId: context.fieldMappingVersionId,
      }
    );
    if (!binding)
      throw new IdentityMappingControlPlaneError(
        'Configured incoming mapping is inactive or invalid',
        409,
        'inbound_mapping_invalid',
        { revision: input.revision }
      );
    if (
      input.mapping.inboundContract === 'connection-v1' &&
      binding.activationScope.inboundContract !== 'connection-v1'
    )
      throw conflict('Configured incoming mapping contract is invalid');
    const [version] = await createRepository(c).listFieldMappingVersions(
      input.tenantId,
      binding.fieldMappingSetId,
      { versionId: binding.fieldMappingVersionId }
    );
    if (!version) throw conflict('Configured incoming mapping version is missing');
    storedContent = contentFromStoredVersion(version);
    sources = binding.catalog.entries.filter((entry) => !entry.namespace.startsWith('authrim.'));
    try {
      inboundGraphs(storedContent.rules);
      if (storedContent.sourceProfileIds?.length || storedContent.compatibilityRange !== undefined)
        editable = false;
      assertInboundMappingGraph(
        input.protocol,
        binding.graphRules ?? [],
        binding.catalog,
        input.targets
      );
      if (version.releaseRules.length || version.conflictRules.length) editable = false;
    } catch {
      editable = false;
    }
  }
  return {
    revision: input.revision,
    protocol: input.protocol,
    role: input.protocol === 'oidc' ? 'rp' : 'sp',
    configured: !!input.mapping,
    editable,
    sources,
    targets: input.targets,
    content: storedContent,
    legacyMappingPresent:
      input.kind === 'op' && Object.keys(objectJson(input.row.legacy_mapping ?? '{}')).length > 0,
    providerUpdatedAt: new Date(input.row.updated_at).toISOString(),
    enabled: input.row.enabled === 1,
  };
}

function reference(value: Record<string, unknown> | undefined): FieldRef {
  if (
    !value ||
    (value.side !== 'source' && value.side !== 'destination') ||
    typeof value.namespace !== 'string' ||
    typeof value.path !== 'string' ||
    Object.keys(value).some(
      (key) => !['side', 'namespace', 'path', 'valueType', 'catalogEntryId'].includes(key)
    ) ||
    (value.valueType !== undefined && typeof value.valueType !== 'string') ||
    (value.catalogEntryId !== undefined && typeof value.catalogEntryId !== 'string')
  )
    throw badRequest('Invalid incoming field reference');
  return {
    side: value.side,
    namespace: value.namespace,
    path: value.path,
    ...(typeof value.valueType === 'string' ? { valueType: value.valueType } : {}),
    ...(typeof value.catalogEntryId === 'string' ? { catalogEntryId: value.catalogEntryId } : {}),
  };
}
export function inboundGraphs(rules: FieldMappingVersionRuleInput[]): MappingRuleGraph[] {
  return rules.map((rule) => {
    if (
      Object.keys(rule).some(
        (key) =>
          ![
            'ruleKey',
            'ruleKind',
            'action',
            'targetRef',
            'output',
            'priority',
            'scope',
            'condition',
            'metadata',
            'edges',
            'transforms',
            'validationRules',
            'releaseRules',
            'conflictRules',
          ].includes(key)
      ) ||
      (rule.priority ?? 0) !== 0 ||
      Object.keys(rule.metadata ?? {}).some((key) => key !== 'console') ||
      rule.action !== 'allow' ||
      !['direct', 'transform'].includes(rule.ruleKind) ||
      !rule.output ||
      (rule.releaseRules?.length ?? 0) ||
      (rule.conflictRules?.length ?? 0) ||
      (rule.validationRules?.length ?? 0) ||
      Object.keys(rule.scope ?? {}).length ||
      Object.keys(rule.condition ?? {}).length
    )
      throw badRequest('Incoming mappings support attribute transformation graphs only');
    const targetRef = reference(rule.targetRef);
    return {
      id: rule.ruleKey,
      targetRef,
      output: rule.output,
      edges: (rule.edges ?? []).map((edge, index) => {
        if (
          Object.keys(edge).some((key) => !['sourceRef', 'targetRef', 'edgeKind'].includes(key)) ||
          (edge.edgeKind !== undefined && edge.edgeKind !== 'direct')
        )
          throw badRequest('Incoming mappings support direct attribute edges only');
        return {
          id: `${rule.ruleKey}:edge:${index}`,
          sourceRef: reference(edge.sourceRef),
          targetRef: reference(edge.targetRef),
        };
      }),
      transforms: (rule.transforms ?? []).map((step, index) => {
        if (
          Object.keys(step).some(
            (key) => !['operation', 'inputs', 'parameters', 'targetRef'].includes(key)
          )
        )
          throw badRequest('Unsupported incoming transform fields');
        const schema = TRANSFORM_OPERATION_SCHEMAS.find(
          (item) => item.operation === step.operation
        );
        if (!schema || schema.operation === 'persistent_identifier' || step.targetRef)
          throw badRequest('Unsupported incoming transform');
        return {
          id: `${rule.ruleKey}:step:${index}`,
          operation: schema.operation,
          parameters: step.parameters,
          inputs: step.inputs ?? [],
        };
      }),
    };
  });
}
async function draft(c: AdminContext, input: Connection, preview = false) {
  let body: unknown;
  try {
    body = JSON.parse(await readRequestTextWithLimit(c.req.raw, BODY_LIMIT));
  } catch {
    throw badRequest('Invalid or oversized incoming mapping request');
  }
  if (
    !isRecord(body) ||
    Object.keys(body).some(
      (key) => !['revision', 'sources', 'rules', ...(preview ? ['sample'] : [])].includes(key)
    )
  )
    throw badRequest('Invalid incoming mapping request fields');
  if (body.revision !== input.revision) throw conflict('Connection changed; reload before saving');
  if (!Array.isArray(body.sources) || !body.sources.length || body.sources.length > 100)
    throw badRequest('Incoming source schema must contain 1–100 fields');
  const sources = body.sources.map((field): FieldCatalogEntry => {
    if (
      !isRecord(field) ||
      Object.keys(field).some((key) => !['namespace', 'path', 'cardinality'].includes(key)) ||
      typeof field.namespace !== 'string' ||
      typeof field.path !== 'string' ||
      !['single', 'multi'].includes(String(field.cardinality))
    )
      throw badRequest('Invalid incoming source schema');
    try {
      return inboundSourceField(
        input.protocol,
        field.namespace,
        field.path,
        field.cardinality === 'multi'
      );
    } catch {
      throw badRequest('Unsupported incoming source field');
    }
  });
  if (new Set(sources.map((field) => field.id)).size !== sources.length)
    throw badRequest('Duplicate incoming source field');
  const content = parseMappingSetContent({ catalogVersionId: 'inbound', rules: body.rules });
  const repository = createRepository(c);
  await repository.assertFieldMappingVersionShape(input.tenantId, {
    ...content,
    versionLabel: 'incoming',
  });
  const graphs = inboundGraphs(content.rules);
  const catalog: FieldCatalogBundle = {
    identity: { id: 'inbound', version: 'v1', contentHash: 'inbound', compatibilityRange: '*' },
    entries: [...sources, ...input.targets],
  };
  try {
    assertInboundMappingGraph(input.protocol, graphs, catalog, input.targets);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : 'Invalid incoming mapping');
  }
  return { body, sources, content, graphs, catalog, repository };
}

export async function getConnectionInboundMapping(c: AdminContext) {
  try {
    return c.json(await document(c, await connection(c)));
  } catch (error) {
    return controlPlaneErrorResponse(c, error);
  }
}

interface InboundMappingBinding {
  tenantId: string;
  id: string;
  kind: 'op' | 'idp';
  settings: Record<string, unknown>;
  previousSettings: string | null;
  updatedAt: number;
  setId: string;
  versionId: string;
}

/** Atomic compare-and-swap of this setting only; unrelated provider configuration is preserved. */
function bindingStatement(input: InboundMappingBinding): PreparedStatement {
  const now = Math.max(Date.now(), input.updatedAt + 1);
  const property = input.kind === 'op' ? 'inboundIdentityMapping' : 'identityMapping';
  const existing = input.settings[property];
  const binding = {
    ...(isRecord(existing) ? existing : {}),
    fieldMappingSetId: input.setId,
    fieldMappingVersionId: input.versionId,
    ...(input.kind === 'idp' ? { inboundContract: 'connection-v1' } : {}),
  };
  const next = JSON.stringify({ ...input.settings, [property]: binding });
  return input.kind === 'op'
    ? {
        sql: `UPDATE external_identity_providers SET provider_quirks = ?, updated_at = ?
        WHERE tenant_id = ? AND id = ? AND protocol = 'oidc' AND provider_type = 'oidc' AND updated_at = ? AND COALESCE(provider_quirks, '{}') = ?`,
        params: [
          next,
          now,
          input.tenantId,
          input.id,
          input.updatedAt,
          input.previousSettings ?? '{}',
        ],
      }
    : {
        sql: `UPDATE external_identity_providers SET config_json = ?, updated_at = ?
        WHERE tenant_id = ? AND id = ? AND provider_type = 'saml_idp' AND updated_at = ? AND config_json = ?`,
        params: [next, now, input.tenantId, input.id, input.updatedAt, input.previousSettings],
      };
}

const bindingConflict = () => conflict('Connection changed while incoming mapping was saved');

export async function bindConnectionInboundMapping(
  input: InboundMappingBinding & { core: DatabaseAdapter }
) {
  const { sql, params } = bindingStatement(input);
  const result = await input.core.execute(sql, params);
  if (result.rowsAffected !== 1) throw bindingConflict();
}

/** How long a mapping is held for its provider: as long as the Core write may take, and a margin. */
const BINDING_HOLD_MS = ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS + 60_000;

/** The hold runs out by itself, so one that cannot be let go of fails nothing. */
async function releaseHold(
  repository: IdentityMappingControlPlaneRepository,
  tenantId: string,
  setId: string,
  holderId: string
): Promise<void> {
  try {
    await repository.releaseBindingHold(tenantId, setId, holderId);
  } catch {
    createLogger()
      .module('INBOUND_MAPPING')
      .warn('The hold on an incoming mapping could not be released');
  }
}

/**
 * Takes back the mapping of a save that bound no provider, if it is still as that save left it.
 * Whether it is gone.
 */
async function removeUnboundMapping(
  c: AdminContext,
  setId: string,
  versionId: string | null,
  holderId: string
): Promise<boolean> {
  const repository = createRepository(c);
  const tenantId = getTenantIdFromContext(c);
  const commit = mappingChangeCommit(c, tenantId, {
    action: 'identity_mapping.set.deleted',
    resourceType: 'field_mapping_set',
    resourceId: setId,
    metadata: { set_id: setId, owner: 'tenant', reason: 'connection_not_changed' },
  });
  let activated = false;
  try {
    const state = await repository.findFieldMappingSetState(tenantId, setId);
    if (!state) return true;
    activated =
      versionId !== null &&
      state.active_version_id === versionId &&
      Number(state.revision ?? 0) === CREATED_SET_REVISION + 1;
    if (!activated) {
      // It was never put in use, so there is no record of a save to answer; or it has been saved
      // by someone else since, and then it is left.
      return await repository.discardUncommittedFieldMappingSet(tenantId, setId, versionId);
    }
    await repository.deleteFieldMappingSetEndingActivation(tenantId, setId, {
      expectedRevision: CREATED_SET_REVISION + 1,
      expectedActiveVersionId: versionId,
      bindingHolderId: holderId,
      commit,
    });
    return true;
  } catch (error) {
    if (activated) await releaseHold(repository, tenantId, setId, holderId);
    if (!commit) throw error;
    // Nothing is bound to it: the answer is why the save failed.
    createLogger()
      .module('INBOUND_MAPPING')
      .error('The leftovers of a failed incoming mapping save could not be removed');
    return false;
  }
}

export async function putConnectionInboundMapping(c: AdminContext) {
  let createdSet: string | undefined;
  let createdVersion: string | null = null;
  const holderId = crypto.randomUUID();
  let bound = false;
  let bindingAttempted = false;
  try {
    const input = await connection(c);
    const value = await draft(c, input);
    const refused = await requireExternalProviderStepUp(
      c,
      'update',
      input.id,
      JSON.stringify(value.body)
    );
    if (refused) return refused;
    c.set(STARTED, true);
    // Copy-on-write: even a shared/pinned existing set is never mutated by this endpoint.
    const key = crypto.randomUUID();
    const catalog = await value.repository.createCatalog(input.tenantId, {
      catalogKey: `inbound.${key}`,
      displayName: 'Incoming connection fields',
      versionLabel: 'v1',
      entries: value.catalog.entries,
    });
    const set = await value.repository.createFieldMappingSet(input.tenantId, {
      fieldMappingKey: `inbound.${key}`,
      displayName: 'Incoming connection mapping',
      ownerScopeType: 'tenant',
    });
    createdSet = set.id;
    createdVersion = createId('field_mapping_version');
    const version = await value.repository.createFieldMappingVersion(
      input.tenantId,
      set.id,
      { versionLabel: 'v1', rules: value.content.rules },
      { versionId: createdVersion, unconfirmed: true }
    );
    const snapshot = await value.repository.compileFieldMappingVersion(
      input.tenantId,
      set.id,
      version.id,
      { catalogVersionId: catalog.activeVersion.id }
    );
    const holdExpiresAt = Date.now() + BINDING_HOLD_MS;
    await value.repository.activateFieldMappingVersion(
      input.tenantId,
      set.id,
      version.id,
      {
        snapshotId: snapshot.id,
        activationScope: {
          protocol: input.protocol,
          role: input.protocol === 'oidc' ? 'rp' : 'sp',
          inboundContract: 'connection-v1',
          ...(input.kind === 'op'
            ? { providerId: input.id }
            : { partnerEntityId: input.settings.entityId }),
        },
      },
      {
        expectedActiveVersionId: null,
        expectedRevision: CREATED_SET_REVISION,
        bindingHold: { holderId, expiresAt: holdExpiresAt },
        commit: mappingChangeCommit(c, input.tenantId, {
          action: 'identity_mapping.set.saved',
          resourceType: 'field_mapping_set',
          resourceId: set.id,
          metadata: {
            set_id: set.id,
            owner: 'tenant',
            version_id: version.id,
            enabled: true,
            created: true,
            result: 'saved',
            rule_count: value.content.rules.length,
            connection_kind: input.kind,
            connection_id: input.id,
          },
        }),
      }
    );
    // Begun later, it could still be committed when the hold has run out.
    if (Date.now() + ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS > holdExpiresAt)
      throw conflict('The incoming mapping took too long to save; nothing was changed');
    bindingAttempted = true;
    const binding = {
      tenantId: input.tenantId,
      id: input.id,
      kind: input.kind,
      settings: input.settings,
      previousSettings: input.row.settings,
      updatedAt: input.row.updated_at,
      setId: set.id,
      versionId: version.id,
    };
    const metadata = { kind: input.kind, set_id: set.id, version_id: version.id };
    const audited = adminDirectoryAuditCoCommitEnabled(c.env);
    if (audited) {
      const { applied } = await runAuditedCoreBatch(c, {
        action: 'identity_mapping.inbound.saved',
        resourceId: input.id,
        core: input.core,
        statements: [{ ...bindingStatement(binding), expectedRowsAffected: 1 }],
        metadata,
      });
      if (!applied) throw bindingConflict();
    } else {
      await bindConnectionInboundMapping({ ...binding, core: input.core });
    }
    bound = true;
    await releaseHold(value.repository, input.tenantId, set.id, holderId);
    // Only the answers a router or an edge cache keeps of the sign-in methods are read by this
    // revision. A deployment without either (the AWS runtime) keeps none, and stores no revision.
    await bumpAuthenticationMethodsCacheRevision(c.env, input.tenantId);
    if (!audited)
      await recordAdminOperationAudit(c, {
        action: 'identity_mapping.inbound.saved',
        resourceType: 'connection',
        resourceId: input.id,
        metadata,
      });
    return c.json(await document(c, await connection(c)));
  } catch (error) {
    // Asked before the clean-up, which is a change that is judged as well.
    const refusedForNow = isResponseMarkedRetryable(c);
    if (
      createdSet &&
      !bound &&
      (!bindingAttempted ||
        // The intent of the binding could not be recorded, so it was not attempted.
        error instanceof AuditLogDeliveryError ||
        (error instanceof IdentityMappingControlPlaneError && error.status === 409))
    ) {
      // An uncertain database outcome retains the graph: the provider may already reference it.
      const removed = await removeUnboundMapping(c, createdSet, createdVersion, holderId);
      // Nothing of the save is left: a repeat with the same key is judged again instead of being
      // given this answer.
      if (removed && refusedForNow) c.set(STARTED, false);
    }
    return controlPlaneErrorResponse(c, error);
  }
}

export async function previewConnectionInboundMapping(c: AdminContext) {
  try {
    const input = await connection(c);
    const value = await draft(c, input, true);
    const sample = value.body.sample;
    if (!isRecord(sample)) throw badRequest('A synthetic sample object is required');
    const sources: SourceValueEnvelope[] =
      input.protocol === 'oidc'
        ? oidcInboundSources(sample, value.sources)
        : value.sources.flatMap((field) => {
            const namespace = sample[field.namespace];
            if (!isRecord(namespace) || !Object.hasOwn(namespace, field.path)) return [];
            return [
              {
                sourceRef: { side: 'source', namespace: field.namespace, path: field.path },
                value:
                  field.namespace === 'saml.attribute'
                    ? samlInboundAttributeValue(namespace[field.path])
                    : namespace[field.path],
              },
            ];
          });
    const graph = withMappingGraph({ graphRules: value.graphs, edges: [], transforms: [] });
    const result = await evaluateInboundMapping({
      env: c.env,
      tenantId: input.tenantId,
      protocol: input.protocol,
      sources,
      targets: input.targets,
      binding: {
        ...graph,
        catalog: value.catalog,
        validationRules: [],
        fieldMappingSet: { id: 'synthetic', rules: [] },
      },
    });
    return c.json(result);
  } catch (error) {
    return controlPlaneErrorResponse(
      c,
      error instanceof IdentityMappingControlPlaneError
        ? error
        : badRequest('inbound_mapping_evaluation_failed')
    );
  }
}
