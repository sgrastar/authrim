import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LambdaEvent } from 'hono/aws-lambda';
import { AWS_OIDC_END_USER_ROUTES } from '@authrim/ar-auth/aws-oidc-end-user';
import { isAwsAdminSignInRoute } from '@authrim/ar-auth/aws-admin-sign-in';
import { isAwsAdminSetupRoute } from '@authrim/ar-auth/aws-admin-setup';
import * as adminApi from '@authrim/ar-management/aws-admin-api';
import {
  ADMIN_SIGN_IN_ROUTES,
  adminProfileRouteEntries,
  adminProfileRoutes,
  awsRouteTemplate,
  noteAwsRequestSide,
  noteAwsRoutes,
  withAwsRequestLog,
  type AdminRouteProfiles,
} from './request-log';

const { AWS_ADMIN_API_PROFILES } = adminApi as unknown as {
  AWS_ADMIN_API_PROFILES: AdminRouteProfiles;
};
// The real lists, as the runtime gives them once an entry point is loaded.
noteAwsRoutes('admin-api', () => adminProfileRouteEntries(AWS_ADMIN_API_PROFILES));
noteAwsRoutes('end-user', () => AWS_OIDC_END_USER_ROUTES);

afterEach(() => vi.restoreAllMocks());

describe('route template', () => {
  it.each([
    ['GET', '/api/admin/users', '/api/admin/users'],
    ['GET', '/api/admin/users/usr_9f2c/profile', '/api/admin/users/:id/profile'],
    ['GET', '/api/admin/users/operations/op-1', '/api/admin/users/operations/:id'],
    ['DELETE', '/api/admin/clients/my-shop', '/api/admin/clients/:id'],
    ['PUT', '/api/admin/admin-groups/ops/members/alice', '/api/admin/admin-groups/:id/members/:id'],
    ['POST', '/api/admin/auth/passkey/options', '/api/admin/auth/passkey/options'],
    ['OPTIONS', '/api/admin/users/alice/profile', '/api/admin/users/:id/profile'],
    ['GET', '/.well-known/openid-configuration', '/.well-known/openid-configuration'],
    ['GET', '/authorize', '/authorize'],
    ['GET', '/health/ready', '/health/ready'],
    ['GET', '/', '/'],
    // A segment with a digit is masked even where it is a route's literal.
    ['POST', '/api/v1/login/interactions/int_1/submit', '/api/:id/login/interactions/:id/submit'],
  ])('%s %s', (method, path, expected) => {
    expect(awsRouteTemplate(method, path)).toBe(expected);
  });

  it.each([
    // An identifier that is a literal elsewhere, in its own place or in another route.
    ['GET', '/api/admin/users/users', '/api/admin/users/:id'],
    ['GET', '/api/admin/users/profile/roles', '/api/admin/users/:id/roles'],
    ['DELETE', '/api/admin/clients/clients', '/api/admin/clients/:id'],
    [
      'PUT',
      '/api/admin/admin-groups/members/members/admin',
      '/api/admin/admin-groups/:id/members/:id',
    ],
    // A word one route has as a literal, in a path that is another route's with an identifier.
    ['GET', '/api/admin/users/operations/profile', '/api/admin/users/operations/:id'],
    // A path or method no route has.
    ['GET', '/api/admin/users/alice/unknown', '/api/admin/:id/:id/:id'],
    ['PATCH', '/api/admin/users/alice', '/api/admin/:id/:id'],
    ['GET', '/users/alice', '/:id/:id'],
    ['GET', '/token/alice', '/:id/:id'],
    // Encoded, folded or doubled forms of a literal are not the literal.
    ['GET', '/api/admin/%75sers', '/api/admin/:id'],
    // The route's own test refuses these, so they are no known route's.
    ['GET', '/api/admin/users/alice%40example.test', '/api/admin/:id/:id'],
    ['GET', '/api/admin/users%2Falice', '/api/admin/:id'],
    ['GET', '/api/admin/Users', '/api/admin/:id'],
    ['GET', '//api/admin/users', '/:id/:id/:id/:id'],
    ['GET', '/api/admin/users/', '/api/admin/:id/:id'],
    ['GET', 'alice@example.test', '/'],
    ['GET', '', '/'],
  ])('masks %s %s', (method, path, expected) => {
    expect(awsRouteTemplate(method, path)).toBe(expected);
  });

  it('caps the length of a template', () => {
    const template = awsRouteTemplate('GET', `/api/admin/${'alice/'.repeat(2_000)}`);
    expect(template.length).toBeLessThanOrEqual(200);
    expect(template).not.toContain('alice');
  });

  it('never writes a path parameter of any known route, whatever word it is', () => {
    for (const route of [
      ...adminProfileRoutes(AWS_ADMIN_API_PROFILES),
      ...AWS_OIDC_END_USER_ROUTES,
    ]) {
      const [method, shape] = route.split(' ');
      const path = shape.replace(/:[a-z_]+/gu, 'identifier');
      expect(awsRouteTemplate(method, path)).not.toContain('identifier');
    }
  });

  it('reads every Admin API pattern as the shape it matches', () => {
    for (const { patterns } of Object.values(AWS_ADMIN_API_PROFILES))
      for (const { method, path } of patterns) {
        const route = adminProfileRoutes({
          only: { exact: new Set(), patterns: [{ method, path }] },
        });
        expect(route).toHaveLength(1);
        expect(route[0].split(' ')[1].replaceAll(':id', 'x1')).toMatch(path);
      }
  });

  it('lists only sign-in and setup routes that exist', () => {
    for (const route of ADMIN_SIGN_IN_ROUTES) {
      const [method, path] = route.split(' ');
      expect(
        isAwsAdminSignInRoute(method, path, { allowInvitations: true }) ||
          isAwsAdminSetupRoute(method, path)
      ).toBe(true);
    }
  });

  it('keeps serving when a route list cannot be read', () => {
    expect(() =>
      noteAwsRoutes('broken', () => {
        throw new Error('no export');
      })
    ).not.toThrow();
  });
});

describe('request line', () => {
  const event = (overrides: Record<string, unknown> = {}) =>
    ({
      version: '2.0',
      rawPath: '/api/admin/users/alice',
      rawQueryString: 'email=alice@example.test',
      headers: { authorization: 'Bearer secret', host: 'admin.example.test' },
      requestContext: {
        requestId: 'JKJaXmPLvHcESHA=',
        domainName: 'admin.example.test',
        http: { method: 'GET', sourceIp: '203.0.113.8' },
      },
      ...overrides,
    }) as unknown as LambdaEvent;
  const capture = () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    return () => {
      const lines = write.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.includes('authrim.aws_request'));
      write.mockRestore();
      return lines;
    };
  };

  it('writes one line with the masked route, and nothing else of the request', async () => {
    const lines = capture();
    const request = event();
    await withAwsRequestLog(async (value: LambdaEvent) => {
      noteAwsRequestSide(value, 'admin');
      return { statusCode: 404 };
    })(request);
    const written = lines();
    expect(written).toHaveLength(1);
    const line = JSON.parse(written[0]) as Record<string, unknown>;
    expect(line).toEqual({
      timestamp: expect.any(String) as string,
      level: 'INFO',
      event: 'authrim.aws_request',
      requestId: 'JKJaXmPLvHcESHA=',
      method: 'GET',
      route: '/api/admin/users/:id',
      status: 404,
      durationMs: expect.any(Number) as number,
      side: 'admin',
    });
  });

  it('writes the line of a request nothing answered or that has no usable fields', async () => {
    const lines = capture();
    await withAwsRequestLog(async () => ({ statusCode: 503 }))(event());
    await expect(
      withAwsRequestLog(async (): Promise<{ statusCode: number }> => {
        throw new Error('private detail');
      })(event({ requestContext: { requestId: 'a b\n', http: { method: 'alice' } } }))
    ).rejects.toThrow('private detail');
    const [first, second] = lines().map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(first).toMatchObject({ side: 'none', status: 503 });
    expect(second).toMatchObject({ method: 'OTHER', side: 'none' });
    expect(second).not.toHaveProperty('requestId');
    expect(second).not.toHaveProperty('status');
    expect(JSON.stringify(second)).not.toMatch(/alice|private/u);
  });
});
