/**
 * revokeTokenAcknowledged: a revocation write counts as acknowledged only when the store proves
 * the monotonic semantic (`semantics: 'max-expiry-v1'`). Old store code (no field) is
 * `unsupported`; every error is a `failure`. `revokeToken` keeps its contract.
 */
import { describe, expect, it, vi } from 'vitest';
import { revokeToken, revokeTokenAcknowledged } from '../kv';
import { TokenRevocationStore } from '../../durable-objects/TokenRevocationStore';
import type { Env } from '../../types/env';

const TENANT = 'tenant-a';
const JTI = 'plain-jti-1';

type Handler = (request: Request) => Promise<Response> | Response;

function envWith(handler: Handler): { env: Env; requests: Request[] } {
  const requests: Request[] = [];
  const env = {
    TOKEN_REVOCATION_STORE: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (url: string, init?: RequestInit) => {
          const request = new Request(url, init);
          requests.push(request.clone());
          return handler(request);
        },
      }),
    },
  } as unknown as Env;
  return { env, requests };
}

function realStoreEnv(): Env {
  const storage = new Map<string, unknown>();
  const state = {
    storage: {
      get: async (key: string) => storage.get(key),
      put: async (key: string, value: unknown) => {
        storage.set(key, structuredClone(value));
      },
    },
  } as unknown as DurableObjectState;
  const store = new TokenRevocationStore(state, {} as Env);
  return envWith((request) => store.fetch(request)).env;
}

describe('revokeTokenAcknowledged', () => {
  it('is acknowledged with the stored expiry from a max-expiry-v1 store', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const env = realStoreEnv();
      const now = Date.now();
      expect(await revokeTokenAcknowledged(env, JTI, 3600, 'replay', TENANT)).toEqual({
        kind: 'acknowledged',
        semantics: 'max-expiry-v1',
        expiresAt: now + 3600 * 1000,
      });
      // A later shorter write is acknowledged with the longer expiry it kept.
      expect(await revokeTokenAcknowledged(env, JTI, 60, 'legacy', TENANT)).toEqual({
        kind: 'acknowledged',
        semantics: 'max-expiry-v1',
        expiresAt: now + 3600 * 1000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends the same request as revokeToken', async () => {
    const ack = envWith(() =>
      Response.json({ success: true, semantics: 'max-expiry-v1', expiresAt: 1 }, { status: 201 })
    );
    await revokeTokenAcknowledged(ack.env, JTI, 120, undefined, TENANT);
    const legacy = envWith(() => Response.json({ success: true }, { status: 201 }));
    await revokeToken(legacy.env, JTI, 120, undefined, TENANT);
    expect(ack.requests[0].url).toBe(legacy.requests[0].url);
    expect(await ack.requests[0].json()).toEqual(await legacy.requests[0].json());
  });

  it('is unsupported when the store answers without the semantic (old code)', async () => {
    const { env } = envWith(() => Response.json({ success: true }, { status: 201 }));
    expect(await revokeTokenAcknowledged(env, JTI, 3600, 'r', TENANT)).toEqual({
      kind: 'unsupported',
    });
    const other = envWith(() =>
      Response.json({ success: true, semantics: 'max-expiry-v2', expiresAt: 1 }, { status: 201 })
    );
    expect(await revokeTokenAcknowledged(other.env, JTI, 3600, 'r', TENANT)).toEqual({
      kind: 'unsupported',
    });
  });

  it.each([
    ['no binding', null],
    ['a non-2xx answer', () => Response.json({ error: 'server_error' }, { status: 500 })],
    [
      'a network error',
      () => {
        throw new Error('network');
      },
    ],
    ['a body that is not JSON', () => new Response('nope', { status: 201 })],
    [
      'an acknowledgement without a usable expiry',
      () => Response.json({ success: true, semantics: 'max-expiry-v1' }, { status: 201 }),
    ],
    [
      'an acknowledgement without success',
      () => Response.json({ semantics: 'max-expiry-v1', expiresAt: 1 }, { status: 201 }),
    ],
  ] as const)('is a failure for %s, and never throws', async (_label, handler) => {
    const env = handler === null ? ({} as Env) : envWith(handler).env;
    expect(await revokeTokenAcknowledged(env, JTI, 3600, 'r', TENANT)).toEqual({
      kind: 'failure',
    });
  });

  it('leaves revokeToken unchanged for old callers: an unversioned success still resolves', async () => {
    const { env } = envWith(() => Response.json({ success: true }, { status: 201 }));
    await expect(revokeToken(env, JTI, 3600, 'r', TENANT)).resolves.toBeUndefined();
  });
});
