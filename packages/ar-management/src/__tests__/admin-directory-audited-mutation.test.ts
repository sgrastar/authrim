// The directory audit's switch, identifiers and settling, over an in-memory stand-in for the Core
// marker table. The whole write (intent, marker with the change, outcome, reconciliation) runs end
// to end in ar-runtime-aws admin-fresh-http.directory.integration.test.ts.
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core';
import {
  ADMIN_DIRECTORY_CO_COMMIT_INVALID,
  ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS,
  ADMIN_DIRECTORY_MARKER_INVALID,
  ADMIN_DIRECTORY_MARKER_METHOD,
  adminDirectoryAuditCoCommitEnabled,
  adminDirectoryIntentRecordId,
  adminDirectoryMarkerId,
  adminDirectoryOutcomeRecordId,
  runAdminDirectoryAuditedWrite,
  adminDirectoryWriteDecided,
  settleAdminDirectoryIntent,
} from '../admin-directory-audited-mutation';

// The Admin database, for the one case that runs a whole write: nothing pending, every record kept.
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  requireDedicatedAdminDatabaseAdapter: () => ({ query: async () => [], batch: async () => [] }),
  AdminAuditLogRepository: class {
    async prepareAuditLog() {
      return { statements: [], confirm: async () => undefined };
    }
  },
}));
vi.mock('../admin-shared', () => ({
  buildAdminAuditRow: async () => ({ admin_user_id: 'admin-1' }),
}));

const UUID = '0f8a2c6e-1b2d-4e5f-8a9b-0c1d2e3f4a5b';

describe('the directory audit switch', () => {
  it('is off when unset, on for `enabled` only, and refuses anything else', () => {
    expect(adminDirectoryAuditCoCommitEnabled({})).toBe(false);
    expect(adminDirectoryAuditCoCommitEnabled({ ADMIN_DIRECTORY_AUDIT_CO_COMMIT: 'enabled' })).toBe(
      true
    );
    for (const value of ['', 'true', 'Enabled', 'disabled'])
      expect(() =>
        adminDirectoryAuditCoCommitEnabled({ ADMIN_DIRECTORY_AUDIT_CO_COMMIT: value })
      ).toThrow(ADMIN_DIRECTORY_CO_COMMIT_INVALID);
  });
});

describe('the directory audit identifiers', () => {
  it('derives one outcome ID from each intent ID', () => {
    const intent = adminDirectoryIntentRecordId('client.secret_regenerated', UUID);
    expect(intent).toBe(`admin-directory-intent-client-secret-regenerated-${UUID}`);
    expect(adminDirectoryOutcomeRecordId(intent)).toBe(
      `admin-directory-outcome-client-secret-regenerated-${UUID}`
    );
  });

  it('refuses an intent ID or a marker UUID of any other shape', () => {
    for (const id of [
      `admin-directory-intent-tenant-deleted-${UUID}`,
      `admin-directory-intent-tenant-updated-${UUID.toUpperCase()}`,
      `admin-directory-outcome-tenant-updated-${UUID}`,
      'admin-directory-intent-tenant-updated-',
    ])
      expect(() => adminDirectoryOutcomeRecordId(id)).toThrow(ADMIN_DIRECTORY_MARKER_INVALID);
    expect(() => adminDirectoryMarkerId('not-a-uuid')).toThrow(ADMIN_DIRECTORY_MARKER_INVALID);
  });
});

describe('the client create and delete intents', () => {
  it('derives their IDs, with the created client’s ID as the intent’s UUID', () => {
    const created = adminDirectoryIntentRecordId('client.created', UUID);
    expect(created).toBe(`admin-directory-intent-client-created-${UUID}`);
    expect(adminDirectoryOutcomeRecordId(created)).toBe(
      `admin-directory-outcome-client-created-${UUID}`
    );
    expect(adminDirectoryIntentRecordId('client.deleted', UUID)).toBe(
      `admin-directory-intent-client-deleted-${UUID}`
    );
    // The intents recorded before these actions existed keep their IDs.
    expect(adminDirectoryIntentRecordId('client.updated', UUID)).toBe(
      `admin-directory-intent-client-updated-${UUID}`
    );
  });
});

/** The marker table, keyed by ID, with INSERT ... ON CONFLICT DO NOTHING semantics. */
function markerTable() {
  const rows = new Map<string, Record<string, unknown>>();
  const columns = [
    'id',
    'tenant_id',
    'actor_id',
    'method',
    'path',
    'idempotency_key',
    'body_hash',
    'response_body',
    'created_at',
    'updated_at',
    'expires_at',
  ];
  const adapter = {
    getType: () => 'postgres',
    async execute(sql: string, params: unknown[]) {
      expect(sql).toContain('ON CONFLICT DO NOTHING');
      expect(sql).toContain("'rejected'");
      const row = Object.fromEntries(columns.map((column, index) => [column, params[index]]));
      if (rows.has(String(row.id))) return { rowsAffected: 0 };
      rows.set(String(row.id), { ...row, status: 'rejected' });
      return { rowsAffected: 1 };
    },
    async queryOne(_sql: string, params: unknown[]) {
      return rows.get(String(params[0])) ?? null;
    },
  } as unknown as DatabaseAdapter;
  return { rows, adapter };
}

async function sha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('a write a fence names', () => {
  const NOW = 1_800_000_000_000;
  const named = (requestedAt: number) => ({
    intentId: adminDirectoryIntentRecordId('flow_publish', UUID),
    tenantId: 'default',
    requestedAt,
  });

  it('is open while it is recent, and is ruled out once its request must have ended', async () => {
    const { rows, adapter } = markerTable();
    const ask = (age: number) => adminDirectoryWriteDecided(named(NOW - age), adapter, NOW);
    expect(await ask(0)).toBe(false);
    expect(await ask(ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS - 1)).toBe(false);
    expect(rows.size).toBe(0);
    expect(await ask(ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS)).toBe(true);
    // Its own marker can no longer be written under that ID.
    expect(rows.get(adminDirectoryMarkerId(UUID))?.status).toBe('rejected');
  });

  it('is decided as soon as its marker or its rejection is there', async () => {
    for (const status of ['completed', 'rejected']) {
      const { rows, adapter } = markerTable();
      rows.set(adminDirectoryMarkerId(UUID), { status });
      expect(await adminDirectoryWriteDecided(named(NOW), adapter, NOW), status).toBe(true);
    }
  });

  it('is never taken for decided when it cannot be recognised', async () => {
    const { adapter } = markerTable();
    await expect(
      adminDirectoryWriteDecided({ ...named(NOW), intentId: 'another-record' }, adapter, NOW)
    ).rejects.toThrow('admin_directory_marker_invalid');
  });
});

describe('settling an intent from the Core marker', () => {
  it('fences an intent whose change never committed, and answers not applied every time', async () => {
    const { rows, adapter } = markerTable();
    expect(await settleAdminDirectoryIntent(adapter, { tenantId: 'default', uuid: UUID })).toEqual({
      applied: false,
    });
    expect(rows.get(adminDirectoryMarkerId(UUID))?.status).toBe('rejected');
    expect(await settleAdminDirectoryIntent(adapter, { tenantId: 'default', uuid: UUID })).toEqual({
      applied: false,
    });
    expect(rows.size).toBe(1);
  });

  it('answers applied from the change’s own marker, leaving it as it was', async () => {
    const { rows, adapter } = markerTable();
    const body = JSON.stringify({
      version: 1,
      intentId: adminDirectoryIntentRecordId('tenant.updated', UUID),
      tenantId: 'default',
      action: 'tenant.updated',
      resourceType: 'tenant',
      resourceId: 'default',
    });
    rows.set(adminDirectoryMarkerId(UUID), {
      id: adminDirectoryMarkerId(UUID),
      tenant_id: 'default',
      method: ADMIN_DIRECTORY_MARKER_METHOD,
      status: 'completed',
      idempotency_key: `admin-directory-write:${UUID}`,
      body_hash: await sha256(body),
      response_body: body,
    });
    const settled = await settleAdminDirectoryIntent(adapter, { tenantId: 'default', uuid: UUID });
    expect(settled).toMatchObject({ applied: true, marker: { action: 'tenant.updated' } });
    expect(rows.get(adminDirectoryMarkerId(UUID))?.status).toBe('completed');
  });

  it.each([
    ['another tenant', { tenant_id: 'other' }],
    ['another key', { idempotency_key: 'admin-directory-write:other' }],
    ['a changed body', { response_body: '{"version":1}' }],
    ['another status', { status: 'executing' }],
  ])('refuses a marker row with %s', async (_label, change) => {
    const { rows, adapter } = markerTable();
    const body = JSON.stringify({
      version: 1,
      intentId: adminDirectoryIntentRecordId('tenant.updated', UUID),
      tenantId: 'default',
      action: 'tenant.updated',
      resourceType: 'tenant',
      resourceId: 'default',
    });
    rows.set(adminDirectoryMarkerId(UUID), {
      id: adminDirectoryMarkerId(UUID),
      tenant_id: 'default',
      method: ADMIN_DIRECTORY_MARKER_METHOD,
      status: 'completed',
      idempotency_key: `admin-directory-write:${UUID}`,
      body_hash: await sha256(body),
      response_body: body,
      ...change,
    });
    await expect(
      settleAdminDirectoryIntent(adapter, { tenantId: 'default', uuid: UUID })
    ).rejects.toThrow(ADMIN_DIRECTORY_MARKER_INVALID);
  });
});

describe('the service flow and screen actions', () => {
  it.each([
    ['flow_assignment_upsert', 'flow-assignment-upsert'],
    ['screen.updated', 'screen-updated'],
    ['rp_service_flow_save', 'rp-service-flow-save'],
  ] as const)('derives and settles the IDs of %s', async (action, code) => {
    const intent = adminDirectoryIntentRecordId(action, UUID);
    expect(intent).toBe(`admin-directory-intent-${code}-${UUID}`);
    expect(adminDirectoryOutcomeRecordId(intent)).toBe(`admin-directory-outcome-${code}-${UUID}`);

    const { rows, adapter } = markerTable();
    const body = JSON.stringify({
      version: 1,
      intentId: intent,
      tenantId: 'default',
      action,
      resourceType: 'flow',
      resourceId: 'resource-1',
    });
    rows.set(adminDirectoryMarkerId(UUID), {
      id: adminDirectoryMarkerId(UUID),
      tenant_id: 'default',
      method: ADMIN_DIRECTORY_MARKER_METHOD,
      status: 'completed',
      idempotency_key: `admin-directory-write:${UUID}`,
      body_hash: await sha256(body),
      response_body: body,
    });
    await expect(
      settleAdminDirectoryIntent(adapter, { tenantId: 'default', uuid: UUID })
    ).resolves.toMatchObject({ applied: true, marker: { action, intentId: intent } });
  });

  it('writes a marker with no source unconditionally', async () => {
    let statement: PreparedStatement | undefined;
    const c = {
      env: {},
      get: (name: string) => (name === 'tenantId' ? 'default' : { userId: 'admin-1' }),
    };
    await runAdminDirectoryAuditedWrite(c as never, {
      action: 'screen.updated',
      resourceId: 'screen-1',
      core: { execute: async () => ({ rowsAffected: 1 }) } as unknown as DatabaseAdapter,
      change: async (marker) => {
        statement = marker().statement;
        return { value: true, applied: true };
      },
    });
    expect(statement?.sql).toContain('INSERT INTO idempotency_records');
    expect(statement?.sql).not.toMatch(/\bFROM\b|\bWHERE\b/u);
    expect(statement?.params).toHaveLength(12);
  });
});
