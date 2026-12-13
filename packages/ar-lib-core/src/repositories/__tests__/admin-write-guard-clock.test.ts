import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import {
  ADMIN_GUARD_NOW_MS,
  ADMIN_GUARD_POSTGRES_NOW_MS,
  adminGuardNowMs,
} from '../admin/write-guard';

const adapter = (type: string) => ({ getType: () => type }) as unknown as DatabaseAdapter;

describe('adminGuardNowMs', () => {
  it('keeps the D1/SQLite clock byte for byte', () => {
    expect(ADMIN_GUARD_NOW_MS).toBe(
      "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))"
    );
    for (const type of ['d1', 'sqlite', 'mock']) {
      expect(adminGuardNowMs(adapter(type))).toBe(ADMIN_GUARD_NOW_MS);
    }
  });

  it('uses the server clock in whole milliseconds on PostgreSQL, without strftime', () => {
    for (const type of ['postgres', 'hyperdrive']) {
      const sql = adminGuardNowMs(adapter(type));
      expect(sql).toBe(ADMIN_GUARD_POSTGRES_NOW_MS);
      expect(sql).toContain('clock_timestamp()');
      expect(sql).not.toContain('strftime');
    }
  });
});
