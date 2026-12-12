/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any -- admin API response bodies and hono/vi fakes are untyped in these route tests */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auditWrite = vi.hoisted(() => vi.fn(async () => 'audit_1'));
vi.mock('../admin-shared', async (original) => ({
  ...(await original<typeof import('../admin-shared')>()),
  writeAdminAuditLog: auditWrite,
}));

const stepUp = vi.hoisted(() => vi.fn(async (..._args: any[]): Promise<Response | null> => null));
vi.mock('../admin-step-up-gate', () => ({
  requireAdminStepUp: stepUp,
  refuseAdminFreshAuth: vi.fn(async () => null),
}));

const mockAdapter = vi.hoisted(() => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
  batch: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  const statusByCode: Record<string, number> = {
    [actual.AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS]: 403,
    [actual.AR_ERROR_CODES.ADMIN_INVALID_REQUEST]: 400,
    [actual.AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND]: 404,
    [actual.AR_ERROR_CODES.ADMIN_CONFLICT]: 409,
    [actual.AR_ERROR_CODES.INTERNAL_ERROR]: 500,
  };
  return {
    ...actual,
    requireAdminDatabaseAdapter: vi.fn(() => mockAdapter),
    requireDedicatedAdminDatabaseAdapter: vi.fn(() => mockAdapter),
    getTenantIdFromContext: vi.fn((c: { get: (key: string) => unknown }) => c.get('tenantId')),
    createErrorResponse: vi.fn(
      (
        c: { json: (body: unknown, status?: number) => Response },
        errorCode: string,
        options?: { extensions?: Record<string, unknown> }
      ) =>
        c.json({ error: errorCode, ...(options?.extensions ?? {}) }, statusByCode[errorCode] ?? 500)
    ),
  };
});

import { ADMIN_PERMISSIONS, AR_ERROR_CODES } from '@authrim/ar-lib-core';
import { deriveTenantKeyFromTenantId } from '@authrim/ar-lib-logging/contract';
import { createApp, installMessageJobStore, resetAdapter } from './logging-control-a-harness';
import { must } from './helpers/must';

const RUN = ADMIN_PERMISSIONS.ADMIN_LOGGING_REPAIR_RUN;
const ROOT_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
type Body = Record<string, any>;

let archive: { put: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
let queueSend: ReturnType<typeof vi.fn>;
let tenantKey: string;

async function apply(
  body: unknown = {},
  opts: { platform?: boolean; perms?: string[]; bucket?: boolean } = {}
) {
  const res = await createApp(opts.perms ?? [RUN], { platform: opts.platform ?? false }).request(
    '/api/admin/logging-policies/message-job-repair-findings/apply-safe',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    {
      DB_ADMIN: {},
      OBJECT_ENCRYPTION_ROOT_KEY: ROOT_KEY,
      ...(opts.bucket === false ? {} : { AUDIT_ARCHIVE: archive }),
      LOGGING_MESSAGE_QUEUE: { send: queueSend },
      LOGGING_MESSAGE_BULK_QUEUE: { send: queueSend },
    }
  );
  return { status: res.status, body: await res.json<Body>() };
}

const findingRow = (extra: Record<string, unknown> = {}) => ({
  id: 'fnd_1',
  message_job_id: 'lmj_parent',
  finding_type: 'missing_export_part',
  severity: 'error',
  status: 'open',
  safe_action: 'rebuild_export_partition',
  dangerous_action: null,
  impact_json: JSON.stringify({ export_job_id: 'exp_1' }),
  detected_at: 1,
  updated_at: 2,
  resolved_at: null,
  applied_at: null,
  applied_by: null,
  tenant_key: null,
  job_kind: 'export_build',
  job_status: 'failed',
  ...extra,
});

const exportRow = (extra: Record<string, unknown> = {}) => ({
  id: 'exp_1',
  tenant_key: 'tk_export',
  log_type: 'audit',
  plane: 'archive',
  format: 'jsonl',
  status: 'failed',
  artifact_object_ref: null,
  manifest_object_ref: null,
  checksum_sha256: null,
  record_count: 0,
  byte_count: 0,
  requested_by: 'admin-1',
  error_class: 'part_missing',
  filter_json: null,
  created_at: 1,
  updated_at: 2,
  completed_at: null,
  expires_at: null,
  ...extra,
});

function findingsToParentJobs(items: Array<Record<string, unknown>>) {
  return items.map((item) => ({
    id: typeof item.message_job_id === 'string' ? item.message_job_id : 'lmj_parent',
    tenant_key: item.tenant_key ?? null,
    kind: item.job_kind ?? 'export_build',
    status: item.job_status ?? 'failed',
    repair_findings_json: JSON.stringify([item]),
  }));
}

function world(rows: {
  finding?: Record<string, unknown>;
  findings?: Array<Record<string, unknown>>;
  exportJob?: unknown;
}) {
  const parentRows = rows.finding
    ? findingsToParentJobs([rows.finding])
    : rows.findings
      ? findingsToParentJobs(rows.findings)
      : [];
  return installMessageJobStore(mockAdapter, {
    one: [
      {
        match: /FROM admin_jobs[\s\S]*job_type = 'logging_export'/,
        result: rows.exportJob ?? null,
      },
    ],
    many: [{ match: /FROM logging_message_jobs[\s\S]*repair_findings_json/, result: parentRows }],
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetAdapter(mockAdapter);
  auditWrite.mockReset().mockResolvedValue('audit_1');
  archive = { put: vi.fn().mockResolvedValue({}), get: vi.fn() };
  queueSend = vi.fn().mockResolvedValue(undefined);
  tenantKey = await deriveTenantKeyFromTenantId('tenant-a');
});

describe('POST /message-job-repair-findings/apply-safe', () => {
  it('requires the repair run permission', async () => {
    const res = await apply({}, { perms: [] });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  });

  it('lists open missing_export_part findings by default, honouring the clamped limit', async () => {
    const manyOpen = Array.from({ length: 60 }, (_, idx) =>
      findingRow({
        id: `fnd_${idx}`,
        message_job_id: `lmj_${idx}`,
        impact_json: null,
      })
    );
    world({ findings: manyOpen });
    const none = await apply({}, { platform: true });
    expect(none.body.result.skipped_count).toBe(25);
    const listing = must(
      mockAdapter.query.mock.calls.find(([s]) => String(s).includes('repair_findings_json'))
    );
    expect(listing[0]).toContain("WHERE repair_findings_json <> '[]'");
    for (const [limit, expected] of [
      [500, 50],
      [7, 7],
      [0, 25],
      [1.5, 25],
    ] as const) {
      const res = await apply({ limit }, { platform: true });
      expect(res.body.result.skipped_count).toBe(expected);
    }
    world({});
    await apply({}, { platform: true });
    expect(auditWrite).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'logging.message_job_repair.apply_safe',
        resourceType: 'logging_message_repair_finding',
        resourceId: 'bulk-safe-repair',
        severity: 'info',
        metadata: { requested_finding_id: null, applied_count: 0, skipped_count: 0 },
      })
    );
  });

  it('looks up a single finding by id and ignores unknown ones', async () => {
    world({});
    const res = await apply({ finding_id: ' fnd_9 ' }, { platform: true });
    expect(res.body.result.applied_count).toBe(0);
    expect(
      mockAdapter.query.mock.calls.some(([s]) => String(s).includes('repair_findings_json'))
    ).toBe(true);
    expect(auditWrite).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ resourceId: 'fnd_9' })
    );
  });

  it('refuses findings from another tenant', async () => {
    world({ finding: findingRow({ tenant_key: 'other' }) });
    const res = await apply({ finding_id: 'fnd_1' });
    expect(res.status).toBe(403);
    expect(res.body.details.permission.reason).toBe('tenant_key_scope_mismatch');
    expect(mockAdapter.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['non-open finding', { status: 'ignored' }, 'not_safe_rebuild_candidate'],
    ['other type', { finding_type: 'stuck_claim' }, 'not_safe_rebuild_candidate'],
    ['other action', { safe_action: 'something_else' }, 'not_safe_rebuild_candidate'],
  ])('skips a %s', async (_n, extra, reason) => {
    world({ finding: findingRow({ tenant_key: tenantKey, ...extra }) });
    const res = await apply({ finding_id: 'fnd_1' });
    expect(res.status).toBe(200);
    expect(res.body.result.skipped).toEqual([
      {
        id: 'fnd_1',
        reason,
        status: (extra as Body).status ?? 'open',
        finding_type: (extra as Body).finding_type ?? 'missing_export_part',
      },
    ]);
    expect(res.body.result.applied_count).toBe(0);
  });

  it('skips findings without an export job id or whose export job is gone', async () => {
    for (const impact of [
      null,
      '{}',
      JSON.stringify({ export_job_id: '' }),
      JSON.stringify({ export_job_id: 5 }),
    ]) {
      world({ finding: findingRow({ tenant_key: tenantKey, impact_json: impact }) });
      const res = await apply({ finding_id: 'fnd_1' });
      expect(res.body.result.skipped).toEqual([{ id: 'fnd_1', reason: 'export_job_id_missing' }]);
    }
    world({ finding: findingRow({ tenant_key: tenantKey }) });
    const missing = await apply({ finding_id: 'fnd_1' });
    expect(missing.body.result.skipped).toEqual([
      { id: 'fnd_1', reason: 'export_job_not_found', export_job_id: 'exp_1' },
    ]);
  });

  it('rebuilds a standard catalog export as a default-lane plan job', async () => {
    const store = world({
      finding: findingRow({ tenant_key: tenantKey }),
      exportJob: exportRow({ expires_at: 5_000_000 }),
    });
    const res = await apply({ finding_id: 'fnd_1' });
    expect(res.status).toBe(200);
    expect(res.body.result).toMatchObject({ applied_count: 1, skipped_count: 0 });
    const applied = res.body.result.applied[0];
    expect(applied).toMatchObject({
      id: 'fnd_1',
      export_job_id: 'exp_1',
      queued: true,
      queue_binding: 'LOGGING_MESSAGE_QUEUE',
    });
    expect(applied.message_job_id).toMatch(/^lmj_/);
    expect(applied.payload_object_ref).toEqual(expect.any(String));
    const job = store.inserts[0];
    expect(job).toMatchObject({
      kind: 'export_build',
      lane: 'default',
      criticality: 'standard',
      priority: 10,
      tenant_key: 'tk_export',
      topology_type: 'unknown',
      scope_type: 'tenant',
      scope_id: 'tk_export',
      scope_key: 'tenant:tk_export',
      source_type: 'payload_object',
      source_id: 'exp_1',
      parent_job_id: 'lmj_parent',
      depth: 1,
      payload_type: 'export_build',
      max_attempts: 5,
      requested_by: 'admin-1',
      reason: 'repair:fnd_1:rebuild_export_partition',
      expires_at: 5_000_000,
    });
    expect(job.idempotency_key).toMatch(/^repair:fnd_1:exp_1:\d+$/);
    expect(JSON.parse(job.attempt_policy_json as string)).toEqual({
      maxAttempts: 5,
      leaseTimeoutMs: 600000,
    });
    expect(Number(job.dedupe_until) - Number(job.created_at)).toBe(24 * 60 * 60 * 1000);
    const message = queueSend.mock.calls[0][0];
    expect(message).toMatchObject({
      payload_type: 'export_build',
      export_job_id: 'exp_1',
      phase: 'plan',
      partition_strategy: 'time_bucket_shard',
      tenant_key: 'tk_export',
      lane: 'default',
      requested_by: 'admin-1',
      message_job_id: applied.message_job_id,
    });
    expect(message.snapshot_cutoff_at).toBe(message.created_at);
    const buildUpdate = must(
      mockAdapter.execute.mock.calls.find(([s]) =>
        String(s).includes('SET export_job_id = ?, export_builds_json = ?')
      )
    );
    expect(buildUpdate[1][0]).toBe('exp_1');
    const savedBuild = JSON.parse(buildUpdate[1][1])[0];
    expect(savedBuild).toMatchObject({
      message_job_id: applied.message_job_id,
      export_job_id: 'exp_1',
      phase: 'plan',
      partition_strategy: 'time_bucket_shard',
      partition_key: null,
      partition_index: 0,
      partition_count: 1,
      snapshot_cutoff_at: message.snapshot_cutoff_at,
      cleanup_status: 'not_required',
    });
    expect(JSON.parse(savedBuild.metadata_json)).toEqual({
      filters: {},
      repair_finding_id: 'fnd_1',
    });
    const statusUpdate = must(
      mockAdapter.execute.mock.calls.find(([s]) => String(s).includes('UPDATE admin_jobs'))
    );
    expect(statusUpdate[1]).toEqual(['queued', expect.any(Number), 'exp_1']);
    const marked = must(
      mockAdapter.execute.mock.calls.find(([s]) =>
        String(s).includes('SET repair_findings_json = ?')
      )
    );
    expect(JSON.parse(marked[1][0])[0]).toMatchObject({
      id: 'fnd_1',
      status: 'safe_repaired',
      applied_by: 'admin-1',
    });
    expect(auditWrite).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        severity: 'warn',
        resourceId: 'fnd_1',
        metadata: { requested_finding_id: 'fnd_1', applied_count: 1, skipped_count: 0 },
      })
    );
  });

  it('defaults the job expiry to a week when the export has none', async () => {
    const store = world({ finding: findingRow({ tenant_key: tenantKey }), exportJob: exportRow() });
    await apply({ finding_id: 'fnd_1' });
    const job = store.inserts[0];
    expect(Number(job.expires_at) - Number(job.created_at)).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it.each([
    [
      'include_payload object',
      { filter_json: { include_payload: true } },
      'bulk',
      0,
      'time_bucket_shard',
      'LOGGING_MESSAGE_BULK_QUEUE',
    ],
    [
      'record_index JSON string',
      { filter_json: JSON.stringify({ source: 'record_index' }) },
      'bulk',
      0,
      'query_page',
      'LOGGING_MESSAGE_BULK_QUEUE',
    ],
    [
      'sensitive_detail plane',
      { plane: 'sensitive_detail' },
      'default',
      100,
      'chunk_index',
      'LOGGING_MESSAGE_QUEUE',
    ],
    [
      'sensitive detail with record_index',
      {
        plane: 'sensitive_detail',
        filter_json: JSON.stringify({ source: 'record_index', include_payload: true }),
      },
      'bulk',
      100,
      'chunk_index',
      'LOGGING_MESSAGE_BULK_QUEUE',
    ],
  ])('plans %s', async (_n, extra, lane, priority, strategy, binding) => {
    const store = world({
      finding: findingRow({ tenant_key: tenantKey }),
      exportJob: exportRow(extra),
    });
    const res = await apply({ finding_id: 'fnd_1' });
    expect(res.status).toBe(200);
    expect(store.inserts[0]).toMatchObject({
      lane,
      priority,
      criticality: (extra as Body).plane === 'sensitive_detail' ? 'critical' : 'standard',
    });
    expect(queueSend.mock.calls[0][0]).toMatchObject({ lane, partition_strategy: strategy });
    expect(res.body.result.applied[0].queue_binding).toBe(binding);
  });

  it('ignores unusable filter_json values and uses the tenant key from the filters when present', async () => {
    for (const filter_json of ['not json', '[1,2]', '   ', '"str"']) {
      const store = world({
        finding: findingRow({ tenant_key: tenantKey }),
        exportJob: exportRow({ filter_json }),
      });
      const res = await apply({ finding_id: 'fnd_1' });
      expect(res.status).toBe(200);
      expect(store.inserts[0].lane).toBe('default');
      const buildUpdate = must(
        mockAdapter.execute.mock.calls.find(([s]) =>
          String(s).includes('SET export_job_id = ?, export_builds_json = ?')
        )
      );
      expect(JSON.parse(JSON.parse(buildUpdate[1][1])[0].metadata_json).filters).toEqual({});
      mockAdapter.execute.mockClear();
    }
    const store = world({
      finding: findingRow({ tenant_key: tenantKey }),
      exportJob: exportRow({ filter_json: { tenant_key: 'tk_filter', note: 'x' } }),
    });
    await apply({ finding_id: 'fnd_1' });
    expect(store.inserts[0]).toMatchObject({ tenant_key: 'tk_filter', scope_id: 'tk_filter' });
    expect(must(queueSend.mock.calls.at(-1))[0].tenant_key).toBe('tk_filter');
  });

  it('uses platform scope for exports without a tenant key', async () => {
    const store = world({ finding: findingRow(), exportJob: exportRow({ tenant_key: null }) });
    const res = await apply({ finding_id: 'fnd_1' }, { platform: true });
    expect(res.status).toBe(200);
    expect(store.inserts[0]).toMatchObject({
      scope_type: 'platform',
      scope_id: null,
      scope_key: 'platform',
      topology_type: 'platform',
    });
  });

  it('fails with 500 when no payload bucket is configured or a write fails', async () => {
    world({ finding: findingRow({ tenant_key: tenantKey }), exportJob: exportRow() });
    expect((await apply({ finding_id: 'fnd_1' }, { bucket: false })).status).toBe(500);
    expect(mockAdapter.execute).not.toHaveBeenCalled();
    archive.put.mockRejectedValue(new Error('r2'));
    expect((await apply({ finding_id: 'fnd_1' })).status).toBe(500);
  });
});
