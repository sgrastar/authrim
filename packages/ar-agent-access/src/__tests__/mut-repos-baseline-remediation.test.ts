import { describe, expect, it } from 'vitest';
import { AgentBaselineRepository } from '../core/repositories/agent-baseline-repository';
import {
  AUDIT_STATEMENT,
  auditWrite,
  batchStatements,
  fakeAdapter,
  fakeAuditWriter,
  flat,
} from './helpers/mut-repos-fakes';

function setup() {
  const db = fakeAdapter();
  const writer = fakeAuditWriter();
  return { ...db, writer, repo: new AgentBaselineRepository(db.adapter, writer) };
}

async function expectCas(
  batch: ReturnType<typeof fakeAdapter>['batch'],
  run: () => Promise<boolean>
) {
  batch.mockResolvedValueOnce([{ rowsAffected: 1, success: true }]);
  await expect(run()).resolves.toBe(true);
  batch.mockResolvedValueOnce([{ rowsAffected: 0, success: true }]);
  await expect(run()).resolves.toBe(false);
  batch.mockResolvedValueOnce([]);
  await expect(run()).resolves.toBe(false);
}

const ASSIGNMENT_GUARD = {
  from: 'agent_baseline_assignments',
  where: "record_kind = 'baseline_assignment' AND id = ? AND last_transition_id = ?",
  params: ['as-1', 'audit-1'],
};

describe('AgentBaselineRepository managed evaluation', () => {
  it.each([
    [{ minimumIntervalMs: 0 }, 1_000_000 - 60_000, 25],
    [{ minimumIntervalMs: 120_000, limit: 0 }, 1_000_000 - 120_000, 1],
    [{ minimumIntervalMs: 59_999, limit: 500 }, 1_000_000 - 60_000, 100],
    [{ minimumIntervalMs: 60_000, limit: 40 }, 1_000_000 - 60_000, 40],
  ])(
    'listManagedEvaluationCandidates binds cutoff and limit for %j',
    async (opts, cutoff, limit) => {
      const { repo, query } = setup();
      query.mockResolvedValueOnce([
        { control_tenant_id: 'control', assignment_id: 'as-1', last_evaluated_at: 5 },
        { control_tenant_id: 'control', assignment_id: 'as-2', last_evaluated_at: null },
      ]);
      await expect(
        repo.listManagedEvaluationCandidates({ now: 1_000_000, ...opts })
      ).resolves.toEqual([
        { controlTenantId: 'control', assignmentId: 'as-1', lastEvaluatedAt: 5 },
        { controlTenantId: 'control', assignmentId: 'as-2', lastEvaluatedAt: undefined },
      ]);
      const [sql, params] = query.mock.calls[0];
      expect(flat(sql)).toContain(
        "WHERE a.record_kind = 'baseline_assignment' AND b.status = 'active' AND b.origin_kind IN ('managed:report_only', 'managed:standard_auto_remediation') AND (a.last_evaluated_at IS NULL OR a.last_evaluated_at <= ?) ORDER BY COALESCE(a.last_evaluated_at, 0), a.id LIMIT ?"
      );
      expect(params).toEqual([cutoff, limit]);
    }
  );

  const managedInput = {
    controlTenantId: 'control',
    assignmentId: 'as-1',
    status: 'drifted' as const,
    currentDigest: 'dd-3',
    evaluatedAt: 50,
    audit: auditWrite(),
  };

  it('evaluateManagedAssignment requires a never-evaluated row when no expectation is given', async () => {
    const { repo, batch, writer, adapter } = setup();
    await expectCas(batch, () => repo.evaluateManagedAssignment(managedInput));
    const [update, audit] = batchStatements(batch);
    expect(flat(update.sql)).toBe(
      "UPDATE agent_baseline_assignments SET last_evaluated_at = ?, drift_status = ?, drift_digest = ?, last_transition_id = ?, updated_at = ? WHERE record_kind = 'baseline_assignment' AND id = ? AND last_evaluated_at IS NULL AND EXISTS (SELECT 1 FROM agent_policy_definitions b WHERE b.policy_kind = 'baseline' AND b.id = agent_baseline_assignments.baseline_id AND b.version = agent_baseline_assignments.baseline_version AND b.tenant_id = ? AND b.status = 'active' AND b.origin_kind IN ('managed:report_only', 'managed:standard_auto_remediation'))"
    );
    expect(update.params).toEqual([
      50,
      'drifted',
      'dd-3',
      managedInput.audit.id,
      50,
      'as-1',
      'control',
    ]);
    expect(audit).toBe(AUDIT_STATEMENT);
    expect(writer).toHaveBeenCalledWith(adapter, managedInput.audit, ASSIGNMENT_GUARD);
  });

  it('evaluateManagedAssignment compares against the expected last evaluation', async () => {
    const { repo, batch } = setup();
    await repo.evaluateManagedAssignment({ ...managedInput, expectedLastEvaluatedAt: 0 });
    const [update] = batchStatements(batch);
    expect(flat(update.sql)).toContain(
      "WHERE record_kind = 'baseline_assignment' AND id = ? AND last_evaluated_at = ? AND EXISTS"
    );
    expect(update.params).toEqual([
      50,
      'drifted',
      'dd-3',
      managedInput.audit.id,
      50,
      'as-1',
      0,
      'control',
    ]);
  });
});

describe('AgentBaselineRepository auto remediation', () => {
  it('reserveAutoRemediation reserves drifted standard_auto_remediation assignments', async () => {
    const { repo, batch, writer, adapter } = setup();
    const audit = auditWrite();
    const run = () =>
      repo.reserveAutoRemediation({
        controlTenantId: 'control',
        assignmentId: 'as-1',
        driftDigest: 'dd-4',
        bulkPlanId: 'bulk-5',
        bulkPlanVersion: 1,
        requestedAt: 60,
        audit,
      });
    await expectCas(batch, run);
    const [update, auditStatement] = batchStatements(batch);
    const sql = flat(update.sql);
    expect(sql).toContain(
      'SET remediation_bulk_plan_id = ?, remediation_bulk_plan_version = ?, remediation_drift_digest = ?, remediation_requested_at = ?, last_transition_id = ?, updated_at = ?'
    );
    expect(sql).toContain(
      "WHERE record_kind = 'baseline_assignment' AND id = ? AND drift_status = 'drifted' AND drift_digest = ?"
    );
    expect(sql).toContain(
      "AND (remediation_bulk_plan_id IS NULL OR ( remediation_drift_digest <> ? AND EXISTS ( SELECT 1 FROM agent_execution_plans previous WHERE previous.plan_kind = 'bulk' AND previous.id = remediation_bulk_plan_id AND previous.version = remediation_bulk_plan_version AND previous.status = 'completed' ) ))"
    );
    expect(sql).toContain(
      "AND b.tenant_id = ? AND b.status = 'active' AND b.origin_kind = 'managed:standard_auto_remediation')"
    );
    expect(update.params).toEqual([
      'bulk-5',
      1,
      'dd-4',
      60,
      'audit-1',
      60,
      'as-1',
      'dd-4',
      'dd-4',
      'control',
    ]);
    expect(auditStatement).toBe(AUDIT_STATEMENT);
    expect(writer).toHaveBeenCalledWith(adapter, audit, ASSIGNMENT_GUARD);
  });

  it.each([
    [undefined, 25],
    [0, 1],
    [101, 100],
    [7, 7],
  ])('listPendingAutoRemediations clamps limit %s to %s', async (limit, bound) => {
    const { repo, query } = setup();
    const rows = [{ controlTenantId: 'control', assignmentId: 'as-1' }];
    query.mockResolvedValueOnce(rows);
    await expect(repo.listPendingAutoRemediations(limit)).resolves.toBe(rows);
    const [sql, params] = query.mock.calls[0];
    const text = flat(sql);
    expect(text).toContain(
      'SELECT b.tenant_id AS controlTenantId, a.id AS assignmentId FROM agent_baseline_assignments a'
    );
    expect(text).toContain(
      "WHERE a.record_kind = 'baseline_assignment' AND b.status = 'active' AND b.origin_kind = 'managed:standard_auto_remediation' AND a.remediation_drift_digest IS NOT NULL AND a.remediation_bulk_plan_id IS NOT NULL AND (p.id IS NULL OR p.status IN ('draft', 'ready')) ORDER BY a.remediation_requested_at, a.id LIMIT ?"
    );
    expect(params).toEqual([bound]);
  });
});

describe('AgentBaselineRepository exceptions', () => {
  it('createException only attaches to managed assignments without an open remediation', async () => {
    const { repo, batch, queryOne, writer, adapter } = setup();
    queryOne.mockResolvedValue({ exceptions_json: '[]' });
    const audit = auditWrite();
    const run = () =>
      repo.createException({
        id: 'ex-1',
        controlTenantId: 'control',
        assignmentId: 'as-1',
        fields: ['mfa', 'scopes'],
        reason: 'pilot',
        approvedBy: 'admin-1',
        approvedAt: 70,
        expiresAt: 700,
        audit,
      });
    await expectCas(batch, run);
    const [update, auditStatement] = batchStatements(batch);
    const sql = flat(update.sql);
    expect(sql).toContain(
      'UPDATE agent_baseline_assignments SET exceptions_json = ?, last_transition_id = ?, updated_at = ?'
    );
    expect(sql).toContain(
      "WHERE record_kind = 'baseline_assignment' AND id = ? AND exceptions_json = ?"
    );
    expect(sql).toContain(
      "AND b.tenant_id = ? AND b.origin_kind IN ('managed:report_only', 'managed:standard_auto_remediation'))"
    );
    expect(sql).toContain(
      "AND (remediation_bulk_plan_id IS NULL OR EXISTS ( SELECT 1 FROM agent_execution_plans p WHERE p.plan_kind = 'bulk' AND p.id = agent_baseline_assignments.remediation_bulk_plan_id AND p.version = agent_baseline_assignments.remediation_bulk_plan_version AND p.status = 'completed' ))"
    );
    expect(update.params).toEqual([
      JSON.stringify([
        {
          id: 'ex-1',
          fields: ['mfa', 'scopes'],
          reason: 'pilot',
          approved_by: 'admin-1',
          approved_at: 70,
          expires_at: 700,
          revoked_at: null,
        },
      ]),
      'audit-1',
      70,
      'as-1',
      '[]',
      'control',
    ]);
    expect(auditStatement).toBe(AUDIT_STATEMENT);
    expect(writer).toHaveBeenCalledWith(adapter, audit, ASSIGNMENT_GUARD);
  });

  it('listExceptions returns only unrevoked, unexpired exceptions ordered by approved_at DESC', async () => {
    const { repo, query } = setup();
    query.mockResolvedValueOnce([
      {
        assignment_id: 'as-1',
        exceptions_json: JSON.stringify([
          {
            id: 'ex-older',
            fields: ['scopes'],
            reason: 'old',
            approved_by: 'admin-1',
            approved_at: 50,
            expires_at: 700,
            revoked_at: null,
          },
          {
            id: 'ex-1',
            fields: ['mfa'],
            reason: 'pilot',
            approved_by: 'admin-1',
            approved_at: 70,
            expires_at: 700,
            revoked_at: null,
          },
          {
            id: 'ex-revoked',
            fields: [],
            reason: 'r',
            approved_by: 'admin-1',
            approved_at: 60,
            expires_at: 700,
            revoked_at: 65,
          },
          {
            id: 'ex-expired',
            fields: [],
            reason: 'e',
            approved_by: 'admin-1',
            approved_at: 80,
            expires_at: 100,
            revoked_at: null,
          },
        ]),
      },
    ]);
    await expect(repo.listExceptions('control', 'as-1', 100)).resolves.toEqual([
      {
        id: 'ex-1',
        assignmentId: 'as-1',
        fields: ['mfa'],
        reason: 'pilot',
        approvedBy: 'admin-1',
        approvedAt: 70,
        expiresAt: 700,
        revokedAt: undefined,
      },
      {
        id: 'ex-older',
        assignmentId: 'as-1',
        fields: ['scopes'],
        reason: 'old',
        approvedBy: 'admin-1',
        approvedAt: 50,
        expiresAt: 700,
        revokedAt: undefined,
      },
    ]);
    const [sql, params] = query.mock.calls[0];
    expect(flat(sql)).toContain(
      "WHERE a.record_kind = 'baseline_assignment' AND b.tenant_id = ? AND a.id = ?"
    );
    expect(params).toEqual(['control', 'as-1']);
  });
});
