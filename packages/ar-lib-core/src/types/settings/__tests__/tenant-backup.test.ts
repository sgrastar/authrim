/**
 * The tenant-backup category: the snapshot window of a backup export and its notice to
 * background work. Settable by the platform only, from KV, then the environment, then the default.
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
  TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY,
  TENANT_BACKUP_EXPORT_NOTICE_MAX_WAITS_MS,
  TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY,
  TENANT_BACKUP_EXPORT_NOTICE_TTLS_MS,
  TENANT_BACKUP_SETTINGS_META,
  tenantBackupBoundaryDeadlineMs,
  tenantBackupExportNoticeMaxWaitMs,
  tenantBackupExportNoticeTtlMs,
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
    expect(TENANT_BACKUP_DEFAULTS).toEqual({
      [TENANT_BACKUP_BOUNDARY_DEADLINE_KEY]: '5s',
      [TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY]: '2m',
      [TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY]: '2m',
    });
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

describe('the export notice settings', () => {
  it('hold the notice lifetime and the drain wait, 2 minutes each, with their variables', () => {
    expect(TENANT_BACKUP_SETTINGS_META[TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY]).toMatchObject({
      type: 'enum',
      default: '2m',
      envKey: 'TENANT_BACKUP_EXPORT_NOTICE_TTL',
      enum: ['off', '1m', '2m', '5m', '10m'],
      scopes: ['platform'],
    });
    expect(TENANT_BACKUP_SETTINGS_META[TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY]).toMatchObject({
      type: 'enum',
      default: '2m',
      envKey: 'TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT',
      enum: ['30s', '1m', '2m', '5m'],
      scopes: ['platform'],
    });
  });

  it('take only their choices', () => {
    const manager = createSettingsManager({ env: {}, kv: null });
    manager.registerCategory(TENANT_BACKUP_CATEGORY_META);
    for (const value of ['off', '1m', '2m', '5m', '10m'])
      expect(
        manager.validate('tenant-backup', { [TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY]: value }).valid
      ).toBe(true);
    for (const value of ['30s', '0', 120_000, null, false])
      expect(
        manager.validate('tenant-backup', { [TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY]: value }).valid,
        String(value)
      ).toBe(false);
    for (const value of ['30s', '1m', '2m', '5m'])
      expect(
        manager.validate('tenant-backup', { [TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY]: value })
          .valid
      ).toBe(true);
    for (const value of ['off', '10m', 60_000])
      expect(
        manager.validate('tenant-backup', { [TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY]: value })
          .valid,
        String(value)
      ).toBe(false);
  });

  it('are read from KV first, then the environment, then the default', async () => {
    const read = (documents: Record<string, unknown>, env: Record<string, string> = {}) =>
      resolvePlatformSettingsWithSources({ SETTINGS: kv(documents), ...env }, 'tenant-backup', {
        fresh: true,
      });
    const defaults = await read({});
    expect(defaults.values[TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY]).toBe('2m');
    expect(defaults.values[TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY]).toBe('2m');
    const env = {
      TENANT_BACKUP_EXPORT_NOTICE_TTL: '5m',
      TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT: '30s',
    };
    const fromEnv = await read({}, env);
    expect(fromEnv.values[TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY]).toBe('5m');
    expect(fromEnv.values[TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY]).toBe('30s');
    const saved = await read(
      {
        'settings:platform:tenant-backup': {
          [TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY]: 'off',
          [TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY]: '5m',
        },
      },
      env
    );
    expect(saved.values[TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY]).toBe('off');
    expect(saved.values[TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY]).toBe('5m');
    expect(saved.sources[TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY]).toBe('kv');
  });

  it('read as values Control accepts, off as no notice, and anything else as the default', () => {
    expect(tenantBackupExportNoticeTtlMs('off')).toBeNull();
    expect(tenantBackupExportNoticeTtlMs('1m')).toBe(60_000);
    expect(tenantBackupExportNoticeTtlMs('10m')).toBe(600_000);
    for (const value of [undefined, null, '', '3m', 120_000, 'toString', '__proto__'])
      expect(tenantBackupExportNoticeTtlMs(value), String(value)).toBe(120_000);
    expect(tenantBackupExportNoticeMaxWaitMs('30s')).toBe(30_000);
    expect(tenantBackupExportNoticeMaxWaitMs('5m')).toBe(300_000);
    for (const value of [undefined, 'off', '10m', 'constructor'])
      expect(tenantBackupExportNoticeMaxWaitMs(value), String(value)).toBe(120_000);
    for (const choice of ['1m', '2m', '5m', '10m'])
      expect(TENANT_BACKUP_EXPORT_NOTICE_TTLS_MS).toContain(tenantBackupExportNoticeTtlMs(choice));
    for (const choice of ['30s', '1m', '2m', '5m'])
      expect(TENANT_BACKUP_EXPORT_NOTICE_MAX_WAITS_MS).toContain(
        tenantBackupExportNoticeMaxWaitMs(choice)
      );
  });
});
