import { Hono } from 'hono';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { openGuestStore } from './helpers/guest-erasure-fixture';

const mocks = vi.hoisted(() => ({ resume: vi.fn(), add: vi.fn(), registration: vi.fn() }));
vi.mock('../account-identifier-replacement', () => ({
  addAccountEmail: mocks.add,
  resumeIdentifierReplacementOperation: mocks.resume,
}));
vi.mock('../lookup-hmac-runtime', () => ({
  loadLookupHmacRuntimeKeys: async () => ({
    readKeys: [{ generation: 1, secret: 'a'.repeat(32) }],
  }),
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  checkEmailRegistration: mocks.registration,
  resolveAccountDataContextFromHono: vi.fn(async () => ({})),
  invalidateUserCache: vi.fn(async () => {}),
}));
import { changeAdminUserEmail } from '../admin-user-email';

describe('administrator email changes use durable operations and real blind indexes', () => {
  let pii: ReturnType<typeof openGuestStore>;
  let context: Context<{ Bindings: Env }>;
  beforeEach(async () => {
    vi.clearAllMocks();
    pii = openGuestStore('pii');
    mocks.resume.mockResolvedValue('completed');
    mocks.add.mockResolvedValue('addition');
    mocks.registration.mockResolvedValue('allowed');
    const app = new Hono<{ Bindings: Env }>();
    app.put('*', (c) => {
      context = c;
      return c.json({});
    });
    await app.request(
      'https://admin.example.test/user-a',
      { method: 'PUT', headers: { 'Idempotency-Key': 'admin-edit-request-1' } },
      {}
    );
  });
  afterEach(() => pii.db.close());
  const base = {
    tenantId: 'tenant-a',
    userId: 'user-a',
    actorId: 'operator-a',
    oldEmail: 'Old@Example.test',
    newEmail: 'New@Example.test',
  };

  it('records admin authority, normalized new address and exact old PII value, then resumes on retry', async () => {
    expect(await changeAdminUserEmail(context, { ...base, pii: pii.adapter })).toBe(true);
    const row = pii.db
      .prepare(
        `SELECT authority, account_id, initiating_session_ref, projections_json
           FROM pii_identity_operations
          WHERE operation_kind = 'identifier_replacement'`
      )
      .get() as {
      authority: string;
      account_id: string;
      initiating_session_ref: string | null;
      projections_json: string;
    };
    expect({
      authority: row.authority,
      account_id: row.account_id,
      initiating_session_ref: row.initiating_session_ref,
    }).toEqual({ authority: 'admin', account_id: 'user-a', initiating_session_ref: null });
    expect(
      pii.db
        .prepare(
          `SELECT old_value_json, new_value_json
             FROM pii_audit_events
            WHERE event_kind = 'identifier_replacement'`
        )
        .get()
    ).toEqual({
      old_value_json: JSON.stringify('Old@Example.test'),
      new_value_json: JSON.stringify('new@example.test'),
    });
    expect(JSON.parse(row.projections_json)).toHaveLength(2);
    expect(
      await changeAdminUserEmail(context, {
        ...base,
        oldEmail: 'new@example.test',
        pii: pii.adapter,
      })
    ).toBe(true);
    expect(
      pii.db
        .prepare(
          "SELECT operation_id FROM pii_identity_operations WHERE operation_kind = 'identifier_replacement'"
        )
        .all()
    ).toHaveLength(1);
    expect(mocks.resume).toHaveBeenCalledTimes(2);
  });

  it('adds an absent address without claiming it was ownership-verified', async () => {
    await changeAdminUserEmail(context, { ...base, oldEmail: null, pii: pii.adapter });
    expect(mocks.add).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        accountId: 'user-a',
        email: 'new@example.test',
        verified: false,
      })
    );
  });

  it('reuses a first-address publication across form reloads and request keys', async () => {
    await changeAdminUserEmail(context, { ...base, oldEmail: null, pii: pii.adapter });
    const first: unknown = mocks.add.mock.calls[0][1];
    context.req.raw.headers.set('Idempotency-Key', 'admin-edit-reloaded-form');
    await changeAdminUserEmail(context, { ...base, oldEmail: null, pii: pii.adapter });
    expect(mocks.add.mock.calls[1][1]).toEqual(first);
  });

  it('refuses a different target while an admin replacement is active', async () => {
    await changeAdminUserEmail(context, { ...base, pii: pii.adapter });
    await expect(
      changeAdminUserEmail(context, { ...base, newEmail: 'other@example.test', pii: pii.adapter })
    ).rejects.toThrow('admin_email_change_conflict');
    expect(mocks.resume).toHaveBeenCalledOnce();
  });

  it('reports canceled reservations as conflicts and resumable work as pending', async () => {
    mocks.resume.mockImplementation(async () => {
      pii.db.exec(
        `UPDATE pii_identity_operations SET state = 'canceled' WHERE operation_kind = 'identifier_replacement'`
      );
      return null;
    });
    await expect(changeAdminUserEmail(context, { ...base, pii: pii.adapter })).rejects.toThrow(
      'admin_email_change_conflict'
    );
    context.req.raw.headers.set('Idempotency-Key', 'admin-edit-request-2');
    mocks.resume.mockResolvedValue(null);
    await expect(changeAdminUserEmail(context, { ...base, pii: pii.adapter })).rejects.toThrow(
      'admin_email_change_pending'
    );
  });
  it('distinguishes operations needing recovery from retryable work', async () => {
    await changeAdminUserEmail(context, { ...base, pii: pii.adapter });
    pii.db.exec(
      `UPDATE pii_identity_operations SET state = 'blocked_forward_repair', authoritative_switched_at = 1 WHERE operation_kind = 'identifier_replacement'`
    );
    mocks.resume.mockResolvedValue(null);
    await expect(changeAdminUserEmail(context, { ...base, pii: pii.adapter })).rejects.toThrow(
      'admin_email_change_recovery_required'
    );
  });
});
