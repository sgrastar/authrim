import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync, type SQLInputValue } from './test-sqlite';

const NOW_SECONDS = 1_800_000_000;

const mocks = vi.hoisted(() => ({
  adapter: {
    query: vi.fn<(sql: string, params?: unknown[]) => Promise<unknown[]>>(),
    queryOne: vi.fn(),
    execute: vi.fn<(sql: string, params?: unknown[]) => Promise<unknown>>(),
    batch: vi.fn(),
    getType: () => 'sqlite',
  },
  validateVersion: vi.fn(),
  logger: { error: vi.fn() },
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: vi.fn(() => 'tenant-a'),
    createAuthContextFromHono: vi.fn(() => ({
      coreAdapter: mocks.adapter,
      repositories: {
        client: {
          findByClientId: async (id: string) => ({
            client_id: id,
            enabled: false,
            updated_at: 1000,
          }),
        },
      },
    })),
    invalidateClientCache: vi.fn(async () => undefined),
    validateVersionFormat: mocks.validateVersion,
    getLogger: vi.fn(() => ({ module: vi.fn(() => mocks.logger) })),
  };
});

import {
  adminClientTrustPoliciesListHandler,
  adminClientTrustPolicyUpsertHandler,
  adminSignInConfirmationPoliciesListHandler,
  adminSignInConfirmationPolicyUpsertHandler,
} from '../admin-consent-policies';

function context(body: unknown = {}, id = 'policy-1', env: Record<string, unknown> = {}) {
  return {
    req: {
      json: vi.fn().mockResolvedValue(body),
      param: vi.fn((name: string) => (name === 'id' ? id : undefined)),
    },
    env,
    json: vi.fn((value: unknown, status = 200) => Response.json(value, { status })),
  } as never;
}

function queueQueries(...results: unknown[][]) {
  for (const result of results) mocks.adapter.query.mockResolvedValueOnce(result);
}

describe('admin client trust and sign-in confirmation policy APIs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adapter.query.mockResolvedValue([]);
    mocks.adapter.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
      const rows: unknown[] = await mocks.adapter.query(sql, params);
      return rows[0] ?? null;
    });
    mocks.adapter.batch.mockImplementation(
      async (statements: Array<{ sql: string; params: unknown[] }>) =>
        Promise.all(
          statements.map(async (s): Promise<unknown> => mocks.adapter.execute(s.sql, s.params))
        )
    );
    mocks.adapter.execute.mockResolvedValue({ success: true, rowsAffected: 1 });
    mocks.validateVersion.mockReturnValue(true);
  });

  describe('client trust and sign-in confirmation policies', () => {
    it.each([
      [{}, 'target_type is invalid'],
      [{ target_type: 'unknown', target_id: 'client-1' }, 'target_type is invalid'],
      [{ target_type: 'oidc_client', target_id: ' ' }, 'target_id is required'],
    ])('rejects invalid trust target %#', async (body, error) => {
      const response = await adminClientTrustPolicyUpsertHandler(context(body));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error_description: error });
    });

    it.each([
      ['oidc_client', []],
      ['saml_sp', []],
      [
        'oidc_client',
        [
          {
            client_id: 'app-1',
            trust_policy_json: JSON.stringify({
              id: 'existing',
              name: 'oidc_client-app-1-trust',
              display_name: 'Existing',
              first_party: 0,
              trusted: 0,
              skip_authorization_consent: 0,
              is_active: 1,
            }),
          },
        ],
      ],
    ])('upserts %s trust policy with existing=%s', async (targetType, existing) => {
      if (targetType === 'oidc_client') {
        queueQueries([{ client_id: 'app-1' }], existing, [], []);
      } else {
        queueQueries([{ id: 'app-1' }], existing, [], []);
      }
      const response = await adminClientTrustPolicyUpsertHandler(
        context({
          target_type: targetType,
          target_id: ' app-1 ',
          display_name: '',
          description: ' Description ',
          first_party: 1,
          trusted: true,
          skip_authorization_consent: true,
          is_active: false,
        })
      );
      expect(response.status).toBe(200);
      expect(mocks.adapter.execute).toHaveBeenCalledWith(
        expect.stringContaining(
          targetType === 'oidc_client'
            ? 'UPDATE oauth_clients SET trust_policy_json'
            : 'UPDATE external_identity_providers'
        ),
        expect.any(Array)
      );
      const storedJson = JSON.parse(
        String(mocks.adapter.execute.mock.calls[0]?.[1]?.[0])
      ) as Record<string, unknown>;
      expect(storedJson).toMatchObject({
        description: 'Description',
        first_party: 1,
        trusted: 1,
        skip_authorization_consent: 1,
        is_active: 0,
      });
      if (existing.length) {
        expect(storedJson.id).toBe('existing');
      }
    });

    it('rejects a missing or cross-tenant OIDC client target', async () => {
      const response = await adminClientTrustPolicyUpsertHandler(
        context({
          target_type: 'oidc_client',
          target_id: 'other-tenant-client',
          first_party: true,
          trusted: true,
          skip_authorization_consent: true,
        })
      );

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error: 'not_found',
        error_description: 'OIDC client was not found',
      });
      expect(mocks.adapter.query).toHaveBeenCalledWith(
        expect.stringContaining('tenant_id = ? AND client_id = ?'),
        ['tenant-a', 'other-tenant-client']
      );
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('rejects disabling first-party trust while App Login is enabled', async () => {
      queueQueries([{ client_id: 'app-1' }]);
      const settings = {
        get: vi.fn().mockResolvedValue(JSON.stringify({ 'client.app_login_enabled': true })),
      };
      const response = await adminClientTrustPolicyUpsertHandler(
        context(
          {
            target_type: 'oidc_client',
            target_id: 'app-1',
            first_party: false,
            is_active: true,
          },
          'policy-1',
          { SETTINGS: settings }
        )
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error_description: expect.stringContaining('first-party Client Trust Policy'),
      });
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('lists trust policies and handles query failures', async () => {
      mocks.adapter.query.mockResolvedValueOnce([{ id: 'trust-1' }]);
      expect((await adminClientTrustPoliciesListHandler(context())).status).toBe(200);
      mocks.adapter.query.mockRejectedValueOnce(new Error('query failed'));
      expect((await adminClientTrustPoliciesListHandler(context())).status).toBe(500);
    });

    it('returns a stable trust upsert error', async () => {
      mocks.adapter.query.mockRejectedValueOnce(new Error('query failed'));
      expect(
        (
          await adminClientTrustPolicyUpsertHandler(
            context({ target_type: 'oidc_client', target_id: 'client-1' })
          )
        ).status
      ).toBe(500);
    });

    it('rejects unsupported sign-in confirmation modes', async () => {
      expect(
        (await adminSignInConfirmationPolicyUpsertHandler(context({ mode: 'sometimes' }))).status
      ).toBe(400);
    });

    it.each([
      [[], 'create'],
      [
        [
          {
            sign_in_confirmation_policies_json: JSON.stringify([
              { id: 'existing', trigger_type: 'login', mode: 'disabled' },
            ]),
          },
        ],
        'update',
      ],
    ])('upserts sign-in policy through %s path', async (existing, modeLabel) => {
      queueQueries(existing, []);
      const response = await adminSignInConfirmationPolicyUpsertHandler(
        context({
          mode: 'every_time',
          display_name: ' Confirm login ',
          description: null,
          remember_duration_days: 30,
          show_application_context: false,
          show_tenant_context: 0,
          is_active: true,
        })
      );
      expect(response.status).toBe(200);
      expect(mocks.adapter.execute).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE tenants'),
        expect.arrayContaining([expect.any(String), expect.any(Number), 'tenant-a'])
      );
      expect(mocks.adapter.execute.mock.calls[0]?.[1]).toHaveLength(4);
      const saved = JSON.parse(String(mocks.adapter.execute.mock.calls[0]?.[1]?.[0])) as Array<
        Record<string, unknown>
      >;
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        display_name: 'Confirm login',
        mode: 'every_time',
        remember_duration_days: 30,
        show_application_context: 0,
        show_tenant_context: 0,
        is_active: 1,
      });
      if (modeLabel === 'update') {
        expect(saved[0].id).toBe('existing');
      }
    });

    it.each([
      ['older than the clock', NOW_SECONDS - 100, NOW_SECONDS],
      ['the clock', NOW_SECONDS, NOW_SECONDS + 1],
      ['ahead of the clock', NOW_SECONDS + 50, NOW_SECONDS + 51],
    ])(
      'writes the tenant version in seconds and only forward (stored: %s), the policy times in milliseconds',
      async (_label, stored, written) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW_SECONDS * 1000 + 250);
        try {
          queueQueries([], []);
          await adminSignInConfirmationPolicyUpsertHandler(context({ mode: 'every_time' }));
        } finally {
          vi.useRealTimers();
        }
        const [sql, params] = mocks.adapter.execute.mock.calls[0] as unknown as [
          string,
          SQLInputValue[],
        ];
        const db = new DatabaseSync(':memory:');
        db.exec(
          'CREATE TABLE tenants (id TEXT PRIMARY KEY, sign_in_confirmation_policies_json TEXT, updated_at INTEGER NOT NULL)'
        );
        for (const id of ['tenant-a', 'tenant-b'])
          db.prepare('INSERT INTO tenants (id, updated_at) VALUES (?, ?)').run(id, stored);
        db.prepare(sql).run(...params);
        const read = (id: string) =>
          db.prepare('SELECT * FROM tenants WHERE id = ?').get(id) as {
            sign_in_confirmation_policies_json: string | null;
            updated_at: number;
          };
        expect(read('tenant-a').updated_at).toBe(written);
        expect(JSON.parse(read('tenant-a').sign_in_confirmation_policies_json ?? '[]')).toEqual([
          expect.objectContaining({
            mode: 'every_time',
            created_at: NOW_SECONDS * 1000 + 250,
            updated_at: NOW_SECONDS * 1000 + 250,
          }),
        ]);
        expect(read('tenant-b')).toMatchObject({
          sign_in_confirmation_policies_json: null,
          updated_at: stored,
        });
        db.close();
      }
    );

    it.each([
      [undefined, 365],
      [-1, 365],
      [3651, 365],
      [1.5, 365],
      [0, 0],
    ])('normalizes remember_duration_days=%s to %s', async (input, expected) => {
      queueQueries([], []);
      await adminSignInConfirmationPolicyUpsertHandler(context({ remember_duration_days: input }));
      const saved = JSON.parse(String(mocks.adapter.execute.mock.calls[0]?.[1]?.[0])) as Array<
        Record<string, unknown>
      >;
      expect(saved[0]?.remember_duration_days).toBe(expected);
    });

    it('lists sign-in policies and handles failures', async () => {
      mocks.adapter.query.mockResolvedValueOnce([{ id: 'signin-1' }]);
      expect((await adminSignInConfirmationPoliciesListHandler(context())).status).toBe(200);
      mocks.adapter.query.mockRejectedValueOnce(new Error('query failed'));
      expect((await adminSignInConfirmationPoliciesListHandler(context())).status).toBe(500);
    });

    it('returns a stable sign-in upsert error', async () => {
      mocks.adapter.query.mockRejectedValueOnce(new Error('query failed'));
      expect((await adminSignInConfirmationPolicyUpsertHandler(context({}))).status).toBe(500);
    });
  });
});
