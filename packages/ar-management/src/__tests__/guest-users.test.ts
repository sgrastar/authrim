import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync, type SQLInputValue } from './test-sqlite';
const mocks = vi.hoisted(() => ({
  adapter: { query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), getType: () => 'sqlite' },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  getTenantIdFromContext: () => 'tenant-a',
  createAuthContextFromHono: () => ({ coreAdapter: mocks.adapter }),
  createPIIContextFromHono: () => ({ defaultPiiAdapter: mocks.adapter }),
  getLogger: () => ({ module: () => mocks.logger }),
}));
import {
  cleanupExpiredGuestUsers,
  deleteGuestUser,
  getGuestUser,
  getGuestUserUpgrades,
  listGuestUsers,
} from '../routes/guest-users';
const readJson = async <T>(response: Response): Promise<T> => await response.json();
function context(
  options: {
    body?: unknown;
    bodyError?: boolean;
    id?: string;
    query?: Record<string, string>;
    env?: Record<string, unknown>;
  } = {}
) {
  return {
    req: {
      param: vi.fn(() => options.id),
      query: vi.fn((n: string) => options.query?.[n]),
      header: vi.fn(() => undefined),
      json: options.bodyError
        ? vi.fn().mockRejectedValue(new SyntaxError('bad'))
        : vi.fn().mockResolvedValue(options.body ?? {}),
    },
    env: options.env ?? {},
    get: vi.fn((name: string) =>
      name === 'adminAuth' ? { userId: 'admin-1' } : name === 'tenantId' ? 'tenant-a' : undefined
    ),
    json: vi.fn((v: unknown, s: number = 200) => Response.json(v, { status: s })),
  } as never;
}
function user(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    account_type: 'user',
    registration_state: 'guest',
    created_at: 1767225600,
    last_login_at: null,
    metadata_json: JSON.stringify({ last_login_at: 100 }),
    ...overrides,
  };
}
describe('guest account administration read models and input validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adapter.query.mockReset();
    mocks.adapter.queryOne.mockReset();
    mocks.adapter.execute.mockReset();
    mocks.adapter.query.mockResolvedValue([]);
    mocks.adapter.queryOne.mockResolvedValue(null);
    mocks.adapter.execute.mockResolvedValue({ success: true, rowsAffected: 1 });
  });
  it.each([false, true])('lists guest accounts include_expired=%s', async (includeExpired) => {
    mocks.adapter.query.mockResolvedValueOnce([
      {
        user_id: 'u1',
        primary_device_id: null,
        primary_resume_credential_hash: null,
        devices_json: JSON.stringify([
          {
            id: 'c1',
            resume_credential_hash: 'a'.repeat(64),
            expires_at: null,
            created_at: 1,
            last_used_at: 2,
            is_active: includeExpired ? 0 : 1,
          },
          {
            id: 'c2',
            resume_credential_hash: 'b'.repeat(64),
            expires_at: null,
            created_at: 1,
            last_used_at: 2,
            is_active: 0,
          },
        ]),
        created_at: 1,
        updated_at: 2,
      },
    ]);
    const body = await readJson<{ users: Array<Record<string, unknown>>; limit: number }>(
      await listGuestUsers(
        context({ query: { limit: '500', offset: '0', include_expired: String(includeExpired) } })
      )
    );
    expect(body.limit).toBe(100);
    expect(body.users[0]).toMatchObject({
      user_id: 'u1',
      credential_count: includeExpired ? 2 : 1,
      has_active_resume_credential: !includeExpired,
    });
    const sql = String(mocks.adapter.query.mock.calls[0][0]);
    expect(sql).toContain('FROM guest_accounts ga');
    expect(sql).toContain('uc.tenant_id = ga.tenant_id');
    expect(sql).toContain("uc.registration_state = 'guest'");
    expect(sql).toContain('uc.deleted_at IS NULL');
  });
  it.each([
    [{ limit: '0' }, 400],
    [{ limit: 'not-a-number' }, 400],
    [{ offset: '-1' }, 400],
    [{ include_expired: 'yes' }, 400],
  ])('rejects invalid list pagination %#', async (query, status) => {
    expect((await listGuestUsers(context({ query }))).status).toBe(status);
    expect(mocks.adapter.query).not.toHaveBeenCalled();
  });
  it('defaults list count and handles failure', async () => {
    await expect((await listGuestUsers(context())).json()).resolves.toMatchObject({ total: 0 });
    mocks.adapter.query.mockRejectedValueOnce(new Error('failure'));
    expect((await listGuestUsers(context())).status).toBe(503);
  });
  it('lists only live guest accounts from the current tenant', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE identity_accounts (
          tenant_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          account_type TEXT NOT NULL,
          registration_state TEXT NOT NULL,
          deleted_at INTEGER
        );
        CREATE TABLE guest_accounts (
          tenant_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          primary_device_id TEXT,
          primary_resume_credential_hash TEXT,
          devices_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, user_id)
        );
        INSERT INTO identity_accounts VALUES
          ('tenant-a', 'guest-a', 'user', 'guest', NULL),
          ('tenant-a', 'shared-id', 'user', 'registered', NULL),
          ('tenant-b', 'shared-id', 'user', 'guest', NULL),
          ('tenant-a', 'deleted-guest', 'user', 'guest', 1);
      `);
      const insertGuest = db.prepare('INSERT INTO guest_accounts VALUES (?, ?, ?, ?, ?, ?, ?)');
      insertGuest.run(
        'tenant-a',
        'guest-a',
        'c1',
        'a'.repeat(64),
        JSON.stringify([
          {
            id: 'c1',
            resume_credential_hash: 'a'.repeat(64),
            expires_at: null,
            created_at: 1,
            last_used_at: 4,
            is_active: 1,
          },
        ]),
        1,
        4
      );
      insertGuest.run(
        'tenant-a',
        'shared-id',
        'c2',
        'b'.repeat(64),
        JSON.stringify([
          {
            id: 'c2',
            resume_credential_hash: 'b'.repeat(64),
            expires_at: null,
            created_at: 2,
            last_used_at: 5,
            is_active: 1,
          },
        ]),
        2,
        5
      );
      insertGuest.run(
        'tenant-a',
        'deleted-guest',
        'c3',
        'c'.repeat(64),
        JSON.stringify([
          {
            id: 'c3',
            resume_credential_hash: 'c'.repeat(64),
            expires_at: null,
            created_at: 3,
            last_used_at: 6,
            is_active: 1,
          },
        ]),
        3,
        6
      );
      insertGuest.run(
        'tenant-b',
        'shared-id',
        'c4',
        'd'.repeat(64),
        JSON.stringify([
          {
            id: 'c4',
            resume_credential_hash: 'd'.repeat(64),
            expires_at: null,
            created_at: 4,
            last_used_at: 7,
            is_active: 1,
          },
        ]),
        4,
        7
      );
      mocks.adapter.queryOne.mockImplementation(async (sql: string, params: SQLInputValue[]) =>
        db.prepare(sql).get(...params)
      );
      mocks.adapter.query.mockImplementation(async (sql: string, params: SQLInputValue[]) =>
        db.prepare(sql).all(...params)
      );

      const response = await listGuestUsers(
        context({ query: { include_expired: 'true', limit: '100', offset: '0' } })
      );
      await expect(response.json()).resolves.toMatchObject({
        total: 1,
        users: [{ user_id: 'guest-a' }],
      });
    } finally {
      db.close();
    }
  });
  it('requires anonymous user ID', async () => {
    expect((await getGuestUser(context())).status).toBe(400);
    expect((await getGuestUserUpgrades(context())).status).toBe(400);
    expect((await deleteGuestUser(context())).status).toBe(400);
  });
  it.each([null, user({ registration_state: 'registered' }), user()])(
    'gets anonymous user state %#',
    async (value) => {
      mocks.adapter.queryOne.mockResolvedValueOnce(value);
      if (value?.registration_state === 'guest') {
        mocks.adapter.queryOne.mockResolvedValueOnce({
          user_id: 'user-1',
          upgrade_operation_id: 'up-1',
          upgraded_user_id: 'human-1',
          upgrade_method: 'email',
          upgrade_provider_id: null,
          preserve_sub: 1,
          upgraded_at: 3,
          data_migrated: 0,
          primary_device_id: 'd1',
          primary_resume_credential_hash: 'a'.repeat(64),
          devices_json: JSON.stringify([
            {
              id: 'd1',
              resume_credential_hash: 'a'.repeat(64),
              expires_at: null,
              created_at: 1,
              last_used_at: 2,
              is_active: 1,
            },
          ]),
          upgrades_json: JSON.stringify([
            {
              id: 'up-1',
              guest_user_id: 'user-1',
              upgraded_user_id: 'human-1',
              upgrade_method: 'email',
              provider_id: null,
              preserve_sub: 1,
              upgraded_at: 3,
              data_migrated: 0,
            },
          ]),
          created_at: 1,
          updated_at: 2,
        });
      }
      const response = await getGuestUser(context({ id: 'user-1' }));
      expect(response.status).toBe(!value ? 404 : value.registration_state === 'guest' ? 200 : 400);
    }
  );
  it('formats an absent upgrade and expired browser resume credential', async () => {
    mocks.adapter.queryOne.mockResolvedValueOnce(user());
    mocks.adapter.queryOne.mockResolvedValueOnce({
      user_id: 'user-1',
      upgrade_operation_id: null,
      upgraded_user_id: null,
      upgrade_method: null,
      upgrade_provider_id: null,
      preserve_sub: 1,
      upgraded_at: null,
      data_migrated: 0,
      primary_device_id: null,
      primary_resume_credential_hash: null,
      devices_json: JSON.stringify([
        {
          id: 'd1',
          resume_credential_hash: 'a'.repeat(64),
          expires_at: Date.now() - 1,
          created_at: 1,
          last_used_at: 2,
          is_active: 0,
        },
      ]),
      upgrades_json: '[]',
      created_at: 1,
      updated_at: 2,
    });
    const body = await (await getGuestUser(context({ id: 'user-1' }))).json();
    expect(body).toMatchObject({
      upgrade: null,
      resume_credentials: [{ is_expired: true, is_active: false }],
    });
  });
  it('lists normalized upgrade history and handles failures', async () => {
    mocks.adapter.query.mockResolvedValueOnce([
      {
        user_id: 'u1',
        upgrade_operation_id: 'up1',
        upgraded_user_id: 'u2',
        upgrade_method: 'email',
        upgrade_provider_id: null,
        preserve_sub: 1,
        upgraded_at: 1,
        data_migrated: 0,
        upgrades_json: JSON.stringify([
          {
            id: 'up1',
            guest_user_id: 'u1',
            upgraded_user_id: 'u2',
            upgrade_method: 'email',
            provider_id: null,
            preserve_sub: 1,
            upgraded_at: 1,
            data_migrated: 0,
          },
        ]),
      },
    ]);
    await expect((await getGuestUserUpgrades(context({ id: 'u1' }))).json()).resolves.toMatchObject(
      { upgrades: [{ preserve_sub: true, data_migrated: false }] }
    );
    mocks.adapter.query.mockRejectedValueOnce(new Error('failure'));
    expect((await getGuestUserUpgrades(context({ id: 'u1' }))).status).toBe(503);
  });
  it('handles anonymous user get failure', async () => {
    mocks.adapter.queryOne.mockRejectedValueOnce(new Error('failure'));
    expect((await getGuestUser(context({ id: 'u' }))).status).toBe(503);
  });
  it('defaults cleanup to safe dry-run on empty/malformed body', async () => {
    mocks.adapter.query.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        user_id: 'u1',
        primary_device_id: 'c1',
        primary_resume_credential_hash: 'a'.repeat(64),
        devices_json: JSON.stringify([
          {
            id: 'c1',
            resume_credential_hash: 'a'.repeat(64),
            expires_at: Date.now() - 3600000,
            created_at: 1,
            last_used_at: 1,
            is_active: 1,
          },
        ]),
        created_at: 1,
        updated_at: 1,
      },
    ]);
    const response = await cleanupExpiredGuestUsers(context({ bodyError: true }));
    await expect(response.json()).resolves.toMatchObject({
      dry_run: true,
      expired_count: 1,
      expired_credentials: [{ credential_id: 'c1', expired_since_hours: 1 }],
    });
  });
  it('caps dry-run cleanup limit', async () => {
    expect(
      (await cleanupExpiredGuestUsers(context({ body: { dry_run: true, limit: 5000 } }))).status
    ).toBe(200);
    expect(mocks.adapter.query).toHaveBeenCalledTimes(2);
    expect(mocks.adapter.query.mock.calls[0][1]).toEqual(['tenant-a', 17]);
    expect(mocks.adapter.query.mock.calls[1][1]).toEqual(['tenant-a']);
  });
  it.each([{ dry_run: 'false' }, { limit: 0 }, { limit: 1.5 }, { limit: '10' }])(
    'rejects invalid cleanup input %#',
    async (body) => {
      expect((await cleanupExpiredGuestUsers(context({ body }))).status).toBe(400);
      expect(mocks.adapter.query).not.toHaveBeenCalled();
    }
  );
});
