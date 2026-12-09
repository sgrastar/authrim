import { describe, expect, it } from 'vitest';
import {
  classifyRuntimeKvKey,
  RUNTIME_KV_KEY_ROWS,
  runtimeKvKeyTenantId,
} from '../runtime-kv-key-classes';

function rowOf(binding: string, key: string) {
  const classified = classifyRuntimeKvKey(binding, key);
  if (classified.kind !== 'known') throw new Error(`unclassified test key: ${key}`);
  return classified.row;
}

describe('runtimeKvKeyTenantId', () => {
  it('returns the tenant segment of a classified key', () => {
    const key = 'settings:tenant:t1:email-settings';
    expect(runtimeKvKeyTenantId(rowOf('SETTINGS', key), key)).toBe('t1');
  });

  it('agrees with classification when another segment holds a newline', () => {
    const key = 'step_up:pending:t1:a\nb';
    expect(runtimeKvKeyTenantId(rowOf('AUTHRIM_CONFIG', key), key)).toBe('t1');
  });

  it('returns null for a row without a tenant segment', () => {
    const key = 'settings:logout';
    expect(runtimeKvKeyTenantId(rowOf('SETTINGS', key), key)).toBeNull();
  });

  it('throws for a tenant-less row given a key of another row', () => {
    const row = rowOf('SETTINGS', 'settings:logout');
    expect(() => runtimeKvKeyTenantId(row, 'step_up:pending:t1:abc')).toThrow(/does not match/);
  });

  it('throws when the key does not match the row', () => {
    const row = RUNTIME_KV_KEY_ROWS.find((entry) => entry.pattern.includes('{t}'));
    if (!row) throw new Error('no tenant row in the table');
    expect(() => runtimeKvKeyTenantId(row, 'not a key of that row')).toThrow(/does not match/);
  });
});
