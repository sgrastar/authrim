import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';
import type { SQLiteDatabase } from './test-sqlite';

/**
 * GET /api/admin/roles, GET /api/admin/groups/:id and GET /api/admin/sessions on a runtime that
 * supplies its own account directory (RuntimeDataPorts.accountDirectory) instead of the
 * Cloudflare registry: the same response as the registry-backed path for the same data, without
 * touching the registry or the cross-shard search, and the same results when the stores answer as
 * PostgreSQL does (BIGINT and COUNT as strings, booleans as booleans).
 */

type Store = { db: SQLiteDatabase; adapter: DatabaseAdapter };

const state = vi.hoisted(() => ({
  metadata: null as unknown as { adapter: unknown },
  /** The metadata database as the request reads it (wrapped to answer as PostgreSQL does). */
  metadataView: null as DatabaseAdapter | null,
  accounts: [] as Array<{ adapter: unknown; users: Set<string> }>,
  /** Whether the tenant's accounts are routed to their own stores. */
  routed: true,
  registry: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  crossShardContacts: vi.fn<(input: { userIds: string[] }) => Promise<unknown>>(),
}));

vi.mock('../cross-shard-account-list', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cross-shard-account-list')>()),
  CrossShardAccountExactSearchService: class {
    findAdminContacts(input: { tenantId: string; userIds: string[] }): Promise<unknown> {
      return state.crossShardContacts(input);
    }
  },
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  state.registry.mockImplementation(async () =>
    state.accounts.map((account, index) => ({
      bindingRef: `USERS_${index}`,
      source: account.adapter,
    }))
  );
  return {
    ...actual,
    getTenantIdFromContext: vi.fn(() => 'tenant-a'),
    getTenantMetadataContextFromHono: vi.fn(() => ({
      tenantId: 'tenant-a',
      coreDb: state.metadataView ?? state.metadata.adapter,
      route: state.routed ? { allocationScope: 'shared_pool' } : {},
    })),
    createAuthContextFromHono: vi.fn(() => ({
      coreAdapter: state.metadataView ?? state.metadata.adapter,
    })),
    resolveTenantAssignedDatabaseSourcesFromRegistry: (...args: unknown[]): Promise<unknown> =>
      state.registry(...args),
    getLogger: vi.fn(() => ({
      module: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
    })),
    // A user's contact is found in the account database it is read from, and only there.
    CanonicalSensitiveValueResolver: class {
      constructor(readonly pii: DatabaseAdapter) {}
    },
    CanonicalRuntimeUserProjectionRepository: class {
      constructor(
        private readonly core: DatabaseAdapter,
        private readonly tenantId: string
      ) {}
      async findByLegacyUserId(userId: string) {
        const row = await this.core.queryOne<{ id: string }>(
          'SELECT id FROM identity_accounts WHERE tenant_id = ? AND legacy_user_id = ?',
          [this.tenantId, userId]
        );
        return row ? { id: userId, email: `${userId}@example.test`, name: `Name ${userId}` } : null;
      }
    },
  };
});

const piiReads = vi.hoisted(() => [] as Array<{ key: string; adapter: unknown; userId: string }>);
vi.mock('../admin-pii-access-log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../admin-pii-access-log')>();
  return {
    ...actual,
    noteAdminPiiRead: vi.fn(
      (
        log: Parameters<typeof actual.noteAdminPiiRead>[0],
        store: { key: string; adapter: unknown },
        userId: string,
        ...rest: unknown[]
      ) => {
        piiReads.push({ key: store.key, adapter: store.adapter, userId });
        return (actual.noteAdminPiiRead as (...args: unknown[]) => unknown)(
          log,
          store,
          userId,
          ...rest
        );
      }
    ),
    scheduleAdminPiiAccessLog: vi.fn(),
  };
});

import { adminRolesListHandler } from '../admin-rbac';
import { adminGroupGetHandler } from '../admin-groups';
import { adminSessionsListHandler } from '../admin-user-sessions';

const NOW = Math.floor(Date.now() / 1000);

function directory() {
  return {
    listAdminUsers: vi.fn(),
    findAdminUser: vi.fn(),
    findAdminContacts: vi.fn(async (input: { tenantId: string; userIds: readonly string[] }) =>
      input.userIds.flatMap((id) => {
        const index = state.accounts.findIndex(({ users }) => users.has(id));
        return index < 0
          ? []
          : [
              {
                id: `account:${id}`,
                legacyUserId: id,
                tenantId: 'tenant-a',
                accountType: 'user',
                lifecycleState: 'active',
                displayLabel: null,
                createdAt: NOW,
                coreBindingRef: `USERS_${index}`,
                piiBindingRef: `PII_${index}`,
                coreDb: state.accounts[index].adapter,
                piiDb: state.accounts[index].adapter,
              },
            ];
      })
    ),
    listAccountStores: vi.fn(async () =>
      state.accounts.map(({ adapter }, index) => ({
        coreBindingRef: `USERS_${index}`,
        piiBindingRef: `PII_${index}`,
        coreDb: adapter,
        piiDb: adapter,
      }))
    ),
  };
}

function context(
  options: {
    id?: string;
    query?: Record<string, string>;
    port?: ReturnType<typeof directory>;
    permissions?: string[];
  } = {}
) {
  const values = new Map<string, unknown>([
    [
      'adminAuth',
      { userId: 'admin-1', maxGrantTier: 3, permissions: options.permissions ?? ['admin:*'] },
    ],
  ]);
  return {
    get: (key: string) => values.get(key),
    set: (key: string, value: unknown) => values.set(key, value),
    req: {
      param: (name: string) => (name === 'id' ? options.id : undefined),
      query: (name: string) => options.query?.[name],
    },
    env: {
      ...Object.fromEntries(
        state.accounts.flatMap(({ adapter }, index) => [
          [`USERS_${index}`, adapter],
          [`PII_${index}`, adapter],
        ])
      ),
      ...(options.port ? { RUNTIME_DATA_PORTS: { accountDirectory: options.port } } : {}),
    },
    json: (body: unknown, status = 200) => Response.json(body, { status }),
  } as never;
}

/** The adapter as PostgreSQL answers: BIGINT and COUNT as decimal strings, flags as booleans. */
function postgresLike(adapter: DatabaseAdapter): DatabaseAdapter {
  const bigint = new Set(['created_at', 'updated_at', 'expires_at', 'count']);
  const row = (value: unknown) =>
    value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value).map(([key, field]) => [
            key,
            bigint.has(key) && typeof field === 'number'
              ? String(field)
              : key === 'is_system' && typeof field === 'number'
                ? field !== 0
                : field,
          ])
        )
      : value;
  return {
    ...adapter,
    query: async (sql: string, params?: unknown[]) =>
      (await adapter.query<unknown>(sql, params)).map(row),
    queryOne: async (sql: string, params?: unknown[]) =>
      row(await adapter.queryOne<unknown>(sql, params)),
    getType: () => 'postgres',
  } as DatabaseAdapter;
}

function addUser(store: Store, id: string) {
  store.db
    .prepare(
      `INSERT INTO identity_accounts
         (id, tenant_id, account_type, lifecycle_state, legacy_user_id, created_at, updated_at)
       VALUES (?, 'tenant-a', 'user', 'active', ?, ?, ?)`
    )
    .run(`account:${id}`, id, NOW, NOW);
  state.accounts.find(({ adapter }) => adapter === store.adapter)!.users.add(id);
}

async function body(response: Response) {
  return { status: response.status, json: await response.json<Record<string, unknown>>() };
}

describe('Admin RBAC and session reads through a runtime account directory', () => {
  let metadata: Store;
  let first: Store;
  let second: Store;

  beforeEach(() => {
    vi.clearAllMocks();
    piiReads.length = 0;
    metadata = openCoreStore();
    first = openCoreStore();
    second = openCoreStore();
    state.metadata = metadata;
    state.metadataView = null;
    state.routed = true;
    state.accounts = [
      { adapter: first.adapter, users: new Set() },
      { adapter: second.adapter, users: new Set() },
    ];
    state.crossShardContacts.mockImplementation((input: { userIds: string[] }) => {
      const routes = new Map();
      for (const id of input.userIds) {
        const index = state.accounts.findIndex(({ users }) => users.has(id));
        if (index >= 0) {
          routes.set(id, { coreBindingRef: `USERS_${index}`, piiBindingRef: `PII_${index}` });
        }
      }
      return Promise.resolve(routes);
    });
    metadata.db
      .prepare(
        `INSERT INTO roles (id, tenant_id, name, permissions_json, created_at, updated_at,
           role_type, is_system)
         VALUES ('role-a', 'tenant-a', 'auditor', '["audit:read"]', ?, ?, 'custom', 0),
                ('role-b', 'tenant-a', 'editor', '["doc:write"]', ?, ?, 'system', 1),
                ('role-x', 'tenant-b', 'other', '["x:y"]', ?, ?, 'custom', 0)`
      )
      // role-b's times are in milliseconds, as some rows are.
      .run(NOW, NOW, NOW * 1000, NOW * 1000, NOW, NOW);
    metadata.db
      .prepare(
        `INSERT INTO "groups" (id, tenant_id, group_key, display_name, created_at, updated_at)
         VALUES ('grp-root', 'tenant-a', 'root', 'Root', ?, ?)`
      )
      .run(NOW, NOW);
    metadata.db
      .prepare(
        `INSERT INTO "groups" (id, tenant_id, group_key, display_name, parent_group_id, created_at,
           updated_at)
         VALUES ('grp-child', 'tenant-a', 'child', 'Child', 'grp-root', ?, ?)`
      )
      .run(NOW, NOW);
    metadata.db
      .prepare(
        `INSERT INTO group_role_assignments
           (id, tenant_id, group_id, role_id, created_at, updated_at)
         VALUES ('gra-1', 'tenant-a', 'grp-child', 'role-a', ?, ?)`
      )
      .run(NOW, NOW);
    addUser(first, 'user-1');
    addUser(first, 'user-2');
    addUser(second, 'user-3');
    for (const [store, id, subject, role, tenant] of [
      [first, 'ra-1', 'user-1', 'role-a', 'tenant-a'],
      [first, 'ra-2', 'user-2', 'role-b', 'tenant-a'],
      [second, 'ra-3', 'user-3', 'role-a', 'tenant-a'],
      // Another tenant's assignment in the same store is not counted.
      [second, 'ra-4', 'user-9', 'role-a', 'tenant-b'],
    ] as const) {
      store.db
        .prepare(
          `INSERT INTO role_assignments (id, tenant_id, subject_id, role_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(id, tenant, subject, role, NOW, NOW);
    }
    for (const [store, id, subject, group] of [
      [first, 'm-1', 'user-1', 'grp-child'],
      [second, 'm-2', 'user-3', 'grp-child'],
      [second, 'm-3', 'user-3', 'grp-root'],
    ] as const) {
      store.db
        .prepare(
          `INSERT INTO group_memberships
             (id, tenant_id, group_id, subject_id, assignment_source, source_ref, created_at,
              updated_at)
           VALUES (?, 'tenant-a', ?, ?, 'manual', '', ?, ?)`
        )
        .run(id, group, subject, NOW, NOW);
    }
    // Sessions name users whose rows are in the account stores, not in this database.
    metadata.db.exec('PRAGMA foreign_keys = OFF');
    for (const [id, user, at] of [
      ['s-1', 'user-1', NOW - 30],
      ['s-2', 'user-3', NOW - 20],
      ['s-3', 'user-1', NOW - 10],
      // A session of a user with no account the admin view shows: listed without a contact.
      ['s-4', 'user-gone', NOW - 5],
    ] as const) {
      metadata.db
        .prepare(
          `INSERT INTO sessions (id, user_id, expires_at, created_at, tenant_id)
           VALUES (?, ?, ?, ?, 'tenant-a')`
        )
        .run(id, user, at + 3600, at);
    }
  });

  describe('GET /api/admin/roles', () => {
    it('counts holders in the stores the port names, as the registry path does', async () => {
      const registry = await body(await adminRolesListHandler(context()));
      expect(state.registry).toHaveBeenCalledTimes(1);
      state.registry.mockClear();
      const port = directory();
      const viaPort = await body(await adminRolesListHandler(context({ port })));
      expect(viaPort).toEqual(registry);
      expect(viaPort.status).toBe(200);
      expect(
        Object.fromEntries(
          (viaPort.json.roles as Array<{ id: string; assignment_count: number }>).map((role) => [
            role.id,
            role.assignment_count,
          ])
        )
      ).toEqual({ 'role-a': 2, 'role-b': 1 });
      expect(port.listAccountStores).toHaveBeenCalledWith({ tenantId: 'tenant-a' });
      expect(state.registry).not.toHaveBeenCalled();
      expect(port.findAdminContacts).not.toHaveBeenCalled();
    });

    it('answers the same when the stores answer as PostgreSQL does', async () => {
      const expected = await body(await adminRolesListHandler(context({ port: directory() })));
      state.metadataView = postgresLike(metadata.adapter);
      state.accounts = state.accounts.map((account) => ({
        ...account,
        adapter: postgresLike(account.adapter as DatabaseAdapter),
      }));
      const viaPostgres = await body(await adminRolesListHandler(context({ port: directory() })));
      expect(viaPostgres).toEqual(expected);
      const role = (viaPostgres.json.roles as Array<Record<string, unknown>>).find(
        ({ id }) => id === 'role-b'
      )!;
      expect(role).toMatchObject({ is_system: true, created_at: NOW * 1000 });
    });

    it('keeps the registry path when the tenant is not routed', async () => {
      state.routed = false;
      const port = directory();
      const response = await adminRolesListHandler(context({ port }));
      expect(response.status).toBe(200);
      expect(port.listAccountStores).not.toHaveBeenCalled();
    });

    it.each([
      ['no store', async () => []],
      [
        'a store that is not a database',
        async () => [{ coreBindingRef: 'A', piiBindingRef: 'B', coreDb: {}, piiDb: {} }],
      ],
      [
        'one binding naming two databases',
        async () => [
          { coreBindingRef: 'A', piiBindingRef: 'P', coreDb: first.adapter, piiDb: first.adapter },
          {
            coreBindingRef: 'A',
            piiBindingRef: 'P',
            coreDb: second.adapter,
            piiDb: second.adapter,
          },
        ],
      ],
      [
        'an empty binding name',
        async () => [
          { coreBindingRef: '', piiBindingRef: 'P', coreDb: first.adapter, piiDb: first.adapter },
        ],
      ],
    ])('fails closed when the port answers %s', async (_name, answer) => {
      const port = directory();
      port.listAccountStores.mockImplementation(answer);
      const response = await adminRolesListHandler(context({ port }));
      expect(response.status).toBe(500);
      expect(state.registry).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/admin/groups/:id', () => {
    it('counts members in the stores the port names, as the registry path does', async () => {
      const registry = await body(await adminGroupGetHandler(context({ id: 'grp-child' })));
      state.registry.mockClear();
      const port = directory();
      const viaPort = await body(await adminGroupGetHandler(context({ id: 'grp-child', port })));
      expect(viaPort).toEqual(registry);
      expect(viaPort.status).toBe(200);
      expect(viaPort.json.group).toMatchObject({
        id: 'grp-child',
        member_count: 2,
        parent_chain: [{ id: 'grp-root' }],
        roles: [{ role_id: 'role-a', role_name: 'auditor' }],
      });
      expect(port.listAccountStores).toHaveBeenCalledWith({ tenantId: 'tenant-a' });
      expect(state.registry).not.toHaveBeenCalled();
    });

    it('answers the same when the stores answer as PostgreSQL does', async () => {
      const expected = await body(
        await adminGroupGetHandler(context({ id: 'grp-child', port: directory() }))
      );
      state.metadataView = postgresLike(metadata.adapter);
      state.accounts = state.accounts.map((account) => ({
        ...account,
        adapter: postgresLike(account.adapter as DatabaseAdapter),
      }));
      expect(
        await body(await adminGroupGetHandler(context({ id: 'grp-child', port: directory() })))
      ).toEqual(expected);
    });

    it('answers 404 for a group the tenant does not have', async () => {
      const port = directory();
      const response = await adminGroupGetHandler(context({ id: 'grp-missing', port }));
      expect(response.status).toBe(404);
      expect(state.registry).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/admin/sessions', () => {
    it('reads contacts through the port, as the cross-shard search does', async () => {
      const crossShard = await body(await adminSessionsListHandler(context()));
      const crossShardReads = [...piiReads];
      piiReads.length = 0;
      const port = directory();
      const viaPort = await body(await adminSessionsListHandler(context({ port })));
      expect(viaPort).toEqual(crossShard);
      expect(viaPort.status).toBe(200);
      expect(state.crossShardContacts).toHaveBeenCalledTimes(1);
      expect(port.findAdminContacts).toHaveBeenCalledWith({
        tenantId: 'tenant-a',
        userIds: ['user-gone', 'user-1', 'user-3'],
      });
      const sessions = viaPort.json.sessions as Array<Record<string, unknown>>;
      expect(sessions.map(({ id, user_email }) => [id, user_email])).toEqual([
        ['s-4', null],
        ['s-3', 'user-1@example.test'],
        ['s-2', 'user-3@example.test'],
        ['s-1', 'user-1@example.test'],
      ]);
      // Each disclosed contact is recorded against the PII store the port named.
      expect(piiReads.map(({ key, userId }) => [key, userId])).toEqual(
        crossShardReads.map(({ key, userId }) => [key, userId])
      );
      expect(piiReads).toEqual([
        { key: 'PII_0', adapter: first.adapter, userId: 'user-1' },
        { key: 'PII_1', adapter: second.adapter, userId: 'user-3' },
        { key: 'PII_0', adapter: first.adapter, userId: 'user-1' },
      ]);
    });

    it('filters by user and answers the same when the stores answer as PostgreSQL does', async () => {
      const query = { user_id: 'user-1' };
      const expected = await body(
        await adminSessionsListHandler(context({ query, port: directory() }))
      );
      expect(expected.json.pagination).toMatchObject({ total: 2, totalPages: 1 });
      state.metadataView = postgresLike(metadata.adapter);
      state.accounts = state.accounts.map((account) => ({
        ...account,
        adapter: postgresLike(account.adapter as DatabaseAdapter),
      }));
      expect(
        await body(await adminSessionsListHandler(context({ query, port: directory() })))
      ).toEqual(expected);
      expect(state.crossShardContacts).not.toHaveBeenCalled();
    });

    it.each([
      ['an account of another tenant', { tenantId: 'tenant-b' }],
      ['an id that was not asked for', { legacyUserId: 'user-2', id: 'account:user-2' }],
      ['an account being deleted', { lifecycleState: 'deleting' }],
      ['a non-user account', { accountType: 'service' }],
      ['an account id that is not the user id', { id: 'account:other' }],
    ])('fails closed when the port answers %s', async (_name, change) => {
      const port = directory();
      port.findAdminContacts.mockImplementation(async () => [
        {
          id: 'account:user-1',
          legacyUserId: 'user-1',
          tenantId: 'tenant-a',
          accountType: 'user',
          lifecycleState: 'active',
          displayLabel: null,
          createdAt: NOW,
          coreBindingRef: 'USERS_0',
          piiBindingRef: 'PII_0',
          coreDb: first.adapter,
          piiDb: first.adapter,
          ...change,
        },
      ]);
      const response = await adminSessionsListHandler(
        context({ query: { user_id: 'user-1' }, port })
      );
      expect(response.status).toBe(500);
      expect(piiReads).toEqual([]);
      expect(state.crossShardContacts).not.toHaveBeenCalled();
    });

    it('leaves out a user the port does not find, as the cross-shard search does', async () => {
      const port = directory();
      port.findAdminContacts.mockResolvedValue([]);
      const result = await body(
        await adminSessionsListHandler(context({ query: { user_id: 'user-1' }, port }))
      );
      expect(result.status).toBe(200);
      expect(
        (result.json.sessions as Array<{ user_email: unknown }>).map(({ user_email }) => user_email)
      ).toEqual([null, null]);
      expect(piiReads).toEqual([]);
    });
  });
});

describe('runtime account directory: ids in an exact match', () => {
  it('accepts a valid user id whose account id is longer than the list cursor allows', async () => {
    const { findRuntimeDirectoryAdminContacts, findRuntimeDirectoryAdminUser } =
      await import('../runtime-account-directory-list');
    // A D1-shaped store is enough: the check only asks whether it is a database source.
    const source = { prepare: vi.fn(), batch: vi.fn(), exec: vi.fn(), dump: vi.fn() };
    const entry = (legacyUserId: string, id = `account:${legacyUserId}`) => ({
      id,
      legacyUserId,
      tenantId: 'tenant-a',
      accountType: 'user',
      lifecycleState: 'active',
      displayLabel: null,
      createdAt: NOW,
      coreBindingRef: 'CORE',
      piiBindingRef: 'PII',
      coreDb: source,
      piiDb: source,
    });
    // 121 characters: `account:<id>` is 129, one more than the keyset list's id limit.
    const long = `u${'a'.repeat(120)}`;
    const port = {
      listAdminUsers: vi.fn(),
      listAccountStores: vi.fn(),
      findAdminUser: vi.fn(async () => [entry(long)]),
      findAdminContacts: vi.fn(async () => [entry(long)]),
    };
    const contacts = await findRuntimeDirectoryAdminContacts(port as never, {
      tenantId: 'tenant-a',
      userIds: [long],
    });
    expect([...contacts.keys()]).toEqual([long]);
    await expect(
      findRuntimeDirectoryAdminUser(port as never, { tenantId: 'tenant-a', identifier: long })
    ).resolves.toHaveLength(1);

    // The account id must still be that user's canonical one.
    port.findAdminContacts.mockResolvedValueOnce([entry(long, 'account:someone-else')]);
    await expect(
      findRuntimeDirectoryAdminContacts(port as never, { tenantId: 'tenant-a', userIds: [long] })
    ).rejects.toThrow('runtime_account_directory_page_invalid');
    port.findAdminUser.mockResolvedValueOnce([entry(long, 'account:someone-else')]);
    await expect(
      findRuntimeDirectoryAdminUser(port as never, { tenantId: 'tenant-a', identifier: long })
    ).rejects.toThrow('runtime_account_directory_page_invalid');
  });
});
