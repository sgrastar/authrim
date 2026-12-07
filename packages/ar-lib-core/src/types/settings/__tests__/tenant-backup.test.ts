/**
 * The tenant-backup category: the snapshot window of a backup export. Settable by the platform
 * only, as one of three windows, from KV, then the environment, then 5 s.
 */
import { describe, expect, it } from 'vitest';
import { resolvePlatformSettingsWithSources } from '../../../services/effective-settings';
import {
  TENANT_BACKUP_INTERMEDIATE_BOUNDARY_DEADLINE_MS,
  TENANT_BACKUP_LONG_BOUNDARY_DEADLINE_MS,
  TENANT_BACKUP_BOUNDARY_DEADLINE_MS,
  TENANT_BACKUP_SELECTABLE_BOUNDARY_DEADLINES_MS,
} from '../../../services/tenant-portability/mutation-admission';
import { createSettingsManager } from '../../../utils/settings-manager';
import {
  ALL_CATEGORY_META,
  CATEGORY_SCOPE_CONFIG,
  getCategoriesForScope,
  isCategoryAvailableAtScope,
} from '../catalog';
import {
  TENANT_BACKUP_BOUNDARY_DEADLINE_KEY,
  TENANT_BACKUP_CATEGORY_META,
  TENANT_BACKUP_DEFAULTS,
  TENANT_BACKUP_SETTINGS_META,
  tenantBackupBoundaryDeadlineMs,
} from '../tenant-backup';

function kv(documents: Record<string, unknown>): KVNamespace {
  return {
    get: async (key: string) => (key in documents ? JSON.stringify(documents[key]) : null),
  } as unknown as KVNamespace;
}

describe('the tenant-backup category', () => {
  it('is registered, and is the platform’s alone', () => {
    expect(ALL_CATEGORY_META['tenant-backup']).toBe(TENANT_BACKUP_CATEGORY_META);
    expect(CATEGORY_SCOPE_CONFIG['tenant-backup'].allowedScopes).toEqual(['platform']);
    expect(isCategoryAvailableAtScope('tenant-backup', 'tenant')).toBe(false);
    expect(isCategoryAvailableAtScope('tenant-backup', 'client')).toBe(false);
    expect(getCategoriesForScope('platform')).toContain('tenant-backup');
  });

  it('holds the window, 5 s by default, with its environment variable', () => {
    expect(TENANT_BACKUP_DEFAULTS).toEqual({ [TENANT_BACKUP_BOUNDARY_DEADLINE_KEY]: '5s' });
    expect(TENANT_BACKUP_SETTINGS_META[TENANT_BACKUP_BOUNDARY_DEADLINE_KEY]).toMatchObject({
      type: 'enum',
      default: '5s',
      envKey: 'TENANT_BACKUP_BOUNDARY_DEADLINE',
      enum: ['5s', '15s', '60s'],
      scopes: ['platform'],
    });
  });

  it('takes one of the three windows, and nothing else', () => {
    const manager = createSettingsManager({ env: {}, kv: null });
    manager.registerCategory(TENANT_BACKUP_CATEGORY_META);
    for (const value of ['5s', '15s', '60s'])
      expect(
        manager.validate('tenant-backup', { [TENANT_BACKUP_BOUNDARY_DEADLINE_KEY]: value }).valid
      ).toBe(true);
    for (const value of ['2s', '10s', '15', 15_000, null, true])
      expect(
        manager.validate('tenant-backup', { [TENANT_BACKUP_BOUNDARY_DEADLINE_KEY]: value }).valid,
        String(value)
      ).toBe(false);
  });

  it('is read from KV first, then the environment, then the default', async () => {
    const read = (documents: Record<string, unknown>, env: Record<string, string> = {}) =>
      resolvePlatformSettingsWithSources({ SETTINGS: kv(documents), ...env }, 'tenant-backup', {
        fresh: true,
      });
    expect((await read({})).values[TENANT_BACKUP_BOUNDARY_DEADLINE_KEY]).toBe('5s');
    expect(
      (await read({}, { TENANT_BACKUP_BOUNDARY_DEADLINE: '15s' })).values[
        TENANT_BACKUP_BOUNDARY_DEADLINE_KEY
      ]
    ).toBe('15s');
    const saved = await read(
      { 'settings:platform:tenant-backup': { [TENANT_BACKUP_BOUNDARY_DEADLINE_KEY]: '60s' } },
      { TENANT_BACKUP_BOUNDARY_DEADLINE: '15s' }
    );
    expect(saved.values[TENANT_BACKUP_BOUNDARY_DEADLINE_KEY]).toBe('60s');
    expect(saved.sources[TENANT_BACKUP_BOUNDARY_DEADLINE_KEY]).toBe('kv');
    // An environment value that is not a choice is not taken.
    expect(
      (await read({}, { TENANT_BACKUP_BOUNDARY_DEADLINE: '30s' })).values[
        TENANT_BACKUP_BOUNDARY_DEADLINE_KEY
      ]
    ).toBe('5s');
  });

  it('reads as one of the windows Control accepts, and as 5 s for anything else', () => {
    expect(tenantBackupBoundaryDeadlineMs('5s')).toBe(TENANT_BACKUP_BOUNDARY_DEADLINE_MS);
    expect(tenantBackupBoundaryDeadlineMs('15s')).toBe(
      TENANT_BACKUP_INTERMEDIATE_BOUNDARY_DEADLINE_MS
    );
    expect(tenantBackupBoundaryDeadlineMs('60s')).toBe(TENANT_BACKUP_LONG_BOUNDARY_DEADLINE_MS);
    for (const value of [undefined, null, '', '2s', 15_000, 'toString', '__proto__'])
      expect(tenantBackupBoundaryDeadlineMs(value), String(value)).toBe(5_000);
    for (const choice of ['5s', '15s', '60s'])
      expect(TENANT_BACKUP_SELECTABLE_BOUNDARY_DEADLINES_MS).toContain(
        tenantBackupBoundaryDeadlineMs(choice)
      );
  });
});
