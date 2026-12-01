import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
const mocks = vi.hoisted(() => ({ metadata: vi.fn(), allowed: vi.fn() }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  resolveAuthCorePersistenceAdapterFromEnv: mocks.metadata,
  isRegisteredClientOrigin: mocks.allowed,
}));
import { TenantHostEntrypoint } from '../tenant-host-entrypoint';
const props = { caller: 'ar-router', audience: 'authrim-tenant-host-v1', environmentId: 'demo' };
function entry(overrides = {}) {
  return new TenantHostEntrypoint(
    { props: { ...props, ...overrides } } as unknown as ConstructorParameters<
      typeof TenantHostEntrypoint
    >[0],
    { AUTHRIM_ENVIRONMENT_NAME: 'demo' } as Env
  );
}
describe('Router registered-origin RPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.metadata.mockResolvedValue({ tenantId: 'a', coreDb: {} });
    mocks.allowed.mockResolvedValue(true);
  });
  it('checks the requested tenant through its resolved data source', async () => {
    expect(await entry().isRegisteredClientOrigin('a', 'https://app.example')).toBe(true);
    expect(mocks.metadata).toHaveBeenCalledWith(expect.anything(), 'client-origin', {
      tenantId: 'a',
      sideEffects: 'none',
    });
    expect(mocks.allowed).toHaveBeenCalledWith(expect.anything(), 'a', 'https://app.example');
  });
  it('rejects a caller from another environment before reading tenant storage', async () => {
    await expect(
      entry({ environmentId: 'prod' }).isRegisteredClientOrigin('a', 'https://app.example')
    ).rejects.toThrow('tenant_host_rpc_caller_unauthorized');
    expect(mocks.metadata).not.toHaveBeenCalled();
  });
  it.each(['null', 'https://app.example/path', 'javascript:alert(1)'])(
    'does not resolve a malformed origin: %s',
    async (origin) => {
      expect(await entry().isRegisteredClientOrigin('a', origin)).toBe(false);
      expect(mocks.metadata).not.toHaveBeenCalled();
    }
  );
});
