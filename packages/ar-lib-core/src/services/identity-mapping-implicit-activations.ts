/**
 * The activations a tenant has that the OIDC release used to apply to an app naming no Mapping
 * Set, and no longer does (the app's own choice, the tenant's default and the platform's default
 * decide now).
 *
 * This is the condition of Statement 1 of docs/operations/identity-mapping-implicit-application.md:
 * an active activation of the tenant whose version exists, that has an active compiled snapshot (one
 * without finds no mapping), and whose scope fits an OIDC call (protocol `oidc`, role `op`; a scope
 * that names a client fits only that client, so it is counted only for a call that names it). The
 * runtime does not look for them: it is for the views that tell an admin that something stopped
 * applying (the effective-selection API and the bulk apply's impact).
 *
 * It reads the Admin database once, for one tenant, and returns IDs and names only: no scope, claim
 * or value.
 */
import type { DatabaseAdapter } from '../db/adapter';
import { activationScopeApplies } from './identity-mapping-runtime-resolver';
import {
  parseStoredJsonArray,
  type StoredCompiledMappingSnapshot,
  type StoredFieldMappingActivation,
} from './mapping-graph-snapshot';

export interface ImplicitOidcActivation {
  activationId: string;
  setId: string;
  /** The Mapping Set's display name, when it has one. */
  setName?: string;
}

export interface FindImplicitOidcActivationsInput {
  tenantId: string;
  /** The app the view is for. Without one, only an activation that names no app counts. */
  clientId?: string;
  /** At most this many are returned (default 20), most recently activated first. */
  limit?: number;
}

interface SetVersionActivationRow {
  field_mapping_set_id: string;
  display_name: string | null;
  activations_json: string;
  field_mapping_version_id: string;
  compiled_snapshots_json: string;
  catalog_version_id: string | null;
  compiled_snapshot_state: string | null;
}

const ROW_LIMIT = 200;

function parseScope(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    // A scope that is not JSON counts as having none, as the runtime reads it.
    return {};
  }
}

function versionHasActiveCompiledSnapshot(row: SetVersionActivationRow): boolean {
  const snapshots = parseStoredJsonArray<StoredCompiledMappingSnapshot>(
    row.compiled_snapshots_json
  );
  if (
    snapshots.some(
      (snap) => snap.lifecycle_state === 'active' && Boolean(snap.catalog_version_id)
    )
  ) {
    return true;
  }
  return row.compiled_snapshot_state === 'active' && Boolean(row.catalog_version_id);
}

/** Throws when the Admin database cannot be read; the caller says the check could not be made. */
export async function findImplicitOidcActivations(
  adapter: DatabaseAdapter,
  input: FindImplicitOidcActivationsInput
): Promise<ImplicitOidcActivation[]> {
  const rows = await adapter.query<SetVersionActivationRow>(
    `SELECT s.id AS field_mapping_set_id,
            s.display_name,
            s.activations_json,
            v.id AS field_mapping_version_id,
            v.compiled_snapshots_json,
            v.catalog_version_id,
            v.compiled_snapshot_state
       FROM field_mapping_sets s
       JOIN field_mapping_versions v
         ON v.tenant_id = s.tenant_id
        AND v.field_mapping_set_id = s.id
      WHERE s.tenant_id = ?
        AND s.is_template = 0`,
    [input.tenantId]
  );
  const candidates: Array<{
    activatedAt: number;
    createdAt: number;
    activationId: string;
    field_mapping_set_id: string;
    activation_scope_json: string | null;
    display_name: string | null;
  }> = [];
  for (const row of rows) {
    if (!versionHasActiveCompiledSnapshot(row)) continue;
    for (const activation of parseStoredJsonArray<StoredFieldMappingActivation>(
      row.activations_json
    )) {
      if (activation.lifecycle_state !== 'active') continue;
      if (activation.field_mapping_version_id !== row.field_mapping_version_id) continue;
      candidates.push({
        activatedAt: Number(activation.activated_at ?? 0),
        createdAt: Number(activation.created_at ?? 0),
        activationId: activation.id,
        field_mapping_set_id: row.field_mapping_set_id,
        activation_scope_json: activation.activation_scope_json,
        display_name: row.display_name,
      });
    }
  }
  candidates.sort(
    (left, right) => right.activatedAt - left.activatedAt || right.createdAt - left.createdAt
  );
  const limit = input.limit ?? 20;
  const found: ImplicitOidcActivation[] = [];
  for (const row of candidates.slice(0, ROW_LIMIT)) {
    const applies = activationScopeApplies(parseScope(row.activation_scope_json), {
      tenantId: input.tenantId,
      protocol: 'oidc',
      role: 'op',
      ...(input.clientId ? { clientId: input.clientId, partnerEntityId: input.clientId } : {}),
    });
    if (!applies) continue;
    found.push({
      activationId: row.activationId,
      setId: row.field_mapping_set_id,
      ...(row.display_name ? { setName: row.display_name } : {}),
    });
    if (found.length >= limit) break;
  }
  return found;
}
