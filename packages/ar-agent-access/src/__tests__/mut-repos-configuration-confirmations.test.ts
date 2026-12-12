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

const storedConfirmation = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: 'conf-1',
    plan_digest: 'pd-1',
    grant_id: 'grant-1',
    actor_sub: 'agent:sub',
    confirmed_by: null,
    confirmed_at: null,
    consumed_at: null,
    status: 'pending',
    created_at: 10,
    expires_at: 99,
    last_transition_id: 'audit-1',
    ...overrides,
  });

const confirmationRow = (overrides: Record<string, unknown> = {}) => ({
  tenant_id: 'tenant-1',
  plan_id: 'plan-1',
  plan_version: 2,
  confirmation_json: storedConfirmation(overrides),
});

const secretRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'asr-1',
  tenant_id: 'tenant-1',
  resource_type: 'oidc_client',
  resource_id: 'client-1',
  purpose: 'auth',
  provider_key: 'pk-1',
  status: 'active',
  created_by: 'admin-1',
  created_at: 5,
  expires_at: 50,
  revoked_at: 40,
  revoked_by: 'admin-2',
  ...overrides,
});

describe('AgentConfigurationRepository plan confirmations', () => {
  const ensureInput = {
    id: 'conf-1',
    tenantId: 'tenant-1',
    planId: 'plan-1',
    planVersion: 2,
    planDigest: 'pd-1',
    grantId: 'grant-1',
    actorSub: 'agent:sub',
    now: 10,
    expiresAt: 99,
    audit: auditWrite(),
  };

  it('ensurePlanConfirmation inserts idempotently and returns the stored record', async () => {
    const { repo, batch, queryOne, writer, adapter } = setup();
    queryOne.mockResolvedValueOnce(confirmationRow());
    await expect(repo.ensurePlanConfirmation(ensureInput)).resolves.toEqual({
      id: 'conf-1',
      tenantId: 'tenant-1',
      planId: 'plan-1',
      planVersion: 2,
      planDigest: 'pd-1',
      grantId: 'grant-1',
      actorSub: 'agent:sub',
      confirmedBy: undefined,
      status: 'pending',
      expiresAt: 99,
    });
    const [update, audit] = batchStatements(batch);
    expect(flat(update.sql)).toBe(
      "UPDATE agent_execution_plans SET confirmation_json = ?, last_transition_id = ?, updated_at = ? WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND definition_digest = ? AND confirmation_json IS NULL"
    );
    expect(update.params).toEqual([
      storedConfirmation(),
      'audit-1',
      10,
      'tenant-1',
      'plan-1',
      2,
      'pd-1',
    ]);
    expect(audit).toBe(AUDIT_STATEMENT);
    expect(writer).toHaveBeenCalledWith(adapter, ensureInput.audit, {
      from: 'agent_execution_plans',
      where:
        "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
      params: ['tenant-1', 'plan-1', 2, 'audit-1'],
    });
    const [sql, params] = queryOne.mock.calls[0];
    expect(flat(sql)).toContain(
      "FROM agent_execution_plans WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND definition_digest = ? AND confirmation_json IS NOT NULL"
    );
    expect(params).toEqual(['tenant-1', 'plan-1', 2, 'pd-1']);
  });

  it('ensurePlanConfirmation fails when the row cannot be read back', async () => {
    const { repo } = setup();
    await expect(repo.ensurePlanConfirmation(ensureInput)).rejects.toThrow(
      'Plan confirmation could not be created'
    );
  });

  it('getPlanConfirmation maps confirmed_by and returns null when absent', async () => {
    const { repo, queryOne } = setup();
    queryOne.mockResolvedValueOnce(
      confirmationRow({ confirmed_by: 'admin-1', status: 'confirmed' })
    );
    await expect(repo.getPlanConfirmation('tenant-1', 'plan-1', 2, 'pd-1')).resolves.toMatchObject({
      confirmedBy: 'admin-1',
      status: 'confirmed',
    });
    await expect(repo.getPlanConfirmation('tenant-1', 'plan-1', 2, 'pd-1')).resolves.toBeNull();
  });

  it('confirmPlan confirms only an unexpired pending confirmation', async () => {
    const { repo, batch, queryOne, writer, adapter } = setup();
    const audit = auditWrite();
    const pendingJson = storedConfirmation({ last_transition_id: 'audit-0' });
    const run = () =>
      repo.confirmPlan({
        tenantId: 'tenant-1',
        confirmationId: 'conf-1',
        confirmedBy: 'admin-1',
        planId: 'plan-1',
        planVersion: 2,
        planDigest: 'pd-1',
        now: 10,
        audit,
      });
    queryOne.mockResolvedValue({ confirmation_json: pendingJson });
    await expect(run()).resolves.toBe(true);
    const [update, auditStatement] = batchStatements(batch);
    expect(flat(update.sql)).toBe(
      "UPDATE agent_execution_plans SET confirmation_json = ?, last_transition_id = ?, updated_at = ? WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND definition_digest = ? AND confirmation_json = ?"
    );
    expect(update.params).toEqual([
      storedConfirmation({
        status: 'confirmed',
        confirmed_by: 'admin-1',
        confirmed_at: 10,
        last_transition_id: 'audit-1',
      }),
      'audit-1',
      10,
      'tenant-1',
      'plan-1',
      2,
      'pd-1',
      pendingJson,
    ]);
    expect(auditStatement).toBe(AUDIT_STATEMENT);
    expect(writer).toHaveBeenCalledWith(adapter, audit, {
      from: 'agent_execution_plans',
      where:
        "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
      params: ['tenant-1', 'plan-1', 2, 'audit-1'],
    });
    batch.mockResolvedValueOnce([{ rowsAffected: 0, success: true }]);
    await expect(run()).resolves.toBe(false);
    batch.mockResolvedValueOnce([]);
    await expect(run()).resolves.toBe(false);
    queryOne.mockResolvedValueOnce({
      confirmation_json: storedConfirmation({ expires_at: 10 }),
    });
    await expect(run()).resolves.toBe(false);
  });
});

describe('AgentConfigurationRepository secret references', () => {
  it('createSecretRef inserts an active reference with nullable fields', async () => {
    const { repo, batch, writer } = setup();
    const base = {
      id: 'asr-1',
      tenantId: 'tenant-1',
      resourceType: 'oidc_client',
      purpose: 'auth',
      providerKey: 'pk-1',
      createdBy: 'admin-1',
      now: 5,
      audit: auditWrite(),
    };
    await repo.createSecretRef(base);
    const [insert, audit] = batchStatements(batch);
    expect(flat(insert.sql)).toContain('INSERT INTO secret_key_vault');
    expect(flat(insert.sql)).toContain(
      "VALUES (?, ?, 'agent_secret', ?, ?, ?, ?, 'active', ?, ?, ?, ?)"
    );
    expect(insert.params).toEqual([
      'asr-1',
      'tenant-1',
      'oidc_client',
      null,
      'auth',
      'pk-1',
      'admin-1',
      null,
      5,
      5,
    ]);
    expect(audit).toBe(AUDIT_STATEMENT);
    expect(writer.mock.calls[0][2]).toBeUndefined();

    await repo.createSecretRef({ ...base, resourceId: 'client-1', expiresAt: 50 });
    const params = batchStatements(batch, 1)[0].params ?? [];
    expect(params[3]).toBe('client-1');
    expect(params[7]).toBe(50);

    await repo.createSecretRef({ ...base, resourceId: '' });
    expect((batchStatements(batch, 2)[0].params ?? [])[3]).toBeNull();
  });

  it('listSecretRefs maps rows and never exposes the provider key', async () => {
    const { repo, query } = setup();
    query.mockResolvedValueOnce([
      secretRow(),
      secretRow({
        id: 'asr-2',
        resource_id: null,
        expires_at: null,
        revoked_at: null,
        revoked_by: null,
      }),
    ]);
    const rows = await repo.listSecretRefs('tenant-1', 7);
    expect(rows[0]).toEqual({
      id: 'asr-1',
      tenantId: 'tenant-1',
      resourceType: 'oidc_client',
      resourceId: 'client-1',
      purpose: 'auth',
      status: 'active',
      createdBy: 'admin-1',
      createdAt: 5,
      expiresAt: 50,
      revokedAt: 40,
      revokedBy: 'admin-2',
    });
    expect(rows[1]).toMatchObject({
      id: 'asr-2',
      resourceId: undefined,
      expiresAt: undefined,
      revokedAt: undefined,
      revokedBy: undefined,
    });
    expect(flat(query.mock.calls[0][0])).toContain(
      "CASE WHEN status = 'active' AND expires_at IS NOT NULL AND expires_at <= ? THEN 'expired' ELSE status END AS status"
    );
    expect(flat(query.mock.calls[0][0])).toContain('retired_at AS revoked_at');
    expect(flat(query.mock.calls[0][0])).toContain(
      "FROM secret_key_vault WHERE vault_domain = 'agent_secret' AND tenant_id = ? ORDER BY created_at DESC, id DESC"
    );
  });

  it('resolveActiveSecretRef maps the full record including provider key', async () => {
    const { repo, query } = setup();
    query.mockResolvedValueOnce([secretRow()]);
    await expect(
      repo.resolveActiveSecretRef({
        tenantId: 'tenant-1',
        id: 'asr-1',
        resourceType: 'oidc_client',
        purpose: 'auth',
        now: 7,
      })
    ).resolves.toEqual({
      id: 'asr-1',
      tenantId: 'tenant-1',
      resourceType: 'oidc_client',
      resourceId: 'client-1',
      purpose: 'auth',
      providerKey: 'pk-1',
      status: 'active',
      createdBy: 'admin-1',
      createdAt: 5,
      expiresAt: 50,
      revokedAt: 40,
      revokedBy: 'admin-2',
    });
    const [sql, params] = query.mock.calls[0];
    expect(flat(sql)).toContain('material_ref AS provider_key');
    expect(flat(sql)).toContain('retired_at AS revoked_at');
    expect(flat(sql)).toContain("FROM secret_key_vault WHERE vault_domain = 'agent_secret'");
    expect(flat(sql)).toContain(
      "AND (resource_id = ? OR (resource_id IS NULL AND ? IS NULL)) AND purpose = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) LIMIT 1"
    );
    expect(params).toEqual(['tenant-1', 'asr-1', 'oidc_client', null, null, 'auth', 7]);

    await repo.resolveActiveSecretRef({
      tenantId: 'tenant-1',
      id: 'asr-1',
      resourceType: 'oidc_client',
      resourceId: '',
      purpose: 'auth',
      now: 7,
    });
    expect(query.mock.calls[1][1]).toEqual([
      'tenant-1',
      'asr-1',
      'oidc_client',
      null,
      null,
      'auth',
      7,
    ]);
  });

  it('resolveActiveSecretRef maps null columns and returns null when nothing matches', async () => {
    const { repo, query } = setup();
    query.mockResolvedValueOnce([
      secretRow({ resource_id: null, expires_at: null, revoked_at: null, revoked_by: null }),
    ]);
    const input = {
      tenantId: 'tenant-1',
      id: 'asr-1',
      resourceType: 'oidc_client',
      purpose: 'auth',
      now: 7,
    };
    await expect(repo.resolveActiveSecretRef(input)).resolves.toMatchObject({
      resourceId: undefined,
      expiresAt: undefined,
      revokedAt: undefined,
      revokedBy: undefined,
    });
    await expect(repo.resolveActiveSecretRef(input)).resolves.toBeNull();
  });

  it('revokeSecretRef revokes only active references with a guarded audit', async () => {
    const { repo, batch, writer, adapter } = setup();
    const audit = auditWrite();
    const run = () =>
      repo.revokeSecretRef({
        tenantId: 'tenant-1',
        id: 'asr-1',
        revokedBy: 'admin-1',
        now: 9,
        audit,
      });
    await expect(run()).resolves.toBe(true);
    const [update, auditStatement] = batchStatements(batch);
    expect(flat(update.sql)).toBe(
      "UPDATE secret_key_vault SET status = 'revoked', retired_at = ?, revoked_by = ?, last_transition_id = ?, updated_at = ? WHERE vault_domain = 'agent_secret' AND tenant_id = ? AND id = ? AND status = 'active'"
    );
    expect(update.params).toEqual([9, 'admin-1', 'audit-1', 9, 'tenant-1', 'asr-1']);
    expect(auditStatement).toBe(AUDIT_STATEMENT);
    expect(writer).toHaveBeenCalledWith(adapter, audit, {
      from: 'secret_key_vault',
      where:
        "vault_domain = 'agent_secret' AND tenant_id = ? AND id = ? AND last_transition_id = ?",
      params: ['tenant-1', 'asr-1', 'audit-1'],
    });
    batch.mockResolvedValueOnce([{ rowsAffected: 0, success: true }]);
    await expect(run()).resolves.toBe(false);
    batch.mockResolvedValueOnce([]);
    await expect(run()).resolves.toBe(false);
  });
});
