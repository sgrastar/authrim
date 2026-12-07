import {
  enumerateLegalRows,
  type Constraint,
  type DimValues,
  type Row,
} from '../fixtures/covering-array';

/**
 * Case tables of the end-user authorization matrix: RBAC (direct and group roles), ABAC (the
 * tenant's rules), ReBAC (relationship tuples) and their order of evaluation, observed through
 * the Check API and the claims of an ID token / access token.
 *
 * Matrix A is a full 3-wise array (every legal value triple of any three dimensions); B, C and D
 * run every legal combination. The expected results are written independently from production
 * code in oracles.ts.
 */

export type MatrixId = 'A' | 'B' | 'C' | 'D';

export interface MatrixSpec {
  id: MatrixId;
  title: string;
  dimensionOrder: string[];
  values: DimValues;
  constraints: Constraint[];
  /** `three-wise`: every legal triple of dimensions; `exhaustive`: every legal row */
  strength: 'three-wise' | 'exhaustive';
}

const str = (row: Row, key: string) => String(row[key]);

// ---------------------------------------------------------------------------
// A: RBAC grants (direct / group / ancestor group) -> Check API + ID/access token claims
// ---------------------------------------------------------------------------

export const A_VALUES: DimValues = {
  source: ['none', 'direct', 'group', 'ancestor', 'direct+group'],
  scope: ['global', 'tenant', 'group_match', 'group_other', 'resource_match', 'resource_other'],
  perm: ['exact', 'resource_wildcard', 'all_wildcard', 'other_action', 'other_resource'],
  level: ['type', 'id'],
  state: [
    'active',
    'assignment_expired',
    'membership_expired',
    'membership_pending',
    'group_suspended',
  ],
};

const GROUP_SOURCES = ['group', 'ancestor', 'direct+group'];

export const A_CONSTRAINTS: Constraint[] = [
  // Without a grant there is nothing to scope or to age.
  (row) => str(row, 'source') !== 'none' || (row.scope === 'global' && row.state === 'active'),
  // Membership and group lifecycle only exist for grants that come through a group.
  (row) =>
    !['membership_expired', 'membership_pending', 'group_suspended'].includes(str(row, 'state')) ||
    GROUP_SOURCES.includes(str(row, 'source')),
];

// ---------------------------------------------------------------------------
// B: ABAC rules x RBAC
// ---------------------------------------------------------------------------

export const B_VALUES: DimValues = {
  abac: ['on', 'off'],
  rbac: ['grant', 'none'],
  rules: ['none', 'allow', 'deny', 'allow+deny'],
  condition: ['in_group', 'not_in_group'],
  membership: ['member', 'non_member', 'expired'],
  target: ['matching', 'other_action'],
  contract: ['server', 'self'],
};

export const B_CONSTRAINTS: Constraint[] = [
  // No rule: the condition and target dimensions carry no meaning.
  (row) => row.rules !== 'none' || (row.condition === 'in_group' && row.target === 'matching'),
];

// ---------------------------------------------------------------------------
// C: ReBAC alone
// ---------------------------------------------------------------------------

export const C_VALUES: DimValues = {
  flag: ['on', 'off'],
  tuple: ['none', 'direct', 'userset', 'userset_ancestor', 'parent_chain'],
  membership: ['active', 'expired', 'non_member'],
  definition: ['none', 'union_parent'],
  contract: ['server', 'self'],
};

export const C_CONSTRAINTS: Constraint[] = [
  // The membership only matters for a userset tuple.
  (row) =>
    ['userset', 'userset_ancestor'].includes(str(row, 'tuple')) || row.membership === 'active',
  // The parent edge is only followed through a relation definition, and that is all it is for.
  (row) => (row.tuple === 'parent_chain') === (row.definition === 'union_parent'),
];

// ---------------------------------------------------------------------------
// D: cross-model order: ID-level grant -> RBAC -> ReBAC -> ABAC
// ---------------------------------------------------------------------------

export const D_VALUES: DimValues = {
  idgrant: ['none', 'allow'],
  rbac: ['none', 'grant', 'expired'],
  rebacFlag: ['on', 'off'],
  tuple: ['none', 'direct', 'userset_member', 'userset_nonmember'],
  abacFlag: ['on', 'off'],
  rules: ['none', 'allow', 'deny', 'allow+deny'],
  contract: ['server', 'self'],
};

export const D_CONSTRAINTS: Constraint[] = [
  // Rules only exist while the tenant evaluates them.
  (row) => row.abacFlag === 'on' || row.rules === 'none',
];

export const MATRICES: MatrixSpec[] = [
  {
    id: 'A',
    title: 'RBAC grants x scope x permission x lifecycle',
    dimensionOrder: ['source', 'scope', 'perm', 'level', 'state'],
    values: A_VALUES,
    constraints: A_CONSTRAINTS,
    strength: 'three-wise',
  },
  {
    id: 'B',
    title: 'ABAC rules x RBAC',
    dimensionOrder: ['abac', 'rbac', 'rules', 'condition', 'membership', 'target', 'contract'],
    values: B_VALUES,
    constraints: B_CONSTRAINTS,
    strength: 'exhaustive',
  },
  {
    id: 'C',
    title: 'ReBAC tuples x membership x definition',
    dimensionOrder: ['flag', 'tuple', 'membership', 'definition', 'contract'],
    values: C_VALUES,
    constraints: C_CONSTRAINTS,
    strength: 'exhaustive',
  },
  {
    id: 'D',
    title: 'RBAC x ReBAC x ABAC x ID-level, order of evaluation',
    dimensionOrder: ['idgrant', 'rbac', 'rebacFlag', 'tuple', 'abacFlag', 'rules', 'contract'],
    values: D_VALUES,
    constraints: D_CONSTRAINTS,
    strength: 'exhaustive',
  },
];

export function matrixSpec(id: MatrixId): MatrixSpec {
  const spec = MATRICES.find((candidate) => candidate.id === id);
  if (!spec) throw new Error(`unknown matrix ${id}`);
  return spec;
}

export function rawSize(spec: MatrixSpec): number {
  return spec.dimensionOrder.reduce((product, key) => product * spec.values[key].length, 1);
}

export function legalRows(spec: MatrixSpec): Row[] {
  return enumerateLegalRows({
    dimensionOrder: spec.dimensionOrder,
    values: spec.values,
    constraints: spec.constraints,
  });
}

function tripleKeysOf(spec: MatrixSpec, row: Row): string[] {
  const keys: string[] = [];
  const order = spec.dimensionOrder;
  for (let a = 0; a < order.length - 2; a += 1) {
    for (let b = a + 1; b < order.length - 1; b += 1) {
      for (let c = b + 1; c < order.length; c += 1) {
        keys.push(
          `${order[a]}=${row[order[a]]}|${order[b]}=${row[order[b]]}|${order[c]}=${row[order[c]]}`
        );
      }
    }
  }
  return keys;
}

export function requiredTriples(spec: MatrixSpec): Set<string> {
  const required = new Set<string>();
  for (const row of legalRows(spec)) for (const key of tripleKeysOf(spec, row)) required.add(key);
  return required;
}

export function coveredTriples(spec: MatrixSpec, rows: Row[]): Set<string> {
  const covered = new Set<string>();
  for (const row of rows) for (const key of tripleKeysOf(spec, row)) covered.add(key);
  return covered;
}

/** Deterministic greedy cover of every legal triple (ties broken by canonical row key). */
function threeWiseRows(spec: MatrixSpec): Row[] {
  const candidates = legalRows(spec).map((row) => ({
    row,
    key: spec.dimensionOrder.map((name) => `${name}=${row[name]}`).join('|'),
    triples: tripleKeysOf(spec, row),
  }));
  const uncovered = requiredTriples(spec);
  const selected: Row[] = [];
  while (uncovered.size > 0) {
    let best: (typeof candidates)[number] | null = null;
    let bestScore = -1;
    for (const candidate of candidates) {
      const score = candidate.triples.filter((key) => uncovered.has(key)).length;
      if (score > bestScore || (score === bestScore && best !== null && candidate.key < best.key)) {
        best = candidate;
        bestScore = score;
      }
    }
    if (!best || bestScore <= 0) break;
    for (const key of best.triples) uncovered.delete(key);
    selected.push(best.row);
  }
  return selected;
}

export interface MatrixCase {
  id: string;
  matrix: MatrixId;
  row: Row;
}

export function casesOf(spec: MatrixSpec): MatrixCase[] {
  const rows = spec.strength === 'exhaustive' ? legalRows(spec) : threeWiseRows(spec);
  return rows.map((row, index) => ({
    id: `EUA-${spec.id}-${String(index + 1).padStart(3, '0')}`,
    matrix: spec.id,
    row,
  }));
}
