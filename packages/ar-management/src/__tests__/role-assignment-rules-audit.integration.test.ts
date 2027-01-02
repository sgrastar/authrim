import { logProducerFixture } from '../../../../test/helpers/log-iceberg-producer-fixture.mjs';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';

/**
 * The role assignment rule writes with the real admin audit writer and log store of a Worker
 * deployment (the producer fixture), over a real Core schema.
 */

const mocks = vi.hoisted(() => ({ core: null as DatabaseAdapter | null }));
vi.mock('../routes/settings/tenant-resolver', () => ({
  resolveSettingsTenantId: () => 'default',
  resolveSettingsCoreAdapter: () => mocks.core,
}));

import {
  createRoleAssignmentRule,
  deleteRoleAssignmentRule,
  updateRoleAssignmentRule,
} from '../routes/settings/role-assignment-rules';

let fixtures: Awaited<ReturnType<typeof logProducerFixture>>[] = [];
afterEach(() => {
  for (const fixture of fixtures) fixture.close();
  fixtures = [];
});

async function setup() {
  const logging = await logProducerFixture('scheduled', {
    tenantId: 'default',
    separateAdmin: true,
  });
  fixtures.push(logging);
  const core = openCoreStore().adapter;
  mocks.core = core;
  await core.execute(
    `INSERT INTO roles (id, tenant_id, name, permissions_json, grant_tier, created_at, updated_at)
     VALUES ('role-1', 'default', 'staff', '["report:read"]', 1, 1, 1)`
  );
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.set('tenantId' as never, 'default' as never);
    c.set(
      'adminAuth' as never,
      {
        userId: 'admin-1',
        authMethod: 'session',
        maxGrantTier: 3,
        permissions: ['admin:roles:write'],
      } as never
    );
    await next();
  });
  app.post('/rules', createRoleAssignmentRule);
  app.put('/rules/:id', updateRoleAssignmentRule);
  app.delete('/rules/:id', deleteRoleAssignmentRule);
  const send = async (
    env: unknown,
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await app.request(
      path,
      { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      env as Env
    );
    return { status: response.status, body: await response.json() };
  };
  return { logging, core, send };
}

const RULE = {
  name: 'Staff',
  role_id: 'role-1',
  condition: { field: 'provider_id', operator: 'eq', value: 'corp' },
  actions: [{ type: 'assign_role' }],
};

describe('role assignment rule writes with the real audit writer', () => {
  it('stores each write in the admin audit log only, with its administrator', async () => {
    const { logging, send } = await setup();
    const created = await send(logging.env, 'POST', '/rules', RULE);
    expect(created.status).toBe(201);
    const path = `/rules/${String(created.body.id)}`;
    expect((await send(logging.env, 'PUT', path, { priority: 3 })).status).toBe(200);
    expect((await send(logging.env, 'DELETE', path)).status).toBe(200);
    // Refused: no record.
    expect((await send(logging.env, 'DELETE', path)).status).toBe(404);

    const rows = await logging.rows('admin.admin_audit_log', 'default');
    expect(rows.map((row) => row.action).sort()).toEqual([
      'role_assignment_rule.created',
      'role_assignment_rule.deleted',
      'role_assignment_rule.updated',
    ]);
    for (const row of rows)
      expect(row).toMatchObject({
        tenant_id: 'default',
        admin_user_id: 'admin-1',
        resource_type: 'role_assignment_rule',
        resource_id: created.body.id,
        result: 'success',
      });
    expect(await logging.rows('core.event_log', 'default')).toEqual([]);
  });

  it('does not delete a rule changed since it was read, and records the one it deletes', async () => {
    const { logging, core, send } = await setup();
    const created = await send(logging.env, 'POST', '/rules', RULE);
    const path = `/rules/${String(created.body.id)}`;
    // Another request changes the rule between the read and the DELETE.
    let interleave: (() => Promise<unknown>) | null = () =>
      send(logging.env, 'PUT', path, { name: 'Changed', priority: 7 });
    mocks.core = {
      ...core,
      execute: async (sql: string, params?: unknown[]) => {
        const change = sql.startsWith('DELETE') ? interleave : null;
        if (change) {
          interleave = null;
          await change();
        }
        return core.execute(sql, params);
      },
    };
    expect(await send(logging.env, 'DELETE', path)).toMatchObject({
      status: 409,
      body: { reason: 'version_conflict' },
    });
    expect(await core.query('SELECT name FROM role_assignment_rules', [])).toEqual([
      { name: 'Changed' },
    ]);
    const actions = async () =>
      (await logging.rows('admin.admin_audit_log', 'default')).map((row) => row.action).sort();
    expect(await actions()).toEqual([
      'role_assignment_rule.created',
      'role_assignment_rule.updated',
    ]);

    expect((await send(logging.env, 'DELETE', path)).status).toBe(200);
    expect(await actions()).toEqual([
      'role_assignment_rule.created',
      'role_assignment_rule.deleted',
      'role_assignment_rule.updated',
    ]);
  });

  it('answers 500 when the admin audit log cannot be reached', async () => {
    const { logging, core, send } = await setup();
    const env = { ...(logging.env as Record<string, unknown>), DB_ADMIN: undefined };
    expect(await send(env, 'POST', '/rules', RULE)).toMatchObject({
      status: 500,
      body: { error: 'server_error' },
    });
    // The rule itself was saved before its record, as the other role writes do it.
    expect(await core.query('SELECT name FROM role_assignment_rules', [])).toEqual([
      { name: 'Staff' },
    ]);
  });
});
