// What the identity mapping readiness asks of a resolved mapping: its Destination Profile under the
// owner the release reads it under, an OIDC one, and every imported salt its identifier steps and
// their exception lists may use. The selection and binding read is the shared resolver's, stubbed
// here; tenant-readiness.test.ts runs it for real over the stand-in databases.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';

const resolve = vi.hoisted(() => vi.fn());
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  resolveOidcIdentityMappingBinding: resolve,
}));

const { AWS_TENANT_IDENTITY_MAPPING_UNAVAILABLE, assertIdentityMappingDependenciesReady } =
  await import('./identity-mapping-readiness');

const TENANT = 'default';

function binding(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT,
    fieldMappingVersionId: 'version-1',
    destinationProfileId: 'profile-1',
    destinationProfileIds: ['profile-1'],
    transforms: [
      {
        id: 'sub',
        operation: 'persistent_identifier',
        parameters: { salt: 'imported-a', exceptions: 'list-1' },
      },
    ],
    ...overrides,
  };
}

let profiles: Map<string, { destinationType: string }>;
let secrets: Map<string, string>;
let exceptionSalts: string[];
let clients: Array<{ client_id: string; identity_mapping: unknown }>;
const loadDestinationProfile = vi.fn(async (input: { tenantId: string; profileId: string }) => {
  const profile = profiles.get(`${input.tenantId}/${input.profileId}`);
  return profile
    ? { profileId: input.profileId, profileVersionId: 'v', fields: [], ...profile }
    : null;
});
const getSecret = vi.fn(async (input: { tenantId: string; secretRef: string }) => {
  const value = secrets.get(input.secretRef);
  return value ? { secretRef: input.secretRef, active: { kid: 'k', value, createdAt: 1 } } : null;
});
const env = () =>
  ({
    IDENTITY_MAPPING_READ_PORTS: { loadDestinationProfile },
    KEY_RUNTIME_PORTS: { getSecret },
  }) as unknown as Env;
const coreDb = {
  query: vi.fn(async () => clients),
} as unknown as DatabaseAdapter;
const mappingReaderDb = {
  query: vi.fn(async (_sql: string, params: unknown[]) =>
    params[1] === 'list-1' ? exceptionSalts.map((salt_name) => ({ salt_name })) : []
  ),
} as unknown as DatabaseAdapter;
const check = (environment = env()) =>
  assertIdentityMappingDependenciesReady({
    env: environment,
    tenantId: TENANT,
    coreDb,
    mappingReaderDb,
  });

beforeEach(() => {
  vi.clearAllMocks();
  profiles = new Map([[`${TENANT}/profile-1`, { destinationType: 'oidc' }]]);
  secrets = new Map([
    ['identifier-salt:import:imported-a', 'c2FsdA'],
    ['identifier-salt:import:imported-b', 'c2FsdA'],
  ]);
  exceptionSalts = ['imported-b'];
  clients = [{ client_id: 'app-1', identity_mapping: '{"fieldMappingSetId":"set-1"}' }];
  resolve.mockImplementation(async (input: { clientId?: string }) => ({
    selection: { kind: input.clientId ? 'bound' : 'none' },
    binding: input.clientId ? binding() : null,
  }));
});

describe('the identity mapping readiness', () => {
  it('passes when every dependency of every selected mapping resolves', async () => {
    await expect(check()).resolves.toBeUndefined();
    // The selection with no app, and the one of each app.
    expect(resolve.mock.calls.map(([input]) => (input as { clientId?: string }).clientId)).toEqual([
      undefined,
      'app-1',
    ]);
    expect(loadDestinationProfile).toHaveBeenCalledWith({
      tenantId: TENANT,
      profileId: 'profile-1',
    });
    expect(getSecret.mock.calls.map(([input]) => input.secretRef).sort()).toEqual([
      'identifier-salt:import:imported-a',
      'identifier-salt:import:imported-b',
    ]);
  });

  it.each([
    [
      'the selection cannot be resolved',
      () => resolve.mockRejectedValueOnce(new Error('set_missing')),
    ],
    ['the Destination Profile is missing', () => profiles.clear()],
    [
      'the Destination Profile is not an OIDC one',
      () => profiles.set(`${TENANT}/profile-1`, { destinationType: 'saml' }),
    ],
    ['a salt a step names is missing', () => secrets.delete('identifier-salt:import:imported-a')],
    [
      'a salt an exception list names is missing',
      () => secrets.delete('identifier-salt:import:imported-b'),
    ],
    [
      'the apps cannot be read',
      () => vi.mocked(coreDb.query).mockRejectedValueOnce(new Error('down')),
    ],
    [
      'the exception list cannot be read',
      () => vi.mocked(mappingReaderDb.query).mockRejectedValueOnce(new Error('down')),
    ],
    ['the key state cannot be read', () => getSecret.mockRejectedValueOnce(new Error('kms'))],
  ])('refuses when %s', async (_label, breakIt) => {
    breakIt();
    await expect(check()).rejects.toThrow(AWS_TENANT_IDENTITY_MAPPING_UNAVAILABLE);
  });

  it('reads a platform-owned mapping’s profile under the platform', async () => {
    resolve.mockImplementation(async (input: { clientId?: string }) => ({
      selection: { kind: 'bound' },
      binding: input.clientId ? binding({ tenantId: 'platform', transforms: [] }) : null,
    }));
    profiles.set('platform/profile-1', { destinationType: 'oidc' });
    profiles.delete(`${TENANT}/profile-1`);
    await expect(check()).resolves.toBeUndefined();
    expect(loadDestinationProfile).toHaveBeenCalledWith({
      tenantId: 'platform',
      profileId: 'profile-1',
    });
  });

  it('needs no port for a tenant whose sign-ins select no mapping, but refuses an Env without them', async () => {
    clients = [];
    await expect(check()).resolves.toBeUndefined();
    expect(loadDestinationProfile).not.toHaveBeenCalled();
    await expect(check({} as Env)).rejects.toThrow(AWS_TENANT_IDENTITY_MAPPING_UNAVAILABLE);
  });
});
