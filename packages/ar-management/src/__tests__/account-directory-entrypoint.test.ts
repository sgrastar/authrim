import { describe, expect, it, vi } from 'vitest';
import { createLookupBlindIndex, type Env } from '@authrim/ar-lib-core';
import { AccountDirectoryEntrypoint } from '../account-directory-entrypoint';

function worker(
  props: Record<string, unknown>,
  env: Partial<Env> = {}
): AccountDirectoryEntrypoint {
  return new AccountDirectoryEntrypoint(
    { props } as ConstructorParameters<typeof AccountDirectoryEntrypoint>[0],
    {
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      ...env,
    } as Env
  );
}

describe('AccountDirectoryEntrypoint', () => {
  it.each(['publishAccountDirectory', 'removeAccountDirectory'] as const)(
    'requires DR admission for %s even without the optional backup wrapping key',
    async (method) => {
      await expect(worker({}, { ENABLE_SAML_DR_EXPORT: 'true' })[method]({})).rejects.toThrow(
        'saml_dr_writer_unavailable'
      );
    }
  );

  it('rejects unauthorized or cross-environment caller props before storage access', async () => {
    const get = vi.fn(async () => null);
    await expect(
      worker(
        {
          caller: 'ar-auth',
          environmentId: 'test',
          audience: 'authrim-account-directory-v1',
        },
        { TENANT_RUNTIME_REGISTRY: { get } as unknown as KVNamespace }
      ).publishAccountDirectory({})
    ).rejects.toThrow('account_directory_rpc_caller_unauthorized');
    await expect(
      worker({
        caller: 'ar-management',
        environmentId: 'other',
        audience: 'authrim-account-directory-v1',
      }).publishAccountDirectory({})
    ).rejects.toThrow('account_directory_rpc_caller_unauthorized');
    expect(get).not.toHaveBeenCalled();
  });

  it('exposes only stable validation codes and redacts unexpected details', async () => {
    const authorized = {
      caller: 'ar-management',
      environmentId: 'test',
      audience: 'authrim-account-directory-v1',
    };
    await expect(worker(authorized).publishAccountDirectory({})).rejects.toThrow(
      'invalid_directory_publication_shape'
    );

    const throwingInput = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('provider secret detail');
        },
      }
    );
    await expect(worker(authorized).publishAccountDirectory(throwingInput)).rejects.toThrow(
      'account_directory_internal_error'
    );
  });

  it.each(['publishAccountDirectory', 'removeAccountDirectory'] as const)(
    '%s verifies the Lookup registry snapshot before any Core SQL',
    async (method) => {
      const KEY = { generation: 1, secret: '0123456789abcdef0123456789abcdef' };
      const routeProjection = {
        schemaVersion: 1,
        accountRouteGeneration: 1,
        residencyPolicyId: 'default-policy',
        targets: [
          {
            dataRole: 'tenant_core/users',
            residencyPartition: 'default',
            shardId: 'users-1',
            bindingRef: 'TDB_USERS_1',
            requiredBindingRouteGeneration: 1,
          },
          {
            dataRole: 'tenant_pii',
            residencyPartition: 'default',
            shardId: 'pii-1',
            bindingRef: 'TDB_PII_1',
            requiredBindingRouteGeneration: 1,
          },
        ],
      };
      const indexes = [await createLookupBlindIndex('account_id', 'account-a', KEY)];
      const input =
        method === 'publishAccountDirectory'
          ? {
              operationId: 'operation-a',
              tenantId: 'tenant-a',
              accountId: 'account-a',
              idempotencyKey: 'operation-a',
              routeProjection,
              indexes,
            }
          : {
              operationId: 'remove-a',
              tenantId: 'tenant-a',
              accountId: 'account-a',
              idempotencyKey: 'remove-a',
              routeProjection,
              scope: 'account',
              indexes,
            };
      const sql = vi.fn(() => {
        throw new Error('core_sql_must_not_run');
      });
      // The registry is bound but its snapshot is missing; the account does not exist.
      const get = vi.fn(async () => null);
      const entrypoint = worker(
        {
          caller: 'ar-management',
          environmentId: 'test',
          audience: 'authrim-account-directory-v1',
        },
        {
          TENANT_RUNTIME_REGISTRY: { get } as unknown as KVNamespace,
          TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: JSON.stringify({ keys: [] }),
          TDB_USERS_1: { prepare: sql, batch: sql, withSession: sql },
        } as unknown as Partial<Env>
      );
      await expect(entrypoint[method](input)).rejects.toThrow(
        'lookup_registry_snapshot_unavailable'
      );
      expect(get).toHaveBeenCalled();
      expect(sql).not.toHaveBeenCalled();
    }
  );
});
