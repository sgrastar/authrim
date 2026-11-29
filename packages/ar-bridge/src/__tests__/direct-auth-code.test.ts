import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Env, StoreChallengeRequest } from '@authrim/ar-lib-core';
import { generateAuthCode } from '../utils/direct-auth-code';
const mocks = vi.hoisted(() => ({ challenge: vi.fn() }));
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  resolveEffectiveSettings: async () => ({}),
  getChallengeStoreByChallengeId: async () => ({ storeChallengeRpc: mocks.challenge }),
}));
afterEach(() => vi.useRealTimers());

describe('Bridge Direct Auth issuance with the real authorization code store', () => {
  it.each([false, true])(
    'persists a redeemable single-use code (DPoP binding=%s)',
    async (bound) => {
      vi.useFakeTimers();
      mocks.challenge.mockReset();
      const values = new Map<string, unknown>();
      const storage = {
        get: async (key: string) => values.get(key),
        put: async (key: string | Record<string, unknown>, value: unknown) => {
          if (typeof key === 'string') values.set(key, value);
          else for (const [k, v] of Object.entries(key)) values.set(k, v);
        },
        delete: async (key: string | string[]) =>
          Array.isArray(key)
            ? key.map((k) => values.delete(k)).filter(Boolean).length
            : values.delete(key),
        list: async () => new Map(values),
        transactionSync: <T>(fn: () => T) => fn(),
      };
      let initialized: Promise<unknown> = Promise.resolve();
      const ctx = {
        storage,
        blockConcurrencyWhile: <T>(fn: () => Promise<T>) => {
          const p = fn();
          initialized = p;
          return p;
        },
      };
      const modulePath = path.resolve(
        import.meta.dirname,
        '../../../ar-lib-core/src/durable-objects/AuthorizationCodeStore.ts'
      );
      const { AuthorizationCodeStore } = (await import(modulePath)) as {
        AuthorizationCodeStore: new (
          ctx: unknown,
          env: Env
        ) => {
          storeCodeRpc(request: unknown): Promise<unknown>;
          consumeCodeRpc(request: unknown): Promise<{ userId: string; scope: string }>;
        };
      };
      const store = new AuthorizationCodeStore(ctx, {} as Env);
      await initialized;
      const env = {
        AUTH_RUNTIME_PORTS: {
          authorizationCodes: { store: (request: unknown) => store.storeCodeRpc(request) },
        },
      } as unknown as Env;
      const verifier = 'A'.repeat(43);
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const code = await generateAuthCode(
        env,
        'default',
        'user-1',
        challenge,
        { client_id: 'app', provider_id: 'provider', method: 'external_idp', scope: 'openid' },
        bound ? { dpopJkt: 'key-1' } : {}
      );
      const artifact = mocks.challenge.mock.calls[0][0] as StoreChallengeRequest;
      expect(artifact).toMatchObject({
        id: `direct_auth:${code}`,
        challenge,
        ttl: 60,
        metadata: { channel: 'browser', client_id: 'app' },
      });
      const request = {
        code,
        tenantId: 'default',
        clientId: 'app',
        codeVerifier: verifier,
        expectedRedirectUri: 'https://authrim.local/direct-auth/callback',
        enforceDpopBinding: true,
        expectedDpopJkt: bound ? 'key-1' : undefined,
      };
      if (bound)
        await expect(
          store.consumeCodeRpc({ ...request, expectedDpopJkt: 'wrong-key' })
        ).rejects.toThrow();
      expect(await store.consumeCodeRpc(request)).toMatchObject({
        userId: 'user-1',
        scope: 'openid',
      });
      await expect(store.consumeCodeRpc(request)).resolves.toHaveProperty('replayAttack');
    }
  );
});
