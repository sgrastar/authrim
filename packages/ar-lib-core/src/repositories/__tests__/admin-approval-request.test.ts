import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { ensureDatabaseAdapter } from '../../db/adapter-source';
import {
  ApprovalRequestApprovalRepository,
  ApprovalRequestRepository,
  ElevationGrantRepository,
  decideSingleStepRequestStatement,
  markStepUsedStatement,
  type StepUpRequestRow,
} from '../admin/admin-approval-request';
import { d1Binding } from './helpers/two-connection-stores';
import { MockDatabaseAdapter } from './mock-adapter';
import { sqliteAdapter } from './sqlite-core-schema';
import {
  buildAdminStepUpApprovalRequest,
  decidedAdminStepUpApprovalsJson,
  readAdminStepUpApproval,
  resolveAdminStepUpL3Policy,
  usedAdminStepUpApprovalsJson,
} from '../../services/admin-step-up-approval';
import {
  canonicalizeApprovalScope,
  generateInvestigationId,
} from '../../services/approval-governance';

let adapter: MockDatabaseAdapter;
let requestRepo: ApprovalRequestRepository;
let approvalRepo: ApprovalRequestApprovalRepository;
let grantRepo: ElevationGrantRepository;

beforeEach(() => {
  adapter = new MockDatabaseAdapter();
  adapter.initTable('approval_requests');
  adapter.initTable('elevation_grants');
  requestRepo = new ApprovalRequestRepository(adapter);
  approvalRepo = new ApprovalRequestApprovalRepository(adapter);
  grantRepo = new ElevationGrantRepository(adapter);
});

describe('Approval / Elevation repositories', () => {
  it('creates approval requests with canonical scope and structured references', async () => {
    const scope = canonicalizeApprovalScope({
      surface: 'admin_audit_detail',
      action: 'detail_read',
      tenant_id: 'tenant-a',
      resource_class: 'admin_audit_detail',
      resource_ids: ['audit-1'],
      redaction_level: 'masked',
    });

    const request = await requestRepo.createApprovalRequest({
      tenant_id: 'tenant-a',
      investigation_id: generateInvestigationId(),
      requester_subject_type: 'admin_user',
      requester_subject_id: 'admin-1',
      target_subject_type: 'artifact',
      target_subject_id: 'audit-1',
      request_surface: 'admin_audit_detail',
      requested_action: 'detail_read',
      redaction_level: 'masked',
      scope_json: scope.normalized,
      scope_canonical: scope.canonical,
      reason_code: 'support_case',
      reason_note: 'Need to review audit detail',
      reference: {
        system: 'support_case',
        id: 'CASE-123',
        url: 'https://example.test/case/CASE-123',
      },
      ticket_reference: {
        system: 'jira',
        id: 'OPS-9',
      },
      policy_preset: 'support_case_default',
      expires_at: Date.now() + 10 * 60 * 1000,
    });

    expect(request.public_request_id).toMatch(/^apr_/);
    expect(request.scope_canonical).toBe(scope.canonical);
    expect(request.reference?.system).toBe('support_case');
    expect(request.ticket_reference?.id).toBe('OPS-9');
    expect(request.partial_access_allowed).toBe(false);
  });

  it('stores approval steps and allows partially-approved transitions', async () => {
    const scope = canonicalizeApprovalScope({
      surface: 'webhook_payload',
      action: 'detail_read',
      tenant_id: 'tenant-a',
      resource_class: 'webhook_delivery',
      resource_ids: ['delivery-1'],
    });

    const request = await requestRepo.createApprovalRequest({
      tenant_id: 'tenant-a',
      investigation_id: generateInvestigationId(),
      requester_subject_type: 'admin_user',
      requester_subject_id: 'admin-1',
      target_subject_type: 'artifact',
      target_subject_id: 'delivery-1',
      request_surface: 'webhook_payload',
      requested_action: 'detail_read',
      scope_json: scope.normalized,
      scope_canonical: scope.canonical,
      reason_code: 'technical_debug',
      policy_preset: 'support_case_default',
      expires_at: Date.now() + 15 * 60 * 1000,
    });

    const adminStep = await approvalRepo.createApproval({
      approval_request_id: request.id,
      step_key: 'admin-operator',
      side: 'admin_operator',
      subject_type: 'admin_user',
      subject_id: 'admin-approver-1',
      expires_at: request.expires_at,
    });
    await approvalRepo.createApproval({
      approval_request_id: request.id,
      step_key: 'customer-owner',
      side: 'customer_data_owner',
      subject_type: 'customer_delegate',
      subject_id: 'customer-1',
      expires_at: request.expires_at,
      relation_source: 'rebac_relation',
    });

    const updatedStep = await approvalRepo.updateApproval(adminStep.id, {
      status: 'approved',
      method: 'ciba',
      transport_channel: 'email',
      decided_at: Date.now(),
    });
    const recomputedRequest = await requestRepo.recomputeApprovalRequestStatus(request.id);

    expect(updatedStep?.status).toBe('approved');
    expect(updatedStep?.method).toBe('ciba');
    expect(recomputedRequest?.status).toBe('partially_approved');
    const requestApprovals = await approvalRepo.listApprovalsForRequest(request.id);
    expect(requestApprovals).toHaveLength(2);
  });

  it('creates public elevation grant metadata for downstream access', async () => {
    const scope = canonicalizeApprovalScope({
      surface: 'service_data',
      action: 'detail_read',
      tenant_id: 'tenant-a',
      resource_class: 'customer_profile',
      resource_ids: ['user-1'],
      redaction_level: 'raw',
      audience: 'svc://customer-portal',
      detail_classes: ['profile_export'],
    });

    const grant = await grantRepo.createElevationGrant({
      approval_request_id: 'approval-1',
      tenant_id: 'tenant-a',
      target_audience: 'svc://customer-portal',
      resource_class: 'customer_profile',
      redaction_level: 'raw',
      scope_json: scope.normalized,
      scope_canonical: scope.canonical,
      authorization_details_json: {
        type: 'authrim_break_glass',
        investigation_id: 'inv_123',
        redaction_level: 'raw',
      },
      requester_subject_type: 'admin_user',
      requester_subject_id: 'admin-1',
      actor_subject_type: 'admin_user',
      actor_subject_id: 'admin-1',
      expires_at: Date.now() + 5 * 60 * 1000,
    });

    expect(grant.public_grant_id).toMatch(/^egr_/);
    expect(grant.authorization_details_json).toEqual({
      type: 'authrim_break_glass',
      investigation_id: 'inv_123',
      redaction_level: 'raw',
    });

    const reloaded = await grantRepo.getElevationGrantByPublicId(grant.public_grant_id, 'tenant-a');
    expect(reloaded?.scope_canonical).toBe(scope.canonical);
    // A grant is only found within its own tenant.
    expect(
      await grantRepo.getElevationGrantByPublicId(grant.public_grant_id, 'tenant-b')
    ).toBeNull();

    const revoked = await grantRepo.updateElevationGrantStatus(grant.id, 'revoked', {
      revokedAt: Date.now(),
      revokeReason: 'approval_cancelled',
    });
    expect(revoked?.status).toBe('revoked');
    expect(revoked?.revoke_reason).toBe('approval_cancelled');
  });

  it('lists grants by request and active actor/resource filters', async () => {
    const scope = canonicalizeApprovalScope({
      surface: 'admin_jobs',
      action: 'artifact_read',
      tenant_id: 'tenant-a',
      resource_class: 'user_import_result',
      resource_ids: ['job-1'],
    });

    const activeGrant = await grantRepo.createElevationGrant({
      approval_request_id: 'approval-1',
      tenant_id: 'tenant-a',
      target_audience: 'admin_api',
      resource_class: 'user_import_result',
      redaction_level: 'masked',
      scope_json: scope.normalized,
      scope_canonical: scope.canonical,
      requester_subject_type: 'admin_user',
      requester_subject_id: 'admin-1',
      actor_subject_type: 'admin_user',
      actor_subject_id: 'admin-1',
      expires_at: Date.now() + 60_000,
    });
    await grantRepo.createElevationGrant({
      approval_request_id: 'approval-2',
      tenant_id: 'tenant-a',
      target_audience: 'admin_api',
      resource_class: 'user_import_result',
      redaction_level: 'masked',
      scope_json: scope.normalized,
      scope_canonical: scope.canonical,
      requester_subject_type: 'admin_user',
      requester_subject_id: 'admin-2',
      actor_subject_type: 'admin_user',
      actor_subject_id: 'admin-2',
      expires_at: Date.now() + 60_000,
    });

    const byRequest = await grantRepo.listElevationGrantsForRequest('approval-1');
    expect(byRequest).toHaveLength(1);
    expect(byRequest[0]?.public_grant_id).toBe(activeGrant.public_grant_id);

    const activeForActor = await grantRepo.listActiveElevationGrants({
      tenantId: 'tenant-a',
      actorSubjectType: 'admin_user',
      actorSubjectId: 'admin-1',
      resourceClass: 'user_import_result',
      targetAudience: 'admin_api',
    });
    expect(activeForActor).toHaveLength(1);
    expect(activeForActor[0]?.approval_request_id).toBe('approval-1');
  });

  it('updates approval request detail object catalog pointer', async () => {
    const scope = canonicalizeApprovalScope({
      surface: 'approvals',
      action: 'detail_read',
      tenant_id: 'tenant-a',
      resource_class: 'approval_transport_detail',
      resource_ids: ['apr_test_1'],
    });

    const request = await requestRepo.createApprovalRequest({
      tenant_id: 'tenant-a',
      investigation_id: generateInvestigationId(),
      requester_subject_type: 'admin_user',
      requester_subject_id: 'admin-1',
      target_subject_type: 'artifact',
      target_subject_id: 'apr_test_1',
      request_surface: 'approvals',
      requested_action: 'detail_read',
      redaction_level: 'masked',
      scope_json: scope.normalized,
      scope_canonical: scope.canonical,
      reason_code: 'support_case',
      policy_preset: 'support_case_default',
      expires_at: Date.now() + 60_000,
    });

    expect(request.detail_object_catalog_id).toBeNull();

    const updated = await requestRepo.updateApprovalRequestDetailObjectCatalogId(
      request.id,
      'catalog-123'
    );

    expect(updated?.detail_object_catalog_id).toBe('catalog-123');
  });
});

describe('Step-up requests in the real admin schema, over independent connections', () => {
  const NOW = 1_800_000_000_000;
  const TENANT = 'tenant-a';
  let directory: string;
  let connections: DatabaseSync[];
  let first: DatabaseAdapter;
  let second: DatabaseAdapter;
  let repo: ApprovalRequestRepository;
  let otherRepo: ApprovalRequestRepository;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'step-up-requests-'));
    const path = join(directory, 'admin.sqlite');
    const { db } = sqliteAdapter('admin');
    db.exec(`VACUUM INTO '${path}'`);
    db.close();
    connections = [new DatabaseSync(path), new DatabaseSync(path)];
    for (const connection of connections) {
      connection.exec('PRAGMA foreign_keys = ON');
      connection.exec('PRAGMA busy_timeout = 2000');
    }
    [first, second] = connections.map((connection) =>
      ensureDatabaseAdapter(d1Binding(connection as never) as never, 'test-admin')
    );
    repo = new ApprovalRequestRepository(first);
    otherRepo = new ApprovalRequestRepository(second);
  });

  afterEach(() => {
    for (const connection of connections) connection.close();
    rmSync(directory, { recursive: true, force: true });
  });

  interface Filing {
    operator?: string;
    tenant?: string;
    hash?: string;
    now?: number;
  }
  const built = (options: Filing) => {
    const now = options.now ?? NOW;
    const tenant = options.tenant ?? TENANT;
    return buildAdminStepUpApprovalRequest({
      binding: {
        adminUserId: options.operator ?? 'operator',
        homeTenantId: tenant,
        targetTenantId: tenant,
        operation: 'client.trust.activate',
        operationHash: options.hash ?? 'hash-1',
      },
      operatorRank: 40,
      policy: resolveAdminStepUpL3Policy({}),
      now,
    });
  };
  const file = async (options: Filing = {}): Promise<StepUpRequestRow> => {
    const tenant = options.tenant ?? TENANT;
    const { request, steps } = built(options);
    const prepared = repo.prepareApprovalRequest(request, steps);
    await first.batch([prepared.statement]);
    const row = await otherRepo.getStepUpRequestByPublicId(
      prepared.request.public_request_id,
      tenant
    );
    if (!row) throw new Error('request was not stored');
    return row;
  };
  const decision = (
    row: StepUpRequestRow,
    approverId: string,
    status: 'approved' | 'denied' = 'approved',
    now = NOW + 1000
  ) => ({
    id: row.id,
    expectedApprovalsJson: row.approvals_json,
    nextApprovalsJson: decidedAdminStepUpApprovalsJson(row, {
      decision: status,
      approverId,
      form: 'escalation',
      approverRank: 80,
      operatorRank: 40,
      approverFactorId: `factor-${approverId}`,
      now,
    }) as string,
    status,
    now,
  });
  const reload = async (row: StepUpRequestRow) =>
    (await repo.getStepUpRequestByPublicId(
      row.public_request_id,
      row.tenant_id
    )) as StepUpRequestRow;
  const use = (row: StepUpRequestRow, now: number, decidedAfter = now - 900_000) => ({
    id: row.id,
    expectedApprovalsJson: row.approvals_json,
    nextApprovalsJson: usedAdminStepUpApprovalsJson(row, now) as string,
    decidedAfter,
    now,
  });

  it("finds and counts only the operator's own requests for the operation and tenant", async () => {
    const older = await file({ now: NOW - 1000 });
    const newer = await file();
    await file({ hash: 'hash-2' });
    await file({ operator: 'someone-else' });
    await file({ tenant: 'tenant-b' });
    await file({ now: NOW - 3_600_000 }); // expires at NOW

    const query = { operatorId: 'operator', tenantId: TENANT, operationHash: 'hash-1' };
    const found = await repo.findStepUpRequests({ ...query, limit: 2 });
    expect(found.map((row) => row.id)).toEqual([newer.id, older.id]);
    const open = { operatorId: 'operator', tenantId: TENANT, now: NOW };
    expect(await repo.countOpenStepUpRequests(open)).toBe(3);
    await repo.decideSingleStepRequest(decision(newer, 'boss'));
    expect(await repo.countOpenStepUpRequests(open)).toBe(2);
    // Another tenant's request is not found by its public ID
    expect(await repo.getStepUpRequestByPublicId(newer.public_request_id, 'tenant-b')).toBeNull();
  });

  it('finds many of a tenant’s requests at once, within the bound values D1 takes', async () => {
    const mine = await file();
    const theirs = await file({ tenant: 'tenant-b' });
    const unknown = Array.from({ length: 199 }, (_, n) => `apr_unknown_${n}`);
    const query = vi.spyOn(first, 'query');
    const found = await repo.getStepUpRequestsByPublicIds(
      [theirs.public_request_id, ...unknown, mine.public_request_id],
      TENANT
    );
    expect(found).toEqual([mine]);
    expect(query).toHaveBeenCalledTimes(3);
    for (const [, params] of query.mock.calls) expect(params?.length).toBeLessThanOrEqual(100);
    expect(await repo.getStepUpRequestsByPublicIds([], TENANT)).toEqual([]);
    expect(query).toHaveBeenCalledTimes(3);
  });

  const prepareLimited = (options: Filing = {}, maxOpen = 3) => {
    const { request, steps } = built(options);
    return repo.prepareStepUpApprovalRequest(request, steps, { maxOpen, now: options.now ?? NOW });
  };
  const stored = () =>
    first.query<{ id: string }>('SELECT id FROM approval_requests ORDER BY requested_at, id');

  it('stores the same row with the conditional insert as without it', async () => {
    const { request, statement } = prepareLimited();
    expect((await first.batch([statement]))[0].rowsAffected).toBe(1);
    const plain = await file({ hash: 'hash-2' });
    const read = async (id: string) =>
      first.queryOne<Record<string, unknown>>('SELECT * FROM approval_requests WHERE id = ?', [id]);
    const [conditional, reference] = [await read(request.id), await read(plain.id)];
    const own = [
      'id',
      'public_request_id',
      'investigation_id',
      'approvals_json',
      'reference_value',
      'scope_json',
      'scope_canonical',
      'created_at',
      'updated_at',
    ];
    const shared = (row: Record<string, unknown> | null) =>
      Object.fromEntries(Object.entries(row ?? {}).filter(([column]) => !own.includes(column)));
    expect(shared(conditional)).toEqual(shared(reference));
    expect(conditional?.reference_value).toBe('hash-1');
    const row = await repo.getStepUpRequestByPublicId(request.public_request_id, TENANT);
    expect(readAdminStepUpApproval(row as StepUpRequestRow)?.status).toBe('pending');
  });

  it('inserts a request only below the limit and only while none is open for the operation', async () => {
    const attempt = async (options: Filing, maxOpen?: number) =>
      (await first.batch([prepareLimited(options, maxOpen).statement]))[0].rowsAffected;
    expect(await attempt({ now: NOW - 3_600_000 })).toBe(1); // expires at NOW: no longer open
    const decided = await file({ hash: 'hash-3' });
    await repo.decideSingleStepRequest(decision(decided, 'boss'));
    await file({ operator: 'someone-else' });
    await file({ tenant: 'tenant-b' });

    expect(await attempt({}, 1)).toBe(1);
    expect(await attempt({})).toBe(0); // the same operation
    expect(await attempt({ hash: 'hash-2' }, 1)).toBe(0); // the limit
    expect(await attempt({ hash: 'hash-2' }, 2)).toBe(1);
    expect(await stored()).toHaveLength(6);
  });

  it('leaves one row of two filings prepared from the same read, over two connections', async () => {
    // Both saw no open request; one is for the same operation, then one for the last free place.
    for (const [hashes, maxOpen, total] of [
      [['hash-1', 'hash-1'], 3, 1],
      [['hash-2', 'hash-3'], 2, 2],
    ] as const) {
      const [one, two] = hashes.map((hash) => prepareLimited({ hash }, maxOpen).statement);
      const results = await Promise.all([first.batch([one]), second.batch([two])]);
      expect(results.map(([result]) => result.rowsAffected).sort()).toEqual([0, 1]);
      expect(await stored()).toHaveLength(total);
    }
  });

  it('shows the step to the existing approval readers', async () => {
    const row = await file();
    const steps = await new ApprovalRequestApprovalRepository(second).listApprovalsForRequest(
      row.id
    );
    expect(steps).toEqual([
      expect.objectContaining({
        approval_request_id: row.id,
        step_key: 'second_admin',
        status: 'pending',
        subject_id: null,
        notification_count: 0,
      }),
    ]);
  });

  it('lets exactly one of two concurrent deciders win', async () => {
    const row = await file();
    const results = await Promise.all([
      repo.decideSingleStepRequest(decision(row, 'boss-1')),
      otherRepo.decideSingleStepRequest(decision(row, 'boss-2', 'denied')),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(readAdminStepUpApproval(await reload(row))).toMatchObject(
      results[0]
        ? { status: 'approved', approverId: 'boss-1' }
        : { status: 'denied', approverId: 'boss-2' }
    );
  });

  it('loses to a cancellation, and to the deadline', async () => {
    const cancelled = await file();
    await otherRepo.cancelApprovalRequest(cancelled.id, NOW + 1, {
      subject_type: 'admin_user',
      subject_id: 'operator',
      reason_code: null,
      reason_note: null,
    });
    expect(await repo.decideSingleStepRequest(decision(cancelled, 'boss'))).toBe(false);

    const late = await file();
    expect(
      await repo.decideSingleStepRequest(decision(late, 'boss', 'approved', late.expires_at))
    ).toBe(false);
    expect((await reload(late)).status).toBe('pending');
    expect(
      await repo.decideSingleStepRequest(decision(late, 'boss', 'approved', late.expires_at - 1))
    ).toBe(true);
  });

  it('marks an approval used once', async () => {
    const row = await file();
    await repo.decideSingleStepRequest(decision(row, 'boss'));
    const approved = await reload(row);
    const results = await Promise.all([
      repo.markStepUsed(use(approved, NOW + 2000)),
      otherRepo.markStepUsed(use(approved, NOW + 2001)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const used = await reload(row);
    expect(readAdminStepUpApproval(used)?.usedAt).toBe(results[0] ? NOW + 2000 : NOW + 2001);
    expect(used).toMatchObject({ status: 'approved', decided_at: NOW + 1000 });
  });

  it('uses an approval only within its window, which may outlast the request', async () => {
    const row = await file();
    const decidedAt = row.expires_at - 1;
    await repo.decideSingleStepRequest(decision(row, 'boss', 'approved', decidedAt));
    const approved = await reload(row);
    expect(await repo.markStepUsed(use(approved, decidedAt + 900_000))).toBe(false);
    expect(await repo.markStepUsed(use(approved, decidedAt + 899_999))).toBe(true);
  });

  it('does not use a request that was never approved, or was cancelled after it', async () => {
    const row = await file();
    await repo.decideSingleStepRequest(decision(row, 'boss'));
    const approved = await reload(row);
    await otherRepo.cancelApprovalRequest(row.id, NOW + 1500, {
      subject_type: 'admin_user',
      subject_id: 'operator',
      reason_code: null,
      reason_note: null,
    });
    expect(await repo.markStepUsed(use(approved, NOW + 2000))).toBe(false);

    const pending = await file();
    expect(
      await repo.markStepUsed({
        id: pending.id,
        expectedApprovalsJson: pending.approvals_json,
        nextApprovalsJson: pending.approvals_json,
        decidedAfter: 0,
        now: NOW,
      })
    ).toBe(false);
  });

  it('shares one batch with other writes, and rolls back with them', async () => {
    const row = await file();
    const statement = decideSingleStepRequestStatement(decision(row, 'boss'));
    await expect(
      first.batch([
        statement,
        { sql: 'INSERT INTO approval_requests (id) VALUES (?)', params: ['incomplete'] },
      ])
    ).rejects.toThrow(/batch/u);
    expect((await reload(row)).status).toBe('pending');
    await first.batch([statement]);
    expect((await reload(row)).status).toBe('approved');
    const again = await second.batch([statement]);
    expect(again[0].rowsAffected).toBe(0);

    const approved = await reload(row);
    const used = await second.batch([markStepUsedStatement(use(approved, NOW + 2000))]);
    expect(used[0].rowsAffected).toBe(1);
  });
});
