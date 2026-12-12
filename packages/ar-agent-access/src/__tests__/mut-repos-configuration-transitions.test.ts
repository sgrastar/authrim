import { describe, expect, it } from 'vitest';
import { AgentConfigurationRepository } from '../core/repositories/agent-configuration-repository';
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
  return { ...db, writer, repo: new AgentConfigurationRepository(db.adapter, writer) };
}

const PLAN_GUARD = {
  from: 'agent_execution_plans',
  where:
    "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
  params: ['tenant-1', 'plan-1', 2, 'audit-1'],
};
const THIRTY_DAYS = 30 * 24 * 60 * 60_000;

async function expectCasBoolean(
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

describe('AgentConfigurationRepository plan transitions', () => {
  it('markPlanReady moves an unexpired, uncancelled draft to ready/apply', async () => {
    const { repo, batch, writer, adapter } = setup();
    const audit = auditWrite();
    const run = () =>
      repo.markPlanReady({
        tenantId: 'tenant-1',
        id: 'plan-1',
        version: 2,
        definitionDigest: 'pd-1',
        snapshot: { s: 1 },
        diff: { d: 1 },
        validation: { v: 1 },
        now: 10,
        audit,
      });
    await expectCasBoolean(batch, run);
    const [update, auditStatement] = batchStatements(batch);
    expect(flat(update.sql)).toBe(
      "UPDATE agent_execution_plans SET status = 'ready', stage = 'apply', execution_result_json = ?, last_transition_id = ?, updated_at = ? WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND status = 'draft' AND definition_digest = ? AND expires_at > ? AND cancelled_at IS NULL"
    );
    expect(update.params).toEqual([
      '{"snapshot":{"s":1},"diff":{"d":1},"validation":{"v":1}}',
      'audit-1',
      10,
      'tenant-1',
      'plan-1',
      2,
      'pd-1',
      10,
    ]);
    expect(auditStatement).toBe(AUDIT_STATEMENT);
    expect(writer).toHaveBeenCalledWith(adapter, audit, PLAN_GUARD);
  });

  it('claimPlanApply without confirmation updates status directly', async () => {
    const { repo, batch, writer, adapter } = setup();
    const audit = auditWrite();
    const run = () =>
      repo.claimPlanApply({
        tenantId: 'tenant-1',
        id: 'plan-1',
        version: 2,
        definitionDigest: 'pd-1',
        now: 10,
        audit,
      });
    await expectCasBoolean(batch, run);
    const statements = batchStatements(batch);
    expect(statements).toHaveLength(2);
    expect(flat(statements[0].sql)).toBe(
      "UPDATE agent_execution_plans SET status = 'running', last_transition_id = ?, updated_at = ? WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND status = 'ready' AND stage = 'apply' AND definition_digest = ? AND expires_at > ? AND cancelled_at IS NULL"
    );
    expect(statements[0].params).toEqual(['audit-1', 10, 'tenant-1', 'plan-1', 2, 'pd-1', 10]);
    expect(statements[1]).toBe(AUDIT_STATEMENT);
    expect(writer).toHaveBeenCalledWith(adapter, audit, PLAN_GUARD);
  });

  it('claimPlanApply with a confirmation consumes confirmation_json atomically', async () => {
    const { repo, batch, queryOne } = setup();
    const storedConfirmation = JSON.stringify({
      id: 'conf-1',
      plan_digest: 'pd-1',
      grant_id: 'grant-1',
      actor_sub: 'agent:sub',
      confirmed_by: 'admin-1',
      confirmed_at: 5,
      consumed_at: null,
      status: 'confirmed',
      created_at: 1,
      expires_at: 99,
      last_transition_id: 'audit-0',
    });
    queryOne.mockResolvedValueOnce({
      grant_id: 'grant-1',
      actor_sub: 'agent:sub',
      confirmation_json: storedConfirmation,
    });
    await expect(
      repo.claimPlanApply({
        tenantId: 'tenant-1',
        id: 'plan-1',
        version: 2,
        definitionDigest: 'pd-1',
        now: 10,
        audit: auditWrite(),
        confirmationId: 'conf-1',
      })
    ).resolves.toBe(true);
    const statements = batchStatements(batch);
    expect(statements).toHaveLength(2);
    expect(flat(statements[0].sql)).toBe(
      "UPDATE agent_execution_plans SET status = 'running', confirmation_json = ?, last_transition_id = ?, updated_at = ? WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND status = 'ready' AND stage = 'apply' AND definition_digest = ? AND expires_at > ? AND cancelled_at IS NULL AND confirmation_json = ?"
    );
    expect(statements[0].params).toEqual([
      JSON.stringify({
        id: 'conf-1',
        plan_digest: 'pd-1',
        grant_id: 'grant-1',
        actor_sub: 'agent:sub',
        confirmed_by: 'admin-1',
        confirmed_at: 5,
        consumed_at: 10,
        status: 'consumed',
        created_at: 1,
        expires_at: 99,
        last_transition_id: 'audit-1',
      }),
      'audit-1',
      10,
      'tenant-1',
      'plan-1',
      2,
      'pd-1',
      10,
      storedConfirmation,
    ]);
    expect(statements[1]).toBe(AUDIT_STATEMENT);

    queryOne.mockResolvedValueOnce(null);
    await expect(
      repo.claimPlanApply({
        tenantId: 'tenant-1',
        id: 'plan-1',
        version: 2,
        definitionDigest: 'pd-1',
        now: 10,
        audit: auditWrite(),
        confirmationId: 'conf-1',
      })
    ).resolves.toBe(false);
  });

  it('completePlan records the verify stage and shortens payload retention', async () => {
    const { repo, batch, queryOne, writer, adapter } = setup();
    queryOne.mockResolvedValue({
      execution_result_json: '{"snapshot":{"s":1}}',
      metadata_json: '{}',
    });
    const audit = auditWrite();
    const base = {
      tenantId: 'tenant-1',
      id: 'plan-1',
      version: 2,
      definitionDigest: 'pd-1',
      result: { ok: true },
      appliedStepCount: 3,
      now: 10,
      audit,
    };
    await expectCasBoolean(batch, () => repo.completePlan({ ...base, status: 'completed' }));
    const [update] = batchStatements(batch);
    expect(flat(update.sql)).toBe(
      "UPDATE agent_execution_plans SET status = ?, stage = 'verify', execution_result_json = ?, applied_step_count = ?, metadata_json = ?, last_transition_id = ?, updated_at = ?, payload_purge_at = CASE WHEN payload_purge_at < ? THEN payload_purge_at ELSE ? END WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND status = 'running' AND definition_digest = ? AND cancelled_at IS NULL"
    );
    expect(update.params).toEqual([
      'completed',
      '{"snapshot":{"s":1},"result":{"ok":true}}',
      3,
      '{"failed_step_id":null,"failure_kind":null}',
      'audit-1',
      10,
      10 + THIRTY_DAYS,
      10 + THIRTY_DAYS,
      'tenant-1',
      'plan-1',
      2,
      'pd-1',
    ]);
    expect(writer).toHaveBeenCalledWith(adapter, audit, PLAN_GUARD);

    await repo.completePlan({
      ...base,
      status: 'failed',
      failedStepId: 'step-2',
      failureKind: 'conflict',
    });
    expect(batchStatements(batch, 3)[0].params!.slice(0, 4)).toEqual([
      'failed',
      '{"snapshot":{"s":1},"result":{"ok":true}}',
      3,
      '{"failed_step_id":"step-2","failure_kind":"conflict"}',
    ]);
  });

  it('cancelPlan cancels only open plans and shortens payload retention', async () => {
    const { repo, batch, writer, adapter } = setup();
    const audit = auditWrite();
    const run = () =>
      repo.cancelPlan({
        tenantId: 'tenant-1',
        id: 'plan-1',
        version: 2,
        cancelledBy: 'admin-1',
        reason: 'stop',
        now: 10,
        audit,
      });
    await expectCasBoolean(batch, run);
    const [update] = batchStatements(batch);
    expect(flat(update.sql)).toBe(
      "UPDATE agent_execution_plans SET cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, last_transition_id = ?, updated_at = ?, payload_purge_at = CASE WHEN payload_purge_at < ? THEN payload_purge_at ELSE ? END WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND status IN ('draft', 'ready', 'running') AND cancelled_at IS NULL"
    );
    expect(update.params).toEqual([
      10,
      'admin-1',
      'stop',
      'audit-1',
      10,
      10 + THIRTY_DAYS,
      10 + THIRTY_DAYS,
      'tenant-1',
      'plan-1',
      2,
    ]);
    expect(writer).toHaveBeenCalledWith(adapter, audit, PLAN_GUARD);
  });

  it('failCancelledRunningPlan fails a running plan that was cancelled', async () => {
    const { repo, batch, queryOne, writer, adapter } = setup();
    queryOne.mockResolvedValue({
      execution_result_json: null,
      metadata_json: '{}',
    });
    const audit = auditWrite();
    const base = {
      tenantId: 'tenant-1',
      id: 'plan-1',
      version: 2,
      definitionDigest: 'pd-1',
      result: { stopped: true },
      appliedStepCount: 1,
      now: 10,
      audit,
    };
    await expectCasBoolean(batch, () => repo.failCancelledRunningPlan(base));
    const [update] = batchStatements(batch);
    expect(flat(update.sql)).toBe(
      "UPDATE agent_execution_plans SET status = 'failed', stage = 'verify', execution_result_json = ?, applied_step_count = ?, metadata_json = ?, last_transition_id = ?, updated_at = ? WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND status = 'running' AND definition_digest = ? AND cancelled_at IS NOT NULL"
    );
    expect(update.params).toEqual([
      '{"result":{"stopped":true}}',
      1,
      '{"failed_step_id":null,"failure_kind":"plan_cancelled"}',
      'audit-1',
      10,
      'tenant-1',
      'plan-1',
      2,
      'pd-1',
    ]);
    expect(writer).toHaveBeenCalledWith(adapter, audit, PLAN_GUARD);
    await repo.failCancelledRunningPlan({ ...base, failedStepId: 'step-9' });
    expect(batchStatements(batch, 3)[0].params![2]).toBe(
      '{"failed_step_id":"step-9","failure_kind":"plan_cancelled"}'
    );
  });

  it.each([
    [undefined, 100],
    [0, 1],
    [1000, 500],
    [250, 250],
  ])('purgeExpiredPayloads clamps limit %s to %s', async (limit, bound) => {
    const { repo, execute } = setup();
    execute.mockResolvedValueOnce({ rowsAffected: 4, success: true });
    await expect(repo.purgeExpiredPayloads(10, limit)).resolves.toBe(4);
    const [sql, params] = execute.mock.calls[0];
    expect(flat(sql)).toBe(
      "UPDATE agent_execution_plans SET definition_json = NULL, execution_result_json = NULL, steps_json = '[]', payload_purged_at = ?, updated_at = ? WHERE (id, version) IN ( SELECT id, version FROM agent_execution_plans WHERE plan_kind = 'configuration' AND payload_purge_at <= ? AND payload_purged_at IS NULL LIMIT ? )"
    );
    expect(params).toEqual([10, 10, 10, bound]);
  });
});
