import { beforeEach, describe, expect, it, vi } from 'vitest';

const cf = vi.hoisted(() => ({
  profileAccount: null as string | null,
  get: vi.fn(),
  permissionGroups: vi.fn(),
}));

vi.mock('../core/cf-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/cf-session.js')>()),
  cfProfileTokenAccount: () => cf.profileAccount,
  cfProfileTokenOps: () => ({
    get: cf.get,
    permissionGroups: cf.permissionGroups,
    listPage: vi.fn(),
    create: vi.fn(),
    remove: vi.fn(),
  }),
}));

const { LogArchiveApi } = await import('../core/log-archive.js');

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const READ_ID = 'a'.repeat(32);
const WRITE_ID = 'b'.repeat(32);
const RESOURCE = { [`com.cloudflare.api.account.${ACCOUNT}`]: '*' };

const readPolicy = [
  {
    effect: 'allow',
    permission_groups: [
      { id: 'cr', name: 'Workers R2 Data Catalog Read' },
      { id: 'sr', name: 'Workers R2 SQL Read' },
      { id: 'st', name: 'Workers R2 Storage Read' },
    ],
    resources: RESOURCE,
  },
];
const writePolicy = [
  {
    effect: 'allow',
    permission_groups: [
      { id: 'cw', name: 'Workers R2 Data Catalog Write' },
      { id: 'sw', name: 'Workers R2 Storage Write' },
    ],
    resources: RESOURCE,
  },
];

/** Answers only `tokens/verify` (with the token itself); anything else is a test failure. */
function fetcher() {
  return vi.fn(async (url: string, init: Parameters<typeof fetch>[1]) => {
    const path = new URL(url).pathname;
    if (!path.endsWith('/tokens/verify')) throw new Error(`unexpected HTTP call ${path}`);
    const bearer = (init.headers as Record<string, string>).Authorization;
    const id = bearer === 'Bearer read-token' ? READ_ID : WRITE_ID;
    return Response.json({ success: true, result: { id, status: 'active' } });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  cf.profileAccount = null;
  cf.get.mockReset();
  cf.permissionGroups.mockReset();
});

describe('log-archive token policy reads in cf mode', () => {
  it('reads token policies as the cf profile, not with the session token', async () => {
    cf.profileAccount = ACCOUNT;
    cf.permissionGroups.mockResolvedValue([
      { id: 'cr', name: 'Workers R2 Data Catalog Read', scopes: ['com.cloudflare.api.account'] },
      { id: 'zone', name: 'Zone Read', scopes: ['com.cloudflare.api.account.zone'] },
    ]);
    cf.get.mockImplementation(async (id: string) => ({
      id,
      policies: id === READ_ID ? readPolicy : writePolicy,
    }));
    const http = fetcher();
    const api = new LogArchiveApi(ACCOUNT, 'session-token', http);

    await expect(
      api.verifyCatalogCredentials('read-token', 'write-token')
    ).resolves.toBeUndefined();
    expect(cf.get.mock.calls.map(([id]) => id)).toEqual([READ_ID, WRITE_ID]);
    expect(cf.permissionGroups).toHaveBeenCalledTimes(1);
  });

  it('still refuses a read token that can write', async () => {
    cf.profileAccount = ACCOUNT;
    cf.permissionGroups.mockResolvedValue([]);
    cf.get.mockImplementation(async (id: string) => ({
      id,
      policies: id === READ_ID ? [...readPolicy, ...writePolicy] : writePolicy,
    }));
    const api = new LogArchiveApi(ACCOUNT, 'session-token', fetcher());
    await expect(api.verifyCatalogCredentials('read-token', 'write-token')).rejects.toThrow(
      'log_archive_catalog_read_token_not_read_only'
    );
  });

  it('reports a failed cf read without its text', async () => {
    cf.profileAccount = ACCOUNT;
    cf.permissionGroups.mockResolvedValue([]);
    cf.get.mockRejectedValue(new Error('cf failed with read-token inside'));
    const api = new LogArchiveApi(ACCOUNT, 'session-token', fetcher());
    const error = await api
      .verifyCatalogCredentials('read-token', 'write-token')
      .catch((caught: unknown) => caught as Error & { code: string });
    expect(error.code).toBe('log_archive_cloudflare_request_failed');
    expect(error.message).not.toContain('read-token');
  });

  it('stays on HTTP for another account or outside cf mode', async () => {
    cf.profileAccount = 'f'.repeat(32);
    const http = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/permission_groups')) return Response.json({ success: true, result: [] });
      if (path.endsWith('/verify'))
        return Response.json({ success: true, result: { id: READ_ID, status: 'active' } });
      return Response.json({ success: true, result: { policies: readPolicy } });
    }) as unknown as typeof fetch;
    const api = new LogArchiveApi(ACCOUNT, 'session-token', http);
    await api.verifyCatalogCredentials('read-token', 'write-token').catch(() => undefined);
    expect(cf.get).not.toHaveBeenCalled();
    expect(cf.permissionGroups).not.toHaveBeenCalled();
  });
});
