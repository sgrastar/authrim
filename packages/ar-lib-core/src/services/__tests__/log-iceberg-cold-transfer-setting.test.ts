import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolve = vi.hoisted(() => vi.fn());
vi.mock('../effective-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../effective-settings')>()),
  resolvePlatformSettingsWithSources: resolve,
}));

import { archiveColdTransferSetting } from '../log-iceberg-cold-read';
import { LOG_STORAGE_DEFAULTS, LOG_STORAGE_SETTINGS_META } from '../../types/settings/log-storage';

const KEY = 'log-storage.archive_cold_transfer';
const answer = (value: unknown, source: string) =>
  resolve.mockResolvedValue({ values: { [KEY]: value }, sources: { [KEY]: source }, locked: [] });

describe('archive_cold_transfer setting', () => {
  beforeEach(() => resolve.mockReset());

  it('is declared like the cold read setting: off by default, env AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER', () => {
    expect(LOG_STORAGE_DEFAULTS[KEY]).toBe('off');
    expect(LOG_STORAGE_SETTINGS_META[KEY]).toMatchObject({
      type: 'enum',
      enum: ['off', 'on'],
      default: 'off',
      envKey: 'AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER',
    });
  });

  it('reports the resolved value and where it came from', async () => {
    answer('on', 'kv');
    expect(await archiveColdTransferSetting({})).toEqual({ selected: 'on', source: 'kv' });
    answer('on', 'env');
    expect(await archiveColdTransferSetting({})).toEqual({ selected: 'on', source: 'env' });
    answer('off', 'default');
    expect(await archiveColdTransferSetting({})).toEqual({ selected: 'off', source: 'default' });
  });

  it('turns on only for exactly "on"', async () => {
    for (const value of ['ON', 'true', '1', '', undefined, null, 1]) {
      answer(value, 'kv');
      expect((await archiveColdTransferSetting({})).selected).toBe('off');
    }
  });

  it('asks for a fresh read only when told to', async () => {
    answer('off', 'default');
    await archiveColdTransferSetting({});
    expect(resolve).toHaveBeenLastCalledWith({}, 'log-storage', {});
    await archiveColdTransferSetting({}, { fresh: true });
    expect(resolve).toHaveBeenLastCalledWith({}, 'log-storage', { fresh: true });
  });

  it('keeps the environment variable when the settings read fails', async () => {
    // A malformed answer makes the read fail the same way an unreachable KV does.
    resolve.mockResolvedValue(undefined);
    expect(await archiveColdTransferSetting({ AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'on' })).toEqual({
      selected: 'on',
      source: 'env',
    });
    expect(await archiveColdTransferSetting({})).toEqual({ selected: 'off', source: 'default' });
    expect(
      await archiveColdTransferSetting({ AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'surprise' })
    ).toEqual({ selected: 'off', source: 'default' });
  });
});
