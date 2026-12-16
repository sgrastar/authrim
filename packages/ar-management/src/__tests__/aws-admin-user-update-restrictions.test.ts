/**
 * The admin user update's AWS refusals that need the stored account (spec S6 PR 3 §0): off unless
 * the deployment composes them, a tenant's active custom claim schema refused, an e-mail change
 * refused and an unchanged e-mail passed on, every read failure refused (fail closed) except an
 * account that is not found. The real stores and schema table run in the AWS PostgreSQL tests.
 */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';

const reads = vi.hoisted(() => ({
  schemas: vi.fn(async (): Promise<unknown[]> => []),
  schemaSources: vi.fn(async () => ({ schemaDb: {} })),
  sources: vi.fn(async (): Promise<unknown> => ({ nonPiiDb: {}, piiDb: {}, schemaDb: {} })),
  projection: vi.fn(async (): Promise<unknown> => ({ email: 'Stored@Example.com' })),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...original,
    getTenantIdFromContext: () => 'default',
    ensureDatabaseAdapter: (source: unknown) => source,
    resolveCustomClaimRuntimeSourcesFromEnv: reads.schemaSources,
    SchemaLoader: class {
      loadActiveSchemas = reads.schemas;
    },
    CanonicalSensitiveValueResolver: class {},
    CanonicalRuntimeUserProjectionRepository: class {
      findByLegacyUserId = reads.projection;
    },
  };
});
vi.mock('../admin-account-write-sources', () => ({
  resolveAdminAccountWriteSources: reads.sources,
}));

const { awsAdminUserUpdateRestrictions, AWS_ADMIN_USER_UPDATE_RESTRICTIONS_ENABLED } =
  await import('../aws-admin-user-update-restrictions');
const { CanonicalAccountRemovedError } = await import('@authrim/ar-lib-core');

const handler = vi.fn(() => new Response('handled'));
const app = new Hono<{ Bindings: Env }>();
app.put('/api/admin/users/:id', awsAdminUserUpdateRestrictions, async (c) => {
  // The handler reads the body again, as the real one does.
  await c.req.json().catch(() => null);
  return handler();
});

async function update(body: unknown, restrictions: string | null = 'aws_m5_users') {
  const response = await app.fetch(
    new Request('https://admin.example.test/api/admin/users/user-1', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    restrictions === null ? {} : { ADMIN_USER_UPDATE_RESTRICTIONS: restrictions }
  );
  const text = await response.text();
  const answer: unknown = text === 'handled' ? text : JSON.parse(text);
  return { status: response.status, body: answer };
}

beforeEach(() => {
  handler.mockClear();
  reads.schemas.mockReset().mockResolvedValue([]);
  reads.schemaSources.mockClear();
  reads.sources.mockReset().mockResolvedValue({ nonPiiDb: {}, piiDb: {}, schemaDb: {} });
  reads.projection.mockReset().mockResolvedValue({ email: 'Stored@Example.com' });
});

describe('the AWS admin user update restrictions', () => {
  it('does nothing unless the deployment composes them (Cloudflare)', async () => {
    reads.schemas.mockResolvedValue([{ field_key: 'department' }]);
    expect(await update({ email: 'other@example.com' }, null)).toEqual({
      status: 200,
      body: 'handled',
    });
    expect(reads.schemaSources).not.toHaveBeenCalled();
    expect(AWS_ADMIN_USER_UPDATE_RESTRICTIONS_ENABLED).toBe('aws_m5_users');
  });

  it('refuses every update for a value it does not know', async () => {
    expect(await update({ name: 'A' }, 'enabled')).toMatchObject({ status: 500 });
    expect(handler).not.toHaveBeenCalled();
  });

  it('lets the built-in profile rows every tenant has through', async () => {
    reads.schemas.mockResolvedValue([
      { field_key: 'display_name', is_system: 1 },
      { field_key: 'email_verified', is_system: true },
      { field_key: 'locale', is_system: '1' },
    ]);
    expect(await update({ name: 'A' })).toEqual({ status: 200, body: 'handled' });
  });

  it.each([
    ['a custom field', { field_key: 'department', is_system: 0 }],
    ['a custom system field', { field_key: 'department', is_system: 1 }],
    ['a built-in key added by the tenant', { field_key: 'display_name', is_system: 0 }],
    ['a row without the flag', { field_key: 'nickname' }],
  ])('refuses an update for a tenant with %s', async (_label, schema) => {
    reads.schemas.mockResolvedValue([{ field_key: 'given_name', is_system: 1 }, schema]);
    expect(await update({ name: 'A' })).toEqual({
      status: 400,
      body: {
        error: 'invalid_request',
        error_description: 'aws_admin_user_custom_fields_unsupported',
      },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses an update when the schemas cannot be read', async () => {
    reads.schemas.mockRejectedValue(new Error('statement timeout'));
    expect(await update({ name: 'A' })).toMatchObject({ status: 500 });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['another address', 'other@example.com', 'Stored@Example.com'],
    ['an address for an account without one', 'new@example.com', null],
  ])('refuses an e-mail change to %s', async (_label, email, stored) => {
    reads.projection.mockResolvedValue({ email: stored });
    expect(await update({ name: 'A', email })).toEqual({
      status: 400,
      body: {
        error: 'invalid_request',
        error_description: 'aws_admin_user_email_change_unsupported',
      },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['the same address', 'Stored@Example.com'],
    ['the same address in another case and with spaces', '  stored@example.COM '],
  ])('passes %s on to the handler', async (_label, email) => {
    expect(await update({ email, name: 'A' })).toEqual({ status: 200, body: 'handled' });
    expect(reads.sources).toHaveBeenCalledWith(expect.anything(), 'default', 'user-1');
  });

  it.each([
    ['no e-mail', { name: 'A' }],
    ['an e-mail that is not a string', { email: 1 }],
    ['an invalid e-mail', { email: 'not-an-address' }],
    ['a body that is not JSON', '{not json'],
    ['a body that is not an object', ['email']],
  ])('leaves an update with %s to the handler, without reading the account', async (_l, body) => {
    expect(await update(body)).toEqual({ status: 200, body: 'handled' });
    expect(reads.sources).not.toHaveBeenCalled();
  });

  it.each([
    ['the route', new Error('account_data_route_not_found')],
    ['the account', new CanonicalAccountRemovedError()],
  ])('leaves an account %s does not find to the handler', async (_label, error) => {
    reads.sources.mockRejectedValue(error);
    expect(await update({ email: 'other@example.com' })).toEqual({ status: 200, body: 'handled' });
  });

  it('leaves an account without a projection to the handler', async () => {
    reads.projection.mockResolvedValue(null);
    expect(await update({ email: 'other@example.com' })).toEqual({ status: 200, body: 'handled' });
  });

  it('refuses the update when the stored address cannot be read', async () => {
    reads.projection.mockRejectedValue(new Error('connection reset'));
    expect(await update({ email: 'stored@example.com' })).toMatchObject({ status: 500 });
    expect(handler).not.toHaveBeenCalled();
  });
});
