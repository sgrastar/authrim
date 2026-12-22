import type { Env } from '@authrim/ar-lib-core';
import { describe, expect, it } from 'vitest';
import * as implementation from '../aws-account-self-service';
import type * as PublicTypes from '../aws-account-self-service.public';
import {
  AWS_ACCOUNT_SELF_SERVICE_OVERLAY_KEY,
  AWS_ACCOUNT_SELF_SERVICE_ROUTES,
  fetchAwsAccountSelfService,
  isAwsAccountSelfServiceRoute,
  type AwsAccountSelfServiceOverlay,
} from '../aws-account-self-service';

const declared: typeof PublicTypes = implementation;
void declared;

const dummyContext = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

function minimalSelfServiceEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    DEFAULT_TENANT_ID: 'default',
    ISSUER_URL: 'https://id.example.com',
    UI_URL: 'https://login.example.com',
    ALLOWED_ORIGINS: 'https://login.example.com',
    RUNTIME_DATA_PORTS: {
      async resolveTenant(tenantId: string) {
        return {
          runtimeKind: 'portable',
          tenantId,
          coreDb: {
            getType: () => 'postgres',
            queryOne: async () => null,
            query: async () => [],
          },
        };
      },
    },
    AUTH_RUNTIME_PORTS: {
      rateLimit: {
        async check() {
          return {
            allowed: true,
            current: 1,
            limit: 60,
            remaining: 59,
            resetAt: Math.floor(Date.now() / 1000) + 60,
          };
        },
        async reset() {},
      },
    },
    KEY_RUNTIME_PORTS: {},
    ACCOUNT_STORES: {},
    LOOKUP_HMAC_KEYS: {},
    ...overrides,
  } as unknown as Env;
}

describe('aws-account-self-service', () => {
  it('exposes only the documented self-service, consent, device, and step-up routes', () => {
    expect(AWS_ACCOUNT_SELF_SERVICE_ROUTES).toContain('GET /api/account/profile');
    expect(AWS_ACCOUNT_SELF_SERVICE_ROUTES).toContain('PATCH /api/account/profile');
    expect(AWS_ACCOUNT_SELF_SERVICE_ROUTES).toContain('POST /api/account/passkeys/options');
    expect(AWS_ACCOUNT_SELF_SERVICE_ROUTES).toContain('PATCH /api/account/passkeys/:id');
    expect(AWS_ACCOUNT_SELF_SERVICE_ROUTES).toContain('GET /me/devices');
    expect(AWS_ACCOUNT_SELF_SERVICE_ROUTES).toContain('GET /api/user/consents');
    expect(AWS_ACCOUNT_SELF_SERVICE_ROUTES).toContain('POST /auth/step-up/start');

    expect(isAwsAccountSelfServiceRoute('GET', '/api/account/profile')).toBe(true);
    expect(isAwsAccountSelfServiceRoute('OPTIONS', '/api/account/profile')).toBe(true);
    expect(isAwsAccountSelfServiceRoute('PATCH', '/api/account/passkeys/pk_123')).toBe(true);
    // Reserved literals 'options' and 'complete' are not matched by PATCH/DELETE :id
    expect(isAwsAccountSelfServiceRoute('PATCH', '/api/account/passkeys/options')).toBe(false);
    expect(isAwsAccountSelfServiceRoute('DELETE', '/api/account/passkeys/complete')).toBe(false);
    // Admin and token management routes are never matched
    expect(isAwsAccountSelfServiceRoute('GET', '/api/admin/users')).toBe(false);
    expect(isAwsAccountSelfServiceRoute('POST', '/revoke')).toBe(false);
  });

  it('returns 404 for unmounted routes before inspecting runtime ports', async () => {
    const res = await fetchAwsAccountSelfService(
      new Request('https://login.example.com/api/admin/users'),
      {} as Env,
      dummyContext
    );
    expect(res.status).toBe(404);
  });

  it('fails closed with 503 when required AWS runtime ports are absent', async () => {
    const res = await fetchAwsAccountSelfService(
      new Request('https://login.example.com/api/account/profile'),
      {} as Env,
      dummyContext
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'runtime_data_ports_unavailable',
    });
  });

  it('applies AWS_ACCOUNT_SELF_SERVICE_OVERLAY and rejects cross-origin mutating requests via CSRF guard', async () => {
    let overlayInvoked = false;
    const overlay: AwsAccountSelfServiceOverlay = {
      getSelfServiceEnv(base) {
        overlayInvoked = true;
        return minimalSelfServiceEnv({ ...base });
      },
    };
    const baseEnv = {
      [AWS_ACCOUNT_SELF_SERVICE_OVERLAY_KEY]: overlay,
    } as unknown as Env;

    const csrfBlocked = await fetchAwsAccountSelfService(
      new Request('https://login.example.com/api/account/profile', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example.org',
          Cookie: 'authrim_browser_session=sess_1',
        },
        body: JSON.stringify({ display_name: 'Attacker' }),
      }),
      baseEnv,
      dummyContext
    );
    expect(overlayInvoked).toBe(true);
    expect(csrfBlocked.status).toBe(403);
  });
});
