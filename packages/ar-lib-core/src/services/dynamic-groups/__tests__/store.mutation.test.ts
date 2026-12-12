import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prepareMock = vi.hoisted(() => vi.fn());
vi.mock('../../log-iceberg-core-publication', () => ({
  prepareCoreLogPublication: prepareMock,
}));

import type { DatabaseAdapter } from '../../../db';
import { DynamicGroupStore } from '../store';
import { compileGroups } from '../engine';
import { BUILTIN_GROUP_FIELDS, type GroupPlan, type ServiceGroup } from '../model';
import {
  NOW,
  PRIMARY,
  TENANT,
  USER,
  group,
  groups,
  plan,
  publication,
  type FakeState,
} from './store.fixtures';

interface ConsolidatedAuditArg {
  sourceDataset: string;
  eventAt: number;
  overview: { action: string; subject_id: string | null };
  row: {
    id: string;
    tenant_id: string;
    event_category: string;
    event_type: string;
    subject_id: string | null;
    payload_json: string;
    event_at: number;
    created_at: number;
  };
}
function auditArgOf(mock: { mock: { calls: unknown[][] } }, call = 0): ConsolidatedAuditArg {
  return mock.mock.calls[call][2] as ConsolidatedAuditArg;
}
function makeDb(over: Partial<FakeState> = {}) {
  const state: FakeState = {
    catalogRow: { revision: 3, plan_json: JSON.stringify(plan) },
    resultRow: null,
    writeToken: 'echo',
    publicationState: 'committed',
    claimRows: 1,
    batchRows: 1,
    calls: [],
    lastToken: null,
    ...over,
  };
  const db = {
    getType: () => 'd1',
    queryOne: vi.fn(async (sql: string, params?: unknown[], options?: unknown) => {
      state.calls.push({ kind: 'queryOne', sql, params, options });
      if (sql.startsWith('SELECT revision, plan_json')) return state.catalogRow;
      if (sql.includes("namespace = 'policy_rules_version'"))
        return state.authorizationVersion == null ? null : { version: state.authorizationVersion };
      if (sql.startsWith('SELECT write_token')) {
        if (state.writeToken === 'echo') return { write_token: state.lastToken };
        return state.writeToken === null ? null : { write_token: state.writeToken };
      }
      if (sql.startsWith('SELECT iceberg_state AS state FROM core_audit_events')) {
        return state.publicationState === null ? null : { state: state.publicationState };
      }
      throw new Error(`unexpected queryOne: ${sql}`);
    }),
    execute: vi.fn(async (sql: string, params?: unknown[]) => {
      state.calls.push({ kind: 'execute', sql, params });
      return { rowsAffected: 1 };
    }),
    batch: vi.fn(async (statements: Array<{ sql?: string; params?: unknown[] }>) => {
      state.calls.push({ kind: 'batch', statements });
      const saveBatch =
        statements.length >= 2 &&
        Array.isArray(statements[1].params) &&
        !!statements[1].sql?.startsWith('UPDATE dynamic_group_rules SET revision');
      if (saveBatch) state.lastToken = String(statements[1].params?.[2]);
      return statements.map(() => ({ rowsAffected: state.batchRows }));
    }),
  };
  return { db: db as unknown as DatabaseAdapter, raw: db, state };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  prepareMock.mockReset();
  let n = 0;
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => `uuid-${++n}`);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('constructor', () => {
  it('rejects empty and whitespace-only tenant ids', () => {
    const { db } = makeDb();
    expect(() => new DynamicGroupStore(db, '')).toThrow('group_tenant_required');
    expect(() => new DynamicGroupStore(db, '   ')).toThrow('group_tenant_required');
    expect(new DynamicGroupStore(db, 'x').tenantId).toBe('x');
  });
});

describe('prepareAudit', () => {
  const input = {
    id: 'audit-1',
    userId: USER,
    ruleVersion: 5,
    generation: 6,
    eventType: 'manual',
    detail: { a: 1 },
    createdAt: 42,
  };

  it('requires a publication context bound to the same tenant', async () => {
    const { db } = makeDb();
    await expect(new DynamicGroupStore(db, TENANT).prepareAudit(input)).rejects.toThrow(
      'group_audit_publication_context_required'
    );
    const other = { ...publication, source: { tenantId: 'other' } as never };
    await expect(new DynamicGroupStore(db, TENANT, other).prepareAudit(input)).rejects.toThrow(
      'group_audit_publication_context_required'
    );
    expect(prepareMock).not.toHaveBeenCalled();
  });

  it('builds the exact core publication request from explicit inputs', async () => {
    const { db } = makeDb();
    prepareMock.mockResolvedValue('prepared');
    const result = await new DynamicGroupStore(db, TENANT, publication).prepareAudit(input);
    expect(result).toBe('prepared');
    expect(prepareMock).toHaveBeenCalledTimes(1);
    expect(prepareMock).toHaveBeenCalledWith(publication.env, db, {
      source: publication.source,
      tenantId: TENANT,
      sourceDataset: 'core.core_audit_events',
      logType: 'audit',
      eventAt: 42,
      expiresAt: null,
      overview: { action: 'manual', subject_id: USER },
      row: {
        id: 'audit-1',
        tenant_id: TENANT,
        event_category: 'dynamic_group',
        event_type: 'manual',
        subject_id: USER,
        payload_json: JSON.stringify({
          user_id: USER,
          rule_version: 5,
          generation: 6,
          a: 1,
        }),
        event_at: 42,
        created_at: 42,
      },
    });
  });

  it('defaults id and timestamp and maps an empty user id to a null subject', async () => {
    const { db } = makeDb();
    prepareMock.mockResolvedValue({});
    await new DynamicGroupStore(db, TENANT, publication).prepareAudit({
      userId: '',
      ruleVersion: 1,
      generation: 0,
      eventType: 'evaluation',
      detail: {},
    });
    const arg = auditArgOf(prepareMock);
    expect(arg.eventAt).toBe(NOW);
    expect(arg.overview).toEqual({ action: 'evaluation', subject_id: null });
    expect(arg.row.id).toBe('uuid-1');
    expect(arg.row.created_at).toBe(NOW);
    expect(arg.row.subject_id).toBeNull();
    expect(JSON.parse(arg.row.payload_json)).toEqual({
      user_id: '',
      rule_version: 1,
      generation: 0,
    });
  });
});

describe('finishAudit', () => {
  const prepared = (dispatch = vi.fn(async () => undefined)) =>
    ({ publicationId: 'pub-9', dispatch }) as never;

  it('dispatches once the publication is committed or published', async () => {
    for (const s of ['committed', 'published']) {
      const { db, raw, state } = makeDb({ publicationState: s });
      const dispatch = vi.fn(async () => undefined);
      await new DynamicGroupStore(db, TENANT).finishAudit(prepared(dispatch));
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(raw.queryOne).toHaveBeenCalledWith(
        'SELECT iceberg_state AS state FROM core_audit_events WHERE id=? AND tenant_id=?',
        ['pub-9', TENANT],
        PRIMARY
      );
      expect(state.calls).toHaveLength(1);
    }
  });

  it('throws the default or supplied conflict code without dispatching otherwise', async () => {
    for (const s of [null, 'aborted', 'prepared', 'COMMITTED']) {
      const { db } = makeDb({ publicationState: s });
      const dispatch = vi.fn(async () => undefined);
      const store = new DynamicGroupStore(db, TENANT);
      await expect(store.finishAudit(prepared(dispatch))).rejects.toThrow('group_version_conflict');
      await expect(store.finishAudit(prepared(dispatch), 'custom_code')).rejects.toThrow(
        'custom_code'
      );
      expect(dispatch).not.toHaveBeenCalled();
    }
  });
});

describe('catalog', () => {
  it('returns null when absent and queries with the tenant under primary consistency', async () => {
    const { db, raw } = makeDb({ catalogRow: null });
    expect(await new DynamicGroupStore(db, TENANT).catalog()).toBeNull();
    expect(raw.queryOne).toHaveBeenCalledWith(
      'SELECT revision, plan_json, revisions_json FROM dynamic_group_rules WHERE tenant_id = ?',
      [TENANT],
      PRIMARY
    );
  });

  it('parses the plan and coerces the revision to a number', async () => {
    const { db } = makeDb({ catalogRow: { revision: '7', plan_json: JSON.stringify(plan) } });
    const catalog = await new DynamicGroupStore(db, TENANT).catalog();
    expect(catalog).toEqual({ revision: 7, plan });
  });

  it('rejects a plan stored for a different tenant', async () => {
    const other: GroupPlan = { ...plan, tenantId: 'other' };
    const { db } = makeDb({ catalogRow: { revision: 1, plan_json: JSON.stringify(other) } });
    await expect(new DynamicGroupStore(db, TENANT).catalog()).rejects.toThrow(
      'group_tenant_mismatch'
    );
  });
});

function sizedGroups(count: number, lastDescription: number): ServiceGroup[] {
  return Array.from({ length: count }, (_, i) =>
    group(`G${i}`, null, {
      displayName: 'n'.repeat(200),
      description: 'd'.repeat(i === count - 1 ? lastDescription : 2000),
    })
  );
}
const jsonBytes = (gs: ServiceGroup[]) =>
  new TextEncoder().encode(JSON.stringify(compileGroups(TENANT, gs, BUILTIN_GROUP_FIELDS))).length;

/** Finds a group set whose compiled plan serializes to exactly `target` bytes. */
function groupsWithPlanBytes(target: number): ServiceGroup[] {
  for (let count = 100; count <= 256; count++) {
    const empty = jsonBytes(sizedGroups(count, 0));
    if (empty + 2000 >= target) {
      const gs = sizedGroups(count, target - empty);
      expect(jsonBytes(gs)).toBe(target);
      return gs;
    }
  }
  throw new Error('cannot size groups');
}

describe('save', () => {
  it('rejects non-integer, negative and unsafe expected revisions before touching storage', async () => {
    const { db, state } = makeDb();
    const store = new DynamicGroupStore(db, TENANT);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      await expect(store.save(groups, BUILTIN_GROUP_FIELDS, bad, 'actor')).rejects.toThrow(
        'group_version_invalid'
      );
    }
    // Invalid input is reported before the (also invalid) groups are compiled.
    await expect(
      store.save([group('bad id', null)], BUILTIN_GROUP_FIELDS, -1, 'actor')
    ).rejects.toThrow('group_version_invalid');
    expect(state.calls).toHaveLength(0);
  });

  it('compiles groups before reading the catalog', async () => {
    const { db, state } = makeDb();
    await expect(
      new DynamicGroupStore(db, TENANT).save(
        [group('bad id', null)],
        BUILTIN_GROUP_FIELDS,
        3,
        'actor'
      )
    ).rejects.toThrow('group_identity_invalid');
    expect(state.calls).toHaveLength(0);
  });

  it('rejects when the stored revision differs from the expected one', async () => {
    for (const [row, expected] of [
      [null, 1],
      [{ revision: 3, plan_json: JSON.stringify(plan) }, 2],
      [{ revision: 3, plan_json: JSON.stringify(plan) }, 4],
      [{ revision: 3, plan_json: JSON.stringify(plan) }, 0],
    ] as const) {
      const { db, raw } = makeDb({ catalogRow: row });
      await expect(
        new DynamicGroupStore(db, TENANT).save(groups, BUILTIN_GROUP_FIELDS, expected, 'actor')
      ).rejects.toThrow('group_version_conflict');
      expect(raw.batch).not.toHaveBeenCalled();
    }
  });

  it('creates the first revision from an empty catalog with the exact batch', async () => {
    const { db, raw } = makeDb({ catalogRow: null });
    const result = await new DynamicGroupStore(db, TENANT).save(
      groups,
      BUILTIN_GROUP_FIELDS,
      0,
      'actor-1'
    );
    expect(result).toEqual({ revision: 1, plan });
    expect(raw.batch).toHaveBeenCalledTimes(1);
    const json = JSON.stringify(plan);
    const revisionsJson = JSON.stringify([
      { revision: 1, plan_json: json, actor_id: 'actor-1', created_at: NOW },
    ]);
    const statements = raw.batch.mock.calls[0][0] as Array<{ sql: string; params: unknown[] }>;
    // One canonical `groups` upsert per catalog group, fenced by the same write token.
    // ...and, last, the raise of the tenant authorization version, fenced by the token as well.
    expect(statements).toHaveLength(3 + groups.length);
    expect(statements.at(-1)?.sql).toContain('INSERT INTO core_coordination_state');
    expect(statements.at(-1)?.params).toEqual([TENANT, NOW, NOW, TENANT, 'uuid-1']);
    expect(statements.slice(2, -1).map((s) => s.params[0])).toEqual(groups.map((g) => g.id));
    for (const statement of statements.slice(2, -1)) {
      expect(statement.sql).toContain(`INSERT INTO "groups"`);
      expect(statement.params.slice(-2)).toEqual([TENANT, 'uuid-1']);
    }
    expect(statements.slice(0, 2)).toEqual([
      {
        sql: `INSERT INTO dynamic_group_rules(tenant_id, revision, plan_json, write_token, revisions_json, created_at, updated_at) SELECT ?, 0, '{}', '', '[]', CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE NOT EXISTS (SELECT 1 FROM core_coordination_state WHERE scope_id = ? AND namespace = 'policy_rules_version' AND state_key = 'singleton') ON CONFLICT(tenant_id) DO NOTHING`,
        params: [TENANT, NOW, NOW, TENANT],
      },
      {
        // Fenced on the authorization version the checks read (none yet).
        sql: "UPDATE dynamic_group_rules SET revision = ?, plan_json = ?, write_token = ?, actor_id = ?, revisions_json = ?, updated_at = ? WHERE tenant_id = ? AND revision = ? AND NOT EXISTS (SELECT 1 FROM core_coordination_state WHERE scope_id = ? AND namespace = 'policy_rules_version' AND state_key = 'singleton')",
        params: [1, json, 'uuid-1', 'actor-1', revisionsJson, NOW, TENANT, 0, TENANT],
      },
    ]);
    expect(raw.queryOne).toHaveBeenLastCalledWith(
      'SELECT write_token FROM dynamic_group_rules WHERE tenant_id = ?',
      [TENANT],
      PRIMARY
    );
  });

  it('increments from the existing revision', async () => {
    const { db, raw } = makeDb();
    const result = await new DynamicGroupStore(db, TENANT).save(
      groups,
      BUILTIN_GROUP_FIELDS,
      3,
      'a'
    );
    expect(result.revision).toBe(4);
    expect(raw.batch.mock.calls[0][0][1].params.slice(0, 1)).toEqual([4]);
    expect(raw.batch.mock.calls[0][0][1].params.slice(6)).toEqual([TENANT, 3, TENANT]);
  });

  it('fences the catalog write on the authorization version read before the checks', async () => {
    const order: string[] = [];
    const { db, raw } = makeDb({ authorizationVersion: 7 });
    await new DynamicGroupStore(db, TENANT).save(groups, BUILTIN_GROUP_FIELDS, 3, 'a', async () => {
      order.push('check');
    });
    const reads = raw.queryOne.mock.calls.map(([sql]) => String(sql));
    expect(
      reads.findIndex((sql) => sql.includes("namespace = 'policy_rules_version'"))
    ).toBeGreaterThan(-1);
    expect(order).toEqual(['check']);
    const update = raw.batch.mock.calls[0][0][1] as { sql: string; params: unknown[] };
    expect(update.sql).toContain(
      "EXISTS (SELECT 1 FROM core_coordination_state WHERE scope_id = ? AND namespace = 'policy_rules_version' AND state_key = 'singleton' AND epoch_or_version = ?)"
    );
    expect(update.params.slice(-2)).toEqual([TENANT, 7]);
  });

  it('detects a lost write when the stored write token is not ours or missing', async () => {
    for (const token of ['someone-else', null] as const) {
      const { db } = makeDb({ writeToken: token });
      await expect(
        new DynamicGroupStore(db, TENANT).save(groups, BUILTIN_GROUP_FIELDS, 3, 'a')
      ).rejects.toThrow('group_version_conflict');
    }
  });

  it('enforces the 512 KiB catalog limit exactly', async () => {
    const limit = 512 * 1024;
    const atLimit = makeDb({ catalogRow: null });
    const ok = await new DynamicGroupStore(atLimit.db, TENANT).save(
      groupsWithPlanBytes(limit),
      BUILTIN_GROUP_FIELDS,
      0,
      'a'
    );
    expect(ok.revision).toBe(1);

    const over = makeDb({ catalogRow: null });
    await expect(
      new DynamicGroupStore(over.db, TENANT).save(
        groupsWithPlanBytes(limit + 1),
        BUILTIN_GROUP_FIELDS,
        0,
        'a'
      )
    ).rejects.toThrow('group_catalog_limit');
    expect(over.raw.batch).not.toHaveBeenCalled();
  });
});
