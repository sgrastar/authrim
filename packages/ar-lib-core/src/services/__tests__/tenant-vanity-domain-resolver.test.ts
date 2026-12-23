import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { DatabaseAdapter } from '../../db';

const resolverMocks = vi.hoisted(() => ({
  resolveAlias: vi.fn(),
  resolveTenantStore: vi.fn(),
}));

vi.mock('../lookup-directory/resolver', () => ({
  LookupRouteResolver: class {
    resolveAlias = resolverMocks.resolveAlias;
  },
}));

vi.mock('../lookup-directory/shard-registry', () => ({
  loadVerifiedLookupBucketAssignmentProvider: vi.fn(async () => ({
    resolveActiveAssignment: vi.fn(),
  })),
}));

vi.mock('../tenant-database-resolver', () => ({
  resolveTenantDatabaseSourceFromRegistry: resolverMocks.resolveTenantStore,
}));

import {
  getPrimaryTenantVanityDomain,
  resolveTenantFromVanityHost,
} from '../tenant-vanity-domain-resolver';

function createMockAdapter(): DatabaseAdapter {
  return {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: vi.fn().mockReturnValue('mock'),
    close: vi.fn(),
  };
}

function createMockKV(): KVNamespace {
  return {
    get: vi.fn().mockResolvedValue(null),
    put: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue({ keys: [] }),
    getWithMetadata: vi.fn().mockResolvedValue({ value: null, metadata: null }),
  };
}

describe('tenant-vanity-domain-resolver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves and destination-revalidates a signed custom-domain alias', async () => {
    const adapter = createMockAdapter();
    const kv = createMockKV();

    resolverMocks.resolveAlias.mockResolvedValueOnce({
      tenantId: 'tenant-123',
      routeProjection: {
        schemaVersion: 1,
        tenantRouteGeneration: 3,
        residencyPolicyId: 'policy-1',
        target: {
          dataRole: 'tenant_core/default',
          residencyPartition: 'global',
          shardId: 'core-1',
          bindingRef: 'TDB_CORE_001',
          requiredBindingRouteGeneration: 3,
        },
      },
    });
    resolverMocks.resolveTenantStore.mockResolvedValueOnce({
      source: adapter,
      residencyPolicyId: 'policy-1',
      residencyPartition: 'global',
      shardId: 'core-1',
      bindingRef: 'TDB_CORE_001',
      bindingRouteGeneration: 3,
    });

    vi.mocked(adapter.queryOne).mockResolvedValueOnce({
      tenant_id: 'tenant-123',
      status: 'active',
      is_active: 1,
    });

    const result = await resolveTenantFromVanityHost(
      {
        AUTHRIM_CONFIG: kv,
        AUTHRIM_ENVIRONMENT_NAME: 'test',
        TENANT_RUNTIME_REGISTRY: {} as never,
        TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
      },
      'Login.Example.com'
    );

    expect(result).toBe('tenant-123');
    expect(adapter.queryOne).toHaveBeenCalledWith(
      expect.stringContaining("tenants.lifecycle_state = 'active'"),
      ['login.example.com', 'tenant-123']
    );
    expect(kv.put).toHaveBeenCalledOnce();
  });

  it('rejects an alias route ahead of the signed Registry route', async () => {
    const adapter = createMockAdapter();
    resolverMocks.resolveAlias.mockResolvedValueOnce({
      tenantId: 'tenant-123',
      routeProjection: {
        schemaVersion: 1,
        tenantRouteGeneration: 4,
        residencyPolicyId: 'policy-1',
        target: {
          dataRole: 'tenant_core/default',
          residencyPartition: 'global',
          shardId: 'core-1',
          bindingRef: 'TDB_CORE_001',
          requiredBindingRouteGeneration: 4,
        },
      },
    });
    resolverMocks.resolveTenantStore.mockResolvedValueOnce({
      source: adapter,
      residencyPolicyId: 'policy-1',
      residencyPartition: 'global',
      shardId: 'core-1',
      bindingRef: 'TDB_CORE_001',
      bindingRouteGeneration: 3,
    });

    await expect(
      resolveTenantFromVanityHost(
        {
          AUTHRIM_ENVIRONMENT_NAME: 'test',
          TENANT_RUNTIME_REGISTRY: {} as never,
          TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
        },
        'login.example.com'
      )
    ).resolves.toBeNull();
    expect(adapter.queryOne).not.toHaveBeenCalled();
  });

  it('throws a failed lookup in strict mode instead of reading it as no tenant', async () => {
    resolverMocks.resolveAlias.mockRejectedValueOnce(new Error('registry_read_failed'));
    const env = {
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      TENANT_RUNTIME_REGISTRY: {} as never,
      TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
    };

    await expect(
      resolveTenantFromVanityHost(env, 'login.example.com', { strict: true })
    ).rejects.toThrow('registry_read_failed');

    resolverMocks.resolveAlias.mockRejectedValueOnce(new Error('registry_read_failed'));
    await expect(resolveTenantFromVanityHost(env, 'login.example.com')).resolves.toBeNull();
  });

  it('neither writes nor clears the KV hint in read-only mode', async () => {
    const kv = createMockKV();
    vi.mocked(kv.get).mockResolvedValueOnce('tenant-stale');
    const staleAdapter = createMockAdapter();
    vi.mocked(staleAdapter.queryOne).mockResolvedValueOnce(null);
    resolverMocks.resolveTenantStore.mockResolvedValueOnce({ source: staleAdapter });
    resolverMocks.resolveAlias.mockResolvedValueOnce(null);

    await expect(
      resolveTenantFromVanityHost(
        {
          AUTHRIM_CONFIG: kv,
          AUTHRIM_ENVIRONMENT_NAME: 'test',
          TENANT_RUNTIME_REGISTRY: {} as never,
          TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
        },
        'login.example.com',
        { strict: true, readOnly: true }
      )
    ).resolves.toBeNull();
    expect(kv.delete).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
    expect(resolverMocks.resolveTenantStore).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-stale', sideEffects: 'none' })
    );
  });

  it('resolves the destination store without side effects in read-only mode', async () => {
    const adapter = createMockAdapter();
    resolverMocks.resolveAlias.mockResolvedValueOnce({
      tenantId: 'tenant-123',
      routeProjection: {
        schemaVersion: 1,
        tenantRouteGeneration: 3,
        residencyPolicyId: 'policy-1',
        target: {
          dataRole: 'tenant_core/default',
          residencyPartition: 'global',
          shardId: 'core-1',
          bindingRef: 'TDB_CORE_001',
          requiredBindingRouteGeneration: 3,
        },
      },
    });
    resolverMocks.resolveTenantStore.mockResolvedValueOnce({
      source: adapter,
      residencyPolicyId: 'policy-1',
      residencyPartition: 'global',
      shardId: 'core-1',
      bindingRef: 'TDB_CORE_001',
      bindingRouteGeneration: 3,
    });
    vi.mocked(adapter.queryOne).mockResolvedValueOnce({
      tenant_id: 'tenant-123',
      status: 'active',
      is_active: 1,
    });

    await resolveTenantFromVanityHost(
      {
        AUTHRIM_ENVIRONMENT_NAME: 'test',
        TENANT_RUNTIME_REGISTRY: {} as never,
        TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
      },
      'login.example.com',
      { strict: true, readOnly: true }
    );
    expect(resolverMocks.resolveTenantStore).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-123', sideEffects: 'none' })
    );
  });

  it('reads a deployment without the lookup registry as no tenant, even in strict mode', async () => {
    await expect(
      resolveTenantFromVanityHost({}, 'login.example.com', { strict: true })
    ).resolves.toBeNull();
    expect(resolverMocks.resolveAlias).not.toHaveBeenCalled();
  });

  it('rejects a Lookup owner that is not active at the exact destination', async () => {
    const adapter = createMockAdapter();
    resolverMocks.resolveAlias.mockResolvedValueOnce({
      tenantId: 'tenant-123',
      routeProjection: {
        schemaVersion: 1,
        tenantRouteGeneration: 3,
        residencyPolicyId: 'policy-1',
        target: {
          dataRole: 'tenant_core/default',
          residencyPartition: 'global',
          shardId: 'core-1',
          bindingRef: 'TDB_CORE_001',
          requiredBindingRouteGeneration: 3,
        },
      },
    });
    resolverMocks.resolveTenantStore.mockResolvedValueOnce({
      source: adapter,
      residencyPolicyId: 'policy-1',
      residencyPartition: 'global',
      shardId: 'core-1',
      bindingRef: 'TDB_CORE_001',
      bindingRouteGeneration: 3,
    });
    vi.mocked(adapter.queryOne).mockResolvedValueOnce(null);

    await expect(
      resolveTenantFromVanityHost(
        {
          AUTHRIM_ENVIRONMENT_NAME: 'test',
          TENANT_RUNTIME_REGISTRY: {} as never,
          TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
        },
        'login.example.com'
      )
    ).resolves.toBeNull();
  });

  it('treats a cached tenant as a hint and falls back after exact revalidation fails', async () => {
    const cachedAdapter = createMockAdapter();
    const resolvedAdapter = createMockAdapter();
    const kv = createMockKV();
    vi.mocked(kv.get).mockResolvedValueOnce('tenant-stale');
    resolverMocks.resolveTenantStore
      .mockResolvedValueOnce({ source: cachedAdapter })
      .mockResolvedValueOnce({
        source: resolvedAdapter,
        residencyPolicyId: 'policy-1',
        residencyPartition: 'global',
        shardId: 'core-1',
        bindingRef: 'TDB_CORE_001',
        bindingRouteGeneration: 3,
      });
    vi.mocked(cachedAdapter.queryOne).mockResolvedValueOnce(null);
    resolverMocks.resolveAlias.mockResolvedValueOnce({
      tenantId: 'tenant-123',
      routeProjection: {
        schemaVersion: 1,
        tenantRouteGeneration: 3,
        residencyPolicyId: 'policy-1',
        target: {
          dataRole: 'tenant_core/default',
          residencyPartition: 'global',
          shardId: 'core-1',
          bindingRef: 'TDB_CORE_001',
          requiredBindingRouteGeneration: 3,
        },
      },
    });
    vi.mocked(resolvedAdapter.queryOne).mockResolvedValueOnce({
      tenant_id: 'tenant-123',
      status: 'active',
      is_active: 1,
    });

    await expect(
      resolveTenantFromVanityHost(
        {
          AUTHRIM_CONFIG: kv,
          AUTHRIM_ENVIRONMENT_NAME: 'test',
          TENANT_RUNTIME_REGISTRY: {} as never,
          TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
        },
        'login.example.com'
      )
    ).resolves.toBe('tenant-123');
    expect(kv.delete).toHaveBeenCalledWith('v1:tenant-vanity-domain:login.example.com');
  });

  it('loads the primary vanity domain through the portable adapter helper', async () => {
    const adapter = createMockAdapter();
    const kv = createMockKV();

    vi.mocked(adapter.queryOne).mockResolvedValueOnce({
      id: 'vanity-1',
      tenant_id: 'tenant-123',
      hostname: 'login.example.com',
      is_active: 1,
      is_primary: 1,
      status: 'active',
      cloudflare_zone_id: null,
      cloudflare_custom_hostname_id: null,
      ssl_status: null,
      ownership_status: null,
      validation_method: null,
      validation_records_json: null,
      last_sync_at: null,
      created_by: null,
      created_at: 100,
      updated_at: 200,
    });

    const result = await getPrimaryTenantVanityDomain(
      { tenantCoreDb: adapter, AUTHRIM_CONFIG: kv },
      'tenant-123'
    );

    expect(result).toEqual(
      expect.objectContaining({
        tenant_id: 'tenant-123',
        hostname: 'login.example.com',
        is_primary: true,
        is_active: true,
      })
    );
    expect(adapter.queryOne).toHaveBeenCalledOnce();
    expect(kv.put).toHaveBeenCalledOnce();
  });

  it('uses a cached primary vanity domain without querying the database', async () => {
    const adapter = createMockAdapter();
    const kv = createMockKV();

    vi.mocked(kv.get).mockResolvedValueOnce(
      JSON.stringify({
        id: 'vanity-1',
        tenant_id: 'tenant-123',
        hostname: 'login.example.com',
        is_active: true,
        is_primary: true,
        status: 'active',
        cloudflare_zone_id: null,
        cloudflare_custom_hostname_id: null,
        ssl_status: null,
        ownership_status: null,
        validation_method: null,
        validation_records_json: null,
        last_sync_at: null,
        created_by: null,
        created_at: 100,
        updated_at: 200,
      })
    );

    const result = await getPrimaryTenantVanityDomain(
      { tenantCoreDb: adapter, AUTHRIM_CONFIG: kv },
      'tenant-123'
    );

    expect(result).toEqual(
      expect.objectContaining({
        tenant_id: 'tenant-123',
        hostname: 'login.example.com',
        is_primary: true,
        is_active: true,
      })
    );
    expect(adapter.queryOne).not.toHaveBeenCalled();
  });

  it('negative-caches a missing primary vanity domain', async () => {
    const adapter = createMockAdapter();
    const kv = createMockKV();

    vi.mocked(adapter.queryOne).mockResolvedValueOnce(null);

    const result = await getPrimaryTenantVanityDomain(
      { tenantCoreDb: adapter, AUTHRIM_CONFIG: kv },
      'tenant-123'
    );

    expect(result).toBeNull();
    expect(adapter.queryOne).toHaveBeenCalledOnce();
    expect(kv.put).toHaveBeenCalledWith(
      'v1:tenant-primary-vanity-domain:tenant-123',
      expect.any(String),
      { expirationTtl: 60 }
    );
  });
});

describe('tenant-vanity-domain-resolver on a runtime with data ports', () => {
  const vanityRow = {
    id: 'vanity-1',
    tenant_id: 'tenant-123',
    hostname: 'login.example.com',
    is_active: 1,
    is_primary: 1,
    status: 'active',
    provider_zone_id: null,
    provider_hostname_id: null,
    ssl_status: null,
    ownership_status: null,
    validation_method: null,
    validation_records_json: null,
    last_sync_at: null,
    created_by: null,
    created_at: 100,
    updated_at: 200,
  };
  let warn: MockInstance<typeof console.warn>;

  function portsFor(adapter: DatabaseAdapter) {
    const resolveTenant = vi.fn(async (tenantId: string) => {
      if (tenantId !== 'tenant-123') throw new Error('data_tenant_not_found');
      return {
        runtimeKind: 'portable' as const,
        tenantId,
        coreDb: adapter,
        route: { allocationScope: 'tenant_exclusive' as const },
      };
    });
    return { resolveTenant, env: { RUNTIME_DATA_PORTS: { resolveTenant } as never } };
  }

  function warnings(): Array<{ message: string; error?: { message: string } }> {
    return warn.mock.calls.map(
      (call) => JSON.parse(String(call[0])) as { message: string; error?: { message: string } }
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('reads the primary domain from the core database of the tenant', async () => {
    const adapter = createMockAdapter();
    const kv = createMockKV();
    vi.mocked(adapter.queryOne).mockResolvedValueOnce(vanityRow);
    const { env, resolveTenant } = portsFor(adapter);

    await expect(
      getPrimaryTenantVanityDomain({ ...env, AUTHRIM_CONFIG: kv }, 'tenant-123')
    ).resolves.toMatchObject({ hostname: 'login.example.com', is_primary: true });
    expect(resolveTenant).toHaveBeenCalledWith('tenant-123');
    expect(adapter.queryOne).toHaveBeenCalledWith(expect.stringContaining('tenant_domains'), [
      'tenant-123',
    ]);
    expect(resolverMocks.resolveTenantStore).not.toHaveBeenCalled();
    expect(kv.put).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns the domain, or none, when the config store cannot be written', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.queryOne).mockResolvedValueOnce(vanityRow).mockResolvedValueOnce(null);
    const env = { ...portsFor(adapter).env, AUTHRIM_CONFIG: { get: async () => null } as never };

    await expect(getPrimaryTenantVanityDomain(env, 'tenant-123')).resolves.toMatchObject({
      hostname: 'login.example.com',
    });
    await expect(getPrimaryTenantVanityDomain(env, 'tenant-123')).resolves.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('caches that a tenant has no primary domain, without a warning', async () => {
    const adapter = createMockAdapter();
    const kv = createMockKV();
    vi.mocked(adapter.queryOne).mockResolvedValueOnce(null);

    await expect(
      getPrimaryTenantVanityDomain({ ...portsFor(adapter).env, AUTHRIM_CONFIG: kv }, 'tenant-123', {
        strict: true,
      })
    ).resolves.toBeNull();
    expect(kv.put).toHaveBeenCalledWith(
      'v1:tenant-primary-vanity-domain:tenant-123',
      expect.any(String),
      { expirationTtl: 60 }
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('throws a failed tenant or database read in strict mode, and logs its error otherwise', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.queryOne).mockRejectedValue(new Error('core_read_failed'));
    const { env } = portsFor(adapter);

    await expect(
      getPrimaryTenantVanityDomain(env, 'tenant-unknown', { strict: true })
    ).rejects.toThrow('data_tenant_not_found');
    await expect(getPrimaryTenantVanityDomain(env, 'tenant-123', { strict: true })).rejects.toThrow(
      'core_read_failed'
    );
    expect(warn).not.toHaveBeenCalled();

    await expect(getPrimaryTenantVanityDomain(env, 'tenant-123')).resolves.toBeNull();
    expect(warnings()).toEqual([
      expect.objectContaining({
        message: 'Failed to load primary tenant vanity domain',
        error: { message: 'core_read_failed' },
      }),
    ]);
  });

  it('resolves no tenant from a host, without a warning, when there is no lookup registry', async () => {
    const { env, resolveTenant } = portsFor(createMockAdapter());

    await expect(resolveTenantFromVanityHost(env, 'admin.example.com')).resolves.toBeNull();
    await expect(
      resolveTenantFromVanityHost(env, 'admin.example.com', { strict: true })
    ).resolves.toBeNull();
    expect(resolveTenant).not.toHaveBeenCalled();
    expect(resolverMocks.resolveAlias).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('still throws a failed host lookup in strict mode when the registry is configured', async () => {
    resolverMocks.resolveAlias.mockRejectedValueOnce(new Error('registry_read_failed'));

    await expect(
      resolveTenantFromVanityHost(
        {
          ...portsFor(createMockAdapter()).env,
          AUTHRIM_ENVIRONMENT_NAME: 'test',
          TENANT_RUNTIME_REGISTRY: {} as never,
          TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
        },
        'login.example.com',
        { strict: true }
      )
    ).rejects.toThrow('registry_read_failed');
  });

  it('keeps failing with the logged error when there are neither data ports nor a registry', async () => {
    await expect(getPrimaryTenantVanityDomain({}, 'tenant-123', { strict: true })).rejects.toThrow(
      'tenant_vanity_runtime_registry_unavailable'
    );
    await expect(getPrimaryTenantVanityDomain({}, 'tenant-123')).resolves.toBeNull();
    await expect(resolveTenantFromVanityHost({}, 'login.example.com')).resolves.toBeNull();
    expect(warnings().map((entry) => entry.error?.message)).toEqual([
      'tenant_vanity_runtime_registry_unavailable',
      'tenant_vanity_lookup_unavailable',
    ]);
  });
});
