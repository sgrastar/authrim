import { createHash } from 'node:crypto';
import type {
  ControlAccountDataRole,
  ControlAccountDirectorySourceShard,
  ControlAccountRouteAllocationAttempt,
  ControlAccountRouteAllocationRequest,
  ControlAccountRouteAllocationResult,
  ControlServiceBinding,
} from '@authrim/ar-lib-core/services/control-plane/control-plane-contracts';
import { AWS_ACCOUNT_CORE_STORE, AWS_ACCOUNT_PII_STORE } from '../admin/admin-account-stores';

const TENANT_ID = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const MAX_IDEMPOTENCY_KEY_LENGTH = 512;

/** The Control methods the account creation producer and the directory jobs call. */
export type AwsSingleStoreAccountAllocation = Required<
  Pick<
    ControlServiceBinding,
    | 'allocateAccountRoute'
    | 'tryAllocateAccountRoute'
    | 'commitAccountRoute'
    | 'releaseAccountRoute'
    | 'listAccountDirectorySourceShards'
  >
>;

const STORE_BY_ROLE = {
  'tenant_core/users': AWS_ACCOUNT_CORE_STORE,
  tenant_pii: AWS_ACCOUNT_PII_STORE,
} as const satisfies Record<ControlAccountDataRole, unknown>;

/**
 * The account route allocation of an AWS environment with one Core and one PII store: nothing is
 * stored and capacity is never short. Every call answers the same full allocation for the same
 * request, so allocate, commit and a re-send agree (the producer validates the commit result and
 * compares it with the publication it saved). The durable record of the allocation is the
 * creation operation's saved publication. A stateful allocator can replace this behind the same
 * methods once a second store exists.
 */
export function createAwsSingleStoreAccountAllocation(input: {
  /** Single tenant id, or `'*'` when the multi-tenant console allocates for any valid tenant id. */
  tenantId: string;
}): AwsSingleStoreAccountAllocation {
  if (input.tenantId !== '*' && !TENANT_ID.test(input.tenantId))
    throw new Error('aws_account_allocation_tenant_invalid');
  const configuredTenantId = input.tenantId;

  function allocation(
    request: ControlAccountRouteAllocationRequest
  ): ControlAccountRouteAllocationResult {
    if (
      !request ||
      typeof request.tenantId !== 'string' ||
      !TENANT_ID.test(request.tenantId) ||
      (configuredTenantId !== '*' && request.tenantId !== configuredTenantId) ||
      typeof request.idempotencyKey !== 'string' ||
      request.idempotencyKey.length === 0 ||
      request.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH ||
      request.idempotencyKey.includes('\0') ||
      typeof request.residencyPolicyId !== 'string' ||
      typeof request.residencyPartition !== 'string' ||
      !Array.isArray(request.dataRoles) ||
      request.dataRoles.length === 0 ||
      new Set(request.dataRoles).size !== request.dataRoles.length ||
      request.dataRoles.some((role) => !Object.hasOwn(STORE_BY_ROLE, role))
    ) {
      throw new Error('aws_account_allocation_request_invalid');
    }
    const targetTenantId = request.tenantId;
    return {
      tenantId: targetTenantId,
      residencyPolicyId: request.residencyPolicyId,
      targets: request.dataRoles.map((dataRole) => {
        const store = STORE_BY_ROLE[dataRole];
        return {
          allocationId: `aws-alloc-${createHash('sha256')
            .update(`${targetTenantId}\0${request.idempotencyKey}\0${dataRole}`)
            .digest('hex')}`,
          dataRole,
          residencyPartition: request.residencyPartition,
          shardId: store.shardId,
          bindingRef: store.bindingRef,
          routeGeneration: store.routeGeneration,
        };
      }),
    };
  }

  const coreShard: ControlAccountDirectorySourceShard = {
    shardId: AWS_ACCOUNT_CORE_STORE.shardId,
    bindingRef: AWS_ACCOUNT_CORE_STORE.bindingRef,
    residencyPartition: AWS_ACCOUNT_CORE_STORE.residencyPartition,
    routeGeneration: AWS_ACCOUNT_CORE_STORE.routeGeneration,
  };

  return {
    async allocateAccountRoute(request) {
      return allocation(request);
    },
    async tryAllocateAccountRoute(request): Promise<ControlAccountRouteAllocationAttempt> {
      return { state: 'allocated', allocation: allocation(request) };
    },
    async commitAccountRoute(request) {
      return allocation(request);
    },
    // Nothing was held, so there is nothing to release; the request is still checked.
    async releaseAccountRoute(request) {
      allocation(request);
    },
    async listAccountDirectorySourceShards(page) {
      const afterShardId = page?.afterShardId;
      if (
        (afterShardId !== null && typeof afterShardId !== 'string') ||
        !Number.isSafeInteger(page?.limit) ||
        page.limit < 1
      ) {
        throw new Error('aws_account_allocation_shard_page_invalid');
      }
      // One shard. Code-unit order, as Control's `COLLATE "C"` paging orders shard ids.
      return afterShardId === null || afterShardId < coreShard.shardId ? [{ ...coreShard }] : [];
    },
  };
}
