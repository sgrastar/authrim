/**
 * The rows environment maintenance writes to prepare a new environment's tenant runtime, each
 * committed in one atomic batch with its audit record, and only when it changes something.
 */
import { deriveControlRegionShardAllowedRegions } from '@authrim/ar-lib-core/services/control-plane/control-plane-contracts';
import {
  commitTenantRuntimeBootstrapWrites,
  readTenantRuntimeConfigKv,
  tenantRuntimeConfigKvWriteStatement,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import {
  buildPolicyConstrainedRegionShardConfig,
  buildRegionShardConfigKvKey,
  type RegionShardConfigV2,
} from '@authrim/ar-lib-core/utils/region-sharding';
import { canonicalRestoreJson } from '../import/restore-evidence';
import {
  ACTOR_ID,
  adminAuditStatements,
  coreAuditStatement,
  TENANT_LOGIN_CLIENT_ID,
  TENANT_RUNTIME_SETTINGS,
  TenantBootstrapError,
  writeTenantLoginClient,
  writeTenantRuntimeSettings,
  type TenantBootstrapWriteContext,
} from '../tenant/tenant-seed-writes';

export {
  ACTOR_ID,
  adminAuditStatements,
  coreAuditStatement,
  TENANT_LOGIN_CLIENT_ID,
  TENANT_RUNTIME_SETTINGS,
  TenantBootstrapError,
  writeTenantLoginClient,
  writeTenantRuntimeSettings,
  type TenantBootstrapWriteContext,
};

export function defaultTenantRegionShardDocument(now: number): RegionShardConfigV2 {
  const config = buildPolicyConstrainedRegionShardConfig({
    residency: {
      version: 1,
      residencyPolicyId: 'builtin:residency:default',
      residencyPartition: 'default',
      policyGeneration: 1,
      allowedRegions: deriveControlRegionShardAllowedRegions({
        jurisdiction: null,
        locationHint: null,
      }),
      jurisdiction: null,
    },
    now,
    updatedBy: 'setup:control-residency-policy',
  });
  return JSON.parse(JSON.stringify(config)) as RegionShardConfigV2;
}

export async function writeTenantRegionShard(
  context: TenantBootstrapWriteContext,
  explicit: RegionShardConfigV2 | undefined
): Promise<boolean> {
  const key = buildRegionShardConfigKvKey(context.tenantId);
  const stored = await readTenantRuntimeConfigKv(context.adminOwner, context.tenantId, key);
  if (stored) {
    if (explicit && canonicalRestoreJson(stored.value) !== canonicalRestoreJson(explicit))
      throw new TenantBootstrapError('aws_tenant_region_shard_immutable');
    return false;
  }
  const document = explicit ?? defaultTenantRegionShardDocument(context.now());
  await commitTenantRuntimeBootstrapWrites(context.adminOwner, {
    writes: [
      tenantRuntimeConfigKvWriteStatement({
        tenantId: context.tenantId,
        key,
        value: document as unknown as Record<string, unknown>,
        now: context.now(),
        expectedVersion: null,
      }),
    ],
    companions: await adminAuditStatements(context, {
      action: 'tenant_runtime.region_shard.created',
      resourceType: 'tenant_runtime',
      resourceId: context.tenantId,
      metadata: {
        tenant_id: context.tenantId,
        residency_policy_id: document.residency?.residencyPolicyId ?? null,
        residency_partition: document.residency?.residencyPartition ?? null,
        source: explicit ? 'input' : 'default',
      },
    }),
  });
  return true;
}
