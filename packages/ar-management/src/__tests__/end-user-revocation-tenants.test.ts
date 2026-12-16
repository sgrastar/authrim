import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  END_USER_REVOCATION_TENANT_CURSOR_KEY,
  listEndUserRevocationTenantPage,
} from '../end-user-revocation-tenants';

const envWith = (cursor: string | null) =>
  ({ AUTHRIM_CONFIG: { get: vi.fn(async () => cursor) } }) as unknown as Env;
const tenants = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => ({ tenantId: `t${String(from + i).padStart(2, '0')}` }));

describe('listEndUserRevocationTenantPage', () => {
  it('returns tenant ids and advances the cursor on a full page of eight', async () => {
    const listTenants = vi.fn(async () => tenants(8));
    const page = await listEndUserRevocationTenantPage(envWith('t-start'), { listTenants });
    expect(page.tenantIds).toHaveLength(8);
    expect(page.nextCursor).toBe('t07');
    expect(page.cursorKey).toBe(END_USER_REVOCATION_TENANT_CURSOR_KEY);
    expect(listTenants).toHaveBeenCalledWith(expect.anything(), {
      limit: 8,
      afterTenantId: 't-start',
      concurrency: 4,
    });
  });

  it('wraps to the start after the last page', async () => {
    const page = await listEndUserRevocationTenantPage(envWith(null), {
      listTenants: async () => tenants(3),
    });
    expect(page.nextCursor).toBe('');
    expect(page.tenantIds).toEqual(['t00', 't01', 't02']);
  });

  it('lists ids alone: no tenant database is resolved, so an unavailable shard cannot stop the page', async () => {
    // The listing dependency returns ids for all eight tenants; the per-tenant resolution
    // (where one shard may be down) happens later, in the worker, one tenant at a time.
    const page = await listEndUserRevocationTenantPage(envWith(null), {
      listTenants: async () => tenants(8),
    });
    expect(page.tenantIds).toEqual(tenants(8).map((tenant) => tenant.tenantId));
  });

  it('fails when there is no configuration store', async () => {
    await expect(listEndUserRevocationTenantPage({} as Env)).rejects.toThrow(
      'maintenance_tenant_directory_unavailable'
    );
  });
});
