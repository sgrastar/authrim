import { beforeEach, expect, vi } from 'vitest';
import type { Env } from '../../packages/ar-lib-core/src/types/env';

// Grant admission (PR A0) reads the account's Core lifecycle through
// `resolveAccountCoreForLifecycleGate`: on Cloudflare the Worker's runtime registry and Lookup
// directory, on AWS the runtime data ports. The shared matrix env carries neither (its Hono seed
// supplies the account data context instead), so there the account's Core is the matrix Core
// database (`env.DB`), as the SessionStore host is given in fixtures/env.ts. An env that carries
// either keeps the production resolution (the runtime-topology matrix).
vi.mock('../../packages/ar-lib-core/src/services/runtime-data-context', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../packages/ar-lib-core/src/services/runtime-data-context')
    >();
  return {
    ...actual,
    resolveAccountCoreForLifecycleGate: async (
      env: Env,
      input: Parameters<typeof actual.resolveAccountCoreForLifecycleGate>[1]
    ) =>
      env.RUNTIME_DATA_PORTS || env.TENANT_RUNTIME_REGISTRY
        ? actual.resolveAccountCoreForLifecycleGate(env, input)
        : env.DB,
  };
});

const blockedFetch: typeof fetch = async () => {
  throw new Error('Security matrix tests must not access the external network');
};

Object.defineProperty(blockedFetch, 'name', {
  value: 'authrimSecurityMatrixNetworkGuard',
  configurable: false,
});
Object.freeze(blockedFetch);
Object.defineProperty(globalThis, 'fetch', {
  value: blockedFetch,
  writable: false,
  configurable: false,
});

beforeEach(() => {
  expect.hasAssertions();
});
