import type { D1Database } from '@cloudflare/workers-types';
import { describe, expect, it, vi } from 'vitest';
import { D1AccountEventInstallationResolver } from '../account-event-installations';

const LIFECYCLE_POLICY_JSON = JSON.stringify([
  {
    capability: 'hook.account.lifecycle',
    timeout_ms: 1_000,
    failure_policy: 'retry_async',
    max_attempts: 3,
    async_retry_budget_seconds: 60,
    circuit_breaker_threshold: 5,
    circuit_breaker_cooldown_seconds: 60,
    updated_at: 1,
  },
]);

interface MockInstallationRow {
  installation_id: string;
  backend_kind?: string;
  release_version_digest?: string | null;
  manifest_active?: number;
  release_hook_policies_json?: string | null;
  plugin_hook_policies_json?: string | null;
  installation_hook_policies_json?: string | null;
}

function database(rows: MockInstallationRow[]): D1Database {
  const normalized = rows.map((row) => ({
    backend_kind: 'in_process',
    release_version_digest: null,
    manifest_active: 0,
    release_hook_policies_json: null,
    plugin_hook_policies_json: LIFECYCLE_POLICY_JSON,
    installation_hook_policies_json: '[]',
    ...row,
  }));
  const all = vi.fn(async () => ({ success: true, results: normalized, meta: {} }));
  const bind = vi.fn(() => ({ all }));
  const prepare = vi.fn(() => ({ bind }));
  return {
    withSession: vi.fn(() => ({ prepare })),
  } as unknown as D1Database;
}

describe('account event installation resolver', () => {
  it('returns only matching lifecycle capability installations in deterministic order', async () => {
    await expect(
      new D1AccountEventInstallationResolver(
        database([
          { installation_id: 'installation-a' },
          {
            installation_id: 'installation-b',
            backend_kind: 'dynamic_worker',
            release_version_digest: '1'.repeat(64),
            manifest_active: 1,
            release_hook_policies_json: LIFECYCLE_POLICY_JSON,
            plugin_hook_policies_json: null,
          },
          {
            installation_id: 'installation-unpinned',
            backend_kind: 'dynamic_worker',
            release_version_digest: null,
            manifest_active: 1,
            release_hook_policies_json: LIFECYCLE_POLICY_JSON,
            plugin_hook_policies_json: null,
          },
          {
            installation_id: 'installation-other-cap',
            plugin_hook_policies_json: '[]',
          },
        ])
      ).resolve({ tenantId: 'tenant-a', eventType: 'account.created' })
    ).resolves.toEqual([
      { installationId: 'installation-a', capability: 'hook.account.lifecycle' },
      { installationId: 'installation-b', capability: 'hook.account.lifecycle' },
    ]);
  });

  it('fails closed for an invalid row or more than the bounded target count', async () => {
    await expect(
      new D1AccountEventInstallationResolver(database([{ installation_id: '../invalid' }])).resolve(
        {
          tenantId: 'tenant-a',
          eventType: 'account.created',
        }
      )
    ).rejects.toThrow('plugin_sync_account_event_installation_invalid');
    await expect(
      new D1AccountEventInstallationResolver(
        database([{ installation_id: 'installation-a', plugin_hook_policies_json: '{bad' }])
      ).resolve({
        tenantId: 'tenant-a',
        eventType: 'account.created',
      })
    ).rejects.toThrow('plugin_sync_account_event_installation_invalid');
    await expect(
      new D1AccountEventInstallationResolver(
        database(
          Array.from({ length: 33 }, (_value, index) => ({
            installation_id: `installation-${index}`,
          }))
        )
      ).resolve({ tenantId: 'tenant-a', eventType: 'account.created' })
    ).rejects.toThrow('plugin_sync_account_event_installation_limit');
  });
});
