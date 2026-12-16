import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../types';

const h = vi.hoisted(() => ({ resolve: vi.fn(), load: vi.fn() }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  resolveTenantMetadataContext: h.resolve,
  ensureDatabaseAdapter: (db: unknown) => db,
  loadPreAuthorizedIssuanceEnabled: h.load,
}));

import { readPreAuthorizedGate, readPreAuthorizedGateFor } from '../pre-authorized-gate';
import { acceptedKeyStorageLevels } from '../credential-configurations';

const env = {} as Env;

beforeEach(() => {
  h.resolve.mockReset().mockResolvedValue({ coreDb: 'metadata-db' });
  h.load.mockReset().mockResolvedValue(true);
});

describe('pre-authorized gate', () => {
  it('reads the switch from the tenant metadata database', async () => {
    expect(await readPreAuthorizedGate(env, 't1')).toBe('enabled');
    expect(h.resolve).toHaveBeenCalledWith(env, 't1');
    expect(h.load).toHaveBeenCalledWith('metadata-db', 't1');
    h.load.mockResolvedValue(false);
    expect(await readPreAuthorizedGate(env, 't1')).toBe('disabled');
  });

  it('is unavailable when the setting or its database cannot be read', async () => {
    h.load.mockRejectedValue(new Error('invalid'));
    expect(await readPreAuthorizedGate(env, 't1')).toBe('unavailable');
    h.resolve.mockRejectedValue(new Error('no route'));
    expect(await readPreAuthorizedGate(env, 't1')).toBe('unavailable');
  });

  it('adds the HAIP-only rule per configuration', async () => {
    expect(await readPreAuthorizedGateFor(env, 't1', 'AuthrimAgeVerification')).toBe('enabled');
    expect(await readPreAuthorizedGateFor(env, 't1', 'AuthrimIdentityCredential')).toBe('disabled');
    expect(await readPreAuthorizedGateFor(env, 't1', 'AuthrimAdminCredential')).toBe('disabled');
    h.load.mockResolvedValue(false);
    expect(await readPreAuthorizedGateFor(env, 't1', 'AuthrimAgeVerification')).toBe('disabled');
  });
});

describe('acceptedKeyStorageLevels', () => {
  it('lists every level at or above the minimum, strongest first', () => {
    expect(acceptedKeyStorageLevels('iso_18045_high')).toEqual(['iso_18045_high']);
    expect(acceptedKeyStorageLevels('iso_18045_moderate')).toEqual([
      'iso_18045_high',
      'iso_18045_moderate',
    ]);
    expect(acceptedKeyStorageLevels('iso_18045_basic')).toEqual([
      'iso_18045_high',
      'iso_18045_moderate',
      'iso_18045_enhanced-basic',
      'iso_18045_basic',
    ]);
  });
});
