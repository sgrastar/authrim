import { describe, expect, it, vi } from 'vitest';
import { CfCliError } from '../core/cf-cli.js';
import type { CfTokenOps } from '../core/cf-session.js';
import {
  CfProfileTokenAuthority,
  cfTokenApiError,
  createTokenAuthority,
} from '../core/cf-token-authority.js';
import {
  CloudflareTokenAuthorityHttpClient,
  CloudflareTokenBootstrapError,
} from '../core/cloudflare-control-token-bootstrap.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TOKEN_A = 'a'.repeat(32);
const TOKEN_B = 'b'.repeat(32);

function cfError(detail: string, reason: CfCliError['reason'] = 'exit'): CfCliError {
  return new CfCliError({ command: 'accounts tokens', reason, exitCode: 1, detail });
}

const http404 = () =>
  cfError(`APIError │ [1003] token not found │ 404 Not Found · HTTP /accounts/${ACCOUNT}/tokens/x`);
const http500 = () =>
  cfError(`APIError │ [10000] internal │ 500 Internal Server Error · HTTP /accounts/${ACCOUNT}`);

function token(id: string, name = `token-${id.slice(0, 4)}`) {
  return { id, name, status: 'active', policies: [] };
}

function ops(overrides: Partial<CfTokenOps> = {}): CfTokenOps {
  return {
    get: vi.fn(async (id: string) => token(id)),
    listPage: vi.fn(async (page: number, perPage: number) => ({
      result: page === 1 ? [token(TOKEN_A), token(TOKEN_B)] : [],
      resultInfo: { page, per_page: perPage, count: page === 1 ? 2 : 0, total_count: 2 },
    })),
    permissionGroups: vi.fn(async () => [
      { id: 'g1', name: 'D1 Write', scopes: ['com.cloudflare.api.account'] },
      { id: 'g2', name: 'Zone Read', scopes: ['com.cloudflare.api.account.zone'] },
      { id: 'g3', name: 'User Details Read', scopes: ['com.cloudflare.api.user'] },
      { name: 'no id' },
    ]),
    create: vi.fn(async (input) => ({ ...token(TOKEN_A, input.name), value: 'child-secret' })),
    remove: vi.fn(async () => undefined),
    ...overrides,
  };
}

function authority(tokenOps: CfTokenOps, fetcher?: typeof fetch) {
  return new CfProfileTokenAuthority({
    accountId: ACCOUNT,
    bootstrapToken: 'ticket-secret',
    ops: tokenOps,
    fetcher,
    retryDelaysMs: [1, 1],
    wait: async () => undefined,
  });
}

describe('cfTokenApiError', () => {
  it('maps cf failures onto the HTTP authority codes', () => {
    expect(cfTokenApiError(http404(), 'read_token')).toMatchObject({
      code: 'cloudflare_token_api_http_404',
      apiOperation: 'read_token',
    });
    expect(cfTokenApiError(http500(), 'create_token').code).toBe('cloudflare_token_api_http_500');
    // cf prints a JSON error (exit 0) also for a successful response with an unreadable body.
    expect(cfTokenApiError(cfError('error result', 'error_result'), 'create_token').code).toBe(
      'cloudflare_token_api_response_lost'
    );
    // No status: the request may or may not have reached Cloudflare.
    expect(cfTokenApiError(cfError('', 'timeout'), 'create_token').code).toBe(
      'cloudflare_token_api_response_lost'
    );
    expect(cfTokenApiError(cfError('', 'invalid_json'), 'create_token').code).toBe(
      'cloudflare_token_api_response_lost'
    );
    expect(cfTokenApiError(new Error('spawn'), 'list_tokens').code).toBe(
      'cloudflare_token_api_response_lost'
    );
    const original = new CloudflareTokenBootstrapError('cloudflare_token_inventory_invalid');
    expect(cfTokenApiError(original, 'list_tokens')).toBe(original);
  });
});

describe('CfProfileTokenAuthority', () => {
  it('reads a token, and reports a missing one as null', async () => {
    const tokenOps = ops({
      get: vi.fn(async (id: string) => {
        if (id === TOKEN_B) throw http404();
        return token(id);
      }),
    });
    const subject = authority(tokenOps);
    expect(subject.managesTokensAsProfile).toBe(true);
    await expect(subject.getToken(TOKEN_A)).resolves.toMatchObject({ id: TOKEN_A });
    await expect(subject.getToken(TOKEN_B)).resolves.toBeNull();
    await expect(subject.getToken('not-an-id')).rejects.toThrow('cloudflare_token_id_invalid');
  });

  it('retries a transient read and then reports it', async () => {
    const get = vi.fn(async () => {
      throw http500();
    });
    await expect(authority(ops({ get })).getToken(TOKEN_A)).rejects.toMatchObject({
      code: 'cloudflare_token_api_http_500',
    });
    expect(get).toHaveBeenCalledTimes(3);

    const flaky = vi
      .fn<CfTokenOps['get']>()
      .mockRejectedValueOnce(cfError('', 'timeout'))
      .mockResolvedValue(token(TOKEN_A));
    await expect(authority(ops({ get: flaky })).getToken(TOKEN_A)).resolves.toMatchObject({
      id: TOKEN_A,
    });
  });

  it('does not retry a definite refusal', async () => {
    const get = vi.fn(async () => {
      throw cfError(`APIError │ 403 Forbidden · HTTP /accounts/${ACCOUNT}/tokens/x`);
    });
    await expect(authority(ops({ get })).getToken(TOKEN_A)).rejects.toMatchObject({
      code: 'cloudflare_token_api_http_403',
    });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('rejects a malformed token record', async () => {
    const get = vi.fn(async () => ({ id: TOKEN_A }));
    await expect(authority(ops({ get })).getToken(TOKEN_A)).rejects.toMatchObject({
      code: 'cloudflare_token_inventory_invalid',
    });
  });

  it('lists every page of the inventory', async () => {
    const pages = [
      Array.from({ length: 50 }, (_, index) => token(index.toString(16).padStart(32, '0'))),
      [token(TOKEN_A)],
    ];
    const listPage = vi.fn(async (page: number, perPage: number) => ({
      result: pages[page - 1] ?? [],
      resultInfo: { page, per_page: perPage, count: pages[page - 1]?.length, total_count: 51 },
    }));
    const listed = await authority(ops({ listPage })).listTokens();
    expect(listed).toHaveLength(51);
    expect(listPage).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no result_info', { result: [token(TOKEN_A)], resultInfo: null }],
    [
      'a count that does not match',
      { result: [token(TOKEN_A)], resultInfo: { page: 1, per_page: 50, count: 2, total_count: 1 } },
    ],
    [
      'a different page',
      { result: [token(TOKEN_A)], resultInfo: { page: 2, per_page: 50, count: 1, total_count: 1 } },
    ],
    [
      'a short page before the total',
      { result: [token(TOKEN_A)], resultInfo: { page: 1, per_page: 50, count: 1, total_count: 3 } },
    ],
    [
      'a duplicate token',
      {
        result: [token(TOKEN_A), token(TOKEN_A)],
        resultInfo: { page: 1, per_page: 50, count: 2, total_count: 2 },
      },
    ],
  ])('fails closed on an inventory with %s', async (_label, page) => {
    const listPage = vi.fn(async () => page);
    await expect(authority(ops({ listPage })).listTokens()).rejects.toMatchObject({
      code: 'cloudflare_token_inventory_invalid',
    });
  });

  it('lists the permission groups of the requested scope', async () => {
    const subject = authority(ops());
    await expect(subject.listPermissionGroups()).resolves.toEqual([
      { id: 'g1', name: 'D1 Write', scopes: ['com.cloudflare.api.account'] },
    ]);
    await expect(subject.listPermissionGroups('com.cloudflare.api.user')).resolves.toEqual([
      { id: 'g3', name: 'User Details Read', scopes: ['com.cloudflare.api.user'] },
    ]);
  });

  it('creates once and reports an unconfirmed create as an unknown outcome', async () => {
    const create = vi.fn(async () => {
      throw cfError('', 'timeout');
    });
    const policies = [
      { effect: 'allow' as const, permission_groups: [{ id: 'g1' }], resources: {} },
    ];
    await expect(
      authority(ops({ create })).createToken({ name: 'c', policies })
    ).rejects.toMatchObject({ code: 'cloudflare_token_api_response_lost' });
    expect(create).toHaveBeenCalledTimes(1);

    const noValue = vi.fn(async () => token(TOKEN_A));
    await expect(
      authority(ops({ create: noValue })).createToken({ name: 'c', policies })
    ).rejects.toMatchObject({ code: 'cloudflare_token_api_response_lost' });

    const created = await authority(ops()).createToken({ name: 'child', policies });
    expect(created).toMatchObject({ id: TOKEN_A, name: 'child', value: 'child-secret' });
  });

  it('deletes once and maps its failure', async () => {
    const remove = vi.fn(async () => {
      throw http404();
    });
    await expect(authority(ops({ remove })).deleteToken(TOKEN_A)).rejects.toMatchObject({
      code: 'cloudflare_token_api_http_404',
      apiOperation: 'delete_token',
    });
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('confirms a deletion by reading the token back', async () => {
    const stillThere = authority(ops({ get: vi.fn(async (id: string) => token(id)) }));
    await expect(stillThere.deleteToken(TOKEN_A)).rejects.toMatchObject({
      code: 'cloudflare_token_api_response_lost',
    });
    const gone = authority(
      ops({
        get: vi.fn(async () => {
          throw http404();
        }),
      })
    );
    await expect(gone.deleteToken(TOKEN_A)).resolves.toBeUndefined();
  });

  it('classifies bootstrap tokens of this account, whatever their status', async () => {
    const policies = {
      [TOKEN_A]: [
        {
          effect: 'allow',
          permission_groups: [{ id: 't', name: 'Account Settings Read' }],
          resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: '*' },
        },
      ],
      [TOKEN_B]: [
        {
          effect: 'allow',
          permission_groups: [{ id: 'd', name: 'D1 Write' }],
          resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: '*' },
        },
      ],
    } as Record<string, unknown[]>;
    const subject = authority(
      ops({
        get: vi.fn(async (id: string) => {
          if (!policies[id]) throw http404();
          return { ...token(id), status: 'expired', policies: policies[id] };
        }),
      })
    );
    await expect(subject.classifyBootstrap(TOKEN_A)).resolves.toBe('bootstrap');
    await expect(subject.classifyBootstrap(TOKEN_B)).resolves.toBe('foreign');
    await expect(subject.classifyBootstrap('c'.repeat(32))).resolves.toBe('absent');
  });

  it('verifies the ticket itself over HTTP, never as the profile', async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ success: true, result: { id: TOKEN_A, status: 'active' } })
    ) as unknown as typeof fetch;
    const tokenOps = ops();
    await expect(authority(tokenOps, fetcher).verifySelf()).resolves.toEqual({
      id: TOKEN_A,
      status: 'active',
    });
    const [url, init] = (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/tokens/verify`);
    expect((init as Parameters<typeof fetch>[1])!.headers).toMatchObject({
      Authorization: 'Bearer ticket-secret',
    });
    expect(tokenOps.get).not.toHaveBeenCalled();
  });
});

describe('createTokenAuthority', () => {
  const input = { accountId: ACCOUNT, bootstrapToken: 'token' };

  it("uses the profile only for account tokens of the session's own account", () => {
    expect(createTokenAuthority({ ...input, ownership: 'account' }, () => ACCOUNT)).toBeInstanceOf(
      CfProfileTokenAuthority
    );
    expect(createTokenAuthority({ ...input, ownership: 'user' }, () => ACCOUNT)).toBeInstanceOf(
      CloudflareTokenAuthorityHttpClient
    );
    expect(
      createTokenAuthority({ ...input, ownership: 'account' }, () => 'f'.repeat(32))
    ).toBeInstanceOf(CloudflareTokenAuthorityHttpClient);
    expect(createTokenAuthority({ ...input, ownership: 'account' }, () => null)).toBeInstanceOf(
      CloudflareTokenAuthorityHttpClient
    );
  });
});
