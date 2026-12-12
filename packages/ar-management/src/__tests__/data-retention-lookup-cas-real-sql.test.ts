/**
 * The lookup retention policy is written only if it is still the generation the decision (and
 * the step-up) was made on, on the real Core schema. A write that loses reports nothing written:
 * no policy change, no projection outbox row, no history row.
 */
const state = vi.hoisted(() => ({
  adapter: undefined as unknown as import('@authrim/ar-lib-core').DatabaseAdapter,
  gate: vi.fn(async (): Promise<Response | null> => null),
}));
vi.mock('../admin-step-up-gate', () => ({
  requireAdminStepUp: state.gate,
  refuseAdminFreshAuth: vi.fn(),
}));
vi.mock('../admin-tenant-access', () => ({
  getAdminAuth: vi.fn(() => ({ userId: 'admin-a' })),
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: vi.fn(() => 'tenant-a'),
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: state.adapter })),
    createAuditLogFromContext: vi.fn(async () => undefined),
    getLogger: vi.fn(() => ({
      module: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
    })),
    ensureDatabaseAdapter: vi.fn(() => state.adapter),
  };
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { updateCategoryRetention } from '../routes/settings/data-retention';
import { openCoreStore } from './helpers/core-schema-sqlite';

// Admin operations are recorded through the forwarding shim (see the helper).
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));

function context(body: Record<string, unknown>) {
  return {
    req: { param: vi.fn(() => 'lookup_directory'), json: vi.fn(async () => body) },
    env: {},
    json: (value: unknown, status: number = 200): Response =>
      new Response(JSON.stringify(value), { status }),
  } as unknown as Parameters<typeof updateCategoryRetention>[0];
}

describe('lookup retention is written against the generation that was read', () => {
  let db: ReturnType<typeof openCoreStore>['db'];
  const count = (table: string, where = '') =>
    (
      db.prepare(`SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`).get() as {
        n: number;
      }
    ).n;
  const policy = () => {
    const row = db
      .prepare('SELECT lookup_retention_policy_json FROM tenants WHERE id = ?')
      .get('tenant-a') as { lookup_retention_policy_json: string } | undefined;
    if (!row) return undefined;
    const parsed = JSON.parse(row.lookup_retention_policy_json) as {
      retention_days: number;
      policy_generation: number;
    };
    return { retention_days: parsed.retention_days, policy_generation: parsed.policy_generation };
  };
  const setPolicy = (retention_days: number, policy_generation: number) => {
    db.prepare('UPDATE tenants SET lookup_retention_policy_json = ? WHERE id = ?').run(
      JSON.stringify({ retention_days, policy_generation }),
      'tenant-a'
    );
  };

  beforeEach(() => {
    const store = openCoreStore('tenant-a');
    db = store.db;
    state.adapter = store.adapter;
    for (const table of ['core_event_outbox', 'config_change_history'])
      db.prepare(`DELETE FROM ${table}`).run();
    setPolicy(180, 0);
    state.gate.mockReset();
    state.gate.mockResolvedValue(null);
  });

  it('creates the policy when there was none', async () => {
    expect((await updateCategoryRetention(context({ retention_days: 365 }))).status).toBe(200);
    expect(policy()).toEqual({ retention_days: 365, policy_generation: 1 });
    expect(count('core_event_outbox', "outbox_kind = 'lookup_retention_projection'")).toBe(1);
    expect(count('config_change_history', "config_domain = 'settings'")).toBe(1);
  });

  it('refuses a create when a policy appeared meanwhile, writing nothing', async () => {
    state.gate.mockImplementationOnce(async () => null);
    const response = await (async () => {
      const original = state.adapter as { queryOne: (...args: unknown[]) => Promise<unknown> };
      const queryOne = original.queryOne.bind(original);
      original.queryOne = async (...args: unknown[]) => {
        const result = await queryOne(...args);
        setPolicy(500, 7);
        return result;
      };
      return updateCategoryRetention(context({ retention_days: 365 }));
    })();
    expect(response.status).toBe(409);
    expect(policy()).toEqual({ retention_days: 500, policy_generation: 7 });
    expect(count('core_event_outbox', "outbox_kind = 'lookup_retention_projection'")).toBe(0);
    expect(count('config_change_history', "config_domain = 'settings'")).toBe(0);
  });

  it('refuses a shortening when the policy changed during the step-up, writing nothing', async () => {
    setPolicy(400, 3);
    state.gate.mockImplementationOnce(async () => {
      setPolicy(1000, 4);
      return null;
    });
    const response = await updateCategoryRetention(
      context({
        retention_days: 90,
        confirm_shortening: true,
        expected_current_retention_days: 400,
      })
    );
    expect(response.status).toBe(409);
    expect(policy()).toEqual({ retention_days: 1000, policy_generation: 4 });
    expect(count('core_event_outbox', "outbox_kind = 'lookup_retention_projection'")).toBe(0);
    expect(count('config_change_history', "config_domain = 'settings'")).toBe(0);
  });

  it('writes the next generation when nothing changed', async () => {
    setPolicy(400, 3);
    expect((await updateCategoryRetention(context({ retention_days: 500 }))).status).toBe(200);
    expect(policy()).toEqual({ retention_days: 500, policy_generation: 4 });
    expect(count('core_event_outbox', "outbox_kind = 'lookup_retention_projection'")).toBe(1);
    expect(count('config_change_history', "config_domain = 'settings'")).toBe(1);
  });

  it('answers the loser of two identical concurrent writes with a conflict, not an error', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    setPolicy(400, 3);
    const adapter = state.adapter as unknown as {
      queryOne: (...args: unknown[]) => Promise<unknown>;
    };
    const queryOne = adapter.queryOne.bind(adapter);
    let inner: Response | undefined;
    let interleaved = false;
    adapter.queryOne = async (...args: unknown[]) => {
      const result = await queryOne(...args);
      // The outer request has read generation 3; an identical request completes before it writes.
      if (!interleaved) {
        interleaved = true;
        inner = await updateCategoryRetention(context({ retention_days: 500 }));
      }
      return result;
    };
    const outer = await updateCategoryRetention(context({ retention_days: 500 }));
    vi.restoreAllMocks();
    expect(inner?.status).toBe(200);
    expect(outer.status).toBe(409);
    expect(policy()).toEqual({ retention_days: 500, policy_generation: 4 });
    expect(count('core_event_outbox', "outbox_kind = 'lookup_retention_projection'")).toBe(1);
    expect(count('config_change_history', "config_domain = 'settings'")).toBe(1);
  });
});
