import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isReservedPlatformTenantId,
  PLATFORM_MAPPING_TENANT_ID,
} from '@authrim/ar-lib-core/services/identity-mapping-owner';

const execaMock = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: execaMock }));

import {
  buildInitialAdminRolesBootstrapSql,
  buildInitialTenantBootstrapSql,
  ensureInitialTenantInD1,
  RESERVED_TENANT_ROWS_QUERY_SQL,
} from '../core/cloudflare.js';
import { createDefaultConfig, TenantConfigSchema, TenantIdSchema } from '../core/config.js';
import {
  isReservedTenantId,
  isValidTenantId,
  RESERVED_PLATFORM_TENANT_ID,
} from '../core/tenant-id.js';
import en from '../i18n/locales/en.js';
import { SUPPORTED_LOCALES } from '../i18n/types.js';
import { getHtmlTemplate } from '../web/ui.js';
import {
  createFakeCloudflareApi,
  d1QueryOk,
  jsonResponse,
  TEST_ACCOUNT_ID,
  textResponse,
  type FakeResponse,
} from './fixtures/cloudflare-d1-api.js';

const fetchMock = vi.hoisted(() => vi.fn());

/** Serve the D1 REST API for `mt-authrim-core-db`; `onQuery` answers each SQL text. */
function useD1Api(onQuery: (sql: string) => FakeResponse | undefined = () => undefined) {
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', TEST_ACCOUNT_ID);
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
  const api = createFakeCloudflareApi({
    databases: [{ name: 'mt-authrim-core-db', uuid: 'core-db-id' }],
    onQuery,
  });
  fetchMock.mockImplementation(api.fetch);
  return api;
}

const RESERVED = ['platform', 'Platform', 'PLATFORM', ' platform', 'platform ', '\tplatform\n'];
const NOT_RESERVED = ['platform-eu', 'my-platform', 'platform2', 'default', 'first', ''];

describe('reserved platform tenant ID in setup', () => {
  beforeEach(() => {
    execaMock.mockReset();
    // The Cloudflare API must never reach a real account from a test.
    fetchMock.mockReset().mockRejectedValue(new Error('network disabled in test'));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
    vi.stubEnv('CLOUDFLARE_D1_API_TOKEN', '');
  });

  it('names the same ID as ar-lib-core', () => {
    expect(RESERVED_PLATFORM_TENANT_ID).toBe(PLATFORM_MAPPING_TENANT_ID);
  });

  it.each([...RESERVED, ...NOT_RESERVED])('uses the same rule as ar-lib-core for %j', (value) => {
    expect(isReservedTenantId(value)).toBe(isReservedPlatformTenantId(value));
  });

  it.each(RESERVED)('rejects %j as a tenant ID', (value) => {
    expect(isValidTenantId(value)).toBe(false);
    expect(TenantIdSchema.safeParse(value).success).toBe(false);
    expect(TenantConfigSchema.safeParse({ name: value }).success).toBe(false);
  });

  it('still accepts IDs that only contain the word', () => {
    for (const value of ['platform-eu', 'my-platform', 'platform2']) {
      expect(isValidTenantId(value)).toBe(true);
      expect(TenantIdSchema.safeParse(value).success).toBe(true);
    }
  });

  it('is rejected by the Web setup form as well', () => {
    const html = getHtmlTemplate('session-token', false, 'en', en, SUPPORTED_LOCALES);
    const source = /function isValidTenantId\(value\) \{[\s\S]*?\n {4}\}/.exec(html)?.[0];
    expect(source).toBeDefined();
    const isValidInBrowser = vm.runInNewContext(`(${source})`) as (value: string) => boolean;

    for (const value of RESERVED) expect(isValidInBrowser(value)).toBe(false);
    for (const value of ['platform-eu', 'default', 'first']) {
      expect(isValidInBrowser(value)).toBe(true);
    }
  });

  it.each(RESERVED)('refuses to build the initial tenant SQL for %j', (value) => {
    const config = createDefaultConfig('mt');
    config.tenant.name = value;

    expect(() => buildInitialTenantBootstrapSql(config)).toThrow(/reserved/);
    expect(() => buildInitialAdminRolesBootstrapSql(config)).toThrow(/reserved/);
  });

  it('refuses the initial tenant without touching the database', async () => {
    const config = createDefaultConfig('mt');
    config.tenant.name = 'platform';

    const result = await ensureInitialTenantInD1('mt', config);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('reserved') });
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('finds tenants registered under the reserved ID or code, and only those', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE tenants (id TEXT PRIMARY KEY, tenant_code TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO tenants VALUES (?, ?)');
    insert.run('default', 'default');
    insert.run('platform-eu', 'platform-eu');
    expect(db.prepare(RESERVED_TENANT_ROWS_QUERY_SQL).all()).toEqual([]);

    insert.run('platform', 'platform');
    insert.run('acme', 'Platform');
    insert.run(' Platform ', 'x');
    expect(db.prepare(RESERVED_TENANT_ROWS_QUERY_SQL).all()).toHaveLength(3);
  });

  it('stops before writing when a tenant already holds the reserved ID or code', async () => {
    const api = useD1Api(() => d1QueryOk([{ id: 'acme', tenant_code: 'platform' }]));
    const config = createDefaultConfig('mt');
    config.tenant.name = 'first';

    const result = await ensureInitialTenantInD1('mt', config);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('platform') });
    expect(api.queries()).toEqual([RESERVED_TENANT_ROWS_QUERY_SQL]);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it.each<[string, FakeResponse]>([
    [
      'a failed result entry',
      jsonResponse({ success: true, result: [{ success: false, results: [] }] }),
    ],
    ['an empty result list', jsonResponse({ success: true, result: [] })],
    [
      'an entry that does not report success',
      jsonResponse({ success: true, result: [{ results: [] }] }),
    ],
    ['a failure response', jsonResponse({ success: false, result: [] })],
    [
      'a failure envelope around a successful entry',
      jsonResponse({ success: false, result: [{ success: true, results: [] }] }),
    ],
    ['a result that is not a list', jsonResponse({ success: true, result: { results: [] } })],
    ['an empty body', textResponse('')],
    ['a body that cannot be parsed', textResponse('cloudflare: something went wrong')],
    [
      'an HTTP error',
      jsonResponse({ success: false, errors: [{ code: 7500, message: 'boom' }] }, 400),
    ],
    [
      'two successful results',
      jsonResponse({
        success: true,
        result: [
          { success: true, results: [] },
          { success: true, results: [{ id: 'acme', tenant_code: 'platform' }] },
        ],
      }),
    ],
    [
      'one failed entry among successful ones',
      jsonResponse({
        success: true,
        result: [
          { success: true, results: [] },
          { success: false, results: [] },
        ],
      }),
    ],
  ])('does not write when the reserved-tenant check returns %s', async (_name, response) => {
    const api = useD1Api(() => response);
    const config = createDefaultConfig('mt');
    config.tenant.name = 'first';

    const result = await ensureInitialTenantInD1('mt', config);

    expect(result.success).toBe(false);
    // Only the check ran: no bootstrap write reached D1.
    expect(api.queries().length).toBeGreaterThan(0);
    for (const sql of api.queries()) expect(sql).toBe(RESERVED_TENANT_ROWS_QUERY_SQL);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('takes a successful empty result as finding nothing', async () => {
    useD1Api();
    const config = createDefaultConfig('mt');
    config.tenant.name = 'first';

    await expect(ensureInitialTenantInD1('mt', config)).resolves.toEqual({ success: true });
  });

  it('goes on to the bootstrap when no tenant holds the reserved ID or code', async () => {
    const api = useD1Api();
    const config = createDefaultConfig('mt');
    config.tenant.name = 'first';

    await expect(ensureInitialTenantInD1('mt', config)).resolves.toEqual({ success: true });
    expect(api.queries()).toHaveLength(2);
    expect(api.queries()[0]).toBe(RESERVED_TENANT_ROWS_QUERY_SQL);
    expect(execaMock).not.toHaveBeenCalled();
  });
});
