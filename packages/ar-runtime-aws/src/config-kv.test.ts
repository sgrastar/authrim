import { describe, expect, it, vi } from 'vitest';
import { CONFIG_KV_CACHE_TTL_MS, createConfigKv } from './config-kv';
import type { ConfigKvBinding, TenantConfigSnapshot } from './config-kv';

const P_KEY = 'settings:tenant:t1:email-settings';
const T_KEY = 'step_up:pending:t1:abc';
const C_KEY = 'v1:key-version:t1';

function setup(
  over: {
    binding?: ConfigKvBinding;
    platformTenantId?: string;
    snapshots?: Record<string, TenantConfigSnapshot>;
    maxCachedTenants?: number;
  } = {}
) {
  let nowMs = 1_000;
  const loadTenantConfig = vi.fn(async (tenantId: string) => {
    return over.snapshots?.[tenantId] ?? { revision: 'r1', values: new Map<string, string>() };
  });
  const transient = {
    putKey: vi.fn(async () => undefined),
    getKey: vi.fn(async () => 'transient-value'),
    deleteKey: vi.fn(async () => true),
  };
  const kv = createConfigKv({
    binding: over.binding ?? 'AUTHRIM_CONFIG',
    loadTenantConfig,
    transient,
    platformTenantId: over.platformTenantId,
    maxCachedTenants: over.maxCachedTenants,
    now: () => nowMs,
  });
  return {
    kv,
    loadTenantConfig,
    transient,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

const snap = (revision: string, entries: Record<string, string>): TenantConfigSnapshot => ({
  revision,
  values: new Map(Object.entries(entries)),
});

describe('createConfigKv class P', () => {
  it('reads only the requested tenant and supports every get form', async () => {
    const { kv, loadTenantConfig } = setup({
      binding: 'SETTINGS',
      snapshots: { t1: snap('r1', { [P_KEY]: '{"a":1}' }) },
    });
    expect(await kv.get(P_KEY)).toBe('{"a":1}');
    expect(await kv.get(P_KEY, 'text')).toBe('{"a":1}');
    expect(await kv.get(P_KEY, 'json')).toEqual({ a: 1 });
    expect(await kv.get(P_KEY, { type: 'json' })).toEqual({ a: 1 });
    expect(await kv.get(P_KEY, { type: 'text' })).toBe('{"a":1}');
    expect(await kv.get('settings:tenant:t1:agent-access')).toBeNull();
    expect(loadTenantConfig).toHaveBeenCalledTimes(1);
    expect(loadTenantConfig).toHaveBeenCalledWith('t1');
  });

  it('reloads after the cache ttl and picks up a new revision', async () => {
    const snapshots: Record<string, TenantConfigSnapshot> = {
      t1: snap('r1', { [P_KEY]: 'old' }),
    };
    const { kv, loadTenantConfig, advance } = setup({ binding: 'SETTINGS', snapshots });
    expect(await kv.get(P_KEY)).toBe('old');
    snapshots.t1 = snap('r2', { [P_KEY]: 'new' });
    advance(CONFIG_KV_CACHE_TTL_MS - 1);
    expect(await kv.get(P_KEY)).toBe('old');
    advance(1);
    expect(await kv.get(P_KEY)).toBe('new');
    expect(loadTenantConfig).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight load and keeps tenants separate', async () => {
    const { kv, loadTenantConfig } = setup({
      binding: 'SETTINGS',
      snapshots: {
        t1: snap('r1', { [P_KEY]: 'one' }),
        t2: snap('r1', { 'settings:tenant:t2:email-settings': 'two' }),
      },
    });
    const [a, b, c] = await Promise.all([
      kv.get(P_KEY),
      kv.get(P_KEY),
      kv.get('settings:tenant:t2:email-settings'),
    ]);
    expect([a, b, c]).toEqual(['one', 'one', 'two']);
    expect(loadTenantConfig).toHaveBeenCalledTimes(2);
  });

  it('evicts the oldest tenant past the cache bound', async () => {
    const { kv, loadTenantConfig } = setup({ binding: 'SETTINGS', maxCachedTenants: 1 });
    await kv.get('settings:tenant:t1:email-settings');
    await kv.get('settings:tenant:t2:email-settings');
    await kv.get('settings:tenant:t1:email-settings');
    expect(loadTenantConfig).toHaveBeenCalledTimes(3);
  });

  it('rejects put and delete', async () => {
    const { kv, transient } = setup({ binding: 'SETTINGS' });
    await expect(kv.put(P_KEY, 'x')).rejects.toThrow(/persistent/);
    await expect(kv.put(P_KEY, 'x', { expirationTtl: 60 })).rejects.toThrow(/persistent/);
    await expect(kv.delete(P_KEY)).rejects.toThrow(/persistent/);
    expect(transient.putKey).not.toHaveBeenCalled();
  });

  it('refuses a tenant-less P key without a platform tenant, and uses one when given', async () => {
    await expect(setup({ binding: 'SETTINGS' }).kv.get('settings:logout')).rejects.toThrow(
      /no tenant/
    );
    const { kv, loadTenantConfig } = setup({
      binding: 'SETTINGS',
      platformTenantId: 'platform',
      snapshots: { platform: snap('r1', { 'settings:logout': '{}' }) },
    });
    expect(await kv.get('settings:logout', 'json')).toEqual({});
    expect(loadTenantConfig).toHaveBeenCalledWith('platform');
  });

  it('propagates invalid JSON for the json form', async () => {
    const { kv } = setup({
      binding: 'SETTINGS',
      snapshots: { t1: snap('r1', { [P_KEY]: 'not json' }) },
    });
    await expect(kv.get(P_KEY, 'json')).rejects.toThrow();
  });
});

describe('createConfigKv class T', () => {
  it('delegates to the transient store with the key tenant', async () => {
    const { kv, transient } = setup();
    expect(await kv.get(T_KEY)).toBe('transient-value');
    expect(await kv.get(T_KEY, 'json').catch(() => 'bad-json')).toBe('bad-json');
    await kv.put(T_KEY, 'v', { expirationTtl: 30 });
    await kv.delete(T_KEY);
    expect(transient.getKey).toHaveBeenCalledWith({ tenantId: 't1', key: T_KEY });
    expect(transient.putKey).toHaveBeenCalledWith({
      tenantId: 't1',
      key: T_KEY,
      value: 'v',
      ttlMs: 30_000,
    });
    expect(transient.deleteKey).toHaveBeenCalledWith({ tenantId: 't1', key: T_KEY });
  });

  it('keeps the key tenant when another segment holds a newline', async () => {
    const { kv, transient } = setup({ platformTenantId: 'platform' });
    const key = 'step_up:pending:t1:a\nb';
    await kv.get(key);
    await kv.put(key, 'v', { expirationTtl: 30 });
    await kv.delete(key);
    expect(transient.getKey).toHaveBeenCalledWith({ tenantId: 't1', key });
    expect(transient.putKey).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1' }));
    expect(transient.deleteKey).toHaveBeenCalledWith({ tenantId: 't1', key });
  });

  it('requires a positive finite ttl on put', async () => {
    const { kv, transient } = setup();
    await expect(kv.put(T_KEY, 'v')).rejects.toThrow(/expirationTtl/);
    await expect(kv.put(T_KEY, 'v', { expirationTtl: 0 })).rejects.toThrow(/expirationTtl/);
    await expect(kv.put(T_KEY, 'v', { expirationTtl: 1.5 })).rejects.toThrow(/expirationTtl/);
    expect(transient.putKey).not.toHaveBeenCalled();
  });
});

describe('createConfigKv class C, J, S and unknown', () => {
  it('never stores cache keys', async () => {
    const { kv, loadTenantConfig, transient } = setup();
    expect(await kv.get(C_KEY)).toBeNull();
    await kv.put(C_KEY, 'v');
    await kv.delete(C_KEY);
    expect(loadTenantConfig).not.toHaveBeenCalled();
    expect(transient.putKey).not.toHaveBeenCalled();
    expect(transient.deleteKey).not.toHaveBeenCalled();
  });

  it('refuses job, setup and unknown keys', async () => {
    const { kv } = setup();
    await expect(kv.get('jobs:anything')).rejects.toThrow(/not served/);
    await expect(kv.put('setup:anything', 'v', { expirationTtl: 5 })).rejects.toThrow(/not served/);
    await expect(kv.get('totally:unknown:key')).rejects.toThrow(/key table/);
    await expect(kv.delete('totally:unknown:key')).rejects.toThrow(/key table/);
  });

  it('refuses to list keys', async () => {
    const { kv, loadTenantConfig } = setup({ platformTenantId: 'platform' });
    await expect(kv.list({ prefix: 'settings:tenant:' })).rejects.toThrow(/listing/);
    expect(loadTenantConfig).not.toHaveBeenCalled();
  });

  it('types the json form with the caller type', async () => {
    const { kv } = setup({
      binding: 'SETTINGS',
      snapshots: { t1: snap('r1', { [P_KEY]: '{"a":1}' }) },
    });
    const value = await kv.get<{ a: number }>(P_KEY, { type: 'json' });
    expect(value?.a).toBe(1);
  });

  it('refuses a key found under the wrong binding', async () => {
    await expect(
      setup({ binding: 'AUTHRIM_CONFIG' }).kv.get('settings:tenant:t1:saml')
    ).rejects.toThrow(/key table/);
  });
});
