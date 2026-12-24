import type { PreparedStatement } from '@authrim/ar-lib-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  adapter: { query: vi.fn(), execute: vi.fn(), batch: vi.fn() },
  account: { query: vi.fn(), execute: vi.fn() },
  resolveAccount: vi.fn(),
  validateVersion: vi.fn(),
  activateVersion: vi.fn(),
  withdraw: vi.fn(),
  logger: { info: vi.fn(), error: vi.fn() },
  audit: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: vi.fn(() => 'tenant-a'),
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: mocks.adapter })),
    createAccountAuthContextFromHono: vi.fn(() => ({ coreAdapter: mocks.account })),
    resolveAccountDataContextFromHono: mocks.resolveAccount,
    getLogger: vi.fn(() => ({ module: vi.fn(() => mocks.logger) })),
    validateVersionFormat: mocks.validateVersion,
    activateVersion: mocks.activateVersion,
    withdrawStatementConsent: mocks.withdraw,
  };
});

vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: mocks.audit }));
vi.mock('../admin-account-storage', () => ({ adminAccountCoreAdapter: mocks.resolveAccount }));

import {
  adminConsentStatementCreateHandler,
  adminConsentStatementDeleteHandler,
  adminConsentStatementGetHandler,
  adminConsentStatementUpdateHandler,
  adminConsentStatementsListHandler,
  adminConsentLocalizationDeleteHandler,
  adminConsentLocalizationsListHandler,
  adminConsentLocalizationUpsertHandler,
  adminConsentVersionActivateHandler,
  adminConsentVersionCreateHandler,
  adminConsentVersionDeleteHandler,
  adminConsentVersionGetHandler,
  adminConsentVersionUpdateHandler,
  adminConsentVersionsListHandler,
  adminUserConsentHistoryHandler,
  adminUserConsentRecordsListHandler,
  adminUserConsentWithdrawHandler,
} from '../admin-consent-statements';

function context(
  options: { params?: Record<string, string>; body?: unknown; bodyError?: boolean } = {}
) {
  return {
    req: {
      param: vi.fn((name: string) => options.params?.[name] ?? name),
      json: options.bodyError
        ? vi.fn().mockRejectedValue(new SyntaxError('bad json'))
        : vi.fn().mockResolvedValue(options.body ?? {}),
    },
    env: {},
    get: vi.fn(() => ({ actorId: 'admin-1' })),
    json: vi.fn((value: unknown, status = 200) => Response.json(value, { status })),
  } as never;
}

describe('admin consent statement lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adapter.query.mockReset();
    mocks.adapter.execute.mockReset();
    mocks.adapter.batch.mockReset();
    mocks.adapter.batch.mockImplementation(async (statements: PreparedStatement[]) =>
      statements.map(() => ({ success: true, rowsAffected: 1 }))
    );
    mocks.account.query.mockReset();
    mocks.account.execute.mockReset();
    mocks.resolveAccount.mockReset();
    mocks.resolveAccount.mockResolvedValue(mocks.account);
    mocks.account.query.mockResolvedValue([]);
    mocks.account.execute.mockResolvedValue({ success: true, rowsAffected: 1 });
    mocks.adapter.query.mockResolvedValue([]);
    mocks.adapter.execute.mockResolvedValue({ success: true, rowsAffected: 1 });
    mocks.validateVersion.mockReturnValue(true);
    mocks.activateVersion.mockResolvedValue(undefined);
    mocks.withdraw.mockReset();
    mocks.withdraw.mockResolvedValue('withdrawn');
  });

  it('lists only the current tenant statements and handles failures', async () => {
    mocks.adapter.query.mockResolvedValueOnce([{ id: 'statement-1' }]);
    await expect((await adminConsentStatementsListHandler(context())).json()).resolves.toEqual({
      statements: [{ id: 'statement-1', current_version: null, has_draft: false, titles: {} }],
    });
    expect(mocks.adapter.query).toHaveBeenCalledWith(expect.any(String), ['tenant-a']);
    mocks.adapter.query.mockRejectedValueOnce(new Error('failure'));
    expect((await adminConsentStatementsListHandler(context())).status).toBe(500);
  });

  it.each([[{}], [{ slug: 1 }], [{ slug: '' }]])(
    'requires a string statement slug %#',
    async (body) => {
      expect((await adminConsentStatementCreateHandler(context({ body }))).status).toBe(400);
    }
  );

  it('rejects duplicate statement slugs', async () => {
    mocks.adapter.query.mockResolvedValueOnce([{ id: 'existing' }]);
    expect(
      (await adminConsentStatementCreateHandler(context({ body: { slug: 'privacy' } }))).status
    ).toBe(409);
  });

  it.each([-1, 1.5, '30'])('rejects invalid retention days %#', async (value) => {
    expect(
      (
        await adminConsentStatementCreateHandler(
          context({ body: { slug: 'privacy', record_retention_days: value } })
        )
      ).status
    ).toBe(400);
  });

  it.each([-1, 1.5, '30'])('rejects invalid reconsent interval %#', async (value) => {
    expect(
      (
        await adminConsentStatementCreateHandler(
          context({ body: { slug: 'privacy', reconsent_interval_days: value } })
        )
      ).status
    ).toBe(400);
  });

  it.each([false, true])('creates a statement with explicit flags=%s', async (defaults) => {
    const body = defaults
      ? { slug: 'privacy' }
      : {
          slug: 'marketing',
          category: 'marketing',
          legal_basis: 'consent',
          processing_purpose: 'Email offers',
          display_order: 0,
          record_retention_days: 0,
          withdrawal_allowed: false,
          withdrawal_impact: '  No more offers  ',
          reconsent_on_version_change: false,
          reconsent_interval_days: null,
        };
    mocks.adapter.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'created' }]);
    const response = await adminConsentStatementCreateHandler(context({ body }));
    expect(response.status).toBe(201);
    const [insert] = mocks.adapter.batch.mock.calls[0][0] as PreparedStatement[];
    expect(insert.sql).toContain('INSERT INTO consent_statements');
    expect(insert.params).toEqual(expect.arrayContaining(['tenant-a', body.slug]));
  });

  it('normalizes blank optional withdrawal impact and handles create errors', async () => {
    mocks.adapter.batch.mockRejectedValueOnce(new Error('failure'));
    expect(
      (
        await adminConsentStatementCreateHandler(
          context({ body: { slug: 'privacy', withdrawal_impact: ' ' } })
        )
      ).status
    ).toBe(500);
  });

  it.each([[[]], [[{ id: 'statement-1' }]]])('gets statement result %#', async (rows) => {
    mocks.adapter.query.mockResolvedValueOnce(rows);
    expect((await adminConsentStatementGetHandler(context())).status).toBe(rows.length ? 200 : 404);
  });

  it('handles statement get failures', async () => {
    mocks.adapter.query.mockRejectedValueOnce(new Error('failure'));
    expect((await adminConsentStatementGetHandler(context())).status).toBe(500);
  });

  it('does not update a missing statement or accept an empty update', async () => {
    expect((await adminConsentStatementUpdateHandler(context({ body: {} }))).status).toBe(404);
    mocks.adapter.query.mockResolvedValueOnce([{ id: 'statement-1' }]);
    expect((await adminConsentStatementUpdateHandler(context({ body: {} }))).status).toBe(400);
  });

  it.each([[{ record_retention_days: -1 }], [{ reconsent_interval_days: 2.5 }]])(
    'rejects invalid statement update numeric fields %#',
    async (body) => {
      mocks.adapter.query.mockResolvedValueOnce([{ id: 'statement-1' }]);
      expect((await adminConsentStatementUpdateHandler(context({ body }))).status).toBe(400);
    }
  );

  it('updates every mutable statement field including false, zero, and null', async () => {
    const body = {
      slug: 'privacy-v2',
      category: 'legal',
      legal_basis: 'contract',
      processing_purpose: '',
      display_order: 0,
      is_active: false,
      record_retention_days: null,
      withdrawal_allowed: false,
      withdrawal_impact: '',
      reconsent_on_version_change: false,
      reconsent_interval_days: 0,
    };
    mocks.adapter.query
      .mockResolvedValueOnce([{ id: 'statement-1' }])
      .mockResolvedValueOnce([{ id: 'statement-1', slug: 'privacy-v2' }]);
    expect((await adminConsentStatementUpdateHandler(context({ body }))).status).toBe(200);
    const statements = mocks.adapter.batch.mock.calls[0][0] as PreparedStatement[];
    expect(statements[0].sql).toContain('definition_generation = definition_generation + 1');
    expect(statements[0].sql).toContain('closed_generation = closed_generation + 1');
    expect(statements[1].sql).toContain('INSERT INTO core_coordination_state');
    expect(statements[0].params).toEqual(
      expect.arrayContaining(['privacy-v2', 'legal', 'contract', '', 0, 0, null, 0, null, 0, 0])
    );
  });

  it('handles statement update failures', async () => {
    mocks.adapter.query.mockRejectedValueOnce(new Error('failure'));
    expect((await adminConsentStatementUpdateHandler(context({ body: {} }))).status).toBe(500);
  });

  it.each([[[]], [[{ id: 'statement-1' }]]])('retires statement result %#', async (rows) => {
    mocks.adapter.query.mockResolvedValueOnce(rows);
    const response = await adminConsentStatementDeleteHandler(context());
    expect(response.status).toBe(rows.length ? 200 : 404);
    expect(mocks.adapter.batch).toHaveBeenCalledTimes(rows.length ? 1 : 0);
    expect(mocks.adapter.execute).not.toHaveBeenCalled();
  });

  it('handles statement retirement enqueue failures', async () => {
    mocks.adapter.query.mockResolvedValueOnce([{ id: 'statement-1' }]);
    mocks.adapter.batch.mockRejectedValueOnce(new Error('failure'));
    expect((await adminConsentStatementDeleteHandler(context())).status).toBe(500);
  });

  it('lists tenant-scoped versions and handles failures', async () => {
    mocks.adapter.query.mockResolvedValueOnce([{ id: 'version-1' }]);
    await expect((await adminConsentVersionsListHandler(context())).json()).resolves.toEqual({
      versions: [{ id: 'version-1' }],
    });
    mocks.adapter.query.mockRejectedValueOnce(new Error('failure'));
    expect((await adminConsentVersionsListHandler(context())).status).toBe(500);
  });

  it.each([
    [{}, 'version'],
    [{ version: 'bad', effective_at: 100 }, 'version'],
    [{ version: '20260101' }, 'effective_at'],
    [{ version: '20260101', effective_at: 100, effective_until: 100 }, 'effective_until'],
  ])('validates version creation %#', async (body, _field) => {
    mocks.validateVersion.mockReturnValue(!('version' in body) || body.version !== 'bad');
    expect((await adminConsentVersionCreateHandler(context({ body }))).status).toBe(400);
  });

  it('rejects duplicate versions', async () => {
    mocks.adapter.query
      .mockResolvedValueOnce([{ id: 'sid' }])
      .mockResolvedValueOnce([{ id: 'existing' }]);
    expect(
      (
        await adminConsentVersionCreateHandler(
          context({ body: { version: '20260101', effective_at: 100 } })
        )
      ).status
    ).toBe(409);
  });

  it.each([false, true])('creates version with optional end=%s', async (withEnd) => {
    mocks.adapter.query
      .mockResolvedValueOnce([{ id: 'sid' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'version-1' }]);
    const body = {
      version: '20260101',
      effective_at: 100,
      ...(withEnd ? { effective_until: 200, content_type: 'inline' } : {}),
    };
    expect((await adminConsentVersionCreateHandler(context({ body }))).status).toBe(201);
  });

  it('handles version create failures', async () => {
    mocks.adapter.query.mockRejectedValueOnce(new Error('failure'));
    expect(
      (
        await adminConsentVersionCreateHandler(
          context({ body: { version: '20260101', effective_at: 100 } })
        )
      ).status
    ).toBe(500);
  });

  it.each([[[]], [[{ id: 'version-1' }]]])('gets version result %#', async (rows) => {
    mocks.adapter.query.mockResolvedValueOnce(rows);
    expect((await adminConsentVersionGetHandler(context())).status).toBe(rows.length ? 200 : 404);
  });

  it('validates draft-only version updates', async () => {
    expect((await adminConsentVersionUpdateHandler(context({ body: {} }))).status).toBe(404);
    mocks.adapter.query.mockResolvedValueOnce([{ status: 'active', effective_at: 100 }]);
    expect((await adminConsentVersionUpdateHandler(context({ body: {} }))).status).toBe(400);
  });

  it.each([[{ version: 'bad' }], [{ effective_until: 100 }], [{}]])(
    'rejects invalid draft version update %#',
    async (body) => {
      mocks.adapter.query.mockResolvedValueOnce([{ status: 'draft', effective_at: 100 }]);
      mocks.validateVersion.mockReturnValue(!('version' in body) || body.version !== 'bad');
      expect((await adminConsentVersionUpdateHandler(context({ body }))).status).toBe(400);
    }
  );

  it('updates all draft version fields', async () => {
    mocks.adapter.query
      .mockResolvedValueOnce([{ status: 'draft', effective_at: 100 }])
      .mockResolvedValueOnce([{ id: 'version-1' }]);
    expect(
      (
        await adminConsentVersionUpdateHandler(
          context({
            body: {
              version: '20260202',
              content_type: 'inline',
              effective_at: 200,
              effective_until: null,
            },
          })
        )
      ).status
    ).toBe(200);
  });

  it.each([
    [new Error('version not found'), 400],
    [new Error('localization required'), 400],
    [new Error('version_older_than_required_consent_version'), 400],
    [new Error('D1 unavailable'), 500],
  ])('maps activation failure %#', async (error, status) => {
    mocks.activateVersion.mockRejectedValueOnce(error);
    expect((await adminConsentVersionActivateHandler(context())).status).toBe(status);
  });

  it('activates through the shared version service and returns the activated row', async () => {
    mocks.adapter.query.mockResolvedValueOnce([{ id: 'version-1', status: 'active' }]);
    expect((await adminConsentVersionActivateHandler(context())).status).toBe(200);
    // People who agreed to an earlier version are asked again by default.
    expect(mocks.activateVersion).toHaveBeenCalledWith(mocks.adapter, 'tenant-a', 'sid', 'vid', {
      reconsent: true,
      commit: expect.any(Function) as unknown,
    });
  });

  it.each([
    [{ reconsent: true }, true],
    [{ reconsent: false }, false],
    [{}, true],
  ])('passes the reconsent choice %j to activation', async (body, reconsent) => {
    mocks.adapter.query.mockResolvedValueOnce([{ id: 'version-1', status: 'active' }]);
    expect((await adminConsentVersionActivateHandler(context({ body }))).status).toBe(200);
    expect(mocks.activateVersion).toHaveBeenCalledWith(mocks.adapter, 'tenant-a', 'sid', 'vid', {
      reconsent,
      commit: expect.any(Function) as unknown,
    });
  });

  it('asks again when the body is missing or unreadable', async () => {
    mocks.adapter.query.mockResolvedValueOnce([{ id: 'version-1', status: 'active' }]);
    expect((await adminConsentVersionActivateHandler(context({ bodyError: true }))).status).toBe(
      200
    );
    expect(mocks.activateVersion).toHaveBeenCalledWith(mocks.adapter, 'tenant-a', 'sid', 'vid', {
      reconsent: true,
      commit: expect.any(Function) as unknown,
    });
  });

  it.each([['no'], [0], [null], [{}]])(
    'rejects a non-boolean reconsent %j before activating',
    async (reconsent) => {
      const response = await adminConsentVersionActivateHandler(context({ body: { reconsent } }));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_request' });
      expect(mocks.activateVersion).not.toHaveBeenCalled();
    }
  );

  it.each([
    [[], 404],
    [[{ status: 'active' }], 400],
    [[{ status: 'draft' }], 200],
  ])('deletes draft version result %#', async (rows, status) => {
    mocks.adapter.query.mockResolvedValueOnce(rows);
    expect((await adminConsentVersionDeleteHandler(context())).status).toBe(status);
  });

  it('lists a user records from the account database with the statement names from metadata', async () => {
    mocks.account.query.mockResolvedValueOnce([
      { id: 'record-1', statement_id: 'statement-1' },
      { id: 'record-2', statement_id: 'statement-gone' },
    ]);
    mocks.adapter.query.mockResolvedValueOnce([
      { id: 'statement-1', slug: 'terms', category: 'terms_of_service' },
    ]);
    await expect((await adminUserConsentRecordsListHandler(context())).json()).resolves.toEqual({
      records: [
        {
          id: 'record-1',
          statement_id: 'statement-1',
          slug: 'terms',
          category: 'terms_of_service',
        },
        // A record whose statement was removed is still listed: it is the evidence.
        { id: 'record-2', statement_id: 'statement-gone', slug: null, category: null },
      ],
    });
    expect(mocks.resolveAccount).toHaveBeenCalledWith(expect.anything(), 'tenant-a', 'userId');
    expect(mocks.adapter.query).toHaveBeenCalledTimes(1);
    expect(mocks.adapter.query.mock.calls[0][0]).not.toContain('user_consent_records');
  });

  it('reads the history from the account database', async () => {
    mocks.account.query.mockResolvedValueOnce([
      {
        id: 'history-1',
        tenant_id: 'tenant-a',
        subject_id: 'userId',
        resource_id: 'statementId',
        event_type: 'granted',
        created_at: 100,
      },
    ]);
    await expect((await adminUserConsentHistoryHandler(context())).json()).resolves.toMatchObject({
      history: [
        { id: 'history-1', action: 'granted', user_id: 'userId', statement_id: 'statementId' },
      ],
    });
    expect(mocks.adapter.query).not.toHaveBeenCalled();
  });

  it('shows no records and no history for a user without an account route', async () => {
    mocks.resolveAccount.mockResolvedValue(null);
    await expect((await adminUserConsentRecordsListHandler(context())).json()).resolves.toEqual({
      records: [],
    });
    await expect((await adminUserConsentHistoryHandler(context())).json()).resolves.toEqual({
      history: [],
    });
    expect((await adminUserConsentWithdrawHandler(context())).status).toBe(404);
  });

  it('withdraws through the atomic service with tenant stores and the authenticated admin actor', async () => {
    expect((await adminUserConsentWithdrawHandler(context())).status).toBe(200);
    expect(mocks.withdraw).toHaveBeenCalledWith(
      { metadata: mocks.adapter, account: mocks.account },
      'tenant-a',
      'userId',
      'statementId',
      { env: {}, actor: { id: 'admin-1', type: 'admin' } }
    );
    expect(mocks.account.execute).not.toHaveBeenCalled();
    expect(mocks.adapter.execute).not.toHaveBeenCalled();
  });
  it.each([
    ['missing', 404],
    ['not_granted', 400],
    ['withdrawal_forbidden', 400],
  ])('rejects invalid withdrawal %s', async (result, status) => {
    mocks.withdraw.mockResolvedValue(result);
    expect((await adminUserConsentWithdrawHandler(context())).status).toBe(status);
  });
  it('fails closed when atomic persistence is unavailable', async () => {
    mocks.withdraw.mockRejectedValue(new Error('statement_consent_atomic_backend_unsupported'));
    expect((await adminUserConsentWithdrawHandler(context())).status).toBe(503);
    mocks.withdraw.mockRejectedValue(new Error('write_failed'));
    expect((await adminUserConsentWithdrawHandler(context())).status).toBe(500);
  });

  it('lists and deletes localizations with tenant/version/language scope', async () => {
    mocks.adapter.query.mockResolvedValueOnce([
      {
        id: 'vid',
        localizations_json: JSON.stringify({
          en: {
            id: 'loc-en',
            title: 'Terms',
            description: 'Desc',
            document_url: null,
            inline_content: null,
            processing_purpose: null,
            withdrawal_impact: null,
            created_at: 1,
            updated_at: 1,
          },
        }),
      },
    ]);
    await expect(
      (await adminConsentLocalizationsListHandler(context())).json()
    ).resolves.toMatchObject({
      localizations: [expect.objectContaining({ language: 'en', title: 'Terms' })],
    });
    mocks.adapter.query.mockResolvedValueOnce([
      {
        id: 'vid',
        status: 'draft',
        updated_at: 1,
        localizations_json: JSON.stringify({
          lang: {
            id: 'loc-lang',
            title: 'Terms',
            description: 'Desc',
            document_url: null,
            inline_content: null,
            processing_purpose: null,
            withdrawal_impact: null,
            created_at: 1,
            updated_at: 1,
          },
        }),
      },
    ]);
    expect((await adminConsentLocalizationDeleteHandler(context())).status).toBe(200);
    const deleteBatch = mocks.adapter.batch.mock.calls[0][0] as PreparedStatement[];
    expect(deleteBatch[0].sql).toContain('UPDATE consent_statement_versions');
    expect(deleteBatch[0].params).toEqual(['{}', expect.any(Number), 'vid', 'sid', 'tenant-a', 1]);
  });

  it.each([[{}], [{ title: 'Title' }]])(
    'requires localization title and description %#',
    async (body) => {
      expect((await adminConsentLocalizationUpsertHandler(context({ body }))).status).toBe(400);
    }
  );

  it.each([undefined, null, '', ' https://example.com/notice '])(
    'inserts localization with public link %#',
    async (document_url) => {
      mocks.adapter.query.mockResolvedValueOnce([
        { id: 'vid', status: 'draft', updated_at: 1, localizations_json: '{}' },
      ]);
      const response = await adminConsentLocalizationUpsertHandler(
        context({
          body: {
            title: 'Privacy',
            description: 'Privacy notice',
            document_url,
            processing_purpose: 'Account',
            withdrawal_impact: 'Deletion',
            inline_content: '<p>notice</p>',
          },
        })
      );
      expect(response.status).toBe(200);
      const batchCall = mocks.adapter.batch.mock.calls[0][0] as PreparedStatement[];
      expect(batchCall[0].sql).toContain('UPDATE consent_statement_versions');
    }
  );

  it('updates an existing localization in localizations_json while preserving its id', async () => {
    mocks.adapter.query.mockResolvedValueOnce([
      {
        id: 'vid',
        status: 'draft',
        updated_at: 1,
        localizations_json: JSON.stringify({
          lang: {
            id: 'localization-1',
            title: 'Old',
            description: 'Old',
            document_url: null,
            inline_content: null,
            processing_purpose: null,
            withdrawal_impact: null,
            created_at: 1,
            updated_at: 1,
          },
        }),
      },
    ]);
    const response = await adminConsentLocalizationUpsertHandler(
      context({ body: { title: 'Privacy', description: 'Notice' } })
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: 'localization-1',
      title: 'Privacy',
      description: 'Notice',
    });
    expect(mocks.adapter.batch).toHaveBeenCalledTimes(1);
  });

  it("does not write a translation of a version that is not this tenant's statement", async () => {
    mocks.adapter.query.mockResolvedValueOnce([]);

    const response = await adminConsentLocalizationUpsertHandler(
      context({
        params: { sid: 'statement-a', vid: 'version-of-b' },
        body: { title: 'T', description: 'D' },
      })
    );

    expect(response.status).toBe(404);
    expect(mocks.adapter.batch).not.toHaveBeenCalled();
    const call = mocks.adapter.query.mock.calls[0] as [string, unknown[]];
    expect(call[0]).toContain('statement_id = ?');
    expect(call[0]).toContain('tenant_id = ?');
    expect(call[1]).toEqual(['version-of-b', 'statement-a', expect.any(String)]);
  });

  it('does not hide unrelated localization persistence failures', async () => {
    mocks.adapter.query.mockResolvedValueOnce([
      { id: 'vid', status: 'draft', updated_at: 1, localizations_json: '{}' },
    ]);
    mocks.adapter.batch.mockRejectedValueOnce(new Error('D1 unavailable'));
    expect(
      (
        await adminConsentLocalizationUpsertHandler(
          context({ body: { title: 'Privacy', description: 'Notice' } })
        )
      ).status
    ).toBe(500);
  });

  it.each([[adminConsentLocalizationsListHandler], [adminConsentLocalizationDeleteHandler]])(
    'returns server_error when auxiliary consent operation fails %#',
    async (handler) => {
      mocks.adapter.query.mockRejectedValueOnce(new Error('failure'));
      expect((await handler(context())).status).toBe(500);
    }
  );
});
