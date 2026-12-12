/**
 * The check the Mapping Set operations make before they remove or switch off something that other
 * settings name (a default, an app, a credential profile): the shared reference search
 * (`findMappingSetReferences`) wired to this request's databases, and the refusal it produces.
 *
 * The refusal is a 409 `conflict` carrying `references`, with the count and the first few
 * references. What
 * of another tenant's references the caller sees is decided here, once: only a caller with global
 * authority is given their tenant and app IDs; the others are given how many.
 */
import type { Context } from 'hono';
import {
  parseStoredAuthoringGraph,
  parseStoredJsonArray,
  type StoredCompiledMappingSnapshot,
  type StoredFieldMappingActivation,
  type StoredMappingPolicies,
} from '@authrim/ar-lib-core/services/mapping-graph-snapshot';
import {
  createAuthContextFromHono,
  ensureDatabaseAdapter,
  findMappingSetReferences,
  findMappingVersionSwapViolation,
  getTenantIdFromContext,
  hasGlobalAdminPermission,
  normalizeDestinationProfileReference,
  mappingSetReferenceBlock,
  PLATFORM_MAPPING_TENANT_ID,
  requireDedicatedAdminDatabaseAdapter,
  resolveAuthCorePersistenceAdapterFromEnv,
  resolveMappingSetReferenceLimits,
  runtimeDestinationProfileIds,
  summarizeMappingSetReferences,
  type AdminAuthContext,
  type DatabaseAdapter,
  type Env,
  type MappingSetReference,
  type MappingSetReferencePurpose,
  type MappingSetReferenceScan,
  type MappingSetReferenceSummary,
} from '@authrim/ar-lib-core';

type AdminContext = Context<{ Bindings: Env }>;

const PARTITION = 'identity-mapping-set-references';

/** A refusal: the message, and the fields to add to the 409 body. */
export interface MappingSetConflict {
  message: string;
  extra: {
    reason: 'referenced' | 'scan_incomplete' | 'would_break_references';
    references: MappingSetReferenceSummary & { violation?: { code: string; message: string } };
  };
}

/**
 * Whether the caller may see other tenants' references in full: a global tenant scope and the
 * wildcard held through a global assignment. (`roles` and `permissions` add up what is held for
 * one tenant only, so they say nothing about other tenants.)
 */
export function canSeeOtherTenantReferences(c: AdminContext): boolean {
  const auth = (c as unknown as { get(key: string): unknown }).get('adminAuth') as
    | AdminAuthContext
    | undefined;
  return hasGlobalAdminPermission(auth, '*');
}

/** How many references each search was told to list (`identity_mapping.reference_display_limit`). */
const displayLimits = new WeakMap<MappingSetReferenceScan, number>();

/** The search, wired to this request: its Core database, tenant routing and the settings store. */
export async function scanMappingSetReferences(
  c: AdminContext,
  input: {
    setId: string;
    ownerTenantId: string;
    purpose: MappingSetReferencePurpose;
    /** For a platform set: read the other tenants' Core databases too (default yes). */
    scanOtherTenants?: boolean;
    /**
     * `none`: a read that leaves no trace (a preview): a tenant whose database cannot be routed is
     * reported as not looked at, with no notification and no repair job.
     */
    sideEffects?: 'none';
  }
): Promise<MappingSetReferenceScan> {
  const contextTenantId = getTenantIdFromContext(c);
  let contextCoreAdapter: DatabaseAdapter | null = null;
  try {
    contextCoreAdapter = createAuthContextFromHono(c, contextTenantId).coreAdapter;
  } catch {
    // Left null: the search reports the tenant's apps as not looked at.
  }
  const requestCache = new Map();
  // The platform's settings bound the search (tenants, rows, concurrency, rows listed).
  const limits = await resolveMappingSetReferenceLimits(c.env);
  const scan = await findMappingSetReferences({
    limits,
    adminAdapter: requireDedicatedAdminDatabaseAdapter(c.env, PARTITION),
    setId: input.setId,
    ownerTenantId: input.ownerTenantId,
    contextTenantId,
    contextCoreAdapter,
    resolveCoreAdapter: (tenantId) =>
      resolveAuthCorePersistenceAdapterFromEnv(c.env, PARTITION, {
        tenantId,
        requestCache,
        ...(input.sideEffects ? { sideEffects: input.sideEffects } : {}),
      }),
    listTenantIds: async (limit) => {
      if (!c.env.DB) throw new Error('database_not_configured');
      // A tenant whose deletion is complete has no database left to read. One that is being
      // deleted or only suspended still has, so it stays.
      const rows = await ensureDatabaseAdapter(c.env.DB, PARTITION).query<{ id: string }>(
        "SELECT id FROM tenants WHERE lifecycle_state <> 'deleted' ORDER BY id LIMIT ?",
        [limit]
      );
      return rows.map((row) => row.id);
    },
    scanOtherTenants: input.scanOtherTenants,
    settingsStore: c.env.SETTINGS ?? null,
    purpose: input.purpose,
  });
  displayLimits.set(scan, limits.displayLimit);
  return scan;
}

/** The search result as the caller of this request may see it. */
export function summarizeForRequest(
  c: AdminContext,
  scan: MappingSetReferenceScan
): MappingSetReferenceSummary {
  return summarizeMappingSetReferences(scan, {
    viewerTenantId: getTenantIdFromContext(c),
    includeOtherTenants: canSeeOtherTenantReferences(c),
    itemLimit: displayLimits.get(scan),
  });
}

function conflictFor(
  c: AdminContext,
  scan: MappingSetReferenceScan,
  subject: string,
  action: string
): MappingSetConflict | null {
  const block = mappingSetReferenceBlock(scan);
  if (!block) return null;
  return {
    message:
      block === 'referenced'
        ? `${subject} is in use and cannot be ${action}; remove the references first`
        : `${subject} cannot be ${action}: where it is used could not be checked everywhere`,
    extra: { reason: block, references: summarizeForRequest(c, scan) },
  };
}

/** Removing or switching off a set (or its active version): refused while anything names it. */
export async function checkMappingSetUnreferenced(
  c: AdminContext,
  input: {
    setId: string;
    ownerTenantId: string;
    action: 'deleted' | 'deactivated';
  }
): Promise<MappingSetConflict | null> {
  const scan = await scanMappingSetReferences(c, {
    setId: input.setId,
    ownerTenantId: input.ownerTenantId,
    purpose: input.action === 'deleted' ? 'delete' : 'change',
  });
  return conflictFor(c, scan, 'Mapping Set', input.action);
}

/** Deactivating a version only matters when it is the one in use. */
export async function checkMappingVersionDeactivation(
  c: AdminContext,
  input: { setId: string; ownerTenantId: string; versionId: string }
): Promise<MappingSetConflict | null> {
  const admin = requireDedicatedAdminDatabaseAdapter(c.env, PARTITION);
  const setRow = await admin.queryOne<{ activations_json: string | null }>(
    `SELECT activations_json FROM field_mapping_sets
      WHERE tenant_id = ? AND id = ? AND is_template = 0`,
    [input.ownerTenantId, input.setId]
  );
  const active = parseStoredJsonArray<StoredFieldMappingActivation>(setRow?.activations_json).some(
    (a) => a.field_mapping_version_id === input.versionId && a.lifecycle_state === 'active'
  );
  if (!active) return null;
  return checkMappingSetUnreferenced(c, {
    setId: input.setId,
    ownerTenantId: input.ownerTenantId,
    action: 'deactivated',
  });
}

/**
 * Putting another version or another activation in use (activating one while the set has an active
 * one, or rolling back): refused when something names the set and what would be in use does not
 * meet what that needs (see `findMappingVersionSwapViolation`). With nothing naming the set, or
 * nothing in use to replace, it is allowed.
 */
export async function checkMappingVersionSwap(
  c: AdminContext,
  input:
    | {
        mode: 'activate';
        setId: string;
        ownerTenantId: string;
        versionId: string;
        snapshotId: string;
        activationScope: unknown;
      }
    | { mode: 'rollback'; setId: string; ownerTenantId: string }
): Promise<MappingSetConflict | null> {
  const admin = requireDedicatedAdminDatabaseAdapter(c.env, PARTITION);
  const { setId, ownerTenantId } = input;
  const setRow = await admin.queryOne<{ activations_json: string | null }>(
    `SELECT activations_json FROM field_mapping_sets
      WHERE tenant_id = ? AND id = ? AND is_template = 0`,
    [ownerTenantId, setId]
  );
  const activations = parseStoredJsonArray<StoredFieldMappingActivation>(setRow?.activations_json);
  const inUse = activations.find((a) => a.lifecycle_state === 'active');
  // Nothing in use: whatever names the set is already failing, and this is what repairs it.
  if (!inUse) return null;

  let versionId: string;
  let activationScope: unknown;
  let snapshot: {
    catalogVersionId: string | null;
    willBeActive: boolean;
    snapshotHash: string | null;
  };
  if (input.mode === 'activate') {
    versionId = input.versionId;
    const versionRow = await admin.queryOne<{
      catalog_version_id: string | null;
      compiled_snapshots_json: string | null;
    }>(
      `SELECT catalog_version_id, compiled_snapshots_json FROM field_mapping_versions
        WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
      [ownerTenantId, setId, versionId]
    );
    const row = parseStoredJsonArray<StoredCompiledMappingSnapshot>(
      versionRow?.compiled_snapshots_json
    ).find((item) => item.id === input.snapshotId);
    // The operation answers a missing snapshot itself.
    if (!row) return null;
    // The version and snapshot already in use: nothing changes.
    if (inUse.field_mapping_version_id === versionId && row.lifecycle_state === 'active') {
      return null;
    }
    snapshot = {
      catalogVersionId: row.catalog_version_id ?? versionRow?.catalog_version_id ?? null,
      willBeActive: true,
      snapshotHash: row.snapshot_hash ?? null,
    };
    // A platform set is always written with an empty scope; a tenant's is what the caller sends.
    activationScope =
      ownerTenantId === PLATFORM_MAPPING_TENANT_ID ? undefined : (input.activationScope ?? {});
  } else {
    const previous = [...activations]
      .filter((a) => a.lifecycle_state === 'retired')
      .sort(
        (a, b) =>
          (b.active_from ?? 0) - (a.active_from ?? 0) ||
          (b.activated_at ?? 0) - (a.activated_at ?? 0)
      )[0];
    // The operation answers that there is nothing to roll back to.
    if (!previous) return null;
    versionId = previous.field_mapping_version_id;
    // A rollback re-activates the earlier activation, with the scope it had, and leaves the
    // snapshots as they are.
    activationScope =
      ownerTenantId === PLATFORM_MAPPING_TENANT_ID
        ? undefined
        : (previous.activation_scope_json ?? '{}');
    const versionRow = await admin.queryOne<{
      catalog_version_id: string | null;
      compiled_snapshots_json: string | null;
    }>(
      `SELECT catalog_version_id, compiled_snapshots_json FROM field_mapping_versions
        WHERE tenant_id = ? AND field_mapping_set_id = ? AND id = ?`,
      [ownerTenantId, setId, versionId]
    );
    const row = [
      ...parseStoredJsonArray<StoredCompiledMappingSnapshot>(versionRow?.compiled_snapshots_json),
    ].sort(
      (a, b) =>
        (b.lifecycle_state === 'active' ? 1 : 0) - (a.lifecycle_state === 'active' ? 1 : 0) ||
        (b.compiled_at ?? 0) - (a.compiled_at ?? 0)
    )[0];
    snapshot = {
      catalogVersionId: row?.catalog_version_id ?? versionRow?.catalog_version_id ?? null,
      willBeActive: row?.lifecycle_state === 'active',
      snapshotHash: row?.snapshot_hash ?? null,
    };
  }

  const scan = await scanMappingSetReferences(c, { setId, ownerTenantId, purpose: 'change' });
  if (!mappingSetReferenceBlock(scan)) return null;

  const violation = await findMappingVersionSwapViolation({
    adapter: admin,
    ownerTenantId,
    contextTenantId: getTenantIdFromContext(c),
    versionId,
    snapshot,
    activationScope,
    references: scan.references,
  });
  if (!violation) {
    // The version is fine for what was found; what could not be looked at may need more. A place
    // cut off at the row limit has references that were not checked either: every one of them has
    // to be, so that is as incomplete as a place that could not be read.
    if (scan.unscanned.length === 0 && !scan.truncated) return null;
    return {
      message:
        'The Mapping Set cannot be changed: where it is used could not be checked everywhere',
      extra: { reason: 'scan_incomplete', references: summarizeForRequest(c, scan) },
    };
  }
  return {
    message: `The Mapping Set is in use and this version would break it: ${violation.message}`,
    extra: {
      reason: 'would_break_references',
      references: { ...summarizeForRequest(c, scan), violation },
    },
  };
}

/**
 * Deleting a Destination Profile: refused while a Mapping Set that releases into it (in its active
 * version) is in use. Returns the sets the references are through, with the references.
 */
export async function checkDestinationProfileUnreferenced(
  c: AdminContext,
  input: { profileId: string; allowPlatformScope: boolean }
): Promise<MappingSetConflict | null> {
  const contextTenantId = getTenantIdFromContext(c);
  const admin = requireDedicatedAdminDatabaseAdapter(c.env, PARTITION);
  const profile = await admin.queryOne<{ tenant_id: string }>(
    `SELECT tenant_id FROM mapping_profiles
      WHERE profile_kind = 'destination'
        AND id = ? AND (tenant_id = ? OR (? = 1 AND tenant_id = ?))`,
    [input.profileId, contextTenantId, input.allowPlatformScope ? 1 : 0, PLATFORM_MAPPING_TENANT_ID]
  );
  // The operation answers a profile that is not there.
  if (!profile) return null;

  // The sets in use that release into the profile. In use means an active activation with an
  // active compiled snapshot (the version row's own state can say `published` while its activation
  // is live). What an activation releases into is what the runtime counts: the profiles its edges
  // name together with the one its scope names, so that is worked out here as the runtime does,
  // not matched in SQL. A tenant's profile is only used by that tenant's sets; the platform's by
  // any tenant's.
  const platformOwned = profile.tenant_id === PLATFORM_MAPPING_TENANT_ID;
  const setLimit = 100;
  const rowLimit = 5000;
  const rows = await admin.query<{
    tenant_id: string;
    set_id: string;
    activations_json: string | null;
    version_id: string;
    authoring_graph_json: string | null;
    compiled_snapshots_json: string | null;
  }>(
    `SELECT s.tenant_id, s.id AS set_id, s.activations_json,
            v.id AS version_id, v.authoring_graph_json, v.compiled_snapshots_json
       FROM field_mapping_sets s
       JOIN field_mapping_versions v
         ON v.tenant_id = s.tenant_id AND v.field_mapping_set_id = s.id
      WHERE s.is_template = 0
        ${platformOwned ? '' : 'AND s.tenant_id = ?'}
      ORDER BY s.tenant_id, s.id, v.id LIMIT ${rowLimit + 1}`,
    platformOwned ? [] : [profile.tenant_id]
  );
  const wanted = normalizeDestinationProfileReference(input.profileId);
  const activations = new Map<
    string,
    {
      setId: string;
      owner: string;
      scope: Record<string, unknown>;
      targetRefs: Record<string, unknown>[];
    }
  >();
  for (const row of rows.slice(0, rowLimit)) {
    const hasActiveSnapshot = parseStoredJsonArray<StoredCompiledMappingSnapshot>(
      row.compiled_snapshots_json
    ).some((snap) => snap.lifecycle_state === 'active');
    if (!hasActiveSnapshot) continue;
    const activeActivations = parseStoredJsonArray<StoredFieldMappingActivation>(
      row.activations_json
    ).filter(
      (a) => a.lifecycle_state === 'active' && a.field_mapping_version_id === row.version_id
    );
    if (activeActivations.length === 0) continue;
    const graph = parseStoredAuthoringGraph(row.authoring_graph_json);
    const targetRefs: Record<string, unknown>[] = [];
    for (const rule of graph.rules) {
      for (const edge of rule.edges ?? []) {
        if (edge.target_ref_json) targetRefs.push(parseJsonObject(edge.target_ref_json));
      }
      if (rule.target_ref_json) targetRefs.push(parseJsonObject(rule.target_ref_json));
    }
    for (const active of activeActivations) {
      const key = JSON.stringify([row.tenant_id, row.set_id, row.version_id, active.id]);
      activations.set(key, {
        setId: row.set_id,
        owner: row.tenant_id,
        scope: parseJsonObject(active.activation_scope_json),
        targetRefs,
      });
    }
  }
  const sets = [
    ...new Map(
      [...activations.values()]
        .filter((entry) =>
          runtimeDestinationProfileIds(entry.targetRefs, entry.scope).some(
            (id) => normalizeDestinationProfileReference(id) === wanted
          )
        )
        .map((entry) => [
          `${entry.owner}\u0000${entry.setId}`,
          { set_id: entry.setId, owner: entry.owner },
        ])
    ).values(),
  ];

  const references: MappingSetReference[] = [];
  const unscanned: MappingSetReferenceScan['unscanned'] = [];
  // More activations than are read in full, or more sets than are searched, could hide one that
  // uses the profile: refused as incomplete.
  let truncated = rows.length > rowLimit;
  if (truncated || sets.length > setLimit) {
    truncated = true;
    unscanned.push({ area: 'tenant_limit', reason: 'set_limit_exceeded' });
  }
  for (const set of sets.slice(0, setLimit)) {
    const scan = await scanMappingSetReferences(c, {
      setId: set.set_id,
      ownerTenantId: set.owner,
      purpose: 'change',
    });
    truncated ||= scan.truncated;
    references.push(...scan.references.map((r) => ({ ...r, viaMappingSetId: set.set_id })));
    unscanned.push(...scan.unscanned);
  }
  return conflictFor(c, { references, truncated, unscanned }, 'Destination Profile', 'deleted');
}

/**
 * Deleting a Source Profile: refused while anything reads from it. Looked at, in the profile's
 * tenant: every Mapping Set version (active, draft and retired) whose edges or release rules name
 * it, an activation whose scope names it, and the tenant's apps whose mapping selector names it.
 * The tenant's SAML providers' selectors are read too. Not looked at: upstream providers and SCIM
 * settings (their stored settings carry no Source Profile reference).
 */
export async function checkSourceProfileUnreferenced(
  c: AdminContext,
  input: { profileId: string }
): Promise<MappingSetConflict | null> {
  const tenantId = getTenantIdFromContext(c);
  const admin = requireDedicatedAdminDatabaseAdapter(c.env, PARTITION);
  const profile = await admin.queryOne<{ id: string }>(
    "SELECT id FROM mapping_profiles WHERE profile_kind = 'source' AND tenant_id = ? AND id = ?",
    [tenantId, input.profileId]
  );
  // The operation answers a profile that is not there.
  if (!profile) return null;

  // The reference as authors write it, with and without the prefix.
  const nameSet = new Set([input.profileId, `source-profile-${input.profileId}`]);
  const matchesField = (rawJson: string | null | undefined, field: string): boolean => {
    const parsed = parseJsonObject(rawJson ?? null);
    const val = parsed[field];
    return typeof val === 'string' && nameSet.has(val.trim());
  };
  const limits = await resolveMappingSetReferenceLimits(c.env);
  const limit = limits.rowLimit;
  const displayLimit = limits.displayLimit;
  const references: MappingSetReference[] = [];
  const unscanned: MappingSetReferenceScan['unscanned'] = [];
  let truncated = false;

  const candidateVersions = await admin.query<{
    set_id: string;
    version_id: string;
    state: string;
    authoring_graph_json: string | null;
    policies_json: string | null;
    activations_json: string | null;
  }>(
    `SELECT v.field_mapping_set_id AS set_id, v.id AS version_id, v.lifecycle_state AS state,
            v.authoring_graph_json, v.policies_json, s.activations_json
       FROM field_mapping_versions v
       JOIN field_mapping_sets s
         ON s.tenant_id = v.tenant_id AND s.id = v.field_mapping_set_id
      WHERE v.tenant_id = ? AND s.is_template = 0
      ORDER BY v.field_mapping_set_id, v.id`,
    [tenantId]
  );
  const versions = candidateVersions.filter((row) => {
    const graph = parseStoredAuthoringGraph(row.authoring_graph_json);
    for (const rule of graph.rules) {
      for (const edge of rule.edges ?? []) {
        if (matchesField(edge.source_ref_json, 'profileId')) return true;
      }
    }
    const policies = parseJsonObject(row.policies_json) as Partial<StoredMappingPolicies>;
    for (const rr of Array.isArray(policies.release_rules) ? policies.release_rules : []) {
      if (matchesField(rr?.source_ref_json, 'profileId')) return true;
    }
    for (const activation of parseStoredJsonArray<StoredFieldMappingActivation>(
      row.activations_json
    )) {
      if (
        activation.field_mapping_version_id === row.version_id &&
        matchesField(activation.activation_scope_json, 'sourceProfileId')
      ) {
        return true;
      }
    }
    return false;
  });
  truncated ||= versions.length > limit;
  for (const row of versions.slice(0, limit)) {
    references.push({
      kind: 'mapping_set',
      tenantId,
      viaMappingSetId: row.set_id,
      versionId: row.version_id,
      versionLifecycleState: row.state,
    });
  }

  let core: DatabaseAdapter | null = null;
  try {
    core = createAuthContextFromHono(c, tenantId).coreAdapter;
  } catch {
    core = null;
  }
  if (!core) {
    unscanned.push({ area: 'tenant_clients', tenantId, reason: 'core_database_unavailable' });
  } else {
    try {
      const clientRows = await core.query<{
        client_id: string;
        identity_mapping: string | null;
      }>(
        `SELECT client_id, identity_mapping FROM oauth_clients
          WHERE tenant_id = ? AND identity_mapping IS NOT NULL
          ORDER BY client_id`,
        [tenantId]
      );
      const matchedClients = clientRows.filter((row) =>
        matchesField(row.identity_mapping, 'sourceProfileId')
      );
      truncated ||= matchedClients.length > limit;
      for (const row of matchedClients.slice(0, limit)) {
        references.push({ kind: 'client', tenantId, clientId: row.client_id });
      }
    } catch {
      unscanned.push({ area: 'tenant_clients', tenantId, reason: 'scan_failed' });
    }
    try {
      const providerRows = await core.query<{ id: string; config_json: string | null }>(
        `SELECT id, config_json FROM external_identity_providers
          WHERE tenant_id = ? AND provider_type NOT IN ('oidc', 'oauth2') AND config_json IS NOT NULL
          ORDER BY id`,
        [tenantId]
      );
      const matchedProviders = providerRows.filter((row) => {
        const config = parseJsonObject(row.config_json);
        const mapping = config.identityMapping;
        if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return false;
        const val = (mapping as Record<string, unknown>).sourceProfileId;
        return typeof val === 'string' && nameSet.has(val.trim());
      });
      truncated ||= matchedProviders.length > limit;
      for (const row of matchedProviders.slice(0, limit)) {
        references.push({ kind: 'saml_provider', tenantId, providerId: row.id });
      }
    } catch {
      unscanned.push({ area: 'tenant_saml', tenantId, reason: 'scan_failed' });
    }
  }
  const scan: MappingSetReferenceScan = { references, truncated, unscanned };
  displayLimits.set(scan, displayLimit);
  return conflictFor(c, scan, 'Source Profile', 'deleted');
}

function parseJsonObject(json: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = json ? JSON.parse(json) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
