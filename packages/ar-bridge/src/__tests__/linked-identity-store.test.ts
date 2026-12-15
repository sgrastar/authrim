import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockQueryOne,
  mockQuery,
  mockExecute,
  mockEnsureDatabaseAdapter,
  mockResolveAccountDataContextByIdentifier,
  sqlTracker,
} = vi.hoisted(() => {
  const tracker = {
    calls: [] as { method: string; sql: string; params: unknown[] }[],
    reset() {
      this.calls.length = 0;
    },
  };

  const queryOne = vi.fn().mockResolvedValue(null);
  const query = vi.fn().mockResolvedValue([]);
  const execute = vi.fn().mockResolvedValue({ rowsAffected: 1 });

  const adapter = {
    queryOne: (sql: string, params?: unknown[]) => {
      tracker.calls.push({ method: 'queryOne', sql, params: params || [] });
      return queryOne(sql, params);
    },
    query: (sql: string, params?: unknown[]) => {
      tracker.calls.push({ method: 'query', sql, params: params || [] });
      return query(sql, params);
    },
    execute: (sql: string, params?: unknown[]) => {
      tracker.calls.push({ method: 'execute', sql, params: params || [] });
      return execute(sql, params);
    },
  };
  const ensureDatabaseAdapter = vi.fn(() => adapter);
  const resolveAccountDataContextByIdentifier = vi.fn(async () => ({ piiDb: {} }));
  return {
    mockQueryOne: queryOne,
    mockQuery: query,
    mockExecute: execute,
    mockEnsureDatabaseAdapter: ensureDatabaseAdapter,
    mockResolveAccountDataContextByIdentifier: resolveAccountDataContextByIdentifier,
    sqlTracker: tracker,
  };
});

vi.mock('@authrim/ar-lib-core', () => ({
  ensureDatabaseAdapter: mockEnsureDatabaseAdapter,
  resolveAccountDataContextByIdentifier: mockResolveAccountDataContextByIdentifier,
  getDefaultTenantId: vi.fn(() => 'default'),
  toCanonicalAccountId: vi.fn((userId: string) => userId),
  ensureActiveAccountPiiAnchorStatement: vi.fn(
    (input: { tenantId: string; userId: string; accountId: string; now: number }) => ({
      sql: 'INSERT INTO account_pii_records (tenant_id, account_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      params: [input.tenantId, input.accountId, input.userId, input.now, input.now],
    })
  ),
  // K1: the anchor and the statements run as one batch; recorded in order, anchor first.
  executeWithActiveAccountPiiAnchor: vi.fn(
    async (
      _adapter: unknown,
      anchor: { tenantId: string; userId: string; accountId: string; now: number },
      statements: { sql: string; params?: unknown[] }[]
    ) => {
      sqlTracker.calls.push({
        method: 'batch',
        sql: 'INSERT INTO account_pii_records (tenant_id, account_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        params: [anchor.tenantId, anchor.accountId, anchor.userId, anchor.now, anchor.now],
      });
      for (const statement of statements)
        sqlTracker.calls.push({
          method: 'batch',
          sql: statement.sql,
          params: statement.params ?? [],
        });
    }
  ),
}));

import {
  createLinkedIdentity,
  findLinkedIdentity,
  findLinkedIdentitiesAcrossTenantsByProviderSub,
  findLinkedIdentitiesByProviderSub,
  getLinkedIdentityForUserAndProvider,
  updateLinkedIdentity,
} from '../services/linked-identity-store';

describe('linked-identity-store', () => {
  const env = {
    DB: {},
    RP_TOKEN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  } as never;
  const piiSource = {} as never;

  beforeEach(() => {
    vi.clearAllMocks();
    sqlTracker.reset();
    mockEnsureDatabaseAdapter.mockClear();
    mockQueryOne.mockReset().mockResolvedValue(null);
    mockQuery.mockReset().mockResolvedValue([]);
    mockExecute.mockReset().mockResolvedValue({ rowsAffected: 1 });
  });

  it('uses tenant-scoped lookup for provider user resolution', async () => {
    await findLinkedIdentity(env, 'tenant-a', 'google', 'sub-123', piiSource);

    expect(sqlTracker.calls[0]?.sql).toContain('tenant_id = ?');
    expect(sqlTracker.calls[0]?.params).toEqual(['tenant-a', 'google', 'sub-123']);
  });

  it('uses tenant-scoped lookup for user and provider resolution', async () => {
    await getLinkedIdentityForUserAndProvider(env, 'tenant-a', 'user-1', 'google', piiSource);

    expect(sqlTracker.calls[0]?.sql).toContain('tenant_id = ?');
    expect(sqlTracker.calls[0]?.params).toEqual(['tenant-a', 'user-1', 'google']);
  });

  it('keeps explicit cross-tenant provider-sub lookup separate', async () => {
    await findLinkedIdentitiesAcrossTenantsByProviderSub(
      env,
      ['tenant-a', 'tenant-b'],
      'google',
      'sub-123'
    );

    expect(sqlTracker.calls).toHaveLength(2);
    expect(sqlTracker.calls[0]?.sql).toContain('tenant_id = ?');
    expect(sqlTracker.calls[0]?.params).toEqual(['tenant-a', 'google', 'sub-123']);
    expect(sqlTracker.calls[1]?.params).toEqual(['tenant-b', 'google', 'sub-123']);
  });

  it('uses tenant-scoped provider-sub lookup for backchannel logout paths', async () => {
    await findLinkedIdentitiesByProviderSub(env, 'tenant-a', 'google', 'sub-123', piiSource);

    expect(sqlTracker.calls[0]?.sql).toContain('tenant_id = ?');
    expect(sqlTracker.calls[0]?.params).toEqual(['tenant-a', 'google', 'sub-123']);
  });

  it('persists tenant_id when creating a linked identity', async () => {
    await createLinkedIdentity(
      env,
      {
        tenantId: 'tenant-a',
        userId: 'user-1',
        providerId: 'google',
        providerUserId: 'sub-123',
        tokens: {
          access_token: 'access-token',
          token_type: 'Bearer',
        },
      },
      piiSource
    );

    const insertCall = sqlTracker.calls.find((call) =>
      call.sql.includes('INSERT INTO linked_identities')
    );
    expect(insertCall?.sql).toContain('tenant_id');
    expect(insertCall?.params?.[1]).toBe('tenant-a');
  });

  it('clears access, refresh, and expiry state for backchannel logout', async () => {
    await updateLinkedIdentity(env, 'tenant-a', 'link-a', { clearTokens: true }, piiSource);

    expect(sqlTracker.calls[0]?.sql).toContain('access_token_encrypted = NULL');
    expect(sqlTracker.calls[0]?.sql).toContain('refresh_token_encrypted = NULL');
    expect(sqlTracker.calls[0]?.sql).toContain('token_expires_at = NULL');
    expect(sqlTracker.calls[0]?.params).toEqual([expect.any(Number), 'tenant-a', 'link-a']);
  });

  it('writes only while the link still holds the refresh token read before a refresh', async () => {
    mockExecute.mockResolvedValueOnce({ rowsAffected: 0 });

    // The tokens were erased (a PII deletion) or replaced meanwhile: nothing is put back.
    await expect(
      updateLinkedIdentity(
        env,
        'tenant-a',
        'link-a',
        { lastLoginAt: 1, expectedRefreshTokenEncrypted: 'enc-refresh-read' },
        piiSource
      )
    ).resolves.toBe(false);
    expect(sqlTracker.calls[0]?.sql).toContain(
      'WHERE tenant_id = ? AND id = ? AND refresh_token_encrypted = ?'
    );
    expect(sqlTracker.calls[0]?.params.slice(-3)).toEqual([
      'tenant-a',
      'link-a',
      'enc-refresh-read',
    ]);
  });
});
