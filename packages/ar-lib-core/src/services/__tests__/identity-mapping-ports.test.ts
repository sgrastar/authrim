// The identity mapping services where the runtime has no DB_ADMIN and reads through ports: the
// ports are used in its place, and they answer as the DB_ADMIN readers answer for the same rows
// (the real Admin schema on SQLite stands behind both here). DB_ADMIN is never touched then.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import type { Env } from '../../types/env';
import type { IdentityMappingReadPorts } from '../../types/identity-mapping-ports';
import type { KeyRuntimePorts } from '../../types/key-runtime-ports';
import {
  createIdentifierExceptionReader,
  createIdentifierSourceReader,
  createStoredIdentifierLookup,
} from '../mapped-identifiers';
import { loadDestinationProfileConsentDescriptor } from '../destination-profile-consent';
import {
  DisclosedServerClaimsUnavailableError,
  resolveDisclosedServerClaims,
} from '../disclosed-server-claims';
import { scheduleIdentityMappingFailure } from '../identity-mapping-failures';
import { PLATFORM_MAPPING_TENANT_ID } from '../identity-mapping-owner';
import { resolveOidcIdentityMappingBinding } from '../identity-mapping-resolution';
import {
  IdentityMappingResolutionError,
  loadMappingBindingBySetId,
} from '../identity-mapping-set-binding';
import { readTenantImportedIdentifierSalt } from '../identifier-salt-refs';
import { tenantMappingHashPreparer } from '../mapping-hash';
import { resolveNamedProfile } from '../platform-profiles';
import {
  openAdminDatabase,
  seedDestinationProfile,
  seedMapping,
  sqliteAdapter,
} from './identity-mapping-sqlite-fixture';

const KEY = 'identity_mapping.oidc_default_set_id';

function settings(documents: Record<string, unknown>): KVNamespace {
  return {
    get: async (key: string) => (key in documents ? JSON.stringify(documents[key]) : null),
  } as unknown as KVNamespace;
}

/** DB_ADMIN that fails the test if anything reaches it. */
const forbiddenAdmin = new Proxy(
  {},
  {
    get() {
      throw new Error('DB_ADMIN must not be read');
    },
  }
) as never;

/** Ports over an Admin database adapter, through the readers DB_ADMIN is read with. */
function portsOver(adapter: DatabaseAdapter): IdentityMappingReadPorts {
  return {
    loadBinding: (input) =>
      loadMappingBindingBySetId({ adapter, ...input, protocol: 'oidc', role: 'op' }),
    loadDestinationProfile: ({ tenantId, profileId }) =>
      loadDestinationProfileConsentDescriptor(adapter, tenantId, profileId),
    lookupStoredIdentifier: ({ tenantId, store, audience, accountId }) =>
      createStoredIdentifierLookup(adapter, tenantId)(store, audience, accountId),
    lookupSourceValue: ({ tenantId, source, accountId }) =>
      createIdentifierSourceReader(adapter, tenantId)(source, accountId),
    lookupException: ({ tenantId, list, accountId, audience }) =>
      createIdentifierExceptionReader(adapter, tenantId)(list, accountId, audience),
  };
}

let admin: DatabaseAdapter;

beforeEach(() => {
  const db = openAdminDatabase();
  seedMapping(db, { owner: 'tenant-a', id: 'own' });
  seedDestinationProfile(db, { owner: 'tenant-a', id: 'profile-own' });
  seedMapping(db, { owner: PLATFORM_MAPPING_TENANT_ID, id: 'plat' });
  seedDestinationProfile(db, { owner: PLATFORM_MAPPING_TENANT_ID, id: 'profile-plat' });
  admin = sqliteAdapter(db);
});

describe('resolveOidcIdentityMappingBinding through IDENTITY_MAPPING_READ_PORTS', () => {
  it.each([
    ['the tenant default', { 'settings:tenant:tenant-a:identity-mapping': { [KEY]: 'set-own' } }],
    ['the platform default', { 'settings:platform:identity-mapping': { [KEY]: 'set-plat' } }],
  ])('reads %s as DB_ADMIN would, without DB_ADMIN', async (_name, documents) => {
    const viaAdmin = await resolveOidcIdentityMappingBinding({
      env: { SETTINGS: settings(documents) },
      tenantId: 'tenant-a',
      clientId: 'client-a',
      clientSelector: null,
      adminAdapter: admin,
    });
    const viaPorts = await resolveOidcIdentityMappingBinding({
      env: {
        SETTINGS: settings(documents),
        DB_ADMIN: forbiddenAdmin,
        IDENTITY_MAPPING_READ_PORTS: portsOver(admin),
      },
      tenantId: 'tenant-a',
      clientId: 'client-a',
      clientSelector: null,
    });
    expect(viaPorts).toEqual(viaAdmin);
    expect(viaPorts.binding).not.toBeNull();
  });

  it('keeps the resolution errors of the port, and takes any other failure as unavailable', async () => {
    const env = (ports: IdentityMappingReadPorts) => ({
      SETTINGS: settings({ 'settings:tenant:tenant-a:identity-mapping': { [KEY]: 'set-gone' } }),
      IDENTITY_MAPPING_READ_PORTS: ports,
    });
    const missing = await resolveOidcIdentityMappingBinding({
      env: env(portsOver(admin)),
      tenantId: 'tenant-a',
      clientSelector: null,
    }).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(IdentityMappingResolutionError);
    expect(missing).toMatchObject({ code: 'set_missing', tier: 'tenant_default' });

    const failing = {
      ...portsOver(admin),
      loadBinding: vi.fn(async () => {
        throw new Error('connection reset by peer');
      }),
    };
    const unavailable = await resolveOidcIdentityMappingBinding({
      env: env(failing),
      tenantId: 'tenant-a',
      clientSelector: null,
    }).catch((error: unknown) => error);
    expect(unavailable).toMatchObject({
      code: 'admin_database_unavailable',
      setId: 'set-gone',
      reasonCode: 'database_unavailable',
    });
  });

  it('reads no port for a selection of none', async () => {
    const loadBinding = vi.fn();
    const result = await resolveOidcIdentityMappingBinding({
      env: {
        SETTINGS: settings({}),
        IDENTITY_MAPPING_READ_PORTS: { ...portsOver(admin), loadBinding },
      },
      tenantId: 'tenant-a',
      clientSelector: null,
    });
    expect(result.binding).toBeNull();
    expect(loadBinding).not.toHaveBeenCalled();
  });

  it('prefers an adapter handed in by the caller over the port', async () => {
    const loadBinding = vi.fn();
    await resolveOidcIdentityMappingBinding({
      env: {
        SETTINGS: settings({ 'settings:tenant:tenant-a:identity-mapping': { [KEY]: 'set-own' } }),
        IDENTITY_MAPPING_READ_PORTS: { ...portsOver(admin), loadBinding },
      },
      tenantId: 'tenant-a',
      clientSelector: null,
      adminAdapter: admin,
    });
    expect(loadBinding).not.toHaveBeenCalled();
  });
});

describe('resolveDisclosedServerClaims through ports', () => {
  const base = {
    tenantId: 'tenant-a',
    clientId: 'client-a',
    surface: 'userinfo' as const,
    claims: { authrim_roles: ['member'] },
  };
  const documents = { 'settings:tenant:tenant-a:identity-mapping': { [KEY]: 'set-own' } };

  it('reads the profile through the port, never DB_ADMIN', async () => {
    const ports = portsOver(admin);
    const loadDestinationProfile = vi.fn(ports.loadDestinationProfile);
    await resolveDisclosedServerClaims({
      ...base,
      env: {
        SETTINGS: settings(documents),
        DB_ADMIN: forbiddenAdmin,
        IDENTITY_MAPPING_READ_PORTS: { ...ports, loadDestinationProfile },
      } as unknown as Env,
    });
    expect(loadDestinationProfile).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      profileId: 'profile-own',
    });
  });

  it('throws when the mapping or its profile cannot be read, instead of disclosing none', async () => {
    const failingBinding = {
      ...portsOver(admin),
      loadBinding: async () => {
        throw new Error('timeout');
      },
    };
    await expect(
      resolveDisclosedServerClaims({
        ...base,
        env: {
          SETTINGS: settings(documents),
          IDENTITY_MAPPING_READ_PORTS: failingBinding,
        } as unknown as Env,
      })
    ).rejects.toBeInstanceOf(DisclosedServerClaimsUnavailableError);
    const failingProfile = {
      ...portsOver(admin),
      loadDestinationProfile: async () => {
        throw new Error('timeout');
      },
    };
    await expect(
      resolveDisclosedServerClaims({
        ...base,
        env: {
          SETTINGS: settings(documents),
          IDENTITY_MAPPING_READ_PORTS: failingProfile,
        } as unknown as Env,
      })
    ).rejects.toBeInstanceOf(DisclosedServerClaimsUnavailableError);
  });

  it('throws on a port runtime without the mapping port when a set is chosen', async () => {
    await expect(
      resolveDisclosedServerClaims({
        ...base,
        env: {
          SETTINGS: settings(documents),
          KEY_RUNTIME_PORTS: {} as KeyRuntimePorts,
        } as unknown as Env,
      })
    ).rejects.toBeInstanceOf(DisclosedServerClaimsUnavailableError);
  });

  it('still discloses none for a mapping that is set but unusable', async () => {
    const result = await resolveDisclosedServerClaims({
      ...base,
      env: {
        SETTINGS: settings({ 'settings:tenant:tenant-a:identity-mapping': { [KEY]: 'set-gone' } }),
        IDENTITY_MAPPING_READ_PORTS: portsOver(admin),
      } as unknown as Env,
    });
    expect(result).toEqual({});
  });

  it('keeps disclosing none for an unreadable mapping without ports', async () => {
    const result = await resolveDisclosedServerClaims({
      ...base,
      env: { SETTINGS: settings(documents) } as unknown as Env,
    });
    expect(result).toEqual({});
  });
});

describe('scheduleIdentityMappingFailure through the write port', () => {
  it('counts the failure through the port, never DB_ADMIN', async () => {
    const recordFailure = vi.fn(async () => undefined);
    const work: Promise<unknown>[] = [];
    scheduleIdentityMappingFailure({
      env: {
        DB_ADMIN: forbiddenAdmin,
        IDENTITY_MAPPING_REVIEW_WRITE_PORTS: { recordFailure },
      },
      tenantId: 'tenant-a',
      clientId: 'client-a',
      failure: { code: 'set_missing', tier: 'client', setId: 'set-1' },
      waitUntil: (promise) => work.push(promise),
    });
    await Promise.all(work);
    expect(recordFailure).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      clientId: 'client-a',
      code: 'set_missing',
      tier: 'client',
      setId: 'set-1',
      now: expect.any(Number) as number,
    });
  });

  it('never lets a failed write reach the response', async () => {
    const work: Promise<unknown>[] = [];
    scheduleIdentityMappingFailure({
      env: {
        IDENTITY_MAPPING_REVIEW_WRITE_PORTS: {
          recordFailure: async () => {
            throw new Error('write failed');
          },
        },
      },
      tenantId: 'tenant-a',
      clientId: 'client-a',
      failure: { code: 'set_missing' },
      waitUntil: (promise) => work.push(promise),
    });
    await expect(Promise.all(work)).resolves.toBeDefined();
  });
});

describe('resolveNamedProfile through NAMED_PROFILE_READ_PORTS', () => {
  it('reads a tenant profile through the port, never DB_ADMIN', async () => {
    const findTenantProfile = vi.fn(async () => ({ values: { mfa: 'required' } }));
    const result = await resolveNamedProfile(
      {
        DB_ADMIN: forbiddenAdmin,
        NAMED_PROFILE_READ_PORTS: {
          findTenantProfile,
          findPlatformProfile: vi.fn(),
          findTenantOverride: vi.fn(),
        },
      } as unknown as Env,
      'tenant-a',
      'method',
      'amp_own'
    );
    expect(result).toEqual({ kind: 'tenant', id: 'amp_own', values: { mfa: 'required' } });
    expect(findTenantProfile).toHaveBeenCalledWith({
      kind: 'method',
      tenantId: 'tenant-a',
      id: 'amp_own',
    });
  });

  it('answers missing for a platform profile the port does not have', async () => {
    const findTenantOverride = vi.fn();
    const result = await resolveNamedProfile(
      {
        NAMED_PROFILE_READ_PORTS: {
          findTenantProfile: vi.fn(),
          findPlatformProfile: vi.fn(async () => null),
          findTenantOverride,
        },
      } as unknown as Env,
      'tenant-a',
      'session',
      'psp_00000000000000000000000000'
    );
    expect(result.kind).toBe('missing');
    expect(findTenantOverride).not.toHaveBeenCalled();
  });
});

describe('tenant secrets through KEY_RUNTIME_PORTS', () => {
  function keyPorts(values: Record<string, string>) {
    return {
      getSecret: vi.fn(async ({ secretRef }: { tenantId: string; secretRef: string }) =>
        secretRef in values
          ? {
              secretRef,
              active: { kid: 'k', value: values[secretRef], createdAt: 1 },
              updatedAt: 1,
              revision: '1',
              digest: 'd',
            }
          : null
      ),
    };
  }

  it('reads an imported salt from the key state, never the key manager', async () => {
    const ports = keyPorts({ 'identifier-salt:import:idp': 'c2FsdA==' });
    await expect(
      readTenantImportedIdentifierSalt(
        { KEY_RUNTIME_PORTS: ports, KEY_MANAGER: forbiddenAdmin },
        'tenant-a',
        'idp'
      )
    ).resolves.toBe('c2FsdA==');
    await expect(
      readTenantImportedIdentifierSalt({ KEY_RUNTIME_PORTS: ports }, 'tenant-a', 'other')
    ).resolves.toBeNull();
    expect(ports.getSecret).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      secretRef: 'identifier-salt:import:idp',
    });
  });

  it('hashes with the key state mapping-hash key as the key manager key would', async () => {
    const value = 'A'.repeat(43);
    const step = { id: 's', operation: 'hash', parameters: { encoding: 'hex' } } as never;
    const input = [{ kind: 'value', envelope: { value: 'alice' } }] as never;
    const viaPorts = await tenantMappingHashPreparer(
      { KEY_RUNTIME_PORTS: keyPorts({ 'field-mapping-hash': value }) },
      'tenant-a'
    )({ step, inputs: input });
    const keyManager = {
      idFromName: () => 'id' as never,
      get: () => ({
        getExistingSecretRpc: async () => ({
          secretRef: 'field-mapping-hash',
          active: { value },
        }),
      }),
    };
    const viaKeyManager = await tenantMappingHashPreparer(
      { KEY_MANAGER: keyManager },
      'tenant-a'
    )({
      step,
      inputs: input,
    });
    expect(viaPorts).toEqual(viaKeyManager);
    expect(viaPorts).toMatchObject({ kind: 'value' });
    // Without the key the step fails; nothing is hashed under another key.
    await expect(
      tenantMappingHashPreparer(
        { KEY_RUNTIME_PORTS: keyPorts({}) },
        'tenant-a'
      )({
        step,
        inputs: input,
      })
    ).resolves.toEqual({ kind: 'failed' });
  });
});

describe('the pairwise sub through KEY_RUNTIME_PORTS', () => {
  it('is the sub the key manager salt gives, read and never created', async () => {
    const salt = 'S'.repeat(43);
    const getSecret = vi.fn(async ({ secretRef }: { tenantId: string; secretRef: string }) =>
      secretRef === 'identifier-salt:default'
        ? {
            secretRef,
            active: { kid: 'k', value: salt, createdAt: 1 },
            updatedAt: 1,
            revision: '1',
            digest: 'd',
          }
        : null
    );
    const getOrCreateSecretRpc = vi.fn(async () => ({ active: { value: salt } }));
    const keyManager = { idFromName: () => 'id', get: () => ({ getOrCreateSecretRpc }) };
    const input = {
      adapter: {} as DatabaseAdapter,
      tenantId: 'tenant-a',
      clientId: 'client-a',
      subjectType: 'pairwise' as const,
      redirectUris: ['https://rp.example/cb'],
      claims: { sub: 'user-1' },
    };
    const { deriveOIDCSubject } = await import('../oidc-identity-mapping');
    const viaPorts = await deriveOIDCSubject({
      ...input,
      env: {
        SETTINGS: settings({}),
        KEY_RUNTIME_PORTS: { getSecret } as unknown as KeyRuntimePorts,
        KEY_MANAGER: forbiddenAdmin,
      },
    });
    const viaKeyManager = await deriveOIDCSubject({
      ...input,
      env: { SETTINGS: settings({}), KEY_MANAGER: keyManager as never },
    });
    expect(viaPorts).toBe(viaKeyManager);
    expect(viaPorts).not.toBe('user-1');
    expect(getSecret).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      secretRef: 'identifier-salt:default',
    });
    // A tenant without its salt gets no sub at all, never the user's id.
    await expect(
      deriveOIDCSubject({
        ...input,
        env: {
          SETTINGS: settings({}),
          KEY_RUNTIME_PORTS: { getSecret: async () => null } as unknown as KeyRuntimePorts,
        },
      })
    ).rejects.toThrow();
  });
});
