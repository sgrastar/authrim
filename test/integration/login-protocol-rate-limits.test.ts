import { RateLimiterCounter } from '@authrim/ar-lib-core/durable-objects/RateLimiterCounter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context, Next } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { clearRateLimitConfigCache, clearRateLimitFastPathCache } from '@authrim/ar-lib-core';
import app from '../../packages/ar-auth/src/index';
import tokenApp from '../../packages/ar-token/src/index';

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    // Tenant registry resolution is covered elsewhere; this suite is about the limiter counters.
    requestContextMiddleware:
      () =>
      async (c: Context<{ Bindings: Env }>, next: Next): Promise<void> => {
        const tenantId = c.req.header('X-Test-Tenant') ?? 'default';
        const ctx = c as unknown as { set(key: string, value: unknown): void };
        ctx.set('requestId', 'anonymous-limits');
        ctx.set('tenantId', tenantId);
        ctx.set('logger', actual.createLogger({ requestId: 'anonymous-limits', tenantId }));
        ctx.set('startTime', Date.now());
        await next();
      },
  };
});

/**
 * Drives both protocol apps with real routing and rate-limit middleware. Counting fixtures
 * expose bucket separation; atomicEnv below uses the actual counter and clock windows.
 */
function createEnv() {
  const counters = new Map<string, number>();
  const env = {
    ISSUER_URL: 'https://op.example.com',
    RATE_LIMITER: {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        incrementRpc: async (
          _key: string,
          config: { maxRequests: number; windowSeconds: number }
        ) => {
          const current = (counters.get(id) ?? 0) + 1;
          counters.set(id, current);
          return {
            allowed: current <= config.maxRequests,
            current,
            limit: config.maxRequests,
            resetAt: Math.floor(Date.now() / 1000) + config.windowSeconds,
            retryAfter: 0,
          };
        },
      }),
    },
  } as unknown as Env;
  return { env, counters };
}

const headers = { 'CF-Connecting-IP': '192.0.2.10', 'Content-Type': 'application/json' };

const executionCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const post = (env: Env, path: string, extra: Record<string, string> = {}) =>
  app.request(
    path,
    { method: 'POST', headers: { ...headers, ...extra }, body: '{}' },
    env,
    executionCtx
  );

beforeEach(() => {
  clearRateLimitConfigCache();
  clearRateLimitFastPathCache();
});

describe('login sequence rate-limit budgets across workers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  // Real RateLimiterCounter instances shared by both Workers, with only durable storage in memory.
  function atomicEnv() {
    const { env } = createEnv();
    const stores = new Map<string, RateLimiterCounter>();
    env.RATE_LIMITER = {
      idFromName: (name: string) => name,
      get: (id: string) => {
        let store = stores.get(id);
        if (!store) {
          const data = new Map<string, unknown>();
          const state = {
            storage: {
              get: async (key: string) => structuredClone(data.get(key)),
              put: async (key: string, value: unknown) => {
                data.set(key, structuredClone(value));
              },
            },
          } as unknown as DurableObjectState;
          store = new RateLimiterCounter(state, env);
          stores.set(id, store);
        }
        return store;
      },
    } as unknown as Env['RATE_LIMITER'];
    return env;
  }

  const token = (env: Env, extra: Record<string, string> = {}) =>
    tokenApp.request(
      '/token',
      {
        method: 'POST',
        headers: { ...headers, ...extra },
        body: '{}',
      },
      env,
      executionCtx
    );

  it('does not charge authorization and native authentication traffic to token exchanges', async () => {
    const { env, counters } = createEnv();
    for (let index = 0; index < 12; index++) {
      await app.request('/authorize', { headers }, env, executionCtx);
      await post(env, '/api/v1/auth/direct/passkey/login/start', {
        Origin: 'https://op.example.com',
      });
    }
    const response = await token(env);
    expect(response.status).not.toBe(429);
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('9');
    expect([...counters.keys()]).toContain('tenant:default:rate-limit:oauth_token:192.0.2.10');
    expect(counters.get('tenant:default:rate-limit:oauth_authorize:192.0.2.10')).toBe(12);
    expect(counters.get('tenant:default:rate-limit:direct_auth:192.0.2.10')).toBe(12);
  });

  it('enforces and resets the token budget independently using the real counter', async () => {
    const env = atomicEnv();
    for (let index = 0; index < 10; index++) {
      expect((await token(env)).status).not.toBe(429);
    }
    const limited = await token(env);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
    expect(await limited.json()).toMatchObject({ error: 'rate_limit_exceeded', retry_after: 60 });

    const authorize = await app.request('/authorize', { headers }, env, executionCtx);
    expect(authorize.status).not.toBe(429);
    expect(authorize.headers.get('X-RateLimit-Remaining')).toBe('59');
    expect(
      (
        await post(env, '/api/v1/auth/direct/passkey/login/start', {
          Origin: 'https://op.example.com',
        })
      ).status
    ).not.toBe(429);
    expect((await token(env, { 'X-Test-Tenant': 'another-tenant' })).status).not.toBe(429);
    expect((await token(env, { 'CF-Connecting-IP': '192.0.2.11' })).status).not.toBe(429);
    expect((await token(env)).status).toBe(429);

    vi.advanceTimersByTime(60000);
    const reset = await token(env);
    expect(reset.status).not.toBe(429);
    expect(reset.headers.get('X-RateLimit-Remaining')).toBe('9');
  });

  it.each([
    ['/authorize', 'oauth_authorize', 60],
    ['/par', 'oauth_par', 10],
    ['/api/v1/auth/direct/email-code/send', 'direct_email_code_send', 10],
    ['/api/v1/auth/direct/passkey/login/start', 'direct_auth', 60],
  ] as const)(
    'preserves the existing limit on %s and isolates token exchanges',
    async (path, cls, max) => {
      const { env, counters } = createEnv();
      const request = () =>
        path === '/authorize'
          ? app.request(path, { headers }, env, executionCtx)
          : post(env, path, { Origin: 'https://op.example.com' });
      for (let index = 0; index < max; index++) expect((await request()).status).not.toBe(429);
      expect((await request()).status).toBe(429);
      expect([...counters.keys()]).toContain(`tenant:default:rate-limit:${cls}:192.0.2.10`);
      const response = await token(env);
      expect(response.status).not.toBe(429);
      expect(response.headers.get('X-RateLimit-Remaining')).toBe('9');
    }
  );
});
