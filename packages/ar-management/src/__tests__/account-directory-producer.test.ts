import {
  buildLookupHmacKeyStateGenerationKey,
  buildLookupHmacKeyStateSnapshotKey,
  fingerprintLookupHmacKey,
  signLookupHmacKeyState,
  type AccountDirectoryPublication,
  type ControlTenantShardCapacityResult,
  type Env,
} from '@authrim/ar-lib-core';
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountCreationOperation,
  AccountCreationOperationStatus,
} from '../account-creation-operation';
import {
  attemptImmediateAccountDirectoryPublication,
  buildInitialAccountDirectoryPublication,
  classifyAccountCreationPreparationError,
  executeDurableInitialAccountDirectoryWrite,
  executeInitialAccountDirectoryWrite,
  resolveInitialAccountDirectoryWriteTargets,
} from '../account-directory-producer';
import { resetLookupHmacRuntimeKeyCacheForTest } from '../lookup-hmac-runtime';

const HMAC_KEY = 'lookup-producer-key-0123456789abcdef0123456789';
const HMAC_KEY_B = 'lookup-producer-key-b-0123456789abcdef0123456789';
const registry = new Map<string, string>();
let publicJwks = '';
let privateJwk: JWK;
let stableToken = '';

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  privateJwk = {
    ...(await exportJWK(pair.privateKey)),
    kid: 'registry-test-key',
    alg: 'EdDSA',
  };
  const publicJwk = {
    ...(await exportJWK(pair.publicKey)),
    kid: 'registry-test-key',
    alg: 'EdDSA',
  };
  const now = Math.floor(Date.now() / 1000);
  stableToken = await signLookupHmacKeyState({
    state: {
      environmentId: 'test',
      generation: 1,
      issuedAt: now - 1,
      expiresAt: now + 3600,
      rotationState: 'stable',
      writeMode: 'current_only',
      current: {
        generation: 1,
        keyId: 'lookup-key-1',
        slot: 'A',
        fingerprint: await fingerprintLookupHmacKey(HMAC_KEY),
      },
      previous: null,
    },
    privateJwk,
  });
  publicJwks = JSON.stringify({ keys: [publicJwk] });
});

beforeEach(() => {
  resetLookupHmacRuntimeKeyCacheForTest();
  registry.set(buildLookupHmacKeyStateSnapshotKey('test'), stableToken);
  registry.set(buildLookupHmacKeyStateGenerationKey('test'), '1');
});

function writableD1(order: string[]) {
  let outboxStatus: string | null = null;
  const prepare = (sql: string) => {
    const statement = {
      bind: (..._params: unknown[]) => statement,
      run: async () => {
        if (sql.includes('UPDATE core_event_outbox')) {
          const changed = outboxStatus === 'prepared';
          if (changed) {
            outboxStatus = 'pending';
            order.push('ready');
          }
          return { success: true, meta: { changes: changed ? 1 : 0 } };
        }
        return { success: true, meta: { changes: 0 } };
      },
      first: async () => (outboxStatus ? { status: outboxStatus } : null),
      all: async () => ({ success: true, results: [], meta: {} }),
    };
    return statement;
  };
  return {
    binding: {
      prepare,
      batch: vi.fn(async () => []),
      withSession: vi.fn(),
    },
    setOutboxPrepared: () => {
      outboxStatus = 'prepared';
    },
    getOutboxStatus: () => outboxStatus,
  };
}

function env() {
  const allocationResult = {
    tenantId: 'tenant-a',
    residencyPolicyId: 'policy-a',
    targets: [
      {
        allocationId: 'allocation-users',
        dataRole: 'tenant_core/users' as const,
        residencyPartition: 'jp',
        shardId: 'users-jp-1',
        bindingRef: 'TEST_TDB_USERS_JP_1',
        routeGeneration: 3,
      },
      {
        allocationId: 'allocation-pii',
        dataRole: 'tenant_pii' as const,
        residencyPartition: 'jp',
        shardId: 'pii-jp-1',
        bindingRef: 'TEST_TDB_PII_JP_1',
        routeGeneration: 5,
      },
    ],
  };
  const allocateAccountRoute = vi.fn(async () => allocationResult);
  const commitAccountRoute = vi.fn(async () => allocationResult);
  const releaseAccountRoute = vi.fn(async () => undefined);
  const ensureTenantShardCapacity = vi.fn(
    async ({
      dataRole,
    }: {
      dataRole: 'tenant_core/users' | 'tenant_pii';
    }): Promise<ControlTenantShardCapacityResult> => ({
      state: 'ready',
      target: {
        shardId: dataRole === 'tenant_pii' ? 'pii-jp-1' : 'users-jp-1',
        dataRole,
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        routeGeneration: dataRole === 'tenant_pii' ? 5 : 3,
        bindingRef: dataRole === 'tenant_pii' ? 'TEST_TDB_PII_JP_1' : 'TEST_TDB_USERS_JP_1',
        databaseId: dataRole === 'tenant_pii' ? 'database-pii-jp-1' : 'database-users-jp-1',
        databaseName: dataRole === 'tenant_pii' ? 'pii-jp-1' : 'users-jp-1',
        allocationScope: 'tenant_exclusive',
        ownerTenantId: 'tenant-a',
        assignmentGeneration: 1,
      },
      operation: null,
    })
  );
  return {
    workerEnv: {
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      LOOKUP_HMAC_KEY_SLOT_A: HMAC_KEY,
      TENANT_RUNTIME_REGISTRY: { get: async (key: string) => registry.get(key) ?? null },
      TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: publicJwks,
      CONTROL: {
        allocateAccountRoute,
        commitAccountRoute,
        releaseAccountRoute,
        ensureTenantShardCapacity,
      },
    } as unknown as Env,
    allocateAccountRoute,
    commitAccountRoute,
    releaseAccountRoute,
    ensureTenantShardCapacity,
  };
}

describe('account directory producer', () => {
  it('redacts unknown preparation failures but preserves stable subsystem codes', () => {
    expect(
      classifyAccountCreationPreparationError(
        new Error('lookup_hmac_key_state_snapshot_unavailable')
      )
    ).toBe('lookup_hmac_key_state_snapshot_unavailable');
    expect(classifyAccountCreationPreparationError(new Error('secret=value'))).toBe(
      'account_creation_preparation_failed'
    );
  });

  it('allocates routes and returns only blind identifier indexes', async () => {
    const { workerEnv, allocateAccountRoute, ensureTenantShardCapacity } = env();
    const publication = await buildInitialAccountDirectoryPublication(workerEnv, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      email: ' Person@Example.com ',
      externalSubject: { issuer: 'https://idp.example.com', subject: 'subject-a' },
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
      idempotencyKey: 'create-account-a',
      operationId: 'operation-account-a',
    });

    expect(publication.indexes.map((index) => index.indexKind).sort()).toEqual([
      'account_id',
      'email_exact',
      'external_subject',
    ]);
    expect(publication.routeProjection.targets).toEqual([
      expect.objectContaining({ dataRole: 'tenant_core/users', requiredBindingRouteGeneration: 3 }),
      expect.objectContaining({ dataRole: 'tenant_pii', requiredBindingRouteGeneration: 5 }),
    ]);
    expect(JSON.stringify(publication)).not.toContain('person@example.com');
    expect(JSON.stringify(publication)).not.toContain('subject-a');
    expect(allocateAccountRoute).toHaveBeenCalledWith(
      expect.objectContaining({ dataRoles: ['tenant_core/users', 'tenant_pii'] })
    );
    expect(ensureTenantShardCapacity).not.toHaveBeenCalled();
  });

  it('invokes the capacity RPC without binding its Cloudflare service proxy', async () => {
    const { workerEnv, allocateAccountRoute, ensureTenantShardCapacity } = env();
    const bindTrap = vi.fn(() => {
      throw new TypeError('The RPC receiver does not implement the method "bind".');
    });
    Object.defineProperty(ensureTenantShardCapacity, 'bind', {
      configurable: true,
      value: bindTrap,
    });
    allocateAccountRoute
      .mockRejectedValueOnce(new Error('control_account_allocation_capacity_unavailable'))
      .mockResolvedValueOnce({
        tenantId: 'tenant-a',
        residencyPolicyId: 'policy-a',
        targets: [
          {
            allocationId: 'allocation-users',
            dataRole: 'tenant_core/users',
            residencyPartition: 'jp',
            shardId: 'users-jp-1',
            bindingRef: 'TEST_TDB_USERS_JP_1',
            routeGeneration: 3,
          },
          {
            allocationId: 'allocation-pii',
            dataRole: 'tenant_pii',
            residencyPartition: 'jp',
            shardId: 'pii-jp-1',
            bindingRef: 'TEST_TDB_PII_JP_1',
            routeGeneration: 5,
          },
        ],
      });

    await expect(
      buildInitialAccountDirectoryPublication(workerEnv, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        idempotencyKey: 'create-account-a',
        operationId: 'operation-account-a',
      })
    ).resolves.toMatchObject({ accountId: 'account-a' });

    expect(allocateAccountRoute).toHaveBeenCalledTimes(2);
    expect(bindTrap).not.toHaveBeenCalled();
    expect(ensureTenantShardCapacity).toHaveBeenCalledTimes(2);
    expect(ensureTenantShardCapacity).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-a', dataRole: 'tenant_core/users' })
    );
    expect(ensureTenantShardCapacity).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-a', dataRole: 'tenant_pii' })
    );
  });

  it('keeps account creation retryable while elastic capacity is still provisioning', async () => {
    const { workerEnv, allocateAccountRoute, ensureTenantShardCapacity } = env();
    allocateAccountRoute.mockRejectedValueOnce(
      new Error('control_account_allocation_capacity_unavailable')
    );
    ensureTenantShardCapacity.mockResolvedValueOnce({
      state: 'provisioning',
      target: null,
      operation: {
        operationId: 'capacity-users-a',
        status: 'running',
        attemptCount: 1,
        nextAttemptAt: null,
        lastErrorCode: null,
        createdAt: 100,
        updatedAt: 100,
      },
    });

    await expect(
      buildInitialAccountDirectoryPublication(workerEnv, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        idempotencyKey: 'create-account-a',
        operationId: 'operation-account-a',
      })
    ).rejects.toThrow('control_account_allocation_capacity_unavailable');
    expect(allocateAccountRoute).toHaveBeenCalledTimes(1);
  });

  it('treats the non-throwing Control capacity outcome as a retryable allocation boundary', async () => {
    const { workerEnv, allocateAccountRoute, ensureTenantShardCapacity } = env();
    const tryAllocateAccountRoute = vi
      .fn()
      .mockResolvedValueOnce({ state: 'capacity_unavailable' })
      .mockImplementationOnce(async () => ({
        state: 'allocated',
        allocation: await allocateAccountRoute(),
      }));
    Object.assign(workerEnv.CONTROL!, { tryAllocateAccountRoute });

    await expect(
      buildInitialAccountDirectoryPublication(workerEnv, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        idempotencyKey: 'create-account-a',
        operationId: 'operation-account-a',
      })
    ).resolves.toMatchObject({ accountId: 'account-a' });

    expect(tryAllocateAccountRoute).toHaveBeenCalledTimes(2);
    expect(ensureTenantShardCapacity).toHaveBeenCalledTimes(2);
    expect(allocateAccountRoute).toHaveBeenCalledTimes(1);
  });

  it('classifies a rejected Control allocation RPC separately from invalid responses', async () => {
    const { workerEnv, ensureTenantShardCapacity } = env();
    const tryAllocateAccountRoute = vi
      .fn()
      .mockRejectedValueOnce(new Error('service binding temporarily unavailable'));
    Object.assign(workerEnv.CONTROL!, { tryAllocateAccountRoute });

    await expect(
      buildInitialAccountDirectoryPublication(workerEnv, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        idempotencyKey: 'create-account-a',
        operationId: 'operation-account-a',
      })
    ).rejects.toThrow('control_account_allocation_rpc_unavailable');

    expect(tryAllocateAccountRoute).toHaveBeenCalledTimes(1);
    expect(ensureTenantShardCapacity).not.toHaveBeenCalled();
  });

  it('classifies a rejected capacity-provisioning RPC as retryable', async () => {
    const { workerEnv, ensureTenantShardCapacity } = env();
    const tryAllocateAccountRoute = vi.fn().mockResolvedValueOnce({
      state: 'capacity_unavailable',
    });
    ensureTenantShardCapacity.mockRejectedValueOnce(
      new Error('service binding temporarily unavailable')
    );
    Object.assign(workerEnv.CONTROL!, { tryAllocateAccountRoute });

    await expect(
      buildInitialAccountDirectoryPublication(workerEnv, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        idempotencyKey: 'create-account-a',
        operationId: 'operation-account-a',
      })
    ).rejects.toThrow('control_account_allocation_rpc_unavailable');

    expect(ensureTenantShardCapacity).toHaveBeenCalled();
  });

  it('fails closed when the capacity response does not match the requested role', async () => {
    const { workerEnv, allocateAccountRoute, ensureTenantShardCapacity } = env();
    allocateAccountRoute.mockRejectedValueOnce(
      new Error('control_account_allocation_capacity_unavailable')
    );
    ensureTenantShardCapacity.mockResolvedValueOnce({
      state: 'ready',
      target: {
        shardId: 'pii-jp-1',
        dataRole: 'tenant_pii',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        routeGeneration: 5,
        bindingRef: 'TEST_TDB_PII_JP_1',
        databaseId: 'database-pii-jp-1',
        databaseName: 'pii-jp-1',
        allocationScope: 'tenant_exclusive',
        ownerTenantId: 'tenant-a',
        assignmentGeneration: 1,
      },
      operation: null,
    });

    await expect(
      buildInitialAccountDirectoryPublication(workerEnv, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        idempotencyKey: 'create-account-a',
        operationId: 'operation-account-a',
      })
    ).rejects.toThrow('account_directory_capacity_response_invalid');
    expect(allocateAccountRoute).toHaveBeenCalledTimes(1);
  });

  it('dual-writes current and previous blind indexes only when signed state requires it', async () => {
    const now = Math.floor(Date.now() / 1000);
    registry.set(
      buildLookupHmacKeyStateSnapshotKey('test'),
      await signLookupHmacKeyState({
        state: {
          environmentId: 'test',
          generation: 2,
          issuedAt: now - 1,
          expiresAt: now + 3600,
          rotationState: 'activation_dual_write',
          writeMode: 'dual_write',
          current: {
            generation: 2,
            keyId: 'lookup-key-2',
            slot: 'B',
            fingerprint: await fingerprintLookupHmacKey(HMAC_KEY_B),
          },
          previous: {
            generation: 1,
            keyId: 'lookup-key-1',
            slot: 'A',
            fingerprint: await fingerprintLookupHmacKey(HMAC_KEY),
          },
        },
        privateJwk,
      })
    );
    registry.set(buildLookupHmacKeyStateGenerationKey('test'), '2');
    resetLookupHmacRuntimeKeyCacheForTest();
    const { workerEnv } = env();
    workerEnv.LOOKUP_HMAC_KEY_SLOT_B = HMAC_KEY_B;
    const publication = await buildInitialAccountDirectoryPublication(workerEnv, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      email: 'person@example.com',
      externalSubject: { issuer: 'https://idp.example.com', subject: 'subject-a' },
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
      idempotencyKey: 'create-account-a',
      operationId: 'operation-account-a',
    });
    expect(publication.indexes).toHaveLength(6);
    for (const kind of ['account_id', 'email_exact', 'external_subject']) {
      expect(
        publication.indexes
          .filter((index) => index.indexKind === kind)
          .map((index) => index.hmacKeyGeneration)
      ).toEqual([2, 1]);
    }
  });

  it('fails closed when Control returns duplicate roles or a residency mismatch', async () => {
    const duplicate = env();
    duplicate.allocateAccountRoute.mockResolvedValueOnce({
      tenantId: 'tenant-a',
      residencyPolicyId: 'policy-a',
      targets: [
        {
          allocationId: 'allocation-users-a',
          dataRole: 'tenant_core/users',
          residencyPartition: 'jp',
          shardId: 'users-jp-1',
          bindingRef: 'TEST_TDB_USERS_JP_1',
          routeGeneration: 3,
        },
        {
          allocationId: 'allocation-users-b',
          dataRole: 'tenant_core/users',
          residencyPartition: 'jp',
          shardId: 'users-jp-2',
          bindingRef: 'TEST_TDB_USERS_JP_2',
          routeGeneration: 4,
        },
      ],
    });
    await expect(
      buildInitialAccountDirectoryPublication(duplicate.workerEnv, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        idempotencyKey: 'create-account-a',
        operationId: 'operation-account-a',
      })
    ).rejects.toThrow('account_directory_allocation_role_invalid');

    const residency = env();
    residency.allocateAccountRoute.mockResolvedValueOnce({
      tenantId: 'tenant-a',
      residencyPolicyId: 'policy-a',
      targets: [
        {
          allocationId: 'allocation-users',
          dataRole: 'tenant_core/users',
          residencyPartition: 'jp',
          shardId: 'users-jp-1',
          bindingRef: 'TEST_TDB_USERS_JP_1',
          routeGeneration: 3,
        },
        {
          allocationId: 'allocation-pii',
          dataRole: 'tenant_pii',
          residencyPartition: 'eu',
          shardId: 'pii-eu-1',
          bindingRef: 'TEST_TDB_PII_EU_1',
          routeGeneration: 5,
        },
      ],
    });
    await expect(
      buildInitialAccountDirectoryPublication(residency.workerEnv, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        idempotencyKey: 'create-account-a',
        operationId: 'operation-account-a',
      })
    ).rejects.toThrow('account_directory_allocation_residency_mismatch');
  });

  it('resolves only the exact allocated core and PII D1 bindings', async () => {
    const { workerEnv } = env();
    const publication = await buildInitialAccountDirectoryPublication(workerEnv, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
      idempotencyKey: 'create-account-a',
      operationId: 'operation-account-a',
    });
    const core = {
      prepare: vi.fn(),
      batch: vi.fn(),
      withSession: vi.fn(),
    };
    const pii = {
      prepare: vi.fn(),
      batch: vi.fn(),
      withSession: vi.fn(),
    };
    Object.assign(workerEnv as unknown as Record<string, unknown>, {
      TEST_TDB_USERS_JP_1: core,
      TEST_TDB_PII_JP_1: pii,
    });
    await expect(
      resolveInitialAccountDirectoryWriteTargets(workerEnv, publication)
    ).resolves.toEqual({
      tenantCoreUsers: core,
      tenantPii: pii,
      residencyPartition: 'jp',
    });
    delete (workerEnv as unknown as Record<string, unknown>).TEST_TDB_PII_JP_1;
    await expect(
      resolveInitialAccountDirectoryWriteTargets(workerEnv, publication)
    ).rejects.toThrow('account_directory_write_binding_unavailable');
  });

  it('takes the write targets from ACCOUNT_STORES when the runtime sets it', async () => {
    const { workerEnv } = env();
    const publication = await buildInitialAccountDirectoryPublication(workerEnv, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
      idempotencyKey: 'create-account-a',
      operationId: 'operation-account-a',
    });
    const core = {
      query: vi.fn(),
      queryOne: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(),
      batch: vi.fn(),
      isHealthy: vi.fn(),
      getType: vi.fn(),
      close: vi.fn(),
    };
    const pii = {
      query: vi.fn(),
      queryOne: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(),
      batch: vi.fn(),
      isHealthy: vi.fn(),
      getType: vi.fn(),
      close: vi.fn(),
    };
    const byBindingRef = vi.fn((ref: string) =>
      ref === 'TEST_TDB_USERS_JP_1' ? core : ref === 'TEST_TDB_PII_JP_1' ? pii : null
    );
    Object.assign(workerEnv as unknown as Record<string, unknown>, {
      ACCOUNT_STORES: { byBindingRef },
      // Ignored while the port is set.
      TEST_TDB_USERS_JP_1: { prepare: vi.fn(), batch: vi.fn(), withSession: vi.fn() },
    });
    await expect(
      resolveInitialAccountDirectoryWriteTargets(workerEnv, publication)
    ).resolves.toEqual({ tenantCoreUsers: core, tenantPii: pii, residencyPartition: 'jp' });
    byBindingRef.mockImplementation((ref: string) => (ref === 'TEST_TDB_USERS_JP_1' ? core : null));
    await expect(
      resolveInitialAccountDirectoryWriteTargets(workerEnv, publication)
    ).rejects.toThrow('account_directory_write_binding_unavailable');
  });

  it('still retries the authoritative write once on a transient failure', async () => {
    const { workerEnv, commitAccountRoute } = env();
    let attempts = 0;
    const statement = {
      bind: () => statement,
      run: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('D1_ERROR: Network connection lost');
        return { success: true, results: [], meta: { changes: 1 } };
      },
    };
    const binding = {
      prepare: () => statement,
      batch: vi.fn(),
      withSession: () => ({ prepare: () => statement, batch: vi.fn() }),
    };
    Object.assign(workerEnv as unknown as Record<string, unknown>, {
      TEST_TDB_USERS_JP_1: binding,
      TEST_TDB_PII_JP_1: binding,
    });
    const stop = new Error('test_stop_after_write');
    await expect(
      executeInitialAccountDirectoryWrite(
        workerEnv,
        {
          tenantId: 'tenant-a',
          accountId: 'account-a',
          email: 'person@example.com',
          residencyPolicyId: 'policy-a',
          residencyPartition: 'jp',
          idempotencyKey: 'create-account-a',
          operationId: 'operation-account-a',
        },
        {
          now: () => 100,
          reserveIdentifiers: async () => {},
          releaseIdentifiers: async () => {},
          writeAuthoritative: async ({ tenantCoreUsers }) => {
            await tenantCoreUsers.execute('UPDATE identity_accounts SET updated_at = ?', [100]);
            throw stop;
          },
        }
      )
    ).rejects.toBe(stop);
    expect(attempts).toBe(2);
    expect(commitAccountRoute).not.toHaveBeenCalled();
  });

  it('runs reservation, authoritative write, ready transition, and immediate RPC in order', async () => {
    const { workerEnv, commitAccountRoute } = env();
    const order: string[] = [];
    const core = writableD1(order);
    const pii = writableD1(order);
    Object.assign(workerEnv as unknown as Record<string, unknown>, {
      TEST_TDB_USERS_JP_1: core.binding,
      TEST_TDB_PII_JP_1: pii.binding,
      ACCOUNT_DIRECTORY: {
        publishAccountDirectory: vi.fn(async () => {
          expect(core.getOutboxStatus()).toBe('pending');
          order.push('publish');
          return {
            status: 201 as const,
            accountId: 'account-a',
            operationId: 'operation-account-a',
          };
        }),
      },
    });
    commitAccountRoute.mockImplementation(async () => {
      order.push('commit');
      return {
        tenantId: 'tenant-a',
        residencyPolicyId: 'policy-a',
        targets: [
          {
            allocationId: 'allocation-users',
            dataRole: 'tenant_core/users',
            residencyPartition: 'jp',
            shardId: 'users-jp-1',
            bindingRef: 'TEST_TDB_USERS_JP_1',
            routeGeneration: 3,
          },
          {
            allocationId: 'allocation-pii',
            dataRole: 'tenant_pii',
            residencyPartition: 'jp',
            shardId: 'pii-jp-1',
            bindingRef: 'TEST_TDB_PII_JP_1',
            routeGeneration: 5,
          },
        ],
      };
    });

    const result = await executeInitialAccountDirectoryWrite(
      workerEnv,
      {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        email: 'person@example.com',
        residencyPolicyId: 'policy-a',
        residencyPartition: 'jp',
        idempotencyKey: 'create-account-a',
        operationId: 'operation-account-a',
      },
      {
        now: () => 100,
        reserveIdentifiers: async () => {
          order.push('reserve');
        },
        writeAuthoritative: async ({ publication, residencyPartition }) => {
          expect(publication.accountId).toBe('account-a');
          expect(residencyPartition).toBe('jp');
          order.push('write');
          core.setOutboxPrepared();
        },
      }
    );

    expect(result.delivery).toEqual({
      status: 201,
      accountId: 'account-a',
      operationId: 'operation-account-a',
    });
    expect(order).toEqual(['reserve', 'write', 'commit', 'ready', 'publish']);
    expect(commitAccountRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-a',
        dataRoles: ['tenant_core/users', 'tenant_pii'],
      })
    );
    expect(JSON.stringify(commitAccountRoute.mock.calls)).not.toContain('person@example.com');
  });

  it('does not publish a prepared outbox when account route commit fails', async () => {
    const { workerEnv, commitAccountRoute } = env();
    const order: string[] = [];
    const core = writableD1(order);
    const pii = writableD1(order);
    const publishAccountDirectory = vi.fn();
    Object.assign(workerEnv as unknown as Record<string, unknown>, {
      TEST_TDB_USERS_JP_1: core.binding,
      TEST_TDB_PII_JP_1: pii.binding,
      ACCOUNT_DIRECTORY: { publishAccountDirectory },
    });
    commitAccountRoute.mockRejectedValueOnce(new Error('control_commit_unavailable'));

    await expect(
      executeInitialAccountDirectoryWrite(
        workerEnv,
        {
          tenantId: 'tenant-a',
          accountId: 'account-a',
          email: 'person@example.com',
          residencyPolicyId: 'policy-a',
          residencyPartition: 'jp',
          idempotencyKey: 'create-account-a',
          operationId: 'operation-account-a',
        },
        {
          now: () => 100,
          reserveIdentifiers: async () => {
            order.push('reserve');
          },
          writeAuthoritative: async () => {
            order.push('write');
            core.setOutboxPrepared();
          },
        }
      )
    ).rejects.toThrow('control_account_allocation_rpc_unavailable');
    expect(core.getOutboxStatus()).toBe('prepared');
    expect(order).toEqual(['reserve', 'write']);
    expect(publishAccountDirectory).not.toHaveBeenCalled();
  });

  it('never writes authoritative account data when identifier reservation fails', async () => {
    const { workerEnv, releaseAccountRoute } = env();
    const order: string[] = [];
    const core = writableD1(order);
    const pii = writableD1(order);
    Object.assign(workerEnv as unknown as Record<string, unknown>, {
      TEST_TDB_USERS_JP_1: core.binding,
      TEST_TDB_PII_JP_1: pii.binding,
    });
    await expect(
      executeInitialAccountDirectoryWrite(
        workerEnv,
        {
          tenantId: 'tenant-a',
          accountId: 'account-a',
          email: 'person@example.com',
          residencyPolicyId: 'policy-a',
          residencyPartition: 'jp',
          idempotencyKey: 'create-account-a',
          operationId: 'operation-account-a',
        },
        {
          reserveIdentifiers: async () => {
            throw new Error('directory_identifier_reservation_conflict');
          },
          writeAuthoritative: async () => {
            order.push('write');
          },
        }
      )
    ).rejects.toThrow('directory_identifier_reservation_conflict');
    expect(order).toEqual([]);
    expect(core.getOutboxStatus()).toBeNull();
    expect(releaseAccountRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-a',
        dataRoles: ['tenant_core/users', 'tenant_pii'],
      })
    );
  });

  it('blocks a durable conflict after rolling back identifier and route reservations', async () => {
    const { workerEnv, releaseAccountRoute } = env();
    const core = writableD1([]);
    const pii = writableD1([]);
    Object.assign(workerEnv as unknown as Record<string, unknown>, {
      TEST_TDB_USERS_JP_1: core.binding,
      TEST_TDB_PII_JP_1: pii.binding,
    });
    let operation: AccountCreationOperation = {
      operationId: 'operation-conflict',
      tenantId: 'tenant-a',
      actorId: 'admin-a',
      idempotencyKey: 'request-conflict',
      allocationIdempotencyKey: `account-create:${'c'.repeat(64)}`,
      requestHash: 'd'.repeat(64),
      userId: 'user-conflict',
      accountId: 'account:user-conflict',
      status: 'preparing',
      publication: null,
    };
    const recordDirectoryOutcome = vi.fn(async () => {
      operation = {
        ...operation,
        status: 'blocked',
        lastErrorCode: 'directory_identifier_reservation_conflict',
      };
      return operation;
    });
    const releaseIdentifiers = vi.fn(async () => undefined);
    const dependencies = {
      operationRepository: {
        touch: vi.fn(async (current: AccountCreationOperation) => current),
        acquire: vi.fn(async () => operation),
        recordPublication: vi.fn(
          async (_current: AccountCreationOperation, publication: AccountDirectoryPublication) => {
            operation = { ...operation, publication };
            return operation;
          }
        ),
        recordDirectoryOutcome,
      } as never,
      now: () => 100,
      reserveIdentifiers: vi.fn(async () => {
        throw new Error('directory_identifier_reservation_conflict');
      }),
      releaseIdentifiers,
      writeAuthoritative: vi.fn(),
    };
    const input = {
      tenantId: 'tenant-a',
      actorId: 'admin-a',
      idempotencyKey: 'request-conflict',
      requestHash: 'd'.repeat(64),
      candidateOperationId: 'operation-conflict',
      candidateUserId: 'user-conflict',
      email: 'duplicate@example.com',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
    };

    await expect(
      executeDurableInitialAccountDirectoryWrite(workerEnv, input, dependencies)
    ).rejects.toThrow('directory_identifier_reservation_conflict');
    expect(releaseIdentifiers).toHaveBeenCalledOnce();
    expect(releaseAccountRoute).toHaveBeenCalledOnce();
    expect(recordDirectoryOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'blocked',
        errorCode: 'directory_identifier_reservation_conflict',
      })
    );
    expect(dependencies.writeAuthoritative).not.toHaveBeenCalled();

    await expect(
      executeDurableInitialAccountDirectoryWrite(workerEnv, input, dependencies)
    ).rejects.toThrow('directory_identifier_reservation_conflict');
    expect(releaseIdentifiers).toHaveBeenCalledTimes(2);
    expect(releaseAccountRoute).toHaveBeenCalledTimes(2);
  });

  it('persists the safe preparation error before returning a retryable failure', async () => {
    const { workerEnv } = env();
    delete (workerEnv as unknown as Record<string, unknown>).TENANT_RUNTIME_REGISTRY;
    const operation: AccountCreationOperation = {
      operationId: 'operation-preparation-failure',
      tenantId: 'tenant-a',
      actorId: 'admin-a',
      idempotencyKey: 'request-preparation-failure',
      allocationIdempotencyKey: `account-create:${'e'.repeat(64)}`,
      requestHash: 'f'.repeat(64),
      userId: 'user-preparation-failure',
      accountId: 'account:user-preparation-failure',
      status: 'preparing',
      publication: null,
    };
    const recordPreparationFailure = vi.fn(async () => operation);
    const dependencies = {
      operationRepository: {
        touch: vi.fn(async (current: AccountCreationOperation) => current),
        acquire: vi.fn(async () => operation),
        recordPreparationFailure,
      } as never,
      now: () => 100,
      writeAuthoritative: vi.fn(),
    };

    await expect(
      executeDurableInitialAccountDirectoryWrite(
        workerEnv,
        {
          tenantId: operation.tenantId,
          actorId: operation.actorId,
          idempotencyKey: operation.idempotencyKey,
          requestHash: operation.requestHash,
          candidateOperationId: operation.operationId,
          candidateUserId: operation.userId,
          email: 'person@example.com',
          residencyPolicyId: 'policy-a',
          residencyPartition: 'jp',
        },
        dependencies
      )
    ).rejects.toThrow('lookup_hmac_key_state_unavailable');
    expect(recordPreparationFailure).toHaveBeenCalledWith(
      operation,
      'lookup_hmac_key_state_unavailable',
      100
    );
    expect(dependencies.writeAuthoritative).not.toHaveBeenCalled();
  });

  describe('a key derived from its request (onDeletedAccount)', () => {
    const base = {
      tenantId: 'tenant-a',
      actorId: 'auth:email_code',
      idempotencyKey: `auth-account:${'a'.repeat(64)}`,
      requestHash: 'b'.repeat(64),
      candidateOperationId: 'operation-new',
      candidateUserId: 'user-new',
      email: 'person@example.com',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
    };
    const previous: AccountCreationOperation = {
      operationId: 'operation-previous',
      tenantId: 'tenant-a',
      actorId: 'auth:email_code',
      idempotencyKey: base.idempotencyKey,
      allocationIdempotencyKey: `account-create:${'c'.repeat(64)}`,
      requestHash: base.requestHash,
      userId: 'user-previous',
      accountId: 'account:user-previous',
      status: 'succeeded',
      publication: { operationId: 'operation-previous' } as unknown as AccountDirectoryPublication,
    };

    it('acquires the next generation once the previous account was removed', async () => {
      const { workerEnv } = env();
      const acquire = vi.fn(async () => ({ ...previous, status: 'blocked' as const }));
      const findByIdempotencyKeys = vi.fn(async () => [previous]);
      const readPreviousAccount = vi.fn(async () => 'removed' as const);

      await expect(
        executeDurableInitialAccountDirectoryWrite(
          workerEnv,
          { ...base, onDeletedAccount: 'renew' as const },
          {
            operationRepository: {
              touch: vi.fn(async (current: AccountCreationOperation) => current),
              acquire,
              findByIdempotencyKeys,
            } as never,
            readPreviousAccount,
            now: () => 100,
            writeAuthoritative: vi.fn(),
          }
        )
      ).rejects.toThrow('account_creation_operation_blocked');
      expect(readPreviousAccount).toHaveBeenCalledWith(previous);
      expect(acquire).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: `${base.idempotencyKey}:g1` })
      );
    });

    it('refuses a succeeded operation whose account was deleted after the choice', async () => {
      const { workerEnv, commitAccountRoute } = env();
      const readPreviousAccount = vi
        .fn()
        .mockResolvedValueOnce('live')
        .mockResolvedValueOnce('deleting');
      const writeAuthoritative = vi.fn();

      await expect(
        executeDurableInitialAccountDirectoryWrite(
          workerEnv,
          { ...base, onDeletedAccount: 'renew' as const },
          {
            operationRepository: {
              touch: vi.fn(async (current: AccountCreationOperation) => current),
              acquire: vi.fn(async () => previous),
              findByIdempotencyKeys: vi.fn(async () => [previous]),
            } as never,
            readPreviousAccount,
            now: () => 100,
            writeAuthoritative,
          }
        )
      ).rejects.toThrow('account_creation_previous_account_deleting');
      expect(readPreviousAccount).toHaveBeenCalledTimes(2);
      expect(commitAccountRoute).not.toHaveBeenCalled();
      expect(writeAuthoritative).not.toHaveBeenCalled();
    });

    it('refuses a deleted account for a key that cannot move, without a new generation', async () => {
      const { workerEnv, commitAccountRoute } = env();
      const acquire = vi.fn(async () => previous);
      const findByIdempotencyKeys = vi.fn();
      const readPreviousAccount = vi.fn(async () => 'removed' as const);

      await expect(
        executeDurableInitialAccountDirectoryWrite(
          workerEnv,
          { ...base, onDeletedAccount: 'refuse' as const },
          {
            operationRepository: {
              touch: vi.fn(async (current: AccountCreationOperation) => current),
              acquire,
              findByIdempotencyKeys,
            } as never,
            readPreviousAccount,
            now: () => 100,
            writeAuthoritative: vi.fn(),
          }
        )
      ).rejects.toThrow('account_creation_previous_account_deleting');
      expect(findByIdempotencyKeys).not.toHaveBeenCalled();
      expect(acquire).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: base.idempotencyKey })
      );
      expect(commitAccountRoute).not.toHaveBeenCalled();
    });

    it('does not publish again a directory-pending account deleted since', async () => {
      const { workerEnv } = env();
      const pending = { ...previous, status: 'directory_pending' as const };
      const writeAuthoritative = vi.fn();

      await expect(
        executeDurableInitialAccountDirectoryWrite(
          workerEnv,
          { ...base, onDeletedAccount: 'refuse' as const },
          {
            operationRepository: {
              touch: vi.fn(async (current: AccountCreationOperation) => current),
              acquire: vi.fn(async () => pending),
            } as never,
            readPreviousAccount: vi.fn(async () => 'deleting' as const),
            now: () => 100,
            writeAuthoritative,
          }
        )
      ).rejects.toThrow('account_creation_previous_account_deleting');
      expect(writeAuthoritative).not.toHaveBeenCalled();
    });

    it('refuses a resume of a creation the clean-up gave up meanwhile', async () => {
      const { workerEnv } = env();
      const pending = { ...previous, status: 'directory_pending' as const };
      const writeAuthoritative = vi.fn();

      await expect(
        executeDurableInitialAccountDirectoryWrite(workerEnv, base, {
          operationRepository: {
            acquire: vi.fn(async () => pending),
            touch: vi.fn(async () => {
              throw new Error('account_creation_operation_blocked');
            }),
          } as never,
          now: () => 100,
          writeAuthoritative,
        })
      ).rejects.toThrow('account_creation_operation_blocked');
      expect(writeAuthoritative).not.toHaveBeenCalled();
    });

    it('keeps a caller-chosen key on its plain replay', async () => {
      const { workerEnv } = env();
      const acquire = vi.fn(async () => ({ ...previous, status: 'blocked' as const }));
      const findByIdempotencyKeys = vi.fn();
      const readPreviousAccount = vi.fn();

      await expect(
        executeDurableInitialAccountDirectoryWrite(workerEnv, base, {
          operationRepository: {
            touch: vi.fn(async (current: AccountCreationOperation) => current),
            acquire,
            findByIdempotencyKeys,
          } as never,
          readPreviousAccount,
          now: () => 100,
          writeAuthoritative: vi.fn(),
        })
      ).rejects.toThrow('account_creation_operation_blocked');
      expect(findByIdempotencyKeys).not.toHaveBeenCalled();
      expect(readPreviousAccount).not.toHaveBeenCalled();
      expect(acquire).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: base.idempotencyKey })
      );
    });
  });

  it('resumes a durable directory-pending operation without reallocating or rewriting', async () => {
    const { workerEnv, allocateAccountRoute, commitAccountRoute } = env();
    const order: string[] = [];
    const core = writableD1(order);
    const pii = writableD1(order);
    Object.assign(workerEnv as unknown as Record<string, unknown>, {
      TEST_TDB_USERS_JP_1: core.binding,
      TEST_TDB_PII_JP_1: pii.binding,
    });
    let operation: AccountCreationOperation = {
      operationId: 'operation-account-a',
      tenantId: 'tenant-a',
      actorId: 'admin-a',
      idempotencyKey: 'request-key-a',
      allocationIdempotencyKey: `account-create:${'a'.repeat(64)}`,
      requestHash: 'b'.repeat(64),
      userId: 'user-a',
      accountId: 'account-a',
      status: 'preparing',
      publication: null,
    };
    const operationRepository = {
      touch: vi.fn(async (current: AccountCreationOperation) => current),
      acquire: vi.fn(async () => operation),
      recordPublication: vi.fn(
        async (_current: AccountCreationOperation, publication: AccountDirectoryPublication) => {
          operation = { ...operation, publication };
          return operation;
        }
      ),
      transition: vi.fn(
        async (_current: AccountCreationOperation, status: AccountCreationOperationStatus) => {
          operation = { ...operation, status };
          return operation;
        }
      ),
      recordDirectoryOutcome: vi.fn(async () => {
        operation = { ...operation, status: 'succeeded' };
        return operation;
      }),
    };
    const dependencies = {
      operationRepository: operationRepository as never,
      now: () => 100,
      reserveIdentifiers: vi.fn(async () => {
        order.push('reserve');
      }),
      writeAuthoritative: vi.fn(async () => {
        order.push('write');
        core.setOutboxPrepared();
      }),
    };
    const input = {
      tenantId: 'tenant-a',
      actorId: 'admin-a',
      idempotencyKey: 'request-key-a',
      requestHash: 'b'.repeat(64),
      candidateOperationId: 'operation-account-a',
      candidateUserId: 'user-a',
      email: 'person@example.com',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
    };

    const pending = await executeDurableInitialAccountDirectoryWrite(
      workerEnv,
      input,
      dependencies
    );
    expect(pending.delivery.status).toBe(202);
    expect(operation.status).toBe('directory_pending');
    expect(order).toEqual(['reserve', 'write', 'ready']);

    (workerEnv as unknown as Record<string, unknown>).ACCOUNT_DIRECTORY = {
      publishAccountDirectory: vi.fn(async () => ({
        status: 201 as const,
        accountId: 'account-a',
        operationId: 'operation-account-a',
      })),
    };
    const completed = await executeDurableInitialAccountDirectoryWrite(
      workerEnv,
      input,
      dependencies
    );
    expect(completed.delivery.status).toBe(201);
    expect(operation.status).toBe('succeeded');
    expect(dependencies.reserveIdentifiers).toHaveBeenCalledTimes(1);
    expect(dependencies.writeAuthoritative).toHaveBeenCalledTimes(1);
    expect(allocateAccountRoute).toHaveBeenCalledTimes(1);
    expect(commitAccountRoute).toHaveBeenCalledTimes(1);
  });

  it('returns 202 when immediate RPC delivery is unavailable or loses its response', async () => {
    const { workerEnv } = env();
    const publication = await buildInitialAccountDirectoryPublication(workerEnv, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      email: 'person@example.com',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
      idempotencyKey: 'create-account-a',
      operationId: 'operation-account-a',
    });
    await expect(
      attemptImmediateAccountDirectoryPublication(undefined, publication)
    ).resolves.toEqual({ status: 202, accountId: 'account-a', operationId: 'operation-account-a' });
    await expect(
      attemptImmediateAccountDirectoryPublication(
        { publishAccountDirectory: vi.fn(async () => Promise.reject(new Error('response_lost'))) },
        publication
      )
    ).resolves.toEqual({ status: 202, accountId: 'account-a', operationId: 'operation-account-a' });
  });

  it('returns 201 only for an exact reflected RPC result', async () => {
    const { workerEnv } = env();
    const publication = await buildInitialAccountDirectoryPublication(workerEnv, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
      idempotencyKey: 'create-account-a',
      operationId: 'operation-account-a',
    });
    await expect(
      attemptImmediateAccountDirectoryPublication(
        {
          publishAccountDirectory: vi.fn(async () => ({
            status: 201 as const,
            accountId: 'account-a',
            operationId: 'operation-account-a',
          })),
        },
        publication
      )
    ).resolves.toMatchObject({ status: 201 });
  });

  it('retries one transient immediate RPC failure with the same publication', async () => {
    const { workerEnv } = env();
    const publication = await buildInitialAccountDirectoryPublication(workerEnv, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
      idempotencyKey: 'create-account-a',
      operationId: 'operation-account-a',
    });
    const publishAccountDirectory = vi
      .fn()
      .mockRejectedValueOnce(new Error('response_lost'))
      .mockResolvedValueOnce({
        status: 201 as const,
        accountId: 'account-a',
        operationId: 'operation-account-a',
      });

    await expect(
      attemptImmediateAccountDirectoryPublication({ publishAccountDirectory }, publication)
    ).resolves.toMatchObject({ status: 201 });
    expect(publishAccountDirectory).toHaveBeenCalledTimes(2);
    expect(publishAccountDirectory).toHaveBeenNthCalledWith(1, publication);
    expect(publishAccountDirectory).toHaveBeenNthCalledWith(2, publication);
  });
});

describe('the registration re-check after the reservation and a refused creation', () => {
  function scaffold(input: {
    status?: AccountCreationOperationStatus;
    recheck?: () => Promise<'allowed' | 'blocked' | 'unavailable'>;
    order?: string[];
  }) {
    const harness = env();
    const order = input.order ?? [];
    const core = writableD1(order);
    const pii = writableD1([]);
    Object.assign(harness.workerEnv as unknown as Record<string, unknown>, {
      TEST_TDB_USERS_JP_1: core.binding,
      TEST_TDB_PII_JP_1: pii.binding,
    });
    const state: { operation: AccountCreationOperation } = {
      operation: {
        operationId: 'operation-recheck',
        tenantId: 'tenant-a',
        actorId: 'admin-a',
        idempotencyKey: 'request-recheck',
        allocationIdempotencyKey: `account-create:${'e'.repeat(64)}`,
        requestHash: 'f'.repeat(64),
        userId: 'user-recheck',
        accountId: 'account:user-recheck',
        status: input.status ?? 'preparing',
        publication: null,
      },
    };
    const recordDirectoryOutcome = vi.fn(
      async (outcome: { outcome: string; errorCode?: string }) => {
        order.push(`outcome:${outcome.errorCode ?? outcome.outcome}`);
        state.operation = {
          ...state.operation,
          status: 'blocked',
          lastErrorCode: outcome.errorCode ?? null,
        };
        return state.operation;
      }
    );
    const releaseIdentifiers = vi.fn(async () => {
      order.push('release');
    });
    const reserveIdentifiers = vi.fn(async () => {
      order.push('reserve');
    });
    const recheck = vi.fn(async () => {
      order.push('recheck');
      return (await input.recheck?.()) ?? ('allowed' as const);
    });
    const dependencies = {
      operationRepository: {
        touch: vi.fn(async (current: AccountCreationOperation) => current),
        acquire: vi.fn(async () => state.operation),
        recordPublication: vi.fn(
          async (_current: AccountCreationOperation, publication: AccountDirectoryPublication) => {
            state.operation = { ...state.operation, publication };
            return state.operation;
          }
        ),
        transition: vi.fn(
          async (current: AccountCreationOperation, status: AccountCreationOperationStatus) => {
            order.push(`transition:${status}`);
            state.operation = { ...current, status };
            return state.operation;
          }
        ),
        recordDirectoryOutcome,
      } as never,
      now: () => 100,
      reserveIdentifiers,
      releaseIdentifiers,
      recheckRegistrationAfterReservation: recheck,
      writeAuthoritative: vi.fn(async () => {
        order.push('write');
      }),
    };
    const request = {
      tenantId: 'tenant-a',
      actorId: 'admin-a',
      idempotencyKey: 'request-recheck',
      requestHash: 'f'.repeat(64),
      candidateOperationId: 'operation-recheck',
      candidateUserId: 'user-recheck',
      email: 'returning@example.com',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
    };
    return {
      ...harness,
      state,
      order,
      dependencies,
      request,
      recordDirectoryOutcome,
      releaseIdentifiers,
      reserveIdentifiers,
      recheck,
    };
  }

  it('refuses after the reservation when the address was deleted since: outcome, rollback, 409', async () => {
    const run = scaffold({ recheck: async () => 'blocked' });

    await expect(
      executeDurableInitialAccountDirectoryWrite(run.workerEnv, run.request, run.dependencies)
    ).rejects.toThrow('directory_identifier_reservation_conflict');
    expect(run.order).toEqual([
      'reserve',
      'recheck',
      'outcome:email_reregistration_blocked',
      'release',
    ]);
    expect(run.releaseAccountRoute).toHaveBeenCalledOnce();
    expect(run.dependencies.writeAuthoritative).not.toHaveBeenCalled();
    expect(run.commitAccountRoute).not.toHaveBeenCalled();

    // The same key again: the outcome is final; the rollback is repeated, the answer is the same.
    await expect(
      executeDurableInitialAccountDirectoryWrite(run.workerEnv, run.request, run.dependencies)
    ).rejects.toThrow('directory_identifier_reservation_conflict');
    expect(run.reserveIdentifiers).toHaveBeenCalledOnce();
    expect(run.recheck).toHaveBeenCalledOnce();
    expect(run.releaseIdentifiers).toHaveBeenCalledTimes(2);
    expect(run.releaseAccountRoute).toHaveBeenCalledTimes(2);
  });

  it('answers the conflict even when the rollback fails, and a re-send repeats the rollback', async () => {
    const run = scaffold({ recheck: async () => 'blocked' });
    run.releaseIdentifiers.mockRejectedValueOnce(new Error('lookup_unavailable'));

    await expect(
      executeDurableInitialAccountDirectoryWrite(run.workerEnv, run.request, run.dependencies)
    ).rejects.toThrow('directory_identifier_reservation_conflict');
    expect(run.state.operation.lastErrorCode).toBe('email_reregistration_blocked');
    run.releaseAccountRoute.mockRejectedValueOnce(new Error('control_down'));
    await expect(
      executeDurableInitialAccountDirectoryWrite(run.workerEnv, run.request, run.dependencies)
    ).rejects.toThrow('directory_identifier_reservation_conflict');
    expect(run.releaseIdentifiers).toHaveBeenCalledTimes(2);
  });

  it('answers a reservation conflict whose rollback fails with the conflict, not the rollback error', async () => {
    const run = scaffold({});
    run.reserveIdentifiers.mockRejectedValueOnce(
      new Error('directory_identifier_reservation_conflict')
    );
    run.releaseIdentifiers.mockRejectedValueOnce(new Error('lookup_unavailable'));

    await expect(
      executeDurableInitialAccountDirectoryWrite(run.workerEnv, run.request, run.dependencies)
    ).rejects.toThrow('directory_identifier_reservation_conflict');
    expect(run.recheck).not.toHaveBeenCalled();
    expect(run.dependencies.writeAuthoritative).not.toHaveBeenCalled();
  });

  it('refuses retryably, with nothing written or decided, when the re-check is unavailable', async () => {
    const run = scaffold({ recheck: async () => 'unavailable' });

    await expect(
      executeDurableInitialAccountDirectoryWrite(run.workerEnv, run.request, run.dependencies)
    ).rejects.toThrow('account_registration_check_unavailable');
    expect(run.recordDirectoryOutcome).not.toHaveBeenCalled();
    expect(run.dependencies.writeAuthoritative).not.toHaveBeenCalled();
    expect(run.releaseIdentifiers).not.toHaveBeenCalled();
  });

  it.each(['preparing', 'reserved', 'writing'] as const)(
    'checks a %s run after its reservation and before any transition or write',
    async (status) => {
      const run = scaffold({ status });
      await executeDurableInitialAccountDirectoryWrite(
        run.workerEnv,
        run.request,
        run.dependencies
      ).catch(() => undefined);
      const recheckAt = run.order.indexOf('recheck');
      expect(run.order.slice(0, recheckAt + 1)).toEqual(['reserve', 'recheck']);
      expect(run.order).toContain('write');
      expect(run.order.indexOf('write')).toBeGreaterThan(recheckAt);
    }
  );

  it('does not check again a run that did not reserve (directory pending)', async () => {
    const run = scaffold({ status: 'directory_pending' });
    await executeDurableInitialAccountDirectoryWrite(
      run.workerEnv,
      run.request,
      run.dependencies
    ).catch(() => undefined);
    expect(run.recheck).not.toHaveBeenCalled();
    expect(run.reserveIdentifiers).not.toHaveBeenCalled();
  });
});

describe('the immediate publication against a request deadline', () => {
  it('does not try again when the in-process binding is out of request time', async () => {
    const { workerEnv } = env();
    const publication = await buildInitialAccountDirectoryPublication(workerEnv, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      residencyPolicyId: 'policy-a',
      residencyPartition: 'jp',
      idempotencyKey: 'create-account-a',
      operationId: 'operation-account-a',
    });
    const publishAccountDirectory = vi
      .fn()
      .mockRejectedValue(new Error('account_directory_publish_deadline'));

    await expect(
      attemptImmediateAccountDirectoryPublication({ publishAccountDirectory }, publication)
    ).resolves.toEqual({ status: 202, accountId: 'account-a', operationId: 'operation-account-a' });
    expect(publishAccountDirectory).toHaveBeenCalledOnce();
  });
});
