import type { Row } from '../fixtures/covering-array';

/**
 * Expected results, derived from the documented evaluation rules and not from production code:
 *
 * - A permission is granted by a role that holds for the checked target (global/tenant: always;
 *   group: only for a resource of that group; resource: only for that resource id) and whose
 *   assignment and (for group grants) membership and group are active.
 * - Stages run in order ID-level grant -> RBAC -> ReBAC -> tenant rules (ABAC); the first stage
 *   that allows decides, and a tenant deny rule never takes back an earlier allow.
 * - Tokens carry tenant-wide grants flat (authrim_roles / authrim_permissions) and every
 *   active grant, with its scope, in authrim_scoped_roles.
 */

export const ROLE_NAME = 'Main';

export const PERMISSION_STRINGS: Record<string, string> = {
  exact: 'documents:read',
  resource_wildcard: 'documents:*',
  all_wildcard: '*:*',
  other_action: 'documents:write',
  other_resource: 'reports:read',
};

/**
 * What a held permission covers (the grammar): a type-level string covers only the type-level
 * check, never one naming an id; `resource:*` and `*:*` cover both.
 */
function covers(perm: string, level: string): boolean {
  if (perm === 'resource_wildcard' || perm === 'all_wildcard') return true;
  return perm === 'exact' && level === 'type';
}

const TENANT_WIDE_COVERING = new Set(['exact', 'resource_wildcard', 'all_wildcard']);

const GROUP_SOURCES = new Set(['group', 'ancestor', 'direct+group']);

export interface AExpectation {
  /** The Check API result with the group and resource of the matrix in the request */
  allowed: boolean;
  via: 'role' | 'group_role' | null;
  /** The Check API result for a tenant-wide request: no resource, no group */
  tenantWideAllowed: boolean;
  /** Whether the grant is active (any scope) */
  active: boolean;
  /** Whether a tenant-wide scope (global / tenant) holds, so it is in the flat claims */
  flat: boolean;
  /** Whether the group the role is carried by (its key) must be in authrim_groups */
  carrierGroupListed: boolean | null;
  /** Whether the member group of an ancestor grant must be in authrim_groups */
  memberGroupListed: boolean | null;
}

export function expectA(row: Row): AExpectation {
  const source = String(row.source);
  const scope = String(row.scope);
  const state = String(row.state);
  const hasDirect = source === 'direct' || source === 'direct+group';
  const hasGroup = GROUP_SOURCES.has(source);
  const activeDirect = hasDirect && state !== 'assignment_expired';
  const activeGroup = hasGroup && state === 'active';
  const active = activeDirect || activeGroup;
  const coversChecked = covers(String(row.perm), String(row.level));
  const idLevel = row.level === 'id';
  const holds =
    scope === 'global' ||
    scope === 'tenant' ||
    scope === 'group_match' ||
    (scope === 'resource_match' && idLevel);
  const flat = scope === 'global' || scope === 'tenant';
  const allowed = coversChecked && holds && active;
  return {
    allowed,
    via: allowed ? (activeDirect ? 'role' : 'group_role') : null,
    tenantWideAllowed: TENANT_WIDE_COVERING.has(String(row.perm)) && flat && active,
    active,
    flat,
    carrierGroupListed: hasGroup ? state === 'active' || state === 'assignment_expired' : null,
    memberGroupListed:
      source === 'ancestor'
        ? state === 'active' || state === 'assignment_expired'
          ? true
          : state === 'group_suspended'
            ? null
            : false
        : null,
  };
}

export interface Decision {
  allowed: boolean;
  via: 'id_level' | 'role' | 'group_role' | 'rebac' | 'computed' | null;
}

export function expectB(row: Row): Decision {
  if (row.rbac === 'grant') return { allowed: true, via: 'role' };
  const rules = String(row.rules);
  if (row.abac !== 'on' || rules === 'none' || row.target !== 'matching') {
    return { allowed: false, via: null };
  }
  const member = row.membership === 'member';
  const matches = row.condition === 'in_group' ? member : !member;
  if (!matches) return { allowed: false, via: null };
  if (rules === 'allow') return { allowed: true, via: 'computed' };
  // The matrices give the deny rule the higher priority, so a matching deny wins over a matching
  // allow (the edge tests reverse the priorities); a deny alone grants nothing.
  return { allowed: false, via: null };
}

export function expectC(row: Row): Decision {
  if (row.flag !== 'on') return { allowed: false, via: null };
  const tuple = String(row.tuple);
  const viaUserset =
    (tuple === 'userset' || tuple === 'userset_ancestor') && row.membership === 'active';
  const allowed = tuple === 'direct' || tuple === 'parent_chain' || viaUserset;
  return { allowed, via: allowed ? 'rebac' : null };
}

export function expectD(row: Row): Decision {
  if (row.idgrant === 'allow') return { allowed: true, via: 'id_level' };
  if (row.rbac === 'grant') return { allowed: true, via: 'role' };
  if (row.rebacFlag === 'on' && (row.tuple === 'direct' || row.tuple === 'userset_member')) {
    return { allowed: true, via: 'rebac' };
  }
  const rules = String(row.rules);
  if (row.abacFlag === 'on' && rules === 'allow') return { allowed: true, via: 'computed' };
  return { allowed: false, via: null };
}
