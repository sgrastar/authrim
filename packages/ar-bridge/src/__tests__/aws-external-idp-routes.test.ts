import type { Env } from '@authrim/ar-lib-core';
import { describe, expect, it } from 'vitest';
import { fetchAwsExternalIdp, isAwsExternalIdpRoute } from '../aws-external-idp';
import { databaseInteger } from '../utils/database-values';

const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const HTTPS = 'https://id.example.test';

describe('external sign-in routes on AWS', () => {
  it.each([
    ['GET', '/auth/external/providers'],
    ['GET', '/auth/external/google/start'],
    ['GET', '/auth/external/google/callback'],
    ['POST', '/auth/external/apple/callback'],
    ['GET', '/api/external/google/callback'],
    ['GET', '/auth/external/provisioning/resume'],
    ['POST', '/auth/external/provisioning/status'],
    ['POST', '/auth/external/handoff/finalize'],
    ['GET', '/auth/external/links'],
    ['POST', '/auth/external/links'],
    ['OPTIONS', '/auth/external/links'],
  ])('serves %s %s', (method, path) => {
    expect(isAwsExternalIdpRoute(method, path)).toBe(true);
  });

  it.each([
    ['DELETE', '/auth/external/links/link-1'],
    ['POST', '/auth/external/google/start'],
    ['GET', '/auth/external/links/start'],
    ['GET', '/auth/external/providers/callback'],
    ['GET', '/auth/external/goo%67le/start'],
    ['POST', '/auth/external/google/backchannel-logout'],
    ['GET', '/auth/external/google/frontchannel-logout'],
    ['POST', '/auth/external/facebook/data-deletion'],
    ['POST', '/auth/external/facebook/deauthorize'],
    ['GET', '/auth/external/google/initiate-login'],
    ['POST', '/handoff/finalize'],
    ['GET', '/api/admin/external-providers'],
  ])('answers %s %s as not found, before anything is asked for', async (method, path) => {
    expect(isAwsExternalIdpRoute(method, path)).toBe(false);
    const answer = await fetchAwsExternalIdp(
      new Request(`${HTTPS}${path}`, { method }),
      {} as Env,
      context
    );
    expect(answer.status).toBe(404);
  });

  it('names the part of the environment that is missing', async () => {
    const parts: ReadonlyArray<[string, Record<string, unknown>]> = [
      ['runtime_data_ports_unavailable', { RUNTIME_DATA_PORTS: {} }],
      ['auth_runtime_ports_unavailable', { AUTH_RUNTIME_PORTS: { rateLimit: {} } }],
      ['external_idp_http_port_unavailable', { EXTERNAL_IDP_HTTP_PORT: {} }],
      ['external_idp_account_provisioner_unavailable', { EXTERNAL_IDP_ACCOUNT_PROVISIONER: {} }],
      ['external_idp_encryption_key_unavailable', {}],
    ];
    let env = {};
    for (const [reason, part] of parts) {
      const answer = await fetchAwsExternalIdp(
        new Request(`${HTTPS}/auth/external/google/start`),
        env as Env,
        context
      );
      expect(answer.status).toBe(503);
      expect(await answer.json()).toMatchObject({ error_description: reason });
      env = { ...env, ...part };
    }
  });

  it('answers 503 when the environment cannot be made', async () => {
    const env = {
      AWS_EXTERNAL_IDP_OVERLAY: {
        getExternalIdpEnv: () => Promise.reject(new Error('kms_unavailable')),
      },
    } as unknown as Env;
    const answer = await fetchAwsExternalIdp(
      new Request(`${HTTPS}/auth/external/providers`),
      env,
      context
    );
    expect(answer.status).toBe(503);
    expect(await answer.text()).not.toContain('kms_unavailable');
  });
});

describe('integers from the database', () => {
  it('reads a BIGINT given as a string, and leaves the rest', () => {
    expect(databaseInteger('1735689600000' as unknown as number)).toBe(1_735_689_600_000);
    expect(databaseInteger(0)).toBe(0);
    expect(databaseInteger(null)).toBeNull();
    expect(databaseInteger(undefined)).toBeUndefined();
  });
});
