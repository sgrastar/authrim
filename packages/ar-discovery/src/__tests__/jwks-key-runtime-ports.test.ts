import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { jwksHandler } from '../jwks';
import type { Env } from '@authrim/ar-lib-core/types/env';
import { generateKeySet } from '@authrim/ar-lib-core/utils/keys';
import type { JWK } from 'jose';

let portKey: JWK;
let envKey: JWK;
let managerKey: JWK;

function app(tenantId = 'default') {
  const hono = new Hono<{ Bindings: Env }>();
  hono.use('*', async (c, next) => {
    (c as { set: (key: string, value: string) => void }).set('tenantId', tenantId);
    await next();
  });
  hono.get('/.well-known/jwks.json', jwksHandler);
  return hono;
}

function ports(
  getPublicKeys: (input: { tenantId: string; set: string }) => Promise<{ keys: JWK[] }>
) {
  const read = vi.fn(getPublicKeys);
  return { read, binding: { getPublicKeys: read } as unknown as Env['KEY_RUNTIME_PORTS'] };
}

function environment(extra: Partial<Env>): Env {
  return {
    ISSUER_URL: 'https://test.example.com',
    PUBLIC_JWK_JSON: JSON.stringify(envKey),
    KEY_MANAGER_PUBLIC: {
      getAllPublicKeys: vi.fn(async () => [managerKey]),
    } as unknown as Env['KEY_MANAGER_PUBLIC'],
    ...extra,
  } as unknown as Env;
}

const UNAVAILABLE = {
  error: 'temporarily_unavailable',
  error_description: 'signing_keys_unavailable',
};

describe('JWKS with key ports', () => {
  beforeAll(async () => {
    portKey = (await generateKeySet('port-key', 2048)).publicJWK;
    envKey = (await generateKeySet('env-key', 2048)).publicJWK;
    managerKey = (await generateKeySet('manager-key', 2048)).publicJWK;
  });

  it('serves the OIDC key set of the tenant from the port, not the environment or KeyManager', async () => {
    const { read, binding } = ports(async () => ({ keys: [portKey] }));
    const response = await app('acme').request(
      '/.well-known/jwks.json',
      {},
      environment({ KEY_RUNTIME_PORTS: binding })
    );
    expect(response.status).toBe(200);
    expect(read).toHaveBeenCalledWith({ tenantId: 'acme', set: 'oidc' });
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    const body = await response.json<{ keys: JWK[] }>();
    expect(body.keys.map((key) => key.kid)).toEqual(['port-key']);
    expect(body.keys[0]).not.toHaveProperty('d');
  });

  it('answers 503 for an empty key set and ignores the environment key', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { binding } = ports(async () => ({ keys: [] }));
    const response = await app().request(
      '/.well-known/jwks.json',
      {},
      environment({ KEY_RUNTIME_PORTS: binding })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(UNAVAILABLE);
  });

  it('answers 503 when the port throws, never falling back to the environment key', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { binding } = ports(async () => {
      throw new Error('store down');
    });
    const response = await app().request(
      '/.well-known/jwks.json',
      {},
      environment({ KEY_RUNTIME_PORTS: binding })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(UNAVAILABLE);
  });

  it('answers 503 when a port key is not a public key', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { binding } = ports(async () => ({ keys: [{ kty: 'oct', k: 'secret' }] }));
    const response = await app().request(
      '/.well-known/jwks.json',
      {},
      environment({ KEY_RUNTIME_PORTS: binding })
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(UNAVAILABLE);
  });

  it('keeps the KeyManager and environment paths when no port is configured', async () => {
    const response = await app().request('/.well-known/jwks.json', {}, environment({}));
    expect(response.status).toBe(200);
    const body = await response.json<{ keys: JWK[] }>();
    expect(body.keys.map((key) => key.kid)).toEqual(['manager-key']);
  });
});
