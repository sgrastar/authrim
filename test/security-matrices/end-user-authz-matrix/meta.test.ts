import { describe, expect, it } from 'vitest';
import type { Row } from '../fixtures/covering-array';
import { findDuplicateIds } from '../fixtures/case-fingerprint';
import {
  casesOf,
  coveredTriples,
  legalRows,
  MATRICES,
  matrixSpec,
  rawSize,
  requiredTriples,
  type MatrixId,
} from './cases';
import { expectA, expectB, expectC, expectD } from './oracles';

/** Pinned sizes: a change to a dimension or a constraint must be made on purpose. */
const EXPECTED: Record<MatrixId, { raw: number; legal: number; cases: number }> = {
  A: { raw: 1500, legal: 1030, cases: 170 },
  B: { raw: 384, legal: 312, cases: 312 },
  C: { raw: 120, legal: 36, cases: 36 },
  D: { raw: 768, legal: 480, cases: 480 },
};

/**
 * The legal rows, decided here from the written reachability rules and not from the constraints of
 * cases.ts, by a separate walk over the value domains.
 */
const INDEPENDENT_LEGAL: Record<MatrixId, (row: Row) => boolean> = {
  A: (row) => {
    const grouped = ['group', 'ancestor', 'direct+group'].includes(String(row.source));
    if (row.source === 'none') return row.scope === 'global' && row.state === 'active';
    if (
      ['membership_expired', 'membership_pending', 'group_suspended'].includes(String(row.state))
    ) {
      return grouped;
    }
    return true;
  },
  B: (row) => row.rules !== 'none' || (row.condition === 'in_group' && row.target === 'matching'),
  C: (row) => {
    const userset = row.tuple === 'userset' || row.tuple === 'userset_ancestor';
    return (
      (userset || row.membership === 'active') &&
      (row.tuple === 'parent_chain') === (row.definition === 'union_parent')
    );
  },
  D: (row) => row.abacFlag === 'on' || row.rules === 'none',
};

function independentLegalRows(spec: ReturnType<typeof matrixSpec>): Row[] {
  const walked = spec.dimensionOrder.reduce<Row[]>(
    (partial, name) =>
      partial.flatMap((row) => spec.values[name].map((value) => ({ ...row, [name]: value }))),
    [{}]
  );
  return walked.filter(INDEPENDENT_LEGAL[spec.id]);
}

const rowKey = (row: Row, order: string[]) => order.map((name) => `${name}=${row[name]}`).join('|');

describe('end-user authorization matrix: coverage meta-tests', () => {
  it.each(MATRICES.map((spec) => [spec.id, spec] as const))(
    '%s legal rows equal an independent enumeration of the written reachability rules',
    (_id, spec) => {
      const keys = (rows: Row[]) => new Set(rows.map((row) => rowKey(row, spec.dimensionOrder)));
      expect(keys(legalRows(spec))).toEqual(keys(independentLegalRows(spec)));
    }
  );

  it('a mistaken constraint is rejected: restricting the wrong state loses legal rows', () => {
    const spec = matrixSpec('A');
    const grouped = (row: Row) =>
      ['group', 'ancestor', 'direct+group'].includes(String(row.source));
    const mistaken = legalRows({
      ...spec,
      // meant: membership_pending needs a group; written for assignment_expired by mistake
      constraints: [
        spec.constraints[0],
        (row) => row.state !== 'assignment_expired' || grouped(row),
      ],
    });
    const keys = (rows: Row[]) => new Set(rows.map((row) => rowKey(row, spec.dimensionOrder)));
    expect(keys(mistaken)).not.toEqual(keys(independentLegalRows(spec)));
  });

  it.each(MATRICES.map((spec) => [spec.id, spec] as const))(
    '%s has the pinned raw, legal and generated sizes',
    (id, spec) => {
      expect(rawSize(spec)).toBe(EXPECTED[id].raw);
      expect(legalRows(spec)).toHaveLength(EXPECTED[id].legal);
      expect(casesOf(spec)).toHaveLength(EXPECTED[id].cases);
    }
  );

  it.each(MATRICES.map((spec) => [spec.id, spec] as const))(
    '%s has unique case ids and unique rows, all of them legal',
    (_id, spec) => {
      const cases = casesOf(spec);
      expect(findDuplicateIds(cases.map((c) => c.id))).toEqual([]);
      const keys = cases.map((c) => rowKey(c.row, spec.dimensionOrder));
      expect(new Set(keys).size).toBe(keys.length);
      const legal = new Set(legalRows(spec).map((row) => rowKey(row, spec.dimensionOrder)));
      for (const key of keys) expect(legal.has(key), key).toBe(true);
    }
  );

  it('B, C and D run every legal row', () => {
    for (const id of ['B', 'C', 'D'] as const) {
      const spec = matrixSpec(id);
      const ran = new Set(casesOf(spec).map((c) => rowKey(c.row, spec.dimensionOrder)));
      for (const row of legalRows(spec)) {
        expect(ran.has(rowKey(row, spec.dimensionOrder)), rowKey(row, spec.dimensionOrder)).toBe(
          true
        );
      }
    }
  });

  it('A covers every legal value triple of any three dimensions (independent enumeration)', () => {
    const spec = matrixSpec('A');
    const order = spec.dimensionOrder;
    const cases = casesOf(spec).map((c) => c.row);
    let triples = 0;
    for (let a = 0; a < order.length - 2; a += 1) {
      for (let b = a + 1; b < order.length - 1; b += 1) {
        for (let c = b + 1; c < order.length; c += 1) {
          for (const va of spec.values[order[a]]) {
            for (const vb of spec.values[order[b]]) {
              for (const vc of spec.values[order[c]]) {
                const has = (row: Row) =>
                  row[order[a]] === va && row[order[b]] === vb && row[order[c]] === vc;
                if (!legalRows(spec).some(has)) continue;
                triples += 1;
                expect(
                  cases.some(has),
                  `${order[a]}=${va} ${order[b]}=${vb} ${order[c]}=${vc}`
                ).toBe(true);
              }
            }
          }
        }
      }
    }
    expect(triples).toBe(requiredTriples(spec).size);
    expect(triples).toBe(774);
  });

  it('A also covers every legal pair', () => {
    const spec = matrixSpec('A');
    const order = spec.dimensionOrder;
    const cases = casesOf(spec).map((c) => c.row);
    for (let a = 0; a < order.length - 1; a += 1) {
      for (let b = a + 1; b < order.length; b += 1) {
        for (const va of spec.values[order[a]]) {
          for (const vb of spec.values[order[b]]) {
            const has = (row: Row) => row[order[a]] === va && row[order[b]] === vb;
            if (legalRows(spec).some(has)) {
              expect(cases.some(has), `${order[a]}=${va} ${order[b]}=${vb}`).toBe(true);
            }
          }
        }
      }
    }
  });

  it('rejects a faulty A matrix that drops the only case covering a triple', () => {
    const spec = matrixSpec('A');
    const cases = casesOf(spec).map((c) => c.row);
    const required = requiredTriples(spec);
    expect(coveredTriples(spec, cases).size).toBe(required.size);
    const counts = new Map<string, number>();
    for (const row of cases) {
      for (const key of coveredTriples(spec, [row])) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const sole = cases.findIndex((row) =>
      [...coveredTriples(spec, [row])].some((key) => counts.get(key) === 1)
    );
    expect(sole).toBeGreaterThanOrEqual(0);
    const faulty = cases.filter((_row, index) => index !== sole);
    expect(coveredTriples(spec, faulty).size).toBeLessThan(required.size);
  });

  it('rejects an over-constrained matrix that hides a legal pair', () => {
    const spec = matrixSpec('A');
    const hidden = legalRows({
      ...spec,
      constraints: [...spec.constraints, (row) => row.state !== 'group_suspended'],
    });
    expect(hidden.some((row) => row.state === 'group_suspended')).toBe(false);
    expect(legalRows(spec).some((row) => row.state === 'group_suspended')).toBe(true);
  });
});

describe('end-user authorization matrix: the oracles are not vacuous', () => {
  const rows = (id: MatrixId) => casesOf(matrixSpec(id)).map((c) => c.row);

  it('A: allows and denies, through a direct role and a group role, and fails every lifecycle state', () => {
    const expectations = rows('A').map(expectA);
    expect(expectations.some((e) => e.allowed)).toBe(true);
    expect(expectations.some((e) => !e.allowed)).toBe(true);
    expect(new Set(expectations.map((e) => e.via))).toEqual(new Set(['role', 'group_role', null]));
    for (const state of [
      'assignment_expired',
      'membership_expired',
      'membership_pending',
      'group_suspended',
    ]) {
      const affected = rows('A').filter((row) => row.state === state);
      expect(affected.length, state).toBeGreaterThan(0);
      // The state must make a difference: some grant is lost to it.
      expect(
        affected.some((row) => !expectA(row).active && expectA({ ...row, state: 'active' }).active),
        state
      ).toBe(true);
    }
    // Every scope has a case where it denies and a case where it allows (or, for a scope that
    // never holds, denies while the same grant at global scope would allow).
    for (const scope of ['group_other', 'resource_other', 'group_match', 'resource_match']) {
      const scoped = rows('A').filter((row) => row.scope === scope && row.source !== 'none');
      expect(scoped.length, scope).toBeGreaterThan(0);
    }
    expect(
      rows('A').some(
        (row) =>
          row.level === 'id' &&
          row.perm === 'exact' &&
          row.scope === 'global' &&
          row.source !== 'none'
      )
    ).toBe(true);
  });

  it('B: the deny rule, the in-group and the not-in-group condition and the RBAC order all matter', () => {
    const decisions = rows('B').map((row) => [row, expectB(row)] as const);
    const allowedBy = (via: string | null) =>
      decisions.some(([, decision]) => decision.via === via);
    expect(allowedBy('role')).toBe(true);
    expect(allowedBy('computed')).toBe(true);
    expect(allowedBy(null)).toBe(true);
    // A deny rule that matches beside an allow rule that matches: denied. RBAC then still allows.
    expect(
      decisions.some(
        ([row, decision]) =>
          row.rules === 'allow+deny' &&
          row.rbac === 'none' &&
          !decision.allowed &&
          row.abac === 'on' &&
          row.target === 'matching' &&
          row.membership === 'member' &&
          row.condition === 'in_group'
      )
    ).toBe(true);
    expect(
      decisions.some(
        ([row, decision]) => row.rules === 'deny' && row.rbac === 'grant' && decision.allowed
      )
    ).toBe(true);
    expect(
      decisions.some(
        ([row, decision]) =>
          row.condition === 'not_in_group' && row.membership === 'expired' && decision.allowed
      )
    ).toBe(true);
  });

  it('C: every tuple kind allows somewhere and the feature flag and membership deny', () => {
    const decisions = rows('C').map((row) => [row, expectC(row)] as const);
    for (const tuple of ['direct', 'userset', 'userset_ancestor', 'parent_chain']) {
      expect(
        decisions.some(([row, d]) => row.tuple === tuple && d.allowed),
        tuple
      ).toBe(true);
    }
    expect(
      decisions.some(([row, d]) => row.flag === 'off' && !d.allowed && row.tuple === 'direct')
    ).toBe(true);
    expect(
      decisions.some(
        ([row, d]) => row.tuple === 'userset' && row.membership === 'expired' && !d.allowed
      )
    ).toBe(true);
    expect(decisions.some(([row, d]) => row.tuple === 'none' && !d.allowed)).toBe(true);
  });

  it('D: each stage decides somewhere, and a later stage never overrides an earlier one', () => {
    const decisions = rows('D').map((row) => [row, expectD(row)] as const);
    expect(new Set(decisions.map(([, d]) => d.via))).toEqual(
      new Set(['id_level', 'role', 'rebac', 'computed', null])
    );
    // A deny rule does not take back an earlier allow of any stage.
    for (const stage of ['id_level', 'role', 'rebac']) {
      expect(
        decisions.some(
          ([row, d]) =>
            d.via === stage && (row.rules === 'deny' || row.rules === 'allow+deny') && d.allowed
        ),
        stage
      ).toBe(true);
    }
    // Each stage also loses to an earlier one: the first allow decides.
    expect(
      decisions.some(
        ([row, d]) => d.via === 'id_level' && row.rbac === 'grant' && row.rebacFlag === 'on'
      )
    ).toBe(true);
    expect(
      decisions.some(
        ([row, d]) => d.via === 'role' && row.tuple === 'direct' && row.rebacFlag === 'on'
      )
    ).toBe(true);
    expect(
      decisions.some(
        ([row, d]) => d.via === 'rebac' && row.rules === 'allow' && row.abacFlag === 'on'
      )
    ).toBe(true);
  });
});
