import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  END_USER_REVOCATION_TENANT_CURSOR_KEY,
  listEndUserRevocationTenantPage,
  type EndUserRevocationTenantListDependencies,
} from '../end-user-revocation-tenants';

const envWith = (cursor: string | null) =>
  ({ AUTHRIM_CONFIG: { get: vi.fn(async () => cursor) } }) as unknown as Env;
const aliases = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => ({ tenantId: `t${String(from + i).padStart(2, '0')}` }));
const deps = (
  list: Array<{ tenantId: string }>,
  failing: string[] = [],
  states: Record<string, string | null> = {}
): EndUserRevocationTenantListDependencies => ({
  listAliases: vi.fn(async () => list),
  check: vi.fn(async (_env: Env, alias: { tenantId: string }) => {
    if (failing.includes(alias.tenantId)) throw new Error('default_store_unreadable');
    const state = states[alias.tenantId];
    return state === null ? null : { lifecycleState: state ?? 'active' };
  }),
});

describe('listEndUserRevocationTenantPage', () => {
  it('returns the checked tenant ids and advances the cursor on a full page of eight', async () => {
    const d = deps(aliases(8));
    const page = await listEndUserRevocationTenantPage(envWith('t-start'), d);
    expect(page.tenantIds).toHaveLength(8);
    expect(page.nextCursor).toBe('t07');
    expect(page.cursorKey).toBe(END_USER_REVOCATION_TENANT_CURSOR_KEY);
    expect(d.listAliases).toHaveBeenCalledWith(expect.anything(), {
      limit: 8,
      afterTenantId: 't-start',
    });
  });

  it('wraps to the start after the last page', async () => {
    const page = await listEndUserRevocationTenantPage(envWith(null), deps(aliases(3)));
    expect(page.nextCursor).toBe('');
    expect(page.tenantIds).toEqual(['t00', 't01', 't02']);
  });

  it('a tenant that fails in the middle is skipped; the others are returned and the cursor reaches the end', async () => {
    const page = await listEndUserRevocationTenantPage(envWith(null), deps(aliases(8), ['t03']));
    expect(page.tenantIds).toEqual(['t00', 't01', 't02', 't04', 't05', 't06', 't07']);
    expect(page.nextCursor).toBe('t07');
  });

  it('a tenant that fails at the end of the page does not hold the cursor back', async () => {
    const page = await listEndUserRevocationTenantPage(envWith(null), deps(aliases(8), ['t07']));
    expect(page.tenantIds).toHaveLength(7);
    // From the last ENUMERATED id, not the last checked one: the next run does not meet t07 again
    // at the head of its page.
    expect(page.nextCursor).toBe('t07');
  });

  it('skips tenants with a route that is not servable and tenants that are not active', async () => {
    const page = await listEndUserRevocationTenantPage(
      envWith(null),
      deps(aliases(4), [], { t01: null, t02: 'suspended' })
    );
    expect(page.tenantIds).toEqual(['t00', 't03']);
  });

  it('fails only when the directory itself cannot be paged', async () => {
    const broken: EndUserRevocationTenantListDependencies = {
      listAliases: async () => {
        throw new Error('environment_tenant_directory_unavailable');
      },
      check: async () => ({ lifecycleState: 'active' }),
    };
    await expect(listEndUserRevocationTenantPage(envWith(null), broken)).rejects.toThrow(
      'environment_tenant_directory_unavailable'
    );
    await expect(listEndUserRevocationTenantPage({} as Env)).rejects.toThrow(
      'maintenance_tenant_directory_unavailable'
    );
  });
});
