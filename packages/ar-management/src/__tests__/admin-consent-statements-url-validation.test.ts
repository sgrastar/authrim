import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, Env, PreparedStatement } from '@authrim/ar-lib-core';

const mocked = vi.hoisted(() => ({
  getTenantIdFromContext: vi.fn(),
  createAuthContextFromHono: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async () => {
  const actual =
    await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
  return {
    ...actual,
    getTenantIdFromContext: mocked.getTenantIdFromContext,
    createAuthContextFromHono: mocked.createAuthContextFromHono,
  };
});

vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: vi.fn() }));

import { adminConsentLocalizationUpsertHandler } from '../admin-consent-statements';

function createMockAdapter(
  options: {
    localizationExists?: boolean;
  } = {}
): DatabaseAdapter {
  const initialLocalizations = options.localizationExists
    ? JSON.stringify({
        en: {
          id: 'loc-1',
          title: 'Old title',
          description: 'Old description',
          document_url: 'https://example.com/old',
          inline_content: null,
          processing_purpose: null,
          withdrawal_impact: null,
          created_at: 1,
          updated_at: 1,
        },
      })
    : '{}';
  const query = vi.fn(async <T>(sql: string): Promise<T[]> => {
    if (sql.includes('FROM consent_statement_versions')) {
      return [
        {
          id: 'ver-1',
          status: 'draft',
          updated_at: 1,
          localizations_json: initialLocalizations,
        },
      ] as T[];
    }
    return [];
  });
  const transactionImpl: DatabaseAdapter['transaction'] = async <T>(
    fn: Parameters<DatabaseAdapter['transaction']>[0]
  ): Promise<T> =>
    (await fn({} as Parameters<Parameters<DatabaseAdapter['transaction']>[0]>[0])) as T;

  const execute: DatabaseAdapter['execute'] = vi
    .fn()
    .mockResolvedValue({ success: true, rowsAffected: 1 });
  return {
    query: query as unknown as DatabaseAdapter['query'],
    queryOne: vi.fn().mockResolvedValue(null),
    execute,
    transaction: vi.fn(transactionImpl) as unknown as DatabaseAdapter['transaction'],
    batch: vi.fn(async (statements: PreparedStatement[]) =>
      Promise.all(statements.map((stmt) => execute(stmt.sql, stmt.params)))
    ),
    isHealthy: vi.fn().mockResolvedValue(true),
    getType: vi.fn().mockReturnValue('mock'),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockContext(options: {
  params?: Record<string, string>;
  body?: Record<string, unknown>;
}) {
  const contextStore = new Map<string, unknown>();

  return {
    req: {
      path: '/api/admin/consent-statements/stmt-1/versions/ver-1/localizations/en',
      param: vi.fn((name: string) => options.params?.[name]),
      json: vi.fn().mockResolvedValue(options.body ?? {}),
    },
    env: {} as Env,
    json: vi.fn((body, status = 200) => new Response(JSON.stringify(body), { status })),
    get: vi.fn((key: string) => contextStore.get(key)),
    set: vi.fn((key: string, value: unknown) => contextStore.set(key, value)),
  } as any;
}

async function responseJson<T>(response: Response): Promise<T> {
  return await response.json();
}

describe('admin consent statement URL validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.getTenantIdFromContext.mockReturnValue('default');
  });

  it('rejects unsafe localization document_url before writing to storage', async () => {
    const coreAdapter = createMockAdapter({ localizationExists: true });
    mocked.createAuthContextFromHono.mockReturnValue({ coreAdapter });

    const response = await adminConsentLocalizationUpsertHandler(
      createMockContext({
        params: { sid: 'stmt-1', vid: 'ver-1', lang: 'en' },
        body: {
          title: 'Privacy notice',
          description: 'Read this notice',
          document_url: 'javascript:alert(1)',
        },
      })
    );
    const body = await responseJson<{ error: string; error_description: string }>(response);

    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_request');
    expect(body.error_description).toBe('document_url must be an http(s) URL');
    expect(coreAdapter.batch).not.toHaveBeenCalled();
    expect(coreAdapter.execute).not.toHaveBeenCalled();
  });

  it('stores normalized http(s) localization document_url values in localizations_json', async () => {
    const coreAdapter = createMockAdapter({ localizationExists: true });
    mocked.createAuthContextFromHono.mockReturnValue({ coreAdapter });

    const response = await adminConsentLocalizationUpsertHandler(
      createMockContext({
        params: { sid: 'stmt-1', vid: 'ver-1', lang: 'en' },
        body: {
          title: 'Privacy notice',
          description: 'Read this notice',
          document_url: ' https://example.com/privacy ',
        },
      })
    );

    expect(response.status).toBe(200);
    expect(coreAdapter.batch).toHaveBeenCalledTimes(1);
    const updateParams = vi.mocked(coreAdapter.execute).mock.calls[0]?.[1];
    expect(updateParams).toEqual([
      expect.any(String),
      expect.any(Number),
      'ver-1',
      'stmt-1',
      'default',
      1,
    ]);
    const storedMap = JSON.parse(String(updateParams?.[0])) as Record<
      string,
      Record<string, unknown>
    >;
    expect(storedMap.en).toMatchObject({
      id: 'loc-1',
      title: 'Privacy notice',
      description: 'Read this notice',
      document_url: 'https://example.com/privacy',
      inline_content: null,
    });
  });

  it('stores optional localization user-facing fields in localizations_json', async () => {
    const coreAdapter = createMockAdapter({ localizationExists: false });
    mocked.createAuthContextFromHono.mockReturnValue({ coreAdapter });

    const response = await adminConsentLocalizationUpsertHandler(
      createMockContext({
        params: { sid: 'stmt-1', vid: 'ver-1', lang: 'en' },
        body: {
          title: 'Attribute release',
          description: 'Review released attributes',
          processing_purpose: 'SAML attribute release confirmation',
          inline_content: '<p>Allow release?</p>',
        },
      })
    );

    expect(response.status).toBe(200);
    expect(coreAdapter.batch).toHaveBeenCalledTimes(1);
    const updateParams = vi.mocked(coreAdapter.execute).mock.calls[0]?.[1];
    const storedMap = JSON.parse(String(updateParams?.[0])) as Record<
      string,
      Record<string, unknown>
    >;
    expect(storedMap.en).toMatchObject({
      title: 'Attribute release',
      description: 'Review released attributes',
      processing_purpose: 'SAML attribute release confirmation',
      inline_content: '<p>Allow release?</p>',
      document_url: null,
    });
  });
});
