import { afterEach, describe, expect, it, vi } from 'vitest';
import { callAt, storeHarness } from './store-mutation-harness';

afterEach(() => {
  vi.useRealTimers();
});

const storedEntry = {
  id: 'finding-1',
  message_job_id: 'job-1',
  finding_type: 'stuck_claim',
  severity: 'critical',
  status: 'open',
  safe_action: 'requeue',
  dangerous_action: 'drop',
  impact_json: '{"rows":2}',
  detected_at: 10,
  updated_at: 11,
  resolved_at: 12,
  applied_at: 13,
  applied_by: 'admin-1',
};

const jobWithFindingRow = {
  id: 'job-1',
  tenant_key: 'tkey-1',
  kind: 'retry_delivery',
  status: 'claimed',
  repair_findings_json: JSON.stringify([storedEntry]),
};

const findingRecord = {
  id: 'finding-1',
  messageJobId: 'job-1',
  findingType: 'stuck_claim',
  severity: 'critical',
  status: 'open',
  safeAction: 'requeue',
  dangerousAction: 'drop',
  impact: { rows: 2 },
  detectedAt: 10,
  updatedAt: 11,
  resolvedAt: 12,
  appliedAt: 13,
  appliedBy: 'admin-1',
  tenantKey: 'tkey-1',
  jobKind: 'retry_delivery',
  jobStatus: 'claimed',
};

describe('recordRepairFinding', () => {
  const base = {
    messageJobId: 'job-1',
    findingType: 'stuck_claim' as const,
    severity: 'error' as const,
  };

  it('writes an open finding into repair_findings_json with null optionals by default', async () => {
    const { store, execute } = storeHarness();
    const id = await store.recordRepairFinding({ ...base, id: 'finding-1', now: 500 });
    expect(id).toBe('finding-1');
    const { sql, params } = callAt(execute);
    expect(sql).toContain('UPDATE logging_message_jobs');
    expect(sql).toContain('SET repair_findings_json = ?, updated_at = ?');
    expect(params[1]).toBe(500);
    expect(params[2]).toBe('job-1');
    expect(JSON.parse(String(params[0]))).toEqual([
      {
        id: 'finding-1',
        message_job_id: 'job-1',
        finding_type: 'stuck_claim',
        severity: 'error',
        status: 'open',
        safe_action: null,
        dangerous_action: null,
        impact_json: null,
        detected_at: 500,
        updated_at: 500,
        resolved_at: null,
        applied_at: null,
        applied_by: null,
      },
    ]);
  });

  it('writes every given field, and an empty impact as null', async () => {
    const { store, execute } = storeHarness();
    await store.recordRepairFinding({
      ...base,
      id: 'finding-2',
      status: 'safe_repaired',
      safeAction: 'requeue',
      dangerousAction: 'drop',
      impact: { rows: 2 },
      now: 500,
    });
    await store.recordRepairFinding({ ...base, id: 'finding-3', impact: {}, now: 500 });
    expect(JSON.parse(String(callAt(execute, 0).params[0]))).toEqual([
      {
        id: 'finding-2',
        message_job_id: 'job-1',
        finding_type: 'stuck_claim',
        severity: 'error',
        status: 'safe_repaired',
        safe_action: 'requeue',
        dangerous_action: 'drop',
        impact_json: '{"rows":2}',
        detected_at: 500,
        updated_at: 500,
        resolved_at: null,
        applied_at: null,
        applied_by: null,
      },
    ]);
    const secondFindings = JSON.parse(String(callAt(execute, 1).params[0])) as Array<{
      impact_json: string | null;
    }>;
    expect(secondFindings[0].impact_json).toBeNull();
  });

  it('names a finding at the given time, or now', async () => {
    const { store } = storeHarness();
    expect(await store.recordRepairFinding({ ...base, now: 0x0123456789ab })).toMatch(
      /^rw_01234567-89ab-7/
    );
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0x0123456789ab));
    const { store: second, execute } = storeHarness();
    expect(await second.recordRepairFinding(base)).toMatch(/^rw_01234567-89ab-7/);
    const writtenList = JSON.parse(String(callAt(execute).params[0])) as Array<{
      detected_at: number;
      updated_at: number;
    }>;
    const written = writtenList[0];
    expect([written.detected_at, written.updated_at]).toEqual([0x0123456789ab, 0x0123456789ab]);
  });
});

describe('listRepairFindings', () => {
  it('queries jobs with non-empty repair_findings_json and maps the rows', async () => {
    const { store, query } = storeHarness();
    query.mockResolvedValueOnce([jobWithFindingRow]);
    expect(await store.listRepairFindings()).toStrictEqual([findingRecord]);
    await store.listRepairFindings({});
    for (const index of [0, 1]) {
      const { sql, params } = callAt(query, index);
      expect(sql).toContain('FROM logging_message_jobs');
      expect(sql).toContain("WHERE repair_findings_json <> '[]'");
      expect(params).toEqual([]);
    }
  });

  it('applies SQL job filters and TypeScript finding filters', async () => {
    const { store, query } = storeHarness();
    query.mockResolvedValue([jobWithFindingRow]);
    expect(await store.listRepairFindings({ tenantKey: 'tkey-1' })).toStrictEqual([findingRecord]);
    expect(callAt(query, 0).sql).toContain('AND tenant_key = ?');
    expect(callAt(query, 0).params).toEqual(['tkey-1']);

    await store.listRepairFindings({ tenantKey: null });
    expect(callAt(query, 1).sql).toContain('AND tenant_key IS NULL');

    await store.listRepairFindings({ messageJobId: 'job-1' });
    expect(callAt(query, 2).sql).toContain('AND id = ?');
    expect(callAt(query, 2).params).toEqual(['job-1']);

    expect(await store.listRepairFindings({ status: 'ignored' })).toEqual([]);
    expect(await store.listRepairFindings({ severity: 'info' })).toEqual([]);
    expect(await store.listRepairFindings({ findingType: 'expired_queued' })).toEqual([]);
  });

  it('sorts by severity rank, detected_at desc, and id desc before slicing', async () => {
    const { store, query } = storeHarness();
    query.mockResolvedValueOnce([
      {
        ...jobWithFindingRow,
        repair_findings_json: JSON.stringify([
          { ...storedEntry, id: 'f-warn', severity: 'warning', detected_at: 100 },
          { ...storedEntry, id: 'f-crit-old', severity: 'critical', detected_at: 10 },
          { ...storedEntry, id: 'f-crit-new', severity: 'critical', detected_at: 20 },
        ]),
      },
    ]);
    const list = await store.listRepairFindings({ limit: 2, offset: 0 });
    expect(list.map((item) => item.id)).toEqual(['f-crit-new', 'f-crit-old']);
  });
});

describe('getRepairFinding and markRepairFindingApplied', () => {
  it('reads a finding with its job by id', async () => {
    const { store, query } = storeHarness();
    query.mockResolvedValueOnce([jobWithFindingRow]);
    expect(await store.getRepairFinding('finding-1')).toStrictEqual(findingRecord);
    query.mockResolvedValueOnce([jobWithFindingRow]);
    expect(await store.getRepairFinding('missing')).toBeNull();
  });

  it('reads an absent impact as null', async () => {
    const { store, query } = storeHarness();
    query.mockResolvedValueOnce([
      {
        ...jobWithFindingRow,
        repair_findings_json: JSON.stringify([{ ...storedEntry, impact_json: null }]),
      },
    ]);
    expect(await store.getRepairFinding('finding-1')).toMatchObject({ impact: null });
  });

  it('resolves only an open finding', async () => {
    const { store, query, execute } = storeHarness();
    query.mockResolvedValueOnce([jobWithFindingRow]);
    expect(
      await store.markRepairFindingApplied({
        id: 'finding-1',
        status: 'dangerous_applied',
        appliedBy: 'admin-1',
        now: 700,
      })
    ).toBe(true);
    const { sql, params } = callAt(execute);
    expect(sql).toContain('UPDATE logging_message_jobs');
    expect(sql).toContain('SET repair_findings_json = ?, updated_at = ?');
    expect(params[1]).toBe(700);
    expect(params[2]).toBe('job-1');
    const updatedFindings = JSON.parse(String(params[0])) as Array<Record<string, unknown>>;
    expect(updatedFindings[0]).toMatchObject({
      id: 'finding-1',
      status: 'dangerous_applied',
      updated_at: 700,
      resolved_at: 700,
      applied_at: 700,
      applied_by: 'admin-1',
    });

    query.mockResolvedValueOnce([
      {
        ...jobWithFindingRow,
        repair_findings_json: JSON.stringify([{ ...storedEntry, status: 'safe_repaired' }]),
      },
    ]);
    expect(
      await store.markRepairFindingApplied({
        id: 'finding-1',
        status: 'ignored',
        appliedBy: 'admin-1',
        now: 800,
      })
    ).toBe(false);
  });
});
